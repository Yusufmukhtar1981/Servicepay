"use strict";

const { randomUUID } = require("node:crypto");
const User = require("../models/user.model");
const AppSettings = require("../models/appSettings.model");
const AdminAuditLog = require("../models/adminAuditLog.model");
const KycProfile = require("../models/kycProfile.model");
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
const pendingQueue = []; // in-process async queue items
let queueDraining = false;

const bulkState = {
  running: false,
  paused: false,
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
  skippedBoth: 0,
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
      status: "KYC_REQUIRED",
      reason: "Complete customer name, email, and Nigerian phone number are required before virtual account generation.",
    };
  }
  return { eligible: true, permanent: false, status: "ELIGIBLE", reason: null };
}

function isPermanentKycFailure(error) {
  const code = String(error?.code || "").toUpperCase();
  const msg = String(error?.message || "");
  return (
    code === "COMPLIANCE_REQUIREMENT_UNMET" ||
    code === "PAYSTACK_VALIDATION_REQUIRED" ||
    /bvn|nin|kyc|identity verification|phone number|email|first.?name|last.?name|validation required/i.test(msg)
  );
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
      if (eligibility.status === "KYC_REQUIRED") {
        await markProviderStatus(user._id, providerId, {
          status: "KYC_REQUIRED",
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

    // Respect permanent KYC stop unless manually retried or profile corrected
    if (!forceRetry && currentStatus === "KYC_REQUIRED") {
      return {
        provider: providerId,
        outcome: "KYC_REQUIRED",
        reason: currentRec.failureReason || "Verification required before provisioning.",
      };
    }

    // Respect retry backoff and retry limit for automatic runs
    if (!forceRetry && source !== "MANUAL_ADMIN") {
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

    if (source !== "MANUAL_ADMIN" && isCircuitOpen(providerId)) {
      return {
        provider: providerId,
        outcome: "CIRCUIT_OPEN",
        reason: `${providerId} circuit breaker is temporarily open.`,
      };
    }

    const { firstName, lastName, email, phoneNumber } = parseCustomerIdentity(user);

    // Reconcile with provider FIRST before creating (prevents duplicates on pending/retry)
    if (typeof adapter.checkAccountStatus === "function" && readiness.timeoutLookupSupported) {
      await waitForRateLimit(providerId);
      const lookup = await adapter.checkAccountStatus({
        email,
        providerCustomerId: currentRec.providerCustomerId || null,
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
            metadata: { provider: providerId, source, outcome: "RECONCILED_EXISTING" },
          });
        }
        return { provider: providerId, outcome: "RECONCILED_EXISTING", account: saved };
      }
    }

    // Mark PENDING atomically before outbound provider call
    await markProviderStatus(user._id, providerId, {
      status: "PENDING",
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
          metadata: { provider: providerId, source, outcome: "CREATED" },
        });
      }

      return { provider: providerId, outcome: "CREATED", account: saved };
    } catch (error) {
      const classified = classifyProviderFailure(error);
      safeLogProviderFailure("dual_va.provision_failed", providerId, error, {
        userId: String(user._id),
        source,
      });

      const kycFailure = isPermanentKycFailure(error);
      const nextStatus = kycFailure ? "KYC_REQUIRED" : "FAILED";
      const backoffMs = Math.min(30 * 60 * 1000, 30 * 1000 * Math.pow(2, Math.max(0, attempts)));
      const nextRetryAt = kycFailure ? null : new Date(Date.now() + backoffMs);

      if (!kycFailure) {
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
        attempts: attempts + 1,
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

async function drainAsyncQueue() {
  if (queueDraining) return;
  queueDraining = true;
  try {
    while (pendingQueue.length > 0) {
      const task = pendingQueue.shift();
      try {
        await provisionProviderForCustomer(task);
      } catch (err) {
        console.error("[dual-va] async task error:", sanitizeErrorText(err?.message));
      }
    }
  } finally {
    queueDraining = false;
  }
}

/**
 * Non-blocking hook for new customer registration and customer dashboard refresh.
 * Never delays registration, login, or dashboard load.
 */
function queueDualProvisioningForCustomer(userId, { source = "REGISTRATION", providers = null } = {}) {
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
        if (now - lastQueued < 45 * 1000) continue;
        autoQueueThrottle.set(key, now);
        if (autoQueueThrottle.size > 5000) {
          const oldest = autoQueueThrottle.keys().next().value;
          autoQueueThrottle.delete(oldest);
        }
        pendingQueue.push({ userId: String(userId), provider, source });
      }
      drainAsyncQueue();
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
  const query = {
    role: "CUSTOMER",
    status: "ACTIVE",
    isDeleted: { $ne: true },
    deletedAt: null,
  };
  if (bulkState.cursorId) {
    query._id = { $gt: bulkState.cursorId };
  }

  const batch = await User.find(query)
    .sort({ _id: 1 })
    .limit(batchSize)
    .select("_id fullName email phone role status virtualAccount virtualAccountsByProvider")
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

    if (hasPs && hasSw) {
      bulkState.skippedBoth += 1;
      continue;
    }

    const needed = [];
    if (!hasPs && cfg.autoPaystackEnabled) needed.push("PAYSTACK");
    if (!hasSw && cfg.autoSecureWaveEnabled) needed.push("SECUREWAVENG");
    if (needed.length === 0) continue;

    const res = await provisionDualForCustomer({
      userId: customer._id,
      providers: needed,
      source: "BULK_EXISTING",
    });

    for (const [prov, out] of Object.entries(res)) {
      if (out.outcome === "CREATED" || out.outcome === "RECONCILED_EXISTING") {
        if (prov === "PAYSTACK") bulkState.provisionedPaystack += 1;
        if (prov === "SECUREWAVENG") bulkState.provisionedSecureWave += 1;
      } else if (out.outcome === "KYC_REQUIRED") {
        bulkState.kycRequired += 1;
      } else if (out.outcome === "FAILED") {
        bulkState.failed += 1;
        bulkState.recentErrors.unshift({
          customerId: String(customer._id),
          provider: prov,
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

async function startBulkProvisioning({ actor, batchSize, reason = "" }) {
  const cfg = await updateDualProvisioningConfig({
    actor,
    patch: {
      bulkProvisioningEnabled: true,
      bulkPaused: false,
      ...(batchSize !== undefined ? { batchSize } : {}),
    },
    reason: reason || "Started existing-customer dual virtual account bulk provisioning",
  });
  if (bulkState.timer) clearTimeout(bulkState.timer);
  Object.assign(bulkState, {
    running: true,
    paused: false,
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
    skippedBoth: 0,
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
    startedAt: bulkState.startedAt,
    updatedAt: bulkState.updatedAt,
    finishedAt: bulkState.finishedAt,
    actorName: bulkState.actorName,
    batchSize: bulkState.batchSize,
    processed: bulkState.processed,
    provisionedPaystack: bulkState.provisionedPaystack,
    provisionedSecureWave: bulkState.provisionedSecureWave,
    skippedBoth: bulkState.skippedBoth,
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
    kycRequiredCount,
    dualConfig,
  ] = await Promise.all([
    User.countDocuments(base).maxTimeMS(8000),
    User.countDocuments({ ...base, ...psActive }).maxTimeMS(8000),
    User.countDocuments({ ...base, ...swActive }).maxTimeMS(8000),
    User.countDocuments({ ...base, $and: [psActive, swActive] }).maxTimeMS(8000),
    User.countDocuments({
      ...base,
      $or: [
        { "virtualAccountsByProvider.PAYSTACK.status": "PENDING" },
        { "virtualAccountsByProvider.SECUREWAVENG.status": "PENDING" },
        { "virtualAccount.status": "PENDING" },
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
    failedCount,
    kycRequiredCount,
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
    else if (["PENDING", "FAILED", "KYC_REQUIRED"].includes(stat)) {
      andClauses.push({ "virtualAccountsByProvider.PAYSTACK.status": stat });
    }
  } else if (prov === "SECUREWAVENG") {
    if (stat === "MISSING") andClauses.push({ $nor: [swActive] });
    else if (stat === "ACTIVE") andClauses.push(swActive);
    else if (["PENDING", "FAILED", "KYC_REQUIRED"].includes(stat)) {
      andClauses.push({
        $or: [
          { "virtualAccountsByProvider.SECUREWAVENG.status": stat },
          { "virtualAccount.status": stat },
        ],
      });
    }
  } else if (stat !== "ALL") {
    if (stat === "MISSING") {
      andClauses.push({ $or: [{ $nor: [psActive] }, { $nor: [swActive] }] });
    } else if (stat === "ACTIVE") {
      andClauses.push({ $or: [psActive, swActive] });
    } else if (["PENDING", "FAILED", "KYC_REQUIRED"].includes(stat)) {
      andClauses.push({
        $or: [
          { "virtualAccountsByProvider.PAYSTACK.status": stat },
          { "virtualAccountsByProvider.SECUREWAVENG.status": stat },
          { "virtualAccount.status": stat },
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
      .select("_id fullName email phone status virtualAccount virtualAccountsByProvider createdAt")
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
      paystack: {
        hasAccount: hasActiveProviderAccount(u, "PAYSTACK"),
        accountNumber: ps?.accountNumber || null,
        accountName: ps?.accountName || null,
        bankName: ps?.bankName || (ps?.accountNumber ? "Wema Bank" : null),
        status: ps?.status || (ps?.accountNumber ? "ACTIVE" : "NOT_CREATED"),
        failureReason: ps?.failureReason || null,
        updatedAt: ps?.updatedAt || null,
      },
      securewave: {
        hasAccount: hasActiveProviderAccount(u, "SECUREWAVENG"),
        accountNumber: sw?.accountNumber || null,
        accountName: sw?.accountName || null,
        bankName: sw?.bankName || null,
        status: sw?.status || (sw?.accountNumber ? "ACTIVE" : "NOT_CREATED"),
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

module.exports = {
  DUAL_PROVIDERS,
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
  hasActiveProviderAccount,
  getProviderAccountRecord,
  evaluateBasicCustomerEligibility,
};
