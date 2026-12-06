"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
for (const key of ["MONGODB_URI", "MONGO_URI", "MONGO_URL", "DATABASE_URL"]) {
  assert.equal(Boolean(process.env[key]), false, "Only disposable local test storage is permitted");
}
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const express = require("express"), jwt = require("jsonwebtoken");
const User = require("../models/user.model"), Transaction = require("../models/transaction.model");
const Ledger = require("../models/ledgerEntry.model"), Product = require("../models/productCommission.model");
const Commission = require("../models/commission.model"), Settings = require("../models/appSettings.model");
const Outbox = require("../models/referralRewardReconciliation.model");
const Claim = require("../models/referralRewardClaim.model"), Clawback = require("../models/referralRewardClawback.model");
const Audit = require("../models/adminAuditLog.model");
const programme = require("../services/referralProgramme.service"), rewards = require("../services/referralReward.service");
let mongo, server, base, head, customer, counter = 0;
const initial = process.env.COMMISSION_ENABLED;
const person = (role = "CUSTOMER", extra = {}) => User.create({
  fullName: `Synthetic commission pause ${++counter}`, phone: `081${String(counter).padStart(8, "0")}`,
  email: `commission-pause-${counter}@test.invalid`, password: "SyntheticLocalFixtureOnly123!",
  role, status: "ACTIVE", walletBalance: 500, ...extra,
});
test.before(async () => {
  process.env.COMMISSION_ENABLED = "false";
  process.env.JWT_SECRET = "isolated-commission-pause-local-fixture";
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ args: ["--nounixsocket"] }] });
  assert.match(mongo.getUri(), /^mongodb:\/\/127\.0\.0\.1:/);
  await mongoose.connect(mongo.getUri(), { dbName: "isolated-commission-pause" });
  for (const model of [User, Transaction, Ledger, Product, Commission, Settings, Outbox, Claim, Clawback, Audit])
    await model.init();
  await Settings.create({ key: "GLOBAL_SETTINGS" });
  head = await person("HEAD_OFFICE"); customer = await person();
  const app = express(); app.use(express.json());
  app.use("/commissions", require("../routes/productCommission.routes"));
  server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await mongoose.disconnect(); await mongo?.stop();
  if (initial === undefined) delete process.env.COMMISSION_ENABLED;
  else process.env.COMMISSION_ENABLED = initial;
});
async function call(actor, method = "GET", suffix = "") {
  const token = actor && jwt.sign({ id: String(actor._id), tokenVersion: actor.authTokenVersion || 0 },
    process.env.JWT_SECRET, { expiresIn: "1h" });
  const r = await fetch(base + "/commissions" + suffix, { method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(method === "GET" ? {} : { body: "{}" }) });
  return { status: r.status, body: await r.json() };
}
test("historical rules stay readable to Head Office while mutations and nonstaff access are blocked", async () => {
  const row = await Product.create({ serviceType: "DATA", productCode: "PAST",
    productName: "Historical synthetic rule", agentCommission: 5, isActive: true });
  const before = JSON.stringify(await Product.findById(row._id).lean());
  const read = await call(head);
  assert.equal(read.status, 200); assert.equal(read.body.commissionProcessing.enabled, false);
  assert.ok(read.body.products.some(p => p._id === String(row._id)));
  assert.equal((await call(null)).status, 401);
  assert.equal((await call(customer)).status, 403);
  for (const suffix of ["", "/profit-sharing", "/profit-sharing/activation", "/profit-sharing/company/activation"]) {
    const write = await call(head, "POST", suffix);
    assert.equal(write.status, 503); assert.equal(write.body.code, "COMMISSION_PROCESSING_DISABLED");
  }
  assert.equal(JSON.stringify(await Product.findById(row._id).lean()), before);
});
test("successful service events do not query referral policy or enqueue new commissions when OFF", async () => {
  for (const serviceType of ["AIRTIME", "DATA", "ELECTRICITY", "CABLE", "EXAM_PIN", "WALLET_FUNDING", "TRANSFER"]) {
    const row = await Transaction.create({ reference: `PAUSED-${++counter}`,
      customerId: customer._id, serviceType, amount: 0.10, status: "SUCCESSFUL" });
    assert.equal((await require("../services/commission.service").distributeCommission({ transaction: row })).disabled, true);
  }
  assert.equal(await Commission.countDocuments(), 0);
  assert.equal(await Outbox.countDocuments(), 0);
  assert.equal((await User.findById(customer._id)).walletBalance, 500);
});
test("new referral awards stop; an existing earned reward reverses exactly once after a refund", async () => {
  process.env.COMMISSION_ENABLED = "true";
  try {
    await programme.configure({ enabled: true, registrationBonus: 100, transactionCommission: 1,
      eligibleServices: [...programme.SUPPORTED_SERVICES], reason: "Synthetic isolated pause test" }, head);
    const referrer = await person(), referred = await person("CUSTOMER", {
      referredBy: referrer._id, referralCapturedAt: new Date(), emailVerified: true,
    });
    const original = await Transaction.create({ reference: `BEFORE-PAUSE-${++counter}`,
      customerId: referred._id, serviceType: "DATA", amount: 20, status: "SUCCESSFUL" });
    const earned = await programme.reconcile({ sourceType: "TRANSACTION", sourceId: original._id });
    assert.equal(earned.awarded, true);
    const award = await Ledger.findById(earned.ledgerId).lean();
    const immutableAward = JSON.stringify(award);
    process.env.COMMISSION_ENABLED = "false";
    const subsequent = await Transaction.create({ reference: `AFTER-PAUSE-${++counter}`,
      customerId: referred._id, serviceType: "DATA", amount: 20, status: "SUCCESSFUL" });
    const skipped = await programme.reconcile({ sourceType: "TRANSACTION", sourceId: subsequent._id });
    assert.equal(skipped.skipped, true);
    assert.equal((await User.findById(referrer._id)).walletBalance, 501);
    await Transaction.updateOne({ _id: original._id }, { $set: { status: "REFUNDED" } });
    await rewards.processReferralRewardReconciliation();
    await rewards.processReferralRewardReconciliation();
    assert.equal((await User.findById(referrer._id)).walletBalance, 500);
    assert.equal(await Ledger.countDocuments({ idempotencyKey: `${award.idempotencyKey}:reversal` }), 1);
    assert.equal(JSON.stringify(await Ledger.findById(award._id).lean()), immutableAward);
    assert.equal((await User.findById(referred._id)).walletBalance, 500);
  } finally { process.env.COMMISSION_ENABLED = "false"; }
});
test("paused Airtime still debits exactly once and settles without commission intents or credits", async () => {
  const buyer = await person();
  const verified = new WeakSet();
  let calls = 0;
  const provider = {
    isVerifiedEvidence: value => verified.has(value),
    async purchase({ requestId }) {
      calls++;
      const result = { source: "INITIAL_REQUEST", outcome: "SUCCESS", authoritative: true,
        requestId, providerOrderId: `SYNTHETIC-${requestId}`, providerCost: 79, httpStatus: 200,
        body: { statusCode: "200", orderStatus: "ORDER_COMPLETED", orderId: `SYNTHETIC-${requestId}`,
          requestId, amountCharged: 79 } };
      verified.add(result); return result;
    },
  };
  const service = require("../services/clubkonnectAirtimeLifecycle.service").createClubkonnectAirtimeLifecycleService({
    provider, makeReference: () => `PAUSED-AIRTIME-${++counter}`,
  });
  const request = { customerId: buyer._id, network: "MTN", phone: "08012345678",
    amount: 100, idempotencyKey: "synthetic-paused-airtime-001" };
  const first = await service.executePurchase(request);
  const repeat = await service.executePurchase(request);
  assert.equal(first.transaction.status, "SUCCESSFUL");
  assert.equal(String(first.transaction._id), String(repeat.transaction._id));
  assert.equal(calls, 1);
  assert.equal((await User.findById(buyer._id)).walletBalance, 400);
  assert.equal(await Ledger.countDocuments({ transactionId: first.transaction._id, direction: "DEBIT" }), 1);
  assert.equal(await Commission.countDocuments({ transactionId: first.transaction._id }), 0);
  assert.equal(first.transaction.providerResponse.airtimeCommissionRecovery, null);
});
test("global OFF preserves canonical profit-sharing refund reversal and immutable accrual evidence", async () => {
  const M = require("../models/profitSharing.models");
  const N = require("../models/businessNetwork.models");
  await Promise.all([M.Event, M.Account, N.Audit].map(model => model.init()));
  const buyer = await person(), reference = `PAUSED-REFUND-${++counter}`;
  const tx = await Transaction.create({ reference, customerId: buyer._id,
    serviceType: "DATA", amount: 100, status: "PENDING" });
  const ledger = require("../services/ledger.service");
  const debit = await ledger.postDebit({ userId: buyer._id, amount: 100,
    openingBalance: 500, closingBalance: 400, service: "DATA", reference,
    idempotencyKey: `${reference}:debit`, transactionId: tx._id });
  const refund = await ledger.reverseLedgerEntry({ originalEntryId: debit.entry._id,
    openingBalance: 400, closingBalance: 500, idempotencyKey: `${reference}:refund`,
    narration: "Synthetic isolated full refund" });
  await Transaction.updateOne({ _id: tx._id }, { $set: { status: "REFUNDED",
    debitLedgerEntryId: debit.entry._id, reversalLedgerEntryId: refund.entry._id } });
  const accountId = `beneficiary:${buyer._id}`;
  await M.Account.create({ _id: accountId, earnedKobo: 1000, availableKobo: 1000 });
  await M.Event.create({ _id: `accrual:${tx._id}`, kind: "ACCRUAL", transaction: tx._id,
    data: { entries: [{ accountId, role: "AGGREGATOR", amountKobo: 1000 }] } });
  const immutable = JSON.stringify(await M.Event.findById(`accrual:${tx._id}`).lean());
  const engine = require("../services/profitSharing.engine").createEngine();
  assert.equal((await engine.reverse(tx._id)).status, "REVERSED");
  assert.equal((await engine.reverse(tx._id)).status, "ALREADY_REVERSED");
  assert.equal((await M.Account.findById(accountId)).availableKobo, 0);
  assert.equal(JSON.stringify(await M.Event.findById(`accrual:${tx._id}`).lean()), immutable);
  assert.equal((await User.findById(buyer._id)).walletBalance, 500);
});
