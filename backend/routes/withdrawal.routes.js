const express = require("express");

const {
  protect,
} = require("../middleware/auth.middleware");
const {
  requireNoRestriction,
} = require("../middleware/accountRestriction.middleware");

const controller = require(
  "../controllers/withdrawal.controller"
);

const router = express.Router();

const requireHeadOffice = (req, res, next) => {
  const role =
    String(req.user?.role || "")
      .trim()
      .toUpperCase();

  if (role !== "HEAD_OFFICE") {
    return res.status(403).json({
      success: false,
      message: "Head Office access required.",
    });
  }

  next();
};


router.use(protect);
const { loadStaffRole, requireExplicitPermission } = require("../middleware/staffPermission.middleware");
const commissionCustody = require("../controllers/profitSharingCustody.controller");
router.post("/commission/request",
  require("../config/commissionControl").requireEnabled,
  requireNoRestriction("BLOCK_WITHDRAWALS", "BLOCK_WALLET_DEBIT"),
  (req, res) => {
    req.commissionCustodyOnly = true;
    return controller.createWithdrawal(req, res);
  });
router.post("/commission/admin/:id/approve", requireHeadOffice, loadStaffRole,
  requireExplicitPermission("commissions.manage"), commissionCustody.approve);
router.post("/commission/admin/:id/reject", requireHeadOffice, loadStaffRole,
  requireExplicitPermission("commissions.manage"), commissionCustody.reject);

router.post(
  "/request",
  requireNoRestriction("BLOCK_WITHDRAWALS", "BLOCK_WALLET_DEBIT"),
  controller.createWithdrawal
);

router.get(
  "/my",
  controller.myWithdrawals
);

router.get(
  "/admin/readiness",
  requireHeadOffice,
  controller.withdrawalAdminReadiness
);

router.get(
  "/admin",
  requireHeadOffice,
  controller.adminWithdrawals
);

router.post(
  "/admin/:id/approve",
  requireHeadOffice,
  controller.approveWithdrawal
);

router.post(
  "/admin/:id/reject",
  requireHeadOffice,
  controller.rejectWithdrawal
);

module.exports = router;
