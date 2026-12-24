"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
assert(!process.env.MONGODB_URI && !process.env.MONGO_URI, "Strip production database credentials.");
process.env.JWT_SECRET = "isolated-passcode-regression-fixture-not-production";
process.env.SERVICEPAY_CUSTOMER_EMAIL_SIGNIN_OTP = "false";
const crypto = require("node:crypto"), express = require("express");
const mongoose = require("mongoose"), bcrypt = require("bcryptjs"), jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const User = require("../models/user.model");
const routes = require("../routes/auth.routes");
const { validateCustomerPasscode, validateStrongPassword } = require("../utils/passwordPolicy");
let replica, server, base;
const form = { fullName: "Passcode Fixture", phone: "08098880001",
  email: "passcode@fixture.invalid", state: "Lagos", lga: "Ikeja",
  password: "001234", confirmPassword: "001234", registrationMode: "PASSCODE_V1", acceptTerms: true };
async function post(route, body, token, method = "POST") {
  require("../middleware/registrationRateLimit.middleware")._resetForTests();
  const response = await fetch(base + route, { method, headers: {
    "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {})
  }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
before(async () => {
  replica = await MongoMemoryReplSet.create({ binary: { version: "7.0.14" },
    replSet: { count: 1 }, instanceOpts: [{ args: ["--nounixsocket"] }] });
  assert.match(replica.getUri(), /^mongodb:\/\/127\.0\.0\.1:/);
  await mongoose.connect(replica.getUri("passcode_isolated"));
  await User.init();
  const app = express(); app.use(express.json()); app.use("/auth", routes);
  await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}/auth`;
});
after(async () => { if (server) await new Promise(r => server.close(r));
  await mongoose.disconnect(); await replica?.stop(); });
test("only six ASCII digits accepted; staff strong-password policy is unchanged", () => {
  for (const value of ["", "12345", "1234567", "12345a", "１２３４５６", 123456, {}, null, " 123456"])
    assert.equal(validateCustomerPasscode(value).valid, false);
  assert.equal(validateCustomerPasscode("001234").valid, true);
  assert.equal(validateStrongPassword("001234").valid, false);
});
test("new customer registers with seven fields, bcrypt and no fabricated KYC/PIN", async () => {
  const r = await post("/register", form);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const saved = await User.findOne({ phone: form.phone }).select("+password +transactionPin");
  assert(await bcrypt.compare(form.password, saved.password));
  assert.match(saved.password, /^\$2[aby]\$12\$/);
  assert.equal(saved.transactionPinSet, false);
  assert(!saved.transactionPin); assert(!saved.dateOfBirth);
  assert.notEqual(saved.ninVerificationStatus, "VERIFIED");
  assert.notEqual(saved.bvnVerificationStatus, "VERIFIED");
  assert.equal(saved.walletBalance, 0); assert.equal(saved.commissionBalance, 0);
  assert.equal(r.body.user.password, undefined);
  assert.equal(String(jwt.verify(r.body.token, process.env.JWT_SECRET).id), String(saved._id));
});
test("confirmation, malformed passcodes, missing details and privileged roles create no accounts", async () => {
  const count = await User.countDocuments();
  for (const password of ["12345", "1234567", "abc123", "StrongPass1!", 123456, null]) {
    const r = await post("/register", { ...form, password, confirmPassword: password });
    assert.equal(r.status, 400); assert.equal(r.body.code, "INVALID_PASSCODE");
  }
  for (const confirmPassword of [undefined, "001235", 1234]) {
    const r = await post("/register", { ...form, confirmPassword });
    assert.equal(r.status, 400); assert.equal(r.body.code, "PASSCODE_MISMATCH");
  }
  for (const key of ["email", "state", "lga"]) {
    assert.equal((await post("/register", { ...form, [key]: "" })).status, 400);
  }
  assert.equal((await post("/register", { ...form, role: "HEAD_OFFICE" })).status, 403);
  assert.equal((await post("/register", { ...form, acceptTerms: false })).status, 400);
  assert.equal(await User.countDocuments(), count);
});
test("email and local/international phone sign-in preserve leading zeros and JWT identity", async () => {
  for (const identifier of [form.email, form.phone, "234" + form.phone.slice(1)]) {
    const r = await post("/login", { identifier, password: form.password });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.challenge, undefined);
    const claims = jwt.verify(r.body.token, process.env.JWT_SECRET);
    assert.equal(String(claims.id), String(r.body.user._id));
  }
  const bad = await post("/login", { identifier: form.email, password: "001235" });
  assert.equal(bad.status, 401);
  const duplicate = await post("/register", { ...form, phone: "234" + form.phone.slice(1) });
  assert.equal(duplicate.status, 400);
});
test("legacy strong passwords, balances and stored KYC survive login and registration remains compatible", async () => {
  const old = await User.create({ fullName: "Legacy Fixture", phone: "08098880002",
    email: "legacy-passcode@fixture.invalid", password: "LegacyStrong1!",
    role: "CUSTOMER", status: "ACTIVE", walletBalance: 144.556,
    commissionBalance: 12.34, ninNumberMasked: "*******4242", ninVerificationStatus: "VERIFIED" });
  assert.equal((await post("/login", { identifier: old.email, password: "LegacyStrong1!" })).status, 200);
  const saved = await User.findById(old._id);
  assert.equal(saved.walletBalance, 144.556); assert.equal(saved.commissionBalance, 12.34);
  assert.equal(saved.ninNumberMasked, "*******4242"); assert.equal(saved.ninVerificationStatus, "VERIFIED");
  const legacy = { ...form, phone: "08098880003", email: "old-client@fixture.invalid",
    password: "LegacyClient1!", nin: "12345678901", kycConsent: true };
  delete legacy.confirmPassword; delete legacy.registrationMode;
  assert.equal((await post("/register", legacy)).status, 201);
});
test("single-use password recovery accepts customer passcodes, revokes old JWTs and rejects staff weakening", async () => {
  for (const role of ["CUSTOMER", "HEAD_OFFICE"]) {
    const user = await User.findOne(role === "CUSTOMER" ? { phone: form.phone } : { role });
    const target = user || await User.create({ fullName: "Staff Fixture", phone: "08098880004",
      password: "StaffStrong1!", role, status: "ACTIVE" });
    const token = crypto.randomBytes(32).toString("hex");
    target.passwordResetToken = crypto.createHash("sha256").update(token).digest("hex");
    target.passwordResetExpires = new Date(Date.now() + 60000); await target.save();
    const version = Number(target.authTokenVersion || 0);
    const r = await post("/reset-password", { token, newPassword: "004321", confirmPassword: "004321" });
    assert.equal(r.status, role === "CUSTOMER" ? 200 : 400, JSON.stringify(r.body));
    if (role === "CUSTOMER") {
      const saved = await User.findById(target._id).select("+password +authTokenVersion");
      assert(await bcrypt.compare("004321", saved.password));
      assert(Number(saved.authTokenVersion) > version);
      assert.equal((await post("/reset-password", { token, newPassword: "002468", confirmPassword: "002468" })).status, 400);
      assert.equal((await post("/login", { identifier: form.email, password: "004321" })).status, 200);
    }
  }
});

test("authenticated customer passcode changes retain separate PIN and revoke old credentials", async () => {
  const login = await post("/login", { identifier: form.email, password: "004321" });
  assert.equal(login.status, 200);
  const response = await post("/change-password", { currentPassword: "004321",
    newPassword: "006789", confirmPassword: "006789" }, login.body.token, "PUT");
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal((await post("/login", { identifier: form.email, password: "006789" })).status, 200);
  assert.equal((await post("/login", { identifier: form.email, password: "004321" })).status, 401);
  const saved = await User.findOne({ phone: form.phone }).select("+transactionPin");
  assert.equal(saved.transactionPinSet, false); assert(!saved.transactionPin);
  assert.equal(saved.walletBalance, 0); assert.equal(saved.commissionBalance, 0);
});
