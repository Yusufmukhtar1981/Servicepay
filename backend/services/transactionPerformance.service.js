"use strict";

const Transaction = require("../models/transaction.model");

const LAGOS_OFFSET_MS = 3600 * 1000; // Africa/Lagos (WAT, UTC+1)

function parseDateRange(query = {}) {
  const preset = String(query.preset || query.range || "7d").trim().toLowerCase();
  const now = new Date();
  const lagosNow = new Date(now.getTime() + LAGOS_OFFSET_MS);
  const startOfTodayUtc = new Date(
    Date.UTC(lagosNow.getUTCFullYear(), lagosNow.getUTCMonth(), lagosNow.getUTCDate()) -
      LAGOS_OFFSET_MS
  );

  if (preset === "today") {
    return { preset: "today", from: startOfTodayUtc, to: now };
  }
  if (preset === "yesterday") {
    const from = new Date(startOfTodayUtc.getTime() - 86400 * 1000);
    return { preset: "yesterday", from, to: new Date(startOfTodayUtc.getTime() - 1) };
  }
  if (preset === "30d") {
    return { preset: "30d", from: new Date(now.getTime() - 30 * 86400 * 1000), to: now };
  }
  if (preset === "custom" && query.startDate) {
    const from = new Date(`${String(query.startDate).trim()}T00:00:00.000+01:00`);
    const to = query.endDate
      ? new Date(`${String(query.endDate).trim()}T23:59:59.999+01:00`)
      : now;
    if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime())) {
      return { preset: "custom", from, to };
    }
  }
  return { preset: "7d", from: new Date(now.getTime() - 7 * 86400 * 1000), to: now };
}

const pct = (part, total) =>
  total > 0 ? Math.round((part / total) * 10000) / 100 : 0;

const roundMs = (val) =>
  val !== null && val !== undefined && Number.isFinite(Number(val))
    ? Math.round(Number(val))
    : null;

async function getTransactionPerformanceAnalytics(query = {}) {
  const { preset, from, to } = parseDateRange(query);
  const match = {
    createdAt: { $gte: from, $lte: to },
  };
  if (query.serviceType && String(query.serviceType).toUpperCase() !== "ALL") {
    match.serviceType = String(query.serviceType).trim().toUpperCase();
  }
  if (query.provider && String(query.provider).toUpperCase() !== "ALL") {
    match.provider = String(query.provider).trim();
  }

  // Prefer explicit server-measured processingMetrics.totalDurationMs; fall back
  // only when updatedAt > createdAt within a sane 10-minute window so historical
  // late reconciliations don't distort live processing averages.
  const durationExpr = {
    $cond: [
      { $ne: ["$processingMetrics.totalDurationMs", null] },
      "$processingMetrics.totalDurationMs",
      {
        $let: {
          vars: {
            diff: {
              $cond: [
                { $and: [{ $ne: ["$updatedAt", null] }, { $ne: ["$createdAt", null] }] },
                { $subtract: ["$updatedAt", "$createdAt"] },
                null,
              ],
            },
          },
          in: {
            $cond: [
              { $and: [{ $gt: ["$$diff", 0] }, { $lte: ["$$diff", 600000] }] },
              "$$diff",
              null,
            ],
          },
        },
      },
    ],
  };

  const [facetResult] = await Transaction.aggregate([
    { $match: match },
    {
      $project: {
        reference: 1,
        serviceType: { $ifNull: ["$serviceType", "UNKNOWN"] },
        provider: { $ifNull: ["$provider", "INTERNAL"] },
        status: { $ifNull: ["$status", "UNKNOWN"] },
        amount: { $ifNull: ["$amount", 0] },
        createdAt: 1,
        updatedAt: 1,
        completedAt: "$processingMetrics.completedAt",
        durationMs: durationExpr,
        providerMs: "$processingMetrics.providerDurationMs",
        isMeasured: { $ne: ["$processingMetrics.totalDurationMs", null] },
        dayKey: {
          $dateToString: {
            format: "%Y-%m-%d",
            date: "$createdAt",
            timezone: "Africa/Lagos",
          },
        },
        monthKey: {
          $dateToString: {
            format: "%Y-%m",
            date: "$createdAt",
            timezone: "Africa/Lagos",
          },
        },
      },
    },
    {
      $facet: {
        summary: [
          {
            $group: {
              _id: null,
              totalTransactions: { $sum: 1 },
              successfulCount: { $sum: { $cond: [{ $eq: ["$status", "SUCCESSFUL"] }, 1, 0] } },
              pendingCount: { $sum: { $cond: [{ $in: ["$status", ["PENDING", "PROCESSING"]] }, 1, 0] } },
              failedCount: { $sum: { $cond: [{ $in: ["$status", ["FAILED", "REFUNDED"]] }, 1, 0] } },
              measuredCount: { $sum: { $cond: ["$isMeasured", 1, 0] } },
              avgDurationMs: { $avg: "$durationMs" },
              minDurationMs: { $min: "$durationMs" },
              maxDurationMs: { $max: "$durationMs" },
              avgProviderMs: { $avg: "$providerMs" },
            },
          },
        ],
        byType: [
          {
            $group: {
              _id: "$serviceType",
              total: { $sum: 1 },
              successful: { $sum: { $cond: [{ $eq: ["$status", "SUCCESSFUL"] }, 1, 0] } },
              pending: { $sum: { $cond: [{ $in: ["$status", ["PENDING", "PROCESSING"]] }, 1, 0] } },
              failed: { $sum: { $cond: [{ $in: ["$status", ["FAILED", "REFUNDED"]] }, 1, 0] } },
              avgDurationMs: { $avg: "$durationMs" },
              minDurationMs: { $min: "$durationMs" },
              maxDurationMs: { $max: "$durationMs" },
              avgProviderMs: { $avg: "$providerMs" },
            },
          },
          { $sort: { total: -1 } },
        ],
        byProvider: [
          {
            $group: {
              _id: "$provider",
              total: { $sum: 1 },
              successful: { $sum: { $cond: [{ $eq: ["$status", "SUCCESSFUL"] }, 1, 0] } },
              pending: { $sum: { $cond: [{ $in: ["$status", ["PENDING", "PROCESSING"]] }, 1, 0] } },
              failed: { $sum: { $cond: [{ $in: ["$status", ["FAILED", "REFUNDED"]] }, 1, 0] } },
              avgDurationMs: { $avg: "$durationMs" },
              minDurationMs: { $min: "$durationMs" },
              maxDurationMs: { $max: "$durationMs" },
              avgProviderMs: { $avg: "$providerMs" },
            },
          },
          { $sort: { total: -1 } },
        ],
        dailyTrend: [
          {
            $group: {
              _id: "$dayKey",
              total: { $sum: 1 },
              successful: { $sum: { $cond: [{ $eq: ["$status", "SUCCESSFUL"] }, 1, 0] } },
              avgDurationMs: { $avg: "$durationMs" },
              avgProviderMs: { $avg: "$providerMs" },
            },
          },
          { $sort: { _id: -1 } },
          { $limit: 31 },
        ],
        monthlyTrend: [
          {
            $group: {
              _id: "$monthKey",
              total: { $sum: 1 },
              successful: { $sum: { $cond: [{ $eq: ["$status", "SUCCESSFUL"] }, 1, 0] } },
              avgDurationMs: { $avg: "$durationMs" },
              avgProviderMs: { $avg: "$providerMs" },
            },
          },
          { $sort: { _id: -1 } },
          { $limit: 12 },
        ],
        recentTransactions: [
          { $sort: { createdAt: -1 } },
          { $limit: 50 },
          {
            $project: {
              _id: 0,
              reference: 1,
              serviceType: 1,
              provider: 1,
              status: 1,
              amount: 1,
              createdAt: 1,
              completedAt: { $ifNull: ["$completedAt", "$updatedAt"] },
              processingDurationMs: "$durationMs",
              providerDurationMs: "$providerMs",
            },
          },
        ],
      },
    },
  ]);

  const rawSummary = facetResult?.summary?.[0] || {};
  const total = Number(rawSummary.totalTransactions || 0);
  const successful = Number(rawSummary.successfulCount || 0);
  const pending = Number(rawSummary.pendingCount || 0);
  const failed = Number(rawSummary.failedCount || 0);

  return {
    range: {
      preset,
      from: from.toISOString(),
      to: to.toISOString(),
      timezone: "Africa/Lagos",
    },
    summary: {
      totalTransactions: total,
      successfulCount: successful,
      pendingCount: pending,
      failedCount: failed,
      successRatePct: pct(successful, total),
      pendingRatePct: pct(pending, total),
      failedRatePct: pct(failed, total),
      measuredCount: Number(rawSummary.measuredCount || 0),
      averageProcessingMs: roundMs(rawSummary.avgDurationMs),
      fastestMs: roundMs(rawSummary.minDurationMs),
      slowestMs: roundMs(rawSummary.maxDurationMs),
      averageProviderMs: roundMs(rawSummary.avgProviderMs),
    },
    byType: (facetResult?.byType || []).map((r) => ({
      serviceType: r._id,
      total: r.total,
      successful: r.successful,
      pending: r.pending,
      failed: r.failed,
      successRatePct: pct(r.successful, r.total),
      averageProcessingMs: roundMs(r.avgDurationMs),
      fastestMs: roundMs(r.minDurationMs),
      slowestMs: roundMs(r.maxDurationMs),
      averageProviderMs: roundMs(r.avgProviderMs),
    })),
    byProvider: (facetResult?.byProvider || []).map((r) => ({
      provider: r._id,
      total: r.total,
      successful: r.successful,
      pending: r.pending,
      failed: r.failed,
      successRatePct: pct(r.successful, r.total),
      averageProcessingMs: roundMs(r.avgDurationMs),
      fastestMs: roundMs(r.minDurationMs),
      slowestMs: roundMs(r.maxDurationMs),
      averageProviderMs: roundMs(r.avgProviderMs),
    })),
    dailyTrend: (facetResult?.dailyTrend || []).map((r) => ({
      date: r._id,
      total: r.total,
      successful: r.successful,
      successRatePct: pct(r.successful, r.total),
      averageProcessingMs: roundMs(r.avgDurationMs),
      averageProviderMs: roundMs(r.avgProviderMs),
    })),
    monthlyTrend: (facetResult?.monthlyTrend || []).map((r) => ({
      month: r._id,
      total: r.total,
      successful: r.successful,
      successRatePct: pct(r.successful, r.total),
      averageProcessingMs: roundMs(r.avgDurationMs),
      averageProviderMs: roundMs(r.avgProviderMs),
    })),
    recentTransactions: (facetResult?.recentTransactions || []).map((t) => ({
      reference: t.reference || "",
      serviceType: t.serviceType || "",
      provider: t.provider || "INTERNAL",
      status: t.status || "",
      amount: Number(t.amount || 0),
      createdAt: t.createdAt,
      completedAt: t.completedAt,
      processingDurationMs: roundMs(t.processingDurationMs),
      providerDurationMs: roundMs(t.providerDurationMs),
    })),
  };
}

module.exports = {
  getTransactionPerformanceAnalytics,
  parseDateRange,
};
