const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const User = require("../models/user.model");
const Delivery = require("../models/delivery.model");
const Settings = require("../models/appSettings.model");
const RiderWalletLedger = require("../models/riderWalletLedger.model");
const { DeliveryOffice } = require("../models/deliveryCenter.models");
const storage = require("../services/amanaDocument.service");

const stored = [];
storage.uploadOne = async (file) => { stored.push(file.mimetype); return { assetId: `private/${stored.length}`, mimeType: file.mimetype, resourceType: "image" }; };
storage.destroyOne = async () => ({});
storage.buildSignedUrl = ({ assetId }) => `https://signed.example/${assetId}`;

let mongo, server, base, head, office, sequence = 0;
const user = (role, extra = {}) => {
  sequence += 1;
  return User.create({ fullName: `${role} ${sequence}`, phone: `080900${String(sequence).padStart(5, "0")}`,
    email: `u${sequence}@network.test`, password: "Password123!", role, status: "ACTIVE", ...extra });
};
const independent = (extra = {}) => user("DELIVERY_RIDER", { riderType: "INDEPENDENT_RIDER", riderState: "KANO",
  riderVerificationStatus: "VERIFIED", availabilityStatus: "ONLINE", ...extra });
const openOrder = (extra = {}) => {
  sequence += 1;
  return Delivery.create({ customerId: new mongoose.Types.ObjectId(), trackingNumber: `SP-NW-${sequence}`,
    pickupAddress: "12 Secret Street", deliveryAddress: "8 Hidden Close", pickupState: "KANO", pickupLga: "Nassarawa",
    deliveryState: "KANO", deliveryLga: "Fagge", senderName: "Private Sender", senderPhone: "08031112222",
    receiverName: "Private Receiver", receiverPhone: "08033334444", packageName: "Documents",
    packageDescription: "Call 08035556666", status: "PENDING", paymentStatus: "PAID", ...extra });
};
const api = async (actor, method, path, body, headers = {}) => {
  const auth = actor ? { Authorization: `Bearer ${jwt.sign({ id: String(actor._id), authTokenVersion: Number(actor.authTokenVersion || 0) }, process.env.JWT_SECRET)}` } : {};
  const form = body instanceof FormData;
  const res = await fetch(`${base}${path}`, { method,
    headers: { ...auth, ...(body && !form ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? (form ? body : JSON.stringify(body)) : undefined });
  const json = await res.json();
  return { status: res.status, body: json, data: json.data };
};
const order = (actor, extra = {}) => api(actor, "POST", "/api/rider/deliveries", {
  senderName: "Walk In", senderPhone: "08031110000", receiverName: "Receiver", receiverPhone: "08031110001",
  pickupAddress: "1 Road", deliveryAddress: "2 Road", pickupState: "KANO", packageDescription: "Box",
  prohibitedItemsDeclarationAccepted: true, ...extra });

test.before(async () => {
  process.env.JWT_SECRET = "rider-network-test-secret";
  process.env.COMMISSION_ENABLED = "true";
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(mongo.getUri(), { dbName: "rider-network-tests" });
  const app = express();
  app.use(express.json());
  app.use("/api/rider-network", require("../routes/riderNetwork.routes"));
  app.use("/api/rider", require("../routes/rider.routes"));
  app.use("/api/delivery-center", require("../routes/deliveryCenter.routes"));
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
  server = await new Promise((resolve) => { const l = app.listen(0, "127.0.0.1", () => resolve(l)); });
  base = `http://127.0.0.1:${server.address().port}`;
  await Settings.create({ key: "GLOBAL_SETTINGS" });
  head = await user("HEAD_OFFICE");
  office = await DeliveryOffice.create({ officeCode: "KAN1", name: "Kano Office", state: "KANO", lga: "Fagge", address: "1 Office Road", contactPhone: "08030000000", createdBy: head._id });
});
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

test("independent sign-up is stored pending, cannot operate, then Head Office approves it", async () => {
  const jpeg = new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])], { type: "image/jpeg" });
  const form = (extra = {}) => {
    const f = new FormData();
    for (const [k, v] of Object.entries({ fullName: "Musa Independent", phone: "08077770001", email: "musa@network.test",
      state: "Kano", lga: "Fagge", address: "4 Home Road", vehicleType: "MOTORCYCLE", plateNumber: "abc-123", passcode: "123456", ...extra })) f.set(k, v);
    for (const name of ["profilePhoto", "identityDocument", "drivingLicence", "vehicleDocument"]) f.set(name, jpeg, `${name}.jpg`);
    return f;
  };
  const missing = form(); missing.delete("identityDocument");
  assert.equal((await api(null, "POST", "/api/rider-network/apply", missing)).status, 400);
  const created = await api(null, "POST", "/api/rider-network/apply", form({ role: "HEAD_OFFICE", riderVerificationStatus: "VERIFIED" }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const rider = await User.findOne({ phone: "08077770001" });
  assert.equal(rider.role, "DELIVERY_RIDER");
  assert.equal(rider.riderVerificationStatus, "PENDING");
  assert.equal((await api(null, "POST", "/api/rider-network/apply", form())).status, 409);
  assert.equal((await order(rider)).body.code, "RIDER_NOT_APPROVED");
  assert.equal((await api(rider, "GET", "/api/rider-network/marketplace")).status, 403);
  const listed = await api(head, "GET", "/api/rider-network/admin/riders?view=pending");
  assert.ok(listed.data.riders.some((r) => r.phone === "08077770001" && r.riderType === "INDEPENDENT_RIDER"));
  assert.ok(!JSON.stringify(listed.body).includes("private/"));
  assert.equal((await api(rider, "GET", "/api/rider-network/admin/riders")).status, 403);
  const approved = await api(head, "POST", `/api/rider-network/admin/riders/${rider._id}/decision`, { decision: "APPROVE" });
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.data.documents.length, 4);
});

test("an approved independent rider creates a negotiated order without an office, within limits", async () => {
  const rider = await independent();
  assert.equal((await order(rider, { deliveryFee: 100 })).body.code, "DELIVERY_FEE_OUT_OF_RANGE");
  const standard = await order(rider, { senderPhone: "08031110009" });
  assert.equal(standard.status, 201, JSON.stringify(standard.body));
  assert.equal(standard.data.order.deliveryFee, 1500);
  const made = await order(rider, { deliveryFee: 3200, paymentMethod: "CASH", cashCollectedByRider: true });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const saved = await Delivery.findById(made.data.order._id).lean();
  assert.equal(saved.officeId, null);
  assert.equal(String(saved.assignedRiderId), String(rider._id));
  assert.equal(saved.paymentStatus, "UNPAID");
  assert.equal(saved.priceBreakdown.source, "NEGOTIATED");
});

test("an unassigned legacy rider is still refused and is not treated as independent", async () => {
  const legacy = await user("DELIVERY_RIDER", { riderVerificationStatus: "VERIFIED", availabilityStatus: "ONLINE", riderState: "KANO" });
  assert.equal((await order(legacy)).body.code, "RIDER_OFFICE_REQUIRED");
  assert.equal((await api(legacy, "GET", "/api/rider-network/marketplace")).status, 403);
});

test("open orders hide contacts and addresses and only one of two simultaneous accepts wins", async () => {
  await Delivery.deleteMany({});
  const [a, b] = await Promise.all([independent(), independent()]);
  const open = await openOrder();
  const listed = await api(a, "GET", "/api/rider-network/marketplace");
  assert.equal(listed.data.orders.length, 1, JSON.stringify(listed.body));
  const legacyList = await api(a, "GET", "/api/rider/deliveries");
  for (const body of [listed.body, legacyList.body]) {
    const text = JSON.stringify(body);
    for (const secret of ["Secret Street", "Hidden Close", "08031112222", "08033334444", "08035556666", "Private"]) assert.ok(!text.includes(secret), secret);
  }
  const results = await Promise.all([a, b].map((r) => api(r, "POST", `/api/rider-network/marketplace/${open._id}/accept`)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409], JSON.stringify(results.map((r) => r.body)));
  const winner = results[0].status === 200 ? a : b, loser = winner === a ? b : a;
  assert.equal((await User.findById(winner._id)).availabilityStatus, "BUSY");
  assert.equal((await User.findById(loser._id)).availabilityStatus, "ONLINE");
  assert.equal((await api(loser, "GET", "/api/rider-network/marketplace")).data.orders.length, 0);
});

test("a manager takes an open order and can only assign an online rider from the office", async () => {
  await Delivery.deleteMany({});
  const manager = await user("DELIVERY_MANAGER", { deliveryOfficeId: office._id });
  const mine = await user("DELIVERY_RIDER", { riderVerificationStatus: "VERIFIED", availabilityStatus: "OFFLINE", deliveryOfficeId: office._id });
  const open = await openOrder();
  const refused = await api(manager, "POST", `/api/rider-network/marketplace/${open._id}/accept`, { riderId: String(mine._id) });
  assert.equal(refused.body.code, "RIDER_NOT_ELIGIBLE");
  await User.updateOne({ _id: mine._id }, { availabilityStatus: "ONLINE" });
  const taken = await api(manager, "POST", `/api/rider-network/marketplace/${open._id}/accept`, { riderId: String(mine._id) });
  assert.equal(taken.status, 200, JSON.stringify(taken.body));
  assert.equal(taken.data.order.status, "ASSIGNED");
  assert.equal(String(taken.data.order.officeId), String(office._id));
  const rider = await independent();
  assert.equal((await api(rider, "POST", `/api/rider-network/marketplace/${open._id}/accept`)).status, 409);
});

test("cash remittance stays unpaid until Head Office verifies it, then earns once", async () => {
  await Delivery.deleteMany({});
  const rider = await independent();
  const made = await order(rider, { deliveryFee: 2000, cashCollectedByRider: true });
  const id = made.data.order._id;
  const declared = await api(rider, "POST", `/api/rider-network/deliveries/${id}/remittance`, { method: "BANK_TRANSFER", reference: "TRF-1" });
  assert.equal(declared.status, 200, JSON.stringify(declared.body));
  assert.equal((await Delivery.findById(id)).paymentStatus, "UNPAID");
  for (const status of ["PICKED_UP", "IN_TRANSIT", "DELIVERED"]) {
    const moved = await api(rider, "PATCH", `/api/rider/deliveries/${id}/status`, { status });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
  }
  assert.equal((await User.findById(rider._id)).pendingRiderSettlement || 0, 0);
  const confirm = () => api(head, "POST", `/api/delivery-center/orders/${id}/confirm-payment`, { paymentMethod: "BANK_TRANSFER", paymentReference: "TRF-1", amountReceived: 2000 });
  const verified = await confirm();
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal((await confirm()).status, 409);
  const saved = await Delivery.findById(id).lean();
  assert.equal(saved.cashCollection.remittedToCompany, true);
  assert.equal((await User.findById(rider._id)).pendingRiderSettlement, 600);
  assert.equal(await RiderWalletLedger.countDocuments({ deliveryId: id }), 1);
});

test("Head Office assigns, transfers and removes offices with history; settings are validated", async () => {
  const rider = await user("DELIVERY_RIDER", { riderVerificationStatus: "VERIFIED" });
  const path = `/api/rider-network/admin/riders/${rider._id}`;
  const assigned = await api(head, "POST", `${path}/office`, { targetOfficeId: String(office._id), reason: "Joined" });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  assert.equal(assigned.data.rider.officeName, "Kano Office");
  assert.match(assigned.data.rider.managerName, /^DELIVERY_MANAGER/);
  const removed = await api(head, "DELETE", `${path}/office`, { reason: "Left" });
  assert.equal(removed.data.rider.riderType, "UNASSIGNED");
  assert.equal(removed.data.assignmentHistory.length, 1);
  assert.ok(removed.data.assignmentHistory[0].unassignedAt);
  const settings = await api(head, "GET", "/api/rider-network/admin/settings");
  const put = (body) => api(head, "PUT", "/api/rider-network/admin/settings", { confirmed: true, expectedVersion: settings.data.settings.version, ...body });
  assert.equal((await put({ offlineMinFee: 5000, offlineMaxFee: 1000 })).status, 400);
  assert.equal((await put({ marketplaceEnabled: false })).status, 200);
  assert.equal((await put({ marketplaceEnabled: true })).status, 409);
  assert.equal((await api(await independent(), "GET", "/api/rider-network/marketplace")).body.code, "MARKETPLACE_DISABLED");
});
