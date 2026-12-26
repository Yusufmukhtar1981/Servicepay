const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const adminRoutes = require("../routes/admin.routes");
const riderRoutes = require("../routes/rider.routes");
const User = require("../models/user.model");
const Delivery = require("../models/delivery.model");
const DeliveryAlertDispatch = require("../models/deliveryAlertDispatch.model");

const models = [User, Delivery, DeliveryAlertDispatch];
let mongo, server, base, sequence = 0;

const user = (role, extra = {}) => {
  sequence += 1;
  return User.create({ fullName: `${role} ${sequence}`, phone: `081800${String(sequence).padStart(5, "0")}`,
    email: `u${sequence}@availability.test`, password: "Password123!", role, status: "ACTIVE", ...extra });
};
const rider = (extra = {}) => user("DELIVERY_RIDER", { riderVerificationStatus: "VERIFIED", ...extra });
const delivery = (customer, extra = {}) => {
  sequence += 1;
  return Delivery.create({ customerId: customer._id, trackingNumber: `SP-AV-${sequence}`,
    pickupAddress: "12 Marina Road, Lagos", deliveryAddress: "8 Allen Avenue, Lagos",
    senderName: "Sender", senderPhone: "08030000002", receiverName: "Receiver", receiverPhone: "08030000001",
    packageName: "Documents", status: "PENDING", paymentStatus: "PAID", ...extra });
};
const api = async (actor, method, path, body) => {
  const token = jwt.sign({ id: String(actor._id), authTokenVersion: Number(actor.authTokenVersion || 0) }, process.env.JWT_SECRET);
  const res = await fetch(`${base}${path}`, { method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const availability = async (actor) => (await User.findById(actor._id).lean()).availabilityStatus;

test.before(async () => {
  process.env.JWT_SECRET = "rider-availability-test-secret";
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(mongo.getUri(), { dbName: "rider-availability-tests" });
  await Promise.all(models.map((model) => model.init()));
  const app = express();
  app.use(express.json());
  app.use("/api/admin", adminRoutes);
  app.use("/api/riders", riderRoutes);
  server = await new Promise((resolve) => { const l = app.listen(0, "127.0.0.1", () => resolve(l)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

test("the switch persists with the field released apps send, and with status", async () => {
  const r = await rider({ availabilityStatus: "OFFLINE" });
  const on = await api(r, "POST", "/api/riders/availability", { availabilityStatus: "ONLINE" });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(await availability(r), "ONLINE");
  const off = await api(r, "POST", "/api/riders/availability", { status: "OFFLINE" });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal(await availability(r), "OFFLINE");
  assert.equal((await api(r, "GET", "/api/riders/me")).status, 200);
  assert.equal((await api(r, "POST", "/api/riders/availability", { status: "BUSY" })).status, 400);
});

test("an unverified rider cannot go online and a customer cannot use the switch", async () => {
  const unverified = await rider({ riderVerificationStatus: "PENDING" });
  assert.equal((await api(unverified, "POST", "/api/riders/availability", { status: "ONLINE" })).status, 403);
  const customer = await user("CUSTOMER");
  assert.equal((await api(customer, "POST", "/api/riders/availability", { status: "ONLINE" })).status, 403);
});

test("offline riders get no new work but finish existing work and stay offline", async () => {
  const headOffice = await user("HEAD_OFFICE");
  const customer = await user("CUSTOMER");
  const r = await rider({ availabilityStatus: "ONLINE" });
  const existing = await delivery(customer);
  assert.equal((await api(headOffice, "PATCH", `/api/admin/deliveries/${existing._id}/assign-rider`, { riderId: String(r._id) })).status, 200);
  assert.equal((await api(r, "POST", "/api/riders/availability", { status: "OFFLINE" })).status, 200);

  const next = await delivery(customer);
  const refused = await api(headOffice, "PATCH", `/api/admin/deliveries/${next._id}/assign-rider`, { riderId: String(r._id) });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal((await Delivery.findById(next._id).lean()).assignedRiderId ?? null, null);

  const accepted = await api(r, "PATCH", `/api/riders/deliveries/${existing._id}/accept`, {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(await availability(r), "OFFLINE");
  for (const status of ["PICKED_UP", "IN_TRANSIT", "DELIVERED"]) {
    const step = await api(r, "PATCH", `/api/riders/deliveries/${existing._id}/status`, { status });
    assert.equal(step.status, 200, `${status} ${JSON.stringify(step.body)}`);
  }
  assert.equal(await availability(r), "OFFLINE");
});

test("an online rider is busy during a job and online again after it", async () => {
  const headOffice = await user("HEAD_OFFICE");
  const customer = await user("CUSTOMER");
  const r = await rider({ availabilityStatus: "ONLINE" });
  const job = await delivery(customer);
  await api(headOffice, "PATCH", `/api/admin/deliveries/${job._id}/assign-rider`, { riderId: String(r._id) });
  await api(r, "PATCH", `/api/riders/deliveries/${job._id}/accept`, {});
  assert.equal(await availability(r), "BUSY");
  for (const status of ["PICKED_UP", "IN_TRANSIT", "DELIVERED"]) {
    await api(r, "PATCH", `/api/riders/deliveries/${job._id}/status`, { status });
  }
  assert.equal(await availability(r), "ONLINE");
});

test("rejecting a job does not switch an offline rider back on", async () => {
  const headOffice = await user("HEAD_OFFICE");
  const customer = await user("CUSTOMER");
  const r = await rider({ availabilityStatus: "ONLINE" });
  const job = await delivery(customer);
  await api(headOffice, "PATCH", `/api/admin/deliveries/${job._id}/assign-rider`, { riderId: String(r._id) });
  await api(r, "POST", "/api/riders/availability", { status: "OFFLINE" });
  const rejected = await api(r, "PATCH", `/api/riders/deliveries/${job._id}/reject`, { reason: "Off duty" });
  assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
  assert.equal(await availability(r), "OFFLINE");
});
