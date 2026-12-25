"use strict";
// Universal printing endpoints. Every scope reuses the authorization of the
// dashboard it serves; nothing here writes to deliveries or wallets.
const path = require("path");
const express = require("express");
const mongoose = require("mongoose");
const { protect } = require("../middleware/auth.middleware");
const { loadStaffRole, requirePermission } = require("../middleware/staffPermission.middleware");
const { STAFF_PERMISSIONS } = require("../config/staffPermissions");
const Delivery = require("../models/delivery.model");
const { DeliveryAuditLog } = require("../models/deliveryCenter.models");
const { PartnerDeliveryOrder, PartnerRider } = require("../models/logisticsPartner.models");
const { authenticatePartner, requirePartnerPermission } = require("../services/logisticsPartner/lpnAuth.service");
const { assertOrderInTerritory } = require("../services/deliveryCenter.territory");
const { requireActiveRider } = require("../services/riderOperations.service");
const { authorizeCustomerDeliveryDoc } = require("../controllers/delivery.controller");
const printDoc = require("../services/printDocument.service");

const fail = (message, status) => Object.assign(new Error(message), { status });
const denyZonalManager = (req, res, next) => {
  if (String(req.user?.role || "").toUpperCase() === "ZONAL_MANAGER") {
    return res.status(403).json({
      success: false,
      message: "Use the zonal oversight delivery endpoint.",
    });
  }
  return next();
};
const assertId = (id) => { if (!mongoose.isValidObjectId(id)) throw fail("Invalid delivery ID.", 400); };

async function findPartnerOrderForMember(req, id) {
  assertId(id);
  const member = req.partnerMember;
  const query = { _id: id, partnerId: req.tenantPartnerId };
  if (!["LOGISTICS_PARTNER_OWNER", "LOGISTICS_PARTNER_ADMIN"].includes(member.role) && member.branchId) {
    query.branchId = member.branchId;
  }
  if (member.role === "LOGISTICS_PARTNER_RIDER") {
    const rider = await PartnerRider.findOne({ partnerId: req.tenantPartnerId, membershipId: member._id }).select("_id").lean();
    if (!rider) throw fail("Order not found in your authorized scope.", 404);
    query.assignedRiderId = rider._id;
  }
  const order = await PartnerDeliveryOrder.findOne(query).lean();
  if (!order) throw fail("Order not found in your authorized scope.", 404);
  return order;
}

const deliveryRecord = async (order) => ({
  order,
  record: await printDoc.recordFromDelivery(order),
  entityType: "DELIVERY",
});

const SCOPES = {
  // Customer who owns the delivery, Head Office, or the responsible Delivery Manager.
  delivery: {
    auth: [protect, denyZonalManager],
    load: async (req) => deliveryRecord(await authorizeCustomerDeliveryDoc(req)),
  },
  // Delivery Center staff, restricted to their office and territory.
  center: {
    auth: [protect, loadStaffRole, requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW)],
    load: async (req) => {
      assertId(req.params.id);
      const order = await Delivery.findById(req.params.id).lean();
      if (!order) throw fail("Delivery order not found.", 404);
      assertOrderInTerritory(req, order);
      return deliveryRecord(order);
    },
  },
  rider: {
    auth: [protect],
    load: async (req) => {
      const rider = await requireActiveRider(req);
      assertId(req.params.id);
      const order = await Delivery.findById(req.params.id).lean();
      if (!order) throw fail("Delivery order not found.", 404);
      const mine = [order.assignedRiderId, order.createdByRiderId].some((v) => v && String(v) === String(rider._id));
      if (!mine) throw fail("You are not authorized to print this delivery.", 403);
      return deliveryRecord(order);
    },
  },
  partner: {
    auth: [authenticatePartner, requirePartnerPermission("PRINT_RECEIPTS")],
    load: async (req) => {
      const order = await findPartnerOrderForMember(req, req.params.id);
      return { order, record: printDoc.recordFromPartnerOrder(order, req.partner), entityType: "PARTNER_ORDER" };
    },
  },
};

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    const status = error.status || error.statusCode || 500;
    res.status(status).json({ success: false, message: status < 500 ? error.message : "Unable to prepare this document." });
  }
};

function sendPdf(res, buffer, filename) {
  res.set("Content-Type", "application/pdf");
  res.set("Content-Disposition", `inline; filename="${filename.replace(/[^A-Za-z0-9._-]/g, "_")}"`);
  res.set("Cache-Control", "no-store");
  res.status(200).send(buffer);
}

const router = express.Router();

// Browser print helper used by the Logistics Partner dashboard.
router.get("/web.js", (req, res) => res.type("application/javascript").set("Cache-Control", "no-cache").sendFile("printing-web.js", { root: path.join(__dirname, "../public") }));

// Sample data only, so it needs no account.
router.get("/test-page.pdf", handle(async (req, res) => {
  const size = printDoc.normalizeSize(req.query.size);
  const type = printDoc.LABEL_SIZES.includes(size) ? "label" : "receipt";
  sendPdf(res, await printDoc.renderPrintDocument(printDoc.TEST_RECORD, { type, size }), `servicepay-test-${size}.pdf`);
}));

const EVENT_ACTIONS = ["print", "download", "share"];
const EVENT_METHODS = ["system", "usb", "bluetooth", "network", "browser", "file"];
const EVENT_RESULTS = ["sent", "dialog_opened", "completed", "failed"];

for (const [scope, { auth, load }] of Object.entries(SCOPES)) {
  router.get(`/${scope}/:id/document.pdf`, ...auth, handle(async (req, res) => {
    const { record } = await load(req);
    const type = printDoc.normalizeType(req.query.type);
    const size = printDoc.normalizeSize(req.query.size);
    sendPdf(res, await printDoc.renderPrintDocument(record, { type, size, copies: req.query.copies }), `servicepay-${type}-${record.trackingNumber}-${size}.pdf`);
  }));

  router.post(`/${scope}/:id/events`, ...auth, express.json({ limit: "2kb" }), handle(async (req, res) => {
    const { order, record, entityType } = await load(req);
    const body = req.body || {};
    if (!EVENT_ACTIONS.includes(body.action) || !EVENT_METHODS.includes(body.method) || !EVENT_RESULTS.includes(body.result)) {
      throw fail("Invalid print event.", 400);
    }
    const docType = printDoc.normalizeType(body.docType);
    let action = `DOCUMENT_${body.action.toUpperCase()}`;
    if (body.action === "print") {
      const earlier = await DeliveryAuditLog.exists({
        entityType, entityId: String(order._id), "metadata.docType": docType,
        action: { $in: ["DOCUMENT_PRINT", "DOCUMENT_REPRINT"] }, "metadata.result": { $ne: "failed" },
      });
      if (earlier) action = "DOCUMENT_REPRINT";
    }
    const actor = req.partnerMember || req.user;
    await DeliveryAuditLog.create({
      actorId: actor._id,
      actorRole: String(actor.role || "USER"),
      action,
      entityType,
      entityId: String(order._id),
      officeId: order.officeId || null,
      branchId: entityType === "DELIVERY" ? order.branchId || null : null,
      state: String(order.pickupState || ""),
      summary: `${action.replace("DOCUMENT_", "")} ${docType} ${record.trackingNumber} (${body.result})`,
      metadata: {
        docType,
        size: printDoc.normalizeSize(body.size),
        method: body.method,
        result: body.result,
        copies: Math.min(10, Math.max(1, Math.trunc(Number(body.copies)) || 1)),
      },
    });
    res.status(201).json({ success: true, data: { action } });
  }));

  router.get(`/${scope}/:id/events`, ...auth, handle(async (req, res) => {
    const { order, entityType } = await load(req);
    const events = await DeliveryAuditLog.find({ entityType, entityId: String(order._id), action: /^DOCUMENT_/ })
      .sort({ createdAt: -1 }).limit(50).select("action actorRole summary metadata createdAt").lean();
    res.json({ success: true, data: events });
  }));
}

module.exports = router;
module.exports.findPartnerOrderForMember = findPartnerOrderForMember;
