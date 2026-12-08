"use strict";

const DEFINITE_PRE_CREATION_PATTERN =
  /not whitelisted|unauthorized|invalid api key|invalid authentication|no api key|forbidden|product.*not enabled|not enabled for|disabled|not configured|not approved|kyc|bvn|consent|customer.*not.*validated|identification.*required|invalid.*email|invalid.*phone/i;

function isTimeoutError(error) {
  if (!error) return false;
  const code = String(error.code || "").toUpperCase();
  const status = Number(error.statusCode || error.response?.status || 0);
  const message = String(error.message || "");
  return (
    code === "ECONNABORTED" ||
    code === "ETIMEDOUT" ||
    code === "ESOCKETTIMEDOUT" ||
    status === 504 ||
    status === 408 ||
    /timed?\s*out/i.test(message)
  );
}

function isNetworkError(error) {
  if (!error) return false;
  const code = String(error.code || "").toUpperCase();
  return [
    "ECONNRESET",
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EPIPE",
    "ERR_NETWORK",
  ].includes(code);
}

function isDefinitePreCreationRejection(error) {
  if (!error) return false;
  if (error.definitePreCreationRejection === true) return true;
  if (isTimeoutError(error) || isNetworkError(error)) return false;

  const status = Number(error.statusCode || error.response?.status || 0);
  const message = String(error.message || "");

  if (error.code === "PROVIDER_DISABLED" || error.code === "PROVIDER_NOT_READY" ||
      error.code === "COMPLIANCE_REQUIREMENT_UNMET") {
    return true;
  }

  // Missing local configuration or pre-dispatch validation never reached the provider.
  if (!error.providerResponse && (status === 400 || status === 503) &&
      DEFINITE_PRE_CREATION_PATTERN.test(message)) {
    return true;
  }

  // Explicit 4xx access/auth/whitelist/product-enablement rejection from provider.
  if (error.providerResponse && status >= 400 && status < 500 &&
      DEFINITE_PRE_CREATION_PATTERN.test(message)) {
    return true;
  }

  return false;
}

function classifyProviderFailure(error) {
  const message = String(error?.message || "");
  const status = Number(error?.statusCode || error?.response?.status || 500);
  const ipMatch = /this ip address (\d{1,3}(?:\.\d{1,3}){3}) is not whitelisted/i.exec(message);

  if (ipMatch) {
    return { category: "IP_NOT_WHITELISTED", status, outboundIp: ipMatch[1] };
  }
  if (error?.code === "PROVIDER_DISABLED") {
    return { category: "PROVIDER_DISABLED", status: 503 };
  }
  if (error?.code === "COMPLIANCE_REQUIREMENT_UNMET") {
    return { category: "COMPLIANCE_REQUIREMENT_UNMET", status: 400 };
  }
  if (isTimeoutError(error)) {
    return { category: "PROVIDER_TIMEOUT", status: 504 };
  }
  if (status === 401 || status === 403 || /unauthorized|invalid api key|invalid authentication/i.test(message)) {
    return { category: "PROVIDER_AUTH_REJECTED", status };
  }
  if (status === 400 || status === 422) {
    return { category: "PROVIDER_VALIDATION_REJECTED", status };
  }
  if (!error?.providerResponse && status === 503) {
    return { category: "CONFIGURATION_UNAVAILABLE", status: 503 };
  }
  return { category: "PROVIDER_UNAVAILABLE", status };
}

function safeLogProviderFailure(event, provider, error, extra = {}) {
  const classified = classifyProviderFailure(error);
  const entry = {
    event,
    provider: String(provider || "UNKNOWN"),
    status: classified.status,
    category: classified.category,
    ...(classified.outboundIp ? { outboundIp: classified.outboundIp } : {}),
    ...(extra.attemptId ? { attemptId: extra.attemptId } : {}),
    ...(extra.reference ? { reference: extra.reference } : {}),
    ...(extra.reason ? { reason: String(extra.reason).slice(0, 120) } : {}),
  };
  console.error(JSON.stringify(entry));
  return entry;
}

function createProviderError(message, {
  statusCode = 503,
  code = "PROVIDER_ERROR",
  provider = null,
  providerResponse = null,
  definitePreCreationRejection = false,
} = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (provider) err.provider = provider;
  if (providerResponse !== undefined && providerResponse !== null) {
    err.providerResponse = providerResponse;
  }
  err.definitePreCreationRejection = definitePreCreationRejection;
  return err;
}

module.exports = {
  isTimeoutError,
  isNetworkError,
  isDefinitePreCreationRejection,
  classifyProviderFailure,
  safeLogProviderFailure,
  createProviderError,
};
