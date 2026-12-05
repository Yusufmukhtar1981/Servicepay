"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const history = require("../services/adminTransactionHistory.service");
const router = require("../routes/adminTransactionHistory.routes");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const Ledger = require("../models/ledgerEntry.model");
const Audit = require("../models/adminAuditLog.model");
const adjustments = require("../controllers/adminWalletAdjustment.controller");
let mongo, server, root, owner, other, admin, staff, snapshots;
const objectId = () => new mongoose.Types.ObjectId();
const now = new Date("2026-12-05T10:20:30.000Z");
const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const models = Object.fromEntries(history.sources.map(s => [s.key, s.model]));
async function api(route, { actor = admin, method = "GET", body } = {}) {
  const response = await fetch(root + route, { method,
    headers: { ...(actor ? { Authorization: "Bearer " + jwt.sign({ id: String(actor._id), authTokenVersion: 0 }, process.env.JWT_SECRET, { expiresIn: "5m" }) } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, headers: response.headers, text: await response.text() };
}
const json = response => JSON.parse(response.text);
async function raw(model, values) {
  const row = { _id: objectId(), createdAt: now, updatedAt: now, ...values };
  await model.collection.insertOne(row); return row;
}
async function posting(values) {
  return raw(Ledger, { user: owner._id, service: "WALLET_ADJUSTMENT", amount: 10,
    direction: "CREDIT", openingBalance: 100, closingBalance: 110, reference: "LEDGER-" + objectId(),
    idempotencyKey: "fixture-" + objectId(), status: "POSTED", ...values });
}
async function financialSnapshot() {
  return hash(await Promise.all([User.find({}).sort({ _id: 1 }).lean(), Transaction.find({}).sort({ _id: 1 }).lean(),
    Ledger.find({}).sort({ _id: 1 }).lean()]));
}
test.before(async () => {
  assert.equal(process.env.NODE_ENV, "test");
  assert(!process.env.MONGODB_URI, "Ambient production database credentials must be stripped.");
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = mongo.getUri("admin_history_isolated");
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  await mongoose.connect(uri);
  // Isolated fixtures must finish catalog/index creation before an existing
  // wallet producer opens its multi-document transaction.
  await Promise.all([...new Set([...Object.values(models), User])].map(model => model.init()));
  admin = await raw(User, { fullName: "History Head Office", phone: "08080000001", email: "history-admin@example.test", role: "HEAD_OFFICE", status: "ACTIVE", authTokenVersion: 0 });
  staff = await raw(User, { fullName: "History staff", phone: "08080000002", email: "history-denied@example.test", role: "CUSTOMER", status: "ACTIVE", authTokenVersion: 0 });
  owner = await raw(User, { fullName: "History Owner", phone: "08012345678", email: "history-owner@example.test",
    role: "CUSTOMER", status: "ACTIVE", authTokenVersion: 0, walletBalance: 1000 });
  other = await raw(User, { fullName: "Other Customer", phone: "08087654321", email: "history-other@example.test", role: "CUSTOMER", status: "ACTIVE", walletBalance: 1000 });
  const types = [...Transaction.schema.path("serviceType").enumValues, "FUTURE_LEGACY_SERVICE"];
  await Transaction.collection.insertMany(types.map((serviceType, n) => ({
    _id: objectId(), customerId: owner._id, reference: "TYPE-" + serviceType,
    serviceType, amount: n + 1, status: ["SUCCESSFUL", "FAILED", "PENDING", "REFUNDED", "REVERSED"][n % 5],
    provider: n % 2 ? "TELECOM_ABODE" : "INTERNAL", createdAt: now, updatedAt: now,
  })));
  await raw(Transaction, { customerId: other._id, reference: "OTHER-CUSTOMER", serviceType: "DATA", amount: 200, status: "SUCCESSFUL" });
  const app = express(); app.use(express.json());
  app.post("/fixture-adjustment", (req, res) => { req.user = admin; return adjustments.adjustCustomerWallet(req, res); });
  app.use("/history", router);
  server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  root = "http://127.0.0.1:" + server.address().port;
});
test.after(async () => { if (server) await new Promise(resolve => server.close(resolve)); await mongoose.disconnect(); if (mongo) await mongo.stop(); });

test("all existing transaction categories and exact customer isolation, including unknown legacy types", async () => {
  const result = await history.list({ customerId: String(owner._id), limit: 100 });
  const types = new Set(result.items.map(x => x.serviceType));
  for (const type of Transaction.schema.path("serviceType").enumValues) assert(types.has(type), type);
  assert(types.has("FUTURE_LEGACY_SERVICE"));
  assert(result.items.every(x => x.customer.id === String(owner._id)));
  assert(!JSON.stringify(result).includes(owner.phone));
  assert(!JSON.stringify(result).includes(owner.email));
  assert.equal(result.items.find(x => x.reference === "TYPE-DATA").balanceBefore, null);
});
test("real existing adjustment handler records credits/debits once and unified history exposes actor/reason/snapshots", async () => {
  for (const [action, amount] of [["CREDIT", 25.4], ["DEBIT", 10]]) {
    const body = { identifier: String(owner._id), action, amount, reason: "Isolated auditability verification", reference: "ADJUST-" + action,
      idempotencyKey: "history-adjustment-fixture-" + action };
    let r = await api("/fixture-adjustment", { method: "POST", body });
    assert.equal(r.status, 200, r.text);
    r = await api("/fixture-adjustment", { method: "POST", body });
    assert.equal(r.status, 200); assert.equal(json(r).duplicate, true);
  }
  const result = await history.list({ customerId: String(owner._id), serviceType: "ADMIN_ADJUSTMENT", limit: 100 });
  assert.equal(result.items.length, 2, "Ledger and audit evidence must not create duplicate history rows.");
  for (const row of result.items) {
    assert.equal(row.recordSource, "LEDGER"); assert.equal(row.actor.id, String(admin._id));
    assert.equal(row.actor.name, "History Head Office");
    assert.equal(row.reason, "Isolated auditability verification");
    assert.equal(row.status, "SUCCESSFUL");
    assert.notEqual(row.balanceBefore, null); assert.notEqual(row.balanceAfter, null);
    const detail = await history.detail(row.id); assert.equal(detail.ledgerEvents.length, 1);
  }
  const credit = result.items.find(x => x.direction === "CREDIT");
  const debit = result.items.find(x => x.direction === "DEBIT");
  assert.equal(credit.balanceBefore, 1000); assert.equal(credit.balanceAfter, 1025.4);
  assert.equal(debit.balanceBefore, 1025.4); assert.equal(debit.balanceAfter, 1015.4);
  snapshots = await financialSnapshot();
});
test("linked DATA debit is one transaction; pending is not fabricated success and refund remains separate", async () => {
  const tx = await raw(Transaction, { customerId: owner._id, reference: "DATA-PENDING", serviceType: "DATA",
    amount: 300, status: "PENDING", provider: "TELECOM_ABODE", providerStatus: "PENDING",
    providerResponse: { network: "MTN", planName: "Fixture 1GB", apiKey: "must-not-leak-key",
      pin: "123456", bvn: "12345678901", password: "must-not-leak-password", failureReason: 'api_key="must-not-leak-key"' } });
  await posting({ service: "DATA", reference: tx.reference, transactionId: tx._id, direction: "DEBIT",
    amount: 300, openingBalance: 1000, closingBalance: 700 });
  const refund = await posting({ service: "REFUND", reference: "REFUND-DATA-PENDING", transactionId: tx._id,
    direction: "CREDIT", amount: 300, openingBalance: 700, closingBalance: 1000, reversalOf: objectId() });
  const rows = (await history.list({ customerId: String(owner._id), search: "DATA-PENDING", limit: 100 })).items;
  assert.equal(rows.length, 2);
  const primary = rows.find(x => x.id.startsWith("tx:"));
  assert.equal(primary.status, "PENDING"); assert.equal(primary.balanceBefore, 1000); assert.equal(primary.balanceAfter, 700);
  const detail = await history.detail(primary.id);
  assert(detail.details.some(x => x.label === "Data plan" && x.value === "Fixture 1GB"));
  const encoded = JSON.stringify(detail);
  for (const secret of ["must-not-leak-key", "must-not-leak-password", "12345678901", "123456"]) assert(!encoded.includes(secret));
  assert(rows.some(x => x.id === "ledger:" + refund._id && x.status === "REFUNDED"));
});
test("sender and receiver history both include internal transfers without ledger duplicates", async () => {
  const tx = await raw(models.transfer, { sender: owner._id, receiver: other._id, reference: "INTERNAL-TRANSFER",
    amount: 50, status: "SUCCESSFUL" });
  await posting({ service: "TRANSFER", reference: tx.reference, amount: 50, direction: "DEBIT", openingBalance: 100, closingBalance: 50 });
  await posting({ user: other._id, service: "TRANSFER", reference: tx.reference, amount: 50, direction: "CREDIT", openingBalance: 100, closingBalance: 150 });
  for (const [customer, direction] of [[owner, "DEBIT"], [other, "CREDIT"]]) {
    const rows = (await history.list({ customerId: String(customer._id), search: tx.reference })).items;
    assert.equal(rows.length, 1); assert.equal(rows[0].direction, direction);
    assert(rows[0].id.endsWith(String(customer._id)));
    const d = await history.detail(rows[0].id);
    assert(d.details.some(x => x.label === "Sender ID"));
    assert(d.details.some(x => x.label === "Receiver ID"));
  }
});
test("bank transfers, funding requests, withdrawals and feature payments retain independent pending/failed records", async () => {
  await raw(models["bank-transfer"], { sender: owner._id, reference: "BANK-FIXTURE", amount: 100, totalDebit: 110, transferFee: 10, status: "PENDING" });
  await posting({ service: "BANK_TRANSFER", reference: "BANK-FIXTURE", amount: 110, direction: "DEBIT", openingBalance: 1000, closingBalance: 890 });
  await raw(models["manual-funding"], { user: owner._id, paymentReference: "MANUAL-FIXTURE", amount: 20, status: "PENDING" });
  await raw(models.withdrawal, { user: owner._id, reference: "WITHDRAWAL-FIXTURE", amount: 100, status: "FAILED" });
  await raw(models["feature-payment"], { payer: owner._id, beneficiary: other._id, reference: "FEATURE-FIXTURE",
    amount: 25, featureType: "DELIVERY", status: "PENDING" });
  const result = await history.list({ customerId: String(owner._id), limit: 100 });
  for (const ref of ["BANK-FIXTURE", "MANUAL-FIXTURE", "WITHDRAWAL-FIXTURE", "FEATURE-FIXTURE"]) {
    assert.equal(result.items.filter(x => x.reference === ref).length, 1, ref);
  }
  const bank = result.items.find(x => x.reference === "BANK-FIXTURE");
  assert.equal(bank.amount, 100); assert.equal(bank.fee, 10); assert.equal(bank.totalAmount, 110);
  assert.equal(bank.status, "PENDING"); assert.equal(bank.balanceAfter, 890);
});
test("legacy audit-only adjustments are visible but never falsely certified as immutable ledger evidence", async () => {
  await raw(Audit, { actorId: admin._id, actorName: "Historical Admin", actorRole: "HEAD_OFFICE",
    targetUserId: owner._id, action: "WALLET_CREDITED", status: "SUCCESSFUL", reason: "Legacy correction",
    metadata: { amount: 7, reference: "LEGACY-AUDIT-ONLY" },
    previousData: { walletBalance: 10 }, newData: { walletBalance: 17 } });
  const result = await history.list({ search: "LEGACY-AUDIT-ONLY" });
  assert.equal(result.items.length, 1); const row = result.items[0];
  assert.equal(row.recordSource, "AUDIT"); assert.equal(row.amount, 7);
  assert.equal(row.balanceBefore, null); assert.equal(row.actor.name, "Historical Admin");
  const detail = await history.detail(row.id);
  assert(detail.notes.some(x => x.includes("Legacy audit evidence")));
  assert(detail.details.some(x => x.label.startsWith("Audit-recorded balance before") && x.value === 10));
});
test("search, combined filters, inclusive dates, deterministic pagination and amount sorting", async () => {
  const q = { customerId: String(owner._id), from: "2026-12-05", to: "2026-12-05", minAmount: "1", maxAmount: "30", sortBy: "amount", sortOrder: "asc", limit: 2 };
  const first = await history.list(q); const second = await history.list({ ...q, page: 2 });
  assert.equal(first.items.length, 2); assert.equal(second.items.length, 2);
  assert(!first.items.some(a => second.items.some(b => a.id === b.id)));
  assert(first.items[0].amount <= first.items[1].amount);
  assert.equal((await history.list({ customerId: String(owner._id), search: "08012345678", limit: 100 })).pagination.total,
    (await history.list({ customerId: String(owner._id), limit: 100 })).pagination.total);
  assert((await history.list({ search: String(owner._id), status: "PENDING", provider: "TELECOM_ABODE", serviceType: "DATA" })).items.every(x => x.status === "PENDING"));
  for (const query of [{ page: "abc" }, { customerId: "wrong" }, { from: "2026-02-30" }, { minAmount: "foo" }, { minAmount: 2, maxAmount: 1 }, { sortBy: "$where" }]) {
    assert.throws(() => history.options(query));
  }
});
test("native authentication protects reads and exports; CSV is scoped, masked and audited; reads never change funds", async () => {
  for (const route of ["/history", "/history/export.csv", "/history/tx:" + objectId()]) {
    assert.equal((await api(route, { actor: null })).status, 401);
    assert.equal((await api(route, { actor: staff })).status, 403);
  }
  const before = await financialSnapshot();
  const list = await api("/history?customerId=" + owner._id + "&limit=100");
  assert.equal(list.status, 200, list.text); assert.match(list.headers.get("cache-control"), /no-store/);
  const row = json(list).data.items.find(x => x.reference === "ADJUST-CREDIT");
  const detail = await api("/history/" + encodeURIComponent(row.id)); assert.equal(detail.status, 200, detail.text);
  const csv = await api("/history/export.csv?customerId=" + owner._id + "&serviceType=ADMIN_ADJUSTMENT");
  assert.equal(csv.status, 200, csv.text); assert.match(csv.headers.get("content-type"), /text\/csv/);
  assert(csv.text.includes("ADJUST-CREDIT")); assert(csv.text.includes("ADJUST-DEBIT"));
  assert(!csv.text.includes("OTHER-CUSTOMER")); assert(!csv.text.includes(owner.phone));
  assert(await Audit.exists({ action: "FINANCIAL_REPORT_VIEWED", "metadata.module": "CUSTOMER_TRANSACTION_HISTORY" }));
  assert(await Audit.exists({ action: "FINANCIAL_REPORT_EXPORTED", "metadata.module": "CUSTOMER_TRANSACTION_HISTORY" }));
  assert.equal(await financialSnapshot(), before);
});
