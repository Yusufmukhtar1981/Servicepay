const express = require("express");
const { SddeResellerClient, SddePricingRule, SddeTransaction } = require("../models/sdde.models");
const { hashToken } = require("../services/sdde/sddeCrypto");
const sdde = require("../services/sdde/sddeEngine.service");

const router = express.Router();
const rateWindow = new Map();

async function authenticateReseller(req, res, next) {
  try {
    const authHeader = String(req.headers.authorization || "");
    const rawKey = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : String(req.headers["x-api-key"] || "").trim();
    if (!rawKey) {
      return res.status(401).json({ success: false, message: "Missing Reseller API key." });
    }
    const client = await SddeResellerClient.findOne({ apiKeyHash: hashToken(rawKey), status: "ACTIVE" }).lean();
    if (!client) {
      return res.status(401).json({ success: false, message: "Invalid or suspended Reseller API key." });
    }

    // IP allowlist enforcement
    if (Array.isArray(client.ipAllowlist) && client.ipAllowlist.length > 0) {
      const reqIp = String(req.ip || req.headers["x-forwarded-for"] || "").split(",")[0].trim();
      if (!client.ipAllowlist.includes(reqIp)) {
        return res.status(403).json({ success: false, message: "Request IP address is not allowlisted." });
      }
    }

    // Per-minute rate limiter
    const now = Date.now();
    const bucketKey = String(client._id);
    const entry = rateWindow.get(bucketKey) || { count: 0, resetAt: now + 60000 };
    if (now > entry.resetAt) {
      entry.count = 0;
      entry.resetAt = now + 60000;
    }
    entry.count += 1;
    rateWindow.set(bucketKey, entry);
    if (entry.count > (client.rateLimitPerMinute || 60)) {
      return res.status(429).json({ success: false, message: "Reseller API rate limit exceeded." });
    }

    const mode = String(req.headers["x-sdde-mode"] || req.query?.mode || "SANDBOX").toUpperCase() === "PRODUCTION"
      ? "PRODUCTION"
      : "SANDBOX";
    const settings = await sdde.getOrInitSettings();
    if (mode === "PRODUCTION" && (!settings.resellerProductionEnabled || !client.productionEnabled)) {
      return res.status(403).json({
        success: false,
        message: "External Reseller Production API access is disabled until authorized by Head Office.",
        code: "RESELLER_PRODUCTION_DISABLED",
      });
    }

    req.resellerClient = client;
    req.sddeMode = mode;
    return next();
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
}

router.get("/docs", (req, res) => {
  return res.status(200).json({
    success: true,
    name: "ServicePay Direct Data Engine (SDDE) Reseller API",
    version: "v1",
    defaultMode: "SANDBOX",
    productionEnabledByDefault: false,
    authentication: "Authorization: Bearer <API_KEY> or x-api-key header",
    endpoints: [
      { method: "GET", path: "/api/v1/sdde/plans", description: "Retrieve available data plans" },
      { method: "GET", path: "/api/v1/sdde/balance", description: "Check reseller sandbox/production balance" },
      { method: "POST", path: "/api/v1/sdde/purchase", description: "Purchase data bundle (requires x-idempotency-key)" },
      { method: "GET", path: "/api/v1/sdde/transactions/:reference", description: "Check transaction status by reference" },
    ],
  });
});

router.use(authenticateReseller);

router.get("/plans", async (req, res) => {
  const plans = await SddePricingRule.find({ mode: req.sddeMode, active: true })
    .select("network category planCode planName volumeMb validityDays sellingPriceReseller")
    .lean();
  return res.status(200).json({ success: true, mode: req.sddeMode, plans });
});

router.get("/balance", async (req, res) => {
  return res.status(200).json({
    success: true,
    mode: req.sddeMode,
    clientCode: req.resellerClient.clientCode,
    balance: req.sddeMode === "PRODUCTION" ? req.resellerClient.productionBalance : req.resellerClient.sandboxBalance,
  });
});

router.post("/purchase", async (req, res) => {
  try {
    const result = await sdde.executeDataTransaction(req, {
      forceMode: req.sddeMode,
      channel: "RESELLER_API",
      customerName: req.resellerClient.name,
      resellerClientId: req.resellerClient._id,
    });
    return res.status(200).json({ success: true, ...result });
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, message: err.message, ...(err.code ? { code: err.code } : {}) });
  }
});

router.get("/transactions/:reference", async (req, res) => {
  const tx = await SddeTransaction.findOne({
    reference: String(req.params.reference || "").toUpperCase(),
    resellerClientId: req.resellerClient._id,
  }).lean();
  if (!tx) return res.status(404).json({ success: false, message: "Transaction not found." });
  return res.status(200).json({ success: true, transaction: tx });
});

module.exports = router;
