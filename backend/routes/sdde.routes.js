const express = require("express");
const { protect } = require("../middleware/auth.middleware");
const { loadStaffRole } = require("../middleware/staffPermission.middleware");
const sdde = require("../services/sdde/sddeEngine.service");
const realLab = require("../services/sdde/sddeRealLab.service");
const insights = require("../services/sdde/sddeInsights.service");
if (process.env.NODE_ENV !== "test") realLab.startWorker();

const router = express.Router();

const HEAD_OFFICE_ROLES = new Set(["HEAD_OFFICE", "HEAD_OFFICE_ADMIN", "ADMIN", "SUPER_ADMIN"]);

function requireHeadOfficeOnly(req, res, next) {
  const role = String(req.user?.role || "").toUpperCase();
  const isHo = Boolean(req.staffAccess?.isHeadOffice) || HEAD_OFFICE_ROLES.has(role);
  if (!isHo) {
    return res.status(403).json({
      success: false,
      message: "ServicePay Direct Data Engine management is restricted to authorized Head Office administrators.",
    });
  }
  return next();
}

const wrap = (fn) => async (req, res) => {
  try {
    const data = await fn(req, res);
    if (!res.headersSent) res.status(200).json({ success: true, data });
  } catch (err) {
    let status = err.status || 500;
    let message = err.message || "SDDE request failed.";
    if (err.code === "STORAGE_NOT_PROVISIONED") {
      status = 503;
      message = "Server storage for this SDDE feature is not provisioned, so nothing was saved. Please report this to support.";
    } else if (err.name === "ValidationError" || err.name === "CastError") {
      status = 400;
    } else if (err.code === 11000) {
      status = 409;
      message = "That record already exists. Refresh and edit the existing one.";
    }
    if (status >= 500) console.error("[SDDE_ROUTE]", err);
    res.status(status).json({
      success: false,
      message,
      ...(err.code ? { code: err.code } : {}),
    });
  }
};

// Authenticated provider webhook receiver (signature + replay verified)
router.post(
  "/webhooks/:provider",
  express.text({ type: "*/*", limit: "256kb" }),
  wrap(async (req) => {
    const providerName = String(req.params.provider || "").toUpperCase();
    const rawBody = typeof req.body === "string" ? req.body : JSON.stringify(req.body || {});
    const secret = process.env.SDDE_WEBHOOK_SECRET || "";
    if (!secret) {
      const err = new Error("SDDE webhook secret is not configured.");
      err.status = 503;
      throw err;
    }
    return sdde.processProviderWebhook({
      rawBody,
      signatureHeader: req.headers["x-sdde-signature"],
      secret,
      providerName,
    });
  })
);

// Device-authenticated Android Data Controller routes (X-Device-Code + Bearer <deviceAuthToken>)
router.post("/controller/pair", wrap(sdde.pairControllerDevice));
router.post("/controller/heartbeat", wrap(sdde.controllerHeartbeat));
router.post("/controller/connection-test", wrap(sdde.controllerConnectionTest));
router.post("/controller/sandbox-simulate", wrap(sdde.controllerSandboxSimulate));
router.get("/controller/logs", wrap(sdde.controllerListOwnLogs));
router.get("/controller/real-transfers/current", wrap(realLab.controllerCurrent));
router.get("/controller/real-transfers/history", wrap(realLab.controllerHistory));
router.post("/controller/real-transfers/:id/displayed", wrap(realLab.controllerDisplayed));
router.post("/controller/real-transfers/:id/accept", wrap(realLab.controllerAccept));
router.post("/controller/real-transfers/:id/reject", wrap(realLab.controllerReject));
router.post("/controller/real-transfers/:id/result", wrap(realLab.controllerResult));

// All Head Office Admin SDDE management routes require authenticated Head Office admin
router.use(protect, loadStaffRole, requireHeadOfficeOnly);

// Real Transfer Lab (controlled, operator-assisted test transfers)
router.get("/real-lab", wrap(realLab.getLab));
router.get("/real-lab/analytics", wrap(insights.getAnalytics));
router.get("/real-lab/shadow-routing", wrap(insights.getShadowRouting));
router.put("/real-lab/shadow-routing", wrap(insights.saveShadowRules));
router.post("/real-lab/inventory/:id/adjustments/:movementId/explain", wrap(realLab.explainAdjustment));
router.patch("/real-lab/controls", wrap(realLab.updateControls));
router.post("/real-lab/recipients", wrap(realLab.addRecipient));
router.delete("/real-lab/recipients/:id", wrap(realLab.removeRecipient));
router.put("/real-lab/inventory", wrap(realLab.saveInventory));
router.post("/real-lab/transfers", wrap(realLab.createTransfer));
router.post("/real-lab/transfers/:id/cancel", wrap(realLab.cancelTransfer));
router.post("/real-lab/transfers/:id/resolve", wrap(realLab.resolveTransfer));
router.get("/real-lab/transfers/:id/evidence", wrap(realLab.getEvidence));

router.get("/overview", wrap(sdde.getOverview));
router.get("/settings", wrap(async () => sdde.sanitizeSettings(await sdde.getOrInitSettings())));
router.patch("/settings", wrap(sdde.updateSettings));

// Inventory Management
router.get("/inventory", wrap(sdde.listInventory));
router.post("/inventory", wrap(sdde.createInventory));
router.post("/inventory/:id/reconcile", wrap(sdde.reconcileInventory));

// SIM Hosting & Android Data Controller Device Management
router.get("/sim-devices", wrap(sdde.listSimDevices));
router.post("/sim-devices", wrap(sdde.registerSimDevice));
router.patch("/sim-devices/:id", wrap(sdde.updateSimDevice));
router.post("/sim-devices/:id/rotate-token", wrap(sdde.rotateSimDeviceToken));
router.post("/sim-devices/:id/revoke", wrap(sdde.revokeSimDeviceCredentials));
router.get("/sim-devices/:id/logs", wrap(sdde.listSimDeviceActivityLogs));

// Pricing & Profit Reports
router.get("/pricing", wrap(sdde.listPricingRules));
router.post("/pricing", wrap(sdde.upsertPricingRule));
router.patch("/pricing/:id", wrap(sdde.updatePricingRuleStatus));
router.get("/profit-report", wrap(sdde.getProfitReport));

// Unified Transaction Management & Sandbox Simulator
router.get("/transactions", wrap(sdde.listTransactions));
router.get("/transactions/export.csv", async (req, res) => {
  try {
    const rows = await sdde.listTransactions(req);
    const header = "reference,mode,network,planCode,recipientPhone,providerUsed,costPrice,sellingPrice,grossProfit,status,processingDurationMs,createdAt\n";
    const body = rows
      .map((r) =>
        [
          r.reference,
          r.mode,
          r.network,
          r.planCode,
          r.recipientPhone,
          r.providerUsed,
          r.costPrice,
          r.sellingPrice,
          r.grossProfit,
          r.status,
          r.processingDurationMs,
          r.createdAt ? new Date(r.createdAt).toISOString() : "",
        ]
          .map((v) => `"${String(v ?? "").replace(/"/g, '""')}"`)
          .join(",")
      )
      .join("\n");
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", 'attachment; filename="sdde-transactions.csv"');
    return res.status(200).send(header + body);
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, message: err.message });
  }
});
router.post("/sandbox/simulate-purchase", wrap((req) => sdde.executeDataTransaction(req, { forceMode: "SANDBOX", channel: "SANDBOX_SIMULATOR" })));
router.post("/transactions/:id/requery", wrap(sdde.requeryTransaction));
router.post("/transactions/:id/refund", wrap(sdde.manualRefundTransaction));
router.post("/transactions/:id/mark-successful", wrap(sdde.markTransactionSuccessful));

// Reseller API Client Management
router.get("/resellers", wrap(sdde.listResellerClients));
router.post("/resellers", wrap(sdde.createResellerClient));

// Audit Logs
router.get("/audit-logs", wrap(sdde.listAuditLogs));

module.exports = router;
