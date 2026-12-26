"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const control = require("../config/commissionControl");
const initial = process.env.COMMISSION_ENABLED;
test.after(() => {
  if (initial === undefined) delete process.env.COMMISSION_ENABLED;
  else process.env.COMMISSION_ENABLED = initial;
});
test("only explicit true enables commissions; absent/malformed configuration defaults OFF", () => {
  delete process.env.COMMISSION_ENABLED;
  assert.equal(control.enabled(), false);
  for (const value of ["false", "", "0", "1", "TRUE", "true\n", " true"]) {
    process.env.COMMISSION_ENABLED = value;
    assert.equal(control.enabled(), false);
  }
  process.env.COMMISSION_ENABLED = "true";
  assert.equal(control.enabled(), true);
  process.env.COMMISSION_ENABLED = "false";
});
test("disabled mutation middleware preserves history reads and rejects all writes", () => {
  process.env.COMMISSION_ENABLED = "false";
  for (const method of ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]) {
    let passed = false, code;
    const res = { status(n) { code = n; return this; },
      json(body) { assert.equal(body.code, control.CODE); return this; } };
    control.readOnlyWhenDisabled({ method }, res, () => { passed = true; });
    assert.equal(passed, ["GET", "HEAD", "OPTIONS"].includes(method));
    if (!passed) assert.equal(code, 503);
  }
  assert.equal(control.status().refundReversalsEnabled, true);
});
test("positive commission entry points short-circuit before database or session work", async () => {
  process.env.COMMISSION_ENABLED = "false";
  // Rider earnings have their own switch; this asserts the behaviour when Head Office pauses it too.
  control.setRoleControlsCache({ DELIVERY_RIDER: false });
  const mongoose = require("mongoose");
  const oldQuery = mongoose.Query.prototype.exec, oldSession = mongoose.startSession;
  let databaseCalls = 0;
  const forbidden = () => { databaseCalls++; throw Error("Commission DB work while paused"); };
  mongoose.Query.prototype.exec = forbidden;
  mongoose.startSession = forbidden;
  try {
    const commission = require("../services/commission.service");
    assert.equal((await commission.distributeCommission({})).disabled, true);
    assert.deepEqual((await commission.buildTelecomAbodeDataCommissionRecords({})).records, []);
    const legacy = require("../services/legacyCommissionOutbox.service");
    assert.equal(legacy.makeLegacyCommissionIntent({}), null);
    assert.deepEqual((await legacy.buildLegacyCommissionRecords({})).records, []);
    assert.equal((await legacy.createLegacyCommissionWorker().process("unused")).status, "DISABLED");
    const data = require("../services/telecomAbodeDataCommissionRecovery.service");
    assert.equal((await data.processTelecomAbodeDataCommissionEffect("unused")).status, "DISABLED");
    assert.deepEqual(await data.processPendingTelecomAbodeDataCommissions(), []);
    assert.equal(data.startTelecomAbodeDataCommissionRecoveryWorker(), null);
    const airtime = require("../services/clubkonnectAirtimeLifecycle.service").createClubkonnectAirtimeLifecycleService();
    assert.equal((await airtime.processCommissionEffect("unused")).status, "DISABLED");
    assert.equal((await airtime.processPendingCommissions()).scanned, 0);
    const accounting = require("../services/clubkonnectAirtimeRecoveryWorker.service");
    assert.equal(accounting.startClubkonnectAirtimeRecoveryWorker(), null);
    assert.equal((await accounting.createAirtimeAccountingWorker().runBatch()).status, "DISABLED");
    assert.equal((await require("../services/riderCommission.service")
      .creditRiderCommissionIfEligible({})).credited, false);
    assert.equal((await require("../services/solarOfficerCommission.service")
      .createSolarOfficerCommission({})).created, false);
    const partner = require("../services/businessPartnerCommission.service");
    assert.equal((await partner.createCommission({})).disabled, true);
    assert.equal(await partner.createCommissionForEvent({}), null);
    assert.equal((await partner.evaluateBonusRule({})).skipped, true);
    const engine = require("../services/profitSharing.engine").createEngine();
    assert.equal(await engine.admit("unused"), null);
    assert.equal((await engine.settle("unused")).status, "DISABLED");
    assert.equal((await require("../services/profitSharing.company").createCompany().settle("unused")).status, "DISABLED");
    const referral = require("../services/referralReward.service");
    assert.equal((await referral.evaluateReferralReward({})).awarded, false);
    assert.equal(await referral.enqueueReferralRewardEvent({}), null);
    assert.equal((await referral.reconcileReferralReward({})).awarded, false);
    await assert.rejects(require("../services/profitSharing.custody").reserve({}),
      error => error.code === control.CODE);
    assert.equal(databaseCalls, 0);
  } finally {
    mongoose.Query.prototype.exec = oldQuery; mongoose.startSession = oldSession;
  }
});
test("refund detector captures reversals, not ordinary successful payments", () => {
  const { isReversal } = require("../services/referralEvents.plugin");
  for (const status of ["REFUNDED", "REVERSED", "FAILED", "CANCELLED"]) {
    assert.equal(isReversal({ status }), true);
    assert.equal(isReversal({ $set: { status } }), true);
  }
  assert.equal(isReversal({ status: "SUCCESSFUL" }), false);
  assert.equal(isReversal({ $set: { status: "SUCCESSFUL" } }), false);
  assert.equal(isReversal({ reversalLedgerEntryId: "synthetic" }), true);
});
test("manual earnings and payout handlers reject before database work while paused", async () => {
  process.env.COMMISSION_ENABLED = "false";
  const rider = require("../controllers/riderWithdrawal.controller");
  const solar = require("../controllers/solarOfficer.controller");
  // Rider withdrawals are not part of the commission pause (they have their own
  // Head Office switch), but still refuse anonymous callers before any database work.
  let refused;
  await rider.createWithdrawalRequest({ body: {}, params: {}, headers: {} },
    { status(n) { refused = n; return this; }, json() { return this; } });
  assert.equal(refused, 401);
  const handlers = [solar.officerCreateWithdrawal,
    solar.adminApproveWithdrawal, solar.adminPayWithdrawal,
    require("../controllers/adminRiderWallet.controller").adjustRiderWallet,
    require("../controllers/businessNetwork.controller").settle];
  for (const [index, handler] of handlers.entries()) {
    let status, body;
    const res = { status(n) { status = n; return this; }, json(data) { body = data; return this; } };
    await handler({ user: { _id: "000000000000000000000001", role: "HEAD_OFFICE" }, body: {}, params: {},
      headers: { "idempotency-key": "commission-pause-check" } }, res,
      error => { status = error.statusCode || error.status; body = { code: error.code }; });
    assert.equal(status, 503, `handler ${index} ${JSON.stringify(body)}`);
    assert.equal(body.code, control.CODE);
  }
});
test("paused delivery calculations leave historical snapshots untouched", () => {
  process.env.COMMISSION_ENABLED = "false";
  // Rider earnings have their own switch; this asserts the behaviour when Head Office pauses it too.
  control.setRoleControlsCache({ DELIVERY_RIDER: false });
  const Delivery = require("../models/delivery.model");
  const row = new Delivery({ deliveryFee: 500, riderCommissionAmount: 200,
    servicepayProfit: 300, commissionCalculatedAt: new Date("2026-01-01") });
  const before = JSON.stringify(row.toObject());
  assert.equal(row.calculateCommission().disabled, true);
  assert.equal(JSON.stringify(row.toObject()), before);
});
test("Rider roles stay on while management commission roles stay paused by default", () => {
  assert.deepEqual(control.coerceRoleControls({}), {
    AGGREGATOR: false, STATE_MANAGER: false, ZONAL_MANAGER: false,
    DELIVERY_RIDER: true, KEKE_RIDER: true,
  });
});
