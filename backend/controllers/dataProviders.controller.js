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
} = require("../services/dataProviderRouter.service");
const { requeryVtugateTransaction } = require("../services/vtugateDataSettlement.service");

const actorId = (req) => req.user?._id || req.user?.id || null;

const writeAuditLog = async (req, action, metadata = {}) => {
  try {
    await AdminAuditLog.create({
      adminId: actorId(req),
      adminEmail: req.user?.email || "",
      adminRole: req.user?.role || req.staffAccess?.roleName || "HEAD_OFFICE",
      action,
      module: "DATA_PROVIDERS",
      details: metadata,
      metadata,
      ipAddress: req.ip || "",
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

const safeFetchAbodeBalance = async () => {
  const configured = Boolean(String(process.env.TELECOM_ABODE_API_KEY || "").trim());
  if (!configured) {
    return { connected: false, balance: null, error: "Telecom Abode API key not configured." };
  }
  try {
    if (typeof telecomAbode.getAccountBalance === "function") {
      const res = await telecomAbode.getAccountBalance();
      return {
        connected: true,
        balance: Number.isFinite(Number(res?.balance)) ? Number(res.balance) : null,
        error: null,
      };
    }
    const plans = await telecomAbode.getDataPlans();
    return {
      connected: Array.isArray(plans) && plans.length > 0,
      balance: null,
      planCount: Array.isArray(plans) ? plans.length : 0,
      error: null,
    };
  } catch (err) {
    return {
      connected: false,
      balance: null,
      error: String(err?.message || "Telecom Abode check failed.").slice(0, 180),
    };
  }
};

const safeFetchVtugateBalance = async (mode) => {
  const creds = vtugateClient.getApiKeyForMode(mode);
  if (!creds.configured) {
    return {
      connected: false,
      balance: null,
      mode: creds.mode,
      businessName: "",
      accountStatus: "",
      kycStatus: "",
      error: `${creds.mode} API key is not configured.`,
    };
  }
  try {
    const res = await vtugateClient.getAccountDetails({ mode: creds.mode });
    return {
      connected: true,
      balance: res.walletBalance,
      mode: res.mode,
      businessName: res.businessName,
      accountStatus: res.accountStatus,
      kycStatus: res.kycStatus,
      merchantMode: res.merchantMode,
      latencyMs: res.latencyMs,
      cached: res.cached,
      error: null,
    };
  } catch (err) {
    return {
      connected: false,
      balance: null,
      mode: creds.mode,
      businessName: "",
      accountStatus: "",
      kycStatus: "",
      error: String(err?.message || "VTUGATE connection failed.").slice(0, 180),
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
      vtugateStatus,
      vtugateCatalog,
      auditLogs,
    ] = await Promise.all([
      computeProviderMetrics("TELECOM_ABODE"),
      computeProviderMetrics("VTUGATE"),
      safeFetchAbodeBalance(),
      safeFetchVtugateBalance(config.vtugateMode),
      getStoredVtugateCatalog({ mode: config.vtugateMode }),
      AdminAuditLog.find({ module: "DATA_PROVIDERS" })
        .sort({ createdAt: -1 })
        .limit(25)
        .lean()
        .catch(() => []),
    ]);

    const vtugateAvailableCount = (vtugateCatalog.plans || []).filter((p) => p.available !== false).length;
    const vtugateUnavailableCount = (vtugateCatalog.plans || []).length - vtugateAvailableCount;

    const alerts = [];
    if (
      abodeStatus.balance !== null &&
      abodeStatus.balance < config.lowBalanceThresholds.TELECOM_ABODE
    ) {
      alerts.push({
        provider: "TELECOM_ABODE",
        severity: "WARNING",
        code: "LOW_PROVIDER_BALANCE",
        message: `Telecom Abode balance (₦${abodeStatus.balance}) is below threshold (₦${config.lowBalanceThresholds.TELECOM_ABODE}).`,
      });
    }
    if (
      vtugateStatus.balance !== null &&
      vtugateStatus.balance < config.lowBalanceThresholds.VTUGATE
    ) {
      alerts.push({
        provider: "VTUGATE",
        severity: config.vtugateMode === "LIVE" ? "WARNING" : "INFO",
        code: "LOW_PROVIDER_BALANCE",
        message: `VTUGATE (${config.vtugateMode}) balance (₦${vtugateStatus.balance}) is below threshold (₦${config.lowBalanceThresholds.VTUGATE}).`,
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
            walletBalance: abodeStatus.balance,
            lowBalanceThreshold: config.lowBalanceThresholds.TELECOM_ABODE,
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
            connected: vtugateStatus.connected,
            connectionError: vtugateStatus.error,
            businessName: vtugateStatus.businessName,
            accountStatus: vtugateStatus.accountStatus,
            kycStatus: vtugateStatus.kycStatus,
            walletBalance: vtugateStatus.balance,
            lowBalanceThreshold: config.lowBalanceThresholds.VTUGATE,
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

    // Individual plan provider selection
    if (body.planOverride && typeof body.planOverride === "object") {
      const planCode = String(body.planOverride.planCode || "").trim();
      const provider = String(body.planOverride.provider || "AUTO").trim().toUpperCase();
      if (planCode && ["AUTO", "TELECOM_ABODE", "VTUGATE"].includes(provider)) {
        if (provider === "AUTO") delete next.planProviderOverrides[planCode];
        else next.planProviderOverrides[planCode] = provider;
      }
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

    await writeAuditLog(req, "UPDATE_DATA_PROVIDER_CONFIG", {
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
        providerOverride: config.planProviderOverrides?.[plan.code] || "AUTO",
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
        "reference provider providerRequestId providerReference status dispatchStatus providerStatus amount createdAt updatedAt providerResponse",
      )
      .lean();

    const items = rows.map((tx) => ({
      id: String(tx._id),
      reference: tx.reference,
      provider: tx.provider || "UNKNOWN",
      clientReference: tx.providerResponse?.clientReference || tx.providerRequestId || "",
      providerReference: tx.providerReference || tx.providerResponse?.externalReference || "",
      vtugateTransactionId: tx.providerResponse?.vtugateTransactionId || null,
      status: tx.status,
      dispatchStatus: tx.dispatchStatus || "",
      providerStatus: tx.providerStatus || "",
      customerSellingPrice: tx.amount,
      providerCost: tx.providerResponse?.providerCost ?? tx.providerResponse?.providerPrice ?? null,
      providerCommission: tx.providerResponse?.providerCommission ?? 0,
      realizedProfit: tx.providerResponse?.realizedProfit ?? null,
      reconciliationState: tx.providerResponse?.reconciliationState || "",
      manualReviewRequired: Boolean(tx.providerResponse?.manualReviewRequired),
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
    if (tx.provider !== "VTUGATE") {
      return res.status(400).json({
        success: false,
        code: "UNSUPPORTED_REQUERY_PROVIDER",
        message: "Use Telecom Abode reconciliation endpoint for Telecom Abode transactions.",
      });
    }

    const result = await requeryVtugateTransaction({
      transactionId: tx._id,
      requery,
    });

    await writeAuditLog(req, "REQUERY_VTUGATE_TRANSACTION", {
      transactionId: String(tx._id),
      reference: tx.reference,
      requery,
      resultStatus: result.status,
    });

    return res.json({
      success: true,
      message: `Transaction requery completed (${result.status}).`,
      data: result,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      code: "VTUGATE_REQUERY_FAILED",
      message: String(err?.message || "Failed to requery VTUGATE transaction."),
    });
  }
};
