"use strict";
// Independent riders, the open order marketplace, cash remittance declarations
// and Head Office rider management.
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const User = require("../models/user.model");
const Delivery = require("../models/delivery.model");
const Settings = require("../models/appSettings.model");
const { DeliveryOffice } = require("../models/deliveryCenter.models");
const documents = require("./amanaDocument.service");
const settingsService = require("./riderNetwork.settings");
const riderService = require("./deliveryCenter.riders");
const { eligibleRiderFilter } = require("./riderEligibility.service");
const { normalizeState, writeDeliveryAudit } = require("./deliveryCenter.territory");

const { fail, money, areaKey } = settingsService;
const text = (value, max = 160) => String(value ?? "").trim().slice(0, max);
const upper = (value) => String(value ?? "").trim().toUpperCase();
const isId = (value) => mongoose.isValidObjectId(value);
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stateMatch = (state) => new RegExp(`^${areaKey(state).split("_").map(escapeRegex).join("[ _-]*")}$`, "i");
const ACTIVE_JOBS = ["ASSIGNED", "ACCEPTED", "PICKED_UP", "IN_TRANSIT"];
const OFFLINE_SOURCES = ["OFFLINE_OFFICE", "OFFLINE_PHONE", "OFFLINE_WALK_IN", "RIDER_WALK_IN", "RIDER_OFFLINE"];
const RIDER_SELECT = "_id riderId fullName phone email role status riderType riderApplication state lga riderState riderLga riderAddress " +
  "vehicleType plateNumber profilePhotoUrl deliveryOfficeId branchId availabilityStatus riderVerificationStatus riderVerificationNote " +
  "riderVerifiedAt riderOfficeHistory totalRiderEarnings pendingRiderSettlement settledRiderEarnings createdAt";

// An office assignment wins. A rider is independent only when explicitly so.
const riderTypeOf = (rider) => rider?.deliveryOfficeId ? "OFFICE_RIDER"
  : rider?.riderType === "INDEPENDENT_RIDER" ? "INDEPENDENT_RIDER" : "UNASSIGNED";

async function transaction(work) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await work(session); });
    return result;
  } finally { await session.endSession(); }
}

/* ---------------------------------------------------------------- sign-up */

const UPLOADS = [
  ["profilePhoto", "PASSPORT_PHOTO", "Profile photograph", true],
  ["identityDocument", "NATIONAL_ID", "Identity document", true],
  ["drivingLicence", "DRIVERS_LICENSE", "Driving licence", false],
  ["vehicleDocument", "VEHICLE_REGISTRATION", "Vehicle registration", false],
];

async function apply(req, storage = documents) {
  const settings = await settingsService.read();
  if (!settings.independentRidersEnabled) throw fail("Independent rider registration is not open at the moment.", 403, "INDEPENDENT_RIDERS_DISABLED");
  const b = req.body || {};
  const fullName = text(b.fullName);
  const phone = text(b.phone, 20).replace(/[\s-]+/g, "");
  const email = text(b.email).toLowerCase();
  const state = normalizeState(b.state);
  const lga = text(b.lga, 80);
  const address = text(b.address || b.residentialAddress, 300);
  const vehicleType = upper(b.vehicleType);
  const plateNumber = upper(text(b.plateNumber, 40));
  const passcode = String(b.passcode ?? b.password ?? "").trim();
  if (fullName.length < 3) throw fail("Enter your full name.");
  if (!/^\+?\d{10,15}$/.test(phone)) throw fail("Enter a valid phone number.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail("Enter a valid email address.");
  if (!state || !lga) throw fail("Select your State and LGA.");
  if (!address) throw fail("Enter your residential address.");
  if (!riderService.ALLOWED_VEHICLE_TYPES.includes(vehicleType)) throw fail("Select your vehicle type.");
  if (passcode.length < 6 || passcode.length > 72) throw fail("Choose a passcode of at least 6 characters.");
  const motorised = vehicleType !== "BICYCLE" && vehicleType !== "OTHER";
  if (motorised && !plateNumber) throw fail("Enter your vehicle registration number.");

  const files = {};
  for (const [field, , label, required] of UPLOADS) {
    const file = req.files?.[field]?.[0];
    const needed = required || (motorised && (field === "drivingLicence" || field === "vehicleDocument"));
    if (!file) {
      if (needed) throw fail(`Upload your ${label.toLowerCase()}.`, 400, "DOCUMENT_REQUIRED");
      continue;
    }
    try { documents.validateFile(file); } catch (_) {
      throw fail(`${label} must be a JPEG, PNG or PDF of 8 MB or less.`, 400, "UNSUPPORTED_DOCUMENT");
    }
    files[field] = file;
  }
  // Never converts an existing account: its owner must ask Head Office.
  const last10 = phone.slice(-10);
  if (await User.exists({ $or: [{ phone: new RegExp(`${last10}$`) }, { email }] })) {
    throw fail("This phone number or email already has a ServicePay account. Contact ServicePay support to use it as a rider account.",
      409, "ACCOUNT_EXISTS");
  }

  const id = new mongoose.Types.ObjectId();
  const assets = [];
  try {
    for (const [field, docType] of UPLOADS) {
      const file = files[field];
      if (!file) continue;
      const stored = await storage.uploadOne(file, `servicepay/rider-applications/${id}`);
      assets.push({ docType, assetId: stored.assetId, mimeType: stored.mimeType, resourceType: stored.resourceType, uploadedAt: new Date() });
    }
  } catch (error) {
    await Promise.all(assets.map((asset) => storage.destroyOne(asset).catch(() => {})));
    console.error("[RIDER_APPLICATION] document storage failed:", error.code || error.name);
    throw fail("Your documents could not be stored. Please try again.", 503, "STORAGE_UNAVAILABLE");
  }
  try {
    const rider = await User.create({
      _id: id, fullName, phone, email, password: passcode, role: "DELIVERY_RIDER", status: "ACTIVE",
      riderId: `SPI-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
      riderType: "INDEPENDENT_RIDER", state, lga, riderState: state, riderLga: lga, riderAddress: address,
      vehicleType, plateNumber: plateNumber || null, availabilityStatus: "OFFLINE",
      riderVerificationStatus: "PENDING", riderDocumentAssets: assets,
      riderApplication: { submittedAt: new Date(), decision: "PENDING" }, riderJoinedAt: new Date(),
    });
    return { riderId: rider.riderId, status: "PENDING_APPROVAL" };
  } catch (error) {
    await Promise.all(assets.map((asset) => storage.destroyOne(asset).catch(() => {})));
    if (error?.code === 11000) throw fail("This phone number or email already has a ServicePay account.", 409, "ACCOUNT_EXISTS");
    throw error;
  }
}

/* ------------------------------------------------------------- rider self */

async function currentRider(req) {
  const rider = await User.findById(req.user?._id).select(RIDER_SELECT).lean();
  if (!rider || rider.role !== "DELIVERY_RIDER") throw fail("Only Delivery Riders can access this.", 403, "FORBIDDEN");
  if (rider.status !== "ACTIVE") throw fail("Your rider account is not active.", 403, "RIDER_INACTIVE");
  return rider;
}

async function me(req) {
  const rider = await currentRider(req);
  const [office, settings] = await Promise.all([
    rider.deliveryOfficeId ? DeliveryOffice.findById(rider.deliveryOfficeId).select("name state lga").lean() : null,
    settingsService.read(),
  ]);
  return {
    riderType: riderTypeOf(rider), verificationStatus: rider.riderVerificationStatus,
    verificationNote: rider.riderVerificationNote || "", availabilityStatus: rider.availabilityStatus,
    office: office ? { name: office.name, state: office.state, lga: office.lga } : null,
    pricing: { offlineFlexiblePricing: settings.offlineFlexiblePricing, offlineMinFee: settings.offlineMinFee, offlineMaxFee: settings.offlineMaxFee },
    marketplaceEnabled: settings.marketplaceEnabled, supportPhone: "09136151515",
  };
}

/* ------------------------------------------------------------ marketplace */

// Who may see open orders, and the only pickup state they may see.
async function participant(req) {
  const settings = await settingsService.read();
  if (!settings.marketplaceEnabled) throw fail("The open order list is switched off by Head Office.", 403, "MARKETPLACE_DISABLED");
  const user = await User.findById(req.user?._id).select(RIDER_SELECT + " managerCode").lean();
  if (user?.status !== "ACTIVE") throw fail("Your account is not active.", 403, "FORBIDDEN");
  if (user.role === "DELIVERY_MANAGER") {
    const office = isId(user.deliveryOfficeId) ? await DeliveryOffice.findById(user.deliveryOfficeId).lean() : null;
    if (!office || office.status === "INACTIVE" || !office.state) throw fail("You need an active Delivery Office to see open orders.", 403, "OFFICE_REQUIRED");
    return { kind: "MANAGER", user, office, state: office.state };
  }
  if (user.role !== "DELIVERY_RIDER" || riderTypeOf(user) !== "INDEPENDENT_RIDER") {
    throw fail("Open orders are for approved Independent Riders and Delivery Managers.", 403, "FORBIDDEN");
  }
  if (!settings.independentRidersEnabled) throw fail("Independent rider operations are switched off by Head Office.", 403, "INDEPENDENT_RIDERS_DISABLED");
  if (user.riderVerificationStatus !== "VERIFIED") throw fail("Head Office has not approved your rider account yet.", 403, "RIDER_NOT_APPROVED");
  return { kind: "RIDER", user, state: user.riderState };
}

// A manager never takes an order already attributed to another office.
const openFilter = (who) => ({
  status: "PENDING", paymentStatus: "PAID", pickupState: stateMatch(who.state),
  assignedRiderId: null, marketplaceClaim: null,
  ...(who.kind === "MANAGER" ? { officeId: { $in: [null, who.office._id] } } : {}),
});

const summary = (order) => ({
  _id: order._id,
  pickupArea: [order.pickupLga, order.pickupState].filter(Boolean).join(", "),
  destinationArea: [order.deliveryLga, order.deliveryState].filter(Boolean).join(", "),
  packageCategory: order.packageCategory || "GENERAL",
  deliveryFee: money(order.deliveryFee),
  estimatedDistanceKm: null,
  createdAt: order.createdAt,
});

async function listOpen(req) {
  const who = await participant(req);
  if (who.kind === "RIDER" && who.user.availabilityStatus !== "ONLINE") {
    return { orders: [], online: false, riders: [] };
  }
  const [orders, riders] = await Promise.all([
    Delivery.find(openFilter(who))
      .select("pickupLga pickupState deliveryLga deliveryState packageCategory deliveryFee createdAt")
      .sort({ createdAt: 1 }).limit(100).lean(),
    who.kind === "MANAGER"
      ? User.find({ ...eligibleRiderFilter(), deliveryOfficeId: who.office._id }).select("fullName riderId").limit(100).lean()
      : [],
  ]);
  return { orders: orders.map(summary), online: true, riders };
}

async function acceptOpen(req) {
  const who = await participant(req);
  if (!isId(req.params.id)) throw fail("Invalid delivery ID.");
  const taken = () => fail("This order is no longer available.", 409, "ORDER_TAKEN");
  const now = new Date();
  try {
    return await transaction(async (session) => {
      const filter = { _id: req.params.id, ...openFilter(who) };
      const set = {};
      let rider = null;
      if (who.kind === "RIDER") {
        rider = await User.findOneAndUpdate({ _id: who.user._id, ...eligibleRiderFilter(), deliveryOfficeId: null },
          { $set: { availabilityStatus: "BUSY" }, $inc: { totalAssignedDeliveries: 1, totalAcceptedDeliveries: 1 } },
          { session, returnDocument: "after" });
        if (!rider) throw fail("Go online before accepting an order.", 409, "RIDER_OFFLINE");
      } else {
        const office = who.office;
        Object.assign(set, {
          officeId: office._id, branchId: office.branchId || null, responsibleManagerId: who.user._id,
          officeSnapshot: { officeId: office._id, officeCode: office.officeCode || "", name: office.name || "",
            state: office.state || "", lga: office.lga || "", address: office.address || "", contactPhone: office.contactPhone || "" },
          managerSnapshot: { managerId: who.user._id, managerCode: who.user.managerCode || "", fullName: who.user.fullName || "", phone: who.user.phone || "" },
          marketplaceClaim: { officeId: office._id, managerId: who.user._id, claimedAt: now },
        });
        if (req.body?.riderId) {
          rider = isId(req.body.riderId) && await User.findOne({ ...eligibleRiderFilter({ riderId: req.body.riderId }), deliveryOfficeId: office._id }).session(session);
          if (!rider) throw fail("Choose an online, verified rider from your office.", 409, "RIDER_NOT_ELIGIBLE");
        }
      }
      if (rider) {
        Object.assign(set, {
          assignedRiderId: rider._id, riderName: rider.fullName || "", riderPhone: rider.phone || "",
          assignedBy: who.user._id, assignedAt: now, assignmentEventId: crypto.randomUUID(),
          status: who.kind === "RIDER" ? "ACCEPTED" : "ASSIGNED",
          ...(who.kind === "RIDER" ? { acceptedAt: now, riderAcceptedAt: now } : {}),
        });
      }
      const order = await Delivery.findOneAndUpdate(filter, {
        $set: set,
        $push: { statusHistory: { status: set.status || "PENDING", actorId: who.user._id, actorRole: who.user.role, at: now,
          note: who.kind === "RIDER" ? "Accepted from the open order list." : `Taken by ${who.office.name}.` } },
      }, { session, returnDocument: "after" }).lean();
      if (!order) throw taken();
      return { order };
    });
  } catch (error) {
    if (error?.code === 112 || error?.hasErrorLabel?.("TransientTransactionError")) throw taken();
    throw error;
  }
}

/* ------------------------------------------------------------- remittance */

async function declareRemittance(req) {
  const rider = await currentRider(req);
  if (!isId(req.params.id)) throw fail("Invalid delivery ID.");
  const method = upper(req.body?.method);
  const reference = text(req.body?.reference, 120);
  if (!["CASH", "POS", "BANK_TRANSFER"].includes(method)) throw fail("Choose how you remitted: Cash, POS or Bank Transfer.");
  if (method !== "CASH" && !reference) throw fail("Enter the payment reference.");
  const mine = { _id: req.params.id, $or: [{ createdByRiderId: rider._id }, { assignedRiderId: rider._id }] };
  const current = await Delivery.findOne(mine).lean();
  if (!current) throw fail("Delivery not found.", 404);
  if (current.cashCollection?.verificationStatus === "PENDING_VERIFICATION") return { order: current, duplicate: true };
  if (!OFFLINE_SOURCES.includes(current.orderSource) || current.paymentStatus !== "UNPAID" || current.status === "CANCELLED") {
    throw fail("There is no cash to remit for this order.", 409, "REMITTANCE_NOT_ALLOWED");
  }
  const now = new Date();
  // Declaring is not paying: the order stays UNPAID until staff verify it.
  const order = await Delivery.findOneAndUpdate(
    { ...mine, paymentStatus: "UNPAID", "cashCollection.verificationStatus": { $ne: "PENDING_VERIFICATION" } },
    { $set: {
      "cashCollection.collectedByRider": true, "cashCollection.collectedAmount": money(current.deliveryFee),
      "cashCollection.collectedAt": current.cashCollection?.collectedAt || now,
      "cashCollection.verificationStatus": "PENDING_VERIFICATION", "cashCollection.declaredMethod": method,
      "cashCollection.declaredReference": reference, "cashCollection.declaredAt": now,
      "cashCollection.declaredByRiderId": rider._id, "cashCollection.rejectionReason": "",
    } }, { returnDocument: "after" }).lean();
  if (!order) throw fail("This order changed. Refresh and try again.", 409);
  await writeDeliveryAudit(req, { action: "RIDER_REMITTANCE_DECLARED", entityType: "Delivery", entityId: order._id,
    officeId: order.officeId, summary: `Rider declared ${method} remittance for ${order.trackingNumber}`,
    metadata: { amount: order.deliveryFee, method, reference } });
  return { order };
}

async function myRemittances(req) {
  const rider = await currentRider(req);
  const orders = await Delivery.find({
    $or: [{ createdByRiderId: rider._id }, { assignedRiderId: rider._id }],
    orderSource: { $in: OFFLINE_SOURCES }, status: { $ne: "CANCELLED" },
  }).select("trackingNumber deliveryFee paymentStatus paymentMethod status cashCollection createdAt")
    .sort({ createdAt: -1 }).limit(200).lean();
  return { orders };
}

/* ------------------------------------------------------------ Head Office */

function requireHeadOffice(req) {
  if (!req.staffAccess?.isHeadOffice) throw fail("Head Office access is required.", 403, "FORBIDDEN");
}

const VIEWS = {
  all: {},
  office: { deliveryOfficeId: { $ne: null } },
  independent: { riderType: "INDEPENDENT_RIDER", deliveryOfficeId: null },
  unassigned: { riderType: { $ne: "INDEPENDENT_RIDER" }, deliveryOfficeId: null },
  pending: { riderVerificationStatus: "PENDING" },
  online: { availabilityStatus: { $in: ["ONLINE", "BUSY"] }, status: "ACTIVE" },
  offline: { availabilityStatus: { $nin: ["ONLINE", "BUSY"] } },
  suspended: { $or: [{ status: { $in: ["SUSPENDED", "BLOCKED"] } }, { riderVerificationStatus: "SUSPENDED" }] },
};

async function officesFor(riders) {
  const ids = [...new Set(riders.map((r) => String(r.deliveryOfficeId || "")).filter(isId))];
  const offices = await DeliveryOffice.find({ _id: { $in: ids } }).select("name officeCode state lga assignedManagerId").lean();
  const managers = await User.find({ _id: { $in: offices.map((o) => o.assignedManagerId).filter(Boolean) } }).select("fullName phone").lean();
  const managerById = new Map(managers.map((m) => [String(m._id), m]));
  // Offices without a named manager still show the active manager linked to them.
  const linked = await User.find({ role: "DELIVERY_MANAGER", status: "ACTIVE", deliveryOfficeId: { $in: ids } })
    .select("fullName deliveryOfficeId").lean();
  const linkedByOffice = new Map(linked.map((m) => [String(m.deliveryOfficeId), m.fullName]));
  return new Map(offices.map((o) => [String(o._id), {
    ...o, managerName: managerById.get(String(o.assignedManagerId))?.fullName || linkedByOffice.get(String(o._id)) || "",
  }]));
}

function present(rider, offices) {
  const office = offices.get(String(rider.deliveryOfficeId || ""));
  const { riderOfficeHistory, riderApplication, ...rest } = rider;
  return {
    ...rest, riderType: riderTypeOf(rider), officeName: office?.name || "", managerName: office?.managerName || "",
    officeState: office?.state || rider.riderState || rider.state || "", officeLga: office?.lga || rider.riderLga || rider.lga || "",
  };
}

async function listRiders(req) {
  requireHeadOffice(req);
  const view = VIEWS[text(req.query.view, 20)] ? text(req.query.view, 20) : "all";
  const base = { role: "DELIVERY_RIDER" };
  const and = [base, VIEWS[view]];
  const search = text(req.query.search, 60);
  if (search) {
    const pattern = new RegExp(escapeRegex(search), "i");
    and.push({ $or: [{ fullName: pattern }, { phone: pattern }, { riderId: pattern }] });
  }
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const [riders, total, counts] = await Promise.all([
    User.find({ $and: and }).select(RIDER_SELECT).sort({ createdAt: -1 }).skip((page - 1) * 50).limit(50).lean(),
    User.countDocuments({ $and: and }),
    Promise.all(Object.entries(VIEWS).map(async ([name, filter]) => [name, await User.countDocuments({ $and: [base, filter] })])),
  ]);
  const offices = await officesFor(riders);
  const activeOffices = await DeliveryOffice.find({ status: { $ne: "INACTIVE" } }).select("name officeCode state lga").sort({ name: 1 }).lean();
  return { view, page, total, counts: Object.fromEntries(counts), riders: riders.map((r) => present(r, offices)), offices: activeOffices };
}

async function findRider(id, extra = "") {
  if (!isId(id)) throw fail("Invalid rider ID.");
  const rider = await User.findOne({ _id: id, role: "DELIVERY_RIDER" }).select(RIDER_SELECT + extra).lean();
  if (!rider) throw fail("Rider not found.", 404);
  return rider;
}

async function profile(req) {
  requireHeadOffice(req);
  const rider = await findRider(req.params.id, " +riderDocumentAssets");
  const mine = { assignedRiderId: rider._id };
  const [offices, deliveries, statusRows, remittances] = await Promise.all([
    officesFor([rider]),
    Delivery.find(mine).select("trackingNumber status paymentStatus deliveryFee orderSource createdAt deliveredAt riderCommissionAmount")
      .sort({ createdAt: -1 }).limit(50).lean(),
    Delivery.aggregate([{ $match: mine }, { $group: { _id: "$status", count: { $sum: 1 },
      paidRevenue: { $sum: { $cond: [{ $eq: ["$paymentStatus", "PAID"] }, "$deliveryFee", 0] } },
      riderEarnings: { $sum: { $cond: [{ $eq: ["$riderCommissionCredited", true] }, "$riderCommissionAmount", 0] } } } }]),
    Delivery.find({ $or: [{ createdByRiderId: rider._id }, mine], "cashCollection.collectedByRider": true })
      .select("trackingNumber deliveryFee paymentStatus cashCollection").sort({ createdAt: -1 }).limit(50).lean(),
  ]);
  const links = [];
  for (const asset of rider.riderDocumentAssets || []) {
    let url = "";
    try {
      url = documents.buildSignedUrl({ assetId: asset.assetId, resourceType: asset.resourceType,
        format: asset.mimeType === "application/pdf" ? "pdf" : asset.mimeType === "image/png" ? "png" : "jpg" });
    } catch (_) { /* storage not configured: list the document without a link */ }
    links.push({ docType: asset.docType, uploadedAt: asset.uploadedAt, url });
  }
  delete rider.riderDocumentAssets;
  const sum = (key) => money(statusRows.reduce((total, row) => total + (row[key] || 0), 0));
  return {
    rider: present(rider, offices), application: rider.riderApplication || null,
    assignmentHistory: rider.riderOfficeHistory || [], documents: links, deliveries,
    performance: {
      total: statusRows.reduce((n, row) => n + row.count, 0),
      byStatus: Object.fromEntries(statusRows.map((row) => [row._id, row.count])),
      paidRevenue: sum("paidRevenue"), riderEarnings: sum("riderEarnings"),
    },
    remittances,
  };
}

const audit = (req, rider, action, summaryText, metadata = {}) => writeDeliveryAudit(req, {
  action, entityType: "User", entityId: rider._id, officeId: rider.deliveryOfficeId || null,
  summary: `${summaryText}: ${rider.fullName || rider.riderId}`, metadata,
});

// Assign and transfer reuse the established office transfer and its history.
async function assignOffice(req) {
  requireHeadOffice(req);
  await riderService.transferRiderBetweenOffices(req);
  await User.updateOne({ _id: req.params.id, role: "DELIVERY_RIDER" }, { $set: { riderType: "OFFICE_RIDER" } });
  return profile(req);
}

async function removeOffice(req) {
  requireHeadOffice(req);
  const reason = text(req.body?.reason, 300);
  if (!reason) throw fail("Give a reason for removing the office assignment.");
  const rider = await findRider(req.params.id);
  if (!rider.deliveryOfficeId) throw fail("This rider has no office assignment.", 409);
  if (await Delivery.exists({ assignedRiderId: rider._id, status: { $in: ACTIVE_JOBS } })) {
    throw fail("Reassign this rider's active deliveries first.", 409, "ACTIVE_DELIVERIES");
  }
  const now = new Date();
  const history = (rider.riderOfficeHistory || []).map((h) => h.unassignedAt ? h : { ...h, unassignedAt: now, reason });
  await User.updateOne({ _id: rider._id }, {
    $set: { deliveryOfficeId: null, branchId: null, availabilityStatus: "OFFLINE", riderOfficeHistory: history },
    $unset: { riderType: "" },
  });
  await audit(req, rider, "RIDER_OFFICE_REMOVED", "Head Office removed the office assignment", { reason });
  return profile(req);
}

// Approve or reject an independent rider. Never applies to an office rider.
async function decide(req) {
  requireHeadOffice(req);
  const decision = upper(req.body?.decision);
  if (!["APPROVE", "REJECT"].includes(decision)) throw fail("Decision must be APPROVE or REJECT.");
  const note = text(req.body?.note, 300);
  if (decision === "REJECT" && !note) throw fail("Give a reason for rejecting this rider.");
  const rider = await findRider(req.params.id);
  if (rider.deliveryOfficeId) throw fail("This is an office rider. Remove the office assignment first.", 409);
  if (decision === "APPROVE" && rider.riderType !== "INDEPENDENT_RIDER" && req.body?.confirmIndependent !== true) {
    throw fail("This rider did not apply as independent. Confirm that you checked their identity and documents.", 409, "CONFIRMATION_REQUIRED");
  }
  const approved = decision === "APPROVE";
  const now = new Date();
  await User.updateOne({ _id: rider._id }, { $set: {
    riderType: "INDEPENDENT_RIDER", branchId: null, availabilityStatus: "OFFLINE",
    riderVerificationStatus: approved ? "VERIFIED" : "REJECTED", riderVerificationNote: note || null,
    riderVerifiedBy: approved ? req.user._id : null, riderVerifiedAt: approved ? now : null,
    riderApplication: { ...(rider.riderApplication || {}), decision: approved ? "APPROVED" : "REJECTED", reviewedAt: now, reviewedBy: req.user._id, note },
  } });
  await audit(req, rider, approved ? "INDEPENDENT_RIDER_APPROVED" : "INDEPENDENT_RIDER_REJECTED",
    `Head Office ${approved ? "approved" : "rejected"} an independent rider`, { note });
  return profile(req);
}

async function setStatus(req) {
  requireHeadOffice(req);
  const status = upper(req.body?.status);
  if (!["ACTIVE", "SUSPENDED"].includes(status)) throw fail("Status must be ACTIVE or SUSPENDED.");
  const rider = await findRider(req.params.id);
  await User.updateOne({ _id: rider._id }, { $set: { status, ...(status === "SUSPENDED" ? { availabilityStatus: "OFFLINE" } : {}) } });
  await audit(req, rider, status === "ACTIVE" ? "RIDER_ACTIVATED" : "RIDER_SUSPENDED",
    `Head Office ${status === "ACTIVE" ? "activated" : "suspended"} a rider`, { reason: text(req.body?.reason, 300) });
  return profile(req);
}

async function monitor(req) {
  requireHeadOffice(req);
  const fields = "trackingNumber status paymentStatus paymentMethod deliveryFee priceBreakdown orderSource pickupState pickupLga " +
    "deliveryState deliveryLga officeId officeSnapshot.name assignedRiderId riderName createdByRiderId cashCollection marketplaceClaim createdAt";
  const [open, active, negotiated, remittances] = await Promise.all([
    Delivery.find({ status: "PENDING", paymentStatus: "PAID", assignedRiderId: null }).select(fields).sort({ createdAt: 1 }).limit(100).lean(),
    Delivery.find({ status: { $in: ["ASSIGNED", "ACCEPTED"] } }).select(fields).sort({ createdAt: -1 }).limit(100).lean(),
    Delivery.find({ "priceBreakdown.source": "NEGOTIATED" }).select(fields).sort({ createdAt: -1 }).limit(100).lean(),
    Delivery.find({ "cashCollection.verificationStatus": "PENDING_VERIFICATION" }).select(fields).sort({ "cashCollection.declaredAt": 1 }).limit(200).lean(),
  ]);
  return { open, active, negotiated, remittances };
}

async function reassign(req) {
  requireHeadOffice(req);
  if (!isId(req.params.id) || !isId(req.body?.riderId)) throw fail("Select an order and a rider.");
  const rider = await User.findOne(eligibleRiderFilter({ riderId: req.body.riderId }));
  if (!rider) throw fail("Choose an online, verified rider.", 409, "RIDER_NOT_ELIGIBLE");
  if (riderTypeOf(rider) === "UNASSIGNED") throw fail("This rider is not assigned to an office or approved as independent.", 409, "RIDER_NOT_ELIGIBLE");
  const now = new Date();
  const before = await Delivery.findOne({ _id: req.params.id, status: { $in: ["PENDING", "ASSIGNED", "ACCEPTED"] } }).lean();
  if (!before) throw fail("Only orders that have not been picked up can be reassigned.", 409);
  const office = rider.deliveryOfficeId ? await DeliveryOffice.findById(rider.deliveryOfficeId).lean() : null;
  const order = await Delivery.findOneAndUpdate(
    { _id: before._id, status: before.status, assignedRiderId: before.assignedRiderId || null },
    { $set: {
      assignedRiderId: rider._id, riderName: rider.fullName || "", riderPhone: rider.phone || "", status: "ASSIGNED",
      assignedBy: req.user._id, assignedAt: now, assignmentEventId: crypto.randomUUID(),
      officeId: office?._id || null, branchId: office?.branchId || null,
      officeSnapshot: office ? { officeId: office._id, officeCode: office.officeCode || "", name: office.name || "", state: office.state || "" } : null,
    }, $push: { assignmentHistory: { riderId: rider._id, previousRiderId: before.assignedRiderId || null, actorId: req.user._id, assignedAt: now,
      action: before.assignedRiderId ? "REASSIGNED" : "ASSIGNED" } } },
    { returnDocument: "after" }).lean();
  if (!order) throw fail("This order changed. Refresh and try again.", 409);
  if (before.assignedRiderId && String(before.assignedRiderId) !== String(rider._id)) {
    await require("./riderAvailability.service").releaseBusyRider(before.assignedRiderId);
  }
  await writeDeliveryAudit(req, { action: "ORDER_REASSIGNED", entityType: "Delivery", entityId: order._id, officeId: order.officeId,
    summary: `Head Office assigned ${order.trackingNumber} to ${order.riderName}`, metadata: { previousRiderId: before.assignedRiderId || null } });
  return { order };
}

async function rejectRemittance(req) {
  const reason = text(req.body?.reason, 300);
  if (!reason) throw fail("Give a reason for rejecting this remittance.");
  if (!isId(req.params.id)) throw fail("Invalid delivery ID.");
  const current = await Delivery.findById(req.params.id);
  const officeId = String(req.user?.deliveryOfficeId || "");
  if (!current || (!req.staffAccess?.isHeadOffice && (!officeId || String(current.officeId || "") !== officeId))) {
    throw fail("Delivery not found in your office.", 404);
  }
  const order = await Delivery.findOneAndUpdate(
    { _id: current._id, paymentStatus: "UNPAID", "cashCollection.verificationStatus": "PENDING_VERIFICATION" },
    { $set: { "cashCollection.verificationStatus": "REJECTED", "cashCollection.rejectionReason": reason } },
    { returnDocument: "after" }).lean();
  if (!order) throw fail("There is no remittance waiting on this order.", 409);
  await writeDeliveryAudit(req, { action: "RIDER_REMITTANCE_REJECTED", entityType: "Delivery", entityId: order._id,
    officeId: order.officeId, summary: `Rejected remittance for ${order.trackingNumber}`, metadata: { reason } });
  return { order };
}

async function getSettings(req) {
  requireHeadOffice(req);
  const [settings, standard] = await Promise.all([settingsService.read(), require("./deliveryPricing.service").intraState()]);
  return { settings, standard };
}

async function putSettings(req) {
  requireHeadOffice(req);
  if (req.body?.confirmed !== true) throw fail("Confirm this change before applying it.", 400, "CONFIRMATION_REQUIRED");
  return transaction(async (session) => {
    const doc = await Settings.findOne({ key: "GLOBAL_SETTINGS" }).select("riderNetwork").session(session).lean();
    if (!doc) throw fail("Company settings must be initialized first.", 503, "SETTINGS_NOT_INITIALIZED");
    const current = await settingsService.read(session);
    if (req.body.expectedVersion !== current.version) throw fail("These settings changed. Refresh before editing.", 409, "SETTINGS_CONFLICT");
    const next = { ...settingsService.sanitize(req.body, current), version: current.version + 1, updatedAt: new Date(), updatedBy: req.user._id };
    await Settings.updateOne({ _id: doc._id }, { $set: { riderNetwork: next } }, { session });
    await require("../models/adminAuditLog.model").create([{
      actorId: req.user._id, actorRole: req.user.role, actorName: req.user.fullName || "",
      action: "FINTECH_OPERATION", reason: "Confirmed rider network and delivery pricing settings change",
      previousData: current, newData: next, metadata: { category: "DELIVERY_PRICING", operation: "RIDER_NETWORK_SETTINGS_UPDATED" },
    }], { session });
    return { settings: next };
  });
}

module.exports = {
  riderTypeOf, apply, me, listOpen, acceptOpen, declareRemittance, myRemittances, rejectRemittance,
  listRiders, profile, assignOffice, removeOffice, decide, setStatus, monitor, reassign, getSettings, putSettings,
};
