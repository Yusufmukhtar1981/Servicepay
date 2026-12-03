"use strict";
const Transaction = require("../models/transaction.model");
const { Event } = require("../models/profitSharing.models");
const ERROR_CODES = [
  "LEGACY_COMMISSION_COST_UNVERIFIED", "LEGACY_COMMISSION_SETTING_MISSING",
  "LEGACY_COMMISSION_RULE_CHANGED_REVIEW", "LEGACY_COMMISSION_HIERARCHY_UNVERIFIED",
  "LEGACY_COMMISSION_PLAN_UNAVAILABLE", "LEGACY_COMMISSION_REVERSAL_REVIEW",
  "LEGACY_COMMISSION_REVERSAL_FUNDS_UNAVAILABLE", "COMMISSION_SOURCE_NOT_SUCCESSFUL",
  "EXISTING_DATA_COMMISSION_UNVERIFIED", "DATA_COMMISSION_BENEFICIARY_NOT_FOUND",
  "DATA_COMMISSION_CUSTOMER_NOT_FOUND", "DATA_COMMISSION_LEASE_LOST",
  "DATA_COMMISSION_COMPLETION_NOT_PERSISTED", "DATA_COMMISSION_ERROR",
  "DATA_COMMISSION_INVALID_PROVIDER_COST", "DATA_COMMISSION_NO_PROFIT_REVIEW",
  "DATA_COMMISSION_BUDGET_EXCEEDS_MARGIN", "DATA_COMMISSION_INVALID_RULE",
  "DATA_COMMISSION_HISTORICAL_RULE_UNVERIFIED", "DATA_COMMISSION_HIERARCHY_UNVERIFIED",
  "DATA_COMMISSION_SUPPLIER_COST_UNVERIFIED", "DATA_COMMISSION_DUPLICATE_UNVERIFIED",
  "AIRTIME_COMMISSION_INVALID_PROVIDER_COST", "AIRTIME_COMMISSION_SETTING_MISSING",
  "AIRTIME_COMMISSION_SETTING_INVALID", "AIRTIME_COMMISSION_EXCEEDS_PROFIT",
  "AIRTIME_COMMISSION_RECORD_ALREADY_EXISTS", "AIRTIME_COMMISSION_SETTLEMENT_RETRYABLE",
  "AIRTIME_COMMISSION_RULE_CHANGED_REVIEW",
];
const run = (model, pipeline) => model.aggregate(pipeline)
  .option({ maxTimeMS: 5000, allowDiskUse: false });
const asDate = value => ({ $convert: { input: value, to: "date", onError: null, onNull: null } });
function queuePipeline(start, now) {
  const data = "$providerResponse.dataSuccessEffects.commission";
  const airtime = "$providerResponse.airtimeCommissionRecovery";
  return [
    { $match: { createdAt: { $gte: start, $lte: now }, serviceType: { $in: ["DATA", "AIRTIME", "EXAM_PIN"] },
      $or: [{ "providerResponse.dataSuccessEffects.commission.key": { $type: "string" } },
        { "providerResponse.airtimeCommissionRecovery.status": { $type: "string" } }] } },
    { $project: { sourceStatus: "$status", createdAt: 1,
      effect: { $cond: [{ $eq: [{ $type: `${data}.key` }, "string"] }, data, airtime] } } },
    { $project: { createdAt: 1,
      state: { $switch: { branches: [
        { case: { $in: ["$effect.status", ["PENDING"]] }, then: "PENDING" },
        { case: { $in: ["$effect.status", ["RUNNING", "PROCESSING"]] }, then: "PROCESSING" },
        { case: { $in: ["$effect.status", ["COMPLETE", "COMPLETED"]] }, then: "COMPLETED" },
      ], default: "FAILED" } },
      completedAt: asDate("$effect.completedAt"),
      reversalPending: { $and: [{ $in: ["$sourceStatus", ["REFUNDED", "FAILED", "REVERSED"]] },
        { $eq: ["$effect.origin", "LEGACY_ASYNC_V1"] },
        { $ne: ["$effect.custody", "PROFIT_SHARING"] },
        { $ne: [{ $ifNull: ["$effect.completedAt", null] }, null] },
        { $eq: [{ $ifNull: ["$effect.reversalCompletedAt", null] }, null] }] },
      error: { $cond: [{ $in: ["$effect.lastErrorCode", ERROR_CODES] }, "$effect.lastErrorCode",
        { $cond: [{ $in: [{ $ifNull: ["$effect.lastErrorCode", ""] }, ["", null]] }, "", "COMMISSION_RETRY_REQUIRED"] }] },
    } },
    { $group: { _id: { state: "$state", error: "$error" }, count: { $sum: 1 },
      oldestAt: { $min: "$createdAt" }, lastProcessedAt: { $max: "$completedAt" },
      reversalPending: { $sum: { $cond: ["$reversalPending", 1, 0] } } } },
  ];
}
async function companyPending(start, now, eventModel) {
  const [result] = await run(eventModel, [
    { $match: { kind: "BLOCKED", "data.scope": "COMPANY", createdAt: { $gte: start, $lte: now } } },
    { $lookup: { from: eventModel.collection.name, localField: "data.accrualId", foreignField: "_id", as: "settled" } },
    { $match: { "settled.0": { $exists: false } } },
    { $lookup: { from: eventModel.collection.name, localField: "data.noProfitId", foreignField: "_id", as: "zeroProfit" } },
    { $match: { "zeroProfit.0": { $exists: false } } },
    { $lookup: { from: Transaction.collection.name, localField: "transaction", foreignField: "_id", as: "source" } },
    { $match: { "source.status": "SUCCESSFUL" } },
    { $group: { _id: "$transaction" } }, { $count: "count" },
  ]);
  return result?.count || 0;
}
async function commissionQueueSnapshot({ start, now = new Date(), transactionModel = Transaction, eventModel = Event }) {
  const [jobs, company] = await Promise.allSettled([
    run(transactionModel, queuePipeline(start, now)), companyPending(start, now, eventModel),
  ]);
  if (jobs.status !== "fulfilled") return { available: false, status: "UNAVAILABLE",
    windowStart: start.toISOString(), errorCode: "COMMISSION_MONITOR_UNAVAILABLE" };
  const result = { available: true, windowStart: start.toISOString(), asOf: now.toISOString(),
    pending: 0, processing: 0, completed: 0, failed: 0, reversalPending: 0,
    lastProcessedAt: null, recentErrors: [], companyVerificationPending:
      company.status === "fulfilled" ? company.value : null };
  const errors = new Map();
  for (const row of jobs.value) {
    result[row._id.state.toLowerCase()] += row.count;
    result.reversalPending += row.reversalPending;
    if (row.lastProcessedAt && (!result.lastProcessedAt || +row.lastProcessedAt > +new Date(result.lastProcessedAt)))
      result.lastProcessedAt = new Date(row.lastProcessedAt).toISOString();
    if (row._id.error) errors.set(row._id.error, (errors.get(row._id.error) || 0) + row.count);
  }
  result.recentErrors = [...errors].map(([code, count]) => ({ code, count })).slice(0, 8);
  result.status = result.failed || result.reversalPending || errors.size ? "ATTENTION_REQUIRED"
    : result.processing ? "PROCESSING" : result.pending ? "WAITING" : "NO_BACKLOG";
  result.meaning = "Processing jobs only; completed jobs are not proof of paid or withdrawn commission.";
  return result;
}
module.exports = { commissionQueueSnapshot, queuePipeline };
