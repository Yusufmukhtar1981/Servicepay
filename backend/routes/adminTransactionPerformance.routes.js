"use strict";

const express = require("express");
const { protect } = require("../middleware/auth.middleware");
const {
  loadStaffRole,
  requirePermission,
  STAFF_PERMISSIONS: P,
} = require("../middleware/staffPermission.middleware");
const { getTransactionPerformanceAnalytics } = require("../services/transactionPerformance.service");

const router = express.Router();

router.use(protect, loadStaffRole, (req, res, next) => {
  if (!req.staffAccess?.isHeadOffice) {
    return res.status(403).json({
      success: false,
      code: "HEAD_OFFICE_ONLY",
      message: "Transaction Performance analytics are restricted to Head Office administrators.",
    });
  }
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  return next();
});

router.get("/", requirePermission(P.DASHBOARD_VIEW), async (req, res) => {
  try {
    const data = await getTransactionPerformanceAnalytics(req.query);
    return res.json({ success: true, data });
  } catch (err) {
    console.error("TRANSACTION PERFORMANCE ANALYTICS ERROR:", err.message);
    return res.status(500).json({
      success: false,
      message: "Unable to load transaction performance analytics.",
    });
  }
});

module.exports = router;
