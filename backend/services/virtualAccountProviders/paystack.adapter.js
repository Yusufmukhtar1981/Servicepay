"use strict";

const axios = require("axios");
const crypto = require("node:crypto");
const { classifyProviderFailure, createProviderError } = require("./errors");

const ID = "PAYSTACK";
const DISPLAY_NAME = "Paystack";

function getBaseUrl() {
  return String(process.env.PAYSTACK_BASE_URL || "https://api.paystack.co")
    .trim()
    .replace(/\/+$/, "");
}

function getSecretKey() {
  const secretKey = String(process.env.PAYSTACK_SECRET_KEY || "").trim();
  if (!secretKey.startsWith("sk_")) {
    throw createProviderError("PAYSTACK_SECRET_KEY is missing or invalid.", {
      statusCode: 503,
      code: "CONFIGURATION_UNAVAILABLE",
      provider: ID,
      definitePreCreationRejection: true,
    });
  }
  return secretKey;
}

function getPreferredBank() {
  return String(process.env.PAYSTACK_PREFERRED_BANK || "wema-bank").trim();
}

function getReadiness() {
  const secretKey = String(process.env.PAYSTACK_SECRET_KEY || "").trim();
  const keyValid = secretKey.startsWith("sk_");
  const webhookSecret = Boolean(
    String(process.env.PAYSTACK_WEBHOOK_SECRET || secretKey).trim()
  );
  const preferredBankConfigured = Boolean(
    String(process.env.PAYSTACK_PREFERRED_BANK || "").trim()
  );
  const approved =
    String(process.env.PAYSTACK_DVA_APPROVED || "").trim().toLowerCase() === "true";

  const reasons = [];
  if (!keyValid) reasons.push("PAYSTACK_SECRET_KEY is missing or invalid.");
  if (!preferredBankConfigured) {
    reasons.push("PAYSTACK_PREFERRED_BANK is not configured.");
  }
  if (!approved) {
    reasons.push(
      "Paystack Dedicated Virtual Accounts approval for financial services is not confirmed (set PAYSTACK_DVA_APPROVED=true after approval)."
    );
  }

  return {
    provider: ID,
    displayName: DISPLAY_NAME,
    adapterImplemented: true,
    credentialsConfigured: keyValid,
    webhookConfigured: keyValid && webhookSecret,
    preferredBankConfigured,
    complianceApproved: approved,
    timeoutLookupSupported: true,
    productionReady: keyValid && webhookSecret && preferredBankConfigured && approved,
    readinessReasons: reasons,
  };
}

async function paystackRequest({ method, endpoint, data, params, timeout = 30000 }) {
  try {
    const response = await axios({
      method,
      url: `${getBaseUrl()}${endpoint}`,
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        Authorization: `Bearer ${getSecretKey()}`,
      },
      data,
      params,
      timeout,
      validateStatus: () => true,
    });

    if (response.status < 200 || response.status >= 300 || response.data?.status === false) {
      const message =
        response.data?.message ||
        `Paystack request failed with status ${response.status}.`;
      const err = createProviderError(message, {
        statusCode: response.status >= 400 ? response.status : 502,
        code: "PAYSTACK_API_ERROR",
        provider: ID,
        providerResponse: response.data || null,
        definitePreCreationRejection:
          response.status === 400 ||
          response.status === 401 ||
          response.status === 403 ||
          response.status === 422,
      });
      err.endpoint = String(endpoint || "").split("?")[0];
      throw err;
    }

    return response.data;
  } catch (error) {
    if (error.provider === ID) throw error;
    if (error.code === "ECONNABORTED") {
      const err = createProviderError("Paystack request timed out.", {
        statusCode: 504,
        code: "ECONNABORTED",
        provider: ID,
        definitePreCreationRejection: false,
      });
      err.endpoint = String(endpoint || "").split("?")[0];
      throw err;
    }
    const err = createProviderError(error.message || "Unable to connect to Paystack.", {
      statusCode: error.response?.status || error.statusCode || 502,
      code: error.code || "PAYSTACK_NETWORK_ERROR",
      provider: ID,
      providerResponse: error.response?.data || null,
      definitePreCreationRejection: false,
    });
    err.endpoint = String(endpoint || "").split("?")[0];
    throw err;
  }
}

function extractVirtualAccount(accountPayload, customerCode = "") {
  const data = accountPayload?.data || accountPayload || {};
  const accountNumber = String(data.account_number || "").trim();
  if (!/^\d{10}$/.test(accountNumber)) return null;

  const accountName = String(data.account_name || "").trim();
  const bankName = String(data.bank?.name || data.bank_name || "").trim();
  const bankCode = String(
    data.bank?.slug || data.bank?.id || data.bank_code || ""
  ).trim();
  const providerAccountId = data.id !== undefined && data.id !== null ? String(data.id) : null;
  const resolvedCustomerCode = String(
    data.customer?.customer_code || customerCode || ""
  ).trim();
  const accountReference = providerAccountId
    ? `paystack_dva_${providerAccountId}`
    : resolvedCustomerCode || undefined;

  return {
    provider: ID,
    accountNumber,
    accountName: accountName || null,
    bankName: bankName || null,
    bankCode: bankCode || null,
    accountReference,
    customerReference: resolvedCustomerCode || undefined,
    providerAccountId,
    providerCustomerId: resolvedCustomerCode || null,
    status: "ACTIVE",
  };
}

function assertCompliance({ customer, consentAccepted }) {
  const readiness = getReadiness();
  if (!readiness.complianceApproved) {
    throw createProviderError(
      "Paystack Dedicated Virtual Accounts require confirmed financial-services approval.",
      {
        statusCode: 503,
        code: "PROVIDER_UNAVAILABLE",
        provider: ID,
        definitePreCreationRejection: true,
      }
    );
  }

  const hasConsent =
    consentAccepted === true ||
    Boolean(customer?.virtualAccount?.consentRecordedAt) ||
    Boolean(customer?.virtualAccountConsent?.acceptedAt);
  if (!hasConsent) {
    throw createProviderError(
      "Explicit customer consent is required before creating a Paystack Dedicated Virtual Account.",
      {
        statusCode: 400,
        code: "CONSENT_REQUIRED",
        provider: ID,
        definitePreCreationRejection: true,
      }
    );
  }
}

async function fetchOrCreatePaystackCustomer({ email, firstName, lastName, phoneNumber, providerCustomerId = null }) {
  const lookupKey = String(providerCustomerId || email || "").trim();
  try {
    const existing = await paystackRequest({
      method: "GET",
      endpoint: `/customer/${encodeURIComponent(lookupKey)}`,
      timeout: 20000,
    });
    if (existing?.data?.customer_code) {
      const cust = existing.data;
      const needsUpdate =
        (!String(cust.first_name || "").trim() && firstName) ||
        (!String(cust.last_name || "").trim() && lastName) ||
        (!String(cust.phone || "").trim() && phoneNumber);
      if (needsUpdate) {
        try {
          const updated = await paystackRequest({
            method: "PUT",
            endpoint: `/customer/${encodeURIComponent(cust.customer_code)}`,
            data: {
              first_name: String(cust.first_name || "").trim() || firstName,
              last_name: String(cust.last_name || "").trim() || lastName,
              phone: String(cust.phone || "").trim() || phoneNumber,
            },
            timeout: 20000,
          });
          if (updated?.data?.customer_code) {
            return { ...cust, ...updated.data };
          }
        } catch (_) {
          // Proceed with existing customer record if update is not permitted.
        }
      }
      return cust;
    }
  } catch (error) {
    // Only create when Paystack explicitly returns 404 (customer not found).
    if (error.statusCode !== 404) {
      throw error;
    }
  }

  const created = await paystackRequest({
    method: "POST",
    endpoint: "/customer",
    data: {
      email,
      first_name: firstName,
      last_name: lastName,
      phone: phoneNumber,
    },
    timeout: 25000,
  });
  return created.data;
}

async function validatePaystackCustomer({
  customerCode,
  firstName,
  lastName,
  customerBvn,
  bankAccountNumber,
  bankCode,
}) {
  const bvn = String(customerBvn || "").trim();
  const accountNumber = String(bankAccountNumber || "").trim();
  const code = String(bankCode || "").trim();
  if (!/^\d{11}$/.test(bvn) || !/^\d{10}$/.test(accountNumber) || !code) {
    throw createProviderError(
      "Paystack customer validation requires a verified 11-digit BVN, 10-digit bank account number, and bank code.",
      {
        statusCode: 400,
        code: "COMPLIANCE_REQUIREMENT_UNMET",
        provider: ID,
        definitePreCreationRejection: true,
      }
    );
  }

  await paystackRequest({
    method: "POST",
    endpoint: `/customer/${encodeURIComponent(customerCode)}/identification`,
    data: {
      country: "NG",
      type: "bank_account",
      account_number: accountNumber,
      bvn,
      bank_code: code,
      first_name: firstName,
      last_name: lastName,
    },
    timeout: 25000,
  });
}

async function createVirtualAccount({
  customer,
  kycProfile,
  consentAccepted,
  customerBvn,
  bankAccountNumber,
  bankCode,
  firstName,
  lastName,
  email,
  phoneNumber,
}) {
  assertCompliance({ customer, kycProfile, consentAccepted });

  const existingProviderCustomerId =
    customer?.virtualAccountsByProvider?.PAYSTACK?.providerCustomerId ||
    (String(customer?.virtualAccount?.provider || "").toUpperCase() === "PAYSTACK"
      ? customer?.virtualAccount?.providerCustomerId
      : null) ||
    null;

  const psCustomer = await fetchOrCreatePaystackCustomer({
    email,
    firstName,
    lastName,
    phoneNumber,
    providerCustomerId: existingProviderCustomerId,
  });

  if (!psCustomer?.customer_code) {
    throw createProviderError("Paystack did not return a customer code.", {
      statusCode: 502,
      code: "PAYSTACK_INVALID_RESPONSE",
      provider: ID,
      definitePreCreationRejection: false,
    });
  }

  // If the customer already has an active DVA on Paystack, return it instead of creating a duplicate.
  if (psCustomer.dedicated_account?.account_number) {
    const existingAccount = extractVirtualAccount(
      { data: psCustomer.dedicated_account },
      psCustomer.customer_code
    );
    if (existingAccount) {
      return existingAccount;
    }
  }

  if (psCustomer.id) {
    try {
      const existingList = await paystackRequest({
        method: "GET",
        endpoint: "/dedicated_account",
        params: { customer: psCustomer.id, active: true, currency: "NGN" },
        timeout: 15000,
      });
      const list = Array.isArray(existingList?.data) ? existingList.data : [];
      if (list.length > 0) {
        const existingAccount = extractVirtualAccount(
          { data: list[0] },
          psCustomer.customer_code
        );
        if (existingAccount) {
          return existingAccount;
        }
      }
    } catch (_) {
      // Non-fatal lookup; proceed to DVA assignment.
    }
  }

  const isValidated =
    psCustomer.identified === true ||
    customer?.virtualAccount?.paystackValidationStatus === "VERIFIED";

  // If the caller explicitly supplied BVN + bank details for Paystack identification,
  // run the approved identification flow. Otherwise proceed directly to POST /dedicated_account
  // and let Paystack enforce whether merchant-category customer validation is required.
  if (!isValidated && customerBvn && bankAccountNumber && bankCode) {
    await validatePaystackCustomer({
      customerCode: psCustomer.customer_code,
      firstName,
      lastName,
      customerBvn,
      bankAccountNumber,
      bankCode,
    });
    throw createProviderError(
      "Paystack customer identification submitted and awaiting verification webhook.",
      {
        statusCode: 202,
        code: "PAYSTACK_VALIDATION_SUBMITTED",
        provider: ID,
        definitePreCreationRejection: true,
      }
    );
  }

  let response;
  try {
    response = await paystackRequest({
      method: "POST",
      endpoint: "/dedicated_account",
      data: {
        customer: psCustomer.customer_code,
        preferred_bank: getPreferredBank(),
      },
    });
  } catch (error) {
    const rawMsg = String(error?.message || "");
    if (error.statusCode === 429 || /limit|quota|maximum.*account|allocation.*reached|too many/i.test(rawMsg)) {
      const limitErr = createProviderError(
        `Paystack virtual account allocation or rate limit reached: ${rawMsg}`,
        {
          statusCode: error.statusCode === 429 ? 429 : 400,
          code: "PROVIDER_LIMIT_REACHED",
          provider: ID,
          providerResponse: error.providerResponse || null,
          definitePreCreationRejection: true,
        }
      );
      limitErr.endpoint = "/dedicated_account";
      throw limitErr;
    }
    if (
      (error.statusCode === 400 || error.statusCode === 403 || error.statusCode === 422) &&
      /identif|validat|bvn|kyc/i.test(rawMsg)
    ) {
      const validationErr = createProviderError(
        "Paystack requires customer identity verification before issuing a Dedicated Virtual Account.",
        {
          statusCode: 400,
          code: "PAYSTACK_VALIDATION_REQUIRED",
          provider: ID,
          providerResponse: error.providerResponse || null,
          definitePreCreationRejection: true,
        }
      );
      validationErr.endpoint = "/dedicated_account";
      throw validationErr;
    }
    if (
      (error.statusCode === 400 || error.statusCode === 422) &&
      /phone|email|first.?name|last.?name/i.test(rawMsg)
    ) {
      const infoErr = createProviderError(
        `Missing or invalid customer information for Paystack: ${rawMsg}`,
        {
          statusCode: 400,
          code: "MISSING_CUSTOMER_INFORMATION",
          provider: ID,
          providerResponse: error.providerResponse || null,
          definitePreCreationRejection: true,
        }
      );
      infoErr.endpoint = "/dedicated_account";
      throw infoErr;
    }
    throw error;
  }

  const parsed = extractVirtualAccount(response, psCustomer.customer_code);
  if (!parsed) {
    throw createProviderError("Paystack did not return a valid 10-digit Dedicated Virtual Account.", {
      statusCode: 502,
      code: "PAYSTACK_INVALID_RESPONSE",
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

async function checkAccountStatus({ email, providerCustomerId }) {
  const lookupKey = String(providerCustomerId || email || "").trim();
  if (!lookupKey) {
    return { supported: true, authoritative: false, exists: null, account: null };
  }
  try {
    const customerResp = await paystackRequest({
      method: "GET",
      endpoint: `/customer/${encodeURIComponent(lookupKey)}`,
      timeout: 20000,
    });
    const psCustomer = customerResp?.data;
    if (!psCustomer) {
      return { supported: true, authoritative: true, exists: false, account: null };
    }
    if (psCustomer.dedicated_account?.account_number) {
      const parsed = extractVirtualAccount(
        { data: psCustomer.dedicated_account },
        psCustomer.customer_code
      );
      if (parsed) {
        return { supported: true, authoritative: true, exists: true, account: parsed };
      }
    }
    if (psCustomer.id) {
      const listResp = await paystackRequest({
        method: "GET",
        endpoint: "/dedicated_account",
        params: { customer: psCustomer.id, active: true, currency: "NGN" },
        timeout: 20000,
      });
      const list = Array.isArray(listResp?.data) ? listResp.data : [];
      if (list.length > 0) {
        const parsed = extractVirtualAccount({ data: list[0] }, psCustomer.customer_code);
        if (parsed) {
          return { supported: true, authoritative: true, exists: true, account: parsed };
        }
      }
    }
    return { supported: true, authoritative: true, exists: false, account: null };
  } catch (error) {
    if (error.statusCode === 404) {
      return { supported: true, authoritative: true, exists: false, account: null };
    }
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
  const secret = String(
    process.env.PAYSTACK_WEBHOOK_SECRET || process.env.PAYSTACK_SECRET_KEY || ""
  ).trim();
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

async function verifyTransactionPayment(reference) {
  const ref = String(reference || "").trim();
  if (!ref) {
    throw createProviderError("Transaction reference is required for Paystack verification.", {
      statusCode: 400,
      code: "INVALID_REFERENCE",
      provider: ID,
      definitePreCreationRejection: true,
    });
  }

  const response = await paystackRequest({
    method: "GET",
    endpoint: `/transaction/verify/${encodeURIComponent(ref)}`,
    timeout: 25000,
  });

  const data = response?.data || {};
  const status = String(data.status || "").trim().toLowerCase();
  const currency = String(data.currency || "").trim().toUpperCase();
  const channel = String(data.channel || "").trim().toLowerCase();
  const amountKobo = Number(data.amount);
  const feesKobo = Number(data.fees || 0);
  const receiverAccountNumber = String(
    data.authorization?.receiver_bank_account_number ||
      data.metadata?.receiver_account_number ||
      ""
  ).trim();

  const amountNgn = Number.isFinite(amountKobo) ? Math.round(amountKobo) / 100 : 0;
  const feesNgn = Number.isFinite(feesKobo) ? Math.round(feesKobo) / 100 : 0;
  const verified =
    status === "success" &&
    currency === "NGN" &&
    channel === "dedicated_nuban" &&
    Number.isFinite(amountKobo) &&
    amountKobo > 0;

  return {
    verified,
    provider: ID,
    reference: String(data.reference || ref).trim(),
    status,
    currency,
    channel,
    amount: amountNgn,
    fees: feesNgn,
    accountNumber: /^\d{10}$/.test(receiverAccountNumber) ? receiverAccountNumber : null,
    customerCode: String(data.customer?.customer_code || "").trim() || null,
    rawData: data,
  };
}

async function healthCheck() {
  const started = Date.now();
  try {
    await paystackRequest({
      method: "GET",
      endpoint: "/dedicated_account/available_providers",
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

async function checkDvaAllocationInfo() {
  const started = Date.now();
  try {
    const [listResp, providersResp] = await Promise.all([
      paystackRequest({
        method: "GET",
        endpoint: "/dedicated_account",
        params: { active: true, currency: "NGN", perPage: 1, page: 1 },
        timeout: 15000,
      }),
      paystackRequest({
        method: "GET",
        endpoint: "/dedicated_account/available_providers",
        timeout: 15000,
      }).catch(() => null),
    ]);
    const totalAllocated = Number(listResp?.meta?.total ?? (Array.isArray(listResp?.data) ? listResp.data.length : 0));
    const providers = Array.isArray(providersResp?.data)
      ? providersResp.data.map((p) => ({
          providerSlug: p.provider_slug || "",
          bankName: p.bank_name || "",
          bankId: p.bank_id ?? null,
        }))
      : [];
    return {
      ok: true,
      totalActiveDedicatedAccounts: totalAllocated,
      preferredBank: getPreferredBank(),
      availableBanks: providers,
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
      note:
        "Paystack does not expose a merchant maximum-allocation quota field via public API; monitor PROVIDER_LIMIT_REACHED responses or Paystack Dashboard Settings -> Dedicated Virtual Accounts.",
    };
  } catch (error) {
    const classified = classifyProviderFailure(error);
    return {
      ok: false,
      totalActiveDedicatedAccounts: null,
      preferredBank: getPreferredBank(),
      availableBanks: [],
      error: error?.message || "Unable to query Paystack DVA allocation.",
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
  checkDvaAllocationInfo,
  verifyWebhookSignature,
  verifyTransactionPayment,
  healthCheck,
};
