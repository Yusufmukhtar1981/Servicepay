"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
assert(!process.env.MONGODB_URI && !process.env.MONGO_URI, "Strip production database credentials.");
process.env.JWT_SECRET = "isolated-onboarding-fixture-not-production";
const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const Onboarding = require("../models/customerOnboarding.model");
const service = require("../services/aggregatorOnboarding.service");

let replica, server, base, zonal, state, agent, other, mismatched, office;
const sms = [];
service.hooks.ready = () => true;
service.hooks.reserveIp = async () => {};
service.hooks.reserveSend = async () => {};
service.hooks.start = async phone => { sms.push(phone); return { success: true, verificationSid: "VE-test", serviceFingerprint: "f" }; };
service.hooks.check = async ({ code }) => ({ success: true, status: code === "123456" ? "APPROVED" : "INCORRECT" });
service.hooks.afterActivation = () => {};

const token = user => jwt.sign({ id: user._id }, process.env.JWT_SECRET);
async function call(method, route, user, body) {
  const response = await fetch(base + route, { method,
    headers: { "Content-Type": "application/json", ...(user ? { Authorization: `Bearer ${token(user)}` } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() };
}
const make = (data) => User.create({ password: "Fixture!Pass123", status: "ACTIVE", ...data });
const customer = { firstName: "Amina", lastName: "Bello", phone: "08031110001", state: "Kano", lga: "Dala" };
const secrets = { passcode: "001234", confirmPasscode: "001234", pin: "0420", confirmPin: "0420", acceptTerms: true };

before(async () => {
  replica = await MongoMemoryReplSet.create({ binary: { version: "7.0.14" },
    replSet: { count: 1 }, instanceOpts: [{ args: ["--nounixsocket"] }] });
  await mongoose.connect(replica.getUri("onboarding_isolated"));
  await Promise.all([User.init(), Onboarding.init(), Transaction.init()]);
  zonal = await make({ fullName: "Zonal", phone: "08030000001", role: "ZONAL_MANAGER", zone: "North West" });
  state = await make({ fullName: "State", phone: "08030000002", role: "STATE_MANAGER", zone: "North West", state: "Kano", zonalManagerId: zonal._id });
  const line = { role: "AGENT", zone: "North West", state: "Kano", zonalManagerId: zonal._id, stateManagerId: state._id };
  agent = await make({ fullName: "Agg One", phone: "08030000003", ...line });
  other = await make({ fullName: "Agg Two", phone: "08030000004", ...line });
  mismatched = await make({ fullName: "Agg Mismatch", phone: "08030000005", ...line, zone: "South West", stateManagerId: null });
  office = await make({ fullName: "Office", phone: "08030000006", role: "HEAD_OFFICE" });
  const app = express();
  app.use(express.json());
  app.use("/management", require("../routes/management.routes"));
  const routes = require("../routes/aggregatorOnboarding.routes");
  app.use("/onboarding", routes.publicRouter);
  app.use("/admin/onboarding", routes.adminRouter);
  app.use("/auth", require("../routes/auth.routes"));
  await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect();
  await replica?.stop();
});

test("invitation creates no account and protects the claim", async () => {
  const first = await call("POST", "/management/onboarding/invitations", agent, customer);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.match(first.body.activationUrl, /\/api\/onboarding\/activate$/);
  assert.equal(await User.countDocuments({ phone: customer.phone }), 0);
  assert.equal((await call("POST", "/management/onboarding/invitations", agent, customer)).body.alreadyInvited, true);
  assert.equal((await call("POST", "/management/onboarding/invitations", other, customer)).status, 409);
  assert.equal((await call("POST", "/management/onboarding/invitations", office, customer)).status, 403);
  assert.equal((await call("POST", "/management/onboarding/invitations", agent, { ...customer, phone: agent.phone })).status, 409);
  assert.equal(await Onboarding.countDocuments(), 1);
});

test("only the SMS code holder activates, sets own credentials, and is attributed", async () => {
  assert.equal((await call("POST", "/onboarding/start", null, { phone: "08039999999" })).status, 200);
  assert.equal(sms.length, 0, "no SMS for uninvited numbers");
  assert.equal((await call("POST", "/onboarding/start", null, { phone: customer.phone })).status, 200);
  await call("POST", "/onboarding/start", null, { phone: customer.phone });
  assert.equal(sms.length, 1, "resend cooldown");
  const complete = extra => call("POST", "/onboarding/complete", null, { phone: customer.phone, code: "123456", ...secrets, ...extra });
  assert.equal((await complete({ confirmPin: "1111" })).body.code, "TRANSACTION_PIN_MISMATCH");
  assert.equal((await complete({ code: "000000" })).body.code, "INVALID_CODE");
  const done = await complete({});
  assert.equal(done.status, 201, JSON.stringify(done.body));
  assert.equal((await complete({})).status, 400, "one-time");
  const user = await User.findOne({ phone: customer.phone }).select("+password +transactionPin").lean();
  assert.equal(String(user.agentId), String(agent._id));
  assert.equal(String(user.stateManagerId), String(state._id));
  assert.equal(String(user.zonalManagerId), String(zonal._id));
  assert.equal(user.phoneVerified, true);
  assert.notEqual(user.password, "001234");
  assert.notEqual(user.transactionPin, "0420");
  assert.equal(user.walletBalance, 0);
  const login = await call("POST", "/auth/login", null, { identifier: customer.phone, password: "001234" });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  await require("../services/biometric.service").authorizeTransaction({ userId: user._id, body: { pin: "0420" },
    operation: "TRANSFER_SERVICEPAY", idempotencyKey: "onboarding-pin" });
});

test("an Aggregator whose territory records disagree can still onboard, without rewriting them", async () => {
  const phone = "08031110002";
  assert.equal((await call("POST", "/management/customers", mismatched,
    { fullName: "Old App", phone, lga: "Dala", password: "agent-chosen" })).status, 201);
  assert.equal(await User.countDocuments({ phone }), 0, "old form no longer creates a credential");
  await call("POST", "/onboarding/start", null, { phone });
  const done = await call("POST", "/onboarding/complete", null, { phone, code: "123456", ...secrets });
  assert.equal(done.status, 201, JSON.stringify(done.body));
  const user = await User.findOne({ phone }).lean();
  assert.equal(String(user.agentId), String(mismatched._id));
  assert.equal(user.stateManagerId ?? null, null);
  assert.equal((await User.findById(mismatched._id).lean()).zone, "South West");
});

test("referral link attributes a new registration to the Aggregator", async () => {
  const link = await call("GET", "/management/onboarding/referral", other);
  assert.match(link.body.referralLink, /servicepay\.ng\/register\?ref=SP-AGG-/);
  const registered = await call("POST", "/auth/register", null, { fullName: "Link Customer", phone: "08031110003",
    email: "link@fixture.invalid", state: "Lagos", lga: "Ikeja", password: "001234", confirmPassword: "001234",
    transactionPin: "0420", confirmTransactionPin: "0420", registrationMode: "PASSCODE_V2", acceptTerms: true,
    referralCode: link.body.referralCode });
  assert.equal(registered.status, 201, JSON.stringify(registered.body));
  const user = await User.findOne({ phone: "08031110003" }).lean();
  assert.equal(String(user.agentId), String(other._id));
  assert.equal(user.referredBy ?? null, null, "no referral reward for Aggregator links");
});

test("statistics, search and Head Office reporting stay scoped", async () => {
  const user = await User.findOne({ phone: customer.phone }).lean();
  await Transaction.collection.insertMany([
    { customerId: user._id, agentId: agent._id, status: "SUCCESSFUL", amount: 500, createdAt: new Date(), reference: "a", reversalTransactionId: null },
    { customerId: user._id, agentId: agent._id, status: "FAILED", amount: 900, createdAt: new Date(), reference: "b", reversalTransactionId: null },
    { customerId: user._id, agentId: other._id, status: "SUCCESSFUL", amount: 700, createdAt: new Date(), reference: "c", reversalTransactionId: null },
  ]);
  const { summary } = (await call("GET", "/management/onboarding/summary", agent)).body;
  assert.deepEqual(summary, { totalOnboarded: 1, onboardedToday: 1, activeCustomers: 1, inactiveCustomers: 0,
    customersWithTransactions: 1, transactionVolume: 500, pendingActivations: 0 });
  const list = async query => (await call("GET", `/management/onboarding/customers?${query}`, agent)).body;
  assert.equal((await list("search=Amina")).total, 1);
  assert.equal((await list("search=Link")).total, 0, "another Aggregator's customer is invisible");
  assert.equal((await list("activity=INACTIVE")).total, 0);
  assert.equal((await list("activity=ACTIVE")).customers[0].successfulTransactions, 1);
  assert.equal((await list("from=2020-01-01&to=2020-01-31")).total, 0);
  assert.equal((await call("GET", "/management/onboarding/history", agent)).body.invitations[0].status, "ACTIVATED");
  assert.equal((await call("GET", "/admin/onboarding/aggregators", agent)).status, 403);
  for (const period of ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"]) {
    const report = (await call("GET", `/admin/onboarding/aggregators?period=${period}`, office)).body;
    assert.equal(report.totals?.newCustomers, 3, `${period} ${JSON.stringify(report)}`);
  }
  const past = (await call("GET", "/admin/onboarding/aggregators?period=CUSTOM&from=2020-01-01&to=2020-01-31", office)).body;
  assert.equal(past.totals.newCustomers, 0);
  const report = (await call("GET", "/admin/onboarding/aggregators?search=Mismatch", office)).body;
  assert.ok(report.aggregators[0].territoryIssues.length >= 1);
});
