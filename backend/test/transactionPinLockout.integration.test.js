const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const User = require("../models/user.model");
const Audit = require("../models/adminAuditLog.model");
const StaffRole = require("../models/role.model");
const pins = require("../services/transactionPin.service");
const { requireTransactionPin, createTransactionPinMiddleware } = require("../middleware/transactionPin.middleware");
const { createDataPinAdmission } = require("../services/dataPinAdmission.service");

let mongo, server, base, sequence = 0;
const user = (role = "CUSTOMER", extra = {}) => {
  sequence += 1;
  return User.create({ fullName: `${role} ${sequence}`, phone: `080700${String(sequence).padStart(5, "0")}`,
    email: `p${sequence}@pin.test`, password: "Password123!", role, status: "ACTIVE", ...extra });
};
const customer = (extra = {}) => user("CUSTOMER", { transactionPin: "1234", transactionPinSet: true, walletBalance: 5000, ...extra });
const state = (who) => User.findById(who._id)
  .select("+transactionPin +transactionPinFailedAttempts +transactionPinLockedUntil").lean();
const stuck = (who, until = new Date(Date.now() - 1000)) => User.updateOne({ _id: who._id },
  { $set: { transactionPinFailedAttempts: 5, transactionPinLockedUntil: until } });
let purchases = 0;
const api = async (actor, method, path, body, headers = {}) => {
  const res = await fetch(`${base}${path}`, { method,
    headers: { Authorization: `Bearer ${jwt.sign({ id: String(actor._id) }, process.env.JWT_SECRET)}`,
      "Content-Type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, headers: res.headers, body: await res.json() };
};
const buy = (who, pin, key) => api(who, "POST", "/buy", { transactionPin: pin }, key ? { "Idempotency-Key": key } : {});

test.before(async () => {
  process.env.JWT_SECRET = "pin-lockout-test-secret";
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(mongo.getUri(), { dbName: "pin-lockout-tests" });
  await Promise.all([User.init(), Audit.init(), StaffRole.init()]);
  const app = express();
  app.use(express.json());
  app.post("/buy", require("../middleware/auth.middleware").protect, requireTransactionPin, (req, res) => {
    purchases += 1;
    res.json({ success: true });
  });
  app.use("/api/transaction-pin", require("../routes/transactionPin.routes"));
  app.use("/api/admin/account-recovery", require("../routes/accountRecovery.routes").adminRouter);
  server = await new Promise((resolve) => { const l = app.listen(0, "127.0.0.1", () => resolve(l)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

test("an expired lock ends: the correct PIN works and a wrong PIN counts from one", async () => {
  const a = await customer(), b = await customer();
  await stuck(a); await stuck(b);
  assert.equal((await buy(a, "1234")).status, 200);
  assert.equal((await state(a)).transactionPinFailedAttempts, 0);
  assert.equal((await buy(b, "9999")).body.code, "INCORRECT_TRANSACTION_PIN");
  assert.equal((await state(b)).transactionPinFailedAttempts, 1);
  assert.equal((await state(b)).transactionPinLockedUntil, null);
});

test("five wrong PINs lock only that customer, with a countdown, and nothing is bought", async () => {
  const a = await customer(), b = await customer();
  purchases = 0;
  for (let i = 0; i < 5; i += 1) assert.equal((await buy(a, "9999")).status, 401);
  const locked = await buy(a, "1234");
  assert.equal(locked.status, 429);
  assert.equal(locked.body.code, "TRANSACTION_PIN_LOCKED");
  assert.match(locked.body.message, /Try again in 15 minutes, or use Forgot\/Reset PIN/);
  assert.ok(locked.body.retryAfterSeconds > 800 && Number(locked.headers.get("retry-after")) > 800);
  assert.equal(purchases, 0);
  assert.equal((await state(a)).walletBalance, 5000);
  assert.equal((await buy(b, "1234")).status, 200); // same IP, separate account
});

test("a retried request with the same wrong PIN counts once; different PINs each count", async () => {
  const a = await customer();
  for (let i = 0; i < 8; i += 1) assert.equal((await buy(a, "9999", "payment-key-0000001")).status, 401);
  assert.equal((await state(a)).transactionPinFailedAttempts, 1);
  for (const pin of ["0001", "0002", "0003", "0004"]) await buy(a, pin, "payment-key-0000001");
  assert.equal((await buy(a, "1234")).status, 429);
});

test("a server failure while checking a PIN is not counted", async () => {
  const a = await customer();
  const broken = createDataPinAdmission({ compare: async () => { throw new Error("worker stopped"); } });
  for (let i = 0; i < 7; i += 1) await assert.rejects(broken(a._id, "1234"), /worker stopped/);
  assert.equal((await state(a)).transactionPinFailedAttempts, 0);
  assert.equal((await buy(a, "1234")).status, 200);
});

test("resetting a forgotten PIN with the password also ends the lock", async () => {
  const a = await customer();
  await stuck(a, new Date(Date.now() + 600000));
  const reset = await api(a, "POST", "/api/transaction-pin/reset",
    { currentPassword: "Password123!", newPin: "5907", confirmPin: "5907" });
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  assert.equal((await buy(a, "5907")).status, 200);
});

test("Head Office unlock needs permission, identity check and password, and is audited", async () => {
  const role = await StaffRole.create({ name: "Recovery", code: "RECOVERY_TEST", displayName: "Recovery", department: "ADMINISTRATION", permissions: ["VIEW_ACCOUNT_RECOVERY", "UNLOCK_CUSTOMER_ACCOUNT", "VIEW_RECOVERY_AUDIT_LOG"] });
  const admin = await user("HEAD_OFFICE", { staffRoleId: role._id });
  const plain = await user("HEAD_OFFICE");
  const a = await customer();
  await stuck(a, new Date(Date.now() + 600000));
  const before = (await state(a)).transactionPin;
  const path = `/api/admin/account-recovery/${a._id}`;
  const body = { reason: "Customer called from registered number", identityCheck: "REGISTERED_PHONE_CALLBACK",
    identityConfirmed: true, currentPassword: "Password123!" };
  assert.equal((await api(plain, "POST", `${path}/pin-unlock`, body)).status, 403);
  assert.equal((await api(a, "POST", `${path}/pin-unlock`, body)).status, 403);
  assert.equal((await api(admin, "POST", `${path}/pin-unlock`, { ...body, identityConfirmed: false })).status, 400);
  assert.equal((await api(admin, "POST", `${path}/pin-unlock`, { ...body, currentPassword: "wrong" })).status, 401);
  const shown = await api(admin, "GET", path);
  assert.equal(shown.body.diagnostics.transactionPin.locked, true, JSON.stringify(shown.body));
  const done = await api(admin, "POST", `${path}/pin-unlock`, body);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal((await state(a)).transactionPin, before);
  assert.equal((await state(a)).walletBalance, 5000);
  assert.equal((await api(admin, "POST", `${path}/pin-unlock`, body)).status, 409);
  const after = await api(admin, "GET", path);
  assert.equal(after.body.auditIntegrity, "VERIFIED_RECENT_CHAIN");
  assert.equal(after.body.history[0].event, "TRANSACTION_PIN_UNLOCKED");
  assert.equal((await Audit.findOne({ action: "ACCOUNT_RECOVERY_EVENT" }).lean()).metadata.identityCheck, "REGISTERED_PHONE_CALLBACK");
  assert.equal((await buy(a, "1234")).status, 200);
});
