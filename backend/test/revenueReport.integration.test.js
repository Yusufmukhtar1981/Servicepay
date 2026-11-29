const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const express = require("express");
const crypto = require("node:crypto");
mongoose.set("autoCreate", false);
mongoose.set("autoIndex", false);
const Transaction = require("../models/transaction.model");
const User = require("../models/user.model");
const Commission = require("../models/commission.model");
const Audit = require("../models/adminAuditLog.model");
const Order = require("../models/marketplaceOrder.model");
const MarketCommission = require("../models/marketplaceCommission.model");
const report = require("../services/revenueAccount.service");
const rules = require("../services/revenueAccountingRules");
const controller = require("../controllers/adminRevenue.controller");
const { headOfficeOnly } = require("../routes/adminRevenue.routes");
const { pagination } = require("../services/revenueReport.queries");
let mongo, server, url;
const oid = n => new mongoose.Types.ObjectId(n.toString(16).padStart(24, "0"));
const owner = oid(1), other = oid(2);
const fixture = (n, extra = {}) => ({
  _id: oid(n + 100), reference: "SOURCE-" + String(n).padStart(6, "0"), customerId: owner,
  serviceType: "DATA", provider: "TELECOM_ABODE", amount: 150, status: "SUCCESSFUL",
  createdAt: new Date(Date.UTC(2026, 9, 23, 12, 0, n)), agentCommission: 2,
  stateManagerCommission: 1, zonalManagerCommission: 1,
  providerResponse: { providerPrice: 100, telecomAbodeSettlement: { outcome: "SUCCESS", requestIdMatches: true },
    secret: "fixture-not-for-customer-output" }, ...extra,
});
const request = (path, role = "HEAD_OFFICE") =>
  fetch(url + path, { headers: role ? { Authorization: "Bearer isolated-test-session", "x-test-role": role } : {} });
const json = async path => {
  const r = await request(path);
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  return body.data;
};
before(async () => {
  // Never connect to an inherited URI. This process owns only a disposable local replica.
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" },
    binary: { version: "7.0.14" } });
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  for (const model of [User, Transaction, Commission, Audit, Order, MarketCommission]) await model.createCollection();
  await Transaction.collection.createIndexes([
    { key: { reference: 1 }, unique: true },
    { key: { serviceType: 1, createdAt: -1, _id: -1 } },
    { key: { reversedTransactionId: 1 }, partialFilterExpression: { reversedTransactionId: { $type: "objectId" } } },
  ]);
  await Commission.collection.createIndex({ transactionId: 1 });
  await Order.collection.createIndex({ orderReference: 1 }, { unique: true });
  await User.collection.insertMany([{ _id: owner, fullName: "=Ada [QA]", walletBalance: 1000 },
    { _id: other, fullName: "Other Customer", walletBalance: 2000 }]);
  await Transaction.collection.insertMany(Array.from({ length: 11050 }, (_, n) => fixture(n)));
  const app = express();
  app.use((req, res, next) => {
    if (req.headers.authorization !== "Bearer isolated-test-session") return res.sendStatus(401);
    req.staffAccess = { isHeadOffice: req.headers["x-test-role"] === "HEAD_OFFICE", scope: { type: "GLOBAL" } };
    next();
  }, headOfficeOnly);
  app.get("/summary", controller.summary); app.get("/transactions", controller.transactions);
  app.get("/export", controller.export); app.get("/ledger", controller.ledger);
  server = app.listen(0, "127.0.0.1"); await new Promise(r => server.once("listening", r));
  url = "http://127.0.0.1:" + server.address().port;
});
after(async () => { if (server) await new Promise(r => server.close(r)); await mongoose.disconnect(); if (mongo) await mongo.stop(); });

test("native pagination and summary exceed 10,000 without capped materialization", async () => {
  const page = await json("/transactions?page=442&limit=25");
  assert.equal(page.total, 11050); assert.equal(page.items.length, 25); assert.equal(page.pages, 442);
  assert.equal(page.items[0].reference, "SOURCE-000024"); assert.equal(page.items[24].reference, "SOURCE-000000");
  assert.ok(!JSON.stringify(page).includes("providerResponse")); assert.ok(!JSON.stringify(page).includes("fixture-not-for-customer-output"));
  const sum = await json("/summary");
  assert.equal(sum.totals.grossRevenue, 11050 * 150);
  assert.equal(sum.totals.companyRevenue, 11050 * 50);
  assert.equal(sum.totals.netProfit, 11050 * 46);
  assert.equal(sum.totals.accountingComplete, true);
  assert.equal(sum.statusBreakdown.successful, 11050);
  assert.ok(sum.services.some(r => r.serviceType === "MARKETPLACE"));
});
test("search is literal, server-side, and consistent across pages and summary", async () => {
  const result = await json("/transactions?q=%5BQA%5D&page=2&limit=100");
  assert.equal(result.total, 11050); assert.equal(result.items.length, 100);
  const single = await json("/transactions?q=source-000042");
  assert.equal(single.total, 1);
  assert.equal((await json("/summary?q=source-000042")).totals.companyRevenue, 50);
  assert.equal((await json("/transactions?q=" + single.items[0].transactionId)).total, 1);
  assert.equal((await json("/transactions?q=does-not-exist")).total, 0);
});
test("date/status filters and Nigeria midnight boundaries are applied in MongoDB", async () => {
  await Transaction.collection.insertMany([
    fixture(20000, { reference: "EDGE-A", createdAt: new Date("2026-10-23T22:59:59Z"), status: "PENDING" }),
    fixture(20001, { reference: "EDGE-B", createdAt: new Date("2026-10-23T23:00:00Z"), status: "FAILED" }),
  ]);
  const result = await json("/transactions?q=EDGE-&from=2026-10-24&to=2026-10-24");
  assert.equal(result.total, 1); assert.equal(result.items[0].reference, "EDGE-B");
  const sum = await json("/summary?q=EDGE-");
  assert.equal(sum.totals.companyRevenue, 0); assert.equal(sum.statusBreakdown.pending, 1); assert.equal(sum.statusBreakdown.failed, 1);
  assert.equal((await json("/transactions?q=EDGE-&status=PENDING")).total, 1);
});
test("unknown costs, negative margin and reversed/uncorrelated success preserve accounting integrity", async () => {
  await Transaction.collection.insertMany([
    fixture(20010, { reference: "CASES-UNKNOWN", providerResponse: { telecomAbodeSettlement: { outcome: "SUCCESS", requestIdMatches: true } } }),
    fixture(20011, { reference: "CASES-LOSS", amount: 90 }),
    fixture(20012, { reference: "CASES-UNVERIFIED", providerResponse: { providerPrice: 100 } }),
    fixture(20013, { reference: "CASES-REVERSED", reversalReference: "EXISTING-REFUND" }),
    fixture(20014, { reference: "CASES-FAILED", status: "FAILED" }),
  ]);
  const s = await json("/summary?q=CASES-");
  assert.equal(s.totals.successfulTransactions, 2); assert.equal(s.totals.companyRevenue, -10);
  assert.equal(s.totals.netProfit, -14); assert.equal(s.totals.uncostedTransactions, 1);
  assert.equal(s.totals.companyRevenueComplete, false); assert.equal(s.totals.unverifiedTransactions, 2);
  const r = await json("/transactions?q=CASES-UNKNOWN");
  assert.equal(r.items[0].providerCost, null); assert.equal(r.items[0].netProfit, null);
});
test("same-owner successful refund links disqualify original sales but other owners cannot", async () => {
  const original = fixture(20020, { reference: "REFUND-LINKED" });
  const negative = fixture(20021, { reference: "REFUND-OTHER-OWNER" });
  await Transaction.collection.insertMany([original, negative,
    fixture(20022, { reference: "REFUND-CREDIT", serviceType: "REFUND", reversedTransactionId: original._id }),
    fixture(20023, { reference: "REFUND-WRONG-CREDIT", serviceType: "REFUND", customerId: other, reversedTransactionId: negative._id })]);
  assert.equal((await json("/transactions?q=REFUND-LINKED")).items[0].confirmed, false);
  assert.equal((await json("/transactions?q=REFUND-OTHER-OWNER")).items[0].confirmed, true);
});
test("commission joins aggregate once and preserve the canonical financial rule", async () => {
  const t = fixture(20030, { reference: "COMMISSION-CASE" });
  await Transaction.collection.insertOne(t);
  await Commission.collection.insertMany([
    { transactionId: t._id, beneficiaryRole: "AGENT", commissionAmount: 5, status: "AVAILABLE" },
    { transactionId: t._id, beneficiaryRole: "STATE_MANAGER", commissionAmount: 2, status: "WITHDRAWN" },
    { transactionId: t._id, beneficiaryRole: "ZONAL_MANAGER", commissionAmount: 900, status: "REVERSED" },
    { transactionId: t._id, beneficiaryRole: "HEAD_OFFICE", commissionAmount: 700, status: "AVAILABLE" },
  ]);
  const actual = (await json("/transactions?q=COMMISSION-CASE")).items[0], expected = rules.projectTransaction(t, 700);
  for (const k of ["customerPayment", "providerCost", "commissions", "fees", "netProfit", "grossProfit", "confirmed", "accountingStatus"])
    assert.equal(actual[k], expected[k], k);
  assert.equal((await json("/summary?q=COMMISSION-CASE")).totals.totalTransactions, 1);
});
test("native projection matches existing invoice, lifecycle and correlation rules", async () => {
  const variants = [
    { serviceType: "AIRTIME", providerResponse: { financialAccounting: {
      providerCost: 95, providerFee: 2, processingFee: 1, otherDirectCosts: 1, serviceFee: 10, status: "CONFIRMED",
    }, airtimeLifecycle: { reasonCode: "CORRELATED_PROVIDER_SUCCESS" } } },
    { serviceType: "ELECTRICITY", providerResponse: { financialAccounting: { providerCost: 0, status: "CONFIRMED" },
      electricityLifecycle: { reasonCode: "CORRELATED_SUCCESS" } } },
    { serviceType: "CABLE", providerRequestId: "provider-request",
      providerResponse: { response: { request_id: "provider-request", Status: "Completed" }, financialAccounting: { providerCost: 120 } } },
    { providerResponse: { financialAccounting: { providerCost: 90, status: "AWAITING_PROVIDER_COST" },
      providerPrice: 100, telecomAbodeSettlement: { outcome: "SUCCESS", requestIdMatches: true } } },
    { providerResponse: { providerPrice: 100, telecomAbodeSettlement: { outcome: "SUCCESS", requestIdMatches: false } } },
    { providerEvidenceCorrelated: true, providerEvidenceOutcome: "SUCCESS",
      providerResponse: { financialAccounting: { providerCost: 180 } } },
  ].map((extra, n) => fixture(30000 + n, { ...extra, reference: "PARITY-" + n }));
  await Transaction.collection.insertMany(variants);
  const rows = await json("/transactions?q=PARITY-&limit=100");
  for (const t of variants) {
    const actual = rows.items.find(r => r.reference === t.reference), expected = rules.projectTransaction(t);
    for (const key of ["customerPayment", "providerCost", "grossProfit", "fees", "commissions", "otherDirectCosts",
      "netProfit", "confirmed", "accountingStatus", "costSource"])
      assert.equal(actual[key], expected[key], t.reference + " " + key);
  }
});
test("period cards use verified company earnings and Nigeria dates, independently of an archive date filter", async () => {
  const today = report.nigeriaDate(new Date()), stamp = new Date(today + "T12:00:00+01:00");
  await Transaction.collection.insertMany([
    fixture(30010, { reference: "PERIODS-VERIFIED", createdAt: stamp }),
    fixture(30011, { reference: "PERIODS-PENDING", createdAt: stamp, status: "PENDING" }),
  ]);
  const sum = await json("/summary?q=PERIODS-&from=2026-01-01&to=2026-01-02");
  assert.equal(sum.totals.totalTransactions, 0);
  for (const key of ["today", "week", "month"]) {
    assert.equal(sum.periods[key], 50);
    assert.equal(sum.periodCoverage[key].complete, true);
  }
});
test("Marketplace recognizes earned commission only, never checkout principal or delivery fees", async () => {
  const t = fixture(20040, { reference: "MARKET-CASE", serviceType: "MARKETPLACE", amount: 125,
    provider: "SERVICEPAY_WALLET", providerResponse: { marketplace: true } });
  const orderId = oid(99000);
  await Transaction.collection.insertOne(t);
  await Order.collection.insertOne({ _id: orderId, orderReference: t.reference, transaction: t._id, buyer: owner,
    paymentStatus: "PAID", fundsStatus: "HELD", totalAmount: 125, subtotal: 100, deliveryFee: 25,
    commissionSnapshot: { amountKobo: 300 } });
  assert.equal((await json("/summary?service=MARKETPLACE")).totals.companyRevenue, 0);
  await Order.collection.updateOne({ _id: orderId }, { $set: { fundsStatus: "SETTLED" } });
  await MarketCommission.collection.insertOne({ _id: `${orderId}:EARNED`, order: orderId, event: "EARNED", amountKobo: 300 });
  const earned = await json("/summary?service=MARKETPLACE");
  assert.equal(earned.totals.companyRevenue, 3); assert.equal(earned.totals.grossRevenue, 125);
  assert.equal(earned.totals.netProfit, null); assert.equal(earned.totals.companyRevenueComplete, true);
  await MarketCommission.collection.insertOne({ _id: `${orderId}:REVERSED`, order: orderId, event: "REVERSED", amountKobo: 300 });
  assert.equal((await json("/summary?service=MARKETPLACE")).totals.companyRevenue, 0);
});
test("all CSV rows above 10,000 stream and formula-like names are escaped", async () => {
  const response = await request("/export?format=csv&q=SOURCE-");
  const body = await response.text();
  assert.equal(response.status, 200); assert.equal(body.trim().split(/\r?\n/).length, 11051);
  assert.ok(body.includes("'=Ada [QA]")); assert.match(response.headers.get("content-disposition"), /\.csv/);
  assert.ok(!body.includes("providerResponse"));
});
test("duplicate source references cannot inflate report totals", async () => {
  await assert.rejects(Transaction.collection.insertOne(fixture(50000, { reference: "SOURCE-000000" })),
    error => error.code === 11000);
  assert.equal((await json("/summary?q=SOURCE-000000")).totals.totalTransactions, 1);
});
test("streamed Excel/PDF are real files and unknown values stay unconfirmed", async () => {
  const response = await request("/export?format=xlsx&q=CASES-UNKNOWN");
  const bytes = Buffer.from(await response.arrayBuffer()); assert.equal(response.status, 200);
  const book = new (require("exceljs").Workbook)(); await book.xlsx.load(bytes);
  assert.equal(book.worksheets[0].getCell("E2").value, "UNCONFIRMED");
  assert.equal(book.worksheets[0].rowCount, 2);
  const pdf = await request("/export?format=pdf&q=CASES-UNKNOWN");
  const document = Buffer.from(await pdf.arrayBuffer()); assert.equal(pdf.status, 200); assert.equal(document.subarray(0, 5).toString(), "%PDF-");
  assert.ok(document.subarray(-20).toString().includes("%%EOF"));
});
test("ledger is server-paginated beyond 10,000 entries and search stays bounded", async () => {
  await Audit.collection.insertMany(Array.from({ length: 10020 }, (_, n) => ({
    action: "REVENUE_RECOGNIZED", createdAt: new Date(Date.UTC(2026, 9, 24, 0, 0, n)),
    reason: "Isolated test fixture", metadata: { accounting: {
      transactionId: "ledger-" + n, sourceStatus: "SUCCESSFUL", serviceType: "DATA",
      state: { providerCost: null }, delta: { customerPayment: 100, netProfit: 0 },
    } },
  })));
  const result = await json("/ledger?page=401&limit=25");
  assert.equal(result.total, 10020); assert.equal(result.items.length, 20); assert.equal(result.items[0].netProfit, null);
  assert.equal((await json("/ledger?q=ledger-10019")).total, 1);
});
test("authorization, invalid filters and oversized pages are rejected without financial writes", async () => {
  assert.equal((await request("/summary", "")).status, 401);
  assert.equal((await request("/summary", "BRANCH")).status, 403);
  for (const path of ["/transactions?page=-1", "/transactions?limit=1000", "/summary?from=2026-02-31",
    "/summary?service=WALLET_FUNDING", "/transactions?status=INVALID"])
    assert.equal((await request(path)).status, 400);
  assert.throws(() => pagination({ page: Number.MAX_SAFE_INTEGER, limit: 100 }));
  const hash = async () => crypto.createHash("sha256").update(JSON.stringify({
    users: await User.collection.find({}).sort({ _id: 1 }).toArray(),
    tx: await Transaction.collection.find({}).sort({ _id: 1 }).toArray(),
    audits: await Audit.collection.find({}).sort({ _id: 1 }).toArray(),
  })).digest("hex");
  const prior = await hash(); await json("/summary?q=SOURCE-000042"); await json("/transactions?page=2");
  assert.equal(await hash(), prior);
});
