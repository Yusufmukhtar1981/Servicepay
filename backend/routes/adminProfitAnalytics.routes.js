const router = require("express").Router();
const { protect } = require("../middleware/auth.middleware");
const {
  loadStaffRole,
  requirePermission,
} = require("../middleware/staffPermission.middleware");
const { STAFF_PERMISSIONS: P } = require("../config/staffPermissions");
const controller = require("../controllers/adminProfitAnalytics.controller");

const headOfficeOnly = (req, res, next) =>
  req.staffAccess?.isHeadOffice === true &&
  req.staffAccess?.scope?.type === "GLOBAL"
    ? next()
    : res.status(403).json({
        success: false,
        message:
          "Profit Analytics is restricted to authorized Head Office administrators.",
      });

router.use(protect, loadStaffRole, headOfficeOnly, requirePermission(P.TRANSACTIONS_VIEW));
router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

router.get("/overview", controller.overview);
router.get("/customers", controller.customers);
router.get("/customers/:customerId/transactions", controller.customerTransactions);
router.get("/transactions", controller.transactions);
router.get("/export", controller.exportReport);

module.exports = router;
module.exports.headOfficeOnly = headOfficeOnly;
