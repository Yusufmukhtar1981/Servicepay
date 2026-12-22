const crypto = require("node:crypto");
const mongoose = require("mongoose");
const User = require("../models/user.model");
const Audit = require("../models/adminAuditLog.model");
const securewave = require("./securewave.controller");
const { getAdapter } = require("../services/virtualAccountProviders");
const access = require("../services/operationsControlAccess.service");

const REQUESTED = "VIRTUAL_ACCOUNT_GENERATION_REQUESTED";
const RESULT = "VIRTUAL_ACCOUNT_GENERATION_RESULT";
const PAYSTACK_REQUESTED = "PAYSTACK_VIRTUAL_ACCOUNT_GENERATION_REQUESTED";
const PAYSTACK_RESULT = "PAYSTACK_VIRTUAL_ACCOUNT_GENERATION_RESULT";
const PAYSTACK_SYNCED = "PAYSTACK_VIRTUAL_ACCOUNT_STATUS_SYNCED";
const safeRetry = new Set(["PROVIDER_ACCESS_REJECTED", "CONFIGURATION_UNAVAILABLE"]);
const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });
// Include the private claim ID for eligibility without mixing a parent projection
// with its child path (MongoDB rejects that as a projection collision).
const select = "fullName phone email role status isDeleted deletedAt " +
  ["provider", "accountNumber", "accountName", "bankName", "bankCode", "status",
    "failureReason", "createdAt", "updatedAt", "customerReference", "providerCustomerId",
    "isDeleted", "deletedAt", "deletedBy"].map(key => `virtualAccount.${key}`).join(" ") +
  " " +
  ["provider", "accountNumber", "accountName", "bankName", "bankCode", "status",
    "failureReason", "createdAt", "updatedAt", "customerReference", "providerCustomerId",
    "providerAccountId", "accountReference"].map(key => `virtualAccountsByProvider.PAYSTACK.${key}`).join(" ") +
  " +virtualAccount.creationAttemptId +virtualAccountsByProvider.PAYSTACK.creationAttemptId";

async function target(req, permission) {
  await access.assertActor(req, permission);
  if (!mongoose.isValidObjectId(req.params.id)) throw fail(400, "Invalid customer ID.");
  const user = await User.findOne({ _id: req.params.id, role: "CUSTOMER" }).select(select);
  if (!user) throw fail(404, "Customer account not found.");
  return user;
}

function eligibility(user) {
  const va = user.virtualAccount || {};
  const result = (reason, requiresReconciliation = false, canGenerate = false, canRetry = false) =>
    ({ reason, requiresReconciliation, canGenerate, canRetry });
  if (user.isDeleted || user.deletedAt || user.status !== "ACTIVE") {
    return result("Generation is unavailable for deleted, blocked or inactive customers.");
  }
  // Preserve every assigned number, even if legacy status or formatting is invalid.
  if (String(va.accountNumber || "").trim()) return result("An account number is already assigned. It will not be replaced.");
  const priorEvidence = va.customerReference || va.providerCustomerId || va.createdAt;
  const incompleteAttempt = (!va.status || va.status === "NOT_CREATED") &&
    (va.creationAttemptId || va.failureReason || va.updatedAt);
  if (va.isDeleted || va.deletedAt || va.deletedBy || priorEvidence || incompleteAttempt ||
      va.status && !["NOT_CREATED", "FAILED"].includes(va.status) ||
      va.status === "FAILED" && !safeRetry.has(va.failureReason)) {
    return result("The previous outcome requires provider confirmation. Do not create another account.", true);
  }
  if (!String(user.fullName || "").trim() ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(user.email || "").trim()) ||
      !/^\d{11}$/.test(String(user.phone || "").trim())) {
    return result("A customer name, valid email and 11-digit phone are required by the existing integration.");
  }
  if (va.status === "FAILED") {
    return result(va.failureReason === "PROVIDER_ACCESS_REJECTED"
      ? "SecureWave rejected API access or the outbound IP. Retry only after authorization is restored."
      : "Provider configuration was unavailable before dispatch. Retry only after configuration is restored.",
    false, false, true);
  }
  return result("Eligible under the existing SecureWave customer identity requirements.", false, true);
}

function accountView(va = {}) {
  const keys = ["provider", "accountNumber", "accountName", "bankName", "bankCode", "createdAt", "updatedAt"];
  const view = Object.fromEntries(keys.map(key => [key, va[key] || null]));
  view.status = va.status || "NOT_CREATED";
  view.failureReason = va.failureReason
    ? safeRetry.has(va.failureReason) ? va.failureReason : "PROVIDER_OUTCOME_UNCONFIRMED"
    : null;
  return view;
}

function resolvePaystackRecord(user) {
  const byProv = user?.virtualAccountsByProvider?.PAYSTACK;
  if (byProv && (byProv.accountNumber || byProv.status || byProv.providerCustomerId)) {
    return byProv;
  }
  if (String(user?.virtualAccount?.provider || "").toUpperCase() === "PAYSTACK") {
    return user.virtualAccount;
  }
  return {};
}

function paystackAccountView(ps = {}) {
  const keys = ["provider", "accountNumber", "accountName", "bankName", "bankCode", "providerCustomerId", "providerAccountId", "createdAt", "updatedAt"];
  const view = Object.fromEntries(keys.map(key => [key, ps[key] || null]));
  view.provider = ps.provider || "PAYSTACK";
  view.status = ps.status || (ps.accountNumber ? "ACTIVE" : "NOT_CREATED");
  view.failureReason = ps.failureReason || null;
  return view;
}

function paystackEligibility(user) {
  const ps = resolvePaystackRecord(user);
  const res = (reason, { canGenerate = false, canRetry = false, canCheckStatus = true, requiresReconciliation = false, alreadyExists = false } = {}) =>
    ({ reason, canGenerate, canRetry, canCheckStatus, requiresReconciliation, alreadyExists, lookupSupported: true, preferredBank: "Wema Bank" });

  if (user.isDeleted || user.deletedAt || user.status !== "ACTIVE") {
    return res("Paystack Wema Bank generation is unavailable for deleted, blocked, or inactive customers.", { canCheckStatus: false });
  }
  if (String(ps.accountNumber || "").trim()) {
    return res("A Paystack Wema Bank Dedicated Virtual Account is already assigned to this customer.", { alreadyExists: true });
  }
  const adapter = getAdapter("PAYSTACK");
  const readiness = adapter?.getReadiness ? adapter.getReadiness() : { productionReady: false, readinessReasons: ["Paystack adapter unavailable."] };
  if (!readiness.productionReady) {
    return res((readiness.readinessReasons || ["Paystack Dedicated Virtual Accounts are not configured."]).join(" "), { canCheckStatus: readiness.credentialsConfigured === true });
  }
  if (!String(user.fullName || "").trim() ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(user.email || "").trim()) ||
      !/^\d{11}$/.test(String(user.phone || "").trim())) {
    return res("Customer full name, valid email address, and 11-digit phone number are required before generating a Paystack Wema Bank account.");
  }
  if (ps.status === "PENDING") {
    return res("A Paystack generation attempt is pending confirmation. Run Check Account Status before retrying.", { requiresReconciliation: true });
  }
  if (ps.status === "FAILED") {
    return res("Previous Paystack generation failed. You may Check Account Status or Retry Failed Generation.", { canRetry: true });
  }
  return res("Customer meets requirements for Paystack Wema Bank Dedicated Virtual Account generation.", { canGenerate: true });
}

async function snapshot(user, before, req) {
  const allActions = [REQUESTED, RESULT, PAYSTACK_REQUESTED, PAYSTACK_RESULT, PAYSTACK_SYNCED];
  const query = { targetUserId: user._id, action: { $in: allActions } };
  if (before) {
    if (!mongoose.isValidObjectId(before)) throw fail(400, "Invalid history cursor.");
    const anchor = await Audit.findOne({ _id: before, targetUserId: user._id,
      action: { $in: allActions } }).select("createdAt");
    if (!anchor) throw fail(400, "Invalid history cursor.");
    query.$or = [{ createdAt: { $lt: anchor.createdAt } },
      { createdAt: anchor.createdAt, _id: { $lt: anchor._id } }];
  }
  const rows = await Audit.find(query).sort({ createdAt: -1, _id: -1 }).limit(51).lean();
  const history = rows.slice(0, 50).map(row => ({
    id: String(row._id), action: row.action, actorName: row.actorName,
    reason: row.reason, createdAt: row.createdAt,
    provider: row.metadata?.provider || (String(row.action || "").startsWith("PAYSTACK_") ? "PAYSTACK" : "SECUREWAVENG"),
    outcome: row.metadata?.outcome || "REQUEST_RECORDED",
    requestId: row.metadata?.requestId || null,
  }));
  const permittedToGenerate = req?.user?.role === "HEAD_OFFICE" ||
    access.permitted(req || {}, access.CAPABILITIES.virtualAccountsGenerate);
  const availability = eligibility(user);
  const psAvailability = paystackEligibility(user);
  return {
    customer: { fullName: user.fullName, phone: user.phone, email: user.email || null },
    virtualAccount: accountView(user.virtualAccount),
    eligibility: { ...availability,
      canGenerate: permittedToGenerate && availability.canGenerate,
      canRetry: permittedToGenerate && availability.canRetry },
    paystackVirtualAccount: paystackAccountView(resolvePaystackRecord(user)),
    paystackEligibility: { ...psAvailability,
      canGenerate: permittedToGenerate && psAvailability.canGenerate,
      canRetry: permittedToGenerate && psAvailability.canRetry },
    history, nextCursor: rows.length > 50 ? String(rows[49]._id) : null,
    // SecureWave lookup-by-customer is unsupported; Paystack lookup IS supported via check-status.
    lookupSupported: false,
    paystackLookupSupported: true,
  };
}

function error(res, err) {
  return res.status(err.statusCode || 503).json({
    success: false,
    message: err.statusCode ? err.message
      : "Unable to complete this operation. Refresh account status before attempting another request.",
  });
}

exports.get = async (req, res) => {
  try {
    const user = await target(req, access.CAPABILITIES.virtualAccountsView);
    return res.json({ success: true, data: await snapshot(user, req.query?.before, req) });
  } catch (err) { return error(res, err); }
};

exports.generate = async (req, res) => {
  try {
    const user = await target(req, access.CAPABILITIES.virtualAccountsGenerate);
    if (!req.body || Object.keys(req.body).some(key => !["reason", "requestId"].includes(key))) {
      throw fail(400, "Only an administrative reason and request ID are accepted.");
    }
    const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";
    const requestId = req.body.requestId;
    if (reason.length < 5 || reason.length > 500 || /[\x00-\x1f]/.test(reason)) {
      throw fail(400, "A reason of 5 to 500 characters is required.");
    }
    if (typeof requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestId)) {
      throw fail(400, "A valid unique request ID is required.");
    }
    // Deterministic _id uses MongoDB's existing unique _id index. No new collection
    // or production index migration is needed for durable request replay protection.
    const intentId = new mongoose.Types.ObjectId(crypto.createHash("sha256")
      .update(`admin-virtual-account:${user._id}:${requestId.toLowerCase()}`).digest("hex").slice(0, 24));
    const intent = await Audit.findById(intentId).select("_id");
    if (intent) return res.json({ success: true, message: "Request already recorded. Current account status returned.",
      data: await snapshot(user, undefined, req) });
    if (user.isDeleted || user.deletedAt || user.status !== "ACTIVE") {
      throw fail(403, "Generation is unavailable for deleted, blocked or inactive customers.");
    }
    if (user.virtualAccount?.accountNumber) {
      return res.json({ success: true, message: "Existing account returned without creating another account.",
        data: await snapshot(user, undefined, req) });
    }
    const allowed = eligibility(user);
    if (!allowed.canGenerate && !allowed.canRetry) {
      return res.status(allowed.requiresReconciliation ? 409 : 400).json({
        success: false, message: allowed.reason, data: await snapshot(user, undefined, req),
      });
    }
    const recent = await Audit.countDocuments({ targetUserId: user._id, action: REQUESTED,
      createdAt: { $gt: new Date(Date.now() - 15 * 60 * 1000) } });
    if (recent >= 5) throw fail(429, "Too many generation attempts. Check the existing status before retrying later.");
    const audit = {
      actorId: req.user._id, actorRole: req.user.role, actorName: req.user.fullName || "",
      targetUserId: user._id, targetUserName: user.fullName, reason,
    };
    try {
      // Fail closed: do not contact the provider unless immutable intent is saved.
      await Audit.create({ ...audit, _id: intentId, action: REQUESTED,
        metadata: { requestId, outcome: "REQUEST_RECORDED" } });
    } catch (err) {
      if (err.code !== 11000) throw err;
      const current = await User.findById(user._id).select(select);
      return res.json({ success: true, data: await snapshot(current, undefined, req) });
    }
    let status = 500;
    // Reuse the exact customer controller and its atomic provisioning claim.
    // Keep the original authenticated staff request intact for authorization/audit.
    const result = {
      status(code) { status = code; return this; },
      json() { return this; },
    };
    await securewave.generateVirtualAccount({ user: { _id: user._id }, body: {} }, result);
    const current = await User.findById(user._id).select(select);
    const va = current?.virtualAccount || {};
    const outcome = va.accountNumber ? "ACCOUNT_AVAILABLE"
      : va.status === "PENDING" ? "PROVIDER_CONFIRMATION_REQUIRED"
      : va.status === "FAILED" && safeRetry.has(va.failureReason) ? va.failureReason
      : status === 409 ? "CONCURRENT_REQUEST_OR_RECONCILIATION_REQUIRED" : "GENERATION_NOT_COMPLETED";
    await Audit.create({ ...audit, action: RESULT, metadata: {
      requestId, intentId: String(intentId), outcome, responseStatus: status,
    } });
    const data = await snapshot(current, undefined, req);
    if (status >= 400) return res.status(status).json({
      success: false,
      message: data.eligibility.reason,
      data,
    });
    return res.status(status).json({ success: true, data });
  } catch (err) { return error(res, err); }
};

exports.generatePaystack = async (req, res) => {
  try {
    const user = await target(req, access.CAPABILITIES.virtualAccountsGenerate);
    const allowedKeys = new Set(["reason", "requestId", "bvn", "bankAccountNumber", "bankCode"]);
    if (!req.body || Object.keys(req.body).some(key => !allowedKeys.has(key))) {
      throw fail(400, "Only administrative reason, request ID, and optional Paystack KYC fields are accepted.");
    }
    const reason = typeof req.body.reason === "string" ? req.body.reason.trim() : "";
    const requestId = req.body.requestId;
    if (reason.length < 5 || reason.length > 500 || /[\x00-\x1f]/.test(reason)) {
      throw fail(400, "A reason of 5 to 500 characters is required.");
    }
    if (typeof requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestId)) {
      throw fail(400, "A valid unique request ID is required.");
    }
    const intentId = new mongoose.Types.ObjectId(crypto.createHash("sha256")
      .update(`admin-paystack-dva:${user._id}:${requestId.toLowerCase()}`).digest("hex").slice(0, 24));
    const intent = await Audit.findById(intentId).select("_id");
    if (intent) {
      return res.json({ success: true, message: "Request already recorded. Current Paystack account status returned.",
        data: await snapshot(user, undefined, req) });
    }
    const existingPs = resolvePaystackRecord(user);
    if (existingPs?.accountNumber) {
      return res.json({ success: true, message: "Existing Paystack Wema Bank account returned without creating a duplicate.",
        data: await snapshot(user, undefined, req) });
    }
    const allowed = paystackEligibility(user);
    if (!allowed.canGenerate && !allowed.canRetry) {
      return res.status(allowed.requiresReconciliation ? 409 : 400).json({
        success: false, message: allowed.reason, data: await snapshot(user, undefined, req),
      });
    }
    const recent = await Audit.countDocuments({ targetUserId: user._id, action: PAYSTACK_REQUESTED,
      createdAt: { $gt: new Date(Date.now() - 15 * 60 * 1000) } });
    if (recent >= 5) throw fail(429, "Too many Paystack generation attempts. Check Account Status before retrying later.");

    const audit = {
      actorId: req.user._id, actorRole: req.user.role, actorName: req.user.fullName || "",
      targetUserId: user._id, targetUserName: user.fullName, reason,
    };
    try {
      await Audit.create({ ...audit, _id: intentId, action: PAYSTACK_REQUESTED,
        metadata: { provider: "PAYSTACK", requestId, outcome: "REQUEST_RECORDED" } });
    } catch (err) {
      if (err.code !== 11000) throw err;
      const current = await User.findById(user._id).select(select);
      return res.json({ success: true, data: await snapshot(current, undefined, req) });
    }

    let status = 500;
    let payload = null;
    const result = {
      status(code) { status = code; return this; },
      json(body) { payload = body; return this; },
    };
    await securewave.generateVirtualAccount({
      user: { _id: user._id },
      body: {
        provider: "PAYSTACK",
        consentAccepted: true,
        ...(req.body.bvn ? { bvn: req.body.bvn } : {}),
        ...(req.body.bankAccountNumber ? { bankAccountNumber: req.body.bankAccountNumber } : {}),
        ...(req.body.bankCode ? { bankCode: req.body.bankCode } : {}),
      },
    }, result);

    const current = await User.findById(user._id).select(select);
    const ps = resolvePaystackRecord(current);
    const outcome = ps.accountNumber ? "ACCOUNT_AVAILABLE"
      : ps.status === "PENDING" ? "PROVIDER_CONFIRMATION_REQUIRED"
      : ps.failureReason || (status === 409 ? "CONCURRENT_REQUEST_OR_RECONCILIATION_REQUIRED" : "GENERATION_NOT_COMPLETED");
    await Audit.create({ ...audit, action: PAYSTACK_RESULT, metadata: {
      provider: "PAYSTACK", requestId, intentId: String(intentId), outcome, responseStatus: status,
      accountNumberLast4: ps.accountNumber ? String(ps.accountNumber).slice(-4) : null,
    } });
    const data = await snapshot(current, undefined, req);
    if (status >= 400) {
      return res.status(status).json({
        success: false,
        message: payload?.message || data.paystackEligibility.reason,
        code: payload?.code || null,
        data,
      });
    }
    return res.status(status).json({
      success: true,
      message: payload?.message || "Paystack Wema Bank Dedicated Virtual Account is active.",
      data,
    });
  } catch (err) { return error(res, err); }
};

exports.checkPaystackStatus = async (req, res) => {
  try {
    const user = await target(req, access.CAPABILITIES.virtualAccountsView);
    const adapter = getAdapter("PAYSTACK");
    if (!adapter?.checkAccountStatus) {
      throw fail(503, "Paystack status lookup is unavailable.");
    }
    const existingPs = resolvePaystackRecord(user);
    const lookup = await adapter.checkAccountStatus({
      email: user.email,
      providerCustomerId: existingPs?.providerCustomerId || null,
    });

    let message = "Paystack status checked.";
    if (lookup?.authoritative && lookup.exists === true && lookup.account?.accountNumber) {
      const acc = lookup.account;
      const now = new Date();
      const record = {
        provider: "PAYSTACK",
        accountNumber: acc.accountNumber,
        accountName: acc.accountName || user.fullName,
        bankName: acc.bankName || "Wema Bank",
        bankCode: acc.bankCode || "wema-bank",
        accountReference: acc.accountReference || undefined,
        customerReference: acc.customerReference || undefined,
        providerAccountId: acc.providerAccountId || null,
        providerCustomerId: acc.providerCustomerId || null,
        status: "ACTIVE",
        failureReason: null,
        createdAt: existingPs?.createdAt || now,
        updatedAt: now,
      };
      const updateDoc = { "virtualAccountsByProvider.PAYSTACK": record };
      if (!user.virtualAccount?.accountNumber) {
        updateDoc.virtualAccount = record;
      }
      await User.updateOne({ _id: user._id }, { $set: updateDoc });
      await Audit.create({
        actorId: req.user._id, actorRole: req.user.role, actorName: req.user.fullName || "",
        targetUserId: user._id, targetUserName: user.fullName,
        action: PAYSTACK_SYNCED, reason: "Verified existing Paystack Wema Bank virtual account via provider status check.",
        metadata: { provider: "PAYSTACK", outcome: "ACCOUNT_SYNCED", accountNumberLast4: String(acc.accountNumber).slice(-4) },
      }).catch(() => {});
      message = "Existing Paystack Wema Bank virtual account retrieved and synced.";
    } else if (lookup?.authoritative && lookup.exists === false) {
      if (existingPs?.status === "PENDING") {
        await User.updateOne(
          { _id: user._id, "virtualAccountsByProvider.PAYSTACK.accountNumber": { $in: [null, ""] } },
          { $set: { "virtualAccountsByProvider.PAYSTACK.status": "NOT_CREATED", "virtualAccountsByProvider.PAYSTACK.failureReason": null, "virtualAccountsByProvider.PAYSTACK.updatedAt": new Date() } }
        );
      }
      message = "Paystack confirmed no Dedicated Virtual Account exists yet for this customer.";
    } else {
      message = "Paystack status check could not confirm account state right now. Please try again shortly.";
    }

    const refreshed = await User.findById(user._id).select(select);
    return res.json({
      success: true,
      message,
      lookup: { authoritative: lookup?.authoritative === true, exists: lookup?.exists ?? null },
      data: await snapshot(refreshed, undefined, req),
    });
  } catch (err) { return error(res, err); }
};

// One eligibility authority for individual actions, directory rows and bulk jobs.
exports.accountEligibility = eligibility;
exports.paystackEligibility = paystackEligibility;
exports.accountProjection = select;
exports.accountView = accountView;
