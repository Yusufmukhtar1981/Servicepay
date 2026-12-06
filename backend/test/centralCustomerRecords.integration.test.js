"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const history = require("../services/adminTransactionHistory.service");
const records = require("../services/centralCustomerRecords.service");
const indexes = require("../scripts/centralRecordsIndexes");
const router = require("../routes/centralCustomerRecords.routes");
const User = require("../models/user.model"), Role = require("../models/role.model");
const Tx = require("../models/transaction.model"), Ledger = require("../models/ledgerEntry.model");
const Audit = require("../models/adminAuditLog.model");
const Official = require("../models/officialRecordsRequest.model");
const all = ["official_records.view", "official_records.manage", "official_records.approve",
  "official_records.export", "customer_records.export", "customer360.view",
  "customer360.financial", "customer360.kyc", "customer360.security",
  "transaction_intelligence.view", "audit.view", "support.view"];
let mongo, server, base, admin, reviewer, wildcard, manager, scopedWildcard, owner, other, firstId;
const id = () => new mongoose.Types.ObjectId();
async function raw(model, values) {
  const row = { _id: id(), createdAt: new Date(), ...values };
  if (model === Ledger) row.idempotencyKey = "LOCAL-RECORDS-" + row._id;
  await model.collection.insertOne(row); return row;
}
async function api(path, { actor = admin, method = "GET", body, stale = false } = {}) {
  const token = actor ? jwt.sign({ id: String(actor._id), authTokenVersion: 0,
    ...(stale ? { iat: Math.floor(Date.now() / 1000) - 1000 } : {}) },
    process.env.JWT_SECRET, { expiresIn: "1h" }) : null;
  const r = await fetch(base + path, { method, headers: {
    ...(token ? { Authorization: "Bearer " + token } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
  }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const type = r.headers.get("content-type") || "";
  return { http: r.status, body: type.includes("application/json") ? await r.json() :
    type.includes("application/pdf") ? Buffer.from(await r.arrayBuffer()) : await r.text() };
}
test.before(async () => {
  assert.equal(process.env.NODE_ENV, "test");
  assert(!process.env.MONGODB_URI, "Never run against ambient production credentials.");
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = mongo.getUri("central_records_disposable");
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  await mongoose.connect(uri);
  await Promise.all([...new Set([...history.sources.map(s => s.model), User, Role])].map(m => m.init()));
  await indexes.apply(mongoose.connection.db);
  const role = await raw(Role, { name: "LOCAL_RECORDS_HEAD_OFFICE", status: "ACTIVE", permissions: all, scopeType: "GLOBAL" });
  const scoped = await raw(Role, { name: "LOCAL_RECORDS_STATE", status: "ACTIVE",
    permissions: ["transaction_intelligence.view", "customer360.view", "customer360.financial"], scopeType: "STATE" });
  const user = (name, extra = {}) => raw(User, { fullName: name, email: name + "@example.test",
    phone: "080" + Math.floor(Math.random() * 1e8).toString().padStart(8, "0"),
    role: "HEAD_OFFICE", status: "ACTIVE", authTokenVersion: 0, ...extra });
  admin = await user("records-admin", { staffRoleId: role._id });
  reviewer = await user("records-reviewer", { staffRoleId: role._id });
  wildcard = await user("records-wildcard");
  manager = await user("records-manager", { role: "STATE_MANAGER", staffRoleId: scoped._id, zone: "NW", state: "Kano" });
  const wildcardRole = await raw(Role, { name: "LOCAL_SCOPED_WILDCARD", status: "ACTIVE",
    permissions: ["*", "customer360.view", "customer360.financial", "customer_records.export"], scopeType: "STATE" });
  scopedWildcard = await user("records-scoped-wildcard", { role: "STAFF", isStaff: true,
    staffRoleId: wildcardRole._id, zone: "NW", state: "Kano" });
  owner = await user("records-customer", { role: "CUSTOMER", zone: "NW", state: "Kano",
    customerId: "SP-CUSTOMER-RECORDS-001", accountNumber: "1234567890", walletBalance: 99.9 });
  other = await user("records-other", { role: "CUSTOMER", zone: "NE", state: "Bauchi", walletBalance: 0 });
  await raw(require("../models/kycProfile.model"), { user: owner._id, level: "TIER_2",
    status: "VERIFIED", bvnVerified: true, submittedBvn: "PRIVATE-LOCAL-IDENTITY" });
  await raw(require("../models/fintechCase.model"), { customer: owner._id,
    caseReference: "LOCAL-SUPPORT-RECORD", type: "COMPLAINT", category: "TRANSACTION",
    status: "OPEN", description: "Disposable support-history fixture" });
  await raw(require("../models/loginSecurityEvent.model"), { user: owner._id,
    eventType: "LOGIN_SUCCESS", outcome: "SUCCESS", severity: "LOW", workflowStatus: "OPEN" });
  await raw(Ledger, { user: owner._id, reference: "OPENING", service: "WALLET_FUNDING",
    direction: "CREDIT", amount: 100, openingBalance: 0, closingBalance: 100,
    status: "POSTED", createdAt: new Date("2026-11-30T10:00:00Z") });
  const tx = await raw(Tx, { customerId: owner._id, reference: "RECORDS-DATA", serviceType: "DATA",
    amount: 0.1, fee: 0, status: "SUCCESS", providerReference: "PROVIDER-RECORDS-REF",
    createdAt: new Date("2026-12-01T10:00:00Z") });
  firstId = "tx:" + tx._id;
  await raw(Ledger, { user: owner._id, transactionId: tx._id, reference: tx.reference, service: "DATA",
    direction: "DEBIT", amount: 0.1, openingBalance: 100, closingBalance: 99.9,
    status: "POSTED", createdAt: tx.createdAt });
  for (const [serviceType, status, amount] of [["FUTURE_SERVICE", "FAILED", 0.005], ["AIRTIME", "PENDING", 0],
    ["SOLAR_DEPOSIT", "PENDING", 0.1], ["BANK_TRANSFER", "PENDING", 0.3]]) {
    await raw(Tx, { customerId: owner._id, reference: "RECORDS-" + serviceType, serviceType,
      status, amount, createdAt: new Date("2026-12-01T11:00:00Z") });
  }
  await raw(Tx, { customerId: other._id, reference: "OTHER-SCOPE", serviceType: "DATA",
    amount: 1, status: "FAILED", createdAt: new Date("2026-12-01T12:00:00Z") });
  const app = express(); app.use(express.json()); app.use("/records", router);
  server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}/records`;
});
test.after(async () => {
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await mongoose.disconnect(); if (mongo) await mongo.stop();
});
test("anonymous, customer and scoped management access denied; only Head Office can access central records", async () => {
  assert.equal((await api("/transactions", { actor: null })).http, 401);
  assert.equal((await api("/transactions", { actor: owner })).http, 403);
  const global = await api("/transactions?limit=100");
  assert.equal(global.http, 200);
  assert(global.body.data.items.some(r => r.reference === "OTHER-SCOPE"));
  const scoped = await api("/transactions?limit=100", { actor: manager });
  assert.equal(scoped.http, 403);
  assert.equal((await api("/customers/" + other._id + "/sections/personal", { actor: manager })).http, 403);
});
test("small/zero amounts, future services, failed and pending records remain visible", async () => {
  const r = await api("/transactions?customerId=" + owner._id + "&limit=100");
  assert.equal(r.http, 200);
  assert(r.body.data.items.some(x => x.amount === 0.005 && x.status === "FAILED"));
  assert(r.body.data.items.some(x => x.amount === 0 && x.status === "PENDING"));
  assert.equal(r.body.data.summary.valueIsNonAdditive, true);
  assert.equal(r.body.data.items.filter(x => x.reference === "RECORDS-DATA").length, 1);
});
test("search accepts provider reference, human customer ID and exact small amount", async () => {
  for (const search of ["PROVIDER-RECORDS-REF", "SP-CUSTOMER-RECORDS-001", "0.005"]) {
    const r = await api("/transactions?search=" + encodeURIComponent(search));
    assert.equal(r.http, 200); assert(r.body.data.items.length > 0);
  }
});
test("transaction filters and pagination retain distinct historical records", async () => {
  const query = "/transactions?customerId=" + owner._id + "&limit=1";
  const a = await api(query + "&page=1"), b = await api(query + "&page=2");
  assert.equal(a.http, 200); assert.equal(b.http, 200);
  assert.notEqual(a.body.data.items[0].id, b.body.data.items[0].id);
  const failed = await api("/transactions?customerId=" + owner._id + "&status=FAILED&serviceTypes=FUTURE_SERVICE");
  assert.equal(failed.http, 200); assert.equal(failed.body.data.items.length, 1);
  assert.equal(failed.body.data.items[0].amount, 0.005);
});
test("details retain verified captured balances; scoped ID access cannot escape scope", async () => {
  const r = await api("/transactions/" + encodeURIComponent(firstId));
  assert.equal(r.http, 200);
  assert.equal(r.body.data.balanceBefore, 100);
  assert.equal(r.body.data.balanceAfter, 99.9);
  const otherTx = await Tx.findOne({ reference: "OTHER-SCOPE" }).lean();
  assert.equal((await api("/transactions/tx:" + otherTx._id, { actor: manager })).http, 403);
});
test("Head Office exports directly without extra grants but still needs recent login", async () => {
  assert.equal((await api("/transactions/export.csv", { actor: wildcard })).http, 200);
  assert.equal((await api("/transactions/export.csv", { stale: true })).http, 401);
  const csv = await api("/transactions/export.csv?customerId=" + owner._id);
  assert.equal(csv.http, 200); assert.match(csv.body, /RECORDS-DATA/);
});
test("ledger-reconciled PDF/CSV include references without changing financial records", async () => {
  const snapshot = async () => crypto.createHash("sha256").update(JSON.stringify(await Promise.all([
    User.find({}).select("walletBalance walletHeldBalance").sort({ _id: 1 }).lean(),
    Tx.find({}).sort({ _id: 1 }).lean(), Ledger.find({}).sort({ _id: 1 }).lean(),
  ]))).digest("hex");
  const before = await snapshot();
  for (const format of ["pdf", "csv"]) {
    const r = await api("/customers/" + owner._id + "/statement", { method: "POST",
      body: { start: "2026-12-01", end: "2026-12-01", categories: ["DATA"], format } });
    assert.equal(r.http, 200, JSON.stringify(r.body));
    if (format === "pdf") assert.equal(r.body.subarray(0, 5).toString(), "%PDF-");
    else { assert.match(r.body, /SP-STMT-/); assert.match(r.body, /99\.90/); }
  }
  assert.equal(await snapshot(), before);
});
test("Head Office registers and exports directly with immutable scope, idempotence, recent sign-in and audit hash", async () => {
  const body = { customerId: String(owner._id), requestKey: "local-official-request-key-001",
    authority: "Disposable local test authority", authorityReference: "LOCAL-001",
    legalBasis: "Isolated automated test, never a real court order",
    requestedInformation: "Financial transaction history only", requestedAt: "2026-12-01",
    start: "2026-12-01", end: "2026-12-01", categories: ["DATA"], preservation: true };
  assert.equal((await api("/official-requests", { actor: wildcard })).http, 200);
  const created = await api("/official-requests", { method: "POST", body });
  assert.equal(created.http, 201, JSON.stringify(created.body));
  const requestId = created.body.data._id;
  const duplicate = await api("/official-requests", { method: "POST", body });
  assert.equal(duplicate.body.data._id, requestId);
  assert.equal(await Official.countDocuments(), 1);
  assert.equal(await records.preservationActive(owner._id), true);
  assert.equal((await api(`/official-requests/${requestId}/export.csv`, { stale: true })).http, 401);
  assert.equal((await api(`/official-requests/${requestId}/export.csv`, { actor: manager })).http, 403);
  const decision = { status: "APPROVED", confirmed: true, reason: "Independent disposable test review" };
  assert.equal((await api(`/official-requests/${requestId}/decision`, { method: "POST", body: decision })).http, 400);
  assert.equal((await api(`/official-requests/${requestId}/export.csv?customerId=${other._id}`)).http, 400);
  const exported = await api(`/official-requests/${requestId}/export.csv`);
  assert.equal(exported.http, 200); assert.match(exported.body, /RECORDS-DATA/);
  assert.doesNotMatch(exported.body, /OTHER-SCOPE|FUTURE_SERVICE|RECORDS-AIRTIME/);
  assert(await Audit.exists({ "metadata.operation": "OFFICIAL_EXPORT_GENERATED_AND_RELEASED", "metadata.sha256": { $exists: true } }));
  assert.equal((await api(`/official-requests/${requestId}/decision`, { actor: admin, method: "POST",
    body: { status: "CLOSED", confirmed: true, reason: "Test request completed and preservation released" } })).http, 200);
  assert.equal(await records.preservationActive(owner._id), false);
  assert.equal((await api(`/official-requests/${requestId}/export.csv`)).http, 409);
  assert.equal(await Official.countDocuments({ status: "APPROVED" }), 0);
});
test("audit and official-request deletion are blocked through application model methods", async () => {
  assert.match(records.csvCell("\u0000=1+1"), /^"'=/);
  await assert.rejects(Audit.deleteMany({}), /immutable/i);
  await assert.rejects(Official.deleteMany({}), /cannot be deleted/i);
  await assert.rejects(Audit.updateMany({}, { $set: { reason: "overwrite" } }), /immutable/i);
  await assert.rejects(Official.updateMany({}, [{ $set: { customer: other._id } }], { updatePipeline: true }), /immutable/i);
  await assert.rejects(Official.bulkWrite([{ deleteMany: { filter: {} } }]), /cannot be deleted/i);
});
test("existing customer sections enforce sensitive permissions and index preparation is repeatable", async () => {
  for (const section of ["personal", "account", "kyc", "wallet", "referrals", "support", "security", "actions"]) {
    const result = await api(`/customers/${owner._id}/sections/${section}`);
    assert.equal(result.http, 200, section + ": " + JSON.stringify(result.body));
    assert(Array.isArray(result.body.data.items));
  }
  assert.equal((await api(`/customers/${owner._id}/sections/kyc`, { actor: wildcard })).http, 200);
  assert.equal((await api(`/customers/${owner._id}/sections/security`, { actor: wildcard })).http, 200);
  assert.equal((await api(`/customers/${owner._id}/sections/kyc`, { actor: manager })).http, 403);
  assert.equal((await api(`/customers/${owner._id}/sections/security`, { actor: manager })).http, 403);
  const kyc = await api(`/customers/${owner._id}/sections/kyc`);
  assert(kyc.body.data.items.some(r => r.bvnVerified === true));
  assert(!JSON.stringify(kyc.body).includes("PRIVATE-LOCAL-IDENTITY"));
  const support = await api(`/customers/${owner._id}/sections/support`);
  assert(support.body.data.items.some(r => r.caseReference === "LOCAL-SUPPORT-RECORD"));
  const security = await api(`/customers/${owner._id}/sections/security`);
  assert(security.body.data.items.some(r => r.eventType === "LOGIN_SUCCESS"));
  assert.equal((await indexes.apply(mongoose.connection.db)).created.length, 0);
});
test("Head Office directly exports allowlisted KYC status without an extra grant or identity secrets", async () => {
  const created = await api("/official-requests", {actor: wildcard, method: "POST", body: {
    customerId: String(owner._id), requestKey: "local-status-summary-request-002",
    authority: "Disposable local status test", authorityReference: "LOCAL-STATUS-002",
    legalBasis: "Isolated test only", requestedInformation: "KYC status summary only",
    requestedAt: "2026-12-01", start: "2026-12-01", end: "2026-12-01",
    categories: ["DATA"], informationTypes: ["KYC_SUMMARY"], preservation: false,
  }});
  assert.equal(created.http, 201);
  const exported = await api(`/official-requests/${created.body.data._id}/export.csv`, {actor: wildcard});
  assert.equal(exported.http, 200);
  assert.match(exported.body, /Current KYC summary/);
  assert(!exported.body.includes("PRIVATE-LOCAL-IDENTITY"));
});
test("deposit and transfer sections include recorded financial categories without changing custody", async () => {
  const deposits = await api(`/customers/${owner._id}/history?group=DEPOSITS_WITHDRAWALS`);
  assert.equal(deposits.http, 200);
  assert(deposits.body.data.items.some(r => r.serviceType === "SOLAR_DEPOSIT"));
  const transfers = await api(`/customers/${owner._id}/history?group=TRANSFERS`);
  assert.equal(transfers.http, 200);
  assert(transfers.body.data.items.some(r => r.serviceType === "BANK_TRANSFER"));
  assert(transfers.body.data.items.every(r => /TRANSFER/.test(r.serviceType)));
});
test("a scoped staff wildcard cannot widen personal records or statement exports", async () => {
  assert.equal((await api(`/customers/${owner._id}/sections/personal`, { actor: scopedWildcard })).http, 403);
  assert.equal((await api(`/customers/${other._id}/sections/personal`, { actor: scopedWildcard })).http, 403);
  assert.equal((await api(`/customers/${other._id}/statement`, { actor: scopedWildcard, method: "POST",
    body: { format: "csv", start: "2026-12-01", end: "2026-12-01" } })).http, 403);
});
