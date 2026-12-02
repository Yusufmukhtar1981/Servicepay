"use strict";
const express = require("express");
const jwt = require("jsonwebtoken");
const { protect } = require("../middleware/auth.middleware");
const { loadStaffRole, requirePermission } = require("../middleware/staffPermission.middleware");
const { STAFF_PERMISSIONS: P } = require("../config/staffPermissions");
const reporting = require("../services/officeLive.service");
const router = express.Router();
const ISSUER = "servicepay-office-live";
const AUDIENCE = "servicepay-office-display";
const USE = "office-live-display";
const deny = res => res.status(401).json({ success: false, message: "Office display session expired. Sign in again." });
const headOffice = (req, res, next) => req.user?.isDeleted !== true && req.staffAccess?.isHeadOffice === true &&
  req.staffAccess?.scope?.type === "GLOBAL" ? next() :
  res.status(403).json({ success: false, message: "Office Live requires authorized global Head Office access." });
// Scoped tokens deliberately contain no id/userId/_id: existing protect() rejects
// them on every other route. Internally delegate fresh-user/revocation checks to
// the established auth middleware; never return its transient access credential.
function authenticate(req, res, next) {
  const original = req.headers.authorization || "";
  const token = original.startsWith("Bearer ") ? original.slice(7).trim() : "";
  if (jwt.decode(token)?.tokenUse !== USE) return protect(req, res, next);
  try {
    const claims = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"], issuer: ISSUER, audience: AUDIENCE });
    if (!/^[a-f0-9]{24}$/i.test(claims.sub || "") || !Number.isInteger(claims.authTokenVersion) ||
      !Number.isInteger(claims.originIat) || !Number.isInteger(claims.exp)) return deny(res);
    const authRequest = Object.create(req);
    authRequest.headers = { ...req.headers, authorization: "Bearer " + jwt.sign({ id: claims.sub,
      authTokenVersion: claims.authTokenVersion, iat: claims.originIat, exp: Math.min(claims.exp, Math.floor(Date.now() / 1000) + 60) },
    process.env.JWT_SECRET, { algorithm: "HS256" }) };
    return protect(authRequest, res, () => {
      for (const key of ["user", "authTokenIssuedAt", "authAmr", "authTime"]) req[key] = authRequest[key];
      req.officeDisplay = true;
      next();
    });
  } catch (_) { return deny(res); }
}
router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  next();
});
const guards = [loadStaffRole, headOffice, requirePermission(P.DASHBOARD_VIEW), requirePermission(P.TRANSACTIONS_VIEW)];
router.post("/display-session", protect, ...guards, (req, res) => {
  if (Object.keys(req.body || {}).length || Object.keys(req.query || {}).length)
    return res.status(400).json({ success: false, message: "No display-session parameters are accepted." });
  const original = jwt.decode(req.headers.authorization.slice(7).trim());
  const now = Math.floor(Date.now() / 1000);
  const expiry = Math.min(now + 8 * 3600, Number(original?.exp || now));
  if (expiry <= now) return deny(res);
  const token = jwt.sign({ tokenUse: USE, sub: String(req.user._id),
    authTokenVersion: Number(req.user.authTokenVersion || 0),
    originIat: Number(original.iat || now), exp: expiry }, process.env.JWT_SECRET,
  { algorithm: "HS256", issuer: ISSUER, audience: AUDIENCE });
  return res.json({ success: true, data: { token, expiresAt: new Date(expiry * 1000).toISOString() } });
});
router.get("/snapshot", authenticate, ...guards, async (req, res) => {
  if (Object.keys(req.query || {}).length)
    return res.status(400).json({ success: false, message: "Office Live uses a fixed reporting window." });
  try { return res.json({ success: true, data: await reporting.snapshot() }); }
  catch (_) {
    // Never serialize database diagnostics or provider/customer data.
    res.set("Retry-After", "25");
    return res.status(503).json({ success: false, message: "Office Live data is temporarily unavailable. Last displayed data may be stale." });
  }
});
module.exports = router;
