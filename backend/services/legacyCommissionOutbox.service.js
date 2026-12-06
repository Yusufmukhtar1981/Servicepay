"use strict";
// Reuses DATA's existing transaction-document outbox, leases and atomic
// record+wallet settlement. No second queue collection or provider transport.
const mongoose = require("mongoose");
const commissionControl = require("../config/commissionControl");
const Transaction = require("../models/transaction.model");
const Commission = require("../models/commission.model");
const User = require("../models/user.model");
const { getProductCommissionSetting, distributeCommission } = require("./commission.service");
const { createTelecomAbodeDataCommissionRecoveryService } =
  require("./telecomAbodeDataCommissionRecovery.service");

const PATH = "providerResponse.dataSuccessEffects.commission";
const ORIGIN = "LEGACY_ASYNC_V1";
const AIRTIME_PATH = "providerResponse.airtimeCommissionRecovery";
const reversalScope = (now = new Date()) => ({ $or: [
  { [`${PATH}.origin`]: ORIGIN, [`${PATH}.reversalCompletedAt`]: null,
    [`${PATH}.reversalAttempts`]: { $not: { $gte: 20 } },
    $or: [{ [`${PATH}.reversalNextAttemptAt`]: null }, { [`${PATH}.reversalNextAttemptAt`]: { $lte: now } }] },
  { [`${AIRTIME_PATH}.origin`]: ORIGIN, [`${AIRTIME_PATH}.reversalCompletedAt`]: null,
    [`${AIRTIME_PATH}.reversalAttempts`]: { $not: { $gte: 20 } },
    $or: [{ [`${AIRTIME_PATH}.reversalNextAttemptAt`]: null }, { [`${AIRTIME_PATH}.reversalNextAttemptAt`]: { $lte: now } }] },
] });
const effectOf = tx => tx.providerResponse?.airtimeCommissionRecovery?.origin === ORIGIN
  ? { path: AIRTIME_PATH, effect: tx.providerResponse.airtimeCommissionRecovery, completed: "COMPLETE" }
  : { path: PATH, effect: tx.providerResponse.dataSuccessEffects.commission, completed: "COMPLETED" };
const reversedSource = () => ({ $or: [
  { status: { $in: ["FAILED", "REFUNDED", "REVERSED"] } },
  { reversalLedgerEntryId: { $type: "objectId" } },
  { dispatchStatus: { $in: ["REFUNDED", "REVERSED"] } },
] });
const buildReversalQuery = (path, now = new Date()) => {
  const position = [PATH, AIRTIME_PATH].indexOf(path);
  if (position < 0) throw Error("Unsupported commission outbox path");
  return { $and: [reversalScope(now).$or[position], reversedSource()] };
};
const error = code => Object.assign(new Error(code), { code });
const money = value => {
  if (!["number", "string"].includes(typeof value) ||
      !/^\d+(?:\.\d{1,2})?$/.test(String(value)) || !Number.isFinite(Number(value))) return null;
  const minor = Math.round(Number(value) * 100);
  return Number.isSafeInteger(minor) ? minor / 100 : null;
};
// Only an explicit supplier debit/amount-charged field is a cost. Never use
// "amount", sale price, catalogue price or a fabricated zero fee.
function invoiceCost(response) {
  if (!response || typeof response !== "object") return null;
  const entries = Object.entries(response);
  const found = entries.find(([key]) => key.toLowerCase() === "amountcharged");
  const cost = found ? money(found[1]) : null;
  return cost > 0 ? cost : null;
}
function makeLegacyCommissionIntent({ transaction, customer, productCode,
  verifiedProviderCost = null, now = new Date() }) {
  if (!commissionControl.enabled()) return null;
  return { key: `${transaction.serviceType}:${transaction.reference}:COMMISSION`,
    origin: ORIGIN, status: "PENDING", attempts: 0, createdAt: now,
    nextAttemptAt: now, leaseId: "", leaseUntil: null, lastErrorCode: "",
    productCode: String(productCode).trim().toUpperCase(),
    providerCost: money(verifiedProviderCost),
    hierarchy: { customerId: transaction.customerId || customer._id,
      agentId: transaction.agentId || null, stateManagerId: transaction.stateManagerId || null,
      zonalManagerId: transaction.zonalManagerId || null } };
}
async function buildLegacyCommissionRecords({ transaction, session }) {
  if (!commissionControl.enabled()) return { records: [], disabled: true };
  // Ownership, including the rule version effective at purchase, remains with
  // the existing company engine; never pay both accounting systems.
  if (transaction.providerResponse?.profitSharingAdmissionId === String(transaction._id) ||
      await require("./profitSharing.company").ownsTransaction(transaction, session)) {
    return { records: [], custody: "PROFIT_SHARING" };
  }
  const intent = transaction.providerResponse?.dataSuccessEffects?.commission;
  const cost = money(intent?.providerCost);
  if (cost === null || cost <= 0 || cost > Number(transaction.amount))
    throw error("LEGACY_COMMISSION_COST_UNVERIFIED");
  const setting = await getProductCommissionSetting({ serviceType: transaction.serviceType,
    productCode: intent.productCode, session });
  if (!setting) throw error("LEGACY_COMMISSION_SETTING_MISSING");
  // Legacy product rules have no immutable version history. Never silently
  // apply a newer rate to a delayed transaction.
  if (!setting.updatedAt || +new Date(setting.updatedAt) > +new Date(intent.createdAt))
    throw error("LEGACY_COMMISSION_RULE_CHANGED_REVIEW");
  const hierarchy = intent.hierarchy;
  if (!hierarchy || String(hierarchy.customerId) !== String(transaction.customerId) ||
      hierarchy.agentId && (!hierarchy.stateManagerId || !hierarchy.zonalManagerId) ||
      hierarchy.stateManagerId && !hierarchy.zonalManagerId)
    throw error("LEGACY_COMMISSION_HIERARCHY_UNVERIFIED");
  const result = await distributeCommission({ transaction, session, planOnly: true, settingSnapshot: setting,
    customer: { _id: transaction.customerId, ...hierarchy, hierarchyFrozen: true },
    serviceType: transaction.serviceType, productCode: intent.productCode,
    providerCost: cost, netProfit: Math.round((Number(transaction.amount) - cost) * 100) / 100,
    metadata: { commissionOutboxKey: intent.key, commissionOutboxOrigin: ORIGIN },
    description: `${transaction.serviceType} purchase commission` });
  if (!result.success && Number(transaction.amount) > cost)
    throw error("LEGACY_COMMISSION_PLAN_UNAVAILABLE");
  return { records: result.records || [] };
}
function createLegacyCommissionWorker({ transactionModel = Transaction, commissionModel = Commission,
  userModel = User, startSession = () => mongoose.startSession(),
  buildCommissionRecords = buildLegacyCommissionRecords, batchSize = 5, now = () => new Date(),
  afterCommissionRecord } = {}) {
  const service = createTelecomAbodeDataCommissionRecoveryService({
    transactionModel, commissionModel, userModel, startSession, buildCommissionRecords,
    afterCommissionRecord, now, processingState: "PROCESSING", blockedState: "FAILED",
    maxAttempts: 20, queryMaxTimeMS: 5000, trackOutcome: true,
    sourceFilter: { provider: "CLUBKONNECT", serviceType: { $in: ["DATA", "EXAM_PIN"] },
      [`${PATH}.origin`]: ORIGIN, reversalLedgerEntryId: null,
      dispatchStatus: { $nin: ["REFUNDED", "REVERSED"] } },
    creditBeneficiary: ({ record, session }) => userModel.findOneAndUpdate({
      _id: record.beneficiaryId, role: record.beneficiaryRole, isDeleted: { $ne: true },
    }, { $inc: { walletBalance: Number(record.commissionAmount),
      commissionBalance: Number(record.commissionAmount) } },
    { new: true, runValidators: true, session }),
  });
  async function reverse(transactionId) {
    const session = await startSession();
    try {
      let result = { status: "NOT_ELIGIBLE" };
      await session.withTransaction(async () => {
        result = { status: "NOT_ELIGIBLE" };
        const tx = await transactionModel.findOne({ _id: transactionId,
          $and: [reversalScope(now()), reversedSource()] }).session(session).lean();
        if (!tx) return;
        const { effect, path, completed } = effectOf(tx);
        const rows = await commissionModel.find({ transactionId: tx._id,
          "metadata.commissionOutboxKey": effect.key,
          "metadata.commissionOutboxOrigin": ORIGIN }).session(session).lean();
        for (const row of rows) {
          if (!["AVAILABLE", "REVERSED"].includes(row.status) || !effect.completedAt)
            throw error("LEGACY_COMMISSION_REVERSAL_REVIEW");
          if (row.beneficiaryId && Number(row.commissionAmount) > 0) {
            const amount = Number(row.commissionAmount);
            const user = await userModel.findOneAndUpdate({ _id: row.beneficiaryId,
              role: row.beneficiaryRole, walletBalance: { $gte: amount },
              commissionBalance: { $gte: amount } },
            { $inc: { walletBalance: -amount, commissionBalance: -amount } },
            { session, new: true });
            if (!user) throw error("LEGACY_COMMISSION_REVERSAL_FUNDS_UNAVAILABLE");
          }
          await commissionModel.updateOne({ _id: row._id }, { $set: { status: "REVERSED",
            reversedAt: now(), "metadata.atomicOutboxReversalAt": now(),
            "metadata.reversalReason": "SOURCE_TRANSACTION_REFUNDED_OR_FAILED" } }, { session });
        }
        await transactionModel.updateOne({ _id: tx._id }, { $set: {
          [`${path}.reversalCompletedAt`]: now(),
          [`${path}.status`]: rows.length ? completed : "FAILED",
          [`${path}.lastErrorCode`]: rows.length ? "" : "COMMISSION_SOURCE_NOT_SUCCESSFUL",
        } }, { session });
        result = { status: rows.length ? "REVERSED" : "CANCELLED", reversed: rows.length };
      });
      return result;
    } finally { await session.endSession(); }
  }
  let running = false;
  const health = { lastStartedAt: null, lastCompletedAt: null, lastErrorCode: null };
  async function runBatch() {
    if (running) return { status: "BUSY" };
    running = true; health.lastStartedAt = now();
    try {
      const outcomes = commissionControl.enabled()
        ? await service.processPendingTelecomAbodeDataCommissions(batchSize) : [];
      const refunds = (await Promise.all([PATH, AIRTIME_PATH].map(path =>
        transactionModel.find(buildReversalQuery(path, now()))
          .hint(path === PATH ? "commission_legacy_reversal_due_v1" : "commission_airtime_reversal_due_v1")
          .sort({ createdAt: 1, _id: 1 }).limit(batchSize).maxTimeMS(5000)
          .select(`_id createdAt ${PATH} ${AIRTIME_PATH}`).lean())))
        .flat().sort((a, b) => +a.createdAt - +b.createdAt || String(a._id).localeCompare(String(b._id)))
        .slice(0, batchSize);
      for (const row of refunds) {
        try { outcomes.push(await reverse(row._id)); }
        catch (e) {
          // Never take arbitrary funds or touch the customer's wallet to cover
          // a withdrawn/unavailable beneficiary commission. Keep an audit hold.
          const { path } = effectOf(row);
          await transactionModel.updateOne({ _id: row._id, [`${path}.reversalCompletedAt`]: null },
            { $set: { [`${path}.status`]: "FAILED",
              [`${path}.reversalNextAttemptAt`]: new Date(+now() + 60000),
              [`${path}.lastErrorCode`]: /^[A-Z0-9_]+$/.test(e.code || "")
                ? e.code : "LEGACY_COMMISSION_REVERSAL_REVIEW" },
            $inc: { [`${path}.reversalAttempts`]: 1 } });
        }
      }
      health.lastCompletedAt = now(); health.lastErrorCode = null;
      return { status: "PROCESSED", outcomes };
    } catch (_e) {
      health.lastErrorCode = "LEGACY_COMMISSION_WORKER_UNAVAILABLE";
      return { status: "FAILED", code: health.lastErrorCode };
    } finally { running = false; }
  }
  return { runBatch, reverse, health, process: service.processTelecomAbodeDataCommissionEffect };
}
let worker, timer;
function startLegacyCommissionWorker() {
  if (timer) return timer;
  worker = createLegacyCommissionWorker();
  // No immediate startup accounting write and no maintenance of historical
  // transactions. Only new, explicitly marked intents are eligible.
  timer = setInterval(() => void worker.runBatch(), 5000);
  timer.unref?.();
  return timer;
}
module.exports = { ORIGIN, PATH, invoiceCost, makeLegacyCommissionIntent, buildReversalQuery,
  buildLegacyCommissionRecords, createLegacyCommissionWorker, startLegacyCommissionWorker,
  getLegacyCommissionWorkerHealth: () => worker?.health || null };
