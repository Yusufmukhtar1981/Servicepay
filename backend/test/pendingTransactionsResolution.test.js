const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const T = require("../models/transaction.model");
const U = require("../models/user.model");
const L = require("../models/ledgerEntry.model");
const A = require("../models/adminAuditLog.model");
const N = require("../models/notification.model");
const C = require("../models/commission.model");
const Role = require("../models/role.model");
const s = require("../services/pendingResolution.service");
const refunds = require("../services/manualRefund.service").createRefundService();

let mongo;
let seq = 0;

const actor = {
  _id: new mongoose.Types.ObjectId(),
  role: "HEAD_OFFICE",
  fullName: "Head Office Resolver",
};
const req = {
  user: actor,
  staffAccess: { isHeadOffice: true, scope: { type: "GLOBAL" } },
  staffRole: {
    permissions: [
      "transactions.refund",
      "transaction_intelligence.reconcile",
      "transactions.requery",
    ],
  },
};

async function createPendingTx(overrides = {}) {
  const id = new mongoose.Types.ObjectId();
  const uid = new mongoose.Types.ObjectId();
  const debitId = new mongoose.Types.ObjectId();
  const reference = `PEND-RES-${++seq}-${Date.now()}`;
  await U.collection.insertOne({
    _id: uid,
    fullName: `Customer ${seq}`,
    phone: `081${String(seq).padStart(8, "0")}`,
    email: `cust-${seq}@example.invalid`,
    walletBalance: 850,
    role: "CUSTOMER",
    status: "ACTIVE",
  });
  await T.collection.insertOne({
    _id: id,
    reference,
    customerId: uid,
    serviceType: "DATA",
    provider: "TELECOM_ABODE",
    providerReference: `PROV-${seq}`,
    providerRequestId: reference,
    providerStatus: "UNKNOWN",
    dispatchStatus: "UNKNOWN",
    dispatchClaimedAt: new Date(),
    amount: 150,
    balanceBefore: 1000,
    balanceAfter: 850,
    status: "PENDING",
    debitLedgerEntryId: debitId,
    createdAt: new Date(),
    providerResponse: {
      provider: "TELECOM_ABODE",
      httpStatus: 200,
      outcome: "UNKNOWN",
      response: { providerMessage: "Processing at provider" },
    },
    ...overrides,
  });
  await L.create({
    _id: debitId,
    user: uid,
    direction: "DEBIT",
    amount: overrides.amount ?? 150,
    openingBalance: 1000,
    closingBalance: 850,
    reference,
    service: overrides.serviceType || "DATA",
    idempotencyKey: reference,
    transactionId: id,
    status: "POSTED",
  });
  return { id, uid, debitId, reference };
}

before(async () => {
  for (const k of ["MONGODB_URI", "MONGO_URI", "DATABASE_URL"]) {
    assert.equal(process.env[k], undefined);
  }
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: "wiredTiger" },
  });
  await mongoose.connect(mongo.getUri(), { dbName: "pending-tx-resolution-suite" });
  await Promise.all([
    T,
    U,
    L,
    A,
    N,
    C,
    Role,
    require("../models/referralRewardReconciliation.model"),
  ].map((m) => m.init()));
});

after(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

test("1 & 8. Provider confirms success (including missed webhook): reconciles to SUCCESSFUL, preserves wallet balance, audits provider response, sends deduplicated notification", async () => {
  const fx = await createPendingTx();
  let verifyCalls = 0;
  const rechecker = s.createRechecker({
    verify: async (t) => {
      verifyCalls += 1;
      await T.updateOne(
        { _id: t._id },
        {
          $set: {
            status: "SUCCESSFUL",
            dispatchStatus: "SUCCEEDED",
            providerStatus: "SUCCESSFUL",
            "providerResponse.outcome": "SUCCESSFUL",
            "providerResponse.statusReconciliation": {
              attemptCount: 1,
              checkedAt: new Date(),
              outcome: "SUCCESSFUL",
              reason: "PROVIDER_CONFIRMED_DELIVERY",
            },
          },
        }
      );
    },
  });

  const key = "verify_success_missed_webhook_01";
  const res1 = await rechecker(
    String(fx.id),
    { reason: "Verify with provider after missed webhook delivery.", idempotencyKey: key },
    req
  );
  assert.equal(res1.success, true);
  assert.equal(res1.data.status, "SUCCESSFUL");
  assert.equal(res1.data.providerQueryCompleted, true);
  assert.equal(res1.data.providerVerification.outcome, "SUCCESSFUL");
  assert.equal(verifyCalls, 1);

  // Wallet was already debited when initiated: must NOT debit again and must NOT credit
  const user = await U.findById(fx.uid).lean();
  assert.equal(user.walletBalance, 850);

  // Replay with same key never re-queries provider or duplicates notification
  const res2 = await rechecker(
    String(fx.id),
    { reason: "Verify with provider after missed webhook delivery.", idempotencyKey: key },
    req
  );
  assert.equal(res2.data.replayed, true);
  assert.equal(verifyCalls, 1);

  const notifs = await N.find({ userId: fx.uid, dedupeKey: `reconcile-success:${fx.id}` }).lean();
  assert.equal(notifs.length, 1);
  assert.equal(notifs[0].action, "TRANSACTION");
});

test("2. Provider confirms failure: transitions to FAILED via provider verification and records audit", async () => {
  const fx = await createPendingTx({ provider: "CLUBKONNECT", serviceType: "AIRTIME" });
  const rechecker = s.createRechecker({
    verify: async (t) => {
      await T.updateOne(
        { _id: t._id },
        {
          $set: {
            status: "FAILED",
            dispatchStatus: "FAILED",
            providerStatus: "FAILED",
            "providerResponse.outcome": "FAILED",
          },
        }
      );
    },
  });

  const res = await rechecker(
    String(fx.id),
    { reason: "Verify ClubKonnect status after customer report.", idempotencyKey: "verify_provider_failed_02" },
    req
  );
  assert.equal(res.data.status, "FAILED");
  assert.equal(res.data.providerVerification.outcome, "FAILED");
});

test("3. Provider cannot verify transaction: remains PENDING and never assumes success from HTTP 200", async () => {
  const fx = await createPendingTx();
  const rechecker = s.createRechecker({
    verify: async () => {
      // Simulates provider returning HTTP 200 ambiguous/unconfirmed body without terminal evidence
      await T.updateOne(
        { _id: fx.id },
        {
          $set: {
            "providerResponse.httpStatus": 200,
            "providerResponse.outcome": "UNKNOWN",
            "providerResponse.statusReconciliation": {
              attemptCount: 1,
              checkedAt: new Date(),
              outcome: "UNKNOWN",
              reason: "PROVIDER_RESULT_UNCONFIRMED",
            },
          },
        }
      );
    },
  });

  const res = await rechecker(
    String(fx.id),
    { reason: "Check provider status for unconfirmed purchase.", idempotencyKey: "verify_unconfirmed_http200_03" },
    req
  );
  assert.equal(res.data.status, "PENDING");
  assert.equal(res.data.providerVerification.outcome, "UNKNOWN");
  assert.equal(res.data.providerVerification.httpStatus, 200);
  const tx = await T.findById(fx.id).lean();
  assert.equal(tx.status, "PENDING");
});

test("4. Transaction already successful: blocks manual completion and blocks refund", async () => {
  const fx = await createPendingTx({ status: "SUCCESSFUL", dispatchStatus: "SUCCEEDED" });
  await assert.rejects(
    () =>
      s.markSuccessful(
        String(fx.id),
        {
          reason: "Attempt to mark an already successful transaction.",
          evidenceReference: "PROV-EVIDENCE-04",
          confirmation: true,
          deliveryConfirmed: true,
          idempotencyKey: "already_successful_key_04",
        },
        req
      ),
    (err) => err.statusCode === 422 && err.code === "SUCCESS_NOT_ELIGIBLE"
  );
  const det = await s.detail(String(fx.id), req);
  assert.equal(det.success.eligible, false);
  assert.equal(det.refund.eligible, false);
});

test("5. Transaction already refunded: blocks manual completion and blocks second refund", async () => {
  const fx = await createPendingTx();
  const refunded = await refunds.refund(
    String(fx.id),
    {
      reason: "Initial authorized refund after verified non-delivery.",
      confirmation: true,
      providerRiskAcknowledged: true,
      idempotencyKey: "refund_once_key_05",
    },
    actor
  );
  assert.ok(refunded);
  const afterRefundTx = await T.findById(fx.id).lean();
  assert.equal(afterRefundTx.status, "REFUNDED");
  assert.ok(afterRefundTx.reversalLedgerEntryId);
  const afterRefundUser = await U.findById(fx.uid).lean();
  assert.equal(afterRefundUser.walletBalance, 1000);

  await assert.rejects(
    () =>
      s.markSuccessful(
        String(fx.id),
        {
          reason: "Attempt to mark already refunded transaction successful.",
          evidenceReference: "PROV-EVIDENCE-05",
          confirmation: true,
          deliveryConfirmed: true,
          idempotencyKey: "after_refund_mark_success_05",
        },
        req
      ),
    (err) => err.statusCode === 422 && err.code === "SUCCESS_NOT_ELIGIBLE"
  );

  await assert.rejects(
    () =>
      refunds.refund(
        String(fx.id),
        {
          reason: "Attempt to issue a second refund for same transaction.",
          confirmation: true,
          providerRiskAcknowledged: true,
          idempotencyKey: "refund_twice_key_05",
        },
        actor
      ),
    (err) => err.statusCode === 409 || err.statusCode === 422
  );
  const stillUser = await U.findById(fx.uid).lean();
  assert.equal(stillUser.walletBalance, 1000);
});

test("6 & 7. Duplicate manual completion attempt & customer already debited: exact once completion, zero wallet change, zero duplicate notifications", async () => {
  const fx = await createPendingTx();
  const body = {
    reason: "Provider dashboard independently confirmed successful data delivery.",
    evidenceReference: "TA-CONFIRM-REF-778899",
    confirmation: true,
    deliveryConfirmed: true,
    idempotencyKey: "manual_complete_once_06",
  };
  const first = await s.markSuccessful(String(fx.id), body, req);
  assert.equal(first.success, true);
  assert.equal(first.data.status, "SUCCESSFUL");
  assert.equal(first.data.replayed, false);

  // Same request replays cleanly without modifying wallet or duplicating notifications
  const replay = await s.markSuccessful(String(fx.id), body, req);
  assert.equal(replay.data.replayed, true);

  // Different duplicate attempt is rejected with 409 ALREADY_RESOLVED
  await assert.rejects(
    () =>
      s.markSuccessful(
        String(fx.id),
        { ...body, idempotencyKey: "manual_complete_duplicate_06", evidenceReference: "DIFF-REF" },
        req
      ),
    (err) => err.statusCode === 409 && err.code === "ALREADY_RESOLVED"
  );

  // Wallet balance, balanceBefore, balanceAfter remain untouched
  const user = await U.findById(fx.uid).lean();
  assert.equal(user.walletBalance, 850);
  const tx = await T.findById(fx.id).lean();
  assert.equal(tx.balanceBefore, 1000);
  assert.equal(tx.balanceAfter, 850);
  assert.equal(tx.status, "SUCCESSFUL");

  const notifs = await N.find({ userId: fx.uid, dedupeKey: `manual-success:${fx.id}` }).lean();
  assert.equal(notifs.length, 1);
});

test("Provider filter, rich transaction detail fields, and batch reconciliation", async () => {
  const ck = await createPendingTx({ provider: "CLUBKONNECT", serviceType: "AIRTIME" });
  const ta = await createPendingTx({ provider: "TELECOM_ABODE", serviceType: "DATA" });

  const ckList = await s.list({ status: "PENDING", provider: "CLUBKONNECT" });
  assert.ok(ckList.items.some((r) => r.id === String(ck.id)));
  assert.ok(ckList.items.every((r) => r.provider === "CLUBKONNECT"));

  await assert.rejects(
    () => s.list({ status: "PENDING", provider: "bad$provider" }),
    (err) => err.statusCode === 400 && err.code === "INVALID_PROVIDER"
  );

  const det = await s.detail(String(ta.id), req);
  assert.equal(det.transaction.providerReference, `PROV-${seq}`);
  assert.equal(det.transaction.balanceBefore, 1000);
  assert.equal(det.transaction.balanceAfter, 850);
  assert.equal(det.providerResponseSummary.provider, "TELECOM_ABODE");
  assert.equal(det.providerResponseSummary.providerMessage, "Processing at provider");

  const batch = s.createBatchReconciler({
    verify: async (t) => {
      if (String(t._id) === String(ta.id)) {
        await T.updateOne({ _id: t._id }, { $set: { status: "SUCCESSFUL", dispatchStatus: "SUCCEEDED" } });
      }
    },
  });
  const batchRes = await batch(req, { limit: 10 });
  assert.equal(batchRes.success, true);
  assert.ok(batchRes.data.detected >= 2);
  assert.ok(batchRes.data.reconciled >= 1);
});

test("Manual Mark as Successful works across DATA, AIRTIME, ELECTRICITY, and CABLE with short admin note without requiring automatic provider API verification", async () => {
  for (const [serviceType, provider] of [
    ["DATA", "TELECOM_ABODE"],
    ["AIRTIME", "CLUBKONNECT"],
    ["ELECTRICITY", "NELLOBYTES"],
    ["CABLE", "CLUBKONNECT"],
  ]) {
    const fx = await createPendingTx({
      serviceType,
      provider,
      providerRequestId: undefined,
      debitLedgerEntryId: undefined,
    });
    const res = await s.markSuccessful(
      String(fx.id),
      {
        reason: `Confirmed delivered on ${provider} portal`,
        confirmation: true,
        deliveryConfirmed: true,
        idempotencyKey: `manual_ok_${serviceType.toLowerCase()}_${Date.now()}`,
      },
      req
    );
    assert.equal(res.success, true);
    assert.equal(res.data.status, "SUCCESSFUL");
    const updated = await T.findById(fx.id).lean();
    assert.equal(updated.status, "SUCCESSFUL");
    assert.equal(updated.reference, fx.reference);
    assert.equal(updated.providerResponse.adminResolution.note, `Confirmed delivered on ${provider} portal`);
    const user = await U.findById(fx.uid).lean();
    assert.equal(user.walletBalance, 850);
    const notifCount = await N.countDocuments({ userId: fx.uid, dedupeKey: `manual-success:${fx.id}` });
    assert.equal(notifCount, 1);
  }
});
