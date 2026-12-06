"use strict";

// Fail closed, including when configuration is absent or malformed. This is a
// process-local control: ordinary payments never query configuration storage.
const enabled = () => process.env.COMMISSION_ENABLED === "true";
const CODE = "COMMISSION_PROCESSING_DISABLED";
const MESSAGE = "Automatic commission processing is disabled. Historical records remain available; refund-linked reversals remain active.";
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
});
const deny = res => res.status(503).json({ success: false, code: CODE, message: MESSAGE });
const requireEnabled = (_req, res, next) => enabled() ? next() : deny(res);
const readOnlyWhenDisabled = (req, res, next) =>
  ["GET", "HEAD", "OPTIONS"].includes(req.method) ? next() : requireEnabled(req, res, next);

module.exports = { enabled, skipped, status, assertEnabled, deny, requireEnabled, readOnlyWhenDisabled, CODE, MESSAGE };
