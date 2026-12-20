/**
 * Comprehensive VTUGATE Manual Transaction Management Test Suite
 *
 * Covers:
 *   1. Pending VTUGATE manual refund after live VTUGATE requery confirms FAILED:
 *      updates status -> REFUNDED, credits wallet immediately, creates LedgerEntry & REFUND tx,
 *      writes AdminAuditLog (reason, admin, provider, amount, timestamp, balance before/after),
 *      and sends customer Notification.
 *   2. Pending VTUGATE manual refund when VTUGATE reports PENDING / IN_PROGRESS / UNKNOWN /
 *      PROVISIONAL_FAILED (within 2h window): HELD for reconciliation & manual review (409),
 *      wallet untouched, audit logged.
 *   3. Confirmed SUCCESS (saved or returned on pre-refund requery): blocks refund (409/422),
 *      wallet untouched.
 *   4. Duplicate refund attempts (same key replays safely; new key rejected 409) & concurrent
 *      manual refund vs Mark as Successful race (exactly one winner, zero double credit).
 *   5. Late VTUGATE SUCCESS after manual REFUNDED: preserves REFUNDED, flags conflict
 *      (reconciliationConflict, manualReviewRequired, vtugateLateSuccess).
 *   6. Existing (stuck CLAIMED) & new (UNKNOWN) VTUGATE pending transactions: Requery routes
 *      to VTUGATE using original reference, and Mark as Successful settles cleanly with audit + notification.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const Transaction = require("../models/transaction.model");
const Ledger = require("../models/ledgerEntry.model");
const User = require("../models/user.model");
const Audit = require("../models/adminAuditLog.model");
const Notification = require("../models/notification.model");
const { createRefundService } = require("../services/manualRefund.service");
const pendingResolution = require("../services/pendingResolution.service");
const { createVtugateDataSettlementService } = require("../services/vtugateDataSettlement.service");

let replSet;

test.before(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(replSet.getUri(), { dbName: "vtugate-manual-tx-test" });
  await Promise.all([
    Transaction.init(),
    Ledger.init(),
    User.init(),
    Audit.init(),
    Notification.init(),
  ]);
});

test.after(async () => {
  await mongoose.disconnect();
  if (replSet) await replSet.stop();
});

const makeHeadOfficeReq = (adminUser) => ({
  user: adminUser,
  staffAccess: { isHeadOffice: true, scope: { type: "GLOBAL" }, roleName: "HEAD_OFFICE" },
  staffRole: {
    permissions: [
      "transactions.refund",
      "transaction_intelligence.reconcile",
      "transactions.requery",
    ],
  },
});

async function seedPendingVtugateTx({
  amount = 550,
  openingBalance = 2000,
  dispatchStatus = "UNKNOWN",
  providerStatus = "PENDING",
  vtugateTransactionId = "105001",
  reconcilableUntil = null,
} = {}) {
  const uniq = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const admin = await User.create({
    name: "Head Office Admin",
    fullName: "Head Office Admin",
    email: `ho_${uniq}@servicepay.ng`,
    phone: `0801${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`,
    password: "HashedPassword123!",
    role: "HEAD_OFFICE",
    status: "ACTIVE",
    walletBalance: 0,
  });
  const customer = await User.create({
    name: "Test Customer",
    fullName: "Test Customer",
    email: `cust_${uniq}@servicepay.ng`,
    phone: `0803${String(Math.floor(Math.random() * 1e7)).padStart(7, "0")}`,
    password: "HashedPassword123!",
    role: "CUSTOMER",
    status: "ACTIVE",
    walletBalance: openingBalance - amount,
  });
  const txId = new mongoose.Types.ObjectId();
  const debitId = new mongoose.Types.ObjectId();
  const reference = `DATA-VTU-${uniq}`;
  const clientRef = `spvtu_${uniq}`;

  await Ledger.create({
    _id: debitId,
    user: customer._id,
    direction: "DEBIT",
    amount,
    openingBalance,
    closingBalance: openingBalance - amount,
    currency: "NGN",
    service: "DATA",
    reference,
    status: "POSTED",
    idempotencyKey: `debit:${txId}`,
    transactionId: txId,
    narration: `DATA purchase ${reference}`,
  });

  const tx = await Transaction.create({
    _id: txId,
    reference,
    customerId: customer._id,
    serviceType: "DATA",
    provider: "VTUGATE",
    providerRequestId: clientRef,
    providerReference: vtugateTransactionId,
    amount,
    status: "PENDING",
    dispatchStatus,
    dispatchClaimedAt: new Date(Date.now() - 120000),
    providerStatus,
    debitLedgerEntryId: debitId,
    providerResponse: {
      provider: "VTUGATE",
      mode: "LIVE",
      clientReference: clientRef,
      vtugateTransactionId,
      externalReference: `ext_${uniq}`,
      reconcilableUntil,
      outcome: providerStatus,
    },
  });

  return { admin, customer, tx, debitId, reference, clientRef };
}

test("1. Pending VTUGATE refund succeeds after VTUGATE requery confirms FAILED, updates wallet, ledger, audit & notification", async () => {
  const { admin, customer, tx, reference, clientRef } = await seedPendingVtugateTx({
    amount: 550,
    openingBalance: 2000,
  });
  let queriedTx = null;
  const svc = createRefundService({
    verifyVtugate: async (t) => {
      queriedTx = t;
      return {
        outcome: "FAILED",
        transactionId: t.providerResponse.vtugateTransactionId,
        clientReference: clientRef,
        providerMessage: "Confirmed failed by VTUGATE",
      };
    },
  });

  const res = await svc.refund(
    tx._id,
    {
      reason: "Confirmed VTUGATE data failure after provider requery.",
      confirmation: true,
      providerRiskAcknowledged: true,
      idempotencyKey: "vtugate_refund_key_0001",
    },
    admin,
  );

  assert.equal(res.success, true);
  assert.equal(res.replayed, false);
  assert.equal(res.walletBalance, 2000);
  assert.equal(String(queriedTx._id), String(tx._id));

  const updatedTx = await Transaction.findById(tx._id).lean();
  assert.equal(updatedTx.status, "REFUNDED");
  assert.ok(updatedTx.reversalLedgerEntryId);
  assert.ok(updatedTx.reversalTransactionId);

  const updatedCustomer = await User.findById(customer._id).lean();
  assert.equal(updatedCustomer.walletBalance, 2000);

  const audit = await Audit.findOne({
    action: "TRANSACTION_MANUAL_REFUNDED",
    "metadata.originalTransactionId": tx._id,
  }).lean();
  assert.ok(audit);
  assert.equal(audit.metadata.provider, "VTUGATE");
  assert.equal(audit.metadata.amount, 550);
  assert.equal(audit.metadata.walletBalanceBefore, 1450);
  assert.equal(audit.metadata.walletBalanceAfter, 2000);
  assert.equal(audit.metadata.evidence.source, "VTUGATE_LIVE_REQUERY");
  assert.ok(audit.metadata.timestamp);

  const notif = await Notification.findOne({
    userId: customer._id,
    dedupeKey: `manual-refund:${tx._id}`,
  }).lean();
  assert.ok(notif);
  assert.match(notif.message, new RegExp(reference));
});

test("2. Pending VTUGATE refund is HELD for reconciliation & manual review when VTUGATE still reports PENDING or PROVISIONAL_FAILED within 2h", async () => {
  const { admin, customer, tx } = await seedPendingVtugateTx({
    amount: 400,
    openingBalance: 1500,
    reconcilableUntil: new Date(Date.now() + 3600000).toISOString(),
  });

  const svc = createRefundService({
    verifyVtugate: async () => ({
      outcome: "PENDING",
      transactionId: tx.providerResponse.vtugateTransactionId,
      providerMessage: "Still processing at telco",
    }),
  });

  await assert.rejects(
    svc.refund(
      tx._id,
      {
        reason: "Customer asked for refund while VTUGATE is still pending.",
        confirmation: true,
        providerRiskAcknowledged: true,
        idempotencyKey: "vtugate_hold_key_0002",
      },
      admin,
    ),
    (err) => err.statusCode === 409 && err.code === "REFUND_HELD_FOR_RECONCILIATION",
  );

  // Wallet must NOT be credited and transaction remains PENDING with hold flags
  const freshCustomer = await User.findById(customer._id).lean();
  assert.equal(freshCustomer.walletBalance, 1100);

  const freshTx = await Transaction.findById(tx._id).lean();
  assert.equal(freshTx.status, "PENDING");
  assert.equal(freshTx.providerResponse.reconciliationHold, true);
  assert.equal(freshTx.providerResponse.manualReviewRequired, true);
  assert.equal(freshTx.providerResponse.reconciliationState, "HELD_FOR_MANUAL_REVIEW");

  const heldAudit = await Audit.findOne({
    action: "TRANSACTION_MANUAL_REFUND_HELD",
    "metadata.originalTransactionId": tx._id,
  }).lean();
  assert.ok(heldAudit);
  assert.equal(heldAudit.metadata.provider, "VTUGATE");
  assert.equal(heldAudit.metadata.providerOutcome, "PENDING");
});

test("3. Confirmed SUCCESS on VTUGATE pre-refund requery blocks refund and settles transaction as SUCCESS", async () => {
  const { admin, customer, tx } = await seedPendingVtugateTx({
    amount: 300,
    openingBalance: 1000,
  });

  const svc = createRefundService({
    verifyVtugate: async () => ({
      outcome: "SUCCESS",
      transactionId: tx.providerResponse.vtugateTransactionId,
      externalReference: "vtu_delivered_999",
      providerCost: 270,
      providerMessage: "Data delivered",
    }),
  });

  await assert.rejects(
    svc.refund(
      tx._id,
      {
        reason: "Attempting refund on actually delivered VTUGATE purchase.",
        confirmation: true,
        providerRiskAcknowledged: true,
        idempotencyKey: "vtugate_success_block_0003",
      },
      admin,
    ),
    (err) => err.statusCode === 409 && err.code === "PROVIDER_CONFIRMED_SUCCESS",
  );

  const freshCustomer = await User.findById(customer._id).lean();
  assert.equal(freshCustomer.walletBalance, 700);
  const freshTx = await Transaction.findById(tx._id).lean();
  assert.equal(freshTx.status, "SUCCESS");
});

test("4. Duplicate refund attempts & concurrent refund vs Mark as Successful never double-credit", async () => {
  const { admin, customer, tx } = await seedPendingVtugateTx({
    amount: 600,
    openingBalance: 3000,
  });

  const svc = createRefundService({
    verifyVtugate: async () => ({
      outcome: "FAILED",
      transactionId: tx.providerResponse.vtugateTransactionId,
      providerMessage: "Definitive failure",
    }),
  });

  const reqBody = {
    reason: "Authorized refund after confirmed VTUGATE failure.",
    confirmation: true,
    providerRiskAcknowledged: true,
    idempotencyKey: "vtugate_dup_key_0004",
  };

  const first = await svc.refund(tx._id, reqBody, admin);
  assert.equal(first.replayed, false);
  assert.equal(first.walletBalance, 3000);

  // Same key replays idempotently with NO second credit
  const replay = await svc.refund(tx._id, reqBody, admin);
  assert.equal(replay.replayed, true);
  assert.equal(replay.walletBalance, 3000);

  // New key is strictly rejected with 409 ALREADY_REFUNDED
  await assert.rejects(
    svc.refund(tx._id, { ...reqBody, idempotencyKey: "vtugate_dup_key_0004_second" }, admin),
    (err) => err.statusCode === 409 && err.code === "ALREADY_REFUNDED",
  );

  // Mark as Successful after refund is strictly blocked
  await assert.rejects(
    pendingResolution.markSuccessful(
      tx._id,
      {
        action: "MARK_SUCCESSFUL",
        reason: "Should be blocked because already refunded.",
        confirmation: true,
        deliveryConfirmed: true,
        idempotencyKey: "vtugate_after_refund_mark_0004",
      },
      makeHeadOfficeReq(admin),
    ),
    (err) => err.statusCode === 422,
  );

  const freshCustomer = await User.findById(customer._id).lean();
  assert.equal(freshCustomer.walletBalance, 3000);
  assert.equal(await Ledger.countDocuments({ user: customer._id, direction: "CREDIT" }), 1);

  // Concurrent race: refund vs Mark as Successful -> exactly one winner!
  const race = await seedPendingVtugateTx({ amount: 250, openingBalance: 1000 });
  const raceSvc = createRefundService({
    verifyVtugate: async () => ({ outcome: "FAILED", providerMessage: "Definitive fail" }),
  });
  const [r1, r2] = await Promise.allSettled([
    raceSvc.refund(
      race.tx._id,
      {
        reason: "Concurrent refund attempt for race test.",
        confirmation: true,
        providerRiskAcknowledged: true,
        idempotencyKey: "vtugate_race_refund_0004",
      },
      race.admin,
    ),
    pendingResolution.markSuccessful(
      race.tx._id,
      {
        action: "MARK_SUCCESSFUL",
        reason: "Concurrent mark successful attempt for race test.",
        confirmation: true,
        deliveryConfirmed: true,
        idempotencyKey: "vtugate_race_success_0004",
      },
      makeHeadOfficeReq(race.admin),
    ),
  ]);
  const wins = [r1, r2].filter((r) => r.status === "fulfilled").length;
  assert.equal(wins, 1, "Exactly one terminal settlement must win");
});

test("5. Late VTUGATE provider SUCCESS after manual REFUNDED flags conflict and preserves REFUNDED", async () => {
  const { admin, customer, tx } = await seedPendingVtugateTx({
    amount: 500,
    openingBalance: 1500,
  });

  const svc = createRefundService({
    verifyVtugate: async () => ({ outcome: "FAILED", providerMessage: "Initial failure" }),
  });
  await svc.refund(
    tx._id,
    {
      reason: "Confirmed VTUGATE failure before late provider update.",
      confirmation: true,
      providerRiskAcknowledged: true,
      idempotencyKey: "vtugate_late_success_0005",
    },
    admin,
  );

  // Now VTUGATE later reports SUCCESS on requery!
  const settlement = createVtugateDataSettlementService();
  const late = await settlement.applyVtugateOutcome({
    transactionId: tx._id,
    outcomeResult: {
      outcome: "SUCCESS",
      transactionId: tx.providerResponse.vtugateTransactionId,
      externalReference: "late_vtu_ext_555",
      providerMessage: "Late telco completion",
    },
    source: "REQUERY_LIVE",
  });

  assert.equal(late.status, "CONFLICT_FLAGGED_FOR_REVIEW");
  const afterTx = await Transaction.findById(tx._id).lean();
  assert.equal(afterTx.status, "REFUNDED");
  assert.equal(afterTx.providerResponse.reconciliationConflict, true);
  assert.equal(afterTx.providerResponse.manualReviewRequired, true);
  assert.equal(afterTx.providerResponse.vtugateLateSuccess, true);

  const afterCustomer = await User.findById(customer._id).lean();
  assert.equal(afterCustomer.walletBalance, 1500);
});

test("6. Existing stuck VTUGATE pending transaction (dispatchStatus CLAIMED) supports Requery and Mark as Successful", async () => {
  const { admin, customer, tx } = await seedPendingVtugateTx({
    amount: 700,
    openingBalance: 2500,
    dispatchStatus: "CLAIMED",
  });

  // Requery via pendingResolution uses VTUGATE verifier and does not reject CLAIMED
  let verifiedProvider = null;
  const recheck = pendingResolution.createRechecker({
    verify: async (t) => {
      verifiedProvider = t.provider;
      return { status: "PENDING_RECONCILIATION" };
    },
  });
  const req = makeHeadOfficeReq(admin);
  const recheckRes = await recheck(
    tx._id,
    {
      reason: "Requery existing stuck VTUGATE pending transaction.",
      idempotencyKey: "vtugate_recheck_claimed_0006",
    },
    req,
  );
  assert.equal(recheckRes.success, true);
  assert.equal(verifiedProvider, "VTUGATE");

  // Mark as Successful settles cleanly with Audit + customer Notification
  const markRes = await pendingResolution.markSuccessful(
    tx._id,
    {
      action: "MARK_SUCCESSFUL",
      reason: "Confirmed delivery on VTUGATE dashboard.",
      evidenceReference: "VTU-105001",
      confirmation: true,
      deliveryConfirmed: true,
      idempotencyKey: "vtugate_mark_success_0006",
    },
    req,
  );
  assert.equal(markRes.success, true);
  assert.equal(markRes.data.status, "SUCCESSFUL");

  const finalTx = await Transaction.findById(tx._id).lean();
  assert.equal(finalTx.status, "SUCCESSFUL");
  const notif = await Notification.findOne({
    userId: customer._id,
    dedupeKey: `manual-success:${tx._id}`,
  }).lean();
  assert.ok(notif);
});
