"use strict";

const express = require("express");
const { protect } = require("../middleware/auth.middleware");
const User = require("../models/user.model");
const AdminAuditLog = require("../models/adminAuditLog.model");
const {
  WorkforceTerritoryAssignment,
  WorkforceSalaryConfig,
  WorkforcePayrollRecord,
} = require("../models/workforce.models");
const wf = require("../services/workforce.service");

const router = express.Router();

router.use(protect, async (req, res, next) => {
  try {
    req.workforceScope = await wf.resolveActorScope(req.user);
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    return next();
  } catch (err) {
    return res.status(err.statusCode || 403).json({ success: false, message: err.message });
  }
});

const requireHeadOffice = (req, res, next) => {
  if (!req.workforceScope?.canManage) {
    return res.status(403).json({
      success: false,
      code: "HEAD_OFFICE_ONLY",
      message: "Only Head Office administrators can perform this Workforce Management action.",
    });
  }
  return next();
};

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    const code = err.statusCode || (err.code === 11000 ? 409 : 500);
    return res.status(code).json({
      success: false,
      message:
        err.code === 11000
          ? "A duplicate phone number, email, or record already exists."
          : err.message || "Workforce operation failed.",
    });
  }
};

// 1. Directory (6 Zones, 36 States + FCT, 774 LGAs)
router.get("/territories/directory", (_req, res) => {
  return res.json({
    success: true,
    data: { zones: wf.ZONES, states: wf.NIGERIA_TERRITORIES },
  });
});

// 2. Overview
router.get("/overview", wrap(async (req, res) => {
  const data = await wf.getOverview(req.workforceScope, req.query);
  return res.json({ success: true, data });
}));

// 3. Staff Management
router.get("/staff", wrap(async (req, res) => {
  const data = await wf.listStaff(req.workforceScope, req.query);
  return res.json({ success: true, data });
}));

router.post("/staff", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.createWorkforceStaff(req.user, req.body);
  return res.status(201).json({ success: true, data });
}));

router.get("/staff/:id/profile", wrap(async (req, res) => {
  const data = await wf.getStaffProfile(req.workforceScope, req.params.id, req.query);
  return res.json({ success: true, data });
}));

router.put("/staff/:id", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.updateWorkforceStaff(req.user, req.params.id, req.body);
  return res.json({ success: true, data });
}));

router.patch("/staff/:id/status", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.updateStaffStatus(req.user, req.params.id, req.body);
  return res.json({ success: true, data });
}));

router.post("/staff/:id/reset-password", requireHeadOffice, wrap(async (req, res) => {
  const newPassword = String(req.body?.temporaryPassword || "").trim();
  if (newPassword.length < 6) {
    return res.status(400).json({ success: false, message: "Temporary password must be at least 6 characters." });
  }
  const user = await User.findById(req.params.id);
  if (!user || !wf.WORKFORCE_ROLES.includes(user.role)) {
    return res.status(404).json({ success: false, message: "Workforce staff member not found." });
  }
  user.password = newPassword;
  user.tokenVersion = Number(user.tokenVersion || 0) + 1;
  await user.save();
  const resetReason = String(req.body?.reason || "Head Office access reset").trim().slice(0, 500);
  await AdminAuditLog.create({
    actorId: req.user._id,
    actorRole: String(req.user.role || "HEAD_OFFICE").toUpperCase(),
    actorName: req.user.fullName || req.user.email || "Admin",
    targetUserId: user._id,
    targetUserName: user.fullName || "",
    action: "PASSWORD_RESET_REQUESTED",
    reason: resetReason,
    metadata: { module: "WORKFORCE", reason: resetReason },
  });
  return res.json({ success: true, message: "Staff password reset and active sessions revoked." });
}));

// 4. Territory Assignments
router.get("/territories", wrap(async (req, res) => {
  const filter = {};
  if (req.workforceScope.allowedStaffIds) filter.staffId = { $in: req.workforceScope.allowedStaffIds };
  if (req.query.status && req.query.status !== "ALL") filter.status = String(req.query.status).toUpperCase();
  if (req.query.state && req.query.state !== "ALL") filter.state = new RegExp(`^${String(req.query.state).trim()}$`, "i");
  if (req.query.zone && req.query.zone !== "ALL") filter.zone = new RegExp(`^${String(req.query.zone).trim()}$`, "i");
  const rows = await WorkforceTerritoryAssignment.find(filter)
    .populate("staffId", "fullName phone role workforceStaffId")
    .populate("assignedBy", "fullName email")
    .sort({ effectiveDate: -1, createdAt: -1 })
    .limit(300)
    .lean();
  return res.json({ success: true, data: rows });
}));

router.post("/territories/assign", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.assignTerritory(req.user, req.body);
  return res.status(201).json({ success: true, data });
}));

router.delete("/territories/:assignmentId", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.removeTerritoryAssignment(req.user, req.params.assignmentId, req.body);
  return res.json({ success: true, data });
}));

// 5. Daily / Weekly / Monthly Performance & Leaderboard
router.get("/performance", wrap(async (req, res) => {
  const data = await wf.getPerformanceDashboard(req.workforceScope, req.query);
  return res.json({ success: true, data });
}));

router.get("/leaderboard", wrap(async (req, res) => {
  const data = await wf.getLeaderboard(req.workforceScope, req.query);
  return res.json({ success: true, data });
}));

// 6. Reports (CSV download)
router.get("/reports/export", wrap(async (req, res) => {
  const perf = await wf.getPerformanceDashboard(req.workforceScope, req.query);
  const csv = wf.buildPerformanceCsv(perf.staffPerformance);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="servicepay-workforce-report-${perf.range.preset}.csv"`);
  return res.send(csv);
}));

// 7. Salary Configuration & Payroll Management
router.get("/salary-configs", requireHeadOffice, wrap(async (_req, res) => {
  const data = await WorkforceSalaryConfig.find({})
    .populate("staffId", "fullName role workforceStaffId")
    .sort({ scope: 1, role: 1 })
    .lean();
  return res.json({ success: true, data });
}));

router.put("/salary-configs", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.upsertSalaryConfig(req.user, req.body);
  return res.json({ success: true, data });
}));

router.get("/payroll", wrap(async (req, res) => {
  const filter = {};
  if (req.workforceScope.allowedStaffIds) filter.staffId = { $in: req.workforceScope.allowedStaffIds };
  if (req.query.periodMonth) filter.periodMonth = String(req.query.periodMonth).trim();
  if (req.query.status && req.query.status !== "ALL") filter.status = String(req.query.status).toUpperCase();
  const data = await WorkforcePayrollRecord.find(filter).sort({ periodMonth: -1, createdAt: -1 }).limit(300).lean();
  return res.json({ success: true, data });
}));

router.post("/payroll/preview", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.previewOrGeneratePayroll(req.user, {
    periodMonth: req.body?.periodMonth,
    role: req.body?.role || "ALL",
    persist: false,
  });
  return res.json({ success: true, data });
}));

router.post("/payroll/generate", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.previewOrGeneratePayroll(req.user, {
    periodMonth: req.body?.periodMonth,
    role: req.body?.role || "ALL",
    persist: true,
  });
  return res.status(201).json({ success: true, data });
}));

router.post("/payroll/:id/adjust", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.addPayrollAdjustment(req.user, req.params.id, req.body);
  return res.json({ success: true, data });
}));

router.post("/payroll/:id/approve", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.transitionPayrollStatus(req.user, req.params.id, {
    action: "APPROVE",
    reason: req.body?.reason,
  });
  return res.json({ success: true, data });
}));

router.post("/payroll/:id/reject", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.transitionPayrollStatus(req.user, req.params.id, {
    action: "REJECT",
    reason: req.body?.reason,
  });
  return res.json({ success: true, data });
}));

router.post("/payroll/:id/mark-paid", requireHeadOffice, wrap(async (req, res) => {
  const data = await wf.transitionPayrollStatus(req.user, req.params.id, {
    action: "MARK_PAID",
    paymentReference: req.body?.paymentReference,
    reason: req.body?.reason,
  });
  return res.json({ success: true, data });
}));

// 8. Immutable Audit Logs
router.get("/audit-logs", wrap(async (req, res) => {
  const filter = { "metadata.module": "WORKFORCE" };
  if (req.workforceScope.allowedStaffIds) {
    filter.$or = [
      { targetUserId: { $in: req.workforceScope.allowedStaffIds } },
      { actorId: { $in: req.workforceScope.allowedStaffIds } },
    ];
  }
  const rows = await AdminAuditLog.find(filter).sort({ createdAt: -1 }).limit(200).lean();
  return res.json({ success: true, data: rows });
}));

module.exports = router;
