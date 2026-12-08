"use strict";

const securewaveService = require("../securewave.service");
const { classifyProviderFailure } = require("./errors");

const ID = "SECUREWAVENG";
const DISPLAY_NAME = "SecureWaveNG";

function getReadiness() {
  const publicKey = Boolean(String(process.env.SECUREWAVE_PUBLIC_KEY || "").trim());
  const secretKey = Boolean(String(process.env.SECUREWAVE_SECRET_KEY || "").trim());
  const businessId = Boolean(String(process.env.SECUREWAVE_BUSINESS_ID || "").trim());
  const merchantBvn = /^\d{11}$/.test(String(process.env.SECUREWAVE_MERCHANT_BVN || "").trim());
  const webhookSecret = Boolean(String(process.env.SECUREWAVE_WEBHOOK_SECRET || "").trim());

  const reasons = [];
  if (!publicKey || !secretKey) reasons.push("SecureWaveNG API keys are not configured.");
  if (!businessId) reasons.push("SecureWaveNG Business ID is not configured.");
  if (!merchantBvn) reasons.push("SecureWaveNG merchant BVN must be 11 digits.");
  if (!webhookSecret) reasons.push("SecureWaveNG webhook secret is not configured.");

  return {
    provider: ID,
    displayName: DISPLAY_NAME,
    adapterImplemented: true,
    credentialsConfigured: publicKey && secretKey && businessId && merchantBvn,
    webhookConfigured: webhookSecret,
    complianceApproved: true,
    timeoutLookupSupported: false,
    productionReady: publicKey && secretKey && businessId && merchantBvn,
    readinessReasons: reasons,
  };
}

function extractVirtualAccount(providerResponse) {
  const responseData = providerResponse?.data;
  let account = null;

  if (Array.isArray(responseData)) {
    account = responseData[0] || null;
  } else if (responseData && typeof responseData === "object") {
    if (Array.isArray(responseData.accounts)) {
      account = responseData.accounts[0] || null;
    } else if (responseData.virtual_account && typeof responseData.virtual_account === "object") {
      account = responseData.virtual_account;
    } else if (responseData.virtualAccount && typeof responseData.virtualAccount === "object") {
      account = responseData.virtualAccount;
    } else {
      account = responseData;
    }
  }

  if (!account) return null;

  const accountNumber = String(
    account.account_number || account.accountNumber || account.number || ""
  ).trim();
  const accountName = String(
    account.account_name || account.accountName || account.name || ""
  ).trim();
  const bankName = String(
    account.bank_name || account.bankName || account.bank?.name || ""
  ).trim();
  const bankCode = String(
    account.bank_code || account.bankCode || account.bank?.code || ""
  ).trim();
  const customerReference = String(
    account.customer_reference ||
      account.customerReference ||
      account.reference ||
      responseData?.customer_reference ||
      responseData?.customerReference ||
      ""
  ).trim();
  const providerCustomerId = String(
    account.customer_id ||
      account.customerId ||
      account.id ||
      responseData?.customer_id ||
      responseData?.customerId ||
      ""
  ).trim();

  if (!/^\d{10}$/.test(accountNumber) || !bankName) return null;

  return {
    provider: ID,
    accountNumber,
    accountName: accountName || null,
    bankName: bankName || null,
    bankCode: bankCode || null,
    customerReference: customerReference || undefined,
    accountReference: customerReference || undefined,
    providerAccountId: providerCustomerId || null,
    providerCustomerId: providerCustomerId || null,
    status: "ACTIVE",
  };
}

async function createVirtualAccount({ customer, firstName, lastName, email, phoneNumber }) {
  const providerResponse = await securewaveService.generateVirtualAccount({
    email,
    firstName,
    lastName,
    phoneNumber,
  });

  const parsed = extractVirtualAccount(providerResponse);
  if (
    !parsed ||
    providerResponse?.success === false ||
    providerResponse?.status === false ||
    ["failed", "error"].includes(String(providerResponse?.status || "").toLowerCase())
  ) {
    const error = new Error("SecureWaveNG did not return a valid virtual account number.");
    error.statusCode = 502;
    error.providerResponse = providerResponse;
    throw error;
  }

  return {
    ...parsed,
    accountName: parsed.accountName || customer.fullName || `${firstName} ${lastName}`.trim(),
  };
}

// Per verified SecureWaveNG contract, no authoritative customer-reference lookup endpoint exists.
async function checkAccountStatus() {
  return {
    supported: false,
    authoritative: false,
    exists: null,
    account: null,
  };
}

async function healthCheck() {
  const started = Date.now();
  try {
    await securewaveService.getBanks();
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
  healthCheck,
};
