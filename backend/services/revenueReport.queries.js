const Transaction = require("../models/transaction.model");
const Audit = require("../models/adminAuditLog.model");
const p = require("./revenueReport.pipeline");
const fail = message => Object.assign(new Error(message), { statusCode: 400 });
const execute = pipeline => Transaction.aggregate(pipeline).allowDiskUse(true).option({ maxTimeMS: 25000 });
function pagination(query = {}) {
  const page = Number(query.page || 1), limit = Number(query.limit || 25);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100 ||
    !Number.isSafeInteger((page - 1) * limit)) throw fail("Invalid pagination.");
  return { page, limit, skip: (page - 1) * limit };
}
function periods(now = new Date()) {
  const today = new Date(now.getTime() + 3600000).toISOString().slice(0, 10);
  const midnight = new Date(today + "T00:00:00+01:00");
  const week = new Date(midnight.getTime() - ((new Date(today + "T12:00:00Z").getUTCDay() + 6) % 7) * 86400000);
  return { today: midnight, yesterday: new Date(midnight - 86400000), week,
    month: new Date(today.slice(0, 7) + "-01T00:00:00+01:00"),
    until: new Date(+midnight + 86400000) };
}
function periodGroup(bounds) {
  const group = { _id: null };
  for (const key of ["today", "yesterday", "week", "month"]) {
    const active = { $and: [{ $gte: ["$createdAt", bounds[key]] },
      { $lt: ["$createdAt", key === "yesterday" ? bounds.today : bounds.until] }] };
    for (const [suffix, condition, amount] of [
      ["Revenue", { $ne: ["$_company", null] }, "$_company"],
      ["Known", { $ne: ["$_company", null] }, 1],
      ["Confirmed", "$confirmed", 1],
      ["Unverified", { $and: [{ $in: ["$status", ["SUCCESS", "SUCCESSFUL"]] }, { $not: ["$confirmed"] }] }, 1],
    ]) group[key + suffix] = { $sum: { $cond: [{ $and: [active, condition] }, amount, 0] } };
  }
  return { $group: group };
}
function create({ filters, sourceFilter, ledgerPipeline, syncStatus }) {
  async function transactions(query = {}) {
    const f = filters(query), pg = pagination(query);
    const selection = p.base(sourceFilter(f), f.q);
    selection.splice(1, 0, { $sort: { createdAt: -1, _id: -1 } });
    const [result] = await execute([...selection, { $facet: {
      count: [{ $count: "total" }],
      items: [{ $skip: pg.skip }, { $limit: pg.limit },
        ...(!f.q ? p.names() : []), ...p.accounting(), p.rowProjection()],
    } }]);
    const total = result?.count[0]?.total || 0;
    return { items: result?.items || [], page: pg.page, limit: pg.limit, total, pages: Math.ceil(total / pg.limit) };
  }
  async function summary(query = {}) {
    const f = filters(query), bounds = periods(), match = sourceFilter(f);
    const facets = {
      totals: [p.group()], services: [p.group("$serviceType")],
      statuses: [{ $group: { _id: "$status", count: { $sum: 1 } } }],
      trend: [p.group({ $dateToString: { date: "$createdAt", format: "%Y-%m", timezone: "Africa/Lagos" } }),
        { $sort: { _id: -1 } }, { $limit: 24 }],
    };
    if (!f.from && !f.to) facets.periods = [periodGroup(bounds)];
    const periodMatch = sourceFilter({ ...f, from: "", to: "" });
    periodMatch.createdAt = { $gte: new Date(Math.min(+bounds.month, +bounds.week, +bounds.yesterday)), $lt: bounds.until };
    const [[selected], periodResult, postedResult] = await Promise.all([
      execute([...p.base(match, f.q), ...p.accounting(), { $facet: facets }]),
      f.from || f.to ? execute([...p.base(periodMatch, f.q), ...p.accounting(), periodGroup(bounds)]) : [],
      Audit.aggregate(ledgerPipeline()).allowDiskUse(true).option({ maxTimeMS: 25000 }),
    ]);
    const selectedTotals = p.totals(selected?.totals[0]);
    const periodRow = (f.from || f.to ? periodResult : selected?.periods)?.[0] || {};
    const periodValues = {}, periodCoverage = {};
    for (const key of ["today", "yesterday", "week", "month"]) {
      const confirmed = periodRow[key + "Confirmed"] || 0, known = periodRow[key + "Known"] || 0;
      periodValues[key] = confirmed && !known ? null : (periodRow[key + "Revenue"] || 0) / 100;
      periodCoverage[key] = { complete: confirmed === known && !periodRow[key + "Unverified"],
        confirmedTransactions: confirmed, knownRevenueTransactions: known };
    }
    const posted = postedResult[0] || { grossRevenue: 0, netProfit: 0, entries: 0, active: 0, costed: 0 };
    const byService = new Map((selected?.services || []).map(r => [r._id, p.totals(r)]));
    const statuses = Object.fromEntries((selected?.statuses || []).map(r => [r._id || "UNKNOWN", r.count]));
    return { totals: selectedTotals, periods: periodValues, periodCoverage,
      services: p.SERVICES.map(serviceType => ({ serviceType, ...p.totals(), ...byService.get(serviceType) })),
      statusBreakdown: { successful: (statuses.SUCCESS || 0) + (statuses.SUCCESSFUL || 0),
        pending: ["INITIATED", "PROCESSING", "PENDING", "REVERSAL_PENDING", "UNDER_REVIEW"].reduce((n, s) => n + (statuses[s] || 0), 0),
        failed: statuses.FAILED || 0, byStatus: statuses },
      trend: (selected?.trend || []).reverse().map(r => ({ date: r._id, ...p.totals(r) })),
      trendScope: "Latest 24 monthly buckets; totals cover the full selected range",
      ledger: { grossRevenue: posted.grossRevenue / 100,
        netProfit: !posted.active || posted.costed ? posted.netProfit / 100 : null,
        entries: posted.entries, uncostedTransactions: posted.active - posted.costed,
        readOnly: true, scope: "ALL_TIME_POSTED", asOf: syncStatus().lastRunAt },
      reconciliation: syncStatus(),
    };
  }
  async function* exportRows(query = {}) {
    const f = filters(query);
    // One server cursor; batches and output backpressure bound application memory.
    const selection = p.base(sourceFilter(f), f.q);
    selection.splice(1, 0, { $sort: { createdAt: -1, _id: -1 } });
    const cursor = Transaction.aggregate([...selection, ...(!f.q ? p.names() : []),
      ...p.accounting(), p.rowProjection()]).allowDiskUse(true)
      .option({ maxTimeMS: 180000 }).cursor({ batchSize: 100 });
    try { for await (const row of cursor) yield row; } finally { await cursor.close(); }
  }
  return { transactions, summary, exportRows };
}
module.exports = { create, pagination, periods };
