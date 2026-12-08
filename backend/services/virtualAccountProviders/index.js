"use strict";

const crypto = require("node:crypto");
const KycProfile = require("../../models/kycProfile.model");
const Transaction = require("../../models/transaction.model");
const SecurewaveWebhook = require("../../models/securewaveWebhook.model");
const VirtualAccountWebhookEvent = require("../../models/virtualAccountWebhookEvent.model");
const securewaveAdapter = require("./securewave.adapter");
const fincraAdapter = require("./fincra.adapter");
const paystackAdapter = require("./paystack.adapter");
const configService = require("./config.service");
const {
  isTimeoutError,
  isDefinitePreCreationRejection,
  classifyProviderFailure,
  safeLogProviderFailure,
  createProviderError,
} = require("./errors");

const ADAPTERS = {
  SECUREWAVENG: securewaveAdapter,
  FINCRA: fincraAdapter,
  PAYSTACK: paystackAdapter,
};

function getAdapter(providerId) {
  const key = configService.normalizeProviderId(providerId);
  return key ? ADAPTERS[key] : null;
}

function buildMerchantReference(customerId, attemptId) {
  const short = crypto
    .createHash("sha256")
    .update(`${String(customerId)}:${String(attemptId)}`)
    .digest("hex")
    .slice(0, 16);
  return `SPVA_${short}`;
}

/**
 * Modular virtual account generation orchestrator.
 * - Preserves SecureWaveNG as Primary (priority 1), Fincra as Backup 1, Paystack as Backup 2.
 * - Respects Admin enable/disable and priority configuration.
 * - On timeout/ambiguous failure, checks provider status before attempting any fallback
 *   to prevent duplicate accounts.
 */
async function generateVirtualAccountWithFallback({
  customer,
  attemptId,
  firstName,
  lastName,
  email,
  phoneNumber,
  customerBvn = null,
  consentAccepted = false,
  bankAccountNumber = null,
  bankCode = null,
  preferredProvider = null,
}) {
  const config = await configService.getVirtualAccountProviderConfig();
  let enabledProviders = config.priorityOrder.filter(
    (id) => config.providers[id]?.enabled === true
  );

  if (preferredProvider) {
    const requested = configService.normalizeProviderId(preferredProvider);
    if (!requested || !enabledProviders.includes(requested)) {
      throw createProviderError("Selected virtual account provider is currently unavailable.", {
        statusCode: 503,
        code: "PROVIDER_DISABLED",
        definitePreCreationRejection: true,
      });
    }
    enabledProviders = [requested];
  }

  if (enabledProviders.length === 0) {
    throw createProviderError("No virtual account providers are currently enabled.", {
      statusCode: 503,
      code: "PROVIDER_DISABLED",
      definitePreCreationRejection: true,
    });
  }

  let kycProfile = null;
  if (customer?._id) {
    try {
      kycProfile = await KycProfile.findOne({ user: customer._id }).lean();
    } catch (_) {
      kycProfile = null;
    }
  }

  const merchantReference = buildMerchantReference(customer._id, attemptId);
  const attempts = [];
  let lastError = null;

  for (let index = 0; index < enabledProviders.length; index++) {
    const providerId = enabledProviders[index];
    const adapter = ADAPTERS[providerId];
    if (!adapter) continue;

    const started = Date.now();
    try {
      const account = await adapter.createVirtualAccount({
        customer,
        kycProfile,
        customerBvn,
        consentAccepted,
        bankAccountNumber,
        bankCode,
        firstName,
        lastName,
        email,
        phoneNumber,
        merchantReference,
      });

      configService.recordProviderHealth(providerId, {
        status: "HEALTHY",
        ok: true,
        httpStatus: 200,
        latencyMs: Date.now() - started,
        category: null,
      });

      return {
        provider: providerId,
        account,
        attempts: [...attempts, { provider: providerId, outcome: "CREATED" }],
      };
    } catch (error) {
      lastError = error;
      const classified = classifyProviderFailure(error);
      safeLogProviderFailure("virtual_account.provider_attempt_failed", providerId, error, {
        attemptId,
      });

      configService.recordProviderHealth(providerId, {
        status: classified.category === "COMPLIANCE_REQUIREMENT_UNMET" ? "HEALTHY" : "DEGRADED",
        ok: classified.category === "COMPLIANCE_REQUIREMENT_UNMET",
        httpStatus: classified.status,
        latencyMs: Date.now() - started,
        category: classified.category,
      });

      // Safe fallback decision:
      // 1. If the provider definitely rejected before creating an account (IP not whitelisted,
      //    missing config, auth rejected, compliance requirement unmet), we can safely try the next provider.
      if (isDefinitePreCreationRejection(error)) {
        attempts.push({
          provider: providerId,
          outcome: "REJECTED_BEFORE_CREATION",
          category: classified.category,
        });
        continue;
      }

      // 2. For timeouts or uncertain outcomes, MUST check provider account status first
      //    before considering any fallback — prevents duplicate accounts across providers.
      const lookup = await adapter.checkAccountStatus({
        merchantReference,
        email,
        providerCustomerId: customer?.virtualAccount?.providerCustomerId || null,
      });

      if (lookup.supported && lookup.authoritative && lookup.exists === true) {
        if (lookup.account) {
          return {
            provider: providerId,
            account: lookup.account,
            recoveredFromTimeout: true,
            attempts: [...attempts, { provider: providerId, outcome: "RECOVERED_AFTER_TIMEOUT" }],
          };
        }
        // Account exists in pending state at this provider: STOP immediately; never create a duplicate!
        const pendingErr = createProviderError(
          `Virtual account creation is pending confirmation at ${adapter.displayName}.`,
          {
            statusCode: 503,
            code: "PROVIDER_OUTCOME_UNCONFIRMED",
            provider: providerId,
            definitePreCreationRejection: false,
          }
        );
        pendingErr.attempts = [
          ...attempts,
          { provider: providerId, outcome: "PENDING_AT_PROVIDER" },
        ];
        throw pendingErr;
      }

      if (lookup.supported && lookup.authoritative && lookup.exists === false) {
        // Provider authoritatively confirmed no account was created after timeout/error — safe to fall back!
        attempts.push({
          provider: providerId,
          outcome: isTimeoutError(error)
            ? "TIMEOUT_VERIFIED_NOT_CREATED"
            : "ERROR_VERIFIED_NOT_CREATED",
          category: classified.category,
        });
        continue;
      }

      // 3. Lookup is unsupported (e.g. SecureWaveNG timeout) or inconclusive:
      //    STOP immediately so we NEVER risk creating a duplicate account on a backup provider.
      error.definitePreCreationRejection = false;
      error.attempts = [
        ...attempts,
        {
          provider: providerId,
          outcome: "OUTCOME_UNCONFIRMED_STOPPED",
          category: classified.category,
        },
      ];
      throw error;
    }
  }

  // Every enabled provider definitely rejected before creation.
  const finalError = lastError || createProviderError("All enabled virtual account providers failed.", {
    statusCode: 503,
    code: "ALL_PROVIDERS_FAILED",
    definitePreCreationRejection: true,
  });
  finalError.definitePreCreationRejection = true;
  finalError.attempts = attempts;
  throw finalError;
}

const WEBHOOK_ENDPOINTS = Object.freeze({
  SECUREWAVENG: "/api/securewave/webhook",
  PAYSTACK: "/api/virtual-accounts/webhook/paystack",
  FINCRA: "/api/virtual-accounts/webhook/fincra",
});

function isProviderCustomerVisible(providerId, { config, readiness, health }) {
  // Fincra is postponed and hidden from customer selection until formally activated.
  if (providerId === "FINCRA") return false;

  const enabled = Boolean(config.providers[providerId]?.enabled);
  if (!enabled) return false;

  if (providerId === "SECUREWAVENG") {
    return true;
  }

  if (providerId === "PAYSTACK") {
    return Boolean(
      readiness?.productionReady === true &&
        readiness?.complianceApproved === true &&
        readiness?.credentialsConfigured === true &&
        readiness?.webhookConfigured === true &&
        readiness?.preferredBankConfigured === true &&
        health?.ok === true
    );
  }

  return false;
}

let pendingPaystackHealthProbe = null;

async function ensurePaystackHealthIfUnchecked({ config, readiness }) {
  if (
    !config?.providers?.PAYSTACK?.enabled ||
    readiness?.productionReady !== true
  ) {
    return configService.getProviderHealthSnapshot("PAYSTACK");
  }
  const current = configService.getProviderHealthSnapshot("PAYSTACK");
  if (current && current.status !== "UNCHECKED") {
    return current;
  }
  if (!pendingPaystackHealthProbe) {
    pendingPaystackHealthProbe = runProviderHealthChecks({ providers: ["PAYSTACK"] })
      .catch(() => null)
      .finally(() => {
        pendingPaystackHealthProbe = null;
      });
  }
  await pendingPaystackHealthProbe;
  return configService.getProviderHealthSnapshot("PAYSTACK");
}

async function getCustomerAvailableFundingProviders() {
  const config = await configService.getVirtualAccountProviderConfig();
  const available = [];
  for (const id of config.priorityOrder) {
    const adapter = ADAPTERS[id];
    if (!adapter) continue;
    const readiness = adapter.getReadiness();
    const health =
      id === "PAYSTACK"
        ? await ensurePaystackHealthIfUnchecked({ config, readiness })
        : configService.getProviderHealthSnapshot(id);
    if (!isProviderCustomerVisible(id, { config, readiness, health })) continue;
    available.push({
      provider: id,
      displayName: adapter.displayName,
      isPrimary: id === "SECUREWAVENG",
      priority: available.length + 1,
      available: true,
    });
  }
  return available;
}

async function buildWebhookStatusMap() {
  const statusMap = {};
  for (const id of configService.PROVIDERS) {
    const adapter = ADAPTERS[id];
    const readiness = adapter.getReadiness();
    statusMap[id] = {
      endpoint: WEBHOOK_ENDPOINTS[id] || null,
      configured: Boolean(readiness.webhookConfigured),
      processedCount: 0,
      failedCount: 0,
      lastEventAt: null,
    };
  }

  try {
    const [swProcessed, swFailed, swLast, vaAgg] = await Promise.all([
      SecurewaveWebhook.countDocuments({ status: "PROCESSED" }),
      SecurewaveWebhook.countDocuments({ status: "FAILED" }),
      SecurewaveWebhook.findOne().sort({ createdAt: -1 }).select("createdAt").lean(),
      VirtualAccountWebhookEvent.aggregate([
        {
          $group: {
            _id: "$provider",
            processedCount: {
              $sum: { $cond: [{ $eq: ["$status", "PROCESSED"] }, 1, 0] },
            },
            failedCount: {
              $sum: { $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0] },
            },
            lastEventAt: { $max: "$createdAt" },
          },
        },
      ]),
    ]);

    statusMap.SECUREWAVENG.processedCount = swProcessed || 0;
    statusMap.SECUREWAVENG.failedCount = swFailed || 0;
    statusMap.SECUREWAVENG.lastEventAt = swLast?.createdAt
      ? new Date(swLast.createdAt).toISOString()
      : null;

    for (const row of vaAgg || []) {
      const id = configService.normalizeProviderId(row._id);
      if (id && statusMap[id]) {
        statusMap[id].processedCount = row.processedCount || 0;
        statusMap[id].failedCount = row.failedCount || 0;
        statusMap[id].lastEventAt = row.lastEventAt
          ? new Date(row.lastEventAt).toISOString()
          : null;
      }
    }
  } catch (_) {
    // Non-fatal: overview still renders readiness and controls if metrics fail.
  }

  return statusMap;
}

async function getRecentVirtualAccountFundingTransactions(limit = 15) {
  try {
    const docs = await Transaction.find({ serviceType: "WALLET_FUNDING" })
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate("customerId", "fullName phone")
      .select(
        "reference provider providerReference amount status customerId providerResponse createdAt"
      )
      .lean();

    return docs.map((tx) => ({
      id: String(tx._id),
      reference: tx.reference || "",
      provider: String(tx.provider || "SECUREWAVENG").toUpperCase(),
      providerReference: tx.providerReference || null,
      amount: Number(tx.amount || 0),
      status: tx.status || "SUCCESSFUL",
      customerName: tx.customerId?.fullName || "Customer",
      customerPhone: tx.customerId?.phone || "",
      webhookVerified: Boolean(
        tx.providerResponse?.webhookVerification?.verified === true ||
          tx.status === "SUCCESSFUL"
      ),
      createdAt: tx.createdAt ? new Date(tx.createdAt).toISOString() : null,
    }));
  } catch (_) {
    return [];
  }
}

async function getProviderManagementOverview() {
  const [config, webhookStatus, recentFundingTransactions] = await Promise.all([
    configService.getVirtualAccountProviderConfig(),
    buildWebhookStatusMap(),
    getRecentVirtualAccountFundingTransactions(15),
  ]);

  if (config.providers?.PAYSTACK?.enabled) {
    const paystackReadiness = ADAPTERS.PAYSTACK.getReadiness();
    await ensurePaystackHealthIfUnchecked({ config, readiness: paystackReadiness });
  }

  const providers = config.priorityOrder.map((id, index) => {
    const adapter = ADAPTERS[id];
    const readiness = adapter.getReadiness();
    const health = configService.getProviderHealthSnapshot(id);
    const postponed = id === "FINCRA";
    const customerVisible = isProviderCustomerVisible(id, { config, readiness, health });
    const roleLabel = postponed
      ? "Postponed"
      : index === 0
        ? "Primary"
        : `Backup ${index}`;

    return {
      provider: id,
      displayName: adapter.displayName,
      priority: index + 1,
      roleLabel,
      postponed,
      customerVisible,
      enabled: Boolean(config.providers[id]?.enabled),
      updatedAt: config.providers[id]?.updatedAt || config.updatedAt || null,
      readiness,
      health,
      webhook: webhookStatus[id] || null,
    };
  });

  return {
    priorityOrder: config.priorityOrder,
    providers,
    webhookStatus,
    recentFundingTransactions,
    updatedAt: config.updatedAt,
    updatedBy: config.updatedBy,
  };
}

async function runProviderHealthChecks({ providers: requested } = {}) {
  const targets = Array.isArray(requested) && requested.length > 0
    ? requested.map(configService.normalizeProviderId).filter(Boolean)
    : configService.PROVIDERS;

  const results = [];
  for (const id of targets) {
    const adapter = ADAPTERS[id];
    if (!adapter) continue;
    const readiness = adapter.getReadiness();
    let health;
    if (!readiness.credentialsConfigured) {
      health = configService.recordProviderHealth(id, {
        status: "NOT_CONFIGURED",
        ok: false,
        httpStatus: 503,
        latencyMs: 0,
        category: "CONFIGURATION_UNAVAILABLE",
      });
    } else {
      const live = await adapter.healthCheck();
      health = configService.recordProviderHealth(id, live);
    }
    results.push(health);
  }
  return results;
}

module.exports = {
  ADAPTERS,
  PROVIDERS: configService.PROVIDERS,
  getAdapter,
  isProviderCustomerVisible,
  getCustomerAvailableFundingProviders,
  generateVirtualAccountWithFallback,
  getProviderManagementOverview,
  runProviderHealthChecks,
  getVirtualAccountProviderConfig: configService.getVirtualAccountProviderConfig,
  updateVirtualAccountProviderConfig: configService.updateVirtualAccountProviderConfig,
};
