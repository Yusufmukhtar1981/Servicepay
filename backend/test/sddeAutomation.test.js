"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

process.env.NODE_ENV = "test";
delete process.env.MONGODB_URI;

const models = require("../models/sdde.models");
const lab = require("../services/sdde/sddeRealLab.service");
const insights = require("../services/sdde/sddeInsights.service");
const adapters = require("../services/sdde/sddeRealAdapter");
const { hashToken } = require("../services/sdde/sddeCrypto");
const Transaction = require("../models/transaction.model");
const { SddeSimDevice, SddeRealInventory, SddeRealTransfer, SddeSettings, SddeTransaction } = models;

test("Phase 3: queue, mock automatic execution, recovery, discrepancy, shadow routing", { timeout: 120000 }, async (t) => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(mongo.getUri(), { dbName: "sdde-phase3-test" });
  await Promise.all([...Object.values(models).filter((m) => m?.init), Transaction].map((m) => m.init()));
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });
  const admin = { _id: new mongoose.Types.ObjectId(), role: "HEAD_OFFICE" };
  const req = (body = {}, params = {}, query = {}) => ({ user: admin, body, params, query, headers: {} });
  const phoneReq = (body = {}, params = {}, query = {}) => ({
    body, params, query,
    headers: { "x-device-code": "DEV-3", "x-device-uid": "uid", authorization: "Bearer tok" },
  });
  const device = await SddeSimDevice.create({
    deviceCode: "DEV-3", label: "3", network: "MTN", simPhoneMasked: "x", deviceType: "ANDROID_CONTROLLER",
    authTokenHash: hashToken("tok"), deviceUid: "uid", enabled: true,
  });
  await lab.addRecipient(req({ phone: "08030001111", label: "Test" }));
  const bundle = {
    deviceId: String(device._id), network: "MTN", simPhone: "08030002222", companyOwnedConfirmed: true,
    balanceCheckedNow: true, originalBundleMb: 10240, verifiedBalanceMb: 10240, purchaseCost: 2900,
    expiresAt: new Date(Date.now() + 10 * 86400000).toISOString(), minRemainingMb: 500,
    minTransferMb: 100, maxTransferMb: 1024, dailyMaxTransfers: 20, dailyMaxMb: 20000,
  };
  const inventory = await lab.saveInventory(req(bundle));
  const stock = () => SddeRealInventory.findById(inventory._id).lean();
  const age = () => SddeRealTransfer.collection.updateMany({}, { $set: { createdAt: new Date(Date.now() - 120000) } });
  let seq = 0;
  const input = (extra = {}) => ({
    idempotencyKey: `phase3-key-${++seq}`, deviceId: "AUTO", network: "MTN",
    recipientPhone: "08030001111", quantityMb: 100 + seq, confirmRealData: true, ...extra,
  });
  const find = (id) => SddeRealTransfer.findById(id);
  const pending = () => stock().then((s) => s.movements.filter((m) => m.status === "PENDING_INVESTIGATION"));

  // Controller offline: the request persists in the queue and is assigned once it connects.
  const waiting = (await lab.createTransfer(req(input({ quantityMb: 100 })))).transfer;
  assert.equal(waiting.status, "CREATED");
  assert.match(waiting.waitingReason, /not online/);
  assert.equal((await stock()).reservedMb, 0);
  const received = await lab.controllerCurrent(phoneReq());
  assert.equal(received.transfer.status, "DEVICE_RECEIVED");
  assert.equal(received.automaticExecution.automaticExecutionEnabled, false);
  assert.equal((await stock()).reservedMb, 100);
  // Device restart / reconnect: the same request comes back, never a new one.
  assert.equal(String((await lab.controllerCurrent(phoneReq())).transfer._id), String(waiting._id));
  const step = { id: String(waiting._id) };
  await lab.controllerDisplayed(phoneReq({}, step));
  await lab.controllerAccept(phoneReq({}, step));
  // Internet loss: the report is retried and recorded once.
  const report = { outcome: "SENT", networkResponse: "Gifted 100MB to 08030001111" };
  await lab.controllerResult(phoneReq(report, step));
  await lab.controllerResult(phoneReq(report, step));
  assert.equal((await find(waiting._id)).history.filter((h) => h.status === "AWAITING_VERIFICATION").length, 1);
  // The owner's case: 10,240 - 100 expected 10,140, observed 10,000.
  await lab.resolveTransfer(req({ outcome: "SUCCESS", note: "Recipient confirmed by phone", balanceAfterMb: 10000, recipientConfirmed: true }, step));
  let s = await stock();
  assert.deepEqual([s.verifiedBalanceMb, s.reservedMb, s.transferredMb], [10000, 0, 100]);
  let [gap] = await pending();
  assert.deepEqual([gap.expectedMb, gap.observedMb, gap.deltaMb], [10140, 10000, -140]);

  // A balance re-check that differs is recorded, not silently overwritten.
  await lab.saveInventory(req({ ...bundle, verifiedBalanceMb: 9900 }));
  assert.equal((await pending()).length, 2);
  await lab.explainAdjustment(req({ note: "Operator test usage confirmed" }, { id: String(inventory._id), movementId: String(gap._id) }));
  assert.equal((await pending()).length, 1);
  assert.equal((await stock()).movements.find((m) => String(m._id) === String(gap._id)).deltaMb, -140);

  // Unauthorized execution is rejected by default, and mocks only work under test.
  await age();
  const auto = async () => {
    await age();
    return (await lab.createTransfer(req(input({ deviceId: String(device._id) })), { executionMethod: "AUTOMATIC" })).transfer;
  };
  const first = await auto();
  await assert.rejects(lab.executeAutomatic(first._id), { code: "AUTOMATIC_EXECUTION_DISABLED" });
  let calls = 0;
  const mock = (reply, inquiry) => ({
    MTN: {
      isMock: true,
      requestTransfer: async (x) => { calls += 1; return reply(x); },
      balanceInquiry: async () => ({ balanceMb: (await stock()).verifiedBalanceMb - (await find(current)).quantityMb }),
      transferStatusInquiry: inquiry || (async () => ({ outcome: "UNKNOWN" })),
    },
  });
  let current = first._id;
  process.env.NODE_ENV = "production";
  await assert.rejects(lab.executeAutomatic(first._id, { registry: mock(async () => ({})) }), { code: "AUTOMATIC_EXECUTION_DISABLED" });
  process.env.NODE_ENV = "test";
  assert.equal(calls, 0);
  // Phones never receive automatic requests.
  assert.equal((await lab.controllerCurrent(phoneReq())).transfer, null);

  // Success: concurrent executions call the provider once; verified deduction.
  const delivered = mock(async (x) => ({ outcome: "DELIVERED", providerReference: `MOCK-${x.reference}`, message: "Delivered" }));
  const before = (await stock()).verifiedBalanceMb;
  await Promise.all([1, 2, 3].map(() => lab.executeAutomatic(first._id, { registry: delivered })));
  assert.equal(calls, 1);
  assert.equal((await find(first._id)).status, "SUCCESS");
  assert.ok((await find(first._id)).providerReference.startsWith("MOCK-"));
  assert.equal((await stock()).verifiedBalanceMb, before - first.quantityMb);

  // "Delivered" without a reference is not success.
  assert.equal(adapters.interpret({ outcome: "DELIVERED" }).status, "PENDING_RECONCILIATION");
  assert.equal(adapters.interpret({ outcome: "NOT_DELIVERED" }).status, "PENDING_RECONCILIATION");

  // Confirmed failure releases stock; only then may another provider be considered.
  const second = await auto();
  current = second._id;
  const failed = await lab.executeAutomatic(second._id, { registry: mock(async () => ({ outcome: "NOT_DELIVERED", definitive: true, message: "Refused" })) });
  assert.equal(failed.status, "FAILED");
  assert.equal(lab.mayUseAnotherProvider(failed), true);
  assert.equal((await stock()).reservedMb, 0);

  // Timeout is uncertain: held, never re-sent, resolved only by status enquiry.
  const third = await auto();
  current = third._id;
  calls = 0;
  const silent = mock(() => new Promise(() => {}));
  const unsure = await lab.executeAutomatic(third._id, { registry: silent, timeoutMs: 50 });
  assert.equal(unsure.status, "PENDING_RECONCILIATION");
  assert.equal(lab.mayUseAnotherProvider(unsure), false);
  await lab.executeAutomatic(third._id, { registry: silent });
  await lab.reconcileAutomatic(third._id, { registry: silent });
  assert.equal(calls, 1);
  assert.equal((await stock()).reservedMb, third.quantityMb);
  const confirmed = mock(async () => ({}), async () => ({ outcome: "DELIVERED", providerReference: "MOCK-LATE", message: "Found" }));
  assert.equal((await lab.reconcileAutomatic(third._id, { registry: confirmed })).status, "SUCCESS");

  // Server restart mid-dispatch: recovered to reconciliation without calling the provider.
  const fourth = await auto();
  await SddeRealTransfer.updateOne({ _id: fourth._id }, { $set: { status: "PROCESSING", acceptedAt: new Date(Date.now() - 600000) } });
  calls = 0;
  await lab.sweep();
  assert.equal((await find(fourth._id)).status, "PENDING_RECONCILIATION");
  assert.equal(calls, 0);
  await lab.resolveTransfer(req({ outcome: "FAILED", note: "Balance unchanged after check", balanceAfterMb: (await stock()).verifiedBalanceMb }, { id: String(fourth._id) }));

  // Configurable timeout, incorrect recipient, limits, expiry, insufficient, kill switch.
  await assert.rejects(lab.updateControls(req({ processingTimeoutMinutes: 1 })), /between 5 and 120/);
  await lab.updateControls(req({ processingTimeoutMinutes: 45, queueTimeoutMinutes: 10 }));
  await assert.rejects(lab.createTransfer(req(input({ recipientPhone: "08039999999" }))), { code: "RECIPIENT_NOT_APPROVED" });
  const direct = (extra) => lab.createTransfer(req(input({ deviceId: String(device._id), ...extra })));
  await age();
  await SddeRealInventory.updateOne({}, { $set: { dailyMaxMb: 100 } });
  await assert.rejects(direct(), { code: "DAILY_LIMIT" });
  await SddeRealInventory.updateOne({}, { $set: { dailyMaxMb: 20000, expiresAt: new Date(Date.now() - 1000) } });
  await assert.rejects(direct(), { code: "BUNDLE_EXPIRED" });
  await SddeRealInventory.updateOne({}, { $set: { expiresAt: new Date(Date.now() + 86400000), verifiedBalanceMb: 550 } });
  await assert.rejects(direct(), { code: "INSUFFICIENT_BALANCE" });
  await SddeRealInventory.updateOne({}, { $set: { verifiedBalanceMb: 9000 } });
  const queued = (await lab.createTransfer(req(input()))).transfer;
  await lab.updateControls(req({ emergencyStop: true }));
  assert.equal((await find(queued._id)).status, "CANCELLED");
  await assert.rejects(lab.createTransfer(req(input())), { code: "EMERGENCY_STOP" });
  assert.ok((await SddeRealTransfer.countDocuments()) >= 6, "history is kept through the stop");
  await lab.updateControls(req({ emergencyStop: false }));
  assert.equal((await stock()).reservedMb, 0);
  assert.equal(await SddeRealTransfer.countDocuments({ openKey: { $exists: true } }), 0);

  // Analytics and shadow routing are read only.
  const report2 = await insights.getAnalytics(req());
  assert.equal(report2.transfers.successful, 3);
  assert.equal(report2.transfers.failed, 2);
  assert.equal(report2.discrepancies.length, 1);
  assert.equal(report2.readiness.automaticExecutionEnabled, false);
  assert.ok(report2.movements[0].transferredMb > 0);
  assert.throws(() => insights.range({ from: "2026-02-02", to: "2026-01-01" }));
  await insights.saveShadowRules(req({ providers: { TELECOM_ABODE: { priority: 1, costPerGb: { MTN: 200 } } }, sellingPricePerGb: { MTN: 300 } }));
  const routingBefore = JSON.stringify((await SddeSettings.findOne().lean()).networkRouting);
  const advice = await insights.getShadowRouting(req({}, {}, { network: "MTN", quantityMb: "1024" }));
  assert.equal(advice.appliesToCustomers, false);
  assert.equal(advice.candidates.length, 3);
  assert.equal(JSON.stringify((await SddeSettings.findOne().lean()).networkRouting), routingBefore);
  assert.equal(insights.recommend([{ provider: "X", enabled: true, available: false }], { minSuccessRate: 80 }), null);

  assert.equal(await Transaction.countDocuments(), 0);
  assert.equal(await SddeTransaction.countDocuments(), 0);
});
