/**
 * Smart Data Provider Configuration & Routing Engine
 *
 * Defaults & Protection Rules:
 *   - Telecom Abode is ALWAYS the primary Data provider by default.
 *   - VTUGATE live customer routing is DISABLED by default (mode: SANDBOX, vtugateEnabled: false, autoFailoverEnabled: false).
 *   - Automatic selection of VTUGATE occurs ONLY when enabled + live-authorized + autoFailover ON AND one of:
 *       1. Equivalent Telecom Abode plan is unavailable before submission.
 *       2. Telecom Abode is disabled by Head Office.
 *       3. Telecom Abode has insufficient provider balance before submission.
 *       4. Telecom Abode definitively confirms a submitted transaction failed without delivery
 *          and cannot subsequently complete (definitiveNonReversibleFailure === true).
 *   - NEVER automatically fails over an ambiguous, pending, timed-out, HTTP 409, or potentially reversible failure.
 *   - Blocks unprofitable routes unless Head Office explicitly approves an exception for that plan.
 */

const AppSettings = require("../models/appSettings.model");
const { evaluateRouteProfitability, matchPlanToVtugate } = require("./vtugateDataCatalog.service");

const DEFAULT_DATA_PROVIDER_CONFIG = Object.freeze({
  primaryProvider: "TELECOM_ABODE",
  backupProvider: "VTUGATE",
  telecomAbodeEnabled: true,
  vtugateEnabled: false, // Disabled by default until Head Office activates after live verification
  autoFailoverEnabled: false, // Disabled by default
  vtugateMode: "SANDBOX", // Strict separation: SANDBOX | LIVE
  vtugateLiveApproved: false, // Explicit double-guard before live customer routing
  vtugateMerchantMode: "standard", // standard | managed_customers
  lowBalanceThresholds: {
    TELECOM_ABODE: 10000,
    VTUGATE: 10000,
  },
  planProviderOverrides: {}, // { [planCode]: "TELECOM_ABODE" | "VTUGATE" | "AUTO" }
  unprofitableExceptions: {}, // { [planCode]: true }
  autoSyncIntervalMinutes: 60,
  updatedAt: null,
  updatedBy: null,
});

const sanitizeDataProviderConfig = (raw = {}) => {
  const src = raw && typeof raw === "object" ? raw : {};
  const primary = String(src.primaryProvider || DEFAULT_DATA_PROVIDER_CONFIG.primaryProvider).toUpperCase();
  const backup = String(src.backupProvider || DEFAULT_DATA_PROVIDER_CONFIG.backupProvider).toUpperCase();
  const vtugateMode = String(src.vtugateMode || "SANDBOX").toUpperCase() === "LIVE" ? "LIVE" : "SANDBOX";
  const merchantMode = String(src.vtugateMerchantMode || "standard").toLowerCase() === "managed_customers"
    ? "managed_customers"
    : "standard";

  return {
    primaryProvider: ["TELECOM_ABODE", "VTUGATE"].includes(primary) ? primary : "TELECOM_ABODE",
    backupProvider: ["TELECOM_ABODE", "VTUGATE", "NONE"].includes(backup) ? backup : "VTUGATE",
    telecomAbodeEnabled: src.telecomAbodeEnabled !== false,
    vtugateEnabled: src.vtugateEnabled === true,
    autoFailoverEnabled: src.autoFailoverEnabled === true,
    vtugateMode,
    vtugateLiveApproved: src.vtugateLiveApproved === true,
    vtugateMerchantMode: merchantMode,
    lowBalanceThresholds: {
      TELECOM_ABODE: Number.isFinite(Number(src.lowBalanceThresholds?.TELECOM_ABODE))
        ? Math.max(0, Number(src.lowBalanceThresholds.TELECOM_ABODE))
        : 10000,
      VTUGATE: Number.isFinite(Number(src.lowBalanceThresholds?.VTUGATE))
        ? Math.max(0, Number(src.lowBalanceThresholds.VTUGATE))
        : 10000,
    },
    planProviderOverrides: src.planProviderOverrides && typeof src.planProviderOverrides === "object"
      ? { ...src.planProviderOverrides }
      : {},
    unprofitableExceptions: src.unprofitableExceptions && typeof src.unprofitableExceptions === "object"
      ? { ...src.unprofitableExceptions }
      : {},
    autoSyncIntervalMinutes: Math.max(15, Math.min(1440, Number(src.autoSyncIntervalMinutes || 60) || 60)),
    updatedAt: src.updatedAt || null,
    updatedBy: src.updatedBy || null,
  };
};

const getDataProviderConfig = async ({ settingsModel = AppSettings } = {}) => {
  const doc = await settingsModel
    .findOne({ key: "GLOBAL_SETTINGS" })
    .select("vtugateDataConfig")
    .lean();
  return sanitizeDataProviderConfig(doc?.vtugateDataConfig);
};

const isVtugateLiveRoutingAllowed = (config) => {
  const cfg = sanitizeDataProviderConfig(config);
  return cfg.vtugateEnabled === true &&
    cfg.vtugateMode === "LIVE" &&
    cfg.vtugateLiveApproved === true &&
    Boolean(String(process.env.VTUGATE_API_KEY || "").trim());
};

/**
 * Pure, deterministic routing decision function for pre-submission Data purchases.
 *
 * Returns:
 *   {
 *     allowed: boolean,
 *     selectedProvider: "TELECOM_ABODE" | "VTUGATE" | null,
 *     reason: string,
 *     vtugatePlan?: object,
 *     profitability?: object,
 *     failoverUsed: boolean
 *   }
 */
const selectDataProviderRoute = ({
  config,
  planCode,
  targetPlan,
  customerSellingPrice,
  abodePlanAvailable = true,
  abodeBalanceSufficient = true,
  vtugatePlans = [],
  vtugateBalanceSufficient = true,
  allowSandboxRouting = false, // True only in isolated sandbox tests
} = {}) => {
  const cfg = sanitizeDataProviderConfig(config);
  const override = String(cfg.planProviderOverrides?.[planCode] || "AUTO").toUpperCase();
  const allowLossException = cfg.unprofitableExceptions?.[planCode] === true;

  const vtugateUsable = allowSandboxRouting
    ? cfg.vtugateEnabled === true
    : isVtugateLiveRoutingAllowed(cfg);

  const canUseAbode = cfg.telecomAbodeEnabled === true &&
    abodePlanAvailable === true &&
    abodeBalanceSufficient === true;

  const evaluateVtugateCandidate = () => {
    if (!vtugateUsable) {
      return { ok: false, reason: "VTUGATE_DISABLED_OR_NOT_LIVE_APPROVED" };
    }
    if (!vtugateBalanceSufficient) {
      return { ok: false, reason: "VTUGATE_INSUFFICIENT_PROVIDER_BALANCE" };
    }
    const match = matchPlanToVtugate(targetPlan, vtugatePlans);
    if (!match.matched || !match.candidate) {
      return { ok: false, reason: match.reason || "NO_EQUIVALENT_VTUGATE_PLAN" };
    }
    const profitability = evaluateRouteProfitability({
      customerSellingPrice,
      providerCostPrice: match.candidate.costPrice,
      allowUnprofitableException: allowLossException,
    });
    if (!profitability.allowed) {
      return {
        ok: false,
        reason: profitability.reason,
        candidate: match.candidate,
        profitability,
      };
    }
    return {
      ok: true,
      candidate: match.candidate,
      profitability,
    };
  };

  // 1. Explicit per-plan Head Office override
  if (override === "VTUGATE") {
    const vCheck = evaluateVtugateCandidate();
    if (vCheck.ok) {
      return {
        allowed: true,
        selectedProvider: "VTUGATE",
        reason: "PLAN_OVERRIDE_VTUGATE",
        vtugatePlan: vCheck.candidate,
        profitability: vCheck.profitability,
        failoverUsed: false,
      };
    }
    if (cfg.autoFailoverEnabled && canUseAbode) {
      return {
        allowed: true,
        selectedProvider: "TELECOM_ABODE",
        reason: `FAILOVER_FROM_VTUGATE:${vCheck.reason}`,
        failoverUsed: true,
      };
    }
    return {
      allowed: false,
      selectedProvider: null,
      reason: vCheck.reason,
      profitability: vCheck.profitability || null,
      failoverUsed: false,
    };
  }

  if (override === "TELECOM_ABODE") {
    if (canUseAbode) {
      return {
        allowed: true,
        selectedProvider: "TELECOM_ABODE",
        reason: "PLAN_OVERRIDE_TELECOM_ABODE",
        failoverUsed: false,
      };
    }
    return {
      allowed: false,
      selectedProvider: null,
      reason: !cfg.telecomAbodeEnabled
        ? "TELECOM_ABODE_DISABLED"
        : !abodePlanAvailable
          ? "TELECOM_ABODE_PLAN_UNAVAILABLE"
          : "TELECOM_ABODE_INSUFFICIENT_BALANCE",
      failoverUsed: false,
    };
  }

  // 2. Default primary / backup routing (Telecom Abode primary by default)
  if (cfg.primaryProvider === "TELECOM_ABODE") {
    if (canUseAbode) {
      return {
        allowed: true,
        selectedProvider: "TELECOM_ABODE",
        reason: "PRIMARY_TELECOM_ABODE",
        failoverUsed: false,
      };
    }

    const abodeFailureReason = !cfg.telecomAbodeEnabled
      ? "ABODE_DISABLED"
      : !abodePlanAvailable
        ? "ABODE_PLAN_UNAVAILABLE"
        : "ABODE_INSUFFICIENT_BALANCE";

    if (cfg.autoFailoverEnabled && cfg.backupProvider === "VTUGATE") {
      const vCheck = evaluateVtugateCandidate();
      if (vCheck.ok) {
        return {
          allowed: true,
          selectedProvider: "VTUGATE",
          reason: `AUTO_FAILOVER_TO_VTUGATE:${abodeFailureReason}`,
          vtugatePlan: vCheck.candidate,
          profitability: vCheck.profitability,
          failoverUsed: true,
        };
      }
      return {
        allowed: false,
        selectedProvider: null,
        reason: `BOTH_PROVIDERS_UNAVAILABLE:${abodeFailureReason}:${vCheck.reason}`,
        profitability: vCheck.profitability || null,
        failoverUsed: false,
      };
    }

    return {
      allowed: false,
      selectedProvider: null,
      reason: abodeFailureReason,
      failoverUsed: false,
    };
  }

  // Primary = VTUGATE (only if explicitly set by Head Office)
  const vCheck = evaluateVtugateCandidate();
  if (vCheck.ok) {
    return {
      allowed: true,
      selectedProvider: "VTUGATE",
      reason: "PRIMARY_VTUGATE",
      vtugatePlan: vCheck.candidate,
      profitability: vCheck.profitability,
      failoverUsed: false,
    };
  }
  if (cfg.autoFailoverEnabled && cfg.backupProvider === "TELECOM_ABODE" && canUseAbode) {
    return {
      allowed: true,
      selectedProvider: "TELECOM_ABODE",
      reason: `AUTO_FAILOVER_TO_ABODE:${vCheck.reason}`,
      failoverUsed: true,
    };
  }
  return {
    allowed: false,
    selectedProvider: null,
    reason: vCheck.reason,
    profitability: vCheck.profitability || null,
    failoverUsed: false,
  };
};

/**
 * Post-submission failover guard:
 * ONLY permits failover from Telecom Abode to VTUGATE if Abode definitively confirmed
 * non-delivery AND the failure cannot subsequently complete.
 *
 * NEVER fails over PENDING, UNKNOWN, TIMEOUT, HTTP 409, or potentially reversible outcomes.
 */
const canFailoverAfterProviderOutcome = ({
  config,
  failedProvider,
  outcome,
  definitiveNonReversibleFailure = false,
} = {}) => {
  const cfg = sanitizeDataProviderConfig(config);
  if (!cfg.autoFailoverEnabled) {
    return { allowed: false, reason: "AUTO_FAILOVER_DISABLED" };
  }
  if (failedProvider !== "TELECOM_ABODE") {
    return { allowed: false, reason: "ONLY_PRIMARY_ABODE_FAILOVER_SUPPORTED" };
  }
  const normalizedOutcome = String(outcome || "").toUpperCase();
  if (normalizedOutcome !== "FAILED") {
    // Hard protection against double delivery on PENDING / UNKNOWN / TIMEOUT / IN_PROGRESS
    return { allowed: false, reason: `FAILOVER_BLOCKED_FOR_STATUS:${normalizedOutcome || "UNKNOWN"}` };
  }
  if (definitiveNonReversibleFailure !== true) {
    return { allowed: false, reason: "FAILOVER_BLOCKED_FAILURE_NOT_DEFINITIVE" };
  }
  return { allowed: true, reason: "DEFINITIVE_NON_REVERSIBLE_ABODE_FAILURE" };
};

module.exports = {
  DEFAULT_DATA_PROVIDER_CONFIG,
  sanitizeDataProviderConfig,
  getDataProviderConfig,
  isVtugateLiveRoutingAllowed,
  selectDataProviderRoute,
  canFailoverAfterProviderOutcome,
};
