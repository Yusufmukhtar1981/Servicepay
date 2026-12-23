"use strict";

// Global management/referral commission pause remains fail-closed unless explicitly enabled.
// Role-specific commission controls allow Delivery Riders and Keke Riders to earn normally
// while Aggregator, State Manager, and Zonal Manager commissions remain paused independently.
const enabled = () => process.env.COMMISSION_ENABLED === "true";
const CODE = "COMMISSION_PROCESSING_DISABLED";
const MESSAGE = "Automatic commission processing is disabled for paused management roles. Historical records remain available; refund-linked reversals remain active.";

const ROLE_DEFAULTS = Object.freeze({
  AGGREGATOR: false,
  STATE_MANAGER: false,
  ZONAL_MANAGER: false,
  DELIVERY_RIDER: true,
  KEKE_RIDER: true,
});

const ROLE_KEYS = Object.freeze(Object.keys(ROLE_DEFAULTS));

let cachedRoleControls = { ...ROLE_DEFAULTS };
let cachedAt = 0;
const CACHE_TTL_MS = 15_000;

function normalizeRoleCategory(role = "") {
  const key = String(role || "").trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (key === "AGGREGATOR" || key === "AGENT") return "AGGREGATOR";
  if (key === "STATE_MANAGER") return "STATE_MANAGER";
  if (key === "ZONAL_MANAGER") return "ZONAL_MANAGER";
  if (key === "DELIVERY_RIDER") return "DELIVERY_RIDER";
  if (key === "KEKE_RIDER" || key === "KEKE_DRIVER" || key === "KEKE") return "KEKE_RIDER";
  return key;
}

function coerceRoleControls(raw = {}) {
  const out = {};
  for (const k of ROLE_KEYS) {
    out[k] = typeof raw?.[k] === "boolean" ? raw[k] : ROLE_DEFAULTS[k];
  }
  return out;
}

function setRoleControlsCache(raw = {}) {
  cachedRoleControls = coerceRoleControls(raw);
  cachedAt = Date.now();
  return { ...cachedRoleControls };
}

function getRoleControlsSync() {
  return { ...cachedRoleControls };
}

async function getRoleControls({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedAt > 0 && Date.now() - cachedAt < CACHE_TTL_MS) {
    return { ...cachedRoleControls };
  }
  try {
    const mongoose = require("mongoose");
    if (mongoose.connection?.readyState === 1) {
      const AppSettings = require("../models/appSettings.model");
      const doc = await AppSettings.findOne({ key: "GLOBAL_SETTINGS" })
        .select("commissionRoleControls")
        .lean();
      if (doc?.commissionRoleControls) {
        return setRoleControlsCache(doc.commissionRoleControls);
      }
    }
  } catch (err) {
    console.warn("[COMMISSION_CONTROL] Role settings lookup fell back to defaults:", err?.message || err);
  }
  return getRoleControlsSync();
}

function isRoleEnabledSync(role) {
  const cat = normalizeRoleCategory(role);
  if (Object.prototype.hasOwnProperty.call(cachedRoleControls, cat)) {
    return cachedRoleControls[cat] === true;
  }
  return enabled();
}

async function isRoleEnabled(role, options = {}) {
  const cat = normalizeRoleCategory(role);
  const controls = await getRoleControls(options);
  if (Object.prototype.hasOwnProperty.call(controls, cat)) {
    return controls[cat] === true;
  }
  return enabled();
}

const skipped = (extra = {}) => ({ disabled: true, code: CODE, ...extra });
const assertEnabled = () => {
  if (!enabled()) throw Object.assign(new Error(MESSAGE), {
    code: CODE, status: 503, statusCode: 503,
  });
};
const status = () => ({
  enabled: enabled(),
  readOnly: !enabled(),
  refundReversalsEnabled: true,
  code: enabled() ? null : CODE,
  message: enabled() ? "Commission processing is enabled." : MESSAGE,
  roleControls: getRoleControlsSync(),
});
const deny = (res) => res.status(503).json({ success: false, code: CODE, message: MESSAGE });
const requireEnabled = (_req, res, next) => (enabled() ? next() : deny(res));
const readOnlyWhenDisabled = (req, res, next) =>
  ["GET", "HEAD", "OPTIONS"].includes(req.method) ? next() : requireEnabled(req, res, next);

module.exports = {
  enabled,
  skipped,
  status,
  assertEnabled,
  deny,
  requireEnabled,
  readOnlyWhenDisabled,
  CODE,
  MESSAGE,
  ROLE_DEFAULTS,
  ROLE_KEYS,
  normalizeRoleCategory,
  coerceRoleControls,
  setRoleControlsCache,
  getRoleControls,
  getRoleControlsSync,
  isRoleEnabled,
  isRoleEnabledSync,
};
