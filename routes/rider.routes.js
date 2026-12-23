const express = require("express");

const {
  protect,
} = require("../middleware/auth.middleware");

const riderController = require(
  "../controllers/rider.controller"
);

const riderWithdrawalController = require(
  "../controllers/riderWithdrawal.controller"
);
const riderWalletAdminController = require(
  "../controllers/adminRiderWallet.controller"
);

const riderDeliveryController = require(
  "../controllers/riderDelivery.controller"
);
const riderOps = require(
  "../services/riderOperations.service"
);

const wrapOps = (fn, okStatus = 200) => async (req, res) => {
  try {
    const data = await fn(req, res);
    if (!res.headersSent) {
      res.status(okStatus).json({ success: true, data });
    }
  } catch (err) {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error("[RIDER_OPS_ROUTE]", err);
    res.status(status).json({
      success: false,
      message: err.message || "Rider request failed.",
      ...(err.code ? { code: err.code } : {}),
    });
  }
};

const router = express.Router();

/*
 * =====================================================
 * RIDER PROFILE
 * =====================================================
 *
 * GET /api/riders/me
 */
router.get(
  "/me",
  protect,
  riderController.getMyRiderProfile
);

/*
 * =====================================================
 * RIDER LIVE LOCATION
 * =====================================================
 *
 * POST /api/riders/location
 */
router.post(
  "/location",
  protect,
  riderController.updateLocation
);

/*
 * =====================================================
 * RIDER AVAILABILITY
 * =====================================================
 *
 * POST /api/riders/availability
 */
router.post(
  "/availability",
  protect,
  riderController.updateAvailability
);

router.post("/device-tokens", protect, riderController.registerDeviceToken);
router.delete("/device-tokens", protect, riderController.removeDeviceToken);

/*
 * =====================================================
 * RIDER STATUS
 * =====================================================
 *
 * GET /api/riders/status
 */
router.get(
  "/status",
  protect,
  riderController.getRiderStatus
);

/*
 * =====================================================
 * NEARBY KEKE DRIVERS
 * =====================================================
 *
 * GET /api/riders/nearby-keke
 *
 * Example:
 *
 * /api/riders/nearby-keke
 * ?latitude=12.0022
 * &longitude=8.5920
 * &radius=10000
 */
router.get(
  "/nearby-keke",
  protect,
  riderController.findNearbyKekeDrivers
);


/*
 * ============================================================
 * ADMIN RIDER WITHDRAWALS
 * ============================================================
 *
 * GET /api/rider/admin/withdrawals
 *
 * Controller performs Head Office authorization.
 */
router.get(
  "/admin/withdrawals",
  protect,
  riderWithdrawalController.getAllWithdrawals
);

router.get(
  "/admin/withdrawals/export.csv",
  protect,
  riderWithdrawalController.exportWithdrawalsCsv
);


/*
 * ============================================================
 * ADMIN RIDER WITHDRAWAL ACTIONS
 * ============================================================
 */

router.patch(
  "/admin/withdrawals/:id/approve",
  protect,
  riderWithdrawalController.approveWithdrawal
);

router.patch(
  "/admin/withdrawals/:id/reject",
  protect,
  riderWithdrawalController.rejectWithdrawal
);

router.patch(
  "/admin/withdrawals/:id/processing",
  protect,
  riderWithdrawalController.markWithdrawalProcessing
);

router.patch(
  "/admin/withdrawals/:id/paid",
  protect,
  riderWithdrawalController.markWithdrawalPaid
);

router.patch(
  "/admin/withdrawals/:id/failed",
  protect,
  riderWithdrawalController.markWithdrawalFailed
);
router.patch(
  "/admin/withdrawals/:id/reverse",
  protect,
  riderWithdrawalController.reverseWithdrawal
);


/*
 * ============================================================
 * RIDER WITHDRAWALS
 * ============================================================
 */

router.get(
  "/commission-summary",
  protect,
  riderWithdrawalController.getCommissionSummary
);

router.get(
  "/withdrawal-availability",
  protect,
  riderWalletAdminController.getWithdrawalControl
);

router.get(
  "/withdrawals",
  protect,
  riderWithdrawalController.getMyWithdrawals
);

router.get(
  "/withdrawals/:id/receipt.pdf",
  protect,
  async (req, res) => {
    try {
      const { buffer, filename } = await riderOps.getRiderAuthorizedWithdrawalReceipt(req, { pdf: true });
      const disp = req.query?.download === "1" ? "attachment" : "inline";
      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", `${disp}; filename="${filename}"`);
      res.set("Cache-Control", "no-store");
      res.status(200).send(buffer);
    } catch (err) {
      const status = err.status || err.statusCode || 500;
      res.status(status).json({ success: false, message: err.message || "Unable to generate withdrawal receipt PDF." });
    }
  }
);

router.get(
  "/withdrawals/:id/receipt",
  protect,
  async (req, res) => {
    try {
      const { html } = await riderOps.getRiderAuthorizedWithdrawalReceipt(req, { pdf: false });
      res.set("Content-Type", "text/html; charset=utf-8");
      res.set("Cache-Control", "no-store");
      res.status(200).send(html);
    } catch (err) {
      const status = err.status || err.statusCode || 500;
      res.status(status).json({ success: false, message: err.message || "Unable to render withdrawal receipt." });
    }
  }
);

router.get(
  "/withdrawals/:id",
  protect,
  riderWithdrawalController.getMyWithdrawalById
);

router.post(
  "/withdrawals",
  protect,
  riderWithdrawalController.createWithdrawalRequest
);


/*
 * ============================================================
 * RIDER DELIVERIES & OPERATIONS (UPGRADED)
 * ============================================================
 */

router.get("/dashboard-summary", protect, wrapOps(riderOps.getRiderDashboardSummary));
router.get("/delivery-pricing", protect, wrapOps(riderOps.getRiderDeliveryPricing));
router.get("/earnings-report", protect, wrapOps(riderOps.getRiderEarningsReport));
router.post("/deliveries", protect, wrapOps(riderOps.createRiderDeliveryOrder, 201));

router.get("/deliveries/:id/receipt.pdf", protect, async (req, res) => {
  try {
    const { buffer, filename } = await riderOps.getRiderAuthorizedDeliveryReceipt(req, { pdf: true });
    const disp = req.query?.download === "1" ? "attachment" : "inline";
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `${disp}; filename="${filename}"`);
    res.set("Cache-Control", "no-store");
    res.status(200).send(buffer);
  } catch (err) {
    const status = err.status || err.statusCode || 500;
    res.status(status).json({ success: false, message: err.message || "Unable to generate receipt PDF." });
  }
});

router.get("/deliveries/:id/receipt", protect, async (req, res) => {
  try {
    const { html } = await riderOps.getRiderAuthorizedDeliveryReceipt(req, { pdf: false });
    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "no-store");
    res.status(200).send(html);
  } catch (err) {
    const status = err.status || err.statusCode || 500;
    res.status(status).json({ success: false, message: err.message || "Unable to render receipt." });
  }
});

router.get(
  "/deliveries",
  protect,
  riderDeliveryController.getRiderDeliveries
);

router.get(
  "/deliveries/:id",
  protect,
  riderDeliveryController.getRiderDeliveryDetails
);


/*
 * =========================================================
 * RIDER DELIVERY ACTIONS
 * =========================================================
 */

router.patch(
  "/deliveries/:id/accept",
  protect,
  riderDeliveryController.acceptRiderDelivery
);

router.patch(
  "/deliveries/:id/reject",
  protect,
  riderDeliveryController.rejectRiderDelivery
);

router.patch(
  "/deliveries/:id/status",
  protect,
  riderDeliveryController.updateRiderDeliveryStatus
);

module.exports = router;