"use strict";
const { createHash } = require("node:crypto");
const clients = new Map();
const windowMs = 15 * 60 * 1000;
const maxKeys = 10000;

// Process-local abuse limit for public sign-up. The address limit is generous
// because many Nigerian mobile customers share one carrier address.
const registrationRateLimit = (req, res, next) => {
  const now = Date.now();
  const phone = String(req.body?.phone || "").replace(/\D/g, "").slice(-10);
  const keys = [[`ip:${req.ip || req.socket?.remoteAddress || "unknown"}`, 100]];
  if (phone) keys.push([`phone:${createHash("sha256").update(phone).digest("hex")}`, 10]);
  let resetAt = 0;
  for (const [key, limit] of keys) {
    let record = clients.get(key);
    if (!record || record.expires <= now) record = { count: 0, expires: now + windowMs };
    record.count++;
    clients.set(key, record);
    if (record.count > limit) resetAt = Math.max(resetAt, record.expires);
  }
  while (clients.size > maxKeys) clients.delete(clients.keys().next().value);
  if (!resetAt) return next();
  res.set?.("Retry-After", String(Math.max(1, Math.ceil((resetAt - now) / 1000))));
  return res.status(429).json({ success: false, code: "REGISTRATION_RATE_LIMITED",
    message: "Too many registration attempts. Please wait 15 minutes and try again." });
};

module.exports = { registrationRateLimit, _resetForTests: () => clients.clear() };
