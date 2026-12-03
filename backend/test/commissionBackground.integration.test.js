"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
if (["MONGODB_URI", "MONGO_URI", "MONGO_URL", "DATABASE_URL"].some(key => process.env[key]))
  throw new Error("Commission tests require a disposable, credential-free local replica.");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const Commission = require("../models/commission.model");
const ProductCommission = require("../models/productCommission.model");
const { createLegacyCommissionWorker, makeLegacyCommissionIntent, invoiceCost, PATH } =
  require("../services/legacyCommissionOutbox.service");
const { createAirtimeAccountingWorker } = require("../services/clubkonnectAirtimeRecoveryWorker.service");
let replica, sequence = 0;
test.before(async () => {
  replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" },
    instanceOpts: [{ args: ["--nounixsocket"] }] });
  await mongoose.connect(replica.getUri(), { dbName: "isolated-commission-background" });
  await Promise.all([User, Transaction, Commission, ProductCommission].map(model => model.init()));
  const { definitions } = require("../services/commissionOutboxIndexes.service");
  await Transaction.collection.createIndexes(definitions.filter(d => d.name.includes("_reversal_")));
});
test.after(async () => { await mongoose.disconnect(); await replica?.stop(); });
test.beforeEach(async () => {
  await Promise.all([User, Transaction, Commission, ProductCommission].map(model => model.collection.deleteMany({})));
});
async function fixture() {
  const roles = ["CUSTOMER", "AGENT", "STATE_MANAGER", "ZONAL_MANAGER"];
  const people = await User.insertMany(roles.map(role => {
    const id = ++sequence;
    return { fullName: `Synthetic ${role}`, phone: `080${String(id).padStart(8, "0")}`,
      email: `commission-${id}@test.invalid`, password: "isolated-fixture-not-a-login",
      role, status: "ACTIVE", walletBalance: role === "CUSTOMER" ? 700 : 0, commissionBalance: 0 };
  }));
  const [customer, agent, state, zone] = people;
  await User.updateOne({ _id: customer._id }, { $set: { agentId: agent._id,
    stateManagerId: state._id, zonalManagerId: zone._id } });
  const rule = await ProductCommission.create({ serviceType: "EXAM_PIN", productCode: "WAEC",
    productName: "Synthetic WAEC", isActive: true, agentCommission: 5, stateCommission: 3,
    zonalCommission: 2 });
  const source = { reference: `COMMISSION-LOCAL-${++sequence}`, customerId: customer._id,
    agentId: agent._id, stateManagerId: state._id, zonalManagerId: zone._id,
    serviceType: "EXAM_PIN", provider: "CLUBKONNECT", amount: 100, status: "SUCCESSFUL" };
  const intent = makeLegacyCommissionIntent({ transaction: source, customer,
    productCode: "WAEC", verifiedProviderCost: 80, now: new Date(Date.now() + 10) });
  intent.nextAttemptAt = new Date(0);
  const transaction = await Transaction.create({ ...source,
    providerResponse: { dataSuccessEffects: { version: 1, commission: intent } } });
  return { people, customer, agent, state, zone, rule, transaction };
}
async function balances() {
  return (await User.find({}).sort({ _id: 1 }).lean()).map(u =>
    [String(u._id), u.walletBalance, u.commissionBalance || 0]);
}
test("explicit supplier invoice cost only; principal/catalogue/fallback are not costs", () => {
  assert.equal(invoiceCost({ amount: 100, price: 80 }), null);
  assert.equal(invoiceCost({ amountcharged: "80.25" }), 80.25);
  assert.equal(invoiceCost({ amountCharged: 0 }), null);
  assert.equal(invoiceCost({ amountCharged: "NaN" }), null);
});
test("one atomic job credits exactly four existing beneficiaries without touching the customer", async () => {
  const { transaction, customer } = await fixture();
  const result = await createLegacyCommissionWorker().process(transaction._id);
  assert.equal(result.status, "COMPLETED");
  const rows = await Commission.find({ transactionId: transaction._id }).lean();
  assert.deepEqual(rows.map(row => row.beneficiaryRole).sort(),
    ["AGENT", "HEAD_OFFICE", "STATE_MANAGER", "ZONAL_MANAGER"]);
  assert.equal(rows.reduce((sum, row) => sum + row.commissionAmount, 0), 20);
  assert.equal(rows.find(row => row.beneficiaryRole === "HEAD_OFFICE").commissionAmount, 10);
  assert.equal((await User.findById(customer._id)).walletBalance, 700);
});
test("ten concurrent processors cannot duplicate a transaction or beneficiary credit", async () => {
  const { transaction, agent } = await fixture();
  await Promise.all(Array.from({ length: 10 }, () => createLegacyCommissionWorker().process(transaction._id)));
  assert.equal(await Commission.countDocuments({ transactionId: transaction._id }), 4);
  assert.equal((await User.findById(agent._id)).walletBalance, 5);
  const before = await balances();
  await createLegacyCommissionWorker().process(transaction._id);
  assert.deepEqual(await balances(), before);
});
test("distinct concurrent purchases retain every credit under wallet contention", async () => {
  const { transaction, agent, customer } = await fixture();
  const ids = [transaction._id];
  for (let i = 0; i < 5; i++) {
    const source = transaction.toObject();
    delete source._id; delete source.__v;
    source.reference = `COMMISSION-DISTINCT-${++sequence}`;
    source.providerResponse.dataSuccessEffects.commission.key = `EXAM_PIN:${source.reference}:COMMISSION`;
    ids.push((await Transaction.create(source))._id);
  }
  await Promise.all(ids.map(id => createLegacyCommissionWorker().process(id)));
  assert.equal(await Commission.countDocuments(), 24);
  assert.equal((await User.findById(agent._id)).walletBalance, 30);
  assert.equal((await User.findById(customer._id)).walletBalance, 700);
});
test("crash after record creation rolls back all awards and retries safely", async () => {
  const { transaction } = await fixture();
  const before = await balances();
  const broken = createLegacyCommissionWorker({ afterCommissionRecord: async () => {
    throw Object.assign(new Error("Synthetic crash"), { code: "SYNTHETIC_CRASH" });
  } });
  assert.equal((await broken.process(transaction._id)).status, "RETRY_PENDING");
  assert.equal(await Commission.countDocuments(), 0);
  assert.deepEqual(await balances(), before);
  await Transaction.updateOne({ _id: transaction._id }, { $set: { [`${PATH}.nextAttemptAt`]: new Date(0) } });
  assert.equal((await createLegacyCommissionWorker().process(transaction._id)).status, "COMPLETED");
  assert.equal(await Commission.countDocuments(), 4);
});
test("an expired processing lease recovers; an unexpired lease cannot be stolen", async () => {
  const { transaction } = await fixture();
  await Transaction.updateOne({ _id: transaction._id }, { $set: {
    [`${PATH}.status`]: "PROCESSING", [`${PATH}.leaseUntil`]: new Date(Date.now() + 60000) } });
  await createLegacyCommissionWorker().process(transaction._id);
  assert.equal(await Commission.countDocuments(), 0);
  await Transaction.updateOne({ _id: transaction._id }, { $set: { [`${PATH}.leaseUntil`]: new Date(0) } });
  assert.equal((await createLegacyCommissionWorker().process(transaction._id)).status, "COMPLETED");
});
for (const status of ["PENDING", "FAILED", "REFUNDED"]) {
  test(`${status} provider transactions never generate commission credits`, async () => {
    const { transaction } = await fixture();
    await Transaction.updateOne({ _id: transaction._id }, { $set: { status } });
    const before = await balances();
    await createLegacyCommissionWorker().process(transaction._id);
    assert.equal(await Commission.countDocuments(), 0);
    assert.deepEqual(await balances(), before);
  });
}
test("refund reverses new tagged awards exactly once, never the customer's wallet", async () => {
  const { transaction } = await fixture();
  const before = await balances();
  const worker = createLegacyCommissionWorker();
  await worker.process(transaction._id);
  await Transaction.updateOne({ _id: transaction._id }, { $set: { status: "REFUNDED" } });
  await Promise.all([worker.reverse(transaction._id), createLegacyCommissionWorker().reverse(transaction._id)]);
  assert.deepEqual(await balances(), before);
  assert.equal(await Commission.countDocuments({ status: "REVERSED" }), 4);
  await worker.reverse(transaction._id);
  assert.deepEqual(await balances(), before);
});
test("insufficient beneficiary funds hold the entire reversal without partial debits", async () => {
  const { transaction, agent } = await fixture();
  const worker = createLegacyCommissionWorker();
  await worker.process(transaction._id);
  await User.updateOne({ _id: agent._id }, { $set: { walletBalance: 0, commissionBalance: 0 } });
  await Transaction.updateOne({ _id: transaction._id }, { $set: { status: "REFUNDED" } });
  const before = await balances();
  await worker.runBatch();
  assert.deepEqual(await balances(), before);
  assert.equal(await Commission.countDocuments({ status: "REVERSED" }), 0);
  assert.equal((await Transaction.findById(transaction._id)).providerResponse.dataSuccessEffects.commission.lastErrorCode,
    "LEGACY_COMMISSION_REVERSAL_FUNDS_UNAVAILABLE");
});
test("unknown supplier costs remain pending without turning a successful purchase into failure", async () => {
  const { transaction } = await fixture();
  await Transaction.updateOne({ _id: transaction._id }, { $set: { [`${PATH}.providerCost`]: null } });
  await createLegacyCommissionWorker().process(transaction._id);
  const source = await Transaction.findById(transaction._id);
  assert.equal(source.status, "SUCCESSFUL");
  assert.equal(source.providerResponse.dataSuccessEffects.commission.lastErrorCode,
    "LEGACY_COMMISSION_COST_UNVERIFIED");
  assert.equal(await Commission.countDocuments(), 0);
});
test("changed rules are not retroactively applied to a delayed purchase", async () => {
  const { transaction, rule } = await fixture();
  await ProductCommission.updateOne({ _id: rule._id }, { $set: { agentCommission: 6,
    updatedAt: new Date(Date.now() + 60000) } }, { timestamps: false });
  await createLegacyCommissionWorker().process(transaction._id);
  assert.equal(await Commission.countDocuments(), 0);
  assert.equal((await Transaction.findById(transaction._id)).providerResponse.dataSuccessEffects.commission.lastErrorCode,
    "LEGACY_COMMISSION_RULE_CHANGED_REVIEW");
});
test("customer reassignment after purchase cannot redirect a captured commission", async () => {
  const { transaction, customer, agent } = await fixture();
  await User.updateOne({ _id: customer._id }, { $unset: { agentId: "", stateManagerId: "", zonalManagerId: "" } });
  await createLegacyCommissionWorker().process(transaction._id);
  assert.equal((await User.findById(agent._id)).commissionBalance, 5);
});
test("a customer ID incorrectly used as beneficiary cannot receive manager funds", async () => {
  const { transaction, customer } = await fixture();
  await Transaction.updateOne({ _id: transaction._id }, { $set: { [`${PATH}.hierarchy.agentId`]: customer._id } });
  const before = await balances();
  await createLegacyCommissionWorker().process(transaction._id);
  assert.equal(await Commission.countDocuments(), 0);
  assert.deepEqual(await balances(), before);
});
test("pre-existing records are never guessed paid, overwritten or paid again", async () => {
  const { transaction, customer, agent } = await fixture();
  await Commission.create({ transactionId: transaction._id, customerId: customer._id,
    beneficiaryId: agent._id, beneficiaryRole: "AGENT", serviceType: "EXAM_PIN",
    transactionReference: transaction.reference, transactionAmount: 100, providerCost: 80,
    netProfit: 20, commissionRate: 0, commissionAmount: 5, status: "AVAILABLE" });
  const before = await balances();
  await createLegacyCommissionWorker().process(transaction._id);
  assert.equal(await Commission.countDocuments(), 1);
  assert.deepEqual(await balances(), before);
  assert.equal((await Transaction.findById(transaction._id)).providerResponse.dataSuccessEffects.commission.status, "FAILED");
});
test("both Airtime providers are recovered; overlapping ticks do not compete", async () => {
  const calls = [];
  let finish;
  const gate = new Promise(resolve => { finish = resolve; });
  const worker = createAirtimeAccountingWorker({ lifecycles: [
    { processPendingCommissions: async n => { calls.push(["CLUBKONNECT", n]); await gate; return {}; } },
    { processPendingCommissions: async n => { calls.push(["TELECOM_ABODE", n]); await gate; return {}; } },
  ] });
  const first = worker.runBatch();
  await worker.runBatch();
  finish(); await first;
  assert.deepEqual(calls, [["CLUBKONNECT", 10], ["TELECOM_ABODE", 10]]);
  assert.ok(worker.health.lastCompletedAt);
});
test("Office monitoring reports processing, not paid money, and redacts arbitrary errors", async () => {
  const { transaction } = await fixture();
  const { commissionQueueSnapshot } = require("../services/commissionQueueSnapshot.service");
  const options = { start: new Date(Date.now() - 86400000), now: new Date(Date.now() + 1000) };
  const pending = await commissionQueueSnapshot(options);
  assert.equal(pending.pending, 1);
  assert.equal(pending.completed, 0);
  assert.match(pending.meaning, /not proof of paid/);
  await Transaction.updateOne({ _id: transaction._id }, { $set: {
    [`${PATH}.lastErrorCode`]: "SYNTHETIC_PRIVATE_VALUE_MUST_NOT_LEAK" } });
  const privateError = await commissionQueueSnapshot(options);
  assert.ok(!JSON.stringify(privateError).includes("SYNTHETIC_PRIVATE_VALUE"));
  assert.equal(privateError.recentErrors[0].code, "COMMISSION_RETRY_REQUIRED");
  const worker = createLegacyCommissionWorker();
  await worker.process(transaction._id);
  const completed = await commissionQueueSnapshot(options);
  assert.equal(completed.completed, 1);
  assert.equal(completed.pending, 0);
  await Transaction.updateOne({ _id: transaction._id }, { $set: { status: "REFUNDED" } });
  assert.equal((await commissionQueueSnapshot(options)).reversalPending, 1);
  await worker.reverse(transaction._id);
  assert.equal((await commissionQueueSnapshot(options)).reversalPending, 0);
});
test("actual Exam PIN success saves an outbox intent without synchronous commission writes", async () => {
  const { customer, rule } = await fixture();
  await Transaction.collection.deleteMany({});
  await ProductCommission.updateOne({ _id: rule._id }, { $set: { productCode: "WAECDIRECT" } });
  const axios = require("axios"), oldGet = axios.get;
  const oldId = process.env.CLUBKONNECT_USER_ID, oldKey = process.env.CLUBKONNECT_API_KEY;
  process.env.CLUBKONNECT_USER_ID = "synthetic-only";
  process.env.CLUBKONNECT_API_KEY = "synthetic-only";
  let purchases = 0;
  axios.get = async url => {
    if (url.includes("Packages")) return { status: 200,
      data: { products: [{ productCode: "waecdirect", price: 100 }] } };
    purchases++;
    return { status: 200, data: { statuscode: "200", status: "SUCCESSFUL",
      pin: "SYNTHETIC-NOT-VALID", amountcharged: "80" } };
  };
  try {
    let code, body;
    await require("../controllers/examPin.controller").buyExamPin({
      user: { _id: customer._id }, body: { productCode: "waecdirect", phone: customer.phone, quantity: 1 },
    }, { status(value) { code = value; return this; }, json(value) { body = value; return this; } });
    assert.equal(code, 200, body?.message);
    assert.equal(body.success, true);
    assert.equal(purchases, 1);
    assert.equal(await Commission.countDocuments(), 0);
    const tx = await Transaction.findOne({ customerId: customer._id, serviceType: "EXAM_PIN" });
    assert.equal(tx.providerResponse.dataSuccessEffects.commission.status, "PENDING");
    assert.equal(tx.providerResponse.dataSuccessEffects.commission.providerCost, 80);
    assert.equal((await User.findById(customer._id)).walletBalance, 600);
    await createLegacyCommissionWorker().process(tx._id);
    assert.equal(await Commission.countDocuments(), 4);
    assert.equal((await User.findById(customer._id)).walletBalance, 600);
  } finally {
    axios.get = oldGet;
    for (const [key, value] of [["CLUBKONNECT_USER_ID", oldId], ["CLUBKONNECT_API_KEY", oldKey]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
test("new Airtime awards reverse through the same existing transaction outbox", async () => {
  const { transaction, rule } = await fixture();
  await ProductCommission.updateOne({ _id: rule._id }, { $set: { serviceType: "AIRTIME", productCode: "AIRTIME" } });
  await Transaction.updateOne({ _id: transaction._id }, { $set: { serviceType: "AIRTIME",
    provider: "TELECOM_ABODE", providerResponse: { airtimeLifecycle: { version: 1, amountCharged: 80 },
      airtimeCommissionRecovery: { origin: "LEGACY_ASYNC_V1", key: `AIRTIME:${transaction.reference}:COMMISSION`,
        createdAt: new Date(Date.now() + 10), nextAttemptAt: new Date(0), status: "PENDING", attempts: 0 } } } });
  const before = await balances();
  const { createClubkonnectAirtimeLifecycleService } = require("../services/clubkonnectAirtimeLifecycle.service");
  const lifecycle = createClubkonnectAirtimeLifecycleService({ providerName: "TELECOM_ABODE" });
  assert.equal((await lifecycle.processCommissionRecovery(transaction._id)).completed, true);
  assert.equal(await Commission.countDocuments(), 4);
  await Transaction.updateOne({ _id: transaction._id }, { $set: { status: "REFUNDED" } });
  await createLegacyCommissionWorker().runBatch();
  assert.equal(await Commission.countDocuments({ status: "REVERSED" }), 4);
  assert.deepEqual(await balances(), before);
});
test("company-owned Airtime never pays a competing legacy commission", async () => {
  const { transaction } = await fixture();
  await Transaction.updateOne({ _id: transaction._id }, { $set: { serviceType: "AIRTIME",
    providerResponse: { profitSharingAdmissionId: String(transaction._id), airtimeLifecycle: { version: 1 },
      airtimeCommissionRecovery: { status: "PENDING", attempts: 0, nextAttemptAt: new Date(0) } } } });
  const before = await balances();
  const { createClubkonnectAirtimeLifecycleService } = require("../services/clubkonnectAirtimeLifecycle.service");
  const result = await createClubkonnectAirtimeLifecycleService().processCommissionRecovery(transaction._id);
  assert.equal(result.delegated, true);
  assert.equal(await Commission.countDocuments(), 0);
  assert.deepEqual(await balances(), before);
});
test("additive partial indexes avoid scanning historical successes for pending commission work", async () => {
  const { transaction, customer } = await fixture();
  const historical = Array.from({ length: 1200 }, (_, i) => ({
    reference: `SYNTHETIC-HISTORY-${++sequence}`, customerId: customer._id,
    serviceType: "EXAM_PIN", provider: "CLUBKONNECT", amount: 100, status: "SUCCESSFUL",
    createdAt: new Date(Date.now() - (i + 1) * 1000), updatedAt: new Date(),
  }));
  await Transaction.collection.insertMany(historical);
  const query = { provider: "CLUBKONNECT", serviceType: { $in: ["DATA", "EXAM_PIN"] },
    status: "SUCCESSFUL", [`${PATH}.origin`]: "LEGACY_ASYNC_V1",
    [`${PATH}.key`]: { $type: "string" }, [`${PATH}.status`]: "PENDING",
    [`${PATH}.nextAttemptAt`]: { $lte: new Date(Date.now() + 1000) } };
  const before = await Transaction.collection.find(query).sort({ createdAt: 1, _id: 1 }).limit(5).explain("executionStats");
  const { definitions } = require("../services/commissionOutboxIndexes.service");
  await Transaction.collection.createIndexes(definitions);
  const after = await Transaction.collection.find(query).sort({ createdAt: 1, _id: 1 }).limit(5).explain("executionStats");
  assert.equal(after.executionStats.nReturned, 1);
  assert.ok(after.executionStats.totalDocsExamined <= before.executionStats.totalDocsExamined);
  assert.ok(after.executionStats.totalDocsExamined <= 5);
  assert.equal((await Transaction.findById(transaction._id)).status, "SUCCESSFUL");
  if (process.env.SERVICEPAY_STAGING_REPORT) {
    const fs = require("node:fs"), path = require("node:path");
    fs.mkdirSync(process.env.SERVICEPAY_STAGING_REPORT, { recursive: true });
    fs.writeFileSync(path.join(process.env.SERVICEPAY_STAGING_REPORT, "commission-index-benchmark.json"),
      JSON.stringify({ scope: "Disposable local MongoDB; 1 due job and 1200 unrelated historical successes",
        before: before.executionStats, after: after.executionStats,
        productionOperations: 0 }, null, 2) + "\n");
  }
});
test("a linked full reversal prevents credit even before the display status is repaired", async () => {
  const { transaction } = await fixture();
  await Transaction.updateOne({ _id: transaction._id }, { $set: {
    reversalLedgerEntryId: new mongoose.Types.ObjectId() } });
  const before = await balances();
  await createLegacyCommissionWorker().process(transaction._id);
  assert.equal(await Commission.countDocuments(), 0);
  await createLegacyCommissionWorker().runBatch();
  assert.deepEqual(await balances(), before);
});
test("refund discovery uses refund-only indexes rather than scanning successful commission history", async () => {
  const { transaction, customer } = await fixture();
  const history = Array.from({ length: 1200 }, () => ({
    reference: `SYNTHETIC-QUEUE-HISTORY-${++sequence}`, customerId: customer._id,
    serviceType: "EXAM_PIN", provider: "CLUBKONNECT", amount: 100, status: "SUCCESSFUL",
    providerResponse: { dataSuccessEffects: { commission: {
      origin: "LEGACY_ASYNC_V1", key: `history-${sequence}`, status: "COMPLETED",
    } } }, createdAt: new Date(), updatedAt: new Date(),
  }));
  await Transaction.collection.insertMany(history);
  await Transaction.updateOne({ _id: transaction._id }, { $set: { status: "REFUNDED" } });
  const airtimePath = "providerResponse.airtimeCommissionRecovery";
  await Transaction.collection.insertOne({
    reference: `SYNTHETIC-REFUNDED-AIRTIME-${++sequence}`, customerId: customer._id,
    serviceType: "AIRTIME", provider: "TELECOM_ABODE", amount: 100, status: "REFUNDED",
    providerResponse: { airtimeCommissionRecovery: { origin: "LEGACY_ASYNC_V1", key: "air-refund" } },
    createdAt: new Date(), updatedAt: new Date(),
  });
  const { definitions } = require("../services/commissionOutboxIndexes.service");
  await Transaction.collection.createIndexes(definitions);
  const { buildReversalQuery } = require("../services/legacyCommissionOutbox.service");
  for (const sourcePath of [PATH, airtimePath]) {
    const result = await Transaction.collection.find(buildReversalQuery(sourcePath)).sort({ createdAt: 1, _id: 1 })
      .hint(sourcePath === PATH ? "commission_legacy_reversal_due_v1" : "commission_airtime_reversal_due_v1")
      .limit(5).explain("executionStats");
    assert.equal(result.executionStats.nReturned, 1);
    assert.ok(result.executionStats.totalDocsExamined <= 5);
    assert.ok(result.executionStats.totalKeysExamined <= 5);
  }
});
