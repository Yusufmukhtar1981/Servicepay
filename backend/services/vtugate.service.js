/**
 * VTUGATE Data Provider API Client
 * Official specification verified against https://vtugate.com/docs:
 *   Base URL: https://api.vtugate.com
 *   Auth: Authorization: Bearer <API_KEY>
 *   Content-Type: application/x-www-form-urlencoded
 *   Endpoints:
 *     POST /api/v1/accountdetails
 *     POST /api/v1/fetchservices
 *     POST /api/v1/fetchallservices
 *     POST /api/v1/fetchdataplans
 *     POST /api/v1/buydata
 *     POST /api/v1/transactionstatus
 *
 * Security & Financial Invariants:
 *   - Strict Sandbox (VTUGATE_TEST_API_KEY) vs Live (VTUGATE_API_KEY) separation.
 *   - Never logs or returns API keys in errors, responses, or audit payloads.
 *   - Never assumes HTTP 200 alone = delivery success; inspects structured fields.
 *   - Treats HTTP 409 as IN_PROGRESS duplicate (never a definitive failure).
 *   - Treats VTUGATE failed responses with a transaction_id as provisional
 *     within VTUGATE's 2-hour reconciliation window.
 *   - Standard merchants NEVER send resale_price.
 */

const crypto = require("crypto");
const { PRIORITY, sharedLimiter } = require("./vtugateRateLimiter.service");

const BASE_URL = "https://api.vtugate.com";
const RECONCILIATION_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours per VTUGATE docs
const CLIENT_REF_REGEX = /^[A-Za-z0-9._:-]{1,64}$/;

const normalizeMode = (mode) => {
  const m = String(mode || "SANDBOX").trim().toUpperCase();
  if (m === "LIVE" || m === "PRODUCTION") return "LIVE";
  return "SANDBOX";
};

const getApiKeyForMode = (mode) => {
  const normalized = normalizeMode(mode);
  const key = normalized === "LIVE"
    ? String(process.env.VTUGATE_API_KEY || "").trim()
    : String(process.env.VTUGATE_TEST_API_KEY || "").trim();
  return { mode: normalized, key, configured: Boolean(key) };
};

const sanitizeClientReference = (raw) => {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9._:-]/g, "-")
    .slice(0, 64);
  if (!cleaned || !CLIENT_REF_REGEX.test(cleaned)) {
    return `SPV-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`.slice(0, 64);
  }
  return cleaned;
};

const parseNumberOrNull = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const normalizeStructuredStatus = (raw) => {
  if (raw === true) return "SUCCESS";
  if (raw === false) return "FAILED";
  const text = String(raw || "").trim().toLowerCase();
  if (!text) return "UNKNOWN";
  if (["success", "successful", "delivered", "completed", "ok", "true"].includes(text)) {
    return "SUCCESS";
  }
  if (["pending", "processing", "in_progress", "queued", "initiated", "submitted"].includes(text)) {
    return "PENDING";
  }
  if (["failed", "failure", "reversed", "refunded", "rejected", "error", "cancelled", "canceled", "false"].includes(text)) {
    return "FAILED";
  }
  return "UNKNOWN";
};

const createVtugateClient = ({
  baseUrl = BASE_URL,
  fetchImpl = globalThis.fetch,
  limiter = sharedLimiter,
  timeoutMs = 20_000,
  keyResolver = getApiKeyForMode,
} = {}) => {
  const postForm = async (path, params = {}, {
    mode = "SANDBOX",
    priority = PRIORITY.PLAN_SYNC,
    requestTimeoutMs = timeoutMs,
  } = {}) => {
    const { mode: normalizedMode, key, configured } = keyResolver(mode);
    if (!configured) {
      const err = new Error(
        normalizedMode === "LIVE"
          ? "VTUGATE live API key is not configured."
          : "VTUGATE test API key is not configured.",
      );
      err.code = "VTUGATE_CREDENTIALS_MISSING";
      err.statusCode = 503;
      throw err;
    }

    const url = `${baseUrl}${path}`;
    const bodyParams = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v !== undefined && v !== null && v !== "") {
        bodyParams.append(k, String(v));
      }
    }

    return limiter.schedule(`VTUGATE:${normalizedMode}`, priority, async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
      const startedAt = Date.now();
      try {
        const response = await fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Authorization: `Bearer ${key}`,
            Accept: "application/json",
          },
          body: bodyParams.toString(),
          signal: controller.signal,
        });
        const latencyMs = Date.now() - startedAt;
        const rawText = await response.text();
        let json = null;
        try {
          json = rawText ? JSON.parse(rawText) : {};
        } catch (_) {
          json = null;
        }

        if (response.status === 429) {
          const retryAfterSec = Number(response.headers?.get?.("retry-after"));
          const err = new Error("VTUGATE rate limit reached (HTTP 429).");
          err.code = "VTUGATE_RATE_LIMITED";
          err.statusCode = 429;
          err.retryAfterMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? retryAfterSec * 1000
            : 5000;
          throw err;
        }

        return {
          httpStatus: response.status,
          ok: response.ok,
          json,
          parseError: json === null,
          latencyMs,
          mode: normalizedMode,
        };
      } catch (err) {
        if (err && (err.name === "AbortError" || err.code === "ETIMEDOUT" || err.code === "ECONNABORTED")) {
          const timeoutErr = new Error("VTUGATE request timed out.");
          timeoutErr.code = "VTUGATE_TIMEOUT";
          timeoutErr.isTimeout = true;
          timeoutErr.latencyMs = Date.now() - startedAt;
          throw timeoutErr;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    });
  };

  /**
   * POST /api/v1/accountdetails (empty POST body)
   */
  const getAccountDetails = async ({ mode = "SANDBOX", bypassCache = false } = {}) => {
    const normalizedMode = normalizeMode(mode);
    const cacheKey = `accountdetails:${normalizedMode}`;
    if (!bypassCache) {
      const cached = limiter.getCached(cacheKey);
      if (cached) return { ...cached, cached: true };
    }
    const res = await postForm("/api/v1/accountdetails", {}, {
      mode: normalizedMode,
      priority: PRIORITY.BALANCE,
      requestTimeoutMs: 12_000,
    });
    if (res.parseError || !res.ok || res.json?.status !== true || !res.json?.data) {
      const err = new Error(
        String(res.json?.message || `VTUGATE account details failed (HTTP ${res.httpStatus}).`),
      );
      err.code = "VTUGATE_ACCOUNT_DETAILS_FAILED";
      err.httpStatus = res.httpStatus;
      throw err;
    }
    const d = res.json.data;
    const result = {
      mode: normalizedMode,
      connected: true,
      businessName: String(d.business_name || ""),
      walletBalance: parseNumberOrNull(d.wallet_balance) ?? 0,
      accountStatus: String(d.account_status || ""),
      kycStatus: String(d.kyc_status || ""),
      // Detect merchant mode if exposed; default standard (never sends resale_price)
      merchantMode: String(d.merchant_mode || d.account_mode || "standard").toLowerCase(),
      latencyMs: res.latencyMs,
      fetchedAt: new Date().toISOString(),
    };
    limiter.setCached(cacheKey, result, 60_000);
    return { ...result, cached: false };
  };

  /**
   * POST /api/v1/fetchallservices (empty POST body)
   */
  const fetchAllServices = async ({ mode = "SANDBOX" } = {}) => {
    const normalizedMode = normalizeMode(mode);
    const res = await postForm("/api/v1/fetchallservices", {}, {
      mode: normalizedMode,
      priority: PRIORITY.PLAN_SYNC,
      requestTimeoutMs: 15_000,
    });
    if (res.parseError || !res.ok || res.json?.status !== true || !Array.isArray(res.json?.data)) {
      const err = new Error(
        String(res.json?.message || `VTUGATE fetchallservices failed (HTTP ${res.httpStatus}).`),
      );
      err.code = "VTUGATE_SERVICES_FETCH_FAILED";
      err.httpStatus = res.httpStatus;
      throw err;
    }
    return {
      mode: normalizedMode,
      services: res.json.data,
      latencyMs: res.latencyMs,
    };
  };

  /**
   * POST /api/v1/fetchservices
   */
  const fetchServices = async ({ mode = "SANDBOX", serviceType = "data" } = {}) => {
    const normalizedMode = normalizeMode(mode);
    const res = await postForm(
      "/api/v1/fetchservices",
      { service_type: String(serviceType || "data").toLowerCase() },
      {
        mode: normalizedMode,
        priority: PRIORITY.PLAN_SYNC,
        requestTimeoutMs: 15_000,
      },
    );
    if (res.parseError || !res.ok || res.json?.status !== true || !Array.isArray(res.json?.data)) {
      const err = new Error(
        String(res.json?.message || `VTUGATE fetchservices failed (HTTP ${res.httpStatus}).`),
      );
      err.code = "VTUGATE_SERVICES_FETCH_FAILED";
      err.httpStatus = res.httpStatus;
      throw err;
    }
    return {
      mode: normalizedMode,
      services: res.json.data,
      latencyMs: res.latencyMs,
    };
  };

  /**
   * POST /api/v1/fetchdataplans
   */
  const fetchDataPlans = async ({ mode = "SANDBOX", serviceId } = {}) => {
    const normalizedMode = normalizeMode(mode);
    if (serviceId === undefined || serviceId === null || String(serviceId).trim() === "") {
      throw Object.assign(new Error("service_id is required to fetch VTUGATE data plans."), {
        code: "VTUGATE_INVALID_SERVICE_ID",
      });
    }
    const res = await postForm(
      "/api/v1/fetchdataplans",
      { service_id: String(serviceId).trim() },
      {
        mode: normalizedMode,
        priority: PRIORITY.PLAN_SYNC,
        requestTimeoutMs: 15_000,
      },
    );
    const plans = res.json?.data?.data_plans;
    if (res.parseError || !res.ok || res.json?.status !== true || !Array.isArray(plans)) {
      const err = new Error(
        String(res.json?.message || `VTUGATE fetchdataplans failed (HTTP ${res.httpStatus}).`),
      );
      err.code = "VTUGATE_PLANS_FETCH_FAILED";
      err.httpStatus = res.httpStatus;
      throw err;
    }
    return {
      mode: normalizedMode,
      serviceId: String(serviceId).trim(),
      plans,
      latencyMs: res.latencyMs,
    };
  };

  /**
   * POST /api/v1/buydata
   * Required params: service_id, phone_number, amount, plan_code, client_reference
   * Standard merchants NEVER send resale_price.
   */
  const buyData = async ({
    mode = "SANDBOX",
    serviceId,
    phoneNumber,
    amount,
    planCode,
    clientReference,
    merchantMode = "standard",
    resalePrice = undefined,
    faceValue = undefined,
    costPrice = undefined,
  } = {}) => {
    const normalizedMode = normalizeMode(mode);
    const cleanRef = sanitizeClientReference(clientReference);
    const numAmount = Number(amount);
    if (!serviceId || !phoneNumber || !planCode || !Number.isFinite(numAmount) || numAmount <= 0) {
      throw Object.assign(new Error("Invalid VTUGATE buyData parameters."), {
        code: "VTUGATE_INVALID_BUY_PARAMS",
        statusCode: 400,
      });
    }

    const payload = {
      service_id: String(serviceId).trim(),
      phone_number: String(phoneNumber).trim(),
      amount: String(numAmount),
      plan_code: String(planCode).trim(),
      client_reference: cleanRef,
    };

    // Strict merchant-mode compliance per VTUGATE documentation
    const normalizedMerchantMode = String(merchantMode || "standard").toLowerCase();
    if (normalizedMerchantMode === "managed_customers" && resalePrice !== undefined && resalePrice !== null) {
      const numResale = Number(resalePrice);
      const minPrice = Number.isFinite(Number(costPrice)) ? Number(costPrice) : numAmount;
      const maxFace = parseNumberOrNull(faceValue);
      if (!Number.isFinite(numResale) || numResale < minPrice) {
        throw Object.assign(new Error("resale_price cannot be below VTUGATE plan cost price."), {
          code: "VTUGATE_INVALID_RESALE_PRICE",
          statusCode: 400,
        });
      }
      if (maxFace !== null && numResale > maxFace) {
        throw Object.assign(new Error("resale_price cannot exceed VTUGATE plan face_value."), {
          code: "VTUGATE_INVALID_RESALE_PRICE",
          statusCode: 400,
        });
      }
      payload.resale_price = String(numResale);
    }

    let res;
    try {
      res = await postForm("/api/v1/buydata", payload, {
        mode: normalizedMode,
        priority: PRIORITY.PURCHASE,
        requestTimeoutMs: timeoutMs,
      });
    } catch (err) {
      if (err && err.isTimeout) {
        return {
          mode: normalizedMode,
          outcome: "UNKNOWN",
          timeout: true,
          inProgress: false,
          duplicate: false,
          httpStatus: null,
          clientReference: cleanRef,
          transactionId: null,
          externalReference: null,
          providerCost: null,
          commissionAmount: null,
          provisionalFailure: false,
          reconcilableUntil: new Date(Date.now() + RECONCILIATION_WINDOW_MS).toISOString(),
          providerMessage: "Request timed out; requires status lookup with client_reference.",
          latencyMs: err.latencyMs || null,
        };
      }
      throw err;
    }

    // HTTP 409 = first request with this client_reference is still running!
    // NEVER treat HTTP 409 as a definitive failure.
    if (res.httpStatus === 409) {
      return {
        mode: normalizedMode,
        outcome: "IN_PROGRESS",
        timeout: false,
        inProgress: true,
        duplicate: true,
        httpStatus: 409,
        clientReference: cleanRef,
        transactionId: res.json?.data?.transaction_id ?? null,
        externalReference: res.json?.data?.external_reference ?? null,
        providerCost: null,
        commissionAmount: null,
        provisionalFailure: false,
        reconcilableUntil: new Date(Date.now() + RECONCILIATION_WINDOW_MS).toISOString(),
        providerMessage: String(res.json?.message || "Duplicate request already in progress (HTTP 409)."),
        latencyMs: res.latencyMs,
      };
    }

    if (res.parseError || res.httpStatus >= 500) {
      return {
        mode: normalizedMode,
        outcome: "UNKNOWN",
        timeout: false,
        inProgress: false,
        duplicate: false,
        httpStatus: res.httpStatus,
        clientReference: cleanRef,
        transactionId: null,
        externalReference: null,
        providerCost: null,
        commissionAmount: null,
        provisionalFailure: false,
        reconcilableUntil: new Date(Date.now() + RECONCILIATION_WINDOW_MS).toISOString(),
        providerMessage: `Unresolved provider response (HTTP ${res.httpStatus}).`,
        latencyMs: res.latencyMs,
      };
    }

    const body = res.json || {};
    const d = body.data && typeof body.data === "object" ? body.data : {};
    const isDuplicate = d.duplicate === true;
    const txId = d.transaction_id !== undefined && d.transaction_id !== null
      ? String(d.transaction_id)
      : null;
    const extRef = d.external_reference ? String(d.external_reference) : null;
    const rawProviderCost = parseNumberOrNull(d.amount);
    const commissionAmount = parseNumberOrNull(d.commission_amount) ?? 0;

    // Evaluate structured status fields — NEVER rely on HTTP 200 or prose alone
    const topStatus = body.status === true ? "TRUE" : body.status === false ? "FALSE" : "UNKNOWN";
    const txStatusNorm = d.transaction_status !== undefined
      ? normalizeStructuredStatus(d.transaction_status)
      : d.status !== undefined
        ? normalizeStructuredStatus(d.status)
        : "UNKNOWN";
    const provStatusNorm = d.provider_status !== undefined
      ? normalizeStructuredStatus(d.provider_status)
      : "UNKNOWN";

    let outcome = "UNKNOWN";
    let provisionalFailure = false;
    let insufficientProviderBalance = false;

    const msgLower = String(body.message || d.provider_message || "").toLowerCase();
    if (msgLower.includes("insufficient") && msgLower.includes("balance")) {
      insufficientProviderBalance = true;
    }

    if (isDuplicate) {
      if (txStatusNorm === "SUCCESS") outcome = "SUCCESS";
      else if (txStatusNorm === "PENDING") outcome = "IN_PROGRESS";
      else if (txStatusNorm === "FAILED") {
        outcome = txId ? "PROVISIONAL_FAILED" : "FAILED";
        provisionalFailure = Boolean(txId);
      } else {
        outcome = "UNKNOWN";
      }
    } else if (res.ok && topStatus === "TRUE") {
      if (provStatusNorm === "SUCCESS" || txStatusNorm === "SUCCESS") {
        outcome = "SUCCESS";
      } else if (provStatusNorm === "PENDING" || txStatusNorm === "PENDING") {
        outcome = "IN_PROGRESS";
      } else if (provStatusNorm === "FAILED" || txStatusNorm === "FAILED") {
        // Contradictory top-level true + provider_status false -> never assume success
        outcome = "UNKNOWN";
      } else {
        // HTTP 200 + status:true but missing explicit provider_status/transaction_status
        outcome = "UNKNOWN";
      }
    } else if (topStatus === "FALSE") {
      if (provStatusNorm === "SUCCESS" || txStatusNorm === "SUCCESS") {
        outcome = "UNKNOWN"; // contradictory
      } else if (insufficientProviderBalance && !txId) {
        outcome = "FAILED";
        provisionalFailure = false;
      } else if (txId) {
        // VTUGATE can reconcile previously failed transactions within 2 hours
        outcome = "PROVISIONAL_FAILED";
        provisionalFailure = true;
      } else if (res.httpStatus >= 400 && res.httpStatus < 500 && res.httpStatus !== 409) {
        // Pre-dispatch 4xx validation/balance rejection with no transaction_id created
        outcome = "FAILED";
        provisionalFailure = false;
      } else {
        outcome = "PROVISIONAL_FAILED";
        provisionalFailure = true;
      }
    }

    return {
      mode: normalizedMode,
      outcome,
      timeout: false,
      inProgress: outcome === "IN_PROGRESS",
      duplicate: isDuplicate,
      httpStatus: res.httpStatus,
      clientReference: String(d.client_reference || cleanRef),
      transactionId: txId,
      externalReference: extRef,
      providerCost: rawProviderCost,
      commissionAmount,
      commissionType: d.commission_type || null,
      commissionPercentage: parseNumberOrNull(d.commission_percentage),
      provisionalFailure,
      insufficientProviderBalance,
      reconcilableUntil: new Date(Date.now() + RECONCILIATION_WINDOW_MS).toISOString(),
      providerStatusRaw: d.provider_status ?? d.transaction_status ?? d.status ?? null,
      providerMessage: String(d.provider_message || body.message || "").slice(0, 300),
      latencyMs: res.latencyMs,
    };
  };

  /**
   * POST /api/v1/transactionstatus
   * Prefer transaction_id when available; fall back to client_reference (e.g., after timeout).
   * requery=true for provider reconciliation; requery=false for DB-only lookup.
   */
  const getTransactionStatus = async ({
    mode = "SANDBOX",
    transactionId = null,
    externalReference = null,
    clientReference = null,
    requery = true,
  } = {}) => {
    const normalizedMode = normalizeMode(mode);
    const params = {
      requery: requery ? "true" : "false",
    };
    if (transactionId !== null && transactionId !== undefined && String(transactionId).trim() !== "") {
      params.transaction_id = String(transactionId).trim();
    } else if (clientReference && String(clientReference).trim() !== "") {
      params.client_reference = sanitizeClientReference(clientReference);
    } else if (externalReference && String(externalReference).trim() !== "") {
      params.external_reference = String(externalReference).trim();
    } else {
      throw Object.assign(
        new Error("One of transaction_id, client_reference, or external_reference is required."),
        { code: "VTUGATE_STATUS_IDENTIFIER_REQUIRED", statusCode: 400 },
      );
    }

    const res = await postForm("/api/v1/transactionstatus", params, {
      mode: normalizedMode,
      priority: PRIORITY.RECONCILIATION,
      requestTimeoutMs: 15_000,
    });

    const body = res.json || {};
    const d = body.data && typeof body.data === "object" ? body.data : {};
    const msgLower = String(body.message || d.provider_message || "").toLowerCase();

    if (res.parseError || res.httpStatus >= 500) {
      return {
        mode: normalizedMode,
        outcome: "UNKNOWN",
        found: false,
        httpStatus: res.httpStatus,
        providerMessage: `Unresolved status lookup (HTTP ${res.httpStatus}).`,
        latencyMs: res.latencyMs,
      };
    }

    if (body.status === false && msgLower.includes("not found")) {
      return {
        mode: normalizedMode,
        outcome: "NOT_FOUND",
        found: false,
        httpStatus: res.httpStatus,
        clientReference: params.client_reference || null,
        transactionId: params.transaction_id || null,
        providerMessage: String(body.message || "Transaction not found"),
        latencyMs: res.latencyMs,
      };
    }

    if (msgLower.includes("still being processed")) {
      return {
        mode: normalizedMode,
        outcome: "PENDING",
        found: true,
        httpStatus: res.httpStatus,
        transactionId: d.transaction_id ? String(d.transaction_id) : (params.transaction_id || null),
        externalReference: d.external_reference ? String(d.external_reference) : null,
        clientReference: d.client_reference || params.client_reference || null,
        requeried: Boolean(d.requeried),
        providerMessage: String(d.provider_message || body.message || "Transaction is still being processed."),
        latencyMs: res.latencyMs,
      };
    }

    const statusNorm = normalizeStructuredStatus(d.status);
    const providerStatusNorm = d.provider_status !== undefined
      ? normalizeStructuredStatus(d.provider_status)
      : statusNorm;

    let outcome = "UNKNOWN";
    if (statusNorm === "SUCCESS" && (providerStatusNorm === "SUCCESS" || providerStatusNorm === "UNKNOWN")) {
      outcome = "SUCCESS";
    } else if (statusNorm === "PENDING" || providerStatusNorm === "PENDING") {
      outcome = "PENDING";
    } else if (statusNorm === "FAILED" && (providerStatusNorm === "FAILED" || providerStatusNorm === "UNKNOWN")) {
      outcome = "FAILED";
    } else if (statusNorm !== providerStatusNorm && providerStatusNorm !== "UNKNOWN") {
      // Contradictory DB vs provider status -> flag UNKNOWN for reconciliation
      outcome = "UNKNOWN";
    }

    return {
      mode: normalizedMode,
      outcome,
      found: true,
      httpStatus: res.httpStatus,
      transactionId: d.transaction_id !== undefined && d.transaction_id !== null ? String(d.transaction_id) : null,
      externalReference: d.external_reference ? String(d.external_reference) : null,
      clientReference: d.client_reference || params.client_reference || null,
      amount: parseNumberOrNull(d.amount),
      network: d.network || null,
      recipient: d.recipient || null,
      requeried: Boolean(d.requeried),
      createdAt: d.created_at || null,
      completedAt: d.completed_at || null,
      rawStatus: d.status ?? null,
      rawProviderStatus: d.provider_status ?? null,
      providerMessage: String(d.provider_message || body.message || "").slice(0, 300),
      latencyMs: res.latencyMs,
    };
  };

  return {
    BASE_URL: baseUrl,
    RECONCILIATION_WINDOW_MS,
    normalizeMode,
    getApiKeyForMode: keyResolver,
    sanitizeClientReference,
    getAccountDetails,
    fetchAllServices,
    fetchServices,
    fetchDataPlans,
    buyData,
    getTransactionStatus,
  };
};

const defaultClient = createVtugateClient();

module.exports = {
  ...defaultClient,
  createVtugateClient,
  normalizeMode,
  getApiKeyForMode,
  sanitizeClientReference,
  normalizeStructuredStatus,
  RECONCILIATION_WINDOW_MS,
};
