"use strict";
// Read-only reporting. No model writes, provisioning, provider calls or workers.
const mongoose = require("mongoose");
const Transaction = require("../models/transaction.model");
const User = require("../models/user.model");
const Target = require("../models/dashboardTarget.model");
const Security = require("../models/loginSecurityEvent.model");
const Access = require("../models/adminAccessLog.model");
const ProviderConfig = require("../models/providerManagementConfig.model");
const revenue = require("./revenueReport.pipeline");
const MAX_TIME_MS = 7000;
const REFRESH_MS = 25000;
const safeService = value => Transaction.schema.path("serviceType").enumValues.includes(value) ? value : "OTHER";
const safeStatus = value => value === "SUCCESS" ? "SUCCESSFUL"
  : ["SUCCESSFUL", "FAILED", "PENDING", "REFUNDED"].includes(value) ? value
  : value === "REVERSED" ? "REFUNDED"
  : ["INITIATED", "PROCESSING"].includes(value) ? "PENDING" : "OTHER";
const PROVIDERS = ["VTUGATE", "TELECOM_ABODE", "CLUBKONNECT", "NELLOBYTES", "SECUREWAVE", "SECUREWAVENG",
  "SERVICEPAY", "SERVICEPAY_LOGISTICS", "SERVICEPAY_WALLET", "SERVICEPAY_SOLAR", "SERVICEPAY_PHONE_FINANCING",
  "PREMBLY", "MANUAL", "SYSTEM", "MARKETPLACE", "EDUPAY", "PAYSTACK", "FLUTTERWAVE"];
const safeProvider = value => PROVIDERS.includes(value) ? value : "OTHER";
const EXCLUDED = ["REFUND", "REFERRAL_BONUS", "REFERRAL_BONUS_REVERSAL",
  "PHONE_FINANCING_REFUND", "EMPOWERMENT_DISBURSEMENT"];
const NON_REVENUE_PRINCIPAL_SERVICES = ["WALLET_FUNDING", "TRANSFER", "BANK_TRANSFER", "CASH_GIFT"];
const isSuccessStatus = { $in: ["$status", ["SUCCESS", "SUCCESSFUL"]] };
const isPendingStatus = { $in: ["$status", ["PENDING", "INITIATED", "PROCESSING"]] };
const isFailedStatus = { $eq: ["$status", "FAILED"] };
const isRefundedStatus = { $in: ["$status", ["REFUNDED", "REVERSED"]] };
const isKnownStatus = { $in: ["$status", ["SUCCESS", "SUCCESSFUL", "FAILED", "PENDING", "INITIATED", "PROCESSING", "REFUNDED", "REVERSED"]] };
const countIf = condition => ({ $sum: { $cond: [condition, 1, 0] } });
const empty = path => ({ $in: [{ $ifNull: [path, ""] }, ["", null]] });
const unreversed = { $and: [empty("$reversalReference"), empty("$reversalTransactionId"), empty("$reversedTransactionId")] };
const validAmount = { $and: [{ $isNumber: "$amount" }, { $gte: ["$amount", 0] },
  { $lt: ["$amount", Number.MAX_SAFE_INTEGER / 100] }] };
const amountStage = { $set: {
  _service: { $cond: [{ $in: ["$serviceType", Transaction.schema.path("serviceType").enumValues] }, "$serviceType", "OTHER"] },
  _provider: { $cond: [{ $in: ["$provider", PROVIDERS] }, "$provider", "OTHER"] },
  _minor: { $cond: [validAmount,
  { $floor: { $add: [{ $multiply: [{ $add: ["$amount", Number.EPSILON] }, 100] }, 0.5] } }, 0] } } };
const stats = id => ({ $group: { _id: id, count: { $sum: 1 }, volumeMinor: { $sum: "$_minor" },
  successful: countIf(isSuccessStatus), failed: countIf(isFailedStatus),
  pending: countIf(isPendingStatus), refunded: countIf(isRefundedStatus),
  other: countIf({ $not: [isKnownStatus] }),
  successfulMinor: { $sum: { $cond: [{ $and: [isSuccessStatus, unreversed] }, "$_minor", 0] } },
  invalidAmounts: countIf({ $not: [validAmount] }),
} });
const day = value => new Date(+value + 3600000).toISOString().slice(0, 10);
function windows(now = new Date()) {
  const today = new Date(`${day(now)}T00:00:00+01:00`);
  const local = new Date(+today + 3600000);
  const start = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - 5, 1) - 3600000);
  return { now, today, start, daily: new Date(+today - 29 * 86400000),
    active: new Date(+now - 30 * 86400000), weekly: new Date(+today - 83 * 86400000),
    dayKey: day(now) };
}
function canonical(start, end) {
  return { createdAt: { $gte: start, $lte: end }, serviceType: { $nin: EXCLUDED },
    $nor: [{ serviceType: "TRANSFER", "providerResponse.transactionDirection": "CREDIT" }] };
}
const execute = (Model, pipeline) => Model.aggregate(pipeline)
  .option({ maxTimeMS: MAX_TIME_MS, allowDiskUse: false });
const major = value => Number(value || 0) / 100;
const publicStats = row => ({ count: row?.count || 0, volume: major(row?.volumeMinor),
  successful: row?.successful || 0, failed: row?.failed || 0, pending: row?.pending || 0,
  refunded: row?.refunded || 0, other: row?.other || 0 });
const dateLabel = (format, path = "$createdAt") =>
  ({ $dateToString: { date: path, format, timezone: "Africa/Lagos" } });
function transactionPipeline(w) {
  return [{ $match: canonical(w.start, w.now) }, amountStage, { $facet: {
    today: [{ $match: { createdAt: { $gte: w.today } } }, stats(null)],
    hourly: [{ $match: { createdAt: { $gte: w.today } } }, stats(dateLabel("%H:00"))],
    daily: [{ $match: { createdAt: { $gte: w.daily } } }, stats(dateLabel("%Y-%m-%d"))],
    weekly: [{ $match: { createdAt: { $gte: w.weekly } } },
      stats({ $dateToString: { date: { $dateTrunc: { date: "$createdAt", unit: "week",
        startOfWeek: "monday", timezone: "Africa/Lagos" } }, format: "%Y-%m-%d", timezone: "Africa/Lagos" } })],
    monthly: [stats(dateLabel("%Y-%m"))],
    services: [{ $match: { createdAt: { $gte: w.today } } }, stats("$_service")],
    active: [{ $match: { createdAt: { $gte: w.active }, status: { $in: ["SUCCESS", "SUCCESSFUL"] },
      reversalTransactionId: null, reversalReference: { $in: ["", null] } } },
      { $group: { _id: "$customerId" } },
      { $lookup: { from: User.collection.name, localField: "_id", foreignField: "_id",
        pipeline: [{ $match: { role: "CUSTOMER", isDeleted: { $ne: true } } }, { $project: { _id: 1 } }], as: "eligible" } },
      { $match: { "eligible.0": { $exists: true } } }, { $count: "count" }],
    staff: [{ $match: { createdAt: { $gte: w.today }, hierarchyCapturedAt: { $type: "date" } } },
      { $set: { _actors: { $setUnion: [["$agentId", "$stateManagerId", "$zonalManagerId"], []] } } },
      { $unwind: "$_actors" }, { $match: { _actors: { $type: "objectId" } } },
      { $group: { _id: "$_actors", attempts: { $sum: 1 },
        transactions: { $sum: { $cond: [{ $and: [isSuccessStatus, unreversed] }, 1, 0] } },
        volumeMinor: { $sum: { $cond: [{ $and: [isSuccessStatus, unreversed] }, "$_minor", 0] } } } },
      { $sort: { transactions: -1, volumeMinor: -1, _id: 1 } }, { $limit: 30 }],
    providers: [{ $match: { createdAt: { $gte: new Date(+w.now - 86400000) } } },
      { $group: { _id: "$_provider",
        count: { $sum: 1 },
        volumeMinor: { $sum: "$_minor" },
        successful: countIf(isSuccessStatus),
        failed: countIf(isFailedStatus),
        pending: countIf(isPendingStatus),
        refunded: countIf(isRefundedStatus),
        other: countIf({ $not: [isKnownStatus] }),
        at: { $max: "$createdAt" } } }],
    recent: [{ $match: { createdAt: { $gte: new Date(+w.now - 86400000) } } },
      { $group: { _id: { service: "$_service", status: { $switch: { branches: [
          { case: isSuccessStatus, then: "SUCCESSFUL" },
          { case: isFailedStatus, then: "FAILED" },
          { case: isPendingStatus, then: "PENDING" },
          { case: isRefundedStatus, then: "REFUNDED" },
        ], default: "OTHER" } },
        at: { $dateTrunc: { date: "$createdAt", unit: "hour", timezone: "Africa/Lagos" } } },
        count: { $sum: 1 }, volumeMinor: { $sum: "$_minor" } } },
      { $sort: { "_id.at": -1, "_id.service": 1, "_id.status": 1 } }, { $limit: 12 }],
  } }];
}
function userPipeline(w) {
  return [{ $match: { role: "CUSTOMER", isDeleted: { $ne: true } } }, { $facet: {
    totals: [{ $group: { _id: null, registered: { $sum: 1 },
      today: countIf({ $and: [{ $gte: ["$createdAt", w.today] }, { $lte: ["$createdAt", w.now] }] }) } }],
    registrations: [{ $match: { createdAt: { $gte: w.today, $lte: w.now }, createdByStaffId: { $type: "objectId" } } },
      { $group: { _id: "$createdByStaffId", count: { $sum: 1 } } }, { $sort: { count: -1, _id: 1 } }, { $limit: 30 }],
    virtual: [{ $group: { _id: { $switch: { branches: [
      { case: { $regexMatch: { input: { $convert: { input: "$virtualAccount.accountNumber",
        to: "string", onError: "", onNull: "" } }, regex: "^\\d{10}$" } }, then: "assigned" },
      ...[["PENDING", "pending"], ["FAILED", "failed"], ["NOT_CREATED", "notCreated"]]
        .map(([state, value]) => ({ case: { $eq: ["$virtualAccount.status", state] }, then: value })),
      { case: { $in: [{ $ifNull: ["$virtualAccount.status", ""] }, ["", null]] }, then: "notCreated" },
    ], default: "other" } }, count: { $sum: 1 } } }],
  } }];
}
const points = rows => rows.map(row => ({ label: String(row._id),
  transactions: row.count || 0, ...publicStats(row) })).sort((a, b) => a.label.localeCompare(b.label));
function fill(rows, labels) {
  const map = new Map(points(rows).map(row => [row.label, row]));
  return labels.map(label => map.get(label) || { label, transactions: 0, ...publicStats() });
}
const name = value => {
  const text = String(value || "").replace(/[\r\n\t]/g, " ").slice(0, 64);
  return !text || /[@\d]/.test(text) ? "Staff member" : text;
};
const iso = value => value ? new Date(value).toISOString() : null;
async function measuredTargets(actor, configured, w) {
  const values = configured?.values instanceof Map ? Object.fromEntries(configured.values) : configured?.values || {};
  const keys = ["transactions", "newCustomers"].filter(k => Number.isFinite(values[k]) && values[k] > 0);
  if (!keys.length) return [];
  try {
    // Reuse management's validated live hierarchy and exact target definitions.
    // Office attribution and current-team target progress are different metrics.
    const analytics = require("./managementAnalytics.service");
    const scope = await analytics.scope(actor, actor._id);
    const range = analytics.dateMatch({ from: new Date(Math.max(+w.today, +new Date(configured.management.startsAt))),
      to: new Date(Math.min(+w.now, +new Date(configured.management.endsAt))) });
    const actual = {};
    await Promise.all(keys.map(async key => {
      actual[key] = key === "newCustomers"
        ? await User.countDocuments(analytics.and(scope.customers, range)).maxTimeMS(MAX_TIME_MS)
        : await Transaction.countDocuments(analytics.and(scope.transactions, range)).maxTimeMS(MAX_TIME_MS);
    }));
    return keys.map(metric => ({ metric, target: values[metric], actual: actual[metric], basis: "Existing management target scope" }));
  } catch (_) {
    return keys.map(metric => ({ metric, target: values[metric], actual: null, basis: "Target progress unavailable" }));
  }
}
let cached, pending, failedUntil = 0, revenueCache;
async function revenueSnapshot(w) {
  if (revenueCache && +w.now - revenueCache.time < 60000 && revenueCache.day === w.dayKey) return revenueCache.value;
  const revenueServices = revenue.SERVICES.filter(s => !NON_REVENUE_PRINCIPAL_SERVICES.includes(s));
  const [res = {}] = await execute(Transaction, [
    { $match: { ...canonical(w.today, w.now), serviceType: { $in: revenueServices } } },
    ...revenue.accounting(),
    { $facet: {
      totals: [revenue.group()],
      byProvider: [revenue.group({ $ifNull: ["$provider", "OTHER"] })],
    } },
  ]);
  const totals = revenue.totals(res.totals?.[0]);
  const byProvider = {};
  for (const row of res.byProvider || []) {
    const key = safeProvider(row._id);
    const pt = revenue.totals(row);
    byProvider[key] = {
      customerCharge: pt.grossRevenue,
      supplierCost: pt.providerCosts,
      verifiedRevenue: pt.companyRevenue,
      grossProfit: pt.grossProfit,
      verifiedTransactions: pt.companyRevenueTransactions,
      unverifiedTransactions: (pt.unverifiedTransactions || 0) + (pt.uncostedTransactions || 0),
    };
  }
  const value = {
    knownAmount: totals.companyRevenue,
    customerCharge: totals.grossRevenue,
    supplierCost: totals.providerCosts,
    grossProfit: totals.grossProfit,
    telecomAbodeRevenue: byProvider.TELECOM_ABODE?.verifiedRevenue ?? 0,
    vtugateRevenue: byProvider.VTUGATE?.verifiedRevenue ?? 0,
    byProvider,
    complete: totals.companyRevenueComplete,
    knownTransactions: totals.companyRevenueTransactions,
    confirmedTransactions: totals.successfulTransactions,
    unverifiedTransactions: (totals.unverifiedTransactions || 0) + (totals.uncostedTransactions || 0),
    asOf: w.now.toISOString(),
  };
  revenueCache = { value, time: +w.now, day: w.dayKey };
  return value;
}
async function buildSnapshot(now) {
  if (mongoose.connection.readyState !== 1) throw new Error("Database unavailable");
  const w = windows(now), started = Date.now();
  const [[tx = {}], [users = {}], earnings, [security = {}], errors, configs, commissionQueue] = await Promise.all([
    execute(Transaction, transactionPipeline(w)), execute(User, userPipeline(w)), revenueSnapshot(w),
    execute(Security, [{ $match: { createdAt: { $gte: new Date(+now - 86400000) },
      severity: { $in: ["HIGH", "CRITICAL"] }, workflowStatus: { $ne: "RESOLVED" } } }, { $count: "count" }]),
    Access.countDocuments({ createdAt: { $gte: new Date(+now - 900000) }, statusCode: { $gte: 500 } }).maxTimeMS(MAX_TIME_MS),
    ProviderConfig.find({}).select("service primaryProvider providerStates").maxTimeMS(MAX_TIME_MS).lean(),
    require("./commissionQueueSnapshot.service").commissionQueueSnapshot({ start: w.start, now }),
  ]);
  const today = tx.today?.[0] || {}, customer = users.totals?.[0] || {};
  // Wallet funding, transfers, and cash gifts are customer principal — never earned revenue.
  // Only genuine revenue-generating services outside the accounting scope trigger an outside-scope warning.
  const revenueServices = revenue.SERVICES.filter(s => !NON_REVENUE_PRINCIPAL_SERVICES.includes(s));
  const outsideRevenueScope = (tx.services || [])
    .filter(row => !NON_REVENUE_PRINCIPAL_SERVICES.includes(row._id) && !revenueServices.includes(row._id))
    .reduce((sum, row) => sum + (row.successful || 0), 0);
  const reportedEarnings = { ...earnings, complete: earnings.complete && outsideRevenueScope === 0,
    confirmedTransactions: earnings.confirmedTransactions + outsideRevenueScope,
    unverifiedTransactions: earnings.unverifiedTransactions + outsideRevenueScope };
  const staffMap = new Map((tx.staff || []).map(row => [String(row._id), { ...row, registrations: 0 }]));
  for (const row of users.registrations || []) {
    const key = String(row._id), current = staffMap.get(key) || { _id: row._id, attempts: 0, transactions: 0, volumeMinor: 0 };
    current.registrations = row.count; staffMap.set(key, current);
  }
  const ids = [...staffMap.values()].map(row => row._id);
  const [actors, targets] = ids.length ? await Promise.all([
    User.find({ _id: { $in: ids }, isDeleted: { $ne: true }, role: { $ne: "CUSTOMER" } })
      .select("_id fullName role").maxTimeMS(MAX_TIME_MS).lean(),
    Target.find({ "management.subjectId": { $in: ids }, "management.period": "DAILY",
      "management.startsAt": { $lte: w.today }, "management.endsAt": { $gt: w.today } })
      .select("management values updatedAt").sort({ updatedAt: -1 }).maxTimeMS(MAX_TIME_MS).lean(),
  ]) : [[], []];
  const ranked = actors.sort((a, b) => {
    const x = staffMap.get(String(a._id)), y = staffMap.get(String(b._id));
    return (y.transactions || 0) - (x.transactions || 0) || (y.volumeMinor || 0) - (x.volumeMinor || 0)
      || (y.registrations || 0) - (x.registrations || 0) || String(a._id).localeCompare(String(b._id));
  }).slice(0, 10);
  const staff = await Promise.all(ranked.map(async actor => {
    const row = staffMap.get(String(actor._id));
    const configured = targets.find(t => String(t.management.subjectId) === String(actor._id));
    return { label: name(actor.fullName), role: String(actor.role), transactions: row.transactions || 0,
      volume: major(row.volumeMinor), registrations: row.registrations || 0,
      targets: await measuredTargets(actor, configured, w) };
  }));
  const providers = new Map();
  for (const row of (tx.providers || []).filter(r => r._id)) {
    const key = safeProvider(row._id);
    const total = row.count || 0;
    const successful = row.successful || 0;
    const revEntry = reportedEarnings.byProvider?.[key];
    providers.set(key, {
      name: key,
      status: "NOT_PROBED",
      lastActivityAt: iso(row.at),
      total,
      successful,
      failed: row.failed || 0,
      pending: row.pending || 0,
      refunded: row.refunded || 0,
      other: row.other || 0,
      volume: major(row.volumeMinor),
      verifiedRevenue: revEntry?.verifiedRevenue ?? null,
      successRate: total > 0 ? (successful / total) * 100 : null,
    });
  }
  for (const ensured of ["VTUGATE", "TELECOM_ABODE"]) {
    if (!providers.has(ensured)) {
      const revEntry = reportedEarnings.byProvider?.[ensured];
      providers.set(ensured, {
        name: ensured,
        status: "NOT_PROBED",
        lastActivityAt: null,
        total: 0,
        successful: 0,
        failed: 0,
        pending: 0,
        refunded: 0,
        other: 0,
        volume: 0,
        verifiedRevenue: revEntry?.verifiedRevenue ?? null,
        successRate: null,
      });
    }
  }
  for (const config of configs) for (const entry of config.providerStates || []) {
    if (!providers.has(entry.provider)) providers.set(entry.provider,
      { name: entry.provider, status: "NOT_PROBED", lastActivityAt: null, total: 0, successful: 0, failed: 0, pending: 0, refunded: 0, other: 0, volume: 0, verifiedRevenue: null, successRate: null });
    const row = providers.get(entry.provider);
    if (!row.configuredServices) row.configuredServices = [];
    row.configuredServices.push({ service: config.service, enabled: entry.enabled === true,
      primary: config.primaryProvider === entry.provider });
  }
  const alerts = [];
  if (today.failed) alerts.push({ severity: "WARNING", title: "Failed transactions today", detail: `${today.failed} recorded failed transactions. No automatic retry is performed by this display.` });
  if (today.other || today.invalidAmounts) alerts.push({ severity: "WARNING", title: "Reporting exceptions",
    detail: `${today.other || 0} unclassified statuses; ${today.invalidAmounts || 0} invalid amounts excluded from volume.` });
  if (!reportedEarnings.complete) alerts.push({ severity: "WARNING", title: "Revenue reconciliation incomplete", detail: `${reportedEarnings.unverifiedTransactions} revenue-generating transaction(s) today lack verified supplier cost or provider evidence. Missing supplier cost is never assumed to be zero.` });
  if (security.count) alerts.push({ severity: "CRITICAL", title: "Open security alerts", detail: `${security.count} recorded high/critical events in the last 24 hours require authorized investigation.` });
  if (errors) alerts.push({ severity: "CRITICAL", title: "Recorded server errors", detail: `${errors} recorded Admin HTTP 5xx responses in the last 15 minutes.` });
  const monthlyLabels = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(+w.start + 3600000); d.setUTCMonth(d.getUTCMonth() + i); return d.toISOString().slice(0, 7);
  });
  const weeklyLabels = [...new Set(Array.from({ length: 84 }, (_, i) => {
    const d = new Date(+w.weekly + i * 86400000 + 3600000);
    d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); return d.toISOString().slice(0, 10);
  }))].slice(-12);
  return {
    asOf: now.toISOString(), timezone: "Africa/Lagos", refreshAfterSeconds: 25,
    coverage: { start: w.start.toISOString(), end: now.toISOString(),
      transactionBasis: "Canonical transaction records; excludes refund/reward derivatives, empowerment disbursements and mirrored transfer credits. Volume is not revenue. Success rate divides successful by total canonical transactions (including failed, pending, refunded, and unknown statuses).",
      invalidAmounts: today.invalidAmounts || 0,
      staffBasis: "Today: captured hierarchy attribution and recorded staff-created registrations; not proof of direct handling. Customer-role network actors are not ranked without verified staff identity.",
      revenueBasis: "Today: verified supplier-cost revenue rules across Telecom Abode, VTUGATE, and approved services; wallet funding/transfers are principal, never revenue; missing supplier cost is never assumed to be zero.",
      alertsBasis: "Recorded Admin access errors and security events only; not a complete infrastructure log feed." },
    kpis: { todayTransactions: today.count || 0, volume: major(today.volumeMinor),
      successfulVolume: major(today.successfulMinor), successful: today.successful || 0, failed: today.failed || 0,
      pending: today.pending || 0, refunded: today.refunded || 0, other: today.other || 0,
      successRate: (today.count || 0) > 0 ? (today.successful || 0) / today.count * 100 : null,
      registeredCustomers: customer.registered || 0, activeCustomers30d: tx.active?.[0]?.count || 0, newCustomersToday: customer.today || 0 },
    revenue: reportedEarnings,
    trends: { hourly: fill(tx.hourly || [], Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`)),
      daily: fill(tx.daily || [], Array.from({ length: 30 }, (_, i) => day(new Date(+w.daily + i * 86400000)))),
      weekly: fill(tx.weekly || [], weeklyLabels), monthly: fill(tx.monthly || [], monthlyLabels) },
    services: [...new Set([...Transaction.schema.path("serviceType").enumValues.filter(s => !EXCLUDED.includes(s)),
      ...(tx.services || []).map(r => safeService(r._id))])].sort().map(serviceType =>
      ({ serviceType, ...publicStats((tx.services || []).find(r => r._id === serviceType)) })),
    virtualAccounts: Object.assign({ assigned: 0, pending: 0, failed: 0, notCreated: 0, other: 0 },
      Object.fromEntries((users.virtual || []).map(row => [row._id, row.count]))),
    staff, recent: (tx.recent || []).map(row => ({ service: safeService(row._id.service),
      status: safeStatus(row._id.status), at: iso(row._id.at), count: row.count, volume: major(row.volumeMinor) })),
    commissionQueue,
    health: { api: "AVAILABLE", database: "AVAILABLE", databaseQueryMs: Date.now() - started,
      providers: [...providers.values()].sort((a, b) => a.name.localeCompare(b.name)),
      recordedServerErrors15m: errors, openCriticalAlerts: security.count || 0 },
    alerts,
  };
}
async function snapshot(now = new Date()) {
  if (cached && +now - cached.time < REFRESH_MS && cached.day === day(now)) return cached.value;
  if (pending) return pending;
  if (Date.now() < failedUntil) throw new Error("Snapshot temporarily unavailable");
  pending = buildSnapshot(now).then(value => { cached = { value, time: +now, day: day(now) }; return value; })
    .catch(error => { failedUntil = Date.now() + 5000; throw error; }).finally(() => { pending = null; });
  return pending;
}
function resetCache() { cached = null; pending = null; failedUntil = 0; revenueCache = null; }
module.exports = { snapshot, windows, canonical, transactionPipeline, userPipeline, resetCache };
