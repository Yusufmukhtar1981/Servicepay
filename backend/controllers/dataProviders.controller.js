/**
 * Head Office Admin Controller — Fintech Control Center > Data Providers
 *
 * Manages Telecom Abode (primary) and VTUGATE (secondary/backup) Data providers:
 *   - Overview: provider cards, wallet balances, connection status, success rate,
 *     average processing time, low-balance alerts, rate-limit status, audit logs.
 *   - Config mutations: Enable/Disable, Primary/Backup, Automatic Failover ON/OFF,
 *     Sandbox/Live mode (with strict separation), low-balance thresholds, per-plan
 *     provider override, unprofitable-route exception approval.
 *   - Manual Sync Now & Test Connection.
 *   - Plan comparison table (Abode cost, VTUGATE cost, customer/merchant selling prices,
 *     profit per plan, availability, individual provider selection).
 *   - Transaction list & manual requery with provider references.
 *
 * Never exposes API keys or secrets in any response or audit log.
 */

const AppSettings = require("../models/appSettings.model");
const Transaction = require("../models/transaction.model");
const DataPriceOverride = require("../models/dataPriceOverride.model");
const AdminAuditLog = require("../models/adminAuditLog.model");
const telecomAbode = require("../services/telecomAbode.service");
const { getCatalog: getAbodeCatalog } = require("../services/telecomAbodeDataCatalog.service");
const BusinessPricing = require("../services/businessNetwork.pricing");
const vtugateClient = require("../services/vtugate.service");
const { sharedLimiter } = require("../services/vtugateRateLimiter.service");
const {
  syncVtugateDataPlans,
  getStoredVtugateCatalog,
  matchPlanToVtugate,
  evaluateRouteProfitability,
} = require("../services/vtugateDataCatalog.service");
const {
  getDataProviderConfig,
  sanitizeDataProviderConfig,
  isVtugateLiveRoutingAllowed,
  normalizePlanRoutingOption,
  selectDataProviderRoute,
} = require("../services/dataProviderRouter.service");
const { requeryVtugateTransaction } = require("../services/vtugateDataSettlement.service");

const actorId = (req) => req.user?._id || req.user?.id || null;

const writeAuditLog = async (req, action, metadata = {}, reasonText = "") => {
  try {
    const id = actorId(req);
    if (!id) return;
    await AdminAuditLog.create({
      actorId: id,
      actorRole: String(req.user?.role || req.staffAccess?.roleName || "HEAD_OFFICE").toUpperCase(),
      actorName: String(req.user?.name || req.user?.email || "Head Office"),
      action: String(action || "UPDATE_DATA_PROVIDER_CONFIG").toUpperCase(),
      reason: String(reasonText || `Head Office Data Providers action: ${action}`).slice(0, 480),
      metadata: {
        module: "DATA_PROVIDERS",
        adminEmail: req.user?.email || "",
        ipAddress: req.ip || "",
        ...metadata,
      },
    });
  } catch (err) {
    console.warn("DATA_PROVIDERS_AUDIT_LOG_WARNING:", err?.message || "audit skipped");
  }
};

const computeProviderMetrics = async (providerName) => {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const rows = await Transaction.find({
    serviceType: "DATA",
    provider: providerName,
    createdAt: { $gte: since },
  })
    .select("status createdAt updatedAt providerResponse.latencyMs")
    .sort({ createdAt: -1 })
    .limit(500)
    .lean();

  const total = rows.length;
  let success = 0;
  let failed = 0;
  let pending = 0;
  let latencySum = 0;
  let latencyCount = 0;

  for (const r of rows) {
    const st = String(r.status || "").toUpperCase();
    if (st === "SUCCESS") success += 1;
    else if (st === "FAILED" || st === "REVERSED") failed += 1;
    else pending += 1;

    const explicitLatency = Number(r.providerResponse?.latencyMs);
    if (Number.isFinite(explicitLatency) && explicitLatency > 0) {
      latencySum += explicitLatency;
      latencyCount += 1;
    } else if (r.createdAt && r.updatedAt) {
      const diff = new Date(r.updatedAt).getTime() - new Date(r.createdAt).getTime();
      if (diff > 0 && diff < 300_000) {
        latencySum += diff;
        latencyCount += 1;
      }
    }
  }

  const settled = success + failed;
  const successRate = settled > 0 ? Number(((success / settled) * 100).toFixed(2)) : null;
  const avgProcessingTimeMs = latencyCount > 0 ? Math.round(latencySum / latencyCount) : null;

  return {
    total30d: total,
    success30d: success,
    failed30d: failed,
    pending30d: pending,
    successRate,
    avgProcessingTimeMs,
  };
};

// Last known good balance snapshots per provider+mode so API failures show either
// the last known balance explicitly marked STALE or "UNAVAILABLE" (never a fake ₦0).
const lastKnownBalances = new Map();

const recordKnownBalance = (key, snapshot) => {
  if (snapshot && snapshot.balance !== null && Number.isFinite(Number(snapshot.balance))) {
    lastKnownBalances.set(key, {
      balance: Number(snapshot.balance),
      updatedAt: snapshot.updatedAt || new Date().toISOString(),
      businessName: snapshot.businessName || "",
      accountStatus: snapshot.accountStatus || "",
      kycStatus: snapshot.kycStatus || "",
      accountName: snapshot.accountName || "",
      accountType: snapshot.accountType || "",
    });
  }
};

const safeFetchAbodeBalance = async ({ bypassCache = false } = {}) => {
  const configured = Boolean(String(process.env.TELECOM_ABODE_API_KEY || "").trim());
  const cacheKey = "TELECOM_ABODE:LIVE";
  if (!configured) {
    return {
      connected: false,
      balance: null,
      balanceStatus: "UNAVAILABLE",
      balanceStale: false,
      balanceUpdatedAt: null,
      accountName: "",
      accountType: "",
      mode: "LIVE",
      error: "Telecom Abode API key not configured.",
    };
  }
  try {
    const res = await telecomAbode.getAccountBalance({ bypassCache });
    const updatedAt = res.updatedAt || new Date().toISOString();
    recordKnownBalance(cacheKey, {
      balance: res.balance,
      updatedAt,
      accountName: res.accountName,
      accountType: res.accountType,
    });
    return {
      connected: true,
      balance: res.balance,
      balanceStatus: "AVAILABLE",
      balanceStale: false,
      balanceUpdatedAt: updatedAt,
      accountName: res.accountName || "",
      accountType: res.accountType || "",
      latencyMs: res.latencyMs ?? null,
      cached: res.cached === true,
      mode: "LIVE",
      error: null,
    };
  } catch (err) {
    const prev = lastKnownBalances.get(cacheKey);
    const errMsg = String(err?.message || "Telecom Abode balance check failed.").slice(0, 180);
    if (prev) {
      return {
        connected: false,
        balance: prev.balance,
        balanceStatus: "STALE",
        balanceStale: true,
        balanceUpdatedAt: prev.updatedAt,
        accountName: prev.accountName || "",
        accountType: prev.accountType || "",
        mode: "LIVE",
        error: errMsg,
      };
    }
    return {
      connected: false,
      balance: null,
      balanceStatus: "UNAVAILABLE",
      balanceStale: false,
      balanceUpdatedAt: null,
      accountName: "",
      accountType: "",
      mode: "LIVE",
      error: errMsg,
    };
  }
};

const safeFetchVtugateBalance = async (mode, { bypassCache = false } = {}) => {
  const creds = vtugateClient.getApiKeyForMode(mode);
  const cacheKey = `VTUGATE:${creds.mode}`;
  if (!creds.configured) {
    return {
      connected: false,
      balance: null,
      balanceStatus: "UNAVAILABLE",
      balanceStale: false,
      balanceUpdatedAt: null,
      mode: creds.mode,
      businessName: "",
      accountStatus: "",
      kycStatus: "",
      error: `${creds.mode} API key is not configured.`,
    };
  }
  try {
    const res = await vtugateClient.getAccountDetails({ mode: creds.mode, bypassCache });
    const hasNumericBalance = res.walletBalance !== null && Number.isFinite(Number(res.walletBalance));
    const updatedAt = new Date().toISOString();
    if (hasNumericBalance) {
      recordKnownBalance(cacheKey, {
        balance: Number(res.walletBalance),
        updatedAt,
        businessName: res.businessName,
        accountStatus: res.accountStatus,
        kycStatus: res.kycStatus,
      });
    }
    return {
      connected: true,
      balance: hasNumericBalance ? Number(res.walletBalance) : null,
      balanceStatus: hasNumericBalance ? "AVAILABLE" : "UNAVAILABLE",
      balanceStale: false,
      balanceUpdatedAt: hasNumericBalance ? updatedAt : null,
      mode: res.mode,
      businessName: res.businessName,
      accountStatus: res.accountStatus,
      kycStatus: res.kycStatus,
      merchantMode: res.merchantMode,
      latencyMs: res.latencyMs,
      cached: res.cached,
      error: hasNumericBalance ? null : "VTUGATE did not return a numeric wallet balance.",
    };
  } catch (err) {
    const prev = lastKnownBalances.get(cacheKey);
    const errMsg = String(err?.message || "VTUGATE connection failed.").slice(0, 180);
    if (prev) {
      return {
        connected: false,
        balance: prev.balance,
        balanceStatus: "STALE",
        balanceStale: true,
        balanceUpdatedAt: prev.updatedAt,
        mode: creds.mode,
        businessName: prev.businessName || "",
        accountStatus: prev.accountStatus || "",
        kycStatus: prev.kycStatus || "",
        error: errMsg,
      };
    }
    return {
      connected: false,
      balance: null,
      balanceStatus: "UNAVAILABLE",
      balanceStale: false,
      balanceUpdatedAt: null,
      mode: creds.mode,
      businessName: "",
      accountStatus: "",
      kycStatus: "",
      error: errMsg,
    };
  }
};

/**
 * GET /api/admin/data-providers/overview
 */
exports.getOverview = async (_req, res) => {
  try {
    const config = await getDataProviderConfig();
    const [
      abodeMetrics,
      vtugateMetrics,
      abodeStatus,
      vtugateLiveStatus,
      vtugateSandboxStatus,
      vtugateCatalog,
      auditLogs,
    ] = await Promise.all([
      computeProviderMetrics("TELECOM_ABODE"),
      computeProviderMetrics("VTUGATE"),
      safeFetchAbodeBalance(),
      safeFetchVtugateBalance("LIVE"),
      safeFetchVtugateBalance("SANDBOX"),
      getStoredVtugateCatalog({ mode: config.vtugateMode }),
      AdminAuditLog.find({ "metadata.module": "DATA_PROVIDERS" })
        .sort({ createdAt: -1 })
        .limit(25)
        .lean()
        .catch(() => []),
    ]);

    const vtugateActiveStatus = config.vtugateMode === "LIVE" ? vtugateLiveStatus : vtugateSandboxStatus;
    const vtugateAvailableCount = (vtugateCatalog.plans || []).filter((p) => p.available !== false).length;
    const vtugateUnavailableCount = (vtugateCatalog.plans || []).length - vtugateAvailableCount;

    const abodeLowBalance = abodeStatus.balance !== null &&
      abodeStatus.balance < config.lowBalanceThresholds.TELECOM_ABODE;
    const vtugateLiveLowBalance = vtugateLiveStatus.balance !== null &&
      vtugateLiveStatus.balance < config.lowBalanceThresholds.VTUGATE;

    const alerts = [];
    if (abodeStatus.balanceStatus === "UNAVAILABLE") {
      alerts.push({
        provider: "TELECOM_ABODE",
        severity: "WARNING",
        code: "BALANCE_UNAVAILABLE",
        message: `Telecom Abode LIVE balance is currently unavailable (${abodeStatus.error || "check provider connection"}).`,
      });
    } else if (abodeStatus.balanceStale) {
      alerts.push({
        provider: "TELECOM_ABODE",
        severity: "WARNING",
        code: "BALANCE_STALE",
        message: `Telecom Abode LIVE balance refresh failed; showing last known balance (₦${abodeStatus.balance}).`,
      });
    }
    if (abodeLowBalance) {
      alerts.push({
        provider: "TELECOM_ABODE",
        severity: "WARNING",
        code: "LOW_PROVIDER_BALANCE",
        message: `Telecom Abode LIVE balance (₦${abodeStatus.balance}) is below threshold (₦${config.lowBalanceThresholds.TELECOM_ABODE}).`,
      });
    }
    if (vtugateLiveLowBalance) {
      alerts.push({
        provider: "VTUGATE",
        severity: config.vtugateMode === "LIVE" ? "WARNING" : "INFO",
        code: "LOW_PROVIDER_BALANCE",
        message: `VTUGATE LIVE balance (₦${vtugateLiveStatus.balance}) is below threshold (₦${config.lowBalanceThresholds.VTUGATE}).`,
      });
    }

    return res.json({
      success: true,
      data: {
        config,
        vtugateLiveRoutingActive: isVtugateLiveRoutingAllowed(config),
        alerts,
        rateLimit: sharedLimiter.getWindowStats(`VTUGATE:${config.vtugateMode}`),
        providers: [
          {
            provider: "TELECOM_ABODE",
            displayName: "Telecom Abode",
            role: config.primaryProvider === "TELECOM_ABODE" ? "PRIMARY" : "BACKUP",
            enabled: config.telecomAbodeEnabled,
            mode: "LIVE",
            credentialsConfigured: Boolean(String(process.env.TELECOM_ABODE_API_KEY || "").trim()),
            connected: abodeStatus.connected,
            connectionError: abodeStatus.error,
            accountName: abodeStatus.accountName,
            accountType: abodeStatus.accountType,
            walletBalance: abodeStatus.balance,
            liveBalance: abodeStatus.balance,
            balanceStatus: abodeStatus.balanceStatus,
            balanceStale: abodeStatus.balanceStale,
            balanceUpdatedAt: abodeStatus.balanceUpdatedAt,
            lowBalanceThreshold: config.lowBalanceThresholds.TELECOM_ABODE,
            isLowBalance: abodeLowBalance,
            metrics: abodeMetrics,
          },
          {
            provider: "VTUGATE",
            displayName: "VTUGATE",
            role: config.primaryProvider === "VTUGATE" ? "PRIMARY" : "BACKUP",
            enabled: config.vtugateEnabled,
            liveRoutingAllowed: isVtugateLiveRoutingAllowed(config),
            mode: config.vtugateMode,
            merchantMode: config.vtugateMerchantMode,
            sandboxKeyConfigured: vtugateClient.getApiKeyForMode("SANDBOX").configured,
            liveKeyConfigured: vtugateClient.getApiKeyForMode("LIVE").configured,
            connected: vtugateActiveStatus.connected,
            connectionError: vtugateActiveStatus.error,
            businessName: vtugateLiveStatus.businessName || vtugateSandboxStatus.businessName,
            accountStatus: vtugateLiveStatus.accountStatus || vtugateSandboxStatus.accountStatus,
            kycStatus: vtugateLiveStatus.kycStatus || vtugateSandboxStatus.kycStatus,
            // Active-mode balance + strictly separated LIVE and SANDBOX balances
            walletBalance: vtugateActiveStatus.balance,
            balanceStatus: vtugateActiveStatus.balanceStatus,
            balanceStale: vtugateActiveStatus.balanceStale,
            balanceUpdatedAt: vtugateActiveStatus.balanceUpdatedAt,
            liveConnected: vtugateLiveStatus.connected,
            liveConnectionError: vtugateLiveStatus.error,
            liveBalance: vtugateLiveStatus.balance,
            liveBalanceStatus: vtugateLiveStatus.balanceStatus,
            liveBalanceStale: vtugateLiveStatus.balanceStale,
            liveBalanceUpdatedAt: vtugateLiveStatus.balanceUpdatedAt,
            liveKycStatus: vtugateLiveStatus.kycStatus,
            sandboxConnected: vtugateSandboxStatus.connected,
            sandboxConnectionError: vtugateSandboxStatus.error,
            sandboxBalance: vtugateSandboxStatus.balance,
            sandboxBalanceStatus: vtugateSandboxStatus.balanceStatus,
            sandboxBalanceStale: vtugateSandboxStatus.balanceStale,
            sandboxBalanceUpdatedAt: vtugateSandboxStatus.balanceUpdatedAt,
            lowBalanceThreshold: config.lowBalanceThresholds.VTUGATE,
            isLowBalance: vtugateLiveLowBalance,
            lastSyncedAt: vtugateCatalog.lastSyncedAt,
            availablePlansCount: vtugateAvailableCount,
            unavailablePlansCount: vtugateUnavailableCount,
            countsByNetwork: vtugateCatalog.countsByNetwork,
            metrics: vtugateMetrics,
          },
        ],
        auditLogs,
      },
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      code: "DATA_PROVIDERS_OVERVIEW_FAILED",
      message: String(err?.message || "Failed to load Data Providers overview."),
    });
  }
};

/**
 * POST /api/admin/data-providers/refresh-balance
 * Manual cache-bypassing balance refresh for Telecom Abode and/or VTUGATE (LIVE & SANDBOX).
 */
exports.refreshBalance = async (req, res) => {
  try {
    const provider = String(req.body?.provider || "ALL").toUpperCase();
    const mode = String(req.body?.mode || "ALL").toUpperCase();
    const results = {};

    if (provider === "TELECOM_ABODE" || provider === "ALL") {
      results.TELECOM_ABODE = await safeFetchAbodeBalance({ bypassCache: true });
    }
    if (provider === "VTUGATE" || provider === "ALL") {
      if (mode === "LIVE" || mode === "ALL") {
        results.VTUGATE_LIVE = await safeFetchVtugateBalance("LIVE", { bypassCache: true });
      }
      if (mode === "SANDBOX" || mode === "ALL") {
        results.VTUGATE_SANDBOX = await safeFetchVtugateBalance("SANDBOX", { bypassCache: true });
      }
    }

    await writeAuditLog(req, "DATA_PROVIDER_BALANCE_REFRESH", {
      provider,
      mode,
      outcomes: Object.fromEntries(
        Object.entries(results).map(([k, v]) => [
          k,
          { connected: v.connected, balanceStatus: v.balanceStatus, balanceUpdatedAt: v.balanceUpdatedAt },
        ]),
      ),
    });

    return res.json({
      success: true,
      message: "Provider balance refresh completed.",
      data: results,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      code: "DATA_PROVIDER_BALANCE_REFRESH_FAILED",
      message: String(err?.message || "Failed to refresh provider balance."),
    });
  }
};

/**
 * PATCH /api/admin/data-providers/config
 */
exports.updateConfig = async (req, res) => {
  try {
    const current = await getDataProviderConfig();
    const body = req.body || {};

    const next = sanitizeDataProviderConfig({
      ...current,
      ...(body.primaryProvider !== undefined ? { primaryProvider: body.primaryProvider } : {}),
      ...(body.backupProvider !== undefined ? { backupProvider: body.backupProvider } : {}),
      ...(body.telecomAbodeEnabled !== undefined ? { telecomAbodeEnabled: Boolean(body.telecomAbodeEnabled) } : {}),
      ...(body.vtugateEnabled !== undefined ? { vtugateEnabled: Boolean(body.vtugateEnabled) } : {}),
      ...(body.autoFailoverEnabled !== undefined ? { autoFailoverEnabled: Boolean(body.autoFailoverEnabled) } : {}),
      ...(body.vtugateMode !== undefined ? { vtugateMode: body.vtugateMode } : {}),
      ...(body.vtugateLiveApproved !== undefined ? { vtugateLiveApproved: Boolean(body.vtugateLiveApproved) } : {}),
      ...(body.vtugateMerchantMode !== undefined ? { vtugateMerchantMode: body.vtugateMerchantMode } : {}),
      ...(body.lowBalanceThresholds !== undefined
        ? {
            lowBalanceThresholds: {
              ...current.lowBalanceThresholds,
              ...body.lowBalanceThresholds,
            },
          }
        : {}),
      ...(body.autoSyncIntervalMinutes !== undefined
        ? { autoSyncIntervalMinutes: Number(body.autoSyncIntervalMinutes) }
        : {}),
      updatedAt: new Date().toISOString(),
      updatedBy: String(actorId(req) || ""),
    });

    // Individual plan provider selection (DEFAULT | TELECOM_ABODE | VTUGATE | CHEAPEST)
    let auditAction = "UPDATE_DATA_PROVIDER_CONFIG";
    const routingChanges = [];

    if (body.planOverride && typeof body.planOverride === "object") {
      const planCode = String(body.planOverride.planCode || "").trim();
      const rawProv = String(body.planOverride.provider || "DEFAULT").trim().toUpperCase();
      if (planCode && ["DEFAULT", "AUTO", "TELECOM_ABODE", "VTUGATE", "CHEAPEST", "AUTO_CHEAPEST"].includes(rawProv)) {
        const normalized = normalizePlanRoutingOption(rawProv);
        const previous = normalizePlanRoutingOption(next.planProviderOverrides[planCode]);
        if (normalized === "DEFAULT") delete next.planProviderOverrides[planCode];
        else next.planProviderOverrides[planCode] = normalized;
        routingChanges.push({ planCode, previous, next: normalized });
        auditAction = "UPDATE_PLAN_PROVIDER_ROUTING";
      }
    }

    // Bulk plan provider selection
    if (body.bulkPlanOverrides && typeof body.bulkPlanOverrides === "object") {
      const planCodes = Array.isArray(body.bulkPlanOverrides.planCodes)
        ? body.bulkPlanOverrides.planCodes.map((c) => String(c || "").trim()).filter(Boolean)
        : [];
      const rawProv = String(body.bulkPlanOverrides.provider || "DEFAULT").trim().toUpperCase();
      if (planCodes.length > 0 && ["DEFAULT", "AUTO", "TELECOM_ABODE", "VTUGATE", "CHEAPEST", "AUTO_CHEAPEST"].includes(rawProv)) {
        const normalized = normalizePlanRoutingOption(rawProv);
        for (const planCode of planCodes) {
          const previous = normalizePlanRoutingOption(next.planProviderOverrides[planCode]);
          if (normalized === "DEFAULT") delete next.planProviderOverrides[planCode];
          else next.planProviderOverrides[planCode] = normalized;
          routingChanges.push({ planCode, previous, next: normalized });
        }
        auditAction = "BULK_UPDATE_PLAN_PROVIDER_ROUTING";
      }
    }

    // Reset per-plan overrides back to Default Provider
    if (body.resetPlanOverrides === true) {
      for (const [planCode, prev] of Object.entries(next.planProviderOverrides)) {
        routingChanges.push({ planCode, previous: normalizePlanRoutingOption(prev), next: "DEFAULT" });
      }
      next.planProviderOverrides = {};
      auditAction = "RESET_PLAN_PROVIDER_ROUTING";
    } else if (Array.isArray(body.resetPlanOverrides)) {
      for (const rawCode of body.resetPlanOverrides) {
        const planCode = String(rawCode || "").trim();
        if (planCode && next.planProviderOverrides[planCode]) {
          routingChanges.push({
            planCode,
            previous: normalizePlanRoutingOption(next.planProviderOverrides[planCode]),
            next: "DEFAULT",
          });
          delete next.planProviderOverrides[planCode];
        }
      }
      auditAction = "RESET_PLAN_PROVIDER_ROUTING";
    }

    // Explicit Head Office unprofitable route exception
    if (body.unprofitableException && typeof body.unprofitableException === "object") {
      const planCode = String(body.unprofitableException.planCode || "").trim();
      const allowed = Boolean(body.unprofitableException.allowed);
      if (planCode) {
        if (allowed) next.unprofitableExceptions[planCode] = true;
        else delete next.unprofitableExceptions[planCode];
      }
    }

    // Guardrail: never allow VTUGATE as primary unless live routing is explicitly approved & enabled
    if (next.primaryProvider === "VTUGATE" && !isVtugateLiveRoutingAllowed(next)) {
      return res.status(409).json({
        success: false,
        code: "VTUGATE_LIVE_APPROVAL_REQUIRED",
        message: "VTUGATE cannot be set as Primary until LIVE mode, live API key, and Head Office live activation approval are enabled.",
      });
    }

    await AppSettings.findOneAndUpdate(
      { key: "GLOBAL_SETTINGS" },
      { $set: { vtugateDataConfig: next } },
      { upsert: true },
    );

    await writeAuditLog(req, auditAction, {
      routingChangesCount: routingChanges.length,
      routingChanges: routingChanges.slice(0, 100),
      previous: {
        primaryProvider: current.primaryProvider,
        backupProvider: current.backupProvider,
        telecomAbodeEnabled: current.telecomAbodeEnabled,
        vtugateEnabled: current.vtugateEnabled,
        autoFailoverEnabled: current.autoFailoverEnabled,
        vtugateMode: current.vtugateMode,
        vtugateLiveApproved: current.vtugateLiveApproved,
      },
      next: {
        primaryProvider: next.primaryProvider,
        backupProvider: next.backupProvider,
        telecomAbodeEnabled: next.telecomAbodeEnabled,
        vtugateEnabled: next.vtugateEnabled,
        autoFailoverEnabled: next.autoFailoverEnabled,
        vtugateMode: next.vtugateMode,
        vtugateLiveApproved: next.vtugateLiveApproved,
      },
    });

    return res.json({
      success: true,
      message: "Data provider configuration updated.",
      data: {
        config: next,
        vtugateLiveRoutingActive: isVtugateLiveRoutingAllowed(next),
      },
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      code: "DATA_PROVIDERS_CONFIG_UPDATE_FAILED",
      message: String(err?.message || "Failed to update data provider configuration."),
    });
  }
};

/**
 * POST /api/admin/data-providers/test-connection
 */
exports.testConnection = async (req, res) => {
  try {
    const provider = String(req.body?.provider || "VTUGATE").trim().toUpperCase();
    const config = await getDataProviderConfig();
    const mode = vtugateClient.normalizeMode(req.body?.mode || config.vtugateMode);

    if (provider === "TELECOM_ABODE") {
      const result = await safeFetchAbodeBalance();
      await writeAuditLog(req, "TEST_PROVIDER_CONNECTION", {
        provider: "TELECOM_ABODE",
        connected: result.connected,
      });
      return res.json({ success: true, data: { provider: "TELECOM_ABODE", ...result } });
    }

    const result = await safeFetchVtugateBalance(mode);
    await writeAuditLog(req, "TEST_PROVIDER_CONNECTION", {
      provider: "VTUGATE",
      mode,
      connected: result.connected,
    });
    return res.json({ success: true, data: { provider: "VTUGATE", ...result } });
  } catch (err) {
    return res.status(500).json({
      success: false,
      code: "PROVIDER_CONNECTION_TEST_FAILED",
      message: String(err?.message || "Connection test failed."),
    });
  }
};

/**
 * POST /api/admin/data-providers/sync
 */
exports.syncPlans = async (req, res) => {
  try {
    const config = await getDataProviderConfig();
    const mode = vtugateClient.normalizeMode(req.body?.mode || config.vtugateMode);
    const snapshot = await syncVtugateDataPlans({ mode });

    await writeAuditLog(req, "SYNC_VTUGATE_DATA_PLANS", {
      mode,
      discoveredServicesCount: snapshot.discoveredServicesCount,
      totalPlans: snapshot.totalPlans,
      countsByNetwork: snapshot.countsByNetwork,
      errorCount: snapshot.errors.length,
    });

    return res.json({
      success: true,
      message: `Synchronized ${snapshot.totalPlans} VTUGATE data plans (${mode}).`,
      data: snapshot,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      code: "VTUGATE_SYNC_FAILED",
      message: String(err?.message || "Failed to synchronize VTUGATE plans."),
    });
  }
};

/**
 * GET /api/admin/data-providers/plans
 * Returns unified plan comparison table:
 *   - Telecom Abode plan, cost price, customer selling price, merchant selling price
 *   - Matched VTUGATE plan, VTUGATE cost, face value, delivery rate, profit comparison
 *   - Individual plan provider override & unprofitable route status
 */
exports.listPlans = async (req, res) => {
  try {
    const config = await getDataProviderConfig();
    const mode = vtugateClient.normalizeMode(req.query?.mode || config.vtugateMode);
    const networkFilter = String(req.query?.network || "").trim().toUpperCase();

    const [vtugateCatalog, overrides] = await Promise.all([
      getStoredVtugateCatalog({ mode }),
      DataPriceOverride.find({ active: true }).lean(),
    ]);

    const overrideMap = new Map(overrides.map((o) => [o.planCode, o]));
    const networks = ["01", "04", "02", "03"];
    const abodePlans = [];
    for (const netCode of networks) {
      try {
        const netPlans = await getAbodeCatalog(netCode);
        abodePlans.push(...netPlans);
      } catch (_) {
        // Non-destructive: continue if one network fails
      }
    }

    const comparisons = [];
    let matchedCount = 0;
    let unmatchedCount = 0;

    for (const plan of abodePlans) {
      if (networkFilter && plan.network.toUpperCase() !== networkFilter && plan.networkCode !== networkFilter) {
        continue;
      }
      const overrideDoc = overrideMap.get(plan.pricingCode);
      const customerPrice = BusinessPricing.dataPrice(overrideDoc, "CUSTOMER", Number(plan.price));
      const merchantPrice = BusinessPricing.dataPrice(overrideDoc, "MERCHANT", Number(plan.price));

      const match = matchPlanToVtugate(plan, vtugateCatalog.plans || []);
      if (match.matched) matchedCount += 1;
      else unmatchedCount += 1;

      const abodeProfit = Number.isFinite(customerPrice)
        ? Number((customerPrice - Number(plan.price)).toFixed(2))
        : null;
      const vtugateProfitCheck = match.matched && match.candidate
        ? evaluateRouteProfitability({
            customerSellingPrice: customerPrice,
            providerCostPrice: match.candidate.costPrice,
            allowUnprofitableException: config.unprofitableExceptions?.[plan.code] === true,
          })
        : null;

      comparisons.push({
        planCode: plan.code,
        pricingCode: plan.pricingCode,
        network: plan.network,
        networkCode: plan.networkCode,
        name: plan.name,
        abodeAvailable: true,
        abodeCostPrice: Number(plan.price),
        customerSellingPrice: Number.isFinite(customerPrice) ? customerPrice : null,
        merchantSellingPrice: Number.isFinite(merchantPrice) ? merchantPrice : null,
        abodeProfit,
        vtugateMatched: match.matched,
        vtugateMatchReason: match.reason,
        vtugatePlan: match.candidate
          ? {
              serviceId: match.candidate.serviceId,
              planCode: match.candidate.planCode,
              name: match.candidate.name,
              dataCategory: match.candidate.dataCategory,
              sizeMb: match.candidate.sizeMb,
              validityDays: match.candidate.validityDays,
              costPrice: match.candidate.costPrice,
              faceValue: match.candidate.faceValue,
              deliveryRate: match.candidate.deliveryRate,
              deliveryComment: match.candidate.deliveryComment,
              available: match.candidate.available,
              lastSyncedAt: match.candidate.lastSyncedAt,
            }
          : null,
        vtugateProfit: vtugateProfitCheck?.profit ?? null,
        vtugateProfitable: vtugateProfitCheck?.profitable ?? null,
        vtugateRouteAllowed: vtugateProfitCheck?.allowed ?? false,
        priceDifference: match.matched && match.candidate
          ? Number((Number(match.candidate.costPrice) - Number(plan.price)).toFixed(2))
          : null,
        cheaperProvider: match.matched && match.candidate
          ? (Number(match.candidate.costPrice) < Number(plan.price)
              ? "VTUGATE"
              : Number(match.candidate.costPrice) > Number(plan.price)
                ? "TELECOM_ABODE"
                : "EQUAL")
          : "TELECOM_ABODE",
        providerOverride: normalizePlanRoutingOption(config.planProviderOverrides?.[plan.code]),
        ...(() => {
          const previewRoute = selectDataProviderRoute({
            config,
            planCode: plan.code,
            targetPlan: { networkCode: plan.networkCode, name: plan.name },
            customerSellingPrice: customerPrice,
            abodeCostPrice: Number(plan.price),
            abodePlanAvailable: true,
            abodeBalanceSufficient: true,
            vtugatePlans: match.candidate ? [match.candidate] : [],
            vtugateBalanceSufficient: true,
          });
          const effProvider = previewRoute.selectedProvider || config.primaryProvider || "TELECOM_ABODE";
          const expectedProfit = effProvider === "VTUGATE"
            ? (vtugateProfitCheck?.profit ?? abodeProfit)
            : abodeProfit;
          return {
            effectiveProvider: effProvider,
            effectiveRouteReason: previewRoute.reason,
            expectedProfit,
          };
        })(),
        unprofitableExceptionApproved: config.unprofitableExceptions?.[plan.code] === true,
      });
    }

    return res.json({
      success: true,
      data: {
        mode,
        lastSyncedAt: vtugateCatalog.lastSyncedAt,
        summary: {
          abodePlansCount: comparisons.length,
          vtugateCatalogCount: (vtugateCatalog.plans || []).length,
          matchedCount,
          unmatchedCount,
          countsByNetwork: vtugateCatalog.countsByNetwork,
        },
        plans: comparisons,
        vtugateRawPlans: vtugateCatalog.plans || [],
      },
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      code: "DATA_PROVIDERS_PLANS_FAILED",
      message: String(err?.message || "Failed to load Data Providers plans."),
    });
  }
};

/**
 * GET /api/admin/data-providers/transactions
 */
exports.listTransactions = async (req, res) => {
  try {
    const provider = String(req.query?.provider || "").trim().toUpperCase();
    const limit = Math.min(100, Math.max(1, Number(req.query?.limit || 30) || 30));
    const filter = { serviceType: "DATA" };
    if (["TELECOM_ABODE", "VTUGATE", "CLUBKONNECT"].includes(provider)) {
      filter.provider = provider;
    }

    const rows = await Transaction.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .select(
        "reference customerId provider providerRequestId providerReference reversalReference status dispatchStatus providerStatus amount createdAt updatedAt providerResponse",
      )
      .populate("customerId", "fullName name phone")
      .lean();

    const items = rows.map((tx) => ({
      id: String(tx._id),
      reference: tx.reference,
      provider: tx.provider || "UNKNOWN",
      customerName: tx.customerId?.fullName || tx.customerId?.name || "",
      customerPhone: tx.customerId?.phone || "",
      clientReference: tx.providerResponse?.clientReference || tx.providerRequestId || "",
      providerReference: tx.providerReference || tx.providerResponse?.externalReference || "",
      vtugateTransactionId: tx.providerResponse?.vtugateTransactionId || null,
      reversalReference: tx.reversalReference || "",
      status: tx.status,
      dispatchStatus: tx.dispatchStatus || "",
      providerStatus: tx.providerStatus || "",
      customerSellingPrice: tx.amount,
      providerCost: tx.providerResponse?.providerCost ?? tx.providerResponse?.providerPrice ?? null,
      providerCommission: tx.providerResponse?.providerCommission ?? 0,
      realizedProfit: tx.providerResponse?.realizedProfit ?? null,
      reconciliationState: tx.providerResponse?.reconciliationState || "",
      reconciliationHold: Boolean(tx.providerResponse?.reconciliationHold),
      manualReviewRequired: Boolean(tx.providerResponse?.manualReviewRequired),
      vtugateLateSuccess: Boolean(tx.providerResponse?.vtugateLateSuccess),
      lastManualRefundOutcome: tx.providerResponse?.lastManualRefundOutcome || "",
      createdAt: tx.createdAt,
      updatedAt: tx.updatedAt,
    }));

    return res.json({ success: true, data: { items } });
  } catch (err) {
    return res.status(500).json({
      success: false,
      code: "DATA_PROVIDERS_TX_LIST_FAILED",
      message: String(err?.message || "Failed to list data provider transactions."),
    });
  }
};

/**
 * POST /api/admin/data-providers/transactions/:id/requery
 * Supports both VTUGATE and TELECOM_ABODE using the original provider and transaction reference.
 */
exports.requeryTransaction = async (req, res) => {
  try {
    const txId = String(req.params.id || "").trim();
    const requery = req.body?.requery !== false;
    const tx = await Transaction.findById(txId).lean();
    if (!tx || tx.serviceType !== "DATA") {
      return res.status(404).json({
        success: false,
        code: "DATA_TRANSACTION_NOT_FOUND",
        message: "Data transaction not found.",
      });
    }

    let result;
    if (tx.provider === "VTUGATE") {
      result = await requeryVtugateTransaction({
        transactionId: tx._id,
        requery,
      });
    } else if (tx.provider === "TELECOM_ABODE") {
      const recon = require("../services/telecomAbodeDataReconciliation.service")
        .createTelecomAbodeDataReconciliationService();
      result = await recon.reconcileByReference(tx.reference);
    } else {
      return res.status(400).json({
        success: false,
        code: "UNSUPPORTED_REQUERY_PROVIDER",
        message: `Provider ${tx.provider || "UNKNOWN"} does not support live Data requery here.`,
      });
    }

    await writeAuditLog(req, "REQUERY_VTUGATE_TRANSACTION", {
      transactionId: String(tx._id),
      reference: tx.reference,
      provider: tx.provider,
      requery,
      resultStatus: result?.status || result?.outcome || "COMPLETED",
    });

    return res.json({
      success: true,
      message: `${tx.provider} requery completed (${result?.status || result?.outcome || "COMPLETED"}).`,
      data: result,
    });
  } catch (err) {
    return res.status(err?.statusCode || 500).json({
      success: false,
      code: err?.code || "DATA_PROVIDER_REQUERY_FAILED",
      message: String(err?.message || "Failed to requery Data transaction."),
    });
  }
};

/**
 * POST /api/admin/data-providers/transactions/:id/refund
 * Reuses the secure manualRefund.service (with pre-settlement VTUGATE requery & hold guard).
 */
exports.refundTransaction = async (req, res) => {
  try {
    const txId = String(req.params.id || "").trim();
    const tx = await Transaction.findById(txId).select("_id serviceType provider").lean();
    if (!tx || tx.serviceType !== "DATA") {
      return res.status(404).json({
        success: false,
        code: "DATA_TRANSACTION_NOT_FOUND",
        message: "Data transaction not found.",
      });
    }
    const { refund } = require("../services/manualRefund.service").createRefundService();
    const output = await refund(
      txId,
      {
        reason: req.body?.reason,
        confirmation: req.body?.confirmation === true,
        providerRiskAcknowledged: req.body?.providerRiskAcknowledged === true,
        idempotencyKey: req.get("X-Idempotency-Key") || req.body?.idempotencyKey,
      },
      req.user,
    );
    return res.json({
      success: true,
      message: output.replayed
        ? "Refund already completed for this request key."
        : "Customer wallet refunded successfully.",
      data: output,
    });
  } catch (err) {
    return res.status(err?.statusCode || 503).json({
      success: false,
      code: err?.code || "DATA_PROVIDER_REFUND_FAILED",
      message: String(err?.message || "Manual refund could not be completed."),
    });
  }
};

/**
 * POST /api/admin/data-providers/transactions/:id/mark-successful
 * Reuses the secure pendingResolution.service.markSuccessful workflow.
 */
exports.markTransactionSuccessful = async (req, res) => {
  try {
    const txId = String(req.params.id || "").trim();
    const tx = await Transaction.findById(txId).select("_id serviceType provider").lean();
    if (!tx || tx.serviceType !== "DATA") {
      return res.status(404).json({
        success: false,
        code: "DATA_TRANSACTION_NOT_FOUND",
        message: "Data transaction not found.",
      });
    }
    const pendingResolution = require("../services/pendingResolution.service");
    const output = await pendingResolution.markSuccessful(
      txId,
      {
        action: "MARK_SUCCESSFUL",
        reason: req.body?.reason,
        evidenceReference: req.body?.evidenceReference || "",
        confirmation: req.body?.confirmation === true,
        deliveryConfirmed: req.body?.deliveryConfirmed === true,
        idempotencyKey: req.get("X-Idempotency-Key") || req.body?.idempotencyKey,
      },
      req,
    );
    return res.json({
      success: true,
      message: output?.data?.replayed
        ? "Transaction was already marked successful for this request key."
        : "Transaction marked as successful.",
      data: output?.data || output,
    });
  } catch (err) {
    return res.status(err?.statusCode || 503).json({
      success: false,
      code: err?.code || "DATA_PROVIDER_MARK_SUCCESSFUL_FAILED",
      message: String(err?.message || "Failed to mark transaction as successful."),
    });
  }
};
