"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
assert(!process.env.MONGODB_URI && !process.env.MONGO_URI, "Strip production database credentials.");
process.env.JWT_SECRET = "isolated-registration-pin-fixture-not-production";
const express = require("express");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const User = require("../models/user.model");
const routes = require("../routes/auth.routes");
const limiter = require("../middleware/registrationRateLimit.middleware");
const { requireTransactionPin } = require("../middleware/transactionPin.middleware");

let replica, server, base;
const form = {
  fullName: "Pin Fixture", phone: "08097770001", email: "pin@fixture.invalid",
  state: "Lagos", lga: "Ikeja", password: "001234", confirmPassword: "001234",
  transactionPin: "0420", confirmTransactionPin: "0420",
  registrationMode: "PASSCODE_V2", acceptTerms: true,
};
async function post(route, body, token) {
  const response = await fetch(base + route, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
before(async () => {
  replica = await MongoMemoryReplSet.create({ binary: { version: "7.0.14" },
    replSet: { count: 1 }, instanceOpts: [{ args: ["--nounixsocket"] }] });
  await mongoose.connect(replica.getUri("registration_pin_isolated"));
  await User.init();
  const app = express();
  app.use(express.json());
  app.use("/auth", routes);
  // Stands in for any payment route protected by the existing PIN middleware.
  app.post("/pay", require("../middleware/auth.middleware").protect, requireTransactionPin,
    (req, res) => res.json({ success: true, pinForwarded: req.body.transactionPin !== undefined }));
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await replica?.stop();
});

test("new clients must send a matching four-digit PIN", async () => {
  limiter._resetForTests();
  const cases = [
    [{ transactionPin: undefined, confirmTransactionPin: undefined }, "TRANSACTION_PIN_REQUIRED"],
    [{ transactionPin: "" }, "TRANSACTION_PIN_REQUIRED"],
    [{ transactionPin: "123", confirmTransactionPin: "123" }, "INVALID_TRANSACTION_PIN"],
    [{ transactionPin: "12345", confirmTransactionPin: "12345" }, "INVALID_TRANSACTION_PIN"],
    [{ transactionPin: "12a4", confirmTransactionPin: "12a4" }, "INVALID_TRANSACTION_PIN"],
    [{ confirmTransactionPin: "0421" }, "TRANSACTION_PIN_MISMATCH"],
    [{ confirmTransactionPin: undefined }, "TRANSACTION_PIN_MISMATCH"],
    [{ confirmPassword: "001235" }, "PASSCODE_MISMATCH"],
  ];
  for (const [change, code] of cases) {
    const r = await post("/auth/register", { ...form, ...change });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, code);
  }
  assert.equal(await User.countDocuments(), 0);
});

test("registration hashes the PIN, hides it, and it authorizes payments at once", async () => {
  limiter._resetForTests();
  const r = await post("/auth/register", form);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.user.transactionPinSet, true);
  assert.equal(r.body.user.transactionPin, undefined);
  assert.equal(r.body.user.password, undefined);
  assert.doesNotMatch(JSON.stringify(r.body), /\$2[aby]\$/);
  const saved = await User.findOne({ phone: form.phone }).select("+transactionPin");
  assert.notEqual(saved.transactionPin, form.transactionPin);
  assert(await bcrypt.compare(form.transactionPin, saved.transactionPin));

  const login = await post("/auth/login", { identifier: form.phone, password: form.password });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.transactionPin, undefined);

  const paid = await post("/pay", { transactionPin: "0420" }, login.body.token);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.pinForwarded, false);
  const wrong = await post("/pay", { transactionPin: "9999" }, login.body.token);
  assert.notEqual(wrong.status, 200);
});

test("older installed apps can still register and keep no PIN until they set one", async () => {
  limiter._resetForTests();
  const { transactionPin, confirmTransactionPin, ...old } = form;
  const r = await post("/auth/register", { ...old, registrationMode: "PASSCODE_V1",
    phone: "08097770002", email: "old-app@fixture.invalid" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.user.transactionPinSet, false);
  const pay = await post("/pay", { transactionPin: "0420" }, r.body.token);
  assert.equal(pay.body.code, "TRANSACTION_PIN_NOT_SET");
});

test("repeated registration attempts for one phone are limited", async () => {
  limiter._resetForTests();
  const bad = { ...form, phone: "08097770003", confirmTransactionPin: "0000" };
  for (let i = 0; i < 10; i += 1) assert.equal((await post("/auth/register", bad)).status, 400);
  const blocked = await post("/auth/register", bad);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, "REGISTRATION_RATE_LIMITED");
});
