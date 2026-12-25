"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
assert(!process.env.MONGODB_URI && !process.env.MONGO_URI, "Strip production database credentials.");
process.env.JWT_SECRET = "isolated-printing-fixture-not-production";
const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const User = require("../models/user.model");
const Delivery = require("../models/delivery.model");
const { DeliveryAuditLog } = require("../models/deliveryCenter.models");
const lpnModels = require("../models/logisticsPartner.models");
const { signPartnerJwt } = require("../services/logisticsPartner/lpnAuth.service");
const printDoc = require("../services/printDocument.service");

let replica, server, base, owner, stranger, head, rider, otherRider, order, partnerOrder, partnerStaff, foreignStaff, branchStaff;
const token = (user) => jwt.sign({ id: user._id }, process.env.JWT_SECRET);
async function call(route, auth, body) {
  const res = await fetch(base + route, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get("content-type") || "";
  return { status: res.status, body: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}
const pageBox = (pdf) => pdf.toString("latin1").match(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/).slice(1).map(Number);
const pages = (pdf) => (pdf.toString("latin1").match(/\/Type \/Page\b(?!s)/g) || []).length;
// Schema-independent fixtures: only the fields printing reads matter here.
const insert = async (Model, doc) => {
  const _id = new mongoose.Types.ObjectId();
  await Model.collection.insertOne({ _id, createdAt: new Date(), updatedAt: new Date(), ...doc });
  return Model.findById(_id).lean();
};

before(async () => {
  replica = await MongoMemoryReplSet.create({ binary: { version: "7.0.14" }, replSet: { count: 1 }, instanceOpts: [{ args: ["--nounixsocket"] }] });
  await mongoose.connect(replica.getUri("printing_isolated"));
  const make = (phone, extra) => insert(User, { fullName: `User ${phone}`, phone, status: "ACTIVE", role: "CUSTOMER", walletBalance: 500, ...extra });
  owner = await make("08031000001");
  stranger = await make("08031000002");
  head = await make("08031000003", { role: "HEAD_OFFICE" });
  rider = await make("08031000004", { role: "DELIVERY_RIDER" });
  otherRider = await make("08031000005", { role: "DELIVERY_RIDER" });
  order = await insert(Delivery, {
    trackingNumber: "SPD-2026-000123", customerId: owner._id, assignedRiderId: rider._id,
    senderName: "Amina Bello", senderPhone: "08031000001", pickupAddress: "12 Kofar Mata Road", pickupLga: "Kano Municipal", pickupState: "Kano",
    receiverName: "Chinedu Okafor", receiverPhone: "08039999999", deliveryAddress: "4 Allen Avenue", deliveryLga: "Ikeja", deliveryState: "Lagos",
    packageName: "Documents", packageDescription: "Sealed envelope", packageQuantity: 1, packageWeight: 1,
    deliveryFee: 3500, paymentStatus: "PAID", paymentMethod: "WALLET", status: "PENDING",
  });

  const partner = (id) => insert(lpnModels.LogisticsPartner, { partnerId: id, companyName: `${id} Logistics`, slug: id.toLowerCase(), status: "ACTIVE", supportPhone: "08030000000", officeAddress: "Kano" });
  await partner("LP-ONE");
  await partner("LP-TWO");
  const branchA = new mongoose.Types.ObjectId(), branchB = new mongoose.Types.ObjectId();
  const member = (partnerId, email, extra) => insert(lpnModels.PartnerMembership, { partnerId, email, fullName: email, phone: email, status: "ACTIVE", tokenVersion: 1, mustChangePassword: false, role: "LOGISTICS_PARTNER_STAFF", permissions: [], ...extra });
  partnerStaff = await member("LP-ONE", "a@one.test", { branchId: branchA });
  branchStaff = await member("LP-ONE", "b@one.test", { branchId: branchB });
  foreignStaff = await member("LP-TWO", "c@two.test", {});
  partnerOrder = await insert(lpnModels.PartnerDeliveryOrder, {
    partnerId: "LP-ONE", branchId: branchA, trackingNumber: "LPN-000001", senderName: "S", senderPhone: "1", senderAddress: "A", pickupState: "Kano",
    receiverName: "R", receiverPhone: "2", receiverAddress: "B", destinationState: "Kano", packageDescription: "Box", totalAmount: 2000, paymentStatus: "UNPAID", status: "PENDING",
  });

  const app = express();
  app.use(express.json());
  app.use("/printing", require("../routes/printing.routes"));
  app.use("/partners", require("../routes/logisticsPartner.routes"));
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await replica?.stop();
});

test("every document type renders on every paper size on one page", async () => {
  const record = await printDoc.recordFromDelivery(order);
  for (const type of printDoc.DOC_TYPES) {
    for (const size of Object.keys(printDoc.SIZES)) {
      if (printDoc.LABEL_SIZES.includes(size) && (type === "receipt" || type === "waybill")) {
        await assert.rejects(printDoc.renderPrintDocument(record, { type, size }), /A4, 80mm or 58mm/);
        continue;
      }
      const pdf = await printDoc.renderPrintDocument(record, { type, size });
      const [w, h] = pageBox(pdf);
      assert.equal(Math.round(w * 25.4 / 72), printDoc.SIZES[size].w, `${type} ${size} width`);
      assert.equal(pages(pdf), 1, `${type} ${size} pages`);
      if (printDoc.SIZES[size].h === null) assert(h < 900, `${type} ${size} roll length ${h}`);
      else assert.equal(Math.round(h * 25.4 / 72), printDoc.SIZES[size].h);
    }
  }
});

test("copies repeat the page", async () => {
  const record = await printDoc.recordFromDelivery(order);
  assert.equal(pages(await printDoc.renderPrintDocument(record, { type: "receipt", size: "80mm", copies: 3 })), 3);
  assert.equal(pages(await printDoc.renderPrintDocument(record, { type: "label", size: "100x150", copies: 2 })), 2);
});

test("delivery, head office and rider scopes are isolated", async () => {
  const url = (scope) => `/printing/${scope}/${order._id}/document.pdf?type=waybill&size=80mm`;
  assert.equal((await call(url("delivery"))).status, 401);
  assert.equal((await call(url("delivery"), token(owner))).status, 200);
  assert.equal((await call(url("delivery"), token(head))).status, 200);
  assert.equal((await call(url("delivery"), token(stranger))).status, 403);
  assert.equal((await call(url("rider"), token(rider))).status, 200);
  assert.equal((await call(url("rider"), token(otherRider))).status, 403);
  assert.equal((await call(url("rider"), token(stranger))).status, 403);
  assert.equal((await call(url("center"), token(stranger))).status, 403);
  assert.equal((await call(url("center"), token(head))).status, 200);
});

test("partner documents are limited to the tenant and branch, including old receipt links", async () => {
  const url = `/printing/partner/${partnerOrder._id}/document.pdf?type=label&size=100x150`;
  const oldUrl = `/partners/portal/orders/${partnerOrder._id}/receipt.pdf`;
  assert.equal((await call(url, signPartnerJwt(partnerStaff))).status, 200);
  for (const other of [branchStaff, foreignStaff]) {
    assert.equal((await call(url, signPartnerJwt(other))).status, 404);
    assert.equal((await call(oldUrl, signPartnerJwt(other))).status, 404);
  }
  assert.equal((await call(url, token(owner))).status, 403);
});

test("print and reprint are recorded without touching the delivery or wallet", async () => {
  const before_ = JSON.stringify([await Delivery.findById(order._id).lean(), await User.findById(owner._id).lean()]);
  const event = { action: "print", docType: "receipt", size: "80mm", method: "usb", result: "failed", copies: 2 };
  const url = `/printing/delivery/${order._id}/events`;
  assert.equal((await call(url, token(owner), event)).body.data.action, "DOCUMENT_PRINT");
  assert.equal((await call(url, token(owner), { ...event, result: "sent" })).body.data.action, "DOCUMENT_PRINT", "a failed attempt is not a print");
  assert.equal((await call(url, token(owner), { ...event, result: "sent" })).body.data.action, "DOCUMENT_REPRINT");
  assert.equal((await call(url, token(stranger), event)).status, 403);
  assert.equal((await call(url, token(owner), { ...event, result: "printed" })).status, 400);
  assert.equal((await call(url, token(owner))).body.data.length, 3);
  assert.equal(await DeliveryAuditLog.countDocuments(), 3);
  assert.equal(await Delivery.countDocuments(), 1);
  assert.equal(JSON.stringify([await Delivery.findById(order._id).lean(), await User.findById(owner._id).lean()]), before_);
});

test("barcode carries a valid Code 128 checksum and stop pattern", () => {
  const widths = printDoc.code128Widths("SPD-2026-000123");
  assert.equal(widths.length, (15 + 2) * 6 + 7);
  assert.deepEqual(widths.slice(-7), [2, 3, 3, 1, 1, 1, 2]);
});
