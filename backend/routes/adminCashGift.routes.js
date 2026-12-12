const express = require("express");
const { protect } = require("../middleware/auth.middleware");
const {
  loadStaffRole,
  requireAdminRole,
  requireAnyPermission,
} = require("../middleware/staffPermission.middleware");
const controller = require("../controllers/cashGift.controller");

const router = express.Router();

const requireHeadOfficeOrAdmin = [
  protect,
  loadStaffRole,
  requireAdminRole,
  requireAnyPermission([
    "transactions.view",
    "finance.view",
    "feature_control.view",
    "system.manage",
  ]),
];

const requireHeadOfficeConfigManage = [
  protect,
  loadStaffRole,
  requireAdminRole,
  requireAnyPermission(["feature_control.manage", "system.manage"]),
];

router.get("/overview", ...requireHeadOfficeOrAdmin, controller.adminOverview);
router.get("/audit", ...requireHeadOfficeOrAdmin, controller.adminAuditLogs);
router.patch("/config", ...requireHeadOfficeConfigManage, controller.adminUpdateConfig);
router.get("/", ...requireHeadOfficeOrAdmin, controller.adminListGifts);

module.exports = router;
