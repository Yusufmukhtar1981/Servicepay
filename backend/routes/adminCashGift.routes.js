const express = require("express");
const { protect } = require("../middleware/auth.middleware");
const {
  loadStaffRole,
  requirePermission,
  STAFF_PERMISSIONS: P,
} = require("../middleware/staffPermission.middleware");
const controller = require("../controllers/cashGift.controller");

const router = express.Router();

const headOfficeOnly = (req, res, next) => {
  if (!req.staffAccess?.isHeadOffice) {
    return res.status(403).json({
      success: false,
      code: "HEAD_OFFICE_ONLY",
      message: "Cash Gift Management is restricted to Head Office administrators.",
    });
  }
  return next();
};

const noStore = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  next();
};

router.use(protect, loadStaffRole, headOfficeOnly, noStore);

router.get("/overview", requirePermission(P.DASHBOARD_VIEW), controller.adminOverview);
router.get("/audit", requirePermission(P.DASHBOARD_VIEW), controller.adminAuditLogs);
router.patch("/config", requirePermission(P.DASHBOARD_VIEW), controller.adminUpdateConfig);
router.post("/sweep-expired", requirePermission(P.DASHBOARD_VIEW), controller.adminSweepExpiredLinks);
router.get("/", requirePermission(P.DASHBOARD_VIEW), controller.adminListGifts);

module.exports = router;
