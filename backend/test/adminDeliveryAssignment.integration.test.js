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
const Branch = require("../models/branch.model");
const Role = require("../models/role.model");

let mongo;
let server;
let baseUrl;
let sequence = 0;

const models = [User, Delivery, DeliveryAlertDispatch, Branch, Role];

const createUser = async (role, extra = {}) => {
  sequence += 1;
  return User.create({
    fullName: `${role} ${sequence}`,
    phone: `081700${String(sequence).padStart(5, "0")}`,
    email: `${role.toLowerCase()}-${sequence}@assignment.test`,
    password: "Password123!",
    role,
    status: "ACTIVE",
    ...extra,
  });
};

const createDelivery = async (customer, extra = {}) => {
  sequence += 1;
  return Delivery.create({
    customerId: customer._id,
    trackingNumber: `SP-DELIVERY-${sequence}`,
    pickupAddress: "12 Marina Road, Lagos",
    deliveryAddress: "8 Allen Avenue, Lagos",
    senderName: customer.fullName,
    senderPhone: customer.phone,
    receiverName: "Delivery Receiver",
    receiverPhone: "08030000001",
    packageName: "Documents",
    status: "PENDING",
    paymentStatus: "PAID",
    ...extra,
  });
};

const tokenFor = (actor) =>
  jwt.sign(
    {
      id: String(actor._id),
      authTokenVersion: Number(actor.authTokenVersion || 0),
    },
    process.env.JWT_SECRET
  );

const api = async ({ actor, path, method = "GET", body }) => {
  const authorization = actor
    ? { Authorization: `Bearer ${tokenFor(actor)}` }
    : {};
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Accept: "application/json",
      ...authorization,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: response.status,
    body: await response.json(),
  };
};

test.before(async () => {
  process.env.JWT_SECRET = "admin-delivery-assignment-test-secret";
  mongo = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: "wiredTiger",
    },
  });
  await mongoose.connect(mongo.getUri(), {
    dbName: "admin-delivery-assignment-tests",
  });
  await Promise.all(models.map((model) => model.init()));

  const app = express();
  app.use(express.json());
  app.use("/api/admin", adminRoutes);
  app.use("/api/rider", riderRoutes);
  server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
  await mongoose.disconnect();
  await mongo.stop();
});

test("GLOBAL Operations can assign legacy deliveries without acquiring branch or financial administration", async () => {
  const role = await Role.create({ name: "OPERATIONS_MANAGER", displayName: "Operations Manager",
    department: "OPERATIONS", status: "ACTIVE", scopeType: "GLOBAL",
    permissions: ["operations.workspace.view", "delivery.view", "delivery.assign", "delivery.update"] });
  const manager = await createUser("STAFF", { isStaff: true, staffRoleId: role._id });
  const customer = await createUser("CUSTOMER");
  const delivery = await createDelivery(customer);
  const rider = await createUser("DELIVERY_RIDER", {
    riderId: "OPS-LEGACY-RIDER", riderVerificationStatus: "VERIFIED", availabilityStatus: "ONLINE",
  });
  assert.equal((await api({ actor: manager, path: "/api/admin/deliveries" })).status, 200);
  assert.equal((await api({ actor: manager, path: `/api/admin/deliveries/${delivery._id}/available-riders` })).status, 200);
  assert.equal((await api({ actor: manager, method: "PATCH",
    path: `/api/admin/deliveries/${delivery._id}/assign-rider`, body: { riderId: String(rider._id) } })).status, 200);
  const saved = await Delivery.findById(delivery._id).lean();
  assert.equal(String(saved.assignedRiderId), String(rider._id));
  assert.equal(saved.assignmentHistory.length, 1);
  // Price controls still require the original branch/Head Office guard.
  assert.equal((await api({ actor: manager, method: "PATCH",
    path: `/api/admin/deliveries/${delivery._id}/price`, body: { price: 0 } })).status, 403);
});

test.beforeEach(async () => {
  sequence = 0;
  await Promise.all(models.map((model) => model.collection.deleteMany({})));
});

test("manual rider list returns verified active online riders and never offline ones", async () => {
  const headOffice = await createUser("HEAD_OFFICE");
  const branch = await Branch.create({
    code: "AR",
    name: "Assignment Riders",
    status: "ACTIVE",
    createdBy: headOffice._id,
  });
  const customer = await createUser("CUSTOMER", { branchId: branch._id });
  const delivery = await createDelivery(customer, { branchId: branch._id });
  const available = await createUser("DELIVERY_RIDER", {
    branchId: branch._id,
    riderId: "SP-RIDER-000001",
    riderVerificationStatus: "VERIFIED",
    availabilityStatus: "ONLINE",
  });
  await createUser("DELIVERY_RIDER", {
    branchId: branch._id,
    riderId: "SP-RIDER-000002",
    riderVerificationStatus: "VERIFIED",
    availabilityStatus: "OFFLINE",
  });
  await createUser("DELIVERY_RIDER", {
    branchId: branch._id,
    riderId: "SP-RIDER-000003",
    riderVerificationStatus: "PENDING",
    availabilityStatus: "ONLINE",
  });

  const result = await api({
    actor: headOffice,
    path: `/api/admin/deliveries/${delivery._id}/available-riders`,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.success, true);
  assert.equal(result.body.data.count, 1);
  assert.equal(result.body.riders.length, 1);
  assert.equal(String(result.body.riders[0]._id), String(available._id));
  assert.equal(result.body.riders[0].phone, undefined);
  assert.equal(result.body.riders[0].email, undefined);

  await User.updateOne(
    { _id: available._id },
    { $set: { availabilityStatus: "OFFLINE" } }
  );
  const empty = await api({
    actor: headOffice,
    path: `/api/admin/deliveries/${delivery._id}/available-riders`,
  });
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.equal(empty.body.data.count, 0);
});

test("delivery assignment routes reject unauthenticated and unauthorized staff", async () => {
  const customer = await createUser("CUSTOMER");
  const delivery = await createDelivery(customer);
  const noToken = await api({
    path: `/api/admin/deliveries/${delivery._id}/available-riders`,
  });
  assert.equal(noToken.status, 401, JSON.stringify(noToken.body));

  const role = await Role.create({
    name: "DELIVERY_VIEW_ONLY",
    displayName: "Delivery View Only",
    department: "DELIVERY",
    permissions: ["delivery.view"],
    scopeType: "GLOBAL",
  });
  const staff = await createUser("STAFF", {
    isStaff: true,
    staffRoleId: role._id,
  });
  const forbidden = await api({
    actor: staff,
    path: `/api/admin/deliveries/${delivery._id}/available-riders`,
  });
  assert.equal(forbidden.status, 403, JSON.stringify(forbidden.body));
});

test("Head Office can select verified active riders across branches without changing rider membership", async () => {
  const headOffice = await createUser("HEAD_OFFICE");
  const [branchA, branchB] = await Promise.all([
    Branch.create({ code: "RA", name: "Rider Branch A", status: "ACTIVE", createdBy: headOffice._id }),
    Branch.create({ code: "RB", name: "Rider Branch B", status: "ACTIVE", createdBy: headOffice._id }),
  ]);
  const customer = await createUser("CUSTOMER", { branchId: branchA._id });
  const delivery = await createDelivery(customer, { branchId: branchA._id });
  const eligible = await createUser("DELIVERY_RIDER", {
    branchId: branchA._id,
    riderId: "SP-RIDER-ELIGIBLE",
    riderVerificationStatus: "VERIFIED",
    availabilityStatus: "ONLINE",
  });
  await createUser("DELIVERY_RIDER", {
    branchId: branchB._id,
    riderId: "SP-RIDER-WRONG-BRANCH",
    riderVerificationStatus: "VERIFIED",
    availabilityStatus: "ONLINE",
  });

  const result = await api({
    actor: headOffice,
    path: `/api/admin/deliveries/${delivery._id}/available-riders`,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.assignable, true);
  assert.equal(result.body.data.count, 2);
  assert.ok(result.body.riders.some(r => String(r._id) === String(eligible._id)));
});
test("Head Office can assign and reassign branchless legacy deliveries to branchless legitimate riders", async () => {
  const headOffice = await createUser("HEAD_OFFICE");
  const customer = await createUser("CUSTOMER");
  const delivery = await createDelivery(customer);
  const riders = [];
  for (const availabilityStatus of ["ONLINE", "OFFLINE"]) {
    riders.push(await createUser("DELIVERY_RIDER", { riderVerificationStatus: "VERIFIED", availabilityStatus }));
  }
  const choices = await api({ actor: headOffice, path: `/api/admin/deliveries/${delivery._id}/available-riders` });
  assert.equal(choices.status, 200);
  assert.equal(choices.body.data.assignable, true);
  assert.ok(!choices.body.riders.some(r => r._id === String(riders[1]._id)));
  const assigned = await api({ actor: headOffice, path: `/api/admin/deliveries/${delivery._id}/assign-rider`, method: "PATCH", body: { riderId: String(riders[0]._id) } });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  const refused = await api({ actor: headOffice, path: `/api/admin/deliveries/${delivery._id}/reassign-rider`, method: "PATCH", body: { riderId: String(riders[1]._id) } });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  await User.updateOne({ _id: riders[1]._id }, { $set: { availabilityStatus: "ONLINE" } });
  const reassigned = await api({ actor: headOffice, path: `/api/admin/deliveries/${delivery._id}/reassign-rider`, method: "PATCH", body: { riderId: String(riders[1]._id) } });
  assert.equal(reassigned.status, 200, JSON.stringify(reassigned.body));
  const saved = await Delivery.findById(delivery._id).lean();
  assert.equal(String(saved.assignedRiderId), String(riders[1]._id));
  assert.equal(saved.trackingNumber, delivery.trackingNumber);
  assert.ok(!saved.branchId);
});

test("legacy admin authorization can load available riders", async () => {
  const branchCreator = await createUser("HEAD_OFFICE");
  const branch = await Branch.create({
    code: "AL",
    name: "Legacy Assignment",
    status: "ACTIVE",
    createdBy: branchCreator._id,
  });
  const customer = await createUser("CUSTOMER", { branchId: branch._id });
  const delivery = await createDelivery(customer, { branchId: branch._id });
  await createUser("DELIVERY_RIDER", {
    branchId: branch._id,
    riderId: "SP-RIDER-000004",
    riderVerificationStatus: "VERIFIED",
    availabilityStatus: "ONLINE",
  });
  const inserted = await User.collection.insertOne({
    fullName: "Legacy Admin",
    email: "legacy-admin@assignment.test",
    phone: "08170099999",
    password: "not-used-by-token-auth",
    role: "ADMIN",
    status: "ACTIVE",
    authTokenVersion: 0,
  });
  const legacyAdmin = await User.findById(inserted.insertedId);

  const result = await api({
    actor: legacyAdmin,
    path: `/api/admin/deliveries/${delivery._id}/available-riders`,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.riders.length, 1);
});

test("assignment persists once, appears on the rider dashboard, and dispatches an alert", async () => {
  const headOffice = await createUser("HEAD_OFFICE");
  const branch = await Branch.create({
    code: "AP",
    name: "Assignment Persistence",
    status: "ACTIVE",
    createdBy: headOffice._id,
  });
  const customer = await createUser("CUSTOMER", { branchId: branch._id });
  const delivery = await createDelivery(customer, { branchId: branch._id });
  const rider = await createUser("DELIVERY_RIDER", {
    branchId: branch._id,
    riderId: "SP-RIDER-000005",
    riderVerificationStatus: "VERIFIED",
    availabilityStatus: "ONLINE",
  });

  const assigned = await api({
    actor: headOffice,
    method: "PATCH",
    path: `/api/admin/deliveries/${delivery._id}/assign-rider`,
    body: { riderId: String(rider._id) },
  });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  assert.equal(assigned.body.delivery.status, "ASSIGNED");
  assert.equal(
    String(assigned.body.delivery.assignedRiderId._id),
    String(rider._id)
  );
  // Mutation responses intentionally expose operational identities only.
  assert.equal(assigned.body.delivery.customerId.email, undefined);
  assert.equal(assigned.body.delivery.customerId.phone, undefined);
  assert.equal(assigned.body.delivery.assignedRiderId.email, undefined);
  assert.equal(assigned.body.delivery.assignedRiderId.phone, undefined);
  assert.equal(assigned.body.delivery.assignedBy.email, undefined);
  assert.equal(assigned.body.delivery.assignedBy.phone, undefined);

  const saved = await Delivery.findById(delivery._id).lean();
  assert.equal(saved.status, "ASSIGNED");
  assert.equal(String(saved.assignedRiderId), String(rider._id));
  assert.ok(saved.assignedAt);
  assert.ok(saved.assignmentEventId);
  assert.equal(assigned.body.delivery.assignmentEventId, saved.assignmentEventId);
  assert.equal(String(saved.assignedBy), String(headOffice._id));

  const updatedRider = await User.findById(rider._id).lean();
  assert.equal(updatedRider.totalAssignedDeliveries, 1);

  const riderDashboard = await api({
    actor: rider,
    path: "/api/rider/deliveries",
  });
  assert.equal(riderDashboard.status, 200, JSON.stringify(riderDashboard.body));
  assert.equal(riderDashboard.body.deliveries.length, 1);
  assert.equal(
    String(riderDashboard.body.deliveries[0]._id),
    String(delivery._id)
  );

  const dispatch = await DeliveryAlertDispatch.findOne({
    assignmentEventId: saved.assignmentEventId,
    type: "DELIVERY_ASSIGNED",
    riderId: rider._id,
  }).lean();
  assert.ok(dispatch);
  assert.equal(dispatch.status, "SKIPPED");

  const duplicate = await api({
    actor: headOffice,
    method: "PATCH",
    path: `/api/admin/deliveries/${delivery._id}/assign-rider`,
    body: { riderId: String(rider._id) },
  });
  assert.equal(duplicate.status, 409, JSON.stringify(duplicate.body));
  assert.match(duplicate.body.message, /already has a rider assigned/i);
  assert.equal(
    (await User.findById(rider._id).lean()).totalAssignedDeliveries,
    1
  );
  assert.equal(
    await DeliveryAlertDispatch.countDocuments({
      assignmentEventId: saved.assignmentEventId,
      type: "DELIVERY_ASSIGNED",
    }),
    1
  );
});

test("concurrent assignment attempts produce one winner and one alert", async () => {
  const headOffice = await createUser("HEAD_OFFICE");
  const branch = await Branch.create({
    code: "AC",
    name: "Assignment Concurrency",
    status: "ACTIVE",
    createdBy: headOffice._id,
  });
  const customer = await createUser("CUSTOMER", { branchId: branch._id });
  const delivery = await createDelivery(customer, { branchId: branch._id });
  const riders = await Promise.all([
    createUser("DELIVERY_RIDER", {
      branchId: branch._id,
      riderId: "SP-RIDER-RACE-A",
      riderVerificationStatus: "VERIFIED",
      availabilityStatus: "ONLINE",
    }),
    createUser("DELIVERY_RIDER", {
      branchId: branch._id,
      riderId: "SP-RIDER-RACE-B",
      riderVerificationStatus: "VERIFIED",
      availabilityStatus: "ONLINE",
    }),
  ]);

  const results = await Promise.all(
    riders.map((rider) =>
      api({
        actor: headOffice,
        method: "PATCH",
        path: `/api/admin/deliveries/${delivery._id}/assign-rider`,
        body: { riderId: String(rider._id) },
      })
    )
  );
  assert.deepEqual(
    results.map((result) => result.status).sort(),
    [200, 409]
  );
  const saved = await Delivery.findById(delivery._id).lean();
  assert.equal(saved.status, "ASSIGNED");
  assert.ok(saved.assignmentEventId);
  assert.equal(
    await DeliveryAlertDispatch.countDocuments({
      assignmentEventId: saved.assignmentEventId,
      type: "DELIVERY_ASSIGNED",
    }),
    1
  );
  const counters = await User.find({ _id: { $in: riders.map((rider) => rider._id) } })
    .select("totalAssignedDeliveries")
    .lean();
  assert.equal(
    counters.reduce((sum, rider) => sum + rider.totalAssignedDeliveries, 0),
    1
  );
});

test("branch staff cannot access or mutate another branch delivery", async () => {
  const headOffice = await createUser("HEAD_OFFICE");
  const [branchA, branchB] = await Promise.all([
    Branch.create({ code: "BA", name: "Branch A", status: "ACTIVE", createdBy: headOffice._id }),
    Branch.create({ code: "BB", name: "Branch B", status: "ACTIVE", createdBy: headOffice._id }),
  ]);
  const role = await Role.create({
    name: "BRANCH_DELIVERY_TEST",
    displayName: "Branch Delivery Test",
    department: "DELIVERY",
    permissions: ["delivery.view", "delivery.assign", "delivery.update"],
    scopeType: "BRANCH",
  });
  const staffA = await createUser("STAFF", {
    isStaff: true,
    staffRoleId: role._id,
    branchId: branchA._id,
  });
  const customerA = await createUser("CUSTOMER", { branchId: branchA._id });
  const customerB = await createUser("CUSTOMER", { branchId: branchB._id });
  const deliveryA = await createDelivery(customerA, { branchId: branchA._id });
  const deliveryB = await createDelivery(customerB, { branchId: branchB._id });
  const riderB = await createUser("DELIVERY_RIDER", {
    branchId: branchB._id,
    riderId: "SP-RIDER-BRANCH-B",
    riderVerificationStatus: "VERIFIED",
    availabilityStatus: "ONLINE",
  });

  const listed = await api({ actor: staffA, path: "/api/admin/deliveries" });
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.data.deliveries.length, 1);
  assert.equal(String(listed.body.data.deliveries[0]._id), String(deliveryA._id));

  for (const request of [
    { path: `/api/admin/deliveries/${deliveryB._id}/available-riders` },
    { method: "PATCH", path: `/api/admin/deliveries/${deliveryB._id}/assign-rider`, body: { riderId: String(riderB._id) } },
    { method: "PATCH", path: `/api/admin/deliveries/${deliveryB._id}/unassign-rider` },
    { method: "PATCH", path: `/api/admin/deliveries/${deliveryB._id}/status`, body: { status: "CANCELLED" } },
    { method: "PATCH", path: `/api/admin/deliveries/${deliveryB._id}/price`, body: { deliveryFee: 1500 } },
  ]) {
    const result = await api({ actor: staffA, ...request });
    assert.equal(result.status, 404, JSON.stringify(result.body));
    assert.equal(result.body.delivery, undefined);
    assert.equal(result.body.data, undefined);
  }

  const unchanged = await Delivery.findById(deliveryB._id).lean();
  assert.equal(unchanged.status, "PENDING");
  assert.equal(unchanged.assignedRiderId, null);
});