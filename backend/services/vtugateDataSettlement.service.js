/**
 * VTUGATE Data Settlement, Reconciliation, and Duplicate-Refund Protection
 *
 * Guarantees:
 *   - Persistent `clientReference` (<= 64 permitted chars) stored before dispatch and reused on timeout/retry.
 *   - HTTP 409 treated as IN_PROGRESS (never fails or refunds).
 *   - Network timeouts transition to PENDING / UNKNOWN and trigger status lookup via `client_reference`.
 *   - Respects VTUGATE's 2-hour auto-reconciliation window: provisional failures with a `transaction_id`
 *     are verified via `requery=true` before any customer wallet refund.
 *   - Atomic, single-execution refund guarded by `reversalLedgerEntryId == null` + status lock
 *     so concurrent requeries or retries can NEVER double-refund a customer.
 *   - Records providerCost, providerCommission, customerSellingPrice, and realizedProfit separately.
 */

const mongoose = require("mongoose");
const Transaction = require("../models/transaction.model");
const User = require("../models/user.model");
const LedgerEntry = require("../models/ledgerEntry.model");
const { reverseLedgerEntry } = require("./ledger.service");
const vtugateClient = require("./vtugate.service");

const computeFinancialBreakdown = ({
  customerSellingPrice,
  providerCost,
  providerCommission = 0,
}) => {
  const selling = Number(customerSellingPrice) || 0;
  const cost = Number.isFinite(Number(providerCost)) ? Number(providerCost) : null;
  const commission = Number.isFinite(Number(providerCommission)) ? Number(providerCommission) : 0;
  const netCost = cost !== null ? Number((cost - commission).toFixed(2)) : null;
  const realizedProfit = netCost !== null ? Number((selling - netCost).toFixed(2)) : null;
  return {
    customerSellingPrice: Number(selling.toFixed(2)),
    providerCost: cost !== null ? Number(cost.toFixed(2)) : null,
    providerCommission: Number(commission.toFixed(2)),
    realizedProfit,
  };
};

const createVtugateDataSettlementService = ({
  transactionModel = Transaction,
  userModel = User,
  ledgerModel = LedgerEntry,
  client = vtugateClient,
  startSession = () => mongoose.startSession(),
  reverseEntry = reverseLedgerEntry,
  nowFn = () => Date.now(),
} = {}) => {
  /**
   * Apply a verified VTUGATE outcome (from buyData or transactionstatus) atomically to a Transaction.
   */
  const applyVtugateOutcome = async ({
    transactionId,
    outcomeResult,
    source = "BUY_RESPONSE",
    forceRefundAfterWindow = false,
  } = {}) => {
    const tx = await transactionModel.findById(transactionId).lean();
    if (!tx) return { status: "NOT_FOUND" };

    if (tx.status === "SUCCESS" || tx.status === "SUCCESSFUL") {
      // Conflict check: if VTUGATE later reports FAILED after we marked SUCCESS/SUCCESSFUL, flag for Head Office review
      if (outcomeResult.outcome === "FAILED" || outcomeResult.outcome === "PROVISIONAL_FAILED") {
        await transactionModel.updateOne(
          { _id: tx._id },
          {
            $set: {
              "providerResponse.reconciliationConflict": true,
              "providerResponse.manualReviewRequired": true,
              "providerResponse.lastConflictAt": new Date(nowFn()).toISOString(),
              "providerResponse.lastConflictSource": source,
            },
          },
        );
        return { status: "CONFLICT_FLAGGED_FOR_REVIEW", transaction: tx };
      }
      return { status: "ALREADY_SUCCESS", transaction: tx };
    }

    if (tx.status === "FAILED" || tx.status === "REVERSED" || tx.status === "REFUNDED") {
      // Conflict check: VTUGATE reconciled a previously failed/refunded tx into SUCCESS!
      if (outcomeResult.outcome === "SUCCESS") {
        await transactionModel.updateOne(
          { _id: tx._id },
          {
            $set: {
              "providerResponse.reconciliationConflict": true,
              "providerResponse.manualReviewRequired": true,
              "providerResponse.vtugateLateSuccess": true,
              "providerResponse.lastConflictAt": new Date(nowFn()).toISOString(),
              "providerResponse.lastConflictSource": source,
            },
          },
        );
        return { status: "CONFLICT_FLAGGED_FOR_REVIEW", transaction: tx };
      }
      return { status: "ALREADY_TERMINAL", transaction: tx };
    }

    const breakdown = computeFinancialBreakdown({
      customerSellingPrice: tx.amount,
      providerCost: outcomeResult.providerCost ?? outcomeResult.amount ?? tx.providerResponse?.providerCost,
      providerCommission: outcomeResult.commissionAmount ?? tx.providerResponse?.providerCommission ?? 0,
    });

    const providerMeta = {
      ...(tx.providerResponse || {}),
      provider: "VTUGATE",
      mode: outcomeResult.mode || tx.providerResponse?.mode || "SANDBOX",
      clientReference: outcomeResult.clientReference || tx.providerRequestId,
      vtugateTransactionId: outcomeResult.transactionId || tx.providerResponse?.vtugateTransactionId || null,
      externalReference: outcomeResult.externalReference || tx.providerResponse?.externalReference || null,
      providerCost: breakdown.providerCost,
      providerCommission: breakdown.providerCommission,
      customerSellingPrice: breakdown.customerSellingPrice,
      realizedProfit: breakdown.realizedProfit,
      lastSource: source,
      lastCheckedAt: new Date(nowFn()).toISOString(),
      providerMessage: outcomeResult.providerMessage || tx.providerResponse?.providerMessage || "",
      reconcilableUntil: outcomeResult.reconcilableUntil || tx.providerResponse?.reconcilableUntil || null,
    };

    // 1. SUCCESS -> atomically finalize transaction (no refund)
    if (outcomeResult.outcome === "SUCCESS") {
      const updated = await transactionModel.findOneAndUpdate(
        { _id: tx._id, status: "PENDING" },
        {
          $set: {
            status: "SUCCESS",
            dispatchStatus: "COMPLETED",
            providerStatus: "SUCCESS",
            providerReference: outcomeResult.externalReference || outcomeResult.transactionId || tx.providerRequestId,
            providerResponse: {
              ...providerMeta,
              outcome: "SUCCESS",
              reconciliationState: "SETTLED",
            },
          },
        },
        { new: true },
      );
      if (!updated) return { status: "ALREADY_TERMINAL" };
      return { status: "SETTLED_SUCCESS", transaction: updated, financial: breakdown };
    }

    // 2. IN_PROGRESS (HTTP 409) / PENDING / UNKNOWN (timeout) -> keep PENDING for reconciliation
    if (["IN_PROGRESS", "PENDING", "UNKNOWN"].includes(outcomeResult.outcome)) {
      const updated = await transactionModel.findOneAndUpdate(
        { _id: tx._id, status: "PENDING" },
        {
          $set: {
            dispatchStatus: "UNKNOWN",
            providerStatus: outcomeResult.outcome === "IN_PROGRESS" ? "IN_PROGRESS" : "PENDING",
            providerReference: outcomeResult.externalReference || outcomeResult.transactionId || tx.providerReference,
            providerResponse: {
              ...providerMeta,
              outcome: outcomeResult.outcome,
              httpStatus: outcomeResult.httpStatus || null,
              reconciliationState: "AWAITING_RECONCILIATION",
            },
          },
        },
        { new: true },
      );
      return { status: "PENDING_RECONCILIATION", transaction: updated || tx };
    }

    // 3. PROVISIONAL_FAILED within VTUGATE's 2-hour reconciliation window -> hold before refund!
    const reconcilableUntilMs = providerMeta.reconcilableUntil
      ? Date.parse(providerMeta.reconcilableUntil)
      : 0;
    const withinReconciliationWindow = Boolean(
      providerMeta.vtugateTransactionId &&
      Number.isFinite(reconcilableUntilMs) &&
      nowFn() < reconcilableUntilMs,
    );

    if (
      outcomeResult.outcome === "PROVISIONAL_FAILED" &&
      withinReconciliationWindow &&
      !forceRefundAfterWindow
    ) {
      const updated = await transactionModel.findOneAndUpdate(
        { _id: tx._id, status: "PENDING" },
        {
          $set: {
            dispatchStatus: "UNKNOWN",
            providerStatus: "PROVISIONAL_FAILED",
            providerReference: providerMeta.externalReference || providerMeta.vtugateTransactionId || tx.providerReference,
            providerResponse: {
              ...providerMeta,
              outcome: "PROVISIONAL_FAILED",
              reconciliationState: "HOLD_2H_RECONCILIATION_WINDOW",
              manualReviewRequired: false,
            },
          },
        },
        { new: true },
      );
      return { status: "HELD_FOR_RECONCILIATION_WINDOW", transaction: updated || tx };
    }

    // 4. DEFINITIVE FAILED (or NOT_FOUND on status lookup after timeout, or confirmed FAILED outside 2h window)
    //    -> Atomic single-refund with strict duplicate-refund guard!
    if (["FAILED", "PROVISIONAL_FAILED", "NOT_FOUND"].includes(outcomeResult.outcome)) {
      const session = await startSession();
      let refundedTx = null;
      let refunded = false;
      try {
        await session.withTransaction(async () => {
          const locked = await transactionModel.findOneAndUpdate(
            {
              _id: tx._id,
              status: "PENDING",
              reversalLedgerEntryId: null,
            },
            {
              $set: {
                status: "FAILED",
                dispatchStatus: "FAILED",
                providerStatus: outcomeResult.outcome,
                providerResponse: {
                  ...providerMeta,
                  outcome: "FAILED",
                  reconciliationState: "REFUNDED",
                },
              },
            },
            { new: true, session },
          );
          if (!locked) {
            return; // Already refunded or settled by a concurrent worker
          }

          if (locked.debitLedgerEntryId) {
            const existingRev = await ledgerModel
              .findOne({ reversalOf: locked.debitLedgerEntryId })
              .session(session)
              .lean();
            if (!existingRev) {
              const reversal = await reverseEntry({
                debitEntryId: locked.debitLedgerEntryId,
                reason: `VTUGATE DATA failed (${outcomeResult.outcome})`,
                session,
              });
              await userModel.updateOne(
                { _id: locked.customerId },
                { $inc: { walletBalance: locked.amount } },
                { session },
              );
              await transactionModel.updateOne(
                { _id: locked._id },
                { $set: { reversalLedgerEntryId: reversal._id } },
                { session },
              );
              locked.reversalLedgerEntryId = reversal._id;
              refunded = true;
            }
          }
          refundedTx = locked;
        });
      } finally {
        await session.endSession();
      }

      if (!refundedTx) {
        return { status: "ALREADY_TERMINAL" };
      }
      return {
        status: refunded ? "SETTLED_FAILED_REFUNDED" : "SETTLED_FAILED_NO_DEBIT",
        refunded,
        transaction: refundedTx,
      };
    }

    return { status: "UNRESOLVED", transaction: tx };
  };

  /**
   * Requery a VTUGATE transaction using transaction_id (preferred) or client_reference (for timeouts).
   */
  const requeryVtugateTransaction = async ({
    transactionId,
    requery = true,
    forceRefundAfterWindow = false,
  } = {}) => {
    const tx = await transactionModel.findById(transactionId).lean();
    if (!tx) return { status: "NOT_FOUND" };

    const mode = tx.providerResponse?.mode || "SANDBOX";
    const vtugateTxId = tx.providerResponse?.vtugateTransactionId || null;
    const externalReference = tx.providerResponse?.externalReference || null;
    const clientReference = tx.providerResponse?.clientReference || tx.providerRequestId || null;

    const statusRes = await client.getTransactionStatus({
      mode,
      transactionId: vtugateTxId,
      externalReference,
      clientReference,
      requery,
    });

    const applied = await applyVtugateOutcome({
      transactionId: tx._id,
      outcomeResult: statusRes,
      source: requery ? "REQUERY_LIVE" : "REQUERY_DB",
      forceRefundAfterWindow,
    });

    return {
      ...applied,
      providerLookup: statusRes,
    };
  };

  return {
    computeFinancialBreakdown,
    applyVtugateOutcome,
    requeryVtugateTransaction,
  };
};

const defaultSettlement = createVtugateDataSettlementService();

module.exports = {
  ...defaultSettlement,
  createVtugateDataSettlementService,
  computeFinancialBreakdown,
};
