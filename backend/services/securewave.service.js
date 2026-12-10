const { providerHttpClient } = require("./httpClient.service");

const SECUREWAVE_BASE_URL =
  process.env.SECUREWAVE_BASE_URL ||
  "https://securewaveng.com/api";

let _banksCache = null;
let _banksCacheExpiresAt = 0;
const BANKS_CACHE_TTL_MS = 10 * 60 * 1000;

const getSecureWaveHeaders = () => {
  const publicKey = String(
    process.env.SECUREWAVE_PUBLIC_KEY || ""
  ).trim();

  const secretKey = String(
    process.env.SECUREWAVE_SECRET_KEY || ""
  ).trim();

  if (!publicKey || !secretKey) {
    const error = new Error(
      "SecureWaveNG live API keys are not configured."
    );

    error.statusCode = 503;
    throw error;
  }

  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: `Bearer ${secretKey}`,
    "x-api-key": publicKey,
  };
};

const secureWaveRequest = async ({
  method,
  endpoint,
  data,
  params,
}) => {
  try {
    const response = await providerHttpClient({
      method,
      url: `${SECUREWAVE_BASE_URL}${endpoint}`,
      headers: getSecureWaveHeaders(),
      data,
      params,
      timeout: 30000,
      validateStatus: () => true,
    });

    if (
      response.status < 200 ||
      response.status >= 300
    ) {
      const message =
        response.data?.message ||
        response.data?.error ||
        "SecureWaveNG request failed.";

      const error = new Error(message);

      error.statusCode = response.status;
      error.providerResponse =
        response.data || null;

      throw error;
    }

    return response.data;
  } catch (error) {
    if (error.providerResponse) {
      throw error;
    }

    if (error.code === "ECONNABORTED") {
      const timeoutError = new Error(
        "SecureWaveNG request timed out."
      );

      timeoutError.statusCode = 504;
      throw timeoutError;
    }

    const requestError = new Error(
      error.response?.data?.message ||
        error.response?.data?.error ||
        error.message ||
        "Unable to connect to SecureWaveNG."
    );

    requestError.statusCode =
      error.response?.status ||
      error.statusCode ||
      500;

    requestError.providerResponse =
      error.response?.data || null;

    throw requestError;
  }
};

const getBanks = async () => {
  const now = Date.now();
  if (_banksCache && now < _banksCacheExpiresAt) {
    return _banksCache;
  }
  const result = await secureWaveRequest({
    method: "GET",
    endpoint: "/banks",
  });
  _banksCache = result;
  _banksCacheExpiresAt = now + BANKS_CACHE_TTL_MS;
  return result;
};

const validateAccountName = async ({
  bankCode,
  accountNumber,
}) => {
  const normalizedBankCode = String(
    bankCode || ""
  ).trim();

  const normalizedAccountNumber = String(
    accountNumber || ""
  ).trim();

  if (!normalizedBankCode) {
    const error = new Error(
      "Bank code is required."
    );

    error.statusCode = 400;
    throw error;
  }

  if (
    !/^\d{10}$/.test(
      normalizedAccountNumber
    )
  ) {
    const error = new Error(
      "Account number must contain exactly 10 digits."
    );

    error.statusCode = 400;
    throw error;
  }

  return secureWaveRequest({
    method: "POST",
    endpoint:
      "/customer_withdrawals/validate-account-name",
    data: {
      bank_code: normalizedBankCode,
      account_number:
        normalizedAccountNumber,
    },
  });
};

const generateVirtualAccount = async ({
  email,
  firstName,
  lastName,
  phoneNumber,
}) => {
  const businessId = String(
    process.env.SECUREWAVE_BUSINESS_ID || ""
  ).trim();

  const merchantBvn = String(
    process.env.SECUREWAVE_MERCHANT_BVN || ""
  ).trim();

  const normalizedEmail = String(
    email || ""
  )
    .trim()
    .toLowerCase();

  const normalizedFirstName = String(
    firstName || ""
  ).trim();

  const normalizedLastName = String(
    lastName || ""
  ).trim();

  const normalizedPhoneNumber = String(
    phoneNumber || ""
  ).trim();

  if (!businessId) {
    const error = new Error(
      "SecureWaveNG Business ID is not configured."
    );

    error.statusCode = 503;
    throw error;
  }

  if (!merchantBvn) {
    const error = new Error(
      "SecureWaveNG merchant BVN is not configured."
    );

    error.statusCode = 503;
    throw error;
  }

  if (!/^\d{11}$/.test(merchantBvn)) {
    const error = new Error(
      "SecureWaveNG merchant BVN must contain exactly 11 digits."
    );

    error.statusCode = 503;
    throw error;
  }

  if (
    !normalizedEmail ||
    !normalizedFirstName ||
    !normalizedLastName ||
    !normalizedPhoneNumber
  ) {
    const error = new Error(
      "Customer email, first name, last name and phone number are required."
    );

    error.statusCode = 400;
    throw error;
  }

  if (
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
      normalizedEmail
    )
  ) {
    const error = new Error(
      "Customer email address is invalid."
    );

    error.statusCode = 400;
    throw error;
  }

  if (
    !/^\d{11}$/.test(
      normalizedPhoneNumber
    )
  ) {
    const error = new Error(
      "Customer phone number must contain exactly 11 digits."
    );

    error.statusCode = 400;
    throw error;
  }

  return secureWaveRequest({
    method: "POST",
    endpoint:
      "/virtual_accounts/generate",
    data: {
      email: normalizedEmail,
      first_name: normalizedFirstName,
      last_name: normalizedLastName,
      phone_number:
        normalizedPhoneNumber,

      bank_code: [1],
      business_id: businessId,
      account_type: "static",

      id_type: "bvn",
      id_number: merchantBvn,
    },
  });
};

module.exports = {
  getSecureWaveHeaders,
  secureWaveRequest,
  getBanks,
  validateAccountName,
  generateVirtualAccount,
};