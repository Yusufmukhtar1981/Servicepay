"use strict";
const express = require("express");
const { protect } = require("../middleware/auth.middleware");
const { loadStaffRole, requirePermission } = require("../middleware/staffPermission.middleware");
const { STAFF_PERMISSIONS: P } = require("../config/staffPermissions");
const Audit = require("../models/adminAuditLog.model");
const history = require("../services/adminTransactionHistory.service");
const router = express.Router();
router.use(protect, loadStaffRole, requirePermission(P.TRANSACTIONS_VIEW));
router.use((req, res, next) => {
  // Same financial audience as the existing global Admin Transactions page.
  // A scoped engagement/customer-profile grant does not confer global finance.
  if (req.staffAccess?.isHeadOffice !== true) return res.status(403).json({
    success: false, message: "Head Office financial access is required.",
  });
  res.set("Cache-Control", "private, no-store");
  res.set("X-Content-Type-Options", "nosniff");
  next();
});
const wrap = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (error) {
    res.status(error.status || 500).json({ success: false,
      message: error.status ? error.message : "Unable to load financial audit history. No funds were changed." });
  }
};
async function audit(req, action, metadata) {
  await Audit.create({
    actorId: req.user._id, actorRole: req.user.role, actorName: req.user.fullName || "",
    action, reason: "Authorized read-only transaction audit.",
    requestMethod: req.method, requestPath: "/api/admin/transaction-history",
    metadata: { module: "CUSTOMER_TRANSACTION_HISTORY", ...metadata }, status: "SUCCESSFUL",
  });
}
const csvCell = value => {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[\s]*[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replaceAll('"', '""') + '"';
};
router.get("/", wrap(async (req, res) => {
  const data = await history.list(req.query);
  res.json({ success: true, data });
}));
router.get("/export.csv", requirePermission(P.TRANSACTION_INTELLIGENCE_EXPORT), wrap(async (req, res) => {
  const data = await history.list(req.query, true);
  await audit(req, "FINANCIAL_REPORT_EXPORTED", { rows: data.items.length, filtered: true });
  const columns = [
    ["Entry ID", r => r.id], ["Customer ID", r => r.customer.id], ["Customer", r => r.customer.name],
    ["Masked phone", r => r.customer.phoneMasked], ["Reference", r => r.reference],
    ["Type", r => r.serviceType], ["Status", r => r.status], ["Original status", r => r.statusRaw],
    ["Direction", r => r.direction], ["Amount", r => r.amount], ["Fee", r => r.fee],
    ["Total amount", r => r.totalAmount], ["Balance before", r => r.balanceBefore],
    ["Balance after", r => r.balanceAfter], ["Created at (UTC)", r => r.createdAt?.toISOString?.() || r.createdAt],
    ["Provider", r => r.provider], ["Provider reference", r => r.providerReference],
    ["Source", r => r.source], ["Administrator ID", r => r.actor?.id],
    ["Administrator", r => r.actor?.name], ["Reason", r => r.reason],
  ];
  const lines = [columns.map(([label]) => csvCell(label)).join(","),
    ...data.items.map(r => columns.map(([, get]) => csvCell(get(r))).join(","))];
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", 'attachment; filename="servicepay-transaction-history.csv"');
  res.send("\ufeff" + lines.join("\r\n") + "\r\n");
}));
router.get("/:entryId", wrap(async (req, res) => {
  const data = await history.detail(req.params.entryId);
  await audit(req, "FINANCIAL_REPORT_VIEWED", { entryId: data.id, recordSource: data.recordSource });
  res.json({ success: true, data });
}));
module.exports = router;
