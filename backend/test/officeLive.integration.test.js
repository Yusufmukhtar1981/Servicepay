"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const express = require("express");
const jwt = require("jsonwebtoken");
if (["MONGODB_URI", "MONGO_URI", "MONGO_URL", "DATABASE_URL"].some(k => process.env[k]))
  throw new Error("Office Live tests require a disposable database without ambient credentials.");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const Target = require("../models/dashboardTarget.model");
const reporting = require("../services/officeLive.service");
const { protect } = require("../middleware/auth.middleware");
const router = require("../routes/officeLive.routes");
const now = new Date("2026-04-02T10:30:00Z");
let mongo, server, base, owner, customer, agent, counter = 0;
const tokenFor = (id, extra = {}) => jwt.sign({ id: String(id), authTokenVersion: 0, ...extra },
  process.env.JWT_SECRET, { algorithm: "HS256", expiresIn: "1h" });
const request = async (path, token, method = "GET", body) => {
  const response = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, headers: response.headers,
    body: response.status === 204 ? null : await response.json() };
};
const row = (serviceType, status, amount, extra = {}) => ({
  _id: new mongoose.Types.ObjectId(), reference: `office-fixture-${counter++}`, customerId: customer._id,
  serviceType, status, amount, provider: "TELECOM_ABODE", createdAt: now, updatedAt: now, ...extra,
});
test.before(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ args: ["--nounixsocket"] }] });
  await mongoose.connect(mongo.getUri());
  await User.init();
  const app = express();
  app.use(express.json());
  app.use("/office", router);
  app.post("/ordinary-admin", protect, (_req, res) => res.status(204).end());
  await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect(); await mongo?.stop();
});
test.beforeEach(async () => {
  reporting.resetCache();
  // Disposable fixture cleanup only; production reward immutability stays intact.
  await Promise.all([User.deleteMany({}), Transaction.collection.deleteMany({}), Target.deleteMany({})]);
  const make = (role, suffix, phone) => User.create({ fullName: `Office ${suffix}`, email: `${suffix}@example.invalid`,
    phone, password: "OnlySandbox123!", role, status: "ACTIVE", walletBalance: 1234.56 });
  owner = await make("HEAD_OFFICE", "Owner", "08060000001");
  agent = await make("AGENT", "Agent", "08060000002");
  customer = await make("CUSTOMER", "Customer", "08060000003");
  await User.collection.updateOne({ _id: customer._id }, { $set: {
    createdAt: now, createdByStaffId: agent._id, agentId: agent._id,
    "virtualAccount.accountNumber": "0123456789", "virtualAccount.status": "FAILED",
  } });
});
test.afterEach(async () => {
  assert.equal((await User.findById(customer._id)).walletBalance, 1234.56);
});
test("WAT windows cross UTC boundaries and cover calendar months", () => {
  const w = reporting.windows(new Date("2026-01-01T00:15:00+01:00"));
  assert.equal(w.today.toISOString(), "2025-12-31T23:00:00.000Z");
  assert.equal(w.start.toISOString(), "2025-07-31T23:00:00.000Z");
  assert.equal(w.dayKey, "2026-01-01");
});
test("empty reporting has no invented activity, revenue, success rate or provider connectivity", async () => {
  const value = await reporting.snapshot(now);
  assert.equal(value.kpis.todayTransactions, 0);
  assert.equal(value.kpis.successRate, null);
  assert.equal(value.kpis.registeredCustomers, 1);
  assert.equal(value.kpis.newCustomersToday, 1);
  assert.equal(value.kpis.activeCustomers30d, 0);
  assert.equal(value.revenue.knownAmount, 0);
  assert.equal(value.revenue.complete, true);
  assert.equal(value.trends.hourly.length, 24);
  assert.equal(value.trends.daily.length, 30);
  assert.equal(value.trends.weekly.length, 12);
  assert.equal(value.trends.monthly.length, 6);
  assert.equal(value.virtualAccounts.assigned, 1, "An assigned bank number wins over an inconsistent lifecycle label.");
});
test("canonical KPIs deduplicate mirrored credits and derivatives, preserve all statuses, and never count principal as revenue", async () => {
  const attribution = { agentId: agent._id, zonalManagerId: agent._id, hierarchyCapturedAt: now };
  await Transaction.collection.insertMany([
    row("DATA", "SUCCESSFUL", 100, { ...attribution, providerEvidenceCorrelated: true, providerEvidenceOutcome: "SUCCESS",
      providerResponse: { financialAccounting: { providerCost: 80, status: "CONFIRMED" } } }),
    row("AIRTIME", "FAILED", 50, attribution), row("DATA", "PENDING", 75, attribution),
    row("DATA", "REFUNDED", 80), row("AIRTIME", "SUCCESSFUL", 200),
    row("TRANSFER", "SUCCESSFUL", 300, { providerResponse: { transactionDirection: "DEBIT" } }),
    row("TRANSFER", "SUCCESSFUL", 300, { providerResponse: { transactionDirection: "CREDIT" } }),
    row("REFUND", "SUCCESSFUL", 100), row("REFERRAL_BONUS", "SUCCESSFUL", 50),
    row("DATA", "SUCCESSFUL", 40, { createdAt: new Date("2026-04-01T22:59:59Z") }),
    row("08012345678", "private@example.invalid", 150, { provider: "private-provider-token" }),
  ]);
  const value = await reporting.snapshot(now);
  assert.equal(value.kpis.todayTransactions, 7);
  assert.equal(value.kpis.volume, 955);
  assert.equal(value.kpis.successful, 3);
  assert.equal(value.kpis.failed, 1); assert.equal(value.kpis.pending, 1);
  assert.equal(value.kpis.refunded, 1); assert.equal(value.kpis.other, 1);
  assert.equal(value.kpis.successRate, (3 / 7) * 100);
  assert.equal(value.kpis.successfulVolume, 600);
  assert.equal(value.kpis.activeCustomers30d, 1);
  assert.equal(value.revenue.knownAmount, 20);
  assert.equal(value.revenue.complete, false);
  assert.equal(value.staff[0].transactions, 1, "The same actor in multiple hierarchy slots is counted once.");
  assert.equal(value.staff[0].volume, 100);
  assert.equal(value.staff[0].registrations, 1);
  assert.equal(value.services.find(s => s.serviceType === "OTHER").count, 1);
  assert.ok(value.health.providers.every(p => p.status === "NOT_PROBED"));
  const serialized = JSON.stringify(value);
  for (const secret of ["0123456789", customer.email, customer.phone, "private@example.invalid", "private-provider-token", "08012345678",
    String(customer._id), "office-fixture-", "OnlySandbox123!"]) assert.ok(!serialized.includes(secret), secret);
});
test("reversed and unverified records cannot create verified company revenue", async () => {
  const id = new mongoose.Types.ObjectId();
  await Transaction.collection.insertMany([
    row("DATA", "SUCCESSFUL", 500, { _id: id, providerEvidenceCorrelated: true, providerEvidenceOutcome: "SUCCESS",
      providerResponse: { financialAccounting: { providerCost: 100, status: "CONFIRMED" } } }),
    row("REFUND", "SUCCESSFUL", 500, { reversedTransactionId: id }),
    row("WALLET_FUNDING", "SUCCESSFUL", 100000),
    row("DATA", "SUCCESSFUL", 200, { providerResponse: { financialAccounting: { providerCost: 1 } } }),
  ]);
  const value = await reporting.snapshot(now);
  assert.equal(value.revenue.knownTransactions, 0);
  assert.ok(value.revenue.knownAmount === null || value.revenue.knownAmount === 0);
  assert.equal(value.revenue.complete, false);
});
test("legacy un-captured hierarchy is not silently attributed to current managers", async () => {
  await Transaction.collection.insertMany([
    row("DATA", "SUCCESSFUL", 100, { agentId: agent._id }),
    row("DATA", "SUCCESSFUL", 100, { agentId: customer._id, hierarchyCapturedAt: now }),
  ]);
  const value = await reporting.snapshot(now);
  assert.equal(value.staff[0].transactions, 0);
  assert.equal(value.staff[0].registrations, 1);
  assert.equal(value.staff.some(s => s.label === customer.fullName), false);
});
test("targets use existing management definitions rather than substituting successful-only office attribution", async () => {
  const analytics = require("../services/managementAnalytics.service");
  const original = analytics.scope;
  analytics.scope = async () => ({ customers: { _id: customer._id }, transactions: { customerId: customer._id } });
  try {
    await Target.create({ key: `hierarchy:${agent._id}:DAILY:2026-04-02`,
      values: { transactions: 10, newCustomers: 3 }, management: { subjectId: agent._id,
        period: "DAILY", startsAt: new Date("2026-04-01T23:00:00Z"), endsAt: new Date("2026-04-02T23:00:00Z") } });
    await User.collection.updateOne({ _id: customer._id }, { $set: { createdAt: new Date(+now - 1) } });
    await Transaction.collection.insertMany([
      row("DATA", "SUCCESSFUL", 100, { agentId: agent._id, hierarchyCapturedAt: now, createdAt: new Date(+now - 1) }),
      row("DATA", "FAILED", 100, { agentId: agent._id, hierarchyCapturedAt: now, createdAt: new Date(+now - 1) }),
    ]);
    const value = await reporting.snapshot(now);
    assert.equal(value.staff[0].transactions, 1);
    assert.deepEqual(value.staff[0].targets.map(t => [t.metric, t.target, t.actual]),
      [["transactions", 10, 2], ["newCustomers", 3, 1]]);
    reporting.resetCache();
    analytics.scope = async () => { throw new Error("Unverifiable hierarchy"); };
    const partial = await reporting.snapshot(now);
    assert.ok(partial.staff[0].targets.every(t => t.actual === null));
  } finally { analytics.scope = original; }
});
test("concurrent snapshots use single-flight caching, and midnight invalidates the cache", async () => {
  const aggregate = Transaction.aggregate;
  let calls = 0;
  Transaction.aggregate = function (...args) { calls++; return aggregate.apply(this, args); };
  try {
    const values = await Promise.all(Array.from({ length: 12 }, () => reporting.snapshot(now)));
    assert.ok(values.every(value => value === values[0]));
    assert.equal(calls, 3, "Canonical, revenue and commission queue aggregates share one cached snapshot.");
    await reporting.snapshot(new Date(+now + 1000)); assert.equal(calls, 3);
  } finally { Transaction.aggregate = aggregate; }
  reporting.resetCache();
  await reporting.snapshot(new Date("2026-04-02T22:59:59Z"));
  const next = await reporting.snapshot(new Date("2026-04-02T23:00:00Z"));
  assert.equal(next.asOf, "2026-04-02T23:00:00.000Z");
});
test("snapshot API requires authorized global Head Office and forbids arbitrary filters", async () => {
  assert.equal((await request("/office/snapshot")).status, 401);
  for (const user of [customer, agent]) assert.equal((await request("/office/snapshot", tokenFor(user._id))).status, 403);
  const full = tokenFor(owner._id);
  const response = await request("/office/snapshot", full);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await request("/office/snapshot?customerId=anything", full)).status, 400);
  assert.equal((await request("/office/display-session", full, "POST", { scope: "*" })).status, 400);
});
test("display credential is short-lived, read-only, audience-bound and rejected by ordinary Admin auth", async () => {
  const full = tokenFor(owner._id);
  const response = await request("/office/display-session", full, "POST", {});
  assert.equal(response.status, 200);
  const display = response.body.data.token, claims = jwt.decode(display);
  assert.equal(claims.tokenUse, "office-live-display");
  for (const forbidden of ["id", "userId", "_id"]) assert.equal(claims[forbidden], undefined);
  assert.ok(claims.exp <= jwt.decode(full).exp);
  assert.ok(claims.exp - claims.iat <= 8 * 3600);
  assert.equal((await request("/office/snapshot", display)).status, 200);
  assert.equal((await request("/ordinary-admin", display, "POST", {})).status, 401);
  assert.equal((await request("/office/display-session", display, "POST", {})).status, 401);
  const wrongAudience = jwt.sign({ ...claims, aud: "another-api" }, process.env.JWT_SECRET, { algorithm: "HS256" });
  assert.equal((await request("/office/snapshot", wrongAudience)).status, 401);
  const expired = jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 1 }, process.env.JWT_SECRET, { algorithm: "HS256" });
  assert.equal((await request("/office/snapshot", expired)).status, 401);
});
test("display access rechecks revocation, active status, required password change and current role", async () => {
  const display = (await request("/office/display-session", tokenFor(owner._id), "POST", {})).body.data.token;
  for (const change of [{ authTokenVersion: 1 }, { status: "SUSPENDED" }, { isDeleted: true },
    { mustChangePassword: true }, { role: "CUSTOMER" }]) {
    await User.collection.updateOne({ _id: owner._id }, { $set: change });
    assert.ok([401, 403].includes((await request("/office/snapshot", display)).status), JSON.stringify(change));
    await User.collection.updateOne({ _id: owner._id }, { $set: {
      authTokenVersion: 0, status: "ACTIVE", isDeleted: false, mustChangePassword: false, role: "HEAD_OFFICE" } });
  }
});
test("database failures return bounded generic unavailability, not raw diagnostics or fake totals", async () => {
  const original = reporting.snapshot;
  reporting.snapshot = async () => { throw new Error("private-database-credential"); };
  try {
    const response = await request("/office/snapshot", tokenFor(owner._id));
    assert.equal(response.status, 503); assert.equal(response.headers.get("retry-after"), "25");
    assert.equal(response.body.data, undefined);
    assert.ok(!JSON.stringify(response.body).includes("private-database-credential"));
  } finally { reporting.snapshot = original; }
});
