"use strict";

// Fail closed: never serialize an exception, response body, headers or URL.
const TRANSPORT_CODES = new Set([
  "ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED",
  "ENOTFOUND", "EAI_AGAIN", "EPIPE", "EPROTO",
  "ERR_NETWORK", "ERR_BAD_REQUEST", "ERR_BAD_RESPONSE", "ERR_CANCELED",
  "ERR_FR_TOO_MANY_REDIRECTS", "ERR_INVALID_URL",
  "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID",
]);
const PROVIDER_CODES = new Set([
  "invalid_api_key", "insufficient_quota", "rate_limit_exceeded",
  "billing_hard_limit_reached", "model_not_found", "permission_denied",
  "account_deactivated", "invalid_request_error",
  "unsupported_country_region_territory", "content_policy_violation",
]);
function get(value, name) {
  try { return value != null ? value[name] : undefined; } catch (_) { return undefined; }
}
function describeFailure(error, requestId) {
  const response = get(error, "response");
  const status = get(response, "status");
  const code = get(error, "code");
  const providerCode = get(get(get(response, "data"), "error"), "code");
  const upstreamStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
  const transportCode = typeof code === "string" && TRANSPORT_CODES.has(code) ? code : null;
  return {
    event: "MARKETING_AI_PROVIDER_FAILURE",
    // This is the server-generated nativeRequest ID, never an actor/customer ID
    // or client-supplied idempotency key.
    requestId: typeof requestId === "string" && /^[a-f0-9]{24}$/.test(requestId) ? requestId : null,
    kind: code === "MARKETING_AI_INVALID_RESPONSE" ? "INVALID_PROVIDER_RESPONSE" :
      upstreamStatus !== null ? "HTTP_ERROR" : transportCode ? "TRANSPORT_ERROR" : "UNCLASSIFIED",
    upstreamStatus,
    transportCode,
    providerCode: typeof providerCode === "string" && PROVIDER_CODES.has(providerCode) ? providerCode : null,
  };
}
function logFailure(error, requestId, logger = line => console.error(line)) {
  // Diagnostics must not replace the original failure or affect quota/retries.
  try { logger(JSON.stringify(describeFailure(error, requestId))); } catch (_) {}
}
module.exports = { describeFailure, logFailure };
