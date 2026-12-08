"use strict";

const axios = require("axios");
const crypto = require("node:crypto");
const { classifyProviderFailure, createProviderError } = require("./errors");

const ID = "FINCRA";
const DISPLAY_NAME = "Fincra";
const ALLOWED_CHANNELS = new Set([
  "wema",
  "globus",
  "habari",
  "sterling",
  "moniepoint",
  "uba",
  "opay",
]);

function getBaseUrl() {
  return String(process.env.FINCRA_BASE_URL || "https://api.fincra.com")
    .trim()
    .replace(/\/+$/, "");
}

function getChannel() {
  const configured = String(process.env.FINCRA_VA_CHANNEL || "wema")
    .trim()
    .toLowerCase();
  return ALLOWED_CHANNELS.has(configured) ? configured : "wema";
}

function getHeaders() {
  const apiKey = String(process.env.FINCRA_API_KEY || "").trim();
  const publicKey = String(process.env.FINCRA_PUBLIC_KEY || "").trim();
  const businessId = String(process.env.FINCRA_BUSINESS_ID || "").trim();

  if (!apiKey) {
    throw createProviderError("Fincra API key is not configured.", {
      statusCode: 503,
      code: "CONFIGURATION_UNAVAILABLE",
      provider: ID,
      definitePreCreationRejection: true,
    });
  }

  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "api-key": apiKey,
    ...(publicKey ? { "x-pub-key": publicKey } : {}),
    ...(businessId ? { "x-business-id": businessId } : {}),
  };
}

function getReadiness() {
  const apiKey = Boolean(String(process.env.FINCRA_API_KEY || "").trim());
  const webhookSecret = Boolean(String(process.env.FINCRA_WEBHOOK_SECRET || "").trim());
  const approved = String(process.env.FINCRA_VA_APPROVED || "").trim().toLowerCase() === "true";

  const reasons = [];
  if (!apiKey) reasons.push("FINCRA_API_KEY is not configured.");
  if (!webhookSecret) reasons.push("FINCRA_WEBHOOK_SECRET is not configured.");
  if (!approved) {
    reasons.push(
      "Fincra business-model approval not confirmed (set FINCRA_VA_APPROVED=true after approval)."
    );
  }

  return {
    provider: ID,
    displayName: DISPLAY_NAME,
    adapterImplemented: true,
    credentialsConfigured: apiKey,
    webhookConfigured: webhookSecret,
    complianceApproved: approved,
    timeoutLookupSupported: true,
    productionReady: apiKey && webhookSecret && approved,
    readinessReasons: reasons,
  };
}

async function fincraRequest({ method, endpoint, data, params, timeout = 30000 }) {
  try {
    const response = await axios({
      method,
      url: `${getBaseUrl()}${endpoint}`,
      headers: getHeaders(),
      data,
      params,
      timeout,
      validateStatus: () => true,
    });

    if (response.status < 200 || response.status >= 300) {
      const message =
        response.data?.message ||
        response.data?.error ||
        `Fincra request failed with status ${response.status}.`;
      throw createProviderError(message, {
        statusCode: response.status,
        code: "FINCRA_API_ERROR",
        provider: ID,
        providerResponse: response.data || null,
        definitePreCreationRejection:
          response.status === 400 ||
          response.status === 401 ||
          response.status === 403 ||
          response.status === 422,
      });
    }

    return response.data;
  } catch (error) {
    if (error.provider === ID) throw error;
    if (error.code === "ECONNABORTED") {
      throw createProviderError("Fincra request timed out.", {
        statusCode: 504,
        code: "ECONNABORTED",
        provider: ID,
        definitePreCreationRejection: false,
      });
    }
    throw createProviderError(error.message || "Unable to connect to Fincra.", {
      statusCode: error.response?.status || error.statusCode || 502,
      code: error.code || "FINCRA_NETWORK_ERROR",
      provider: ID,
      providerResponse: error.response?.data || null,
      definitePreCreationRejection: false,
    });
  }
}

function extractVirtualAccount(providerResponse, fallbackReference = "") {
  const data = providerResponse?.data || providerResponse || {};
  const info = data.accountInformation || data.account_information || data;

  const accountNumber = String(
    info.accountNumber || info.account_number || data.accountNumber || ""
  ).trim();
  const accountName = String(
    info.accountName || info.account_name || data.accountName || ""
  ).trim();
  const bankName = String(
    info.bankName || info.bank_name || data.bankName || ""
  ).trim();
  const bankCode = String(
    info.bankCode || info.bank_code || data.bankCode || ""
  ).trim();
  const providerAccountId = String(data._id || data.id || "").trim();
  const accountReference = String(
    data.merchantReference || data.reference || fallbackReference || ""
  ).trim();

  if (!/^\d{10}$/.test(accountNumber)) return null;

  return {
    provider: ID,
    accountNumber,
    accountName: accountName || null,
    bankName: bankName || null,
    bankCode: bankCode || null,
    accountReference: accountReference || undefined,
    customerReference: accountReference || undefined,
    providerAccountId: providerAccountId || null,
    providerCustomerId: providerAccountId || null,
    status: "ACTIVE",
  };
}

function assertCompliance({ customer, kycProfile, customerBvn }) {
  const readiness = getReadiness();
  if (!readiness.complianceApproved) {
    throw createProviderError(
      "Fincra virtual account activation requires confirmed provider business-model approval.",
      {
        statusCode: 503,
        code: "COMPLIANCE_REQUIREMENT_UNMET",
        provider: ID,
        definitePreCreationRejection: true,
      }
    );
  }

  const kycVerified =
    customer?.kycVerified === true ||
    kycProfile?.status === "VERIFIED" ||
    kycProfile?.bvnVerified === true;
  if (!kycVerified) {
    throw createProviderError(
      "Customer KYC verification is required before creating a Fincra permanent NGN virtual account.",
      {
        statusCode: 400,
        code: "COMPLIANCE_REQUIREMENT_UNMET",
        provider: ID,
        definitePreCreationRejection: true,
      }
    );
  }

  const bvn = String(customerBvn || "").trim();
  if (!/^\d{11}$/.test(bvn)) {
    throw createProviderError(
      "A valid 11-digit customer BVN is required for Fincra permanent NGN virtual accounts.",
      {
        statusCode: 400,
        code: "COMPLIANCE_REQUIREMENT_UNMET",
        provider: ID,
        definitePreCreationRejection: true,
      }
    );
  }

  return bvn;
}

async function createVirtualAccount({
  customer,
  kycProfile,
  customerBvn,
  firstName,
  lastName,
  email,
  phoneNumber,
  merchantReference,
}) {
  const bvn = assertCompliance({ customer, kycProfile, customerBvn });
  const ref = String(merchantReference || "").trim();
  if (!ref) {
    throw createProviderError("A unique merchantReference is required for Fincra.", {
      statusCode: 400,
      code: "INVALID_REQUEST",
      provider: ID,
      definitePreCreationRejection: true,
    });
  }

  const response = await fincraRequest({
    method: "POST",
    endpoint: "/profile/virtual-accounts/requests",
    data: {
      currency: "NGN",
      accountType: "individual",
      channel: getChannel(),
      merchantReference: ref,
      phoneNumber: String(phoneNumber || "").trim(),
      KYCInformation: {
        firstName: String(firstName || "").trim(),
        lastName: String(lastName || "").trim(),
        email: String(email || "").trim().toLowerCase(),
        bvn,
      },
    },
  });

  const parsed = extractVirtualAccount(response, ref);
  if (!parsed) {
    throw createProviderError("Fincra did not return a valid 10-digit virtual account number.", {
      statusCode: 502,
      code: "FINCRA_INVALID_RESPONSE",
      provider: ID,
      providerResponse: response,
      definitePreCreationRejection: false,
    });
  }

  return {
    ...parsed,
    accountName: parsed.accountName || customer?.fullName || `${firstName} ${lastName}`.trim(),
  };
}

async function checkAccountStatus({ merchantReference }) {
  const ref = String(merchantReference || "").trim();
  if (!ref) {
    return { supported: true, authoritative: false, exists: null, account: null };
  }
  try {
    const response = await fincraRequest({
      method: "GET",
      endpoint: "/profile/virtual-accounts",
      params: { merchantReference: ref, currency: "NGN", page: 1, perPage: 10 },
      timeout: 20000,
    });
    const list = Array.isArray(response?.data?.results)
      ? response.data.results
      : Array.isArray(response?.data)
        ? response.data
        : [];
    const match = list.find(
      (item) => String(item?.merchantReference || "").trim() === ref
    );
    if (!match) {
      return { supported: true, authoritative: true, exists: false, account: null };
    }
    const parsed = extractVirtualAccount({ data: match }, ref);
    if (parsed) {
      return { supported: true, authoritative: true, exists: true, account: parsed };
    }
    // Account exists on Fincra (e.g., pending) without an assigned NUBAN yet — do not duplicate!
    return {
      supported: true,
      authoritative: true,
      exists: true,
      pending: true,
      account: null,
      providerAccountId: String(match._id || match.id || "").trim() || null,
    };
  } catch (error) {
    return {
      supported: true,
      authoritative: false,
      exists: null,
      account: null,
      errorCategory: classifyProviderFailure(error).category,
    };
  }
}

function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = String(process.env.FINCRA_WEBHOOK_SECRET || "").trim();
  if (!secret) {
    return { valid: false, reason: "WEBHOOK_SECRET_NOT_CONFIGURED" };
  }
  const provided = String(signatureHeader || "").trim().toLowerCase();
  if (!provided || !/^[a-f0-9]+$/i.test(provided)) {
    return { valid: false, reason: "SIGNATURE_MISSING_OR_MALFORMED" };
  }
  const buffer = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(String(rawBody || ""), "utf8");
  const expected = crypto
    .createHmac("sha512", secret)
    .update(buffer)
    .digest("hex")
    .toLowerCase();
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(provided, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: "SIGNATURE_MISMATCH" };
  }
  return { valid: true, reason: null };
}

async function verifyCollectionPayment(reference) {
  const ref = String(reference || "").trim();
  if (!ref) {
    throw createProviderError("Collection reference is required for Fincra verification.", {
      statusCode: 400,
      code: "INVALID_REFERENCE",
      provider: ID,
      definitePreCreationRejection: true,
    });
  }

  const response = await fincraRequest({
    method: "GET",
    endpoint: `/collections/reference/${encodeURIComponent(ref)}`,
    timeout: 25000,
  });

  const data = response?.data || {};
  const status = String(data.status || "").trim().toLowerCase();
  const currency = String(
    data.destinationCurrency || data.sourceCurrency || data.currency || ""
  )
    .trim()
    .toUpperCase();
  const rawAmount = Number(
    data.amountReceived ?? data.destinationAmount ?? data.sourceAmount ?? data.amount
  );
  const fee = Number(data.fee || 0);
  const virtualAccountId = String(
    data.virtualAccount?._id || data.virtualAccount?.id || data.virtualAccount || ""
  ).trim();
  const accountNumber = String(
    data.virtualAccount?.accountNumber ||
      data.virtualAccount?.accountInformation?.accountNumber ||
      data.accountNumber ||
      ""
  ).trim();

  const verified =
    status === "successful" &&
    currency === "NGN" &&
    Number.isFinite(rawAmount) &&
    rawAmount > 0;

  return {
    verified,
    provider: ID,
    reference: String(data.reference || ref).trim(),
    status,
    currency,
    amount: Number.isFinite(rawAmount) ? Math.round(rawAmount * 100) / 100 : 0,
    fees: Number.isFinite(fee) ? Math.round(fee * 100) / 100 : 0,
    virtualAccountId: virtualAccountId || null,
    accountNumber: /^\d{10}$/.test(accountNumber) ? accountNumber : null,
    rawData: data,
  };
}

async function healthCheck() {
  const started = Date.now();
  try {
    await fincraRequest({
      method: "GET",
      endpoint: "/profile/virtual-accounts",
      params: { page: 1, perPage: 1 },
      timeout: 15000,
    });
    return {
      provider: ID,
      status: "HEALTHY",
      ok: true,
      httpStatus: 200,
      latencyMs: Date.now() - started,
      category: null,
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    const classified = classifyProviderFailure(error);
    return {
      provider: ID,
      status: "DEGRADED",
      ok: false,
      httpStatus: classified.status,
      latencyMs: Date.now() - started,
      category: classified.category,
      checkedAt: new Date().toISOString(),
    };
  }
}

module.exports = {
  id: ID,
  displayName: DISPLAY_NAME,
  getReadiness,
  extractVirtualAccount,
  createVirtualAccount,
  checkAccountStatus,
  verifyWebhookSignature,
  verifyCollectionPayment,
  healthCheck,
};
