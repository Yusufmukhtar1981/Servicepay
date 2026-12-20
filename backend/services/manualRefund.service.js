const mongoose = require("mongoose");
const crypto = require("node:crypto");
const Transaction = require("../models/transaction.model");
const Ledger = require("../models/ledgerEntry.model");
const User = require("../models/user.model");
const Audit = require("../models/adminAuditLog.model");
const Notification = require("../models/notification.model");
const Commission = require("../models/commission.model");
const { blockersFor, money, clean, OVERRIDE_WARNING } = require("./manualRefund.rules");

const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });
const queryFor = id => mongoose.isValidObjectId(id) ? { _id: id } : { reference: clean(id) };
const auditIdFor = id => new mongoose.Types.ObjectId(crypto.createHash("sha256")
  .update(`manual-refund:${id}`).digest("hex").slice(0, 24));
const refFor = id => `REFUND-${String(id)}`;
const inSession = (query, session) => session ? query.session(session) : query;
const state = async (transaction, session) => {
  const debits = await inSession(Ledger.find({
    user: transaction.customerId, direction: "DEBIT",
    $or: [{ transactionId: transaction._id }, { reference: transaction.reference }],
  }).limit(3).lean(), session);
  const debit = debits.length === 1 ? debits[0] : null;
  const priorCredit = await inSession(Ledger.exists({
    $or: [
      ...(debits.length ? [{ reversalOf: { $in: debits.map(d => d._id) } }] : []),
      { user: transaction.customerId, direction: "CREDIT", reference: transaction.reference },
      { user: transaction.customerId, direction: "CREDIT", transactionId: transaction._id },
    ],
  }), session);
  const priorRefund = await inSession(Transaction.exists({
    reversedTransactionId: transaction._id,
  }), session);
  const commission = await inSession(Commission.exists({
    transactionId: transaction._id, status: { $ne: "REVERSED" },
  }), session);
  const blockers = blockersFor({ transaction, debit, debitCount: debits.length, priorCredit, priorRefund });
  if (commission) blockers.push("Existing earnings require service-specific accounting reconciliation.");
  return {
    debit,
    blockers,
  };
};
const serialize = audit => ({
  id: String(audit._id),
  reference: audit.metadata.refundReference,
  originalReference: audit.metadata.originalReference,
  provider: audit.metadata.provider || "",
  amount: audit.metadata.amount, reason: audit.reason,
  administrator: audit.actorName || String(audit.actorId),
  customerName: audit.targetUserName, createdAt: audit.createdAt,
  walletBalanceBefore: audit.metadata.walletBalanceBefore ?? null,
  walletBalanceAfter: audit.metadata.walletBalanceAfter ?? null,
  providerRiskAcknowledged: audit.metadata.providerRiskAcknowledged === true,
  mode: audit.metadata.mode || "PROVIDER_CONFIRMED_FAILURE",
  status: "COMPLETED",
});
const detail = async id => {
  const t = await Transaction.findOne(queryFor(id)).lean();
  if (!t) throw fail(404, "TRANSACTION_NOT_FOUND", "Transaction not found.");
  const [s, customer] = await Promise.all([
    state(t), User.findById(t.customerId).select("fullName name phone").lean(),
  ]);
  const providerStatus = t.providerStatus || "UNKNOWN";
  const isVtugate = t.provider === "VTUGATE";
  return {
    id: String(t._id), reference: t.reference, serviceType: t.serviceType,
    provider: t.provider || "UNKNOWN",
    amount: t.amount, status: t.status, createdAt: t.createdAt,
    customer: { name: customer?.fullName || customer?.name || "", phone: customer?.phone || "" },
    walletDebitStatus: s.debit ? "RECORDED — custody checks required" : "NOT_VERIFIED",
    verifiedDebitAmount: s.blockers.some(x => /debit|amount/.test(x)) ? null : s.debit?.amount,
    providerStatus,
    refund: {
      eligible: s.blockers.length === 0,
      blockers: s.blockers,
      overrideAcknowledgementRequired: true,
      overrideWarning: OVERRIDE_WARNING,
      providerCheck: isVtugate
        ? "VTUGATE will be requeried before refund settlement. Pending or uncertain outcomes are held for reconciliation and manual review."
        : "No provider verification is performed. Exact debit custody and administrator risk acknowledgement are mandatory.",
    },
  };
};
const history = async query => {
  const page = Math.max(1, parseInt(query.page, 10) || 1), limit = 25;
  const filter = { action: "TRANSACTION_MANUAL_REFUNDED" };
  const [rows, total] = await Promise.all([
    Audit.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Audit.countDocuments(filter),
  ]);
  return { items: rows.map(serialize), page, total, pages: Math.max(1, Math.ceil(total / limit)) };
};
const defaultVerifyVtugate = async (tx) => {
  const vtugateClient = require("./vtugate.service");
  const mode = tx.providerResponse?.mode || "LIVE";
  return vtugateClient.getTransactionStatus({
    mode,
    transactionId: tx.providerResponse?.vtugateTransactionId || null,
    externalReference: tx.providerResponse?.externalReference || null,
    clientReference: tx.providerResponse?.clientReference || tx.providerRequestId || null,
    requery: true,
  });
};

const createRefundService = ({ verifyVtugate = defaultVerifyVtugate, nowFn = () => Date.now() } = {}) => {
  const refund = async (id, body, actor, authorization) => {
    const authorizedOperations = actor?.role === "STAFF" && actor.isStaff === true &&
      authorization?.roleName === "OPERATIONS_MANAGER" && authorization?.scope?.type === "GLOBAL" &&
      authorization?.explicitPermissions?.includes("operations.refund");
    if ((actor?.role !== "HEAD_OFFICE" && !authorizedOperations) || !mongoose.isValidObjectId(actor._id)) {
      throw fail(403, "HEAD_OFFICE_REQUIRED", "Only an authenticated Head Office administrator may refund.");
    }
    const reason = clean(body.reason), key = clean(body.idempotencyKey);
    if (reason.length < 10 || reason.length > 500 || body.confirmation !== true ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(key)) {
      throw fail(400, "REFUND_CONFIRMATION_REQUIRED", "A 10–500 character reason, confirmation and stable idempotency key are required.");
    }
    if (body.providerRiskAcknowledged !== true) {
      throw fail(400, "PROVIDER_RISK_ACKNOWLEDGEMENT_REQUIRED", OVERRIDE_WARNING);
    }
    const initial = await Transaction.findOne(queryFor(id)).lean();
    if (!initial) throw fail(404, "TRANSACTION_NOT_FOUND", "Transaction not found.");
    const requestHash = crypto.createHash("sha256").update(JSON.stringify({
      transaction: String(initial._id), actor: String(actor._id), reason, key,
      providerRiskAcknowledged: true,
    })).digest("hex");
    const claimId = auditIdFor(initial._id);
    const completed = async session => {
      const record = await inSession(Audit.findOne({
        _id: claimId, action: "TRANSACTION_MANUAL_REFUNDED",
      }).lean(), session);
      if (!record) return null;
      if (record.metadata.requestHash !== requestHash) {
        throw fail(409, "ALREADY_REFUNDED", "This transaction already has a completed refund. Refresh its history; no additional credit was made.");
      }
      const user = await inSession(User.findById(initial.customerId).select("walletBalance").lean(), session);
      return { success: true, refund: serialize(record), walletBalance: user?.walletBalance, replayed: true };
    };
    const replay = await completed();
    if (replay) return replay;
    const preflight = await state(initial);
    if (preflight.blockers.length) throw fail(422, "REFUND_NOT_ELIGIBLE", preflight.blockers.join(" "));

    // Pre-settlement provider requery for pending VTUGATE transactions:
    // - Confirmed SUCCESS -> settle as SUCCESS and block refund.
    // - PENDING / IN_PROGRESS / UNKNOWN / PROVISIONAL_FAILED (within 2h window) / lookup error
    //   -> hold for reconciliation and manual review instead of releasing funds.
    // - Definitive FAILED / NOT_FOUND (or PROVISIONAL_FAILED past 2h window) -> proceed to atomic refund.
    let vtugateEvidence = null;
    if (initial.provider === "VTUGATE" && initial.status === "PENDING") {
      let lookupRes = null;
      let lookupError = null;
      try {
        lookupRes = await verifyVtugate(initial);
      } catch (err) {
        lookupError = String(err?.message || "VTUGATE status lookup unavailable.");
      }
      const outcome = String(lookupRes?.outcome || "UNKNOWN").toUpperCase();
      if (outcome === "SUCCESS") {
        try {
          const { createVtugateDataSettlementService } = require("./vtugateDataSettlement.service");
          await createVtugateDataSettlementService().applyVtugateOutcome({
            transactionId: initial._id,
            outcomeResult: lookupRes,
            source: "MANUAL_REFUND_PRECHECK",
          });
        } catch (_) {}
        throw fail(
          409,
          "PROVIDER_CONFIRMED_SUCCESS",
          "VTUGATE confirmed this transaction succeeded. Manual refund is blocked.",
        );
      }
      const reconcilableUntilRaw = lookupRes?.reconcilableUntil || initial.providerResponse?.reconcilableUntil || null;
      const reconcilableUntilMs = reconcilableUntilRaw ? Date.parse(reconcilableUntilRaw) : 0;
      const withinWindow = Boolean(
        (lookupRes?.transactionId || initial.providerResponse?.vtugateTransactionId) &&
        Number.isFinite(reconcilableUntilMs) &&
        nowFn() < reconcilableUntilMs,
      );
      const definitiveFailure = !lookupError && (
        outcome === "FAILED" ||
        outcome === "NOT_FOUND" ||
        (outcome === "PROVISIONAL_FAILED" && !withinWindow)
      );
      if (!definitiveFailure) {
        const heldAt = new Date(nowFn());
        const heldOutcome = lookupError ? "LOOKUP_UNAVAILABLE" : outcome;
        const heldMessage = lookupError || lookupRes?.providerMessage || `VTUGATE status is ${heldOutcome}.`;
        await Transaction.updateOne(
          { _id: initial._id, status: "PENDING" },
          {
            $set: {
              "providerResponse.reconciliationHold": true,
              "providerResponse.manualReviewRequired": true,
              "providerResponse.reconciliationState": "HELD_FOR_MANUAL_REVIEW",
              "providerResponse.lastManualRefundCheckAt": heldAt.toISOString(),
              "providerResponse.lastManualRefundOutcome": heldOutcome,
            },
          },
        );
        const holdCustomer = await User.findById(initial.customerId).select("fullName name").lean().catch(() => null);
        await Audit.create({
          actorId: actor._id,
          actorRole: authorizedOperations ? "OPERATIONS_MANAGER" : "HEAD_OFFICE",
          actorName: actor.fullName || actor.name || "",
          targetUserId: initial.customerId,
          targetUserName: holdCustomer?.fullName || holdCustomer?.name || "",
          action: "TRANSACTION_MANUAL_REFUND_HELD",
          reason,
          status: "SUCCESSFUL",
          previousData: { status: initial.status },
          newData: { status: "PENDING", reconciliationState: "HELD_FOR_MANUAL_REVIEW" },
          metadata: {
            module: "DATA_PROVIDERS",
            originalTransactionId: initial._id,
            originalReference: initial.reference,
            provider: "VTUGATE",
            amount: initial.amount,
            providerOutcome: heldOutcome,
            providerMessage: String(heldMessage).slice(0, 400),
            observedAt: heldAt,
          },
        }).catch(() => {});
        throw fail(
          409,
          "REFUND_HELD_FOR_RECONCILIATION",
          `VTUGATE still reports this transaction as ${heldOutcome}. Refund has been held for reconciliation and manual review rather than automatically releasing funds.`,
        );
      }
      vtugateEvidence = lookupRes;
    }

    const observedAt = new Date(nowFn());
    const session = await mongoose.startSession();
    let result;
    try {
      await session.withTransaction(async () => {
        // Reset callback-local result because the Mongo driver may retry it.
        result = null;
        const saved = await completed(session);
        if (saved) { result = saved; return; }
        const t = await Transaction.findById(initial._id).session(session).lean();
        if (!t || t.providerRequestId !== initial.providerRequestId || t.provider !== initial.provider ||
            t.providerOrderId !== initial.providerOrderId || t.reference !== initial.reference) {
          throw fail(409, "TRANSACTION_STATE_CHANGED", "Provider correlation changed; refund stopped.");
        }
        const s = await state(t, session);
        if (s.blockers.length) throw fail(409, "TRANSACTION_STATE_CHANGED", s.blockers.join(" "));
        const customer = await User.findById(t.customerId).select("walletBalance fullName name").session(session).lean();
        const balance = Number(customer?.walletBalance);
        const amountCents = money(s.debit.amount);
        const amount = amountCents === null ? NaN : amountCents / 100;
        const balanceCents = Math.round(balance * 100);
        const wholeKoboBalance = balance === balanceCents / 100;
        // Legacy commission credits can leave genuine sub-kobo fractions.
        // Preserve the stored opening balance; never round it to fund a refund.
        // Both inverse addition and the posted ledger delta must conserve the
        // original balance and the exact, whole-kobo refund amount.
        const closing = wholeKoboBalance
          ? (balanceCents + amountCents) / 100 : balance + amount;
        if (!customer || typeof customer.walletBalance !== "number" ||
            !Number.isFinite(balance) || balance < 0 ||
            !Number.isSafeInteger(Math.round(balance * 100)) ||
            !Number.isSafeInteger(amountCents) || amountCents <= 0 ||
            !Number.isFinite(closing) || closing <= balance ||
            !Number.isSafeInteger(Math.round(closing * 100)) ||
            (!wholeKoboBalance && closing - amount !== balance) ||
            Math.abs((closing - balance) * 100 - amountCents) > 0.000001) {
          throw fail(409, "INVALID_WALLET_CUSTODY", "The customer wallet requires reconciliation before a refund.");
        }
        const refundId = new mongoose.Types.ObjectId(), ledgerId = new mongoose.Types.ObjectId();
        const reference = refFor(t._id);
        // This conditional write conflicts with existing provider settlement
        // workers. Exactly one terminal state wins the transaction.
        const changed = await Transaction.updateOne({
          _id: t._id, status: t.status, providerRequestId: initial.providerRequestId,
        }, { $set: {
          status: "REFUNDED", reversalTransactionId: refundId, reversalLedgerEntryId: ledgerId,
          reversalReference: reference,
          ...(t.dispatchStatus ? { dispatchStatus: "REFUNDED" } : {}),
          // Private reason, actor and provider evidence belong in the immutable
          // Head Office audit, not the customer's receipt payload.
          "providerResponse.manualRefund": { reference, amount, observedAt },
        } }, { session });
        if (changed.modifiedCount !== 1) throw fail(409, "TRANSACTION_STATE_CHANGED", "Transaction changed before refund.");
        const credited = await User.updateOne({ _id: customer._id, walletBalance: balance },
          { $set: { walletBalance: closing } }, { session });
        if (credited.modifiedCount !== 1) throw fail(409, "WALLET_CHANGED", "Wallet changed; retry the same request safely.");
        await Transaction.create([{
          _id: refundId, reference, customerId: t.customerId, serviceType: "REFUND",
          provider: "SERVICEPAY_MANUAL_REFUND", amount, status: "SUCCESSFUL",
          reversedTransactionId: t._id,
          providerResponse: { originalReference: t.reference, originalServiceType: t.serviceType,
            manualRefund: true, email: { status: "PENDING", attempts: 0, nextAttemptAt: new Date() } },
        }], { session });
        await Ledger.create([{
          _id: ledgerId, user: t.customerId, direction: "CREDIT", amount, openingBalance: balance,
          closingBalance: closing, currency: "NGN", service: "REFUND", reference,
          idempotencyKey: `manual-refund:${t._id}`, transactionId: refundId, reversalOf: s.debit._id,
          narration: `Refund of ${t.reference}`, metadata: { originalTransactionId: t._id, actorId: actor._id, manualRefund: true },
        }], { session });
        if (t.providerResponse?.profitSharingAdmissionId === String(t._id)) {
          await require("./profitSharing.engine").createEngine().reverse(t._id, session);
        }
        const [audit] = await Audit.create([{
          _id: claimId, actorId: actor._id, actorRole: authorizedOperations ? "OPERATIONS_MANAGER" : "HEAD_OFFICE",
          actorName: actor.fullName || actor.name || "", targetUserId: t.customerId,
          targetUserName: customer.fullName || customer.name || "",
          action: "TRANSACTION_MANUAL_REFUNDED", reason, status: "SUCCESSFUL",
          previousData: { status: t.status, debitLedgerId: s.debit._id, walletBalanceBefore: balance },
          newData: { status: "REFUNDED", refundTransactionId: refundId, creditLedgerId: ledgerId, walletBalanceAfter: closing },
          metadata: {
            ...(t.provider === "VTUGATE" ? { module: "DATA_PROVIDERS" } : {}),
            requestHash, originalTransactionId: t._id, originalReference: t.reference,
            provider: t.provider || "UNKNOWN",
            refundReference: reference, amount,
            walletBalanceBefore: balance, walletBalanceAfter: closing, timestamp: observedAt,
            mode: vtugateEvidence
              ? "PROVIDER_CONFIRMED_FAILURE"
              : (authorizedOperations ? "OPERATIONS_MANUAL_OVERRIDE" : "HEAD_OFFICE_MANUAL_OVERRIDE"),
            providerRiskAcknowledged: true, warning: OVERRIDE_WARNING,
            evidence: vtugateEvidence
              ? {
                  source: "VTUGATE_LIVE_REQUERY",
                  outcome: vtugateEvidence.outcome || "FAILED",
                  vtugateTransactionId: vtugateEvidence.transactionId || null,
                  externalReference: vtugateEvidence.externalReference || null,
                  clientReference: vtugateEvidence.clientReference || t.providerRequestId || null,
                  providerMessage: vtugateEvidence.providerMessage || "",
                  observedAt,
                }
              : {
                  source: "SAVED_TRANSACTION_ONLY", outcome: "UNCONFIRMED",
                  savedProviderStatus: t.providerStatus || "UNKNOWN",
                  requestId: t.providerRequestId || null, observedAt,
                },
          },
        }], { session });
        await Notification.create([{
          userId: t.customerId, title: "Transaction refunded",
          message: `NGN ${amount.toFixed(2)} was returned to your wallet for ${t.reference}.`,
          type: "WALLET", category: "TRANSACTION", referenceId: refundId, referenceType: "TRANSACTION",
          reference, relatedStatus: "SUCCESSFUL", action: "TRANSACTION", dedupeKey: `manual-refund:${t._id}`,
        }], { session });
        result = { success: true, refund: serialize(audit.toObject()), walletBalance: closing, replayed: false };
      }, { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } });
      return result;
    } catch (error) {
      // Recover an acknowledged commit whose HTTP response was lost, or a
      // uniqueness race. Never turn an unknown commit outcome into another credit.
      const saved = await completed();
      if (saved) return saved;
      throw error;
    } finally {
      await session.endSession();
    }
  };
  return { refund };
};
module.exports = { createRefundService, detail, history, state, auditIdFor };
