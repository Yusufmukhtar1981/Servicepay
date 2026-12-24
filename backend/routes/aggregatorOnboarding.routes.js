"use strict";
const express = require("express");
const path = require("path");
const { protect, adminOnly } = require("../middleware/auth.middleware");
const { loadStaffRole, requirePermission } = require("../middleware/staffPermission.middleware");
const { STAFF_PERMISSIONS: P } = require("../config/staffPermissions");
const service = require("../services/aggregatorOnboarding.service");

const safe = (fn, status = 200) => async (req, res) => {
  res.set("Cache-Control", "private, no-store");
  try {
    return res.status(status).json({ success: true, ...await fn(req) });
  } catch (error) {
    // Never log request bodies: they carry codes, passcodes and PINs.
    const code = Number(error.statusCode || error.status) || 500;
    if (code >= 500) console.error("Onboarding request failed:", { name: error.name, code: error.code });
    return res.status(code).json({ success: false, code: error.code,
      message: code < 500 || code === 503 && error.statusCode ? error.message : "Onboarding is temporarily unavailable. Please try again." });
  }
};

/* Public: the customer activates their own account. */
const publicRouter = express.Router();
publicRouter.get("/activate", (req, res) => {
  res.set({
    "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  });
  res.sendFile(path.join(__dirname, "../views/customerActivation.html"));
});
publicRouter.get("/logo.png", (req, res) => res.sendFile(path.join(__dirname, "../public/servicepay-logo.png")));
publicRouter.post("/start", safe(req => service.startActivation(req.body || {}, req.ip)));
// Bounded per-IP ceiling on top of the five attempts allowed per code.
const attempts = new Map();
publicRouter.post("/complete", (req, res, next) => {
  const now = Date.now(), key = String(req.ip || "unknown");
  let entry = attempts.get(key);
  if (!entry || entry.until <= now) entry = { count: 0, until: now + 900000 };
  if (attempts.size > 5000) attempts.delete(attempts.keys().next().value);
  attempts.set(key, entry);
  if (++entry.count > 30) return res.status(429).json({ success: false, message: "Too many attempts. Please wait and try again." });
  next();
}, safe(req => service.completeActivation(req.body || {}), 201));

/* Aggregator: mounted behind `protect` inside the management router. */
const aggregatorRouter = express.Router();
aggregatorRouter.use((req, res, next) => req.user?.role === "AGENT" && req.user.status === "ACTIVE" ? next()
  : res.status(403).json({ success: false, message: "Only an active Aggregator can use customer onboarding." }));
aggregatorRouter.get("/summary", safe(req => service.summary(req.user)));
aggregatorRouter.get("/customers", safe(req => service.customers(req.user, req.query)));
aggregatorRouter.get("/history", safe(req => service.history(req.user, req.query)));
aggregatorRouter.get("/referral", safe(req => service.referral(req.user)));
aggregatorRouter.post("/invitations", safe(req => service.invite(req.user, req.body || {}), 201));
aggregatorRouter.post("/invitations/:id/cancel", safe(req => service.cancel(req.user, req.params.id)));

/* Head Office monitoring. */
const adminRouter = express.Router();
adminRouter.use(protect, adminOnly("HEAD_OFFICE", "HEAD_OFFICE_ADMIN", "ADMIN", "SUPER_ADMIN", "SERVICEPAY_SUPER_ADMIN"),
  loadStaffRole, requirePermission(P.USERS_VIEW));
adminRouter.get("/aggregators", safe(req => service.headOfficeReport(req.query)));

module.exports = { publicRouter, aggregatorRouter, adminRouter };
