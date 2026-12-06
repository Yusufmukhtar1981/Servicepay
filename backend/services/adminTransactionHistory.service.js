"use strict";

// Audit projection only. Never imports a wallet writer, provider client, worker
// or reconciliation handler. Existing financial records remain authoritative.
const mongoose = require("mongoose");
const Transaction = require("../models/transaction.model");
const Ledger = require("../models/ledgerEntry.model");
const Audit = require("../models/adminAuditLog.model");
const User = require("../models/user.model");
const snapshots = require("./customerBalanceSnapshot.service");
const sources = [
  { key: "tx", model: Transaction, owner: "customerId",
    type: { $ifNull: ["$serviceType", { $ifNull: ["$type", { $ifNull: ["$transactionType", { $ifNull: ["$category", "UNCLASSIFIED"] }] }] }] },
    ref: { $ifNull: ["$reference", { $ifNull: ["$transactionReference", "$paymentReference"] }] } },
  { key: "transfer", model: require("../models/transfer.model"), owner: "sender", other: "receiver", type: "TRANSFER", ref: "$reference" },
  { key: "manual-funding", model: require("../models/manualfunding.model"), owner: "user", type: "WALLET_FUNDING", ref: "$paymentReference", direction: "CREDIT" },
  { key: "withdrawal", model: require("../models/withdrawalRequest.model"), owner: "user", type: "WITHDRAWAL", ref: { $ifNull: ["$reference", "$payoutReference"] }, direction: "DEBIT" },
  { key: "bank-transfer", model: require("../models/bankTransfer.model"), owner: "sender", type: "BANK_TRANSFER", ref: "$reference", amount: { $ifNull: ["$totalDebit", "$amount"] }, direction: "DEBIT" },
  { key: "feature-payment", model: require("../models/featurePayment.model"), owner: "payer", other: "beneficiary", type: "$featureType", ref: "$reference" },
  { key: "ledger", model: Ledger, owner: "user", type: { $cond: [{ $eq: ["$service", "WALLET_ADJUSTMENT"] }, "ADMIN_ADJUSTMENT", "$service"] }, ref: "$reference" },
  { key: "audit", model: Audit, owner: "targetUserId", type: "ADMIN_ADJUSTMENT", ref: "$metadata.reference", amount: "$metadata.amount",
    match: { action: { $in: ["WALLET_CREDITED", "WALLET_DEBITED"] } } },
  // Commission attribution is not a debit to the customer's wallet. Keep it
  // searchable as distinct non-additive evidence with no invented direction.
  { key: "commission", model: require("../models/commission.model"), owner: "customerId",
    type: "COMMISSION", ref: { $ifNull: ["$reference", "$_id"] },
    amount: "$commissionAmount", displayAmount: "$commissionAmount", direction: "UNKNOWN" },
];
const byKey = Object.fromEntries(sources.map(s => [s.key, s]));
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const oid = value => {
  if (!/^[a-f\d]{24}$/i.test(String(value || ""))) throw fail("A valid customer or record ID is required.");
  return new mongoose.Types.ObjectId(value);
};
const id = value => String(value?._id || value || "");
const numeric = value => value === null || value === undefined || value === "" ? null :
  typeof value === "number" && Number.isFinite(value) ? value : null;
const text = (value, max = 500) => typeof value === "string" ? value.trim().slice(0, max) : "";
const mask = value => {
  const s = text(value, 200);
  return s ? s.length > 4 ? "*".repeat(Math.min(s.length - 4, 12)) + s.slice(-4) : "****" : "";
};
const maskEmail = value => {
  const s = text(value, 200), at = s.indexOf("@");
  return at > 0 ? s.slice(0, 1) + "***@" + s.slice(at + 1) : s ? "***" : "";
};
function safeText(value, max = 500, maskNumbers = true) {
  let result = text(value, max)
    .replace(/(?:bearer\s+|(?:api[_ -]?key|password|passcode|pin|otp|token|secret|authorization|bvn|nin)["']?\s*[:=]\s*["']?)[^\s,;"'}]+/gi, "[REDACTED]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[masked email]")
    .replace(/\b(?:sk|rk)[_-][a-zA-Z0-9_-]+\b/g, "[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/g, "");
  if (maskNumbers) result = result.replace(/\d{6,}/g, v => "*".repeat(Math.min(12, v.length - 4)) + v.slice(-4));
  return result;
}
const literal = value => typeof value === "string" && !value.startsWith("$") ? { $literal: value } : value;
const numberExpr = value => ({ $convert: { input: value, to: "double", onError: null, onNull: null } });
const upperExpr = value => ({ $toUpper: { $convert: { input: value, to: "string", onError: "", onNull: "" } } });
function typeExpr(value) {
  return { $let: { vars: { type: upperExpr(value) }, in: { $switch: { branches: [
    { case: { $eq: ["$$type", "WALLET_ADJUSTMENT"] }, then: "ADMIN_ADJUSTMENT" },
    { case: { $in: ["$$type", ["MANUAL_FUNDING", "WALLET_TOPUP", "WALLET_DEPOSIT"]] }, then: "WALLET_FUNDING" },
  ], default: "$$type" } } } };
}
function directionExpr(s, prefix = "$") {
  if (s.direction) return literal(s.direction);
  if (s.key === "ledger") return prefix + "direction";
  if (s.key === "audit") return { $cond: [{ $eq: [prefix + "action", "WALLET_CREDITED"] }, "CREDIT", "DEBIT"] };
  if (s.other) return { $cond: [{ $eq: ["$customerId", prefix + s.owner] }, "DEBIT", "CREDIT"] };
  return { $switch: { branches: [
    { case: { $in: [prefix + "direction", ["CREDIT", "DEBIT"]] }, then: prefix + "direction" },
    { case: { $in: [prefix + "serviceType", ["WALLET_FUNDING", "REFUND", "REFERRAL_BONUS", "PHONE_FINANCING_REFUND", "EMPOWERMENT_DISBURSEMENT"]] }, then: "CREDIT" },
    { case: { $in: [prefix + "serviceType", Transaction.schema.path("serviceType").enumValues.filter(type =>
      !["WALLET_FUNDING", "REFUND", "REFERRAL_BONUS", "PHONE_FINANCING_REFUND", "EMPOWERMENT_DISBURSEMENT"].includes(type))] }, then: "DEBIT" },
  ], default: "UNKNOWN" } };
}
function statusExpr(s) {
  const raw = upperExpr({ $ifNull: ["$status", { $ifNull: ["$paymentStatus", "UNKNOWN"] }] });
  return { $let: { vars: { raw }, in: { $switch: { branches: [
    { case: { $in: ["$$raw", ["SUCCESS", "SUCCESSFUL", "COMPLETED", "PAID"]] }, then: "SUCCESSFUL" },
    { case: { $in: ["$$raw", ["PROCESSING", "IN_PROGRESS", "QUEUED", "INITIATED", "PENDING"]] }, then: "PENDING" },
    { case: { $in: ["$$raw", ["FAILED", "FAILURE", "ERROR"]] }, then: "FAILED" },
    ...(s.key === "ledger" ? [
      { case: { $and: [{ $eq: ["$$raw", "POSTED"] }, { $in: ["$service", ["REFUND", "PHONE_FINANCING_REFUND"]] }] }, then: "REFUNDED" },
      { case: { $and: [{ $eq: ["$$raw", "POSTED"] }, { $eq: ["$service", "WALLET_ADJUSTMENT"] }] }, then: "SUCCESSFUL" },
    ] : []),
  ], default: "$$raw" } } } };
}
function options(query = {}) {
  const q = {};
  q.timeZone = query.timeZone || "UTC";
  if (!["UTC", "Africa/Lagos"].includes(q.timeZone)) throw fail("Unsupported reporting timezone.");
  for (const field of ["search", "status", "serviceType", "provider", "source", "direction", "group"]) {
    if (query[field] !== undefined && typeof query[field] !== "string") throw fail("Invalid history filter.");
    q[field] = text(query[field], field === "search" ? 150 : 100);
    if (q[field] === "ALL") q[field] = "";
  }
  if (!["", "DEPOSITS_WITHDRAWALS", "TRANSFERS"].includes(q.group)) throw fail("Invalid history group.");
  if (q.direction && !["CREDIT", "DEBIT", "UNKNOWN"].includes(q.direction)) throw fail("Invalid transaction direction.");
  if (query.serviceTypes !== undefined) {
    if (typeof query.serviceTypes !== "string") throw fail("Invalid service categories.");
    q.serviceTypes = [...new Set(query.serviceTypes.split(",").map(v => v.trim()).filter(Boolean))];
    if (q.serviceTypes.length > 50 || q.serviceTypes.some(v => v.length > 100)) throw fail("Too many service categories.");
  }
  q.customerId = query.customerId ? oid(query.customerId) : null;
  for (const field of ["page", "limit"]) {
    q[field] = query[field] === undefined ? field === "page" ? 1 : 20 : Number(query[field]);
    if (!Number.isInteger(q[field]) || q[field] < 1 || q[field] > (field === "page" ? 100000 : 100)) throw fail("Invalid pagination.");
  }
  q.sortBy = query.sortBy || "createdAt"; q.sortOrder = query.sortOrder || "desc";
  if (!["createdAt", "amount"].includes(q.sortBy) || !["asc", "desc"].includes(q.sortOrder)) throw fail("Invalid sorting.");
  for (const field of ["minAmount", "maxAmount"]) {
    q[field] = query[field] === undefined || query[field] === "" ? null : Number(query[field]);
    if (q[field] !== null && (!Number.isFinite(q[field]) || q[field] < 0)) throw fail("Invalid amount range.");
  }
  if (q.minAmount !== null && q.maxAmount !== null && q.minAmount > q.maxAmount) throw fail("Minimum amount exceeds maximum.");
  for (const field of ["from", "to"]) {
    if (!query[field]) continue;
    if (typeof query[field] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(query[field])) throw fail("Use YYYY-MM-DD dates.");
    const value = new Date(query[field] + (q.timeZone === "Africa/Lagos" ? "T00:00:00+01:00" : "T00:00:00.000Z"));
    if (!Number.isFinite(value.getTime()) ||
        new Date(value.getTime() + (q.timeZone === "Africa/Lagos" ? 3600000 : 0)).toISOString().slice(0, 10) !== query[field]) throw fail("Invalid date.");
    q[field] = value;
  }
  if (q.from && q.to && q.from > q.to) throw fail("Start date exceeds end date.");
  return q;
}
function matchingRows(s, variable = "$$r") {
  // Exact customer + non-null amount + unique reference, never a customer's
  // current manager or their current wallet balance, proves display overlap.
  const owner = variable + "." + s.owner;
  return { $and: [
    { $ne: ["$amount", null] }, { $ne: ["$reference", ""] },
    { $eq: [typeExpr(s.key === "tx" ? variable + ".serviceType" : s.key === "ledger" ? variable + ".service" :
      s.key === "feature-payment" ? variable + ".featureType" : literal(s.type)), "$serviceType"] },
    { $or: [{ $eq: [owner, "$customerId"] }, ...(s.other ? [{ $eq: [variable + "." + s.other, "$customerId"] }] : [])] },
    { $eq: [numberExpr(s.key === "bank-transfer" ? { $ifNull: [variable + ".totalDebit", variable + ".amount"] } : variable + ".amount"), "$movementAmount"] },
    { $eq: [directionExpr(s, variable + "."), "$direction"] },
  ] };
}
function overlap(s, target, name) {
  const foreignField = target.key === "manual-funding" ? "paymentReference" : "reference";
  return [
    { $lookup: { from: target.model.collection.name, localField: "reference", foreignField, as: name } },
    { $set: { [name]: { $filter: { input: "$" + name, as: "r", cond: matchingRows(target) } } } },
    // Ambiguity is retained, not silently discarded or falsely deduplicated.
    { $match: { $expr: { $ne: [{ $size: "$" + name }, 1] } } },
    { $unset: name },
  ];
}
function pipelineFor(s, q) {
  const match = { ...(s.match || {}) };
  if (q.customerId) Object.assign(match, s.other ? { $or: [{ [s.owner]: q.customerId }, { [s.other]: q.customerId }] } : { [s.owner]: q.customerId });
  if (q.from || q.to) {
    const range = { ...(q.from ? { $gte: q.from } : {}), ...(q.to ? { $lt: new Date(q.to.getTime() + 86400000) } : {}) };
    const dateMatch = { $or: [{ createdAt: range }, { createdAt: null, updatedAt: range }] };
    if (match.$or) match.$and = [dateMatch];
    else Object.assign(match, dateMatch);
  }
  const stages = [{ $match: match }];
  if (s.other) stages.push({ $set: { _historyOwners: { $setUnion: [["$" + s.owner], ["$" + s.other]] } } }, { $unwind: "$_historyOwners" });
  stages.push({ $set: { customerId: s.other ? "$_historyOwners" : "$" + s.owner } });
  if (q.customerId) stages.push({ $match: { customerId: q.customerId } });
  stages.push({ $match: { customerId: { $type: "objectId" } } }, { $set: {
    originId: "$_id", recordSource: literal(s.key === "tx" ? "TRANSACTION" : s.key.toUpperCase().replaceAll("-", "_")),
    sourceKey: literal(s.key), reference: { $convert: { input: { $ifNull: [s.ref, "$_id"] }, to: "string", onError: "", onNull: "" } },
    serviceType: typeExpr(literal(s.type)), direction: directionExpr(s),
    amount: numberExpr(s.displayAmount || (s.key === "audit" ? s.amount : s.key === "tx" ? { $ifNull: ["$amount", { $ifNull: ["$totalAmount", "$value"] }] } : "$amount")),
    movementAmount: numberExpr(s.amount || "$amount"), statusRaw: upperExpr({ $ifNull: ["$status", "$paymentStatus"] }),
    source: literal(s.key === "audit" || s.key === "ledger" ? s.key === "audit" ? "ADMIN_ADJUSTMENT" : "WALLET_LEDGER" : s.key === "tx" ? "TRANSACTION" : s.key.toUpperCase().replaceAll("-", "_")),
    provider: { $convert: { input: { $ifNull: ["$provider", { $ifNull: ["$metadata.provider", ""] }] }, to: "string", onError: "", onNull: "" } },
    providerReference: { $convert: { input: { $ifNull: ["$providerReference",
      { $ifNull: ["$providerTransactionId", { $ifNull: ["$externalReference",
        { $ifNull: ["$providerResponse.reference", "$providerResponse.transaction_id"] }] }] }] },
      to: "string", onError: "", onNull: "" } },
    createdAt: { $ifNull: ["$createdAt", "$updatedAt"] },
  } });
  if (q.accessScope) stages.push({ $lookup: {
    from: User.collection.name, localField: "customerId", foreignField: "_id",
    pipeline: [{ $match: { ...q.accessScope, role: "CUSTOMER" } }, { $project: { _id: 1 } }],
    as: "_authorizedCustomer",
  } }, { $match: { "_authorizedCustomer.0": { $exists: true } } }, { $unset: "_authorizedCustomer" });
  if (s.key === "tx") stages.push({ $set: { source: {
    $let: { vars: { channel: upperExpr({ $ifNull: ["$channel", { $ifNull: ["$providerResponse.channel", "$providerResponse.source"] }] }) },
      in: { $cond: [{ $in: ["$$channel", ["ANDROID", "IOS", "WEB", "MOBILE", "API", "PARTNER_API", "ADMIN", "CUSTOMER", "SYSTEM", "SCHEDULED"]] }, "$$channel", "$source"] } },
  } } });
  // Compute after type normalization so legacy type aliases have a direction.
  stages.push({ $set: { direction: directionExpr(s), status: statusExpr(s),
    source: { $cond: [{ $eq: ["$serviceType", "ADMIN_ADJUSTMENT"] }, "ADMIN_ADJUSTMENT", "$source"] } } });
  if (s.key !== "tx") stages.push(...overlap(s, sources[0], "_historyTx"));
  if (s.key === "ledger") {
    for (const other of sources.slice(1, 6)) stages.push(...overlap(s, other, "_historyOther"));
  }
  if (s.key === "audit") stages.push(...overlap(s, byKey.ledger, "_historyLedger"));
  stages.push({ $project: { _id: 0, originId: 1, recordSource: 1, sourceKey: 1, customerId: 1, reference: 1,
    serviceType: 1, direction: 1, amount: 1, movementAmount: 1, status: 1, statusRaw: 1, source: 1, provider: 1,
    providerReference: 1, createdAt: 1 } });
  return stages;
}
function buildPipeline(q, exporting = false) {
  const p = pipelineFor(sources[0], q);
  for (const s of sources.slice(1)) p.push({ $unionWith: { coll: s.model.collection.name, pipeline: pipelineFor(s, q) } });
  // Deduplication is intentionally before date filtering: an old primary
  // record must not reappear as a second ledger event in another date window.
  const match = {};
  if (q.from || q.to) match.createdAt = { ...(q.from ? { $gte: q.from } : {}),
    ...(q.to ? { $lt: new Date(q.to.getTime() + 86400000) } : {}) };
  for (const field of ["status", "serviceType", "provider", "source", "direction"]) if (q[field]) match[field] = q[field];
  if (q.serviceTypes?.length) {
    if (q.serviceType) throw fail("Use one service filter at a time.");
    match.serviceType = { $in: q.serviceTypes };
  }
  if (q.minAmount !== null || q.maxAmount !== null) match.amount = {
    ...(q.minAmount !== null ? { $gte: q.minAmount } : {}), ...(q.maxAmount !== null ? { $lte: q.maxAmount } : {}) };
  // Date/customer scope is shared by rows and filter choices. Selected
  // type/status/provider/source must not erase the other dropdown choices.
  const dateOnly = match.createdAt ? { createdAt: match.createdAt } : {};
  if (q.group) match.$and = [{ serviceType: q.group === "TRANSFERS" ? /TRANSFER/ : /FUND|DEPOSIT|WITHDRAW|PAYOUT/ }];
  delete match.createdAt;
  p.push({ $match: dateOnly });
  if (q.search) {
    const regex = new RegExp(q.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const digits = q.search.replace(/^\+/, "");
    const variants = /^0\d{10}$/.test(digits) ? [digits, "234" + digits.slice(1)] :
      /^234\d{10}$/.test(digits) ? [digits, "0" + digits.slice(3)] : [];
    const phoneRegex = variants.length ? new RegExp("^(?:\\+?" + variants.join("|\\+?") + ")$") : regex;
    p.push({ $lookup: { from: User.collection.name, localField: "customerId", foreignField: "_id",
       pipeline: [{ $project: { fullName: 1, name: 1, phone: 1, customerId: 1, accountNumber: 1, "virtualAccount.accountNumber": 1 } }], as: "_searchCustomer" } },
    { $match: { $or: [{ reference: regex }, { providerReference: regex }, { "_searchCustomer.fullName": regex },
       { "_searchCustomer.name": regex }, { "_searchCustomer.phone": phoneRegex },
       { "_searchCustomer.customerId": regex }, { "_searchCustomer.accountNumber": regex },
       { "_searchCustomer.virtualAccount.accountNumber": regex },
       ...(/^\d+(?:\.\d+)?$/.test(q.search) ? [{ amount: Number(q.search) }] : []),
      ...(/^[a-f\d]{24}$/i.test(q.search) ? [{ customerId: oid(q.search) }, { originId: oid(q.search) }] : [])] } },
    { $unset: "_searchCustomer" });
  }
  const dir = q.sortOrder === "asc" ? 1 : -1;
  const sort = { [q.sortBy]: dir, createdAt: dir, recordSource: dir, originId: dir, customerId: dir };
  p.push({ $facet: { items: [{ $match: match }, { $sort: sort }, ...(exporting ? [{ $limit: 5001 }] : [
    { $skip: (q.page - 1) * q.limit }, { $limit: q.limit }])],
    count: [{ $match: match }, { $count: "total" }],
     summary: [{ $match: match }, { $group: { _id: null, entries: { $sum: 1 },
       successful: { $sum: { $cond: [{ $in: ["$status", ["SUCCESS", "SUCCESSFUL", "COMPLETED"]] }, 1, 0] } },
       failed: { $sum: { $cond: [{ $in: ["$status", ["FAILED", "REJECTED"]] }, 1, 0] } },
       pending: { $sum: { $cond: [{ $in: ["$status", ["PENDING", "PROCESSING", "IN_PROGRESS", "QUEUED"]] }, 1, 0] } },
       reversed: { $sum: { $cond: [{ $in: ["$status", ["REVERSED", "REFUNDED"]] }, 1, 0] } },
       cancelled: { $sum: { $cond: [{ $eq: ["$status", "CANCELLED"] }, 1, 0] } },
        other: { $sum: { $cond: [{ $not: [{ $in: ["$status", [
          "SUCCESS", "SUCCESSFUL", "COMPLETED", "FAILED", "REJECTED", "PENDING",
          "PROCESSING", "IN_PROGRESS", "QUEUED", "REVERSED", "REFUNDED", "CANCELLED",
        ]] }] }, 1, 0] } },
       recordedValue: { $sum: "$amount" } } }],
    options: [{ $group: { _id: null, types: { $addToSet: "$serviceType" }, providers: { $addToSet: "$provider" },
      sources: { $addToSet: "$source" }, statuses: { $addToSet: "$status" } } }],
  } });
  return p;
}
async function fetchRows(q, exporting) {
  const [result] = await Transaction.aggregate(buildPipeline(q, exporting)).allowDiskUse(true).option({ maxTimeMS: 30000 });
  if (exporting && result.items.length > 5000) throw fail("Export exceeds 5,000 rows. Narrow the filters; no partial file was generated.", 422);
  return result;
}
async function hydrate(rows) {
  const userIds = [...new Set(rows.map(r => id(r.customerId)))];
  const refs = [...new Set(rows.map(r => r.reference).filter(Boolean))];
  const transactionIds = rows.filter(r => r.sourceKey === "tx").map(r => r.originId);
  const [users, ledger, audits, ...originals] = await Promise.all([
    User.find({ _id: { $in: userIds } }).select("_id fullName name phone email").lean(),
    Ledger.find({ user: { $in: userIds }, $or: [
      { reference: { $in: refs } }, { transactionId: { $in: transactionIds } },
    ] }).lean(),
    Audit.find({ targetUserId: { $in: userIds }, "metadata.reference": { $in: refs }, action: { $in: ["WALLET_CREDITED", "WALLET_DEBITED"] } }).lean(),
    ...sources.map(s => s.model.find({ _id: { $in: rows.filter(r => r.sourceKey === s.key).map(r => r.originId) } }).lean()),
  ]);
  const maps = sources.map((s, i) => [s.key, new Map(originals[i].map(x => [id(x._id), x]))]);
  const actorIds = [...new Set([...ledger.map(e => id(e.metadata?.actorId)), ...audits.map(e => id(e.actorId))]
    .filter(v => /^[a-f\d]{24}$/i.test(v)))];
  const actors = actorIds.length ? await User.find({ _id: { $in: actorIds } }).select("_id fullName name").lean() : [];
  return { rows, users: new Map(users.map(x => [id(x._id), x])), actors: new Map(actors.map(x => [id(x._id), x])),
    ledger, audits, originals: Object.fromEntries(maps) };
}
function serialize(row, h) {
  const raw = h.originals[row.sourceKey].get(id(row.originId)) || {};
  const user = h.users.get(id(row.customerId));
  const meta = raw.providerResponse && typeof raw.providerResponse === "object" ? raw.providerResponse : raw.metadata || {};
  const posting = snapshots.withBalanceSnapshot({
    source: row.recordSource, sourceId: id(row.originId), reference: row.reference,
    transactionId: row.sourceKey === "tx" ? id(raw._id) : id(raw.transactionId),
    direction: row.direction, amount: row.movementAmount,
  }, h.ledger, row.customerId);
  const auditMatches = h.audits.filter(a => id(a.targetUserId) === id(row.customerId) &&
    a.metadata?.reference === row.reference && numeric(a.metadata?.amount) === row.amount &&
    (!raw.metadata?.actorId || id(a.actorId) === id(raw.metadata.actorId)) &&
    a.action === (row.direction === "CREDIT" ? "WALLET_CREDITED" : "WALLET_DEBITED"));
  const audit = row.sourceKey === "audit" ? raw : auditMatches.length === 1 ? auditMatches[0] : null;
  const actorId = id(row.sourceKey === "audit" ? raw.actorId : raw.metadata?.actorId || audit?.actorId);
  const fee = numeric(raw.transferFee ?? raw.fee ?? meta.fee ?? meta.transferFee ?? meta.serviceFee ?? meta.charges);
  return {
    id: row.sourceKey + ":" + id(row.originId) + (byKey[row.sourceKey].other ? ":" + id(row.customerId) : ""),
    recordSource: row.recordSource, transactionId: row.sourceKey === "tx" ? id(raw._id) : id(raw.transactionId) || null,
    ledgerEntryId: row.sourceKey === "ledger" ? id(raw._id) : posting.balanceSnapshot.ledgerEntryId || null,
    reference: safeText(row.reference, 180, false), customer: { id: id(row.customerId),
      name: safeText(user?.fullName || user?.name || "Not available in historical record"), phoneMasked: mask(user?.phone), emailMasked: maskEmail(user?.email) },
    serviceType: safeText(row.serviceType, 100, false), status: safeText(row.status, 80, false),
    statusRaw: safeText(row.statusRaw, 80, false), direction: row.direction,
    amount: row.amount, fee, totalAmount: numeric(raw.totalDebit ?? raw.totalAmount) ??
      posting.walletMovementAmount,
    balanceBefore: posting.balanceBefore, balanceAfter: posting.balanceAfter,
    createdAt: row.createdAt || null, source: safeText(row.source, 100, false), provider: safeText(row.provider, 100, false),
    providerReference: safeText(row.providerReference || raw.providerReference || meta.providerReference || meta.transactionId || "", 180, false),
    description: safeText(raw.description || raw.narration || raw.note || meta.description || ""),
    reason: safeText(audit?.reason || raw.narration || raw.reason || raw.failureReason || meta.failureReason || meta.reason || ""),
    actor: actorId ? { id: actorId, name: safeText(audit?.actorName || h.actors.get(actorId)?.fullName ||
      h.actors.get(actorId)?.name || "Administrator (name not recorded)", 150) } : null,
  };
}
async function list(query = {}, exporting = false, accessScope) {
  const q = options(query);
  // Only trusted server callers supply scope; query-string scope is ignored.
  if (accessScope) q.accessScope = accessScope;
  const result = await fetchRows(q, exporting), h = await hydrate(result.items);
  const total = result.count[0]?.total || 0;
  const opts = result.options[0] || {};
  return { items: result.items.map(r => serialize(r, h)),
    summary: { ...(result.summary?.[0] || { entries: 0, successful: 0, failed: 0,
       pending: 0, reversed: 0, cancelled: 0, other: 0, recordedValue: 0 }),
      metric: "CUSTOMER_RECORD_ENTRIES", valueIsNonAdditive: true,
      note: "Transfers may have two customer perspectives. Recorded value is not company revenue or reconciled wallet movement." },
    pagination: { page: q.page, limit: q.limit, total, totalPages: Math.max(1, Math.ceil(total / q.limit)) },
    options: Object.fromEntries(["types", "providers", "sources", "statuses"].map(k =>
      [k, [...new Set((opts[k] || []).filter(Boolean).map(v => safeText(v, 100, false)))].sort()])) };
}
async function detail(entryId, accessScope) {
  const [key, rawId, customer] = String(entryId || "").split(":");
  const s = byKey[key]; if (!s) throw fail("Unknown transaction source.", 404);
  const record = await s.model.findById(oid(rawId)).lean();
  if (!record) throw fail("Transaction record not found.", 404);
  if (s.match && !s.match.action.$in.includes(record.action)) throw fail("Transaction record not found.", 404);
  const customerId = customer ? oid(customer) : record[s.owner];
  if (!customerId || ![record[s.owner], ...(s.other ? [record[s.other]] : [])].some(v => id(v) === id(customerId))) throw fail("Transaction record not found.", 404);
   if (accessScope && !await User.exists({ $and: [{ _id: customerId, role: "CUSTOMER" }, accessScope] })) {
    throw fail("Transaction record not found.", 404);
  }
  const [row] = await s.model.aggregate([...pipelineFor(s, { customerId }),
    { $match: { originId: record._id, customerId: new mongoose.Types.ObjectId(id(customerId)) } }]).option({ maxTimeMS: 30000 });
  if (!row) throw fail("This record is represented by its linked transaction. Reload the history.", 409);
  const h = await hydrate([row]), summary = serialize(row, h), details = [];
  const add = (label, value) => { if (value !== undefined && value !== null && value !== "" &&
    ["string", "number", "boolean"].includes(typeof value)) details.push({
    label, value: typeof value === "number" ? value : safeText(String(value), 500, !/(?: ID|reference)$/i.test(label)),
   }); else details.push({ label, value: "Not available in historical record" }); };
  const meta = record.providerResponse && typeof record.providerResponse === "object" ? record.providerResponse : record.metadata || {};
  const providerData = meta.data && typeof meta.data === "object" && !Array.isArray(meta.data) ? meta.data : {};
  add("Original record ID", id(record._id)); add("Original status", record.status);
   add("External reference", record.externalReference || meta.externalReference);
   add("Failure reason", record.failureReason || record.lastError || meta.failureReason || meta.errorMessage);
   add("Transaction charges", numeric(record.charges ?? meta.charges));
   add("Recorded commission", numeric(record.commissionAmount));
  add("Customer ID", id(customerId)); add("Payment method", meta.paymentMethod || record.paymentMethod || record.method);
  add("Funding source", meta.fundingSource); add("Initiating channel", meta.channel || meta.source || record.channel);
  add("Provider status", record.providerStatus || meta.status); add("Provider code", meta.code || meta.responseCode);
  add("Provider request reference", record.providerRequestId);
  add("Recipient", mask(record.phone || meta.phone || meta.receiverPhone || meta.accountNumber || record.accountNumber));
  add("Network", meta.network || meta.networkName || providerData.network_name);
  add("Data plan", meta.planName || meta.plan || providerData.plan_name);
  add("Electricity company", meta.disco || meta.discoName || providerData.disco); add("Meter", mask(meta.meterNumber || providerData.meter_number));
  add("Cable provider", meta.cable || meta.biller || providerData.cable); add("Smartcard", mask(meta.smartcardNumber || meta.iuc || providerData.smartcard_number));
  add("Verification type", meta.verificationType);
  add("Sender ID", id(record.sender)); add("Receiver ID", id(record.receiver || record.beneficiary));
  add("Transfer reference", ["transfer", "bank-transfer"].includes(key) ? record.reference : meta.transferReference);
  add("Transfer status", ["transfer", "bank-transfer"].includes(key) ? record.status : undefined);
  const counterpartyIds = [record.sender, record.receiver, record.beneficiary].filter(v => /^[a-f\d]{24}$/i.test(id(v)));
  const counterparties = counterpartyIds.length ? await User.find({ _id: { $in: counterpartyIds } })
    .select("_id fullName name phone").lean() : [];
  const person = value => counterparties.find(p => id(p._id) === id(value));
  for (const [label, value] of [["Sender", record.sender], ["Receiver", record.receiver || record.beneficiary]]) {
    const p = person(value);
    if (p) { add(label + " current name", p.fullName || p.name); add(label + " masked phone", mask(p.phone)); }
  }
  add("Updated at", record.updatedAt?.toISOString()); add("Completed at", record.completedAt?.toISOString?.());
  add("Dispatch claimed at", record.dispatchClaimedAt?.toISOString?.()); add("Dispatch started at", record.dispatchStartedAt?.toISOString?.());
  add("Dispatch status", record.dispatchStatus);
  add("Last provider verification", meta.statusReconciliation?.checkedAt);
  add("Refund reference", meta.refundReference || meta.manualRefund?.reference || record.reversalReference);
  add("Refund processed", typeof record.refundProcessed === "boolean" ? String(record.refundProcessed) : undefined);
  if (key === "audit") {
    add("Audit-recorded balance before (ledger unverified)", numeric(record.previousData?.walletBalance));
    add("Audit-recorded balance after (ledger unverified)", numeric(record.newData?.walletBalance));
  } else if (summary.balanceBefore === null) {
    add("Document-recorded balance before (ledger unverified)", numeric(record.balanceBefore));
    add("Document-recorded balance after (ledger unverified)", numeric(record.balanceAfter));
  }
  add("Original transaction ID", id(record.reversedTransactionId)); add("Reversal transaction ID", id(record.reversalTransactionId));
  const notes = ["This is a read-only view of existing records. No payment, provider retry or wallet operation is performed."];
  notes.push("Provider responses are restricted to selected non-sensitive fields; credentials and raw provider payloads are excluded.");
  if (summary.balanceBefore === null) notes.push("No unique, consistent immutable wallet posting was found. Historical balances are not reconstructed.");
  if (key === "ledger") notes.push("Ledger status describes a wallet posting, not independent provider fulfillment.");
  if (key === "audit") notes.push("Legacy audit evidence only: no matching wallet-ledger record was found. No new transaction or wallet credit was created.");
   const ledgerEvents = h.ledger.filter(e => id(e.user) === id(customerId) &&
    (e.reference === row.reference || key === "tx" && id(e.transactionId) === id(record._id)));
   const reversals = ledgerEvents.length ? await Ledger.find({
     user: customerId, reversalOf: { $in: ledgerEvents.map(e => e._id) },
   }).limit(1001).lean() : [];
   if (reversals.length > 1000) throw fail("Linked reversal history exceeds the safe detail limit; request an authorized scoped export.", 422);
   for (const e of reversals) if (!ledgerEvents.some(v => id(v._id) === id(e._id))) ledgerEvents.push(e);
   const commissionTransaction = key === "tx" ? record._id : record.transactionId;
   const commissions = commissionTransaction ? await require("../models/commission.model").find({
     customerId, transactionId: commissionTransaction,
   }).select("_id commissionAmount beneficiaryRole status").limit(101).lean() : key === "commission" ? [record] : [];
   if (commissions.length > 100) throw fail("Commission evidence requires a narrower scoped report.", 422);
   commissions.forEach((entry, i) => add(`Commission allocation ${i + 1}`,
     `${entry._id} | ${entry.beneficiaryRole || "role not recorded"} | ${entry.commissionAmount} | ${entry.status}`));
   const receiver = await User.findById(customerId).select("virtualAccount.accountNumber").lean();
   const account = receiver?.virtualAccount?.accountNumber;
   let webhooks = [];
   if (account && /FUND|DEPOSIT/.test(summary.serviceType)) {
     const references = [row.reference, summary.providerReference, record.providerTransactionId].filter(Boolean);
     webhooks = await require("../models/securewaveWebhook.model").find({
       accountNumber: account, $or: [
         { providerReference: { $in: references } }, { transactionId: { $in: references } },
       ],
     }).select("transactionId providerReference status processedAt createdAt updatedAt")
       .sort({ createdAt: 1 }).limit(1001).lean();
     if (webhooks.length > 1000) throw fail("Webhook evidence exceeds the safe detail limit; request a scoped report.", 422);
   }
   add("Related webhook events", webhooks.length ? `${webhooks.length} receiver-account-bound processing records` : null);
   for (const [i, webhook] of webhooks.entries()) add(`Webhook processing ${i + 1}`,
     `${webhook.transactionId} | ${webhook.status} | ${webhook.createdAt?.toISOString?.() || "timestamp not recorded"} | processed ${webhook.processedAt?.toISOString?.() || "not recorded"}`);
  const related = ledgerEvents.filter(e => e.reversalOf || /REFUND|REVERSAL/.test(e.service)).map(e => ({
    id: "ledger:" + id(e._id), label: e.reversalOf ? "Reversal wallet posting" : "Refund wallet posting",
    status: e.status, amount: numeric(e.amount),
  }));
  return { ...summary, details, notes, related,
    ledgerEvents: ledgerEvents.map(e => ({
      id: id(e._id), reference: safeText(e.reference, 180, false), direction: e.direction, amount: numeric(e.amount),
      balanceBefore: snapshots.validPosting(e) ? e.openingBalance : null,
      balanceAfter: snapshots.validPosting(e) ? e.closingBalance : null,
      createdAt: e.createdAt, serviceType: e.service,
    })) };
}
module.exports = { list, detail, options, safeText, mask, buildPipeline, pipelineFor, sources, fail };
