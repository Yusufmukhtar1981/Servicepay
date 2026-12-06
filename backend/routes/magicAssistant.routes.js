"use strict";
const express = require("express");
const { protect } = require("../middleware/auth.middleware");
const magic = require("../services/magicAssistant.service");
const { createService: createVoiceService } = require("../services/magicVoice.service");

const customerOnly = (req, res, next) => {
  if (String(req.user?.role || "").toUpperCase() !== "CUSTOMER") {
    return res.status(403).json({ success: false, code: "CUSTOMER_ONLY",
      message: "Magic is available only to authenticated Customer accounts." });
  }
  return next();
};
const fail = (res, error) => res.status(error.statusCode || 503).json({
  success: false, code: error.code || "MAGIC_UNAVAILABLE",
  message: error.statusCode ? error.message : "Magic is temporarily unavailable. No purchase was submitted.",
});
const createRouter = ({ authenticate = protect, service = magic, delivery = {},
  voice = createVoiceService() } = {}) => {
  const router = express.Router();
  router.use(authenticate, customerOnly);
  router.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  router.use(async (req, res, next) => {
    try {
      if (!await service.admitRequest({ userId: req.user._id || req.user.id })) {
        res.set("Retry-After", "600");
        return res.status(429).json({ success: false, code: "MAGIC_RATE_LIMITED",
          message: "Please wait before sending another Magic request." });
      }
      return next();
    } catch (error) { return fail(res, error); }
  });
  router.get("/services", async (req, res) => {
    try {
      const services = await service.loadRegistry();
      return res.json({ success: true, services, interpretationOnly: true,
        ai: { enabled: service.aiReadiness(), dailyLimitUsd: service.DAILY_LIMIT_USD } });
    } catch (error) { return fail(res, error); }
  });
  router.post("/interpret", express.json({ limit: "8kb" }), async (req, res) => {
    try {
      const services = await service.loadRegistry();
      const result = await service.interpret({ message: req.body?.message,
        language: req.body?.language, context: req.body?.context, services });
      return res.json(result);
    } catch (error) { return fail(res, error); }
  });
  router.get("/voice/capabilities", (_req, res) => res.json({
    success: true, voice: voice.capabilities(),
  }));
  router.post("/voice/transcribe", express.raw({ type: "audio/wav", limit: "2mb" }),
    async (req, res) => {
      try {
        const text = await voice.transcribe({ userId: req.user._id || req.user.id,
          requestId: req.get("X-Magic-Request-Id"), bytes: req.body,
          language: req.query.language || "auto" });
        return res.json({ success: true, text, reviewRequired: true });
      } catch (error) { return fail(res, error); }
    });
  router.post("/voice/speak", express.json({ limit: "8kb" }), async (req, res) => {
    try {
      const bytes = await voice.synthesize({ userId: req.user._id || req.user.id,
        requestId: req.get("X-Magic-Request-Id"), text: req.body?.text,
        language: req.body?.language });
      return res.type("audio/mpeg").send(bytes);
    } catch (error) { return fail(res, error); }
  });
  // The model cannot invoke this route. It needs a separate user-confirmed
  // secure form, PIN admission and the SAME existing delivery controller.
  router.post("/delivery", express.json({ limit: "8kb" }),
    async (req, res, next) => {
      try {
        const services = await service.loadRegistry();
        if (!services.some(s => s.id === "delivery" && s.available)) {
          return res.status(409).json({ success: false, code: "SERVICE_UNAVAILABLE",
            message: "Delivery is not currently available." });
        }
        const body = req.body || {};
        if (body.confirmed !== true || typeof body.confirmedDeliveryFee !== "number"
            || !Number.isFinite(body.confirmedDeliveryFee)
            || !Object.hasOwn(body, "confirmedPricingVersion")) {
          return res.status(400).json({ success: false, code: "MAGIC_CONFIRMATION_REQUIRED",
            message: "Review and explicitly confirm the current delivery details and charge." });
        }
        const price = await (delivery.pricing ||
          require("../services/deliveryPricing.service").intraState)();
        if (body.confirmedDeliveryFee !== price.price ||
            body.confirmedPricingVersion !== price.version) {
          return res.status(409).json({ success: false, code: "DELIVERY_PRICE_CHANGED",
            message: "Delivery pricing changed. Refresh the price and confirm again." });
        }
        // The original controller rechecks this version WITHIN its transaction.
        body.deliveryPriceVersion = body.confirmedPricingVersion;
        return next();
      } catch (error) { return fail(res, error); }
    },
    (req, res, next) => (delivery.pin ||
      require("../middleware/transactionPin.middleware").requireTransactionPin)(req, res, next),
    (req, res, next) => (delivery.coverage ||
      require("../controllers/deliveryCoverage.controller").validateDeliveryCoverage)(req, res, next),
    (req, res, next) => (delivery.create ||
      require("../controllers/delivery.controller").createDelivery)(req, res, next));
  return router;
};
module.exports = createRouter();
module.exports.createRouter = createRouter;
module.exports.customerOnly = customerOnly;
