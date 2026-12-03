"use strict";
// Investigation and append-only review decisions only. No purchase transport,
// worker, wallet writer, job reset, rule updater or correction executor.
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const manifest = require("../config/dataAccountingReviewEvidence.json");
const Transaction = require("../models/transaction.model");
const Ledger = require("../models/ledgerEntry.model");
const Commission = require("../models/commission.model");
const User = require("../models/user.model");
const Rule = require("../models/productCommission.model");
const Audit = require("../models/adminAuditLog.model");
const { Event } = require("../models/profitSharing.models");
const OPERATION = "DATA_ACCOUNTING_REVIEW";
const DECISIONS = new Set(["HOLD_SUPPLIER_EVIDENCE", "FLAG_AMOUNT_MISMATCH", "FLAG_DUPLICATE_CONFLICT",
  "ESCALATE_FINANCE", "APPROVE_VERIFIED_CORRECTION"]);
const id = value => String(value?._id || value || "");
const digest = value => crypto.createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
const error = (status, code, message) => Object.assign(Error(message), { status, code });
const minor = value => typeof value === "number" && Number.isFinite(value) &&
  Number.isSafeInteger(Math.round(value * 100)) && Math.abs(value * 100 - Math.round(value * 100)) < 0.000001
  ? Math.round(value * 100) : null;
const observations = new Map(manifest.records.map(row => [row[0], row]));
const cohortIds = manifest.records.map(row => new mongoose.Types.ObjectId(row[0]));
function supplierReceipt(tx, events) {
  const receipt = events.find(e => e._id === `provider-debit:${tx._id}` &&
    e.kind === "PROVIDER_DEBIT_EVIDENCE" && id(e.transaction) === id(tx));
  const r = receipt?.data;
  if (!r || r.provider !== "TELECOM_ABODE" ||
      r.serviceType !== "DATA" || r.requestReference !== tx.providerRequestId ||
      r.source !== "AUTHENTICATED_PURCHASE_BALANCE_DELTA" ||
      !Number.isSafeInteger(r.supplierDebitKobo) || r.supplierDebitKobo <= 0) return null;
  const canonical = { provider: r.provider, serviceType: r.serviceType, requestReference: r.requestReference,
    supplierDebitKobo: r.supplierDebitKobo, reportedAmountKobo: r.reportedAmountKobo, source: r.source,
    otherDirectCostsKobo: r.otherDirectCostsKobo, expensesVerified: r.expensesVerified };
  return digest(canonical) === r.fingerprint ? r : null;
}
function describe(tx, { ledger = [], commissions = [], events = [], network = [], users = [], rule, duplicateCount = 1 } = {}) {
  const observation = observations.get(id(tx));
  if (!observation) throw error(404, "OUTSIDE_REVIEW_COHORT", "This transaction is not in the approved 31-job review.");
  const linked = ledger.filter(l => id(l.transactionId) === id(tx) || l.reference === tx.reference);
  const awards = commissions.filter(c => id(c.transactionId) === id(tx) || c.transactionReference === tx.reference);
  const ev = events.filter(e => id(e.transaction) === id(tx));
  const networkRows = network.filter(n => id(n.transaction) === id(tx) || id(n.transactionId) === id(tx));
  const debit = linked.filter(l => l.direction === "DEBIT" && l.status === "POSTED");
  const providerDebitReceipts = ev.filter(e => e.kind === "PROVIDER_DEBIT_EVIDENCE");
  const sale = minor(tx.amount), cost = minor(tx.providerResponse?.providerPrice);
  const lookupMatched = digest(String(tx.providerRequestId || "")) === observation[1];
  const receipt = supplierReceipt(tx, ev);
  const sourceConflict = tx.provider !== "TELECOM_ABODE" || tx.serviceType !== "DATA" ||
    tx.status !== "SUCCESSFUL" || tx.dispatchStatus !== "SUCCEEDED";
  const recordConflicts = sourceConflict || duplicateCount > 1 || linked.some(l =>
    (l.transactionId && id(l.transactionId) !== id(tx)) || id(l.user) !== id(tx.customerId)) ||
    awards.length > 0 || networkRows.length > 0 || ev.some(e =>
      ["ACCRUAL", "REVERSAL", "COMPANY_ZERO_PROFIT", "VERIFIED_COMPANY_PROFIT"].includes(e.kind)) ||
    providerDebitReceipts.length > 1 || (providerDebitReceipts.length === 1 && !supplierReceipt(tx, ev));
  const amountMatched = sale !== null && debit.length === 1 && minor(debit[0].amount) === sale &&
    tx.debitLedgerEntryId && id(tx.debitLedgerEntryId) === id(debit[0]);
  const lookupAmountMismatch = lookupMatched && cost !== null && minor(observation[2]) !== cost;
  // Preserve genuine legacy sub-kobo opening/closing balances. Compare the
  // recorded delta within floating-point representation precision, not rounded
  // wallet balances. This function never normalizes or writes either balance.
  const ledgerBalanced = linked.every(l => [l.amount,l.openingBalance,l.closingBalance].every(Number.isFinite) &&
    Math.abs(l.closingBalance-l.openingBalance-(l.direction === "DEBIT" ? -l.amount : l.amount)) <=
      Number.EPSILON * Math.max(1,Math.abs(l.openingBalance),Math.abs(l.closingBalance),l.amount) * 4);
  const noCredits = !linked.some(l => l.direction === "CREDIT");
  const missing = [], flags = [];
  if (!receipt) missing.push("Independently verified transaction-scoped supplier debit/settlement cost; no opening balance or explicit total-debit/fee breakdown was returned by the recorded lookup.");
  if (!lookupMatched) missing.push("The preserved authenticated provider lookup does not match the current provider reference.");
  if (!tx.hierarchyCapturedAt) missing.push("Purchase-time beneficiary hierarchy snapshot.");
  const ruleNewer = !rule?.updatedAt || new Date(rule.updatedAt) > new Date(tx.createdAt);
  if (ruleNewer) missing.push("Original DATA commission rule version effective at purchase; the current mutable rule cannot substitute.");
  if (!amountMatched || !ledgerBalanced) missing.push("An exactly matched and arithmetically balanced posted customer debit.");
  if (recordConflicts || !noCredits) missing.push("Resolve conflicting financial/source records before any correction.");
  if (cost !== null && sale !== null && cost > sale) flags.push("RECORDED_COST_EXCEEDS_CUSTOMER_CHARGE");
  if (cost !== null && sale !== null && cost >= sale) flags.push("NON_POSITIVE_RECORDED_MARGIN_NOT_CERTIFIED");
  if (receipt && receipt.expensesVerified !== true) {
    flags.push("OTHER_DIRECT_EXPENSES_UNVERIFIED");
    missing.push("Other direct company costs and fees have not been independently verified.");
  }
  if (ruleNewer) flags.push("HISTORICAL_RULE_MISSING");
  if (!ledgerBalanced) flags.push("LEDGER_ARITHMETIC_REQUIRES_REVIEW");
  const classification = recordConflicts || !noCredits ? "DUPLICATE_OR_CONFLICTING"
    : !amountMatched || !ledgerBalanced || lookupAmountMismatch ? "AMOUNT_MISMATCH"
    : !receipt ? "SUPPLIER_EVIDENCE_MISSING" : "REQUIRES_MANUAL_FINANCIAL_APPROVAL";
  // Only a proven no-positive-profit proposal is supported here. Positive-profit
  // awards require a separate immutable historical entitlement plan, never a
  // reviewer-entered cost, percentage or "verified" checkbox.
  const approvalEligible = !!receipt && lookupMatched && amountMatched && ledgerBalanced && noCredits &&
    !recordConflicts && !lookupAmountMismatch && !ruleNewer && tx.hierarchyCapturedAt &&
    receipt.supplierDebitKobo >= sale &&
    tx.providerResponse?.dataSuccessEffects?.commission?.status === "BLOCKED";
  const beneficiaries = [["HEAD_OFFICE", null], ["ZONAL_MANAGER", tx.zonalManagerId],
    ["STATE_MANAGER", tx.stateManagerId], ["AGENT", tx.agentId]].map(([role, userId]) => {
    const u = users.find(u => id(u) === id(userId));
    return { role, id: userId ? id(userId) : null,
      name: role === "HEAD_OFFICE" ? "Company retention — not an administrator personal wallet" : u?.fullName || u?.name || "No captured beneficiary",
      currentRole: u?.role || null, currentStatus: u?.status || null, captured: !!tx.hierarchyCapturedAt };
  });
  const job = { jobId: id(tx), purchaseCreatedAt: tx.createdAt, purchaseStatus: tx.status,
    accountingStatus: tx.providerResponse?.dataSuccessEffects?.commission?.status || "UNKNOWN",
    classification, flags, amountCharged: tx.amount, recordedSupplierCost: cost === null ? null : cost / 100,
    providerReportedAmount: lookupMatched ? observation[2] : null,
    verifiedSupplierCost: receipt ? receipt.supplierDebitKobo / 100 : null,
    commissionsCredited: awards.reduce((sum, c) => sum + (["AVAILABLE", "WITHDRAWN"].includes(c.status) ? Number(c.commissionAmount || 0) : 0), 0),
    eligibleCommission: null, missingEvidence: missing,
    recommendation: approvalEligible
      ? "A verified nonpositive-profit/no-award proposal may be individually approved for separate authorized execution. Approval does not settle this job."
      : "Retain the accounting hold. Resolve the listed evidence gaps; do not repurchase, infer fees, replace historical rates or credit a beneficiary.",
    approvalEligible: !!approvalEligible,
    correctionProposal: approvalEligible ? { kind: "VERIFIED_NONPOSITIVE_PROFIT_NO_AWARD",
      plannedCommissionKobo: 0, maximumProfitKobo: sale - receipt.supplierDebitKobo } : null,
    provider: { reference: tx.providerRequestId, lookupAt: manifest.lookupCaptureStartedAt, lookupMatched,
      status: lookupMatched ? "SUCCESS_RECORDED_LOOKUP" : "UNMATCHED_LOOKUP", reportedAmount: lookupMatched ? observation[2] : null,
      supplierDebitVerified: !!receipt, supplierDebit: receipt ? receipt.supplierDebitKobo / 100 : null, proofSource: receipt?.source || null },
    ledger: linked.map(l => ({ id: id(l), direction: l.direction, status: l.status, amount: l.amount,
      reference: l.reference, openingBalance: l.openingBalance, closingBalance: l.closingBalance })),
    commissions: awards.map(c => ({ id: id(c), beneficiaryRole: c.beneficiaryRole, beneficiaryId: id(c.beneficiaryId) || null,
      amount: c.commissionAmount, status: c.status })),
    beneficiaries, historicalRule: { capturedAt: tx.hierarchyCapturedAt, updatedAt: rule?.updatedAt || null,
      updatedAfterPurchase: ruleNewer, ruleDigest: rule ? digest(rule) : null },
    integrity: { singlePostedDebit: debit.length === 1, amountMatched: !!amountMatched,
      ledgerBalanced, noLinkedCredits: noCredits, noCommissionAwards: awards.length === 0,
      duplicateProviderReferences: duplicateCount > 1, recordConflicts } };
  // Sort linked rows before hashing so database query order is immaterial.
  job.ledger.sort((a,b)=>a.id.localeCompare(b.id)); job.commissions.sort((a,b)=>a.id.localeCompare(b.id));
  job.evidenceDigest = digest({ job, eventFingerprints: ev.map(e => [id(e),e.data?.fingerprint || null]).sort(),
    networkIds: networkRows.map(id).sort(), originalReference: tx.reference, debitLedgerEntryId: id(tx.debitLedgerEntryId) });
  return job;
}
async function load() {
  const txs = await Transaction.find({ _id: { $in: cohortIds } }).lean().maxTimeMS(8000);
  if (txs.length !== 31) throw error(503, "COHORT_INCOMPLETE", "The complete 31-job cohort could not be read.");
  const refs = txs.map(t => t.reference), providerRefs = txs.map(t => t.providerRequestId).filter(Boolean);
  const beneficiaryIds = [...new Set(txs.flatMap(t => [t.agentId,t.stateManagerId,t.zonalManagerId]).filter(Boolean).map(id))];
  const [ledger, commissions, events, users, rule, duplicateRows, network] = await Promise.all([
    Ledger.find({ $or: [{ transactionId: { $in: cohortIds } }, { reference: { $in: refs } }] }).lean().maxTimeMS(8000),
    Commission.find({ $or: [{ transactionId: { $in: cohortIds } }, { transactionReference: { $in: refs } }] }).lean().maxTimeMS(8000),
    Event.find({ transaction: { $in: cohortIds } }).lean().maxTimeMS(8000),
    User.find({ _id: { $in: beneficiaryIds } }).select("_id fullName name role status").lean().maxTimeMS(8000),
    Rule.findOne({ serviceType: "DATA", productCode: "DATA" }).lean().maxTimeMS(8000),
    Transaction.aggregate([{ $match: { provider: "TELECOM_ABODE", providerRequestId: { $in: providerRefs } } },
      { $group: { _id: "$providerRequestId", n: { $sum: 1 } } }]).option({ maxTimeMS: 8000 }),
    mongoose.connection.collection("networkcommissionledger").find({ $or: [
      { transaction: { $in: cohortIds } }, { transactionId: { $in: cohortIds } }] }, { maxTimeMS: 8000 }).toArray(),
  ]);
  return txs.sort((a,b)=>id(a).localeCompare(id(b))).map(tx => describe(tx, {
    ledger, commissions, events, users, rule, network,
    duplicateCount: duplicateRows.find(r => r._id === tx.providerRequestId)?.n || 0 }));
}
const safeReview = doc => ({ id: id(doc), actorId: id(doc.actorId), actorRole: doc.actorRole,
  actorName: doc.actorName, createdAt: doc.createdAt, decision: doc.metadata.decision, note: doc.reason,
  evidenceDigest: doc.metadata.evidenceDigest, evidenceSnapshot: doc.metadata.evidenceSnapshot || null,
  proposal: doc.metadata.proposal || null, execution: "NOT_EXECUTED" });
async function history(jobId, cursor) {
  if (!observations.has(jobId)) throw error(404, "OUTSIDE_REVIEW_COHORT", "Job not found in the approved cohort.");
  const tx = await Transaction.findById(jobId).select("customerId").lean();
  if (!tx) throw error(404, "JOB_NOT_FOUND", "Job not found.");
  const query = { targetUserId: tx.customerId, "metadata.operation": OPERATION,
    "metadata.transactionId": new mongoose.Types.ObjectId(jobId) };
  if (cursor) {
    let parsed;
    try { parsed = JSON.parse(Buffer.from(cursor,"base64url").toString()); } catch (_) {}
    if (!parsed || !mongoose.isObjectIdOrHexString(parsed.id) || !Number.isFinite(Date.parse(parsed.at)))
      throw error(400, "INVALID_CURSOR", "Invalid review history cursor.");
    const at = new Date(parsed.at);
    query.$or = [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: new mongoose.Types.ObjectId(parsed.id) } }];
  }
  const rows = await Audit.find(query).sort({ createdAt:-1,_id:-1 }).limit(51).lean().maxTimeMS(8000);
  const last = rows[49];
  return { reviews: rows.slice(0,50).map(safeReview), nextReviewCursor: rows.length > 50
    ? Buffer.from(JSON.stringify({ at:last.createdAt,id:id(last) })).toString("base64url") : null };
}
async function decide({ jobId, actor, body, key }) {
  if (!observations.has(jobId)) throw error(404, "OUTSIDE_REVIEW_COHORT", "Job not found in the approved cohort.");
  if (actor?.role !== "HEAD_OFFICE") throw error(403, "HEAD_OFFICE_REQUIRED", "Head Office authorization is required.");
  if (!body || Object.keys(body).some(k => !["decision","note","evidenceDigest"].includes(k)) ||
      !DECISIONS.has(body.decision) || typeof body.note !== "string" || body.note.trim().length < 10 ||
      body.note.length > 500 || !/^[a-f0-9]{64}$/.test(body.evidenceDigest || "") ||
      !/^[A-Za-z0-9._:-]{12,120}$/.test(key || "") ||
      /(?:password|passcode|pin|otp|secret|api.?key|token)\s*[:=]|Bearer\s|(?:sk|re)_[A-Za-z0-9]{12}/i.test(body.note))
    throw error(400, "INVALID_REVIEW", "Provide a valid decision, 10–500 character non-secret reason, current evidence digest and idempotency key.");
  const reviewId = new mongoose.Types.ObjectId(digest(`data-accounting-review:${id(actor)}:${jobId}:${key}`).slice(0,24));
  const requestDigest = digest({ actor: id(actor), jobId, ...body, note: body.note.trim() });
  const previous = await Audit.findById(reviewId).lean();
  if (previous) {
    if (previous.metadata?.requestDigest !== requestDigest) throw error(409, "IDEMPOTENCY_CONFLICT", "This key was already used for a different review.");
    return safeReview(previous);
  }
  const job = (await load()).find(j => j.jobId === jobId);
  if (body.evidenceDigest !== job.evidenceDigest) throw error(409, "STALE_EVIDENCE", "Evidence changed. Reload this job before reviewing.");
  if (body.decision === "APPROVE_VERIFIED_CORRECTION" && !job.approvalEligible)
    throw error(409, "ENTITLEMENT_UNVERIFIED", "No server-verified correction proposal is available. The hold must remain.");
  const tx = await Transaction.findById(jobId).select("customerId").lean();
  try {
    const doc = await Audit.create({ _id: reviewId, actorId: actor._id, actorRole: actor.role,
      actorName: actor.fullName || actor.name || "", targetUserId: tx.customerId,
      action: "FINTECH_OPERATION", reason: body.note.trim(), status:"SUCCESSFUL",
      metadata: { operation: OPERATION, transactionId: tx._id, decision: body.decision,
        evidenceDigest: job.evidenceDigest, requestDigest,
        proposal: body.decision === "APPROVE_VERIFIED_CORRECTION" ? job.correctionProposal : null,
        evidenceSnapshot: job, execution: "NOT_EXECUTED", financialWrites: 0 } });
    return safeReview(doc);
  } catch (e) {
    if (e.code !== 11000) throw e;
    const existing = await Audit.findById(reviewId).lean();
    if (existing?.metadata?.requestDigest !== requestDigest) throw error(409, "IDEMPOTENCY_CONFLICT", "This key belongs to another review.");
    return safeReview(existing);
  }
}
function totals(jobs) {
  const count = kind => jobs.filter(j => j.classification === kind).length;
  return { jobs:jobs.length, fullyReconciled:count("FULLY_VERIFIED_RECONCILED"),
    supplierEvidenceMissing:count("SUPPLIER_EVIDENCE_MISSING"), amountMismatch:count("AMOUNT_MISMATCH"),
    duplicateOrConflicting:count("DUPLICATE_OR_CONFLICTING"), requiresManualApproval:count("REQUIRES_MANUAL_FINANCIAL_APPROVAL"),
    customerCharged:jobs.reduce((n,j)=>n+j.amountCharged,0),
    recordedSupplierCosts:jobs.reduce((n,j)=>n+(j.recordedSupplierCost||0),0),
    verifiedSupplierCosts:jobs.every(j=>j.verifiedSupplierCost!==null) ? jobs.reduce((n,j)=>n+j.verifiedSupplierCost,0) : null,
    commissionsCredited:jobs.reduce((n,j)=>n+j.commissionsCredited,0) };
}
module.exports = { load, history, decide, totals, describe, supplierReceipt, digest, cohortIds };
