"use strict";
const express = require("express");
const jwt = require("jsonwebtoken");
const crypto = require("node:crypto");
const { protect } = require("../middleware/auth.middleware");
const { loadStaffRole, requirePermission, requireAnyPermission, requireExplicitPermission,
  requireTargetUserScope, scopeFilterFor } = require("../middleware/staffPermission.middleware");
const { STAFF_PERMISSIONS: P } = require("../config/staffPermissions");
const history = require("../services/adminTransactionHistory.service");
const records = require("../services/centralCustomerRecords.service");
const Requests = require("../models/officialRecordsRequest.model");
const Audit = require("../models/adminAuditLog.model");
const router = express.Router();
router.use(protect, loadStaffRole, (req, res, next) => {
  if (!req.staffAccess?.isHeadOffice || String(req.user.role).toUpperCase() !== "HEAD_OFFICE") {
    return res.status(403).json({ success: false, message: "Head Office authorization is required." });
  }
  res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  next();
});
const wrap = work => async (req, res) => {
  try { await work(req, res); }
  catch (e) { res.status(e.status || 500).json({ success: false,
    message: e.status ? e.message : "Unable to load protected records. No financial changes were made." }); }
};
const scope = req => scopeFilterFor(req.staffAccess);
// Defense in depth: retain the existing target guard and independently require
// the CUSTOMER role and the trusted database scope before returning records.
const scopedCustomer = [requireTargetUserScope("customerId"), async (req, res, next) => {
  try {
    const exists = await require("../models/user.model").exists({ $and: [
      { _id: records.oid(req.params.customerId), role: "CUSTOMER" }, scope(req),
    ] });
    if (!exists) return res.status(404).json({ success: false, message: "Customer record not found in your authorized scope." });
    next();
  } catch (e) {
    res.status(e.status || 503).json({ success: false,
      message: e.status ? e.message : "Customer scope could not be verified. No records were returned." });
  }
}];
const headOffice = (req, res, next) => req.staffAccess.isHeadOffice === true
  ? next() : res.status(403).json({ success: false, message: "Head Office authorization is required." });
const fresh = (req, res, next) => {
  // Same signed token and revocation checks as protect; no alternate login path.
  try {
    const token = String(req.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const claims = jwt.verify(token, process.env.JWT_SECRET);
    const age = Date.now() / 1000 - claims.iat;
    if (!Number.isFinite(age) || age < -30 || age > 900) throw Error("expired");
    next();
  } catch (_) {
    res.status(401).json({ success: false, code: "RECENT_ADMIN_LOGIN_REQUIRED",
      message: "Sign in again using the normal secure Admin login before this sensitive operation." });
  }
};
const transactionRead = requireAnyPermission(P.TRANSACTION_INTELLIGENCE_VIEW, P.TRANSACTIONS_VIEW);
router.get("/transactions", transactionRead, wrap(async (req, res) => {
  const data = await history.list(req.query, false, scope(req));
  await records.log(req, "TRANSACTION_SEARCH_VIEWED", req.query.customerId || null,
    { resultCount: data.items.length, filtered: true });
  res.json({ success: true, data });
}));
router.get("/transactions/export.csv", transactionRead,
  fresh, wrap(async (req, res) => {
    const data = await history.list(req.query, true, scope(req));
    const content = "\ufeff" + [["Entry ID", "Customer ID", "Customer", "Reference", "Date",
      "Service", "Status", "Direction", "Amount", "Fees", "Balance before", "Balance after"],
      ...data.items.map(r => [r.id, r.customer.id, r.customer.name, r.reference,
        r.createdAt?.toISOString?.() || r.createdAt, r.serviceType, r.status,
        r.direction, r.amount, r.fee, r.balanceBefore, r.balanceAfter])]
      .map(row => row.map(records.csvCell).join(",")).join("\r\n") + "\r\n";
    await records.log(req, "TRANSACTION_RECORDS_EXPORTED", null, { rows: data.items.length,
      sha256: crypto.createHash("sha256").update(content).digest("hex") });
    res.type("text/csv").set("Content-Disposition", 'attachment; filename="servicepay-central-records.csv"').send(content);
  }));
router.get("/transactions/:entryId", transactionRead, wrap(async (req, res) => {
  const data = await history.detail(req.params.entryId, scope(req));
  await records.log(req, "TRANSACTION_DETAILS_VIEWED", data.customer?.id,
    { entryId: data.id });
  res.json({ success: true, data });
}));
router.get("/customers/:customerId/history", requirePermission(P.CUSTOMER360_FINANCIAL),
  scopedCustomer, wrap(async (req, res) => {
    const data = await history.list({ ...req.query, customerId: req.params.customerId }, false, scope(req));
    await records.log(req, "CUSTOMER_HISTORY_VIEWED", req.params.customerId);
    res.json({ success: true, data });
  }));
const sections = {
  personal: { model: "../models/user.model", owner: "_id",
    fields: "fullName phone email address gender dateOfBirth nationality occupation zone state lga createdAt updatedAt", permission: P.CUSTOMER360_VIEW },
  account: { model: "../models/user.model", owner: "_id",
    fields: "customerId accountNumber status kycVerified createdAt updatedAt zone state lga virtualAccount.accountNumber virtualAccount.accountName virtualAccount.bankName virtualAccount.status", permission: P.CUSTOMER360_VIEW },
  kyc: { model: "../models/kycProfile.model", owner: "user",
    // This new Head Office-only view exposes status, never identity numbers or
    // private documents. Existing full KYC tooling keeps its own permissions.
    fields: "level requestedLevel status rejectionReason ninVerified ninVerifiedAt bvnVerified bvnVerifiedAt createdAt updatedAt", permission: P.CUSTOMER360_VIEW },
  wallet: { model: "../models/ledgerEntry.model", owner: "user",
    fields: "reference service direction amount openingBalance closingBalance status createdAt reversalOf transactionId",
    permission: P.CUSTOMER360_FINANCIAL },
  referrals: { model: "../models/commission.model", owner: "customerId",
    fields: "reference serviceType transactionAmount commissionRate commissionAmount beneficiaryId beneficiaryRole status createdAt updatedAt transactionId",
    permission: P.CUSTOMER360_FINANCIAL },
  support: { model: "../models/fintechCase.model", owner: "customer",
    fields: "caseReference type category subject description status priority transactionContext createdAt updatedAt",
    permission: P.SUPPORT_VIEW },
  security: { model: "../models/loginSecurityEvent.model", owner: "user",
    // Allowlisted event metadata only; no passwords, tokens or session secrets.
    fields: "eventType outcome severity workflowStatus actor ipAddress userAgent createdAt", permission: P.CUSTOMER360_VIEW },
  actions: { model: "../models/adminAuditLog.model", owner: "targetUserId",
    fields: "actorId actorRole action reason status createdAt previousData.walletBalance newData.walletBalance previousData.status newData.status metadata.reference metadata.amount metadata.operation metadata.before.status metadata.after.status",
    permission: P.AUDIT_VIEW },
};
router.get("/customers/:customerId/sections/:section", requirePermission(P.CUSTOMER360_VIEW),
  scopedCustomer, (req, res, next) => {
    const def = sections[req.params.section];
    if (!def || !def.permission) return res.status(404).json({ success: false, message: "Unknown records section." });
    (def.explicit ? requireExplicitPermission(def.permission) : requirePermission(def.permission))(req, res, next);
  }, wrap(async (req, res) => {
    const def = sections[req.params.section], model = require(def.model);
    const page = Number(req.query.page || 1);
    if (!Number.isInteger(page) || page < 1 || page > 100000) throw records.fail("Invalid records page.");
    const customer = new (require("mongoose").Types.ObjectId)(req.params.customerId);
    const query = { [def.owner]: customer };
    let items = [], total = 0;
    if (!["kyc", "referrals"].includes(req.params.section)) [items, total] = await Promise.all([
      model.find(query).select(def.fields).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 25).limit(25).lean(),
      model.countDocuments(query),
    ]);
    if (["kyc", "referrals"].includes(req.params.section)) {
      const descriptors = [{ model, match: query, fields: def.fields, kind: req.params.section === "kyc" ? "KYC_PROFILE" : "COMMISSION" }];
      if (req.params.section === "kyc") descriptors.push({
        model: require("../models/idVerification.model"), match: { userId: customer },
        fields: "idType reference status providerOutcome createdAt updatedAt", kind: "IDENTITY_VERIFICATION",
      });
      else {
        for (const [path, kind, fields] of [
          ["referralRewardClaim", "REFERRAL_REWARD", "referredCustomer referrer category amount status qualificationCount transaction ledgerEntry ledgerReference awardedAt createdAt"],
          ["referralRewardClawback", "REFERRAL_CLAWBACK", "claim referredCustomer referrer category amount transaction ledgerEntry ledgerReference reversedAt createdAt"],
        ]) descriptors.push({ model: require(`../models/${path}.model`),
          match: { $or: [{ referrer: customer }, { referredCustomer: customer }] }, fields, kind });
        descriptors.push({ model: require("../models/user.model"),
          match: { _id: customer, $or: [{ referralCode: { $exists: true, $ne: "" } }, { referredBy: { $exists: true, $ne: null } }] },
          fields: "referralCode referredBy createdAt", kind: "RECORDED_REFERRAL_ATTRIBUTION" });
      }
      const stages = descriptor => [{ $match: descriptor.match }, { $project: {
        ...Object.fromEntries(descriptor.fields.split(" ").map(field => [field, 1])),
        recordKind: { $literal: descriptor.kind },
      } }];
      const pipeline = stages(descriptors[0]);
      for (const descriptor of descriptors.slice(1)) pipeline.push({ $unionWith: {
        coll: descriptor.model.collection.name, pipeline: stages(descriptor),
      } });
      pipeline.push({ $facet: { items: [{ $sort: { createdAt: -1, _id: -1 } },
        { $skip: (page - 1) * 25 }, { $limit: 25 }], count: [{ $count: "total" }] } });
      const [result] = await model.aggregate(pipeline).option({ maxTimeMS: 15000 });
      items = result.items; total = result.count[0]?.total || 0;
    }
    await records.log(req, "CUSTOMER_SECTION_VIEWED", req.params.customerId,
      { section: req.params.section, page, resultCount: items.length });
    res.json({ success: true, data: { items, page, total, totalPages: Math.max(1, Math.ceil(total / 25)) } });
  }));
router.post("/customers/:customerId/statement", requirePermission(P.CUSTOMER360_FINANCIAL),
  scopedCustomer, fresh,
  express.json({ limit: "8kb" }), wrap(async (req, res) => {
    if (!["pdf", "csv"].includes(req.body?.format)) throw records.fail("Choose PDF or CSV.");
    const categories = req.body.categories || [], status = req.body.status || "";
    if (!Array.isArray(categories) || categories.length > 50 || categories.some(v => typeof v !== "string" ||
        !/^[A-Za-z0-9_-]{1,100}$/.test(v)) || typeof status !== "string" || status.length > 100) {
      throw records.fail("Invalid statement filters.");
    }
    const data = await records.statements.statement(req.params.customerId, req.body.start, req.body.end);
    const normalized = value => ["SUCCESS", "SUCCESSFUL", "COMPLETED", "PAID"].includes(String(value).toUpperCase())
      ? "SUCCESSFUL" : String(value).toUpperCase();
    data.statementReference = "SP-STMT-" + crypto.randomUUID();
    data.generatedAt = new Date();
    // Always reconcile the complete ledger BEFORE selecting a display subset.
    data.allPeriodRows = data.rows.length;
    data.rows = data.rows.filter(r => (!categories.length || categories.includes(r.serviceType)) &&
      (!status || normalized(r.status) === normalized(status)));
    data.filtered = data.rows.length !== data.allPeriodRows;
    let bytes;
    if (req.body.format === "pdf") bytes = await records.statements.pdf(data);
    else {
      const header = ["Reference", "Date", "Description", "Status", "Direction",
        "Debit", "Credit", "Balance before", "Balance after", "Recorded fee"];
      const money = value => value == null ? records.missing : (value / 100).toFixed(2);
      bytes = "\ufeff" + [
        ["ServicePay statement", data.statementReference],
        ["Generated (UTC)", data.generatedAt.toISOString()],
        ["Customer ID", req.params.customerId], ["Period", data.start, data.end],
        ["Full-period opening balance", money(data.openingMinor)],
        ["Full-period credits", money(data.creditsMinor)],
        ["Full-period debits", money(data.debitsMinor)],
        ["Full-period closing balance", money(data.closingMinor)],
        ["Recorded full-period fees (not added again)", money(data.knownFeesMinor)],
        ["Records with unavailable fee evidence", data.unknownFeeRecords],
        ["Filtered display", data.filtered ? "YES: totals describe the full period" : "NO"],
        header, ...data.rows.map(r => [r.reference, r.date?.toISOString?.() || r.date,
          r.description, r.status, r.type, money(r.debitMinor), money(r.creditMinor),
          money(r.balanceBeforeMinor), money(r.balanceAfterMinor), money(r.feeMinor)]),
      ].map(row => row.map(records.csvCell).join(",")).join("\r\n") + "\r\n";
    }
    await records.log(req, "STATEMENT_GENERATED_AND_RELEASED", req.params.customerId,
      { reference: data.statementReference, start: data.start, end: data.end,
        format: req.body.format, rows: data.rows.length, filtered: data.filtered,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
    res.type(req.body.format === "pdf" ? "application/pdf" : "text/csv");
    res.set("Content-Disposition", `attachment; filename="${data.statementReference}.${req.body.format}"`);
    res.send(bytes);
  }));
router.use("/official-requests", headOffice);
router.get("/official-requests", wrap(async (req, res) => {
  const page = Number(req.query.page || 1);
  if (!Number.isInteger(page) || page < 1 || page > 100000) throw records.fail("Invalid records page.");
  const items = await Requests.find().sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 25).limit(25).lean();
  const total = await Requests.countDocuments();
  await records.log(req, "OFFICIAL_REQUEST_DIRECTORY_VIEWED", null, { resultCount: items.length });
  res.json({ success: true, data: { items, page, total, totalPages: Math.max(1, Math.ceil(total / 25)) } });
}));
router.post("/official-requests", fresh,
  express.json({ limit: "12kb" }), wrap(async (req, res) => {
    res.status(201).json({ success: true, data: await records.register(req) });
  }));
router.post("/official-requests/:requestId/decision", fresh,
  express.json({ limit: "4kb" }), wrap(async (req, res) => {
    res.json({ success: true, data: await records.transition(req) });
  }));
router.get("/official-requests/:requestId/audit", wrap(async (req, res) => {
  const row = await Requests.findById(records.oid(req.params.requestId)).lean();
  if (!row) throw records.fail("Official request not found.", 404);
  const items = await Audit.find({ "metadata.module": "CENTRAL_CUSTOMER_RECORDS",
    "metadata.requestId": String(row._id) }).select("actorId actorRole reason createdAt metadata.operation metadata.before metadata.after metadata.sha256")
    .sort({ createdAt: -1 }).limit(100).lean();
  await records.log(req, "OFFICIAL_REQUEST_AUDIT_VIEWED", row.customer, { requestId: String(row._id) });
  res.json({ success: true, data: { items } });
}));
router.get("/official-requests/:requestId/export.csv", fresh, wrap(async (req, res) => {
    const result = await records.directExport(req);
    res.type("text/csv").set("Content-Disposition", `attachment; filename="${result.reference}.csv"`);
    res.set("X-Content-SHA256", result.sha256).send(result.content);
  }));
module.exports = router;
