"use strict";

const { randomUUID } = require("node:crypto");
const User = require("../models/user.model");
const AppSettings = require("../models/appSettings.model");
const AdminAuditLog = require("../models/adminAuditLog.model");
const KycProfile = require("../models/kycProfile.model");
const Notification = require("../models/notification.model");
const { getAdapter } = require("./virtualAccountProviders");
const configService = require("./virtualAccountProviders/config.service");
const {
  classifyProviderFailure,
  safeLogProviderFailure,
} = require("./virtualAccountProviders/errors");

const DUAL_PROVIDERS = Object.freeze(["PAYSTACK", "SECUREWAVENG"]);
const TEN_DIGIT_RE = /^\d{10}$/;

const DEFAULT_DUAL_CONFIG = Object.freeze({
  autoPaystackEnabled: true,
  autoSecureWaveEnabled: true,
  bulkProvisioningEnabled: false,
  bulkPaused: false,
  batchSize: 10,
  retryLimit: 5,
  updatedAt: null,
  updatedBy: null,
});

// Per-provider runtime circuit breaker, rate limiter & in-flight locks
const providerRuntime = {
  PAYSTACK: {
    consecutiveFailures: 0,
    circuitOpenUntil: 0,
    lastCallAt: 0,
    minIntervalMs: 650,
    totalAttempts: 0,
    totalSuccesses: 0,
    totalFailures: 0,
  },
  SECUREWAVENG: {
    consecutiveFailures: 0,
    circuitOpenUntil: 0,
    lastCallAt: 0,
    minIntervalMs: 650,
    totalAttempts: 0,
    totalSuccesses: 0,
    totalFailures: 0,
  },
};

const inFlightLocks = new Set(); // `${userId}:${provider}`
const autoQueueThrottle = new Map(); // `${userId}:${provider}` -> timestamp
// Independent per-provider async queues so one provider's outage/rate-limit never stalls the other
const providerQueues = {
  PAYSTACK: [],
  SECUREWAVENG: [],
};
const providerQueueDraining = {
  PAYSTACK: false,
  SECUREWAVENG: false,
};

const PERMANENT_COMPLIANCE_STATUSES = new Set([
  "CONSENT_REQUIRED",
  "IDENTITY_VERIFICATION_REQUIRED",
  "MISSING_CUSTOMER_INFORMATION",
  "KYC_REQUIRED",
]);

const bulkState = {
  running: false,
  paused: false,
  mode: "ELIGIBLE", // ELIGIBLE | RETRY_FAILED | SYNC_EXISTING
  providers: ["PAYSTACK", "SECUREWAVENG"],
  startedAt: null,
  updatedAt: null,
  finishedAt: null,
  actorId: null,
  actorName: null,
  cursorId: null,
  batchSize: 10,
  processed: 0,
  provisionedPaystack: 0,
  provisionedSecureWave: 0,
  accountCreatedPaystack: 0,
  accountCreatedSecureWave: 0,
  alreadyExists: 0,
  skippedBoth: 0,
  consentRequired: 0,
  identityVerificationRequired: 0,
  missingCustomerInformation: 0,
  providerUnavailable: 0,
  providerLimitReached: 0,
  kycRequired: 0,
  failed: 0,
  lastBatchCount: 0,
  recentErrors: [],
  timer: null,
};

function sanitizeErrorText(raw) {
  return String(raw || "")
    .replace(/sk_(?:live|test)_[A-Za-z0-9]+/gi, "[REDACTED_KEY]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/\b\d{11}\b/g, "[REDACTED_ID]")
    .trim()
    .slice(0, 220);
}

function normalizeDualConfig(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const batchSize = Number.isInteger(src.batchSize)
    ? Math.min(50, Math.max(1, src.batchSize))
    : DEFAULT_DUAL_CONFIG.batchSize;
  const retryLimit = Number.isInteger(src.retryLimit)
    ? Math.min(10, Math.max(1, src.retryLimit))
    : DEFAULT_DUAL_CONFIG.retryLimit;
  return {
    autoPaystackEnabled:
      typeof src.autoPaystackEnabled === "boolean"
        ? src.autoPaystackEnabled
        : DEFAULT_DUAL_CONFIG.autoPaystackEnabled,
    autoSecureWaveEnabled:
      typeof src.autoSecureWaveEnabled === "boolean"
        ? src.autoSecureWaveEnabled
        : DEFAULT_DUAL_CONFIG.autoSecureWaveEnabled,
    bulkProvisioningEnabled:
      typeof src.bulkProvisioningEnabled === "boolean"
        ? src.bulkProvisioningEnabled
        : DEFAULT_DUAL_CONFIG.bulkProvisioningEnabled,
    bulkPaused:
      typeof src.bulkPaused === "boolean"
        ? src.bulkPaused
        : DEFAULT_DUAL_CONFIG.bulkPaused,
    batchSize,
    retryLimit,
    updatedAt: src.updatedAt || null,
    updatedBy: src.updatedBy ? String(src.updatedBy) : null,
  };
}

async function getDualProvisioningConfig() {
  const settings = await AppSettings.findOne({ key: "GLOBAL_SETTINGS" })
    .select("virtualAccountProviderManagement")
    .lean();
  return normalizeDualConfig(settings?.virtualAccountProviderManagement?.dualProvisioning);
}

async function updateDualProvisioningConfig({ actor, patch = {}, reason = "" }) {
  if (!actor?._id) {
    throw Object.assign(new Error("Authenticated Head Office actor is required."), { statusCode: 401 });
  }
  const settings = await AppSettings.getGlobalSettings();
  const currentRoot =
    settings.virtualAccountProviderManagement &&
    typeof settings.virtualAccountProviderManagement === "object"
      ? { ...settings.virtualAccountProviderManagement }
      : {};
  const current = normalizeDualConfig(currentRoot.dualProvisioning);
  const next = { ...current };

  if (typeof patch.autoPaystackEnabled === "boolean") {
    next.autoPaystackEnabled = patch.autoPaystackEnabled;
  }
  if (typeof patch.autoSecureWaveEnabled === "boolean") {
    next.autoSecureWaveEnabled = patch.autoSecureWaveEnabled;
  }
  if (typeof patch.bulkProvisioningEnabled === "boolean") {
    next.bulkProvisioningEnabled = patch.bulkProvisioningEnabled;
  }
  if (typeof patch.bulkPaused === "boolean") {
    next.bulkPaused = patch.bulkPaused;
    bulkState.paused = patch.bulkPaused;
  }
  if (patch.batchSize !== undefined) {
    const parsed = Number.parseInt(patch.batchSize, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
      throw Object.assign(new Error("Batch size must be an integer between 1 and 50."), { statusCode: 400 });
    }
    next.batchSize = parsed;
    bulkState.batchSize = parsed;
  }
  if (patch.retryLimit !== undefined) {
    const parsed = Number.parseInt(patch.retryLimit, 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
      throw Object.assign(new Error("Retry limit must be an integer between 1 and 10."), { statusCode: 400 });
    }
    next.retryLimit = parsed;
  }
  next.updatedAt = new Date().toISOString();
  next.updatedBy = String(actor._id);

  settings.virtualAccountProviderManagement = {
    ...currentRoot,
    dualProvisioning: next,
  };
  settings.markModified("virtualAccountProviderManagement");
  await settings.save();

  await AdminAuditLog.create({
    actorId: actor._id,
    actorRole: actor.role || "HEAD_OFFICE",
    actorName: actor.fullName || "",
    action: "FINTECH_OPERATION",
    reason: String(reason || "Updated dual virtual account provisioning settings").slice(0, 300),
    metadata: {
      operation: "DUAL_VIRTUAL_ACCOUNT_CONFIG_UPDATED",
      previous: current,
      next,
    },
  });

  return next;
}

function getProviderAccountRecord(user, provider) {
  const byProvider = user?.virtualAccountsByProvider?.[provider];
  if (byProvider && typeof byProvider === "object" && TEN_DIGIT_RE.test(String(byProvider.accountNumber || "").trim())) {
    return byProvider;
  }
  const legacy = user?.virtualAccount;
  if (legacy && typeof legacy === "object" && TEN_DIGIT_RE.test(String(legacy.accountNumber || "").trim())) {
    const legacyProv = String(legacy.provider || "SECUREWAVENG").trim().toUpperCase();
    if (legacyProv === provider) {
      return legacy;
    }
  }
  return byProvider && typeof byProvider === "object" ? byProvider : null;
}

function hasActiveProviderAccount(user, provider) {
  const rec = getProviderAccountRecord(user, provider);
  return Boolean(
    rec &&
      TEN_DIGIT_RE.test(String(rec.accountNumber || "").trim()) &&
      String(rec.status || "ACTIVE").trim().toUpperCase() === "ACTIVE"
  );
}

function parseCustomerIdentity(user) {
  const fullName = String(user?.fullName || "").trim();
  const parts = fullName.split(/\s+/).filter(Boolean);
  const firstName = parts[0] || "";
  const lastName = parts.slice(1).join(" ") || parts[0] || "";
  const email = String(user?.email || "").trim().toLowerCase();
  const phoneNumber = String(user?.phone || "").trim();
  return { fullName, firstName, lastName, email, phoneNumber };
}

function evaluateBasicCustomerEligibility(user) {
  if (!user || user.isDeleted || user.deletedAt) {
    return { eligible: false, permanent: true, status: "FAILED", reason: "Customer account is deleted or inactive." };
  }
  if (String(user.role || "").toUpperCase() !== "CUSTOMER") {
    return { eligible: false, permanent: true, status: "SKIPPED", reason: "Only customer accounts receive virtual accounts." };
  }
  if (String(user.status || "ACTIVE").toUpperCase() !== "ACTIVE") {
    return { eligible: false, permanent: true, status: "FAILED", reason: "Customer account must be ACTIVE." };
  }
  const { firstName, email, phoneNumber } = parseCustomerIdentity(user);
  if (!firstName || !email || !phoneNumber) {
    return {
      eligible: false,
      permanent: true,
      status: "MISSING_CUSTOMER_INFORMATION",
      reason: "Complete customer name, email, and Nigerian phone number are required before virtual account generation.",
    };
  }
  return { eligible: true, permanent: false, status: "ELIGIBLE", reason: null };
}

function hasDocumentedCustomerConsent(user) {
  return Boolean(
    user?.virtualAccount?.consentRecordedAt ||
    user?.virtualAccountConsent?.acceptedAt ||
    user?.virtualAccountConsent?.accepted === true
  );
}

function classifyDualOutcome(error, providerId) {
  const code = String(error?.code || "").toUpperCase();
  const status = Number(error?.statusCode || error?.response?.status || 0);
  const msg = String(error?.message || "");

  if (code === "CONSENT_REQUIRED" || /explicit customer consent/i.test(msg)) {
    return { status: "CONSENT_REQUIRED", permanent: true, tripCircuit: false };
  }
  if (
    code === "PAYSTACK_VALIDATION_REQUIRED" ||
    code === "IDENTITY_VERIFICATION_REQUIRED" ||
    /bvn|nin|kyc|identity verification|validation required/i.test(msg)
  ) {
    return { status: "IDENTITY_VERIFICATION_REQUIRED", permanent: true, tripCircuit: false };
  }
  if (
    code === "MISSING_CUSTOMER_INFORMATION" ||
    /phone number|email|first.?name|last.?name|complete customer name/i.test(msg)
  ) {
    return { status: "MISSING_CUSTOMER_INFORMATION", permanent: true, tripCircuit: false };
  }
  if (
    code === "PROVIDER_LIMIT_REACHED" ||
    status === 429 ||
    /limit|quota|maximum.*account|allocation.*reached|too many requests/i.test(msg)
  ) {
    return { status: "PROVIDER_LIMIT_REACHED", permanent: false, tripCircuit: true };
  }
  if (
    code === "PROVIDER_UNAVAILABLE" ||
    code === "CONFIGURATION_UNAVAILABLE" ||
    code === "ECONNABORTED" ||
    code === "PAYSTACK_NETWORK_ERROR" ||
    /not whitelisted|timed out|unable to connect|temporarily unavailable|ECONNREFUSED|ENOTFOUND/i.test(msg) ||
    status >= 500
  ) {
    return { status: "PROVIDER_UNAVAILABLE", permanent: false, tripCircuit: true };
  }
  if (code === "COMPLIANCE_REQUIREMENT_UNMET") {
    return {
      status: /consent/i.test(msg) ? "CONSENT_REQUIRED" : "IDENTITY_VERIFICATION_REQUIRED",
      permanent: true,
      tripCircuit: false,
    };
  }
  return { status: "FAILED", permanent: false, tripCircuit: providerId === "SECUREWAVENG" && status >= 500 };
}

async function waitForRateLimit(provider) {
  const rt = providerRuntime[provider];
  if (!rt) return;
  const elapsed = Date.now() - rt.lastCallAt;
  if (elapsed < rt.minIntervalMs) {
    await new Promise((r) => setTimeout(r, rt.minIntervalMs - elapsed));
  }
  rt.lastCallAt = Date.now();
}

function isCircuitOpen(provider) {
  const rt = providerRuntime[provider];
  return Boolean(rt && rt.circuitOpenUntil > Date.now());
}

function recordProviderOutcome(provider, ok) {
  const rt = providerRuntime[provider];
  if (!rt) return;
  rt.totalAttempts += 1;
  if (ok) {
    rt.totalSuccesses += 1;
    rt.consecutiveFailures = 0;
    rt.circuitOpenUntil = 0;
  } else {
    rt.totalFailures += 1;
    rt.consecutiveFailures += 1;
    if (rt.consecutiveFailures >= 5) {
      rt.circuitOpenUntil = Date.now() + 2 * 60 * 1000;
    }
  }
}

async function saveProviderAccount(userId, provider, account, now = new Date()) {
  const existing = await User.findById(userId)
    .select("virtualAccount virtualAccountsByProvider")
    .lean();
  const record = {
    provider,
    accountNumber: account.accountNumber,
    accountName: account.accountName || null,
    bankName: account.bankName || (provider === "PAYSTACK" ? "Wema Bank" : null),
    bankCode: account.bankCode || null,
    customerReference: account.customerReference || account.accountReference || undefined,
    accountReference: account.accountReference || account.customerReference || undefined,
    providerAccountId: account.providerAccountId || null,
    providerCustomerId: account.providerCustomerId || null,
    status: "ACTIVE",
    failureReason: null,
    createdAt: account.createdAt || now,
    updatedAt: now,
  };

  const setPatch = {
    [`virtualAccountsByProvider.${provider}`]: record,
  };

  // Preserve any existing working primary virtualAccount; only set primary if none exists yet.
  const hasPrimary = TEN_DIGIT_RE.test(String(existing?.virtualAccount?.accountNumber || "").trim());
  if (!hasPrimary) {
    setPatch.virtualAccount = record;
  } else if (
    provider === "SECUREWAVENG" &&
    String(existing?.virtualAccount?.provider || "SECUREWAVENG").toUpperCase() === "SECUREWAVENG" &&
    !TEN_DIGIT_RE.test(String(existing?.virtualAccount?.accountNumber || "").trim())
  ) {
    setPatch.virtualAccount = record;
  }

  await User.updateOne({ _id: userId }, { $set: setPatch });
  return record;
}

async function markProviderStatus(userId, provider, { status, failureReason = null, attempts = null, nextRetryAt = null }) {
  const now = new Date();
  const setPatch = {
    [`virtualAccountsByProvider.${provider}.provider`]: provider,
    [`virtualAccountsByProvider.${provider}.status`]: status,
    [`virtualAccountsByProvider.${provider}.failureReason`]: failureReason ? sanitizeErrorText(failureReason) : null,
    [`virtualAccountsByProvider.${provider}.updatedAt`]: now,
  };
  if (Number.isInteger(attempts)) {
    setPatch[`virtualAccountsByProvider.${provider}.provisioningAttempts`] = attempts;
  }
  if (nextRetryAt !== undefined) {
    setPatch[`virtualAccountsByProvider.${provider}.nextRetryAt`] = nextRetryAt;
  }
  await User.updateOne(
    {
      _id: userId,
      [`virtualAccountsByProvider.${provider}.accountNumber`]: { $not: TEN_DIGIT_RE },
    },
    { $set: setPatch }
  );
}

/**
 * Provisions ONE provider for ONE customer safely:
 * - Skips if already active
 * - Prevents concurrent duplicate requests
 * - Reconciles with provider before retrying uncertain/pending states
 * - Never overwrites the other provider's working account
 * - Never retries permanent KYC failures automatically
 */
async function provisionProviderForCustomer({
  userId,
  provider,
  source = "AUTO",
  actor = null,
  reason = null,
  forceRetry = false,
}) {
  const providerId = String(provider || "").trim().toUpperCase();
  if (!DUAL_PROVIDERS.includes(providerId)) {
    throw Object.assign(new Error(`Unsupported provider: ${provider}`), { statusCode: 400 });
  }

  const lockKey = `${String(userId)}:${providerId}`;
  if (inFlightLocks.has(lockKey)) {
    return { provider: providerId, outcome: "IN_PROGRESS", skipped: true };
  }

  inFlightLocks.add(lockKey);
  try {
    const user = await User.findById(userId).lean();
    if (!user) {
      return { provider: providerId, outcome: "NOT_FOUND", skipped: true };
    }

    if (hasActiveProviderAccount(user, providerId)) {
      return {
        provider: providerId,
        outcome: "ALREADY_EXISTS",
        skipped: true,
        account: getProviderAccountRecord(user, providerId),
      };
    }

    const eligibility = evaluateBasicCustomerEligibility(user);
    if (!eligibility.eligible) {
      if (eligibility.status === "MISSING_CUSTOMER_INFORMATION") {
        await markProviderStatus(user._id, providerId, {
          status: "MISSING_CUSTOMER_INFORMATION",
          failureReason: eligibility.reason,
        });
      }
      return {
        provider: providerId,
        outcome: eligibility.status,
        reason: eligibility.reason,
      };
    }

    const currentRec = user?.virtualAccountsByProvider?.[providerId] || {};
    const currentStatus = String(currentRec.status || "NOT_CREATED").toUpperCase();
    const attempts = Number(currentRec.provisioningAttempts || 0);
    const cfg = await getDualProvisioningConfig();

    // Respect permanent compliance stops unless manually retried or consent/profile was newly satisfied
    const hasConsentNow = hasDocumentedCustomerConsent(user);
    const canBypassStaleConsentStop =
      hasConsentNow &&
      (currentStatus === "CONSENT_REQUIRED" ||
        (currentStatus === "KYC_REQUIRED" && /consent/i.test(String(currentRec.failureReason || ""))));

    if (!forceRetry && !canBypassStaleConsentStop && PERMANENT_COMPLIANCE_STATUSES.has(currentStatus)) {
      const normalizedPermanent =
        currentStatus === "KYC_REQUIRED"
          ? (/consent/i.test(String(currentRec.failureReason || ""))
              ? "CONSENT_REQUIRED"
              : /phone|email|name/i.test(String(currentRec.failureReason || ""))
                ? "MISSING_CUSTOMER_INFORMATION"
                : "IDENTITY_VERIFICATION_REQUIRED")
          : currentStatus;
      return {
        provider: providerId,
        outcome: normalizedPermanent,
        reason: currentRec.failureReason || "Customer action required before provisioning.",
      };
    }

    // Paystack requires documented customer consent BEFORE creating a new DVA;
    // however we still allow syncing an ALREADY-EXISTING Paystack account first!
    const syncOnly = source === "SYNC_EXISTING";

    // Respect retry backoff and retry limit for automatic runs
    if (!forceRetry && !syncOnly && source !== "MANUAL_ADMIN") {
      if (attempts >= cfg.retryLimit) {
        return {
          provider: providerId,
          outcome: "RETRY_LIMIT_REACHED",
          reason: currentRec.failureReason || "Automatic retry limit reached.",
        };
      }
      if (currentRec.nextRetryAt && new Date(currentRec.nextRetryAt).getTime() > Date.now()) {
        return {
          provider: providerId,
          outcome: "BACKOFF_WAITING",
          reason: "Waiting for retry backoff window.",
        };
      }
    }

    // Check provider readiness & circuit breaker
    const adapter = getAdapter(providerId);
    const readiness = adapter?.getReadiness?.();
    if (!adapter || !readiness?.productionReady) {
      return {
        provider: providerId,
        outcome: "PROVIDER_UNAVAILABLE",
        reason: readiness?.readinessReasons?.[0] || `${providerId} is not configured.`,
      };
    }

    if (source !== "MANUAL_ADMIN" && !syncOnly && isCircuitOpen(providerId)) {
      return {
        provider: providerId,
        outcome: "PROVIDER_UNAVAILABLE",
        reason: `${providerId} circuit breaker is temporarily open due to repeated provider failures.`,
      };
    }

    const { firstName, lastName, email, phoneNumber } = parseCustomerIdentity(user);

    // Reconcile with provider FIRST before creating (prevents duplicates on pending/retry)
    if (typeof adapter.checkAccountStatus === "function" && readiness.timeoutLookupSupported) {
      await waitForRateLimit(providerId);
      const lookup = await adapter.checkAccountStatus({
        email,
        providerCustomerId:
          currentRec.providerCustomerId ||
          (String(user?.virtualAccount?.provider || "").toUpperCase() === providerId
            ? user?.virtualAccount?.providerCustomerId
            : null) ||
          null,
      });
      if (lookup?.supported && lookup.authoritative && lookup.exists === true && lookup.account?.accountNumber) {
        const saved = await saveProviderAccount(user._id, providerId, lookup.account);
        recordProviderOutcome(providerId, true);
        if (actor?._id) {
          await AdminAuditLog.create({
            actorId: actor._id,
            actorRole: actor.role || "HEAD_OFFICE",
            actorName: actor.fullName || "",
            action: "VIRTUAL_ACCOUNT_GENERATION_RESULT",
            targetUserId: user._id,
            reason: String(reason || `Synced existing ${providerId} virtual account`).slice(0, 300),
            metadata: { provider: providerId, source, outcome: "ALREADY_EXISTS" },
          });
        }
        return { provider: providerId, outcome: "ALREADY_EXISTS", synced: true, account: saved };
      }
      if (syncOnly) {
        return { provider: providerId, outcome: "NOT_FOUND_AT_PROVIDER", skipped: true };
      }
    } else if (syncOnly) {
      return { provider: providerId, outcome: "SYNC_UNSUPPORTED", skipped: true };
    }

    // Check Paystack documented consent explicitly BEFORE dispatching creation
    if (providerId === "PAYSTACK" && !hasConsentNow) {
      const consentMsg =
        "Explicit customer consent is required before creating a Paystack Dedicated Virtual Account.";
      await markProviderStatus(user._id, providerId, {
        status: "CONSENT_REQUIRED",
        failureReason: consentMsg,
        nextRetryAt: null,
      });
      return { provider: providerId, outcome: "CONSENT_REQUIRED", reason: consentMsg };
    }

    // Mark PROCESSING atomically before outbound provider call
    await markProviderStatus(user._id, providerId, {
      status: "PROCESSING",
      failureReason: null,
      attempts: attempts + 1,
    });

    let kycProfile = null;
    try {
      kycProfile = await KycProfile.findOne({ user: user._id }).lean();
    } catch (_) {
      kycProfile = null;
    }

    await waitForRateLimit(providerId);
    const attemptId = randomUUID();
    const started = Date.now();
    try {
      const account = await adapter.createVirtualAccount({
        customer: user,
        kycProfile,
        consentAccepted: hasConsentNow,
        firstName,
        lastName,
        email,
        phoneNumber,
        merchantReference: `SPDA_${String(user._id).slice(-8)}_${attemptId.slice(0, 8)}`,
      });

      const saved = await saveProviderAccount(user._id, providerId, account);
      recordProviderOutcome(providerId, true);
      configService.recordProviderHealth(providerId, {
        status: "HEALTHY",
        ok: true,
        httpStatus: 200,
        latencyMs: Date.now() - started,
        category: null,
      });

      if (actor?._id) {
        await AdminAuditLog.create({
          actorId: actor._id,
          actorRole: actor.role || "HEAD_OFFICE",
          actorName: actor.fullName || "",
          action: "VIRTUAL_ACCOUNT_GENERATION_RESULT",
          targetUserId: user._id,
          reason: String(reason || `Generated ${providerId} virtual account`).slice(0, 300),
          metadata: { provider: providerId, source, outcome: "ACCOUNT_CREATED" },
        });
      }

      return { provider: providerId, outcome: "ACCOUNT_CREATED", account: saved };
    } catch (error) {
      const classified = classifyProviderFailure(error);
      safeLogProviderFailure("dual_va.provision_failed", providerId, error, {
        userId: String(user._id),
        source,
      });

      const mapped = classifyDualOutcome(error, providerId);
      const nextStatus = mapped.status;
      const backoffMs = Math.min(30 * 60 * 1000, 30 * 1000 * Math.pow(2, Math.max(0, attempts)));
      const nextRetryAt = mapped.permanent ? null : new Date(Date.now() + backoffMs);

      if (mapped.tripCircuit) {
        recordProviderOutcome(providerId, false);
        configService.recordProviderHealth(providerId, {
          status: "DEGRADED",
          ok: false,
          httpStatus: classified.status,
          latencyMs: Date.now() - started,
          category: classified.category,
        });
      }

      const safeErr = sanitizeErrorText(error?.message || "Provider temporarily unavailable.");
      await markProviderStatus(user._id, providerId, {
        status: nextStatus,
        failureReason: safeErr,
        attempts: mapped.permanent ? attempts : attempts + 1,
        nextRetryAt,
      });

      if (actor?._id) {
        await AdminAuditLog.create({
          actorId: actor._id,
          actorRole: actor.role || "HEAD_OFFICE",
          actorName: actor.fullName || "",
          action: "VIRTUAL_ACCOUNT_GENERATION_RESULT",
          targetUserId: user._id,
          reason: String(reason || `Failed ${providerId} virtual account generation`).slice(0, 300),
          metadata: { provider: providerId, source, outcome: nextStatus, category: classified.category },
        });
      }

      return { provider: providerId, outcome: nextStatus, reason: safeErr };
    }
  } finally {
    inFlightLocks.delete(lockKey);
  }
}

async function provisionDualForCustomer({
  userId,
  providers = DUAL_PROVIDERS,
  source = "AUTO",
  actor = null,
  reason = null,
  forceRetry = false,
}) {
  const targets = providers
    .map((p) => String(p || "").trim().toUpperCase())
    .filter((p) => DUAL_PROVIDERS.includes(p));

  const results = {};
  await Promise.all(
    targets.map(async (provider) => {
      results[provider] = await provisionProviderForCustomer({
        userId,
        provider,
        source,
        actor,
        reason,
        forceRetry,
      });
    })
  );
  return results;
}

async function drainProviderQueue(provider) {
  const queue = providerQueues[provider];
  if (!queue || providerQueueDraining[provider]) return;
  providerQueueDraining[provider] = true;
  try {
    while (queue.length > 0) {
      const task = queue.shift();
      try {
        await provisionProviderForCustomer(task);
      } catch (err) {
        console.error(`[dual-va:${provider}] async task error:`, sanitizeErrorText(err?.message));
      }
    }
  } finally {
    providerQueueDraining[provider] = false;
  }
}

/**
 * Non-blocking hook for new customer registration, consent authorization, and dashboard refresh.
 * Uses independent per-provider queues so one provider's outage never stalls the other.
 */
function queueDualProvisioningForCustomer(userId, { source = "REGISTRATION", providers = null, forceRetry = false } = {}) {
  if (!userId) return;
  setImmediate(async () => {
    try {
      const cfg = await getDualProvisioningConfig();
      const chosen = [];
      const wanted = Array.isArray(providers) && providers.length > 0 ? providers : DUAL_PROVIDERS;
      if (wanted.includes("PAYSTACK") && cfg.autoPaystackEnabled) chosen.push("PAYSTACK");
      if (wanted.includes("SECUREWAVENG") && cfg.autoSecureWaveEnabled) chosen.push("SECUREWAVENG");
      if (chosen.length === 0) return;

      const now = Date.now();
      for (const provider of chosen) {
        const key = `${String(userId)}:${provider}`;
        const lastQueued = autoQueueThrottle.get(key) || 0;
        if (!forceRetry && now - lastQueued < 45 * 1000) continue;
        autoQueueThrottle.set(key, now);
        if (autoQueueThrottle.size > 5000) {
          const oldest = autoQueueThrottle.keys().next().value;
          autoQueueThrottle.delete(oldest);
        }
        providerQueues[provider].push({ userId: String(userId), provider, source, forceRetry });
        drainProviderQueue(provider);
      }
    } catch (err) {
      console.error("[dual-va] queue error:", sanitizeErrorText(err?.message));
    }
  });
}

async function runBulkBatch() {
  if (!bulkState.running || bulkState.paused) return;
  const cfg = await getDualProvisioningConfig();
  if (!cfg.bulkProvisioningEnabled || cfg.bulkPaused) {
    bulkState.paused = true;
    bulkState.updatedAt = new Date().toISOString();
    return;
  }

  const batchSize = cfg.batchSize || bulkState.batchSize || 10;
  const selectedProviders =
    Array.isArray(bulkState.providers) && bulkState.providers.length > 0
      ? bulkState.providers
      : DUAL_PROVIDERS;
  const mode = String(bulkState.mode || "ELIGIBLE").toUpperCase();

  const query = {
    role: "CUSTOMER",
    status: "ACTIVE",
    isDeleted: { $ne: true },
    deletedAt: null,
  };
  if (mode === "RETRY_FAILED") {
    const retryStatuses = ["FAILED", "PROVIDER_UNAVAILABLE", "PROVIDER_LIMIT_REACHED"];
    const orClauses = [];
    if (selectedProviders.includes("PAYSTACK")) {
      orClauses.push({ "virtualAccountsByProvider.PAYSTACK.status": { $in: retryStatuses } });
    }
    if (selectedProviders.includes("SECUREWAVENG")) {
      orClauses.push({ "virtualAccountsByProvider.SECUREWAVENG.status": { $in: retryStatuses } });
      orClauses.push({ "virtualAccount.status": "FAILED" });
    }
    if (orClauses.length > 0) query.$or = orClauses;
  }
  if (bulkState.cursorId) {
    query._id = { $gt: bulkState.cursorId };
  }

  const batch = await User.find(query)
    .sort({ _id: 1 })
    .limit(batchSize)
    .select("_id fullName email phone role status virtualAccount virtualAccountConsent virtualAccountsByProvider")
    .lean();

  if (batch.length === 0) {
    bulkState.running = false;
    bulkState.finishedAt = new Date().toISOString();
    bulkState.updatedAt = bulkState.finishedAt;
    return;
  }

  bulkState.lastBatchCount = batch.length;
  for (const customer of batch) {
    if (!bulkState.running || bulkState.paused) break;
    bulkState.cursorId = customer._id;
    bulkState.processed += 1;

    const hasPs = hasActiveProviderAccount(customer, "PAYSTACK");
    const hasSw = hasActiveProviderAccount(customer, "SECUREWAVENG");

    const needed = [];
    if (selectedProviders.includes("PAYSTACK") && !hasPs && (cfg.autoPaystackEnabled || mode !== "ELIGIBLE")) {
      needed.push("PAYSTACK");
    }
    if (selectedProviders.includes("SECUREWAVENG") && !hasSw && (cfg.autoSecureWaveEnabled || mode !== "ELIGIBLE")) {
      needed.push("SECUREWAVENG");
    }

    if (needed.length === 0) {
      bulkState.alreadyExists += 1;
      if (hasPs && hasSw) bulkState.skippedBoth += 1;
      continue;
    }

    const res = await provisionDualForCustomer({
      userId: customer._id,
      providers: needed,
      source: mode === "SYNC_EXISTING" ? "SYNC_EXISTING" : "BULK_EXISTING",
      forceRetry: mode === "RETRY_FAILED",
    });

    for (const [prov, out] of Object.entries(res)) {
      const o = out.outcome;
      if (o === "ACCOUNT_CREATED" || o === "CREATED") {
        if (prov === "PAYSTACK") {
          bulkState.provisionedPaystack += 1;
          bulkState.accountCreatedPaystack += 1;
        }
        if (prov === "SECUREWAVENG") {
          bulkState.provisionedSecureWave += 1;
          bulkState.accountCreatedSecureWave += 1;
        }
      } else if (o === "ALREADY_EXISTS" || o === "RECONCILED_EXISTING") {
        bulkState.alreadyExists += 1;
        if (out.synced) {
          if (prov === "PAYSTACK") bulkState.provisionedPaystack += 1;
          if (prov === "SECUREWAVENG") bulkState.provisionedSecureWave += 1;
        }
      } else if (o === "CONSENT_REQUIRED") {
        bulkState.consentRequired += 1;
      } else if (o === "IDENTITY_VERIFICATION_REQUIRED" || o === "KYC_REQUIRED") {
        bulkState.identityVerificationRequired += 1;
        bulkState.kycRequired += 1;
      } else if (o === "MISSING_CUSTOMER_INFORMATION") {
        bulkState.missingCustomerInformation += 1;
      } else if (o === "PROVIDER_UNAVAILABLE" || o === "CIRCUIT_OPEN") {
        bulkState.providerUnavailable += 1;
        bulkState.recentErrors.unshift({
          customerId: String(customer._id),
          provider: prov,
          status: "PROVIDER_UNAVAILABLE",
          reason: out.reason || "Provider unavailable",
          at: new Date().toISOString(),
        });
        if (bulkState.recentErrors.length > 25) bulkState.recentErrors.pop();
      } else if (o === "PROVIDER_LIMIT_REACHED") {
        bulkState.providerLimitReached += 1;
        bulkState.recentErrors.unshift({
          customerId: String(customer._id),
          provider: prov,
          status: "PROVIDER_LIMIT_REACHED",
          reason: out.reason || "Provider limit reached",
          at: new Date().toISOString(),
        });
        if (bulkState.recentErrors.length > 25) bulkState.recentErrors.pop();
      } else if (o === "FAILED") {
        bulkState.failed += 1;
        bulkState.recentErrors.unshift({
          customerId: String(customer._id),
          provider: prov,
          status: "FAILED",
          reason: out.reason || "Provisioning failed",
          at: new Date().toISOString(),
        });
        if (bulkState.recentErrors.length > 25) bulkState.recentErrors.pop();
      }
    }
    bulkState.updatedAt = new Date().toISOString();
  }

  if (bulkState.running && !bulkState.paused) {
    bulkState.timer = setTimeout(() => {
      runBulkBatch().catch((err) => {
        console.error("[dual-va] bulk batch error:", sanitizeErrorText(err?.message));
      });
    }, 1500);
    if (bulkState.timer.unref) bulkState.timer.unref();
  }
}

async function startBulkProvisioning({ actor, batchSize, providers = null, mode = "ELIGIBLE", reason = "" }) {
  const normalizedProviders =
    Array.isArray(providers) && providers.length > 0
      ? providers.map((p) => String(p || "").trim().toUpperCase()).filter((p) => DUAL_PROVIDERS.includes(p))
      : DUAL_PROVIDERS;
  const safeMode = ["ELIGIBLE", "RETRY_FAILED", "SYNC_EXISTING"].includes(String(mode || "").toUpperCase())
    ? String(mode).toUpperCase()
    : "ELIGIBLE";

  const cfg = await updateDualProvisioningConfig({
    actor,
    patch: {
      bulkProvisioningEnabled: true,
      bulkPaused: false,
      ...(batchSize !== undefined ? { batchSize } : {}),
    },
    reason: reason || `Started dual virtual account bulk job (${safeMode}: ${normalizedProviders.join(", ")})`,
  });
  if (bulkState.timer) clearTimeout(bulkState.timer);
  Object.assign(bulkState, {
    running: true,
    paused: false,
    mode: safeMode,
    providers: normalizedProviders.length > 0 ? normalizedProviders : DUAL_PROVIDERS,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    finishedAt: null,
    actorId: String(actor._id),
    actorName: actor.fullName || "",
    cursorId: null,
    batchSize: cfg.batchSize,
    processed: 0,
    provisionedPaystack: 0,
    provisionedSecureWave: 0,
    accountCreatedPaystack: 0,
    accountCreatedSecureWave: 0,
    alreadyExists: 0,
    skippedBoth: 0,
    consentRequired: 0,
    identityVerificationRequired: 0,
    missingCustomerInformation: 0,
    providerUnavailable: 0,
    providerLimitReached: 0,
    kycRequired: 0,
    failed: 0,
    lastBatchCount: 0,
    recentErrors: [],
    timer: null,
  });
  setImmediate(() => {
    runBulkBatch().catch((err) => {
      console.error("[dual-va] bulk start error:", sanitizeErrorText(err?.message));
    });
  });
  return getBulkProvisioningStatus();
}

async function pauseBulkProvisioning({ actor, reason = "" }) {
  await updateDualProvisioningConfig({
    actor,
    patch: { bulkPaused: true },
    reason: reason || "Paused existing-customer bulk virtual account provisioning",
  });
  bulkState.paused = true;
  bulkState.updatedAt = new Date().toISOString();
  if (bulkState.timer) {
    clearTimeout(bulkState.timer);
    bulkState.timer = null;
  }
  return getBulkProvisioningStatus();
}

async function resumeBulkProvisioning({ actor, reason = "" }) {
  await updateDualProvisioningConfig({
    actor,
    patch: { bulkProvisioningEnabled: true, bulkPaused: false },
    reason: reason || "Resumed existing-customer bulk virtual account provisioning",
  });
  bulkState.paused = false;
  bulkState.running = true;
  bulkState.updatedAt = new Date().toISOString();
  setImmediate(() => {
    runBulkBatch().catch((err) => {
      console.error("[dual-va] bulk resume error:", sanitizeErrorText(err?.message));
    });
  });
  return getBulkProvisioningStatus();
}

function getBulkProvisioningStatus() {
  return {
    running: bulkState.running,
    paused: bulkState.paused,
    mode: bulkState.mode,
    providers: bulkState.providers,
    startedAt: bulkState.startedAt,
    updatedAt: bulkState.updatedAt,
    finishedAt: bulkState.finishedAt,
    actorName: bulkState.actorName,
    batchSize: bulkState.batchSize,
    processed: bulkState.processed,
    provisionedPaystack: bulkState.provisionedPaystack,
    provisionedSecureWave: bulkState.provisionedSecureWave,
    accountCreatedPaystack: bulkState.accountCreatedPaystack,
    accountCreatedSecureWave: bulkState.accountCreatedSecureWave,
    alreadyExists: bulkState.alreadyExists,
    skippedBoth: bulkState.skippedBoth,
    consentRequired: bulkState.consentRequired,
    identityVerificationRequired: bulkState.identityVerificationRequired,
    missingCustomerInformation: bulkState.missingCustomerInformation,
    providerUnavailable: bulkState.providerUnavailable,
    providerLimitReached: bulkState.providerLimitReached,
    kycRequired: bulkState.kycRequired,
    failed: bulkState.failed,
    lastBatchCount: bulkState.lastBatchCount,
    recentErrors: bulkState.recentErrors.slice(0, 15),
  };
}

function buildPaystackActiveExpr() {
  return {
    $or: [
      { "virtualAccountsByProvider.PAYSTACK.accountNumber": TEN_DIGIT_RE },
      {
        "virtualAccount.provider": "PAYSTACK",
        "virtualAccount.accountNumber": TEN_DIGIT_RE,
      },
    ],
  };
}

function buildSecureWaveActiveExpr() {
  return {
    $or: [
      { "virtualAccountsByProvider.SECUREWAVENG.accountNumber": TEN_DIGIT_RE },
      {
        "virtualAccount.provider": { $in: ["SECUREWAVENG", null, ""] },
        "virtualAccount.accountNumber": TEN_DIGIT_RE,
      },
    ],
  };
}

async function getDualVirtualAccountStats() {
  const base = { role: "CUSTOMER", isDeleted: { $ne: true }, deletedAt: null };
  const psActive = buildPaystackActiveExpr();
  const swActive = buildSecureWaveActiveExpr();

  const [
    totalCustomers,
    withPaystack,
    withSecureWave,
    withBoth,
    pendingCount,
    failedCount,
    consentRequiredCount,
    identityVerificationRequiredCount,
    missingInfoCount,
    providerUnavailableCount,
    providerLimitReachedCount,
    legacyKycCount,
    dualConfig,
  ] = await Promise.all([
    User.countDocuments(base).maxTimeMS(8000),
    User.countDocuments({ ...base, ...psActive }).maxTimeMS(8000),
    User.countDocuments({ ...base, ...swActive }).maxTimeMS(8000),
    User.countDocuments({ ...base, $and: [psActive, swActive] }).maxTimeMS(8000),
    User.countDocuments({
      ...base,
      $or: [
        { "virtualAccountsByProvider.PAYSTACK.status": { $in: ["PENDING", "PROCESSING"] } },
        { "virtualAccountsByProvider.SECUREWAVENG.status": { $in: ["PENDING", "PROCESSING"] } },
        { "virtualAccount.status": { $in: ["PENDING", "PROCESSING"] } },
      ],
    }).maxTimeMS(8000),
    User.countDocuments({
      ...base,
      $or: [
        { "virtualAccountsByProvider.PAYSTACK.status": "FAILED" },
        { "virtualAccountsByProvider.SECUREWAVENG.status": "FAILED" },
        { "virtualAccount.status": "FAILED" },
      ],
    }).maxTimeMS(8000),
    User.countDocuments({
      ...base,
      $or: [
        { "virtualAccountsByProvider.PAYSTACK.status": "CONSENT_REQUIRED" },
        {
          "virtualAccountsByProvider.PAYSTACK.status": "KYC_REQUIRED",
          "virtualAccountsByProvider.PAYSTACK.failureReason": /consent/i,
        },
      ],
    }).maxTimeMS(8000),
    User.countDocuments({
      ...base,
      $or: [
        { "virtualAccountsByProvider.PAYSTACK.status": "IDENTITY_VERIFICATION_REQUIRED" },
        {
          "virtualAccountsByProvider.PAYSTACK.status": "KYC_REQUIRED",
          "virtualAccountsByProvider.PAYSTACK.failureReason": { $not: /consent|phone|email|complete customer name/i },
        },
      ],
    }).maxTimeMS(8000),
    User.countDocuments({
      ...base,
      $or: [
        { "virtualAccountsByProvider.PAYSTACK.status": "MISSING_CUSTOMER_INFORMATION" },
        { "virtualAccountsByProvider.SECUREWAVENG.status": "MISSING_CUSTOMER_INFORMATION" },
        {
          "virtualAccountsByProvider.PAYSTACK.status": "KYC_REQUIRED",
          "virtualAccountsByProvider.PAYSTACK.failureReason": /phone|email|complete customer name/i,
        },
      ],
    }).maxTimeMS(8000),
    User.countDocuments({
      ...base,
      $or: [
        { "virtualAccountsByProvider.PAYSTACK.status": "PROVIDER_UNAVAILABLE" },
        { "virtualAccountsByProvider.SECUREWAVENG.status": "PROVIDER_UNAVAILABLE" },
      ],
    }).maxTimeMS(8000),
    User.countDocuments({
      ...base,
      $or: [
        { "virtualAccountsByProvider.PAYSTACK.status": "PROVIDER_LIMIT_REACHED" },
        { "virtualAccountsByProvider.SECUREWAVENG.status": "PROVIDER_LIMIT_REACHED" },
      ],
    }).maxTimeMS(8000),
    User.countDocuments({
      ...base,
      $or: [
        { "virtualAccountsByProvider.PAYSTACK.status": "KYC_REQUIRED" },
        { "virtualAccountsByProvider.SECUREWAVENG.status": "KYC_REQUIRED" },
      ],
    }).maxTimeMS(8000),
    getDualProvisioningConfig(),
  ]);

  const withAny = withPaystack + withSecureWave - withBoth;
  const withOnlyOne = Math.max(0, withAny - withBoth);
  const withoutAny = Math.max(0, totalCustomers - withAny);

  const psAdapter = getAdapter("PAYSTACK");
  const swAdapter = getAdapter("SECUREWAVENG");
  const psReadiness = psAdapter?.getReadiness?.() || {};
  const swReadiness = swAdapter?.getReadiness?.() || {};
  const psHealth = configService.getProviderHealthSnapshot("PAYSTACK");
  const swHealth = configService.getProviderHealthSnapshot("SECUREWAVENG");

  const rate = (ok, total) => (total > 0 ? Number(((ok / total) * 100).toFixed(1)) : null);

  return {
    totalCustomers,
    withPaystack,
    withSecureWave,
    withBoth,
    withOnlyOne,
    withoutAny,
    pendingCount,
    processingCount: pendingCount,
    failedCount,
    consentRequiredCount,
    identityVerificationRequiredCount,
    missingInfoCount,
    providerUnavailableCount,
    providerLimitReachedCount,
    kycRequiredCount: identityVerificationRequiredCount,
    legacyKycCount,
    providerAvailability: {
      PAYSTACK: {
        productionReady: Boolean(psReadiness.productionReady),
        circuitOpen: isCircuitOpen("PAYSTACK"),
        status: isCircuitOpen("PAYSTACK") ? "CIRCUIT_OPEN" : psHealth.status || "UNCHECKED",
        preferredBank: "Wema Bank",
      },
      SECUREWAVENG: {
        productionReady: Boolean(swReadiness.productionReady),
        circuitOpen: isCircuitOpen("SECUREWAVENG"),
        status: isCircuitOpen("SECUREWAVENG") ? "CIRCUIT_OPEN" : swHealth.status || "UNCHECKED",
      },
    },
    successRates: {
      paystackCoveragePct: rate(withPaystack, totalCustomers),
      secureWaveCoveragePct: rate(withSecureWave, totalCustomers),
      dualCoveragePct: rate(withBoth, totalCustomers),
      paystackRuntimePct: rate(providerRuntime.PAYSTACK.totalSuccesses, providerRuntime.PAYSTACK.totalAttempts),
      secureWaveRuntimePct: rate(providerRuntime.SECUREWAVENG.totalSuccesses, providerRuntime.SECUREWAVENG.totalAttempts),
    },
    config: dualConfig,
    bulk: getBulkProvisioningStatus(),
  };
}

async function listDualVirtualAccountCustomers({ q = "", provider = "ALL", status = "ALL", page = 1, limit = 20 }) {
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safeLimit = Math.min(50, Math.max(1, Number.parseInt(limit, 10) || 20));
  const andClauses = [{ role: "CUSTOMER", isDeleted: { $ne: true }, deletedAt: null }];

  const trimmedQ = String(q || "").trim();
  if (trimmedQ) {
    const escaped = trimmedQ.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "i");
    const orSearch = [{ fullName: regex }, { phone: regex }, { email: regex }];
    if (/^[a-f0-9]{24}$/i.test(trimmedQ)) {
      orSearch.push({ _id: trimmedQ });
    }
    andClauses.push({ $or: orSearch });
  }

  const prov = String(provider || "ALL").trim().toUpperCase();
  const stat = String(status || "ALL").trim().toUpperCase();
  const psActive = buildPaystackActiveExpr();
  const swActive = buildSecureWaveActiveExpr();

  if (prov === "BOTH") {
    andClauses.push(psActive, swActive);
  } else if (prov === "NONE") {
    andClauses.push({ $nor: [psActive, swActive] });
  } else if (prov === "PAYSTACK") {
    if (stat === "MISSING") andClauses.push({ $nor: [psActive] });
    else if (stat === "ACTIVE") andClauses.push(psActive);
    else if (stat === "CONSENT_REQUIRED") {
      andClauses.push({
        $or: [
          { "virtualAccountsByProvider.PAYSTACK.status": "CONSENT_REQUIRED" },
          {
            "virtualAccountsByProvider.PAYSTACK.status": "KYC_REQUIRED",
            "virtualAccountsByProvider.PAYSTACK.failureReason": /consent/i,
          },
        ],
      });
    } else if (stat === "IDENTITY_VERIFICATION_REQUIRED") {
      andClauses.push({
        $or: [
          { "virtualAccountsByProvider.PAYSTACK.status": "IDENTITY_VERIFICATION_REQUIRED" },
          {
            "virtualAccountsByProvider.PAYSTACK.status": "KYC_REQUIRED",
            "virtualAccountsByProvider.PAYSTACK.failureReason": { $not: /consent|phone|email|complete customer name/i },
          },
        ],
      });
    } else if (stat === "MISSING_CUSTOMER_INFORMATION") {
      andClauses.push({
        $or: [
          { "virtualAccountsByProvider.PAYSTACK.status": "MISSING_CUSTOMER_INFORMATION" },
          {
            "virtualAccountsByProvider.PAYSTACK.status": "KYC_REQUIRED",
            "virtualAccountsByProvider.PAYSTACK.failureReason": /phone|email|complete customer name/i,
          },
        ],
      });
    } else if (GRANULAR_STATUSES.includes(stat)) {
      andClauses.push({ "virtualAccountsByProvider.PAYSTACK.status": stat === "PROCESSING" ? { $in: ["PENDING", "PROCESSING"] } : stat });
    }
  } else if (prov === "SECUREWAVENG") {
    if (stat === "MISSING") andClauses.push({ $nor: [swActive] });
    else if (stat === "ACTIVE") andClauses.push(swActive);
    else if (GRANULAR_STATUSES.includes(stat)) {
      const target = stat === "PROCESSING" ? { $in: ["PENDING", "PROCESSING"] } : stat;
      andClauses.push({
        $or: [
          { "virtualAccountsByProvider.SECUREWAVENG.status": target },
          { "virtualAccount.status": target },
        ],
      });
    }
  } else if (stat !== "ALL") {
    if (stat === "MISSING") {
      andClauses.push({ $or: [{ $nor: [psActive] }, { $nor: [swActive] }] });
    } else if (stat === "ACTIVE") {
      andClauses.push({ $or: [psActive, swActive] });
    } else if (stat === "CONSENT_REQUIRED") {
      andClauses.push({
        $or: [
          { "virtualAccountsByProvider.PAYSTACK.status": "CONSENT_REQUIRED" },
          {
            "virtualAccountsByProvider.PAYSTACK.status": "KYC_REQUIRED",
            "virtualAccountsByProvider.PAYSTACK.failureReason": /consent/i,
          },
        ],
      });
    } else if (stat === "IDENTITY_VERIFICATION_REQUIRED") {
      andClauses.push({
        $or: [
          { "virtualAccountsByProvider.PAYSTACK.status": "IDENTITY_VERIFICATION_REQUIRED" },
          {
            "virtualAccountsByProvider.PAYSTACK.status": "KYC_REQUIRED",
            "virtualAccountsByProvider.PAYSTACK.failureReason": { $not: /consent|phone|email|complete customer name/i },
          },
        ],
      });
    } else if (stat === "MISSING_CUSTOMER_INFORMATION") {
      andClauses.push({
        $or: [
          { "virtualAccountsByProvider.PAYSTACK.status": "MISSING_CUSTOMER_INFORMATION" },
          { "virtualAccountsByProvider.SECUREWAVENG.status": "MISSING_CUSTOMER_INFORMATION" },
          {
            "virtualAccountsByProvider.PAYSTACK.status": "KYC_REQUIRED",
            "virtualAccountsByProvider.PAYSTACK.failureReason": /phone|email|complete customer name/i,
          },
        ],
      });
    } else if (GRANULAR_STATUSES.includes(stat)) {
      const target = stat === "PROCESSING" ? { $in: ["PENDING", "PROCESSING"] } : stat;
      andClauses.push({
        $or: [
          { "virtualAccountsByProvider.PAYSTACK.status": target },
          { "virtualAccountsByProvider.SECUREWAVENG.status": target },
          { "virtualAccount.status": target },
        ],
      });
    }
  }

  const filter = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
  const [rows, total] = await Promise.all([
    User.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .select("_id fullName email phone status virtualAccount virtualAccountConsent virtualAccountsByProvider createdAt")
      .lean(),
    User.countDocuments(filter).maxTimeMS(8000),
  ]);

  const items = rows.map((u) => {
    const ps = getProviderAccountRecord(u, "PAYSTACK");
    const sw = getProviderAccountRecord(u, "SECUREWAVENG");
    return {
      customerId: String(u._id),
      fullName: u.fullName || "",
      email: u.email || "",
      phone: u.phone || "",
      accountStatus: u.status || "ACTIVE",
      consentRecorded: hasDocumentedCustomerConsent(u),
      paystack: {
        hasAccount: hasActiveProviderAccount(u, "PAYSTACK"),
        accountNumber: ps?.accountNumber || null,
        accountName: ps?.accountName || null,
        bankName: ps?.bankName || (ps?.accountNumber ? "Wema Bank" : null),
        status: normalizeDisplayStatus(ps),
        failureReason: ps?.failureReason || null,
        updatedAt: ps?.updatedAt || null,
      },
      securewave: {
        hasAccount: hasActiveProviderAccount(u, "SECUREWAVENG"),
        accountNumber: sw?.accountNumber || null,
        accountName: sw?.accountName || null,
        bankName: sw?.bankName || null,
        status: normalizeDisplayStatus(sw),
        failureReason: sw?.failureReason || null,
        updatedAt: sw?.updatedAt || null,
      },
    };
  });

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages: Math.ceil(total / safeLimit),
    },
  };
}

const GRANULAR_STATUSES = [
  "PENDING",
  "PROCESSING",
  "FAILED",
  "KYC_REQUIRED",
  "CONSENT_REQUIRED",
  "IDENTITY_VERIFICATION_REQUIRED",
  "MISSING_CUSTOMER_INFORMATION",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_LIMIT_REACHED",
];

function normalizeDisplayStatus(rec) {
  if (!rec) return "NOT_CREATED";
  if (TEN_DIGIT_RE.test(String(rec.accountNumber || "").trim())) return "ACTIVE";
  const st = String(rec.status || "NOT_CREATED").toUpperCase();
  if (st === "KYC_REQUIRED") {
    const reason = String(rec.failureReason || "");
    if (/consent/i.test(reason)) return "CONSENT_REQUIRED";
    if (/phone|email|complete customer name/i.test(reason)) return "MISSING_CUSTOMER_INFORMATION";
    return "IDENTITY_VERIFICATION_REQUIRED";
  }
  if (st === "PENDING") return "PROCESSING";
  return st;
}

async function recordCustomerVirtualAccountConsent({ userId, source = "IN_APP_PROMPT" }) {
  const now = new Date();
  await User.updateOne(
    { _id: userId },
    {
      $set: {
        "virtualAccount.consentRecordedAt": now,
        virtualAccountConsent: {
          accepted: true,
          acceptedAt: now,
          source: String(source || "IN_APP_PROMPT").slice(0, 40),
          version: "v1",
        },
      },
    }
  );
  // Immediately provision any missing accounts now that valid customer consent is documented
  const results = await provisionDualForCustomer({
    userId,
    providers: DUAL_PROVIDERS,
    source: "CUSTOMER_CONSENT_AUTHORIZED",
    forceRetry: true,
  });
  return { consentRecordedAt: now.toISOString(), results };
}

async function sendCustomerActionRequest({ customerId, actor, kind = "CONSENT", provider = "PAYSTACK", customMessage = "" }) {
  const user = await User.findById(customerId).select("_id fullName email phone").lean();
  if (!user) {
    throw Object.assign(new Error("Customer not found."), { statusCode: 404 });
  }
  const normalizedKind = String(kind || "CONSENT").trim().toUpperCase();
  const title =
    normalizedKind === "IDENTITY_VERIFICATION"
      ? "Complete Identity Verification for Your Virtual Account"
      : normalizedKind === "MISSING_INFO"
        ? "Complete Your Profile Details for Virtual Account"
        : "Authorize Your Instant Funding Virtual Account";
  const message =
    String(customMessage || "").trim() ||
    (normalizedKind === "IDENTITY_VERIFICATION"
      ? "Please complete your BVN / identity verification in the ServicePay app to activate your Paystack (Wema Bank) virtual account."
      : normalizedKind === "MISSING_INFO"
        ? "Please update your full name, email address, and Nigerian phone number in your ServicePay profile so your dedicated virtual account can be created."
        : "Open your ServicePay Wallet and tap 'Authorize Virtual Account' once to automatically receive your dedicated Paystack (Wema Bank) funding account.");

  await Notification.create({
    userId: user._id,
    title,
    message,
    type: "VIRTUAL_ACCOUNT_ACTION_REQUIRED",
    read: false,
    metadata: {
      kind: normalizedKind,
      provider: String(provider || "PAYSTACK").toUpperCase(),
      requestedBy: actor?._id ? String(actor._id) : null,
    },
  });

  if (actor?._id) {
    await AdminAuditLog.create({
      actorId: actor._id,
      actorRole: actor.role || "HEAD_OFFICE",
      actorName: actor.fullName || "",
      action: "VIRTUAL_ACCOUNT_GENERATION_RESULT",
      targetUserId: user._id,
      reason: `Sent ${normalizedKind} request to customer for ${provider}`,
      metadata: { operation: "VIRTUAL_ACCOUNT_ACTION_REQUEST_SENT", kind: normalizedKind, provider },
    });
  }

  return { sent: true, customerId: String(user._id), kind: normalizedKind, title };
}

async function getPaystackAllocationOverview() {
  const psAdapter = getAdapter("PAYSTACK");
  const [live, limitReachedLocal, activeLocal] = await Promise.all([
    typeof psAdapter?.checkDvaAllocationInfo === "function"
      ? psAdapter.checkDvaAllocationInfo()
      : { ok: false, error: "Allocation check unsupported." },
    User.countDocuments({
      role: "CUSTOMER",
      isDeleted: { $ne: true },
      "virtualAccountsByProvider.PAYSTACK.status": "PROVIDER_LIMIT_REACHED",
    }).maxTimeMS(6000),
    User.countDocuments({
      role: "CUSTOMER",
      isDeleted: { $ne: true },
      ...buildPaystackActiveExpr(),
    }).maxTimeMS(6000),
  ]);
  return {
    ...live,
    localActivePaystackAccounts: activeLocal,
    limitReachedCustomers: limitReachedLocal,
    increaseRequired: limitReachedLocal > 0,
  };
}

module.exports = {
  DUAL_PROVIDERS,
  GRANULAR_STATUSES,
  getDualProvisioningConfig,
  updateDualProvisioningConfig,
  provisionProviderForCustomer,
  provisionDualForCustomer,
  queueDualProvisioningForCustomer,
  startBulkProvisioning,
  pauseBulkProvisioning,
  resumeBulkProvisioning,
  getBulkProvisioningStatus,
  getDualVirtualAccountStats,
  listDualVirtualAccountCustomers,
  recordCustomerVirtualAccountConsent,
  sendCustomerActionRequest,
  getPaystackAllocationOverview,
  hasActiveProviderAccount,
  getProviderAccountRecord,
  evaluateBasicCustomerEligibility,
  hasDocumentedCustomerConsent,
  normalizeDisplayStatus,
};
