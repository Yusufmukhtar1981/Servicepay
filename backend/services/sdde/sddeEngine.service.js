const crypto = require("crypto");
const mongoose = require("mongoose");
const {
  NETWORKS,
  DATA_CATEGORIES,
  PROVIDERS,
  SANDBOX_EXECUTION_ROUTES,
  ROUTING_STRATEGIES,
  SddeSettings,
  SddeInventory,
  SddeSimDevice,
  SddeDeviceActivityLog,
  SddePricingRule,
  SddeTransaction,
  SddeResellerClient,
  SddeAuditLog,
} = require("../../models/sdde.models");
const {
  encryptSecret,
  decryptSecret,
  hashToken,
  maskPhone,
  verifyWebhookSignature,
} = require("./sddeCrypto");
const { ADAPTERS, getProviderAdapter } = require("./sddeProviders");

function fail(message, status = 400, code = undefined) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

const clean = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const roundMoney = (v) => Number((Number(v || 0) + Number.EPSILON).toFixed(2));
const normNetwork = (v) => {
  const u = String(v || "").trim().toUpperCase();
  if (u === "T2" || u === "9MOBILE/T2" || u === "ETISALAT") return "9MOBILE";
  return NETWORKS.includes(u) ? u : "";
};

async function writeAudit(req, { action, entityType, entityId = "", mode = "SANDBOX", summary, metadata = {} }) {
  try {
    await SddeAuditLog.create({
      actorId: req?.user?._id || null,
      actorRole: req?.user?.role || "SYSTEM",
      action,
      entityType,
      entityId: String(entityId || ""),
      mode,
      summary: clean(summary, 500),
      metadata,
    });
  } catch (err) {
    console.error("[SDDE_AUDIT_ERR]", err.message);
  }
}

async function getOrInitSettings() {
  let doc = await SddeSettings.findOne({ key: "DEFAULT" });
  if (!doc) {
    doc = await SddeSettings.create({
      key: "DEFAULT",
      mode: "SANDBOX",
      productionEnabled: false,
      liveRoutingEnabled: false,
      emergencyKillSwitch: false,
      resellerProductionEnabled: false,
      simHostingExecutionEnabled: false,
    });
  }
  return doc;
}

function sanitizeSettings(doc) {
  const obj = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  const safeProviders = {};
  for (const key of PROVIDERS) {
    const p = obj.providers?.[key] || {};
    safeProviders[key] = {
      enabled: Boolean(p.enabled),
      sandboxEnabled: p.sandboxEnabled !== false,
      productionVerified: Boolean(p.productionVerified),
      verifiedAt: p.verifiedAt || null,
      baseUrl: p.baseUrl || "",
      hasCredentials: Boolean(p.encryptedCredentials),
      hasWebhookSecret: Boolean(p.webhookSecretHash),
      timeoutMs: p.timeoutMs || 5000,
      healthStatus: p.healthStatus || "UNCONFIGURED",
      lastHealthCheckAt: p.lastHealthCheckAt || null,
      lastKnownBalance: p.lastKnownBalance ?? null,
      avgLatencyMs: p.avgLatencyMs || 0,
      successCount: p.successCount || 0,
      failureCount: p.failureCount || 0,
      label: ADAPTERS[key]?.label || key,
      description: ADAPTERS[key]?.description || "",
    };
  }
  obj.providers = safeProviders;
  delete obj.realLab;
  return obj;
}

// ---------- DASHBOARD OVERVIEW (100% REAL DATABASE RECORDS) ----------
async function getOverview(req) {
  const settings = await getOrInitSettings();
  const modeFilter = String(req.query?.mode || settings.mode || "SANDBOX").toUpperCase();
  const mode = modeFilter === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";

  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  // Mark any expired inventories cleanly
  await SddeInventory.updateMany(
    { mode, expiresAt: { $ne: null, $lte: now }, status: { $nin: ["EXPIRED", "DISABLED"] } },
    { $set: { status: "EXPIRED" } }
  );

  const [inventories, txStats, providerStats, todayStats, monthStats, devices, lowStockAlerts] = await Promise.all([
    SddeInventory.find({ mode }).lean(),
    SddeTransaction.aggregate([
      { $match: { mode } },
      {
        $group: {
          _id: null,
          totalCount: { $sum: 1 },
          successCount: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, 1, 0] } },
          pendingCount: { $sum: { $cond: [{ $in: ["$status", ["PENDING", "PROCESSING", "AMBIGUOUS_TIMEOUT"]] }, 1, 0] } },
          failedCount: { $sum: { $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0] } },
          refundedCount: { $sum: { $cond: [{ $eq: ["$status", "REFUNDED"] }, 1, 0] } },
          totalSalesRevenue: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, "$sellingPrice", 0] } },
          totalFulfillmentCost: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, "$costPrice", 0] } },
          totalGrossProfit: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, "$grossProfit", 0] } },
          avgProcessingMs: { $avg: "$processingDurationMs" },
          reconciliationCount: { $sum: { $cond: ["$reconciliationRequired", 1, 0] } },
        },
      },
    ]),
    SddeTransaction.aggregate([
      { $match: { mode } },
      {
        $group: {
          _id: "$providerUsed",
          transactions: { $sum: 1 },
          successCount: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, 1, 0] } },
          failedCount: { $sum: { $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0] } },
          pendingCount: { $sum: { $cond: [{ $in: ["$status", ["PENDING", "PROCESSING", "AMBIGUOUS_TIMEOUT"]] }, 1, 0] } },
          revenue: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, "$sellingPrice", 0] } },
          cost: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, "$costPrice", 0] } },
          grossProfit: { $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, "$grossProfit", 0] } },
          avgLatencyMs: { $avg: "$processingDurationMs" },
        },
      },
      { $sort: { transactions: -1 } },
    ]),
    SddeTransaction.aggregate([
      { $match: { mode, status: "SUCCESS", createdAt: { $gte: startOfDay } } },
      { $group: { _id: null, volumeMb: { $sum: "$volumeMb" }, revenue: { $sum: "$sellingPrice" }, count: { $sum: 1 } } },
    ]),
    SddeTransaction.aggregate([
      { $match: { mode, status: "SUCCESS", createdAt: { $gte: startOfMonth } } },
      { $group: { _id: null, volumeMb: { $sum: "$volumeMb" }, revenue: { $sum: "$sellingPrice" }, count: { $sum: 1 } } },
    ]),
    SddeSimDevice.find({ mode }).select("-encryptedCredentials -simPhoneEncrypted -authTokenHash").lean(),
    SddeInventory.find({
      mode,
      status: { $in: ["ACTIVE", "LOW_STOCK"] },
      $expr: { $lte: ["$availableQuantity", "$lowStockThreshold"] },
    }).lean(),
  ]);

  let totalAvailableInventoryGb = 0;
  let totalReservedInventoryGb = 0;
  let totalConsumedInventoryGb = 0;
  let totalInventoryPurchaseCost = 0;
  for (const inv of inventories) {
    const mult = inv.unit === "MB" ? 1 / 1024 : 1;
    if (inv.status !== "EXPIRED" && inv.status !== "DISABLED") {
      totalAvailableInventoryGb += (inv.availableQuantity || 0) * mult;
    }
    totalReservedInventoryGb += (inv.reservedQuantity || 0) * mult;
    totalConsumedInventoryGb += (inv.consumedQuantity || 0) * mult;
    totalInventoryPurchaseCost += Number(inv.purchaseCostTotal || 0);
  }

  const agg = txStats[0] || {};
  const totalCount = agg.totalCount || 0;
  const successCount = agg.successCount || 0;
  const successRate = totalCount > 0 ? roundMoney((successCount / totalCount) * 100) : 0;

  const providerHealth = {};
  for (const pName of PROVIDERS) {
    const adapter = getProviderAdapter(pName);
    providerHealth[pName] = await adapter.monitorHealth({ providerConfig: settings.providers?.[pName] });
  }

  const activeNetworks = NETWORKS.filter((n) => settings.networkRouting?.[n]?.enabled !== false);

  const providerPerformance = providerStats.map((p) => ({
    provider: p._id,
    transactions: p.transactions,
    successCount: p.successCount,
    failedCount: p.failedCount,
    pendingCount: p.pendingCount,
    successRate: p.transactions > 0 ? roundMoney((p.successCount / p.transactions) * 100) : 0,
    avgLatencyMs: Math.round(p.avgLatencyMs || 0),
    revenue: roundMoney(p.revenue || 0),
    cost: roundMoney(p.cost || 0),
    grossProfit: roundMoney(p.grossProfit || 0),
  }));

  const inventoryUtilization = inventories.map((inv) => {
    const total = Number(inv.totalQuantity || 0);
    const available = Number(inv.availableQuantity || 0);
    const reserved = Number(inv.reservedQuantity || 0);
    const consumed = Number(inv.consumedQuantity || 0);
    return {
      _id: inv._id,
      network: inv.network,
      category: inv.category,
      supplierName: inv.supplierName,
      unit: inv.unit,
      totalQuantity: roundMoney(total),
      availableQuantity: roundMoney(available),
      reservedQuantity: roundMoney(reserved),
      consumedQuantity: roundMoney(consumed),
      utilizationPercent: total > 0 ? roundMoney(((consumed + reserved) / total) * 100) : 0,
      status: inv.status,
    };
  });

  return {
    mode,
    isSandbox: mode === "SANDBOX",
    profitLabel: mode === "SANDBOX" ? "Simulated Gross Profit" : "Actual Gross Profit",
    revenueLabel: mode === "SANDBOX" ? "Simulated Sales Revenue" : "Actual Sales Revenue",
    settings: sanitizeSettings(settings),
    kpis: {
      totalAvailableInventoryGb: roundMoney(totalAvailableInventoryGb),
      totalReservedInventoryGb: roundMoney(totalReservedInventoryGb),
      totalConsumedInventoryGb: roundMoney(totalConsumedInventoryGb),
      totalDataSoldTodayGb: roundMoney((todayStats[0]?.volumeMb || 0) / 1024),
      totalDataSoldMonthGb: roundMoney((monthStats[0]?.volumeMb || 0) / 1024),
      totalInventoryPurchaseCost: roundMoney(totalInventoryPurchaseCost),
      totalSalesRevenue: roundMoney(agg.totalSalesRevenue || 0),
      totalFulfillmentCost: roundMoney(agg.totalFulfillmentCost || 0),
      grossProfit: roundMoney(agg.totalGrossProfit || 0),
      simulatedGrossProfit: mode === "SANDBOX" ? roundMoney(agg.totalGrossProfit || 0) : 0,
      successfulTransactions: successCount,
      pendingTransactions: agg.pendingCount || 0,
      failedTransactions: agg.failedCount || 0,
      refundedTransactions: agg.refundedCount || 0,
      reconciliationRequiredCount: agg.reconciliationCount || 0,
      transactionSuccessRate: successRate,
      averageProcessingTimeMs: Math.round(agg.avgProcessingMs || 0),
      activeNetworks,
      connectedDevicesCount: devices.filter((d) => computeActualConnectionStatus(d) === "ONLINE").length,
      totalDevicesCount: devices.length,
      lowInventoryAlertsCount: lowStockAlerts.length,
    },
    providerAvailability: providerHealth,
    providerPerformance,
    inventoryUtilization,
    lowInventoryAlerts: lowStockAlerts.map((a) => ({
      _id: a._id,
      network: a.network,
      category: a.category,
      supplierName: a.supplierName,
      availableQuantity: a.availableQuantity,
      lowStockThreshold: a.lowStockThreshold,
      unit: a.unit,
      status: a.status,
    })),
  };
}

// ---------- SETTINGS, ROUTING & EMERGENCY KILL SWITCH ----------
async function updateSettings(req) {
  const settings = await getOrInitSettings();
  const b = req.body || {};

  if (b.emergencyKillSwitch !== undefined) {
    settings.emergencyKillSwitch = Boolean(b.emergencyKillSwitch);
    settings.emergencyKillSwitchReason = clean(b.emergencyKillSwitchReason, 300);
    settings.emergencyKillSwitchAt = settings.emergencyKillSwitch ? new Date() : null;
  }

  if (b.defaultTimeoutMs !== undefined) {
    const t = Number(b.defaultTimeoutMs);
    if (!Number.isFinite(t) || t < 1000 || t > 60000) {
      throw fail("defaultTimeoutMs must be between 1000 and 60000.");
    }
    settings.defaultTimeoutMs = t;
  }

  if (b.mode !== undefined) {
    const requested = String(b.mode).toUpperCase();
    if (!["SANDBOX", "PRODUCTION"].includes(requested)) throw fail("mode must be SANDBOX or PRODUCTION.");
    if (requested === "PRODUCTION") {
      const hasVerifiedProvider = ["SERVICEPAY_DIRECT_DATA", "SIM_HOSTING", "DIRECT_TELCO_API", "WHOLESALE_SUPPLIER"].some(
        (p) => settings.providers?.[p]?.productionVerified && settings.providers?.[p]?.encryptedCredentials
      );
      if (!hasVerifiedProvider && !b.confirmExistingProvidersOnly) {
        throw fail(
          "Production Mode requires at least one verified, credentialed direct data provider integration before activation.",
          400,
          "SDDE_PRODUCTION_UNVERIFIED"
        );
      }
      settings.productionEnabled = true;
    }
    settings.mode = requested;
  }

  if (b.liveRoutingEnabled !== undefined) {
    if (Boolean(b.liveRoutingEnabled) && !settings.productionEnabled) {
      throw fail("Enable Production Mode with a verified provider before activating live routing.", 400);
    }
    settings.liveRoutingEnabled = Boolean(b.liveRoutingEnabled);
  }

  if (b.resellerProductionEnabled !== undefined) {
    if (Boolean(b.resellerProductionEnabled) && !settings.productionEnabled) {
      throw fail("Production Mode must be active before enabling external reseller production API access.", 400);
    }
    settings.resellerProductionEnabled = Boolean(b.resellerProductionEnabled);
  }

  if (b.simHostingExecutionEnabled !== undefined) {
    if (Boolean(b.simHostingExecutionEnabled)) {
      const approvedCount = await SddeSimDevice.countDocuments({ approvedIntegration: true, enabled: true });
      if (approvedCount === 0) {
        throw fail("SIM Hosting execution remains disabled until at least one approved SIM Hosting integration is configured.", 400);
      }
    }
    settings.simHostingExecutionEnabled = Boolean(b.simHostingExecutionEnabled);
  }

  if (b.sandboxExecutionRoute !== undefined) {
    const route = String(b.sandboxExecutionRoute || "").toUpperCase();
    if (!SANDBOX_EXECUTION_ROUTES.includes(route)) {
      throw fail(`sandboxExecutionRoute must be one of: ${SANDBOX_EXECUTION_ROUTES.join(", ")}.`, 400);
    }
    settings.sandboxExecutionRoute = route;
  }

  if (b.providers && typeof b.providers === "object") {
    for (const [pKey, patch] of Object.entries(b.providers)) {
      if (!PROVIDERS.includes(pKey) || !patch || typeof patch !== "object") continue;
      const target = settings.providers[pKey] || {};
      if (patch.enabled !== undefined) target.enabled = Boolean(patch.enabled);
      if (patch.sandboxEnabled !== undefined) target.sandboxEnabled = Boolean(patch.sandboxEnabled);
      if (patch.baseUrl !== undefined) target.baseUrl = clean(patch.baseUrl, 400);
      if (patch.timeoutMs !== undefined && Number.isFinite(Number(patch.timeoutMs))) {
        target.timeoutMs = Math.max(1000, Math.min(60000, Number(patch.timeoutMs)));
      }
      if (patch.credentials && typeof patch.credentials === "object") {
        target.encryptedCredentials = encryptSecret(patch.credentials);
      }
      if (patch.webhookSecret) {
        target.webhookSecretHash = hashToken(patch.webhookSecret);
      }
      if (patch.productionVerified !== undefined) {
        target.productionVerified = Boolean(patch.productionVerified);
        target.verifiedAt = target.productionVerified ? new Date() : null;
      }
      settings.providers[pKey] = target;
    }
  }

  if (b.networkRouting && typeof b.networkRouting === "object") {
    for (const [netKey, patch] of Object.entries(b.networkRouting)) {
      const net = normNetwork(netKey);
      if (!net || !patch || typeof patch !== "object") continue;
      const target = settings.networkRouting[net] || {};
      if (patch.primaryProvider && PROVIDERS.includes(patch.primaryProvider)) target.primaryProvider = patch.primaryProvider;
      if (patch.secondaryProvider !== undefined && (patch.secondaryProvider === "" || PROVIDERS.includes(patch.secondaryProvider))) {
        target.secondaryProvider = patch.secondaryProvider;
      }
      if (patch.strategy && ROUTING_STRATEGIES.includes(patch.strategy)) target.strategy = patch.strategy;
      if (patch.manualProvider !== undefined && (patch.manualProvider === "" || PROVIDERS.includes(patch.manualProvider))) {
        target.manualProvider = patch.manualProvider;
      }
      if (patch.autoFallbackOnDefinitiveFailure !== undefined) {
        target.autoFallbackOnDefinitiveFailure = Boolean(patch.autoFallbackOnDefinitiveFailure);
      }
      if (patch.enabled !== undefined) target.enabled = Boolean(patch.enabled);
      settings.networkRouting[net] = target;
    }
  }

  settings.updatedBy = req.user?._id || null;
  await settings.save();
  await writeAudit(req, {
    action: "SDDE_SETTINGS_UPDATED",
    entityType: "SddeSettings",
    entityId: settings._id,
    mode: settings.mode,
    summary: `Updated SDDE settings (mode=${settings.mode}, killSwitch=${settings.emergencyKillSwitch}, liveRouting=${settings.liveRoutingEnabled})`,
  });
  return sanitizeSettings(settings);
}

// ---------- DATA INVENTORY MANAGEMENT (ATOMIC RESERVATION & DEDUCTION) ----------
async function listInventory(req) {
  const mode = String(req.query?.mode || "SANDBOX").toUpperCase() === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";
  const filter = { mode };
  if (req.query?.network) {
    const n = normNetwork(req.query.network);
    if (n) filter.network = n;
  }
  if (req.query?.category && DATA_CATEGORIES.includes(String(req.query.category).toUpperCase())) {
    filter.category = String(req.query.category).toUpperCase();
  }
  return SddeInventory.find(filter).sort({ createdAt: -1 }).lean();
}

async function createInventory(req) {
  const b = req.body || {};
  const mode = String(b.mode || "SANDBOX").toUpperCase() === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";
  const network = normNetwork(b.network);
  const category = String(b.category || "").toUpperCase();
  const supplierName = clean(b.supplierName, 160);
  const totalQuantity = Number(b.totalQuantity);
  const purchaseCostTotal = Number(b.purchaseCostTotal);
  const sellingPriceNormal = Number(b.sellingPriceNormal);
  const unit = ["MB", "GB", "BUNDLES"].includes(String(b.unit || "GB").toUpperCase())
    ? String(b.unit || "GB").toUpperCase()
    : "GB";
  const lowStockThreshold = Math.max(0, Number(b.lowStockThreshold ?? 10));

  if (!network) throw fail("Valid network (MTN, AIRTEL, GLO, 9MOBILE) is required.");
  if (!DATA_CATEGORIES.includes(category)) throw fail("Valid category (SME, CORPORATE_GIFTING, DIRECT_DATA, OTHER) is required.");
  if (!supplierName) throw fail("Authorized supplier name is required.");
  if (!Number.isFinite(totalQuantity) || totalQuantity <= 0) throw fail("Purchased quantity must be greater than zero.");
  if (!Number.isFinite(purchaseCostTotal) || purchaseCostTotal < 0) throw fail("Purchase cost must be a valid non-negative number.");
  if (!Number.isFinite(sellingPriceNormal) || sellingPriceNormal < 0) throw fail("Selling price must be a valid non-negative number.");

  const unitCost = roundMoney(purchaseCostTotal / totalQuantity);
  const expiresAt = b.expiresAt ? new Date(b.expiresAt) : null;
  if (expiresAt && Number.isNaN(expiresAt.getTime())) throw fail("Invalid expiry date.");

  const status =
    expiresAt && expiresAt <= new Date()
      ? "EXPIRED"
      : totalQuantity <= lowStockThreshold
      ? "LOW_STOCK"
      : "ACTIVE";

  const inv = await SddeInventory.create({
    mode,
    network,
    category,
    supplierName,
    supplierVerified: Boolean(b.supplierVerified),
    unit,
    totalQuantity,
    availableQuantity: totalQuantity,
    reservedQuantity: 0,
    consumedQuantity: 0,
    expiredQuantity: 0,
    purchaseCostTotal: roundMoney(purchaseCostTotal),
    unitCost,
    sellingPriceNormal: roundMoney(sellingPriceNormal),
    lowStockThreshold,
    expiresAt,
    status,
    purchaseHistory: [
      {
        quantity: totalQuantity,
        cost: roundMoney(purchaseCostTotal),
        supplierReference: clean(b.supplierReference, 120),
        recordedBy: req.user?._id || null,
      },
    ],
    createdBy: req.user?._id || null,
    updatedBy: req.user?._id || null,
  });

  await writeAudit(req, {
    action: "SDDE_INVENTORY_CREATED",
    entityType: "SddeInventory",
    entityId: inv._id,
    mode,
    summary: `Created ${mode} ${network} ${category} inventory: ${totalQuantity} ${unit} from ${supplierName}`,
  });
  return inv.toObject();
}

async function reconcileInventory(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid inventory ID.");
  const inv = await SddeInventory.findById(id);
  if (!inv) throw fail("Inventory record not found.", 404);
  const supplierBalance = Number(req.body?.supplierBalance);
  if (!Number.isFinite(supplierBalance) || supplierBalance < 0) {
    throw fail("Valid supplierBalance is required.");
  }
  inv.lastReconciledAt = new Date();
  inv.lastReconciledSupplierBalance = supplierBalance;
  inv.reconciliationNotes = clean(req.body?.notes, 500);
  if (req.body?.supplierVerified !== undefined) {
    inv.supplierVerified = Boolean(req.body.supplierVerified);
  }
  inv.updatedBy = req.user?._id || null;
  await inv.save();
  await writeAudit(req, {
    action: "SDDE_INVENTORY_RECONCILED",
    entityType: "SddeInventory",
    entityId: inv._id,
    mode: inv.mode,
    summary: `Reconciled inventory ${inv.network} ${inv.category} against supplier balance ${supplierBalance} ${inv.unit}`,
  });
  return inv.toObject();
}

async function reserveInventoryAtomic({ mode, network, category, quantity, inventoryId = null }) {
  const now = new Date();
  const query = {
    mode,
    network,
    ...(category ? { category } : {}),
    ...(inventoryId ? { _id: inventoryId } : {}),
    status: { $in: ["ACTIVE", "LOW_STOCK"] },
    availableQuantity: { $gte: quantity },
    $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
  };
  const reserved = await SddeInventory.findOneAndUpdate(
    query,
    { $inc: { availableQuantity: -quantity, reservedQuantity: quantity } },
    { new: true, sort: { expiresAt: 1, createdAt: 1 } }
  );
  if (!reserved) return null;
  const nextStatus =
    reserved.availableQuantity <= 0
      ? "EXHAUSTED"
      : reserved.availableQuantity <= reserved.lowStockThreshold
      ? "LOW_STOCK"
      : "ACTIVE";
  if (reserved.status !== nextStatus) {
    await SddeInventory.updateOne({ _id: reserved._id }, { $set: { status: nextStatus } });
    reserved.status = nextStatus;
  }
  return reserved;
}

async function commitInventoryReservationAtomic(inventoryId, quantity) {
  if (!inventoryId || !quantity) return null;
  return SddeInventory.findOneAndUpdate(
    { _id: inventoryId, reservedQuantity: { $gte: quantity } },
    { $inc: { reservedQuantity: -quantity, consumedQuantity: quantity } },
    { new: true }
  );
}

async function releaseInventoryReservationAtomic(inventoryId, quantity) {
  if (!inventoryId || !quantity) return null;
  const updated = await SddeInventory.findOneAndUpdate(
    { _id: inventoryId, reservedQuantity: { $gte: quantity } },
    { $inc: { reservedQuantity: -quantity, availableQuantity: quantity } },
    { new: true }
  );
  if (updated && updated.status === "EXHAUSTED" && updated.availableQuantity > 0) {
    const nextStatus = updated.availableQuantity <= updated.lowStockThreshold ? "LOW_STOCK" : "ACTIVE";
    await SddeInventory.updateOne({ _id: updated._id }, { $set: { status: nextStatus } });
  }
  return updated;
}

// ---------- SIM HOSTING & ANDROID DATA CONTROLLER MANAGEMENT ----------
const HEARTBEAT_ONLINE_WINDOW_MS = 2 * 60 * 1000; // 2 minutes
const HEARTBEAT_DEGRADED_WINDOW_MS = 5 * 60 * 1000; // 5 minutes

function computeActualConnectionStatus(device, nowMs = Date.now()) {
  if (!device) return "OFFLINE";
  if (device.credentialStatus === "REVOKED") return "REVOKED";
  if (!device.lastHeartbeatAt) return "OFFLINE";
  const ageMs = nowMs - new Date(device.lastHeartbeatAt).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0) return "ONLINE";
  if (ageMs <= HEARTBEAT_ONLINE_WINDOW_MS) return "ONLINE";
  if (ageMs <= HEARTBEAT_DEGRADED_WINDOW_MS) return "DEGRADED";
  return "OFFLINE";
}

function sanitizeSimDevice(doc, nowMs = Date.now()) {
  const safe = typeof doc?.toObject === "function" ? doc.toObject() : { ...doc };
  delete safe.encryptedCredentials;
  delete safe.simPhoneEncrypted;
  delete safe.authTokenHash;
  const actualConnectionStatus = computeActualConnectionStatus(safe, nowMs);
  safe.actualConnectionStatus = actualConnectionStatus;
  safe.onlineStatus = actualConnectionStatus === "REVOKED" ? "OFFLINE" : actualConnectionStatus;
  safe.realExecutionEnabled = false; // Strictly disabled until an authorized telecom integration is verified & approved
  return safe;
}

async function logDeviceActivity({ deviceId, deviceCode, eventType, status = "OK", message, metadata = {} }) {
  try {
    await SddeDeviceActivityLog.create({
      deviceId,
      deviceCode: String(deviceCode || "").toUpperCase(),
      eventType,
      status,
      message: clean(message, 400),
      metadata,
    });
  } catch (err) {
    console.error("[SDDE_DEVICE_LOG_ERR]", err.message);
  }
}

async function authenticateControllerDevice(req) {
  const deviceCode = clean(req.headers["x-device-code"] || req.body?.deviceCode, 64).toUpperCase();
  const authHeader = String(req.headers.authorization || "");
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const rawToken = clean(bearer || req.body?.deviceAuthToken, 160);

  if (!deviceCode || !rawToken) {
    throw fail("Device code and authentication token are required.", 401, "DEVICE_AUTH_REQUIRED");
  }
  const device = await SddeSimDevice.findOne({ deviceCode });
  if (!device) {
    throw fail("Unknown Android Controller device code.", 401, "DEVICE_NOT_FOUND");
  }
  if (device.credentialStatus === "REVOKED") {
    await logDeviceActivity({
      deviceId: device._id,
      deviceCode: device.deviceCode,
      eventType: "AUTH_REJECTED",
      status: "WARN",
      message: "Rejected request using revoked device credentials.",
    });
    throw fail("Device credentials have been revoked by Head Office.", 401, "DEVICE_CREDENTIAL_REVOKED");
  }
  const incomingHash = hashToken(rawToken);
  if (!device.authTokenHash || device.authTokenHash !== incomingHash) {
    await logDeviceActivity({
      deviceId: device._id,
      deviceCode: device.deviceCode,
      eventType: "AUTH_REJECTED",
      status: "WARN",
      message: "Rejected request with invalid device authentication token.",
    });
    throw fail("Invalid device authentication credentials.", 401, "DEVICE_AUTH_INVALID");
  }
  return device;
}

async function listSimDevices(req) {
  const mode = String(req.query?.mode || "SANDBOX").toUpperCase() === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";
  const rows = await SddeSimDevice.find({ mode })
    .select("-encryptedCredentials -simPhoneEncrypted -authTokenHash")
    .sort({ createdAt: -1 })
    .lean();
  const nowMs = Date.now();
  return rows.map((d) => sanitizeSimDevice(d, nowMs));
}

async function registerSimDevice(req) {
  const b = req.body || {};
  const mode = String(b.mode || "SANDBOX").toUpperCase() === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";
  const network = normNetwork(b.network);
  const label = clean(b.label, 140);
  const simPhone = clean(b.simPhone, 32);
  if (!network || !label || simPhone.length < 7) {
    throw fail("Network, device label, and SIM phone number are required.");
  }
  const deviceCode =
    clean(b.deviceCode, 32).toUpperCase() ||
    `SDSIM-${network.slice(0, 3)}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
  const rawAuthToken = `sdsim_${crypto.randomBytes(20).toString("hex")}`;

  const device = await SddeSimDevice.create({
    deviceCode,
    mode,
    label,
    network,
    simPhoneMasked: maskPhone(simPhone),
    simPhoneEncrypted: encryptSecret(simPhone),
    deviceType: ["ANDROID_CONTROLLER", "GSM_GATEWAY", "CLOUD_SIM_HOSTING", "DIRECT_TELCO_API"].includes(b.deviceType)
      ? b.deviceType
      : "CLOUD_SIM_HOSTING",
    adapterType: clean(b.adapterType || "AUTHORIZED_API_ADAPTER", 80),
    adapterStatus: "DISABLED_AWAITING_APPROVAL",
    endpointUrl: clean(b.endpointUrl, 400),
    encryptedCredentials: b.credentials ? encryptSecret(b.credentials) : "",
    authTokenHash: hashToken(rawAuthToken),
    credentialStatus: "ACTIVE",
    onlineStatus: "OFFLINE",
    availableDataMb: Math.max(0, Number(b.availableDataMb || 0)),
    simBalanceNgn: Math.max(0, Number(b.simBalanceNgn || 0)),
    enabled: false, // Disabled by default until Head Office enables for sandbox testing
    approvedIntegration: false,
    createdBy: req.user?._id || null,
    updatedBy: req.user?._id || null,
  });

  await logDeviceActivity({
    deviceId: device._id,
    deviceCode: device.deviceCode,
    eventType: "REGISTERED",
    message: `Registered ${device.deviceType} (${network}) by Head Office — awaiting pairing.`,
  });

  await writeAudit(req, {
    action: "SDDE_SIM_DEVICE_REGISTERED",
    entityType: "SddeSimDevice",
    entityId: device._id,
    mode,
    summary: `Registered ${device.deviceType} ${deviceCode} (${network}, ${device.simPhoneMasked}) — real execution disabled`,
  });

  const safeDevice = sanitizeSimDevice(device);
  return {
    device: safeDevice,
    oneTimeDeviceAuthToken: rawAuthToken,
    pairingCredentials: {
      deviceLabel: safeDevice.label,
      deviceCode: safeDevice.deviceCode,
      oneTimeDeviceAuthToken: rawAuthToken,
      apiBaseUrl: "https://api.servicepay.ng/api/sdde",
    },
  };
}

async function updateSimDevice(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid device ID.");
  const device = await SddeSimDevice.findById(id);
  if (!device) throw fail("SIM device not found.", 404);
  const b = req.body || {};
  const prevEnabled = device.enabled;
  if (b.label !== undefined && clean(b.label, 140)) device.label = clean(b.label, 140);
  if (b.endpointUrl !== undefined) device.endpointUrl = clean(b.endpointUrl, 400);
  if (b.availableDataMb !== undefined) device.availableDataMb = Math.max(0, Number(b.availableDataMb || 0));
  if (b.simBalanceNgn !== undefined) device.simBalanceNgn = Math.max(0, Number(b.simBalanceNgn || 0));
  if (b.onlineStatus && ["ONLINE", "OFFLINE", "DEGRADED"].includes(b.onlineStatus)) device.onlineStatus = b.onlineStatus;
  if (b.healthScore !== undefined) device.healthScore = Math.max(0, Math.min(100, Number(b.healthScore || 0)));
  if (b.approvedIntegration !== undefined) device.approvedIntegration = Boolean(b.approvedIntegration);
  if (b.enabled !== undefined) {
    if (Boolean(b.enabled) && device.credentialStatus === "REVOKED") {
      throw fail("Rotate credentials before re-enabling a revoked device.", 400);
    }
    if (Boolean(b.enabled) && !device.approvedIntegration && device.mode === "PRODUCTION") {
      throw fail("Approve the SIM Hosting integration before enabling production execution.", 400);
    }
    device.enabled = Boolean(b.enabled);
  }
  device.lastSyncAt = new Date();
  device.updatedBy = req.user?._id || null;
  await device.save();

  if (b.enabled !== undefined && prevEnabled !== device.enabled) {
    await logDeviceActivity({
      deviceId: device._id,
      deviceCode: device.deviceCode,
      eventType: device.enabled ? "REMOTE_ENABLED" : "REMOTE_DISABLED",
      message: device.enabled
        ? "Device remotely ENABLED by Head Office (sandbox/monitoring only; real data execution remains disabled)."
        : "Device remotely DISABLED by Head Office.",
    });
  }

  return sanitizeSimDevice(device);
}

async function rotateSimDeviceToken(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid device ID.");
  const device = await SddeSimDevice.findById(id);
  if (!device) throw fail("SIM device not found.", 404);
  const rawAuthToken = `sdsim_${crypto.randomBytes(20).toString("hex")}`;
  device.authTokenHash = hashToken(rawAuthToken);
  device.credentialStatus = "ACTIVE";
  device.credentialRevokedAt = null;
  device.updatedBy = req.user?._id || null;
  await device.save();

  await logDeviceActivity({
    deviceId: device._id,
    deviceCode: device.deviceCode,
    eventType: "CREDENTIAL_ROTATED",
    message: "Device authentication credential rotated by Head Office. Previous token invalidated.",
  });
  await writeAudit(req, {
    action: "SDDE_SIM_DEVICE_TOKEN_ROTATED",
    entityType: "SddeSimDevice",
    entityId: device._id,
    mode: device.mode,
    summary: `Rotated authentication token for device ${device.deviceCode}`,
  });

  const safeDevice = sanitizeSimDevice(device);
  return {
    device: safeDevice,
    oneTimeDeviceAuthToken: rawAuthToken,
    pairingCredentials: {
      deviceLabel: safeDevice.label,
      deviceCode: safeDevice.deviceCode,
      oneTimeDeviceAuthToken: rawAuthToken,
      apiBaseUrl: "https://api.servicepay.ng/api/sdde",
    },
  };
}

async function revokeSimDeviceCredentials(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid device ID.");
  const device = await SddeSimDevice.findById(id);
  if (!device) throw fail("SIM device not found.", 404);
  device.credentialStatus = "REVOKED";
  device.credentialRevokedAt = new Date();
  device.enabled = false;
  device.onlineStatus = "OFFLINE";
  device.updatedBy = req.user?._id || null;
  await device.save();

  await logDeviceActivity({
    deviceId: device._id,
    deviceCode: device.deviceCode,
    eventType: "CREDENTIAL_REVOKED",
    status: "WARN",
    message: clean(req.body?.reason, 300) || "Device credentials revoked and disabled by Head Office.",
  });
  await writeAudit(req, {
    action: "SDDE_SIM_DEVICE_REVOKED",
    entityType: "SddeSimDevice",
    entityId: device._id,
    mode: device.mode,
    summary: `Revoked credentials for device ${device.deviceCode}`,
  });

  return sanitizeSimDevice(device);
}

async function listSimDeviceActivityLogs(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid device ID.");
  const limit = Math.min(100, Math.max(1, Number(req.query?.limit || 40)));
  return SddeDeviceActivityLog.find({ deviceId: id }).sort({ createdAt: -1 }).limit(limit).lean();
}

function applyDeviceTelemetry(device, b = {}) {
  const now = new Date();
  if (b.deviceUid !== undefined && clean(b.deviceUid, 120)) device.deviceUid = clean(b.deviceUid, 120);
  if (b.deviceModel !== undefined) device.deviceModel = clean(b.deviceModel, 120);
  if (b.androidVersion !== undefined) device.androidVersion = clean(b.androidVersion, 60);
  if (b.appVersion !== undefined) device.appVersion = clean(b.appVersion, 60);
  if (b.networkOperator !== undefined) device.networkOperator = clean(b.networkOperator, 120);
  if (b.batteryLevel !== undefined && Number.isFinite(Number(b.batteryLevel))) {
    device.batteryLevel = Math.max(0, Math.min(100, Math.round(Number(b.batteryLevel))));
  }
  if (b.isCharging !== undefined) device.isCharging = Boolean(b.isCharging);
  const conn = String(b.connectivityType || "").toUpperCase();
  if (["WIFI", "CELLULAR", "ETHERNET", "NONE", "UNKNOWN"].includes(conn)) {
    device.connectivityType = conn;
  }
  device.lastHeartbeatAt = now;
  device.lastSyncAt = now;
  device.onlineStatus = "ONLINE";
  let score = 100;
  if (device.batteryLevel !== null && device.batteryLevel < 20 && !device.isCharging) score -= 25;
  if (device.connectivityType === "NONE" || device.connectivityType === "UNKNOWN") score -= 30;
  device.healthScore = Math.max(0, score);
}

async function pairControllerDevice(req) {
  const device = await authenticateControllerDevice(req);
  const b = req.body || {};
  applyDeviceTelemetry(device, b);
  device.pairedAt = new Date();
  device.lastError = "";
  await device.save();

  await logDeviceActivity({
    deviceId: device._id,
    deviceCode: device.deviceCode,
    eventType: "PAIRED",
    message: `Paired Android device ${device.deviceUid || "unknown"} (${device.deviceModel || "Android"}, network: ${device.networkOperator || device.network}).`,
    metadata: {
      deviceUid: device.deviceUid,
      deviceModel: device.deviceModel,
      androidVersion: device.androidVersion,
      appVersion: device.appVersion,
      connectivityType: device.connectivityType,
      batteryLevel: device.batteryLevel,
    },
  });

  return {
    paired: true,
    serverTime: new Date().toISOString(),
    device: sanitizeSimDevice(device),
    policy: {
      mode: "SANDBOX",
      realDataExecutionEnabled: false,
      adapterStatus: "DISABLED_AWAITING_APPROVAL",
      notice: "Real data-transfer execution is disabled until an authorized telecom or supplier integration is verified and approved.",
    },
  };
}

async function controllerHeartbeat(req) {
  const device = await authenticateControllerDevice(req);
  const b = req.body || {};
  applyDeviceTelemetry(device, b);
  await device.save();

  await logDeviceActivity({
    deviceId: device._id,
    deviceCode: device.deviceCode,
    eventType: "HEARTBEAT",
    message: `Heartbeat OK — battery ${device.batteryLevel ?? "?"}%${device.isCharging ? " (charging)" : ""}, ${device.connectivityType}, carrier ${device.networkOperator || "n/a"}.`,
    metadata: {
      batteryLevel: device.batteryLevel,
      isCharging: device.isCharging,
      connectivityType: device.connectivityType,
      networkOperator: device.networkOperator,
    },
  });

  return {
    ok: true,
    serverTime: new Date().toISOString(),
    enabled: Boolean(device.enabled),
    credentialStatus: device.credentialStatus,
    actualConnectionStatus: "ONLINE",
    realDataExecutionEnabled: false,
    adapterStatus: device.adapterStatus || "DISABLED_AWAITING_APPROVAL",
    device: sanitizeSimDevice(device),
  };
}

async function controllerConnectionTest(req) {
  const device = await authenticateControllerDevice(req);
  applyDeviceTelemetry(device, req.body || {});
  await device.save();

  await logDeviceActivity({
    deviceId: device._id,
    deviceCode: device.deviceCode,
    eventType: "CONNECTION_TEST",
    message: `Connection test succeeded from ${device.deviceModel || "Android Controller"} (${device.connectivityType}).`,
  });

  return {
    ok: true,
    authenticated: true,
    deviceCode: device.deviceCode,
    network: device.network,
    enabled: Boolean(device.enabled),
    mode: "SANDBOX",
    realDataExecutionEnabled: false,
    serverTime: new Date().toISOString(),
    message: "Secure connection verified. Real data-transfer execution remains disabled (Sandbox only).",
  };
}

async function controllerSandboxSimulate(req) {
  const device = await authenticateControllerDevice(req);
  if (!device.enabled) {
    throw fail("This Android Controller device is remotely disabled by Head Office.", 403, "DEVICE_REMOTELY_DISABLED");
  }
  const b = req.body || {};
  const network = normNetwork(b.network || device.network) || device.network;
  const settings = await getOrInitSettings();
  const requestedRoute = clean(b.sandboxRoute || settings.sandboxExecutionRoute || "SERVICEPAY_DIRECT_INVENTORY", 60).toUpperCase();
  const isDirectInv = requestedRoute === "SERVICEPAY_DIRECT_INVENTORY" || requestedRoute === "SERVICEPAY_DIRECT_DATA";

  const result = await executeDataTransaction(
    {
      ...req,
      body: {
        ...b,
        network,
        sandboxRoute: requestedRoute,
        planCode: clean(b.planCode || `${network}_1GB_SME`, 40).toUpperCase(),
        recipientPhone: clean(b.recipientPhone || "08030001234", 32),
        volumeMb: Math.max(1, Number(b.volumeMb || 1024)),
        requireInventoryStrict: b.requireInventoryStrict !== undefined ? Boolean(b.requireInventoryStrict) : isDirectInv,
        simulatedOutcome: clean(b.simulatedOutcome || "SUCCESS", 40).toUpperCase(),
        idempotencyKey: clean(b.idempotencyKey || `ctrl-${device.deviceCode}-${Date.now()}`, 120),
      },
      user: { _id: device.createdBy || null, role: "ANDROID_CONTROLLER" },
    },
    { forceMode: "SANDBOX", channel: "SANDBOX_SIMULATOR" }
  );

  device.transactionCount = (device.transactionCount || 0) + 1;
  device.lastHeartbeatAt = new Date();
  device.lastSyncAt = new Date();
  await device.save();

  await logDeviceActivity({
    deviceId: device._id,
    deviceCode: device.deviceCode,
    eventType: "SANDBOX_SIMULATION",
    message: `Sandbox simulation ${result.transaction?.reference || ""} (${network}) -> ${result.transaction?.status || "UNKNOWN"} (no real wallet debit or data transfer).`,
    metadata: {
      reference: result.transaction?.reference || "",
      network,
      status: result.transaction?.status || "",
      providerUsed: result.transaction?.providerUsed || "",
    },
  });

  return {
    sandboxOnly: true,
    realDataExecutionEnabled: false,
    transaction: result.transaction,
    deviceTransactionCount: device.transactionCount,
  };
}

async function controllerListOwnLogs(req) {
  const device = await authenticateControllerDevice(req);
  const limit = Math.min(50, Math.max(1, Number(req.query?.limit || 25)));
  return SddeDeviceActivityLog.find({ deviceId: device._id }).sort({ createdAt: -1 }).limit(limit).lean();
}

// ---------- PRICING & PROFIT MANAGEMENT ----------
function enrichPricingRule(rule) {
  const obj = typeof rule?.toObject === "function" ? rule.toObject() : { ...rule };
  const volGb = Math.max(0.001, Number(obj.volumeMb || 1024) / 1024);
  const cost = Number(obj.costPrice || 0);
  const sell = Number(obj.sellingPriceNormal || 0);
  const unitProfit = roundMoney(sell - cost);
  obj.unitProfit = unitProfit;
  obj.profitPerGb = roundMoney(unitProfit / volGb);
  obj.profitMarginPercent = sell > 0 ? roundMoney((unitProfit / sell) * 100) : 0;
  return obj;
}

async function listPricingRules(req) {
  const mode = String(req.query?.mode || "SANDBOX").toUpperCase() === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";
  const rows = await SddePricingRule.find({ mode }).sort({ network: 1, volumeMb: 1 }).lean();
  return rows.map(enrichPricingRule);
}

async function upsertPricingRule(req) {
  const b = req.body || {};
  const mode = String(b.mode || "SANDBOX").toUpperCase() === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";
  const network = normNetwork(b.network);
  const category = String(b.category || "SME").toUpperCase();
  const planCode = clean(b.planCode, 40).toUpperCase();
  const planName = clean(b.planName, 140);
  const supplierName = clean(b.supplierName || "ServicePay Direct Inventory", 160);
  const volumeMb = Number(b.volumeMb);
  const costPrice = Number(b.costPrice);
  const sellingPriceNormal = Number(b.sellingPriceNormal);
  const sellingPriceAggregator = Number(b.sellingPriceAggregator ?? sellingPriceNormal);
  const sellingPriceMerchant = Number(b.sellingPriceMerchant ?? sellingPriceNormal);
  const sellingPriceReseller = Number(b.sellingPriceReseller ?? sellingPriceNormal);
  const minProfitMargin = Math.max(0, Number(b.minProfitMargin ?? 0));

  if (!network || !DATA_CATEGORIES.includes(category) || !planCode || !planName) {
    throw fail("Network, category, planCode, and planName are required.");
  }
  if (!Number.isFinite(volumeMb) || volumeMb <= 0) throw fail("volumeMb must be positive.");
  if (!Number.isFinite(costPrice) || !Number.isFinite(sellingPriceNormal)) throw fail("Valid cost and selling prices are required.");
  if (sellingPriceNormal - costPrice < minProfitMargin) {
    throw fail(`Normal selling price must preserve minimum profit margin of ₦${minProfitMargin}.`, 400);
  }

  const rule = await SddePricingRule.findOneAndUpdate(
    { mode, network, category, planCode },
    {
      $set: {
        planName,
        supplierName,
        volumeMb,
        validityDays: Math.max(1, Number(b.validityDays || 30)),
        costPrice: roundMoney(costPrice),
        sellingPriceNormal: roundMoney(sellingPriceNormal),
        sellingPriceAggregator: roundMoney(sellingPriceAggregator),
        sellingPriceMerchant: roundMoney(sellingPriceMerchant),
        sellingPriceReseller: roundMoney(sellingPriceReseller),
        minProfitMargin: roundMoney(minProfitMargin),
        providerPriority: Array.isArray(b.providerPriority)
          ? b.providerPriority.filter((p) => PROVIDERS.includes(p))
          : [],
        active: b.active !== false,
        updatedBy: req.user?._id || null,
      },
    },
    { upsert: true, new: true }
  );

  await writeAudit(req, {
    action: "SDDE_PRICING_UPSERTED",
    entityType: "SddePricingRule",
    entityId: rule._id,
    mode,
    summary: `Configured ${mode} pricing for ${network} ${planCode} (${planName}, supplier=${supplierName}): cost=₦${costPrice}, normal=₦${sellingPriceNormal}`,
  });
  return enrichPricingRule(rule);
}

async function updatePricingRuleStatus(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid pricing rule ID.");
  const rule = await SddePricingRule.findById(id);
  if (!rule) throw fail("Pricing rule not found.", 404);
  if (req.body?.active !== undefined) rule.active = Boolean(req.body.active);
  if (req.body?.supplierName !== undefined) rule.supplierName = clean(req.body.supplierName, 160);
  if (req.body?.costPrice !== undefined && Number.isFinite(Number(req.body.costPrice))) {
    rule.costPrice = roundMoney(Number(req.body.costPrice));
  }
  if (req.body?.sellingPriceNormal !== undefined && Number.isFinite(Number(req.body.sellingPriceNormal))) {
    rule.sellingPriceNormal = roundMoney(Number(req.body.sellingPriceNormal));
  }
  rule.updatedBy = req.user?._id || null;
  await rule.save();
  await writeAudit(req, {
    action: "SDDE_PRICING_UPDATED",
    entityType: "SddePricingRule",
    entityId: rule._id,
    mode: rule.mode,
    summary: `Updated pricing rule ${rule.network} ${rule.planCode} (active=${rule.active})`,
  });
  return enrichPricingRule(rule);
}

async function getProfitReport(req) {
  const mode = String(req.query?.mode || "SANDBOX").toUpperCase() === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";
  const period = String(req.query?.period || "monthly").toLowerCase();
  const now = new Date();
  let start = new Date(now.getFullYear(), now.getMonth(), 1);
  let end = now;

  if (period === "daily") {
    start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  } else if (period === "weekly") {
    start = new Date(now.getTime() - 7 * 24 * 3600 * 1000);
  } else if (period === "yearly") {
    start = new Date(now.getFullYear(), 0, 1);
  } else if (period === "custom" && req.query?.from && req.query?.to) {
    start = new Date(req.query.from);
    end = new Date(req.query.to);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw fail("Invalid custom date range.");
  }

  const byNetwork = await SddeTransaction.aggregate([
    { $match: { mode, status: "SUCCESS", createdAt: { $gte: start, $lte: end } } },
    {
      $group: {
        _id: "$network",
        transactions: { $sum: 1 },
        volumeMb: { $sum: "$volumeMb" },
        revenue: { $sum: "$sellingPrice" },
        cost: { $sum: "$costPrice" },
        grossProfit: { $sum: "$grossProfit" },
      },
    },
    { $sort: { revenue: -1 } },
  ]);

  const totals = byNetwork.reduce(
    (acc, r) => ({
      transactions: acc.transactions + r.transactions,
      volumeGb: roundMoney(acc.volumeGb + r.volumeMb / 1024),
      revenue: roundMoney(acc.revenue + r.revenue),
      cost: roundMoney(acc.cost + r.cost),
      grossProfit: roundMoney(acc.grossProfit + r.grossProfit),
    }),
    { transactions: 0, volumeGb: 0, revenue: 0, cost: 0, grossProfit: 0 }
  );

  return {
    mode,
    isSandbox: mode === "SANDBOX",
    profitLabel: mode === "SANDBOX" ? "Simulated Gross Profit" : "Actual Gross Profit",
    revenueLabel: mode === "SANDBOX" ? "Simulated Revenue" : "Actual Production Revenue",
    period,
    from: start.toISOString(),
    to: end.toISOString(),
    commissionDistributionActive: false, // Preserves global commission pause
    totals,
    byNetwork: byNetwork.map((r) => ({
      network: r._id,
      transactions: r.transactions,
      volumeGb: roundMoney(r.volumeMb / 1024),
      revenue: roundMoney(r.revenue),
      cost: roundMoney(r.cost),
      grossProfit: roundMoney(r.grossProfit),
    })),
  };
}

// ---------- SMART DATA ROUTING ENGINE ----------
async function resolveProviderCandidates({ settings, network, planRule, mode, requestedRoute = "" }) {
  const netCfg = settings.networkRouting?.[network] || {};
  if (netCfg.enabled === false) {
    throw fail(`Data routing is currently disabled for ${network}.`, 503, "NETWORK_DISABLED");
  }

  const isEligible = (pName) => {
    const pCfg = settings.providers?.[pName];
    if (!pCfg) return mode === "SANDBOX" && pName === "SERVICEPAY_DIRECT_INVENTORY";
    if (mode === "SANDBOX") return pCfg.sandboxEnabled !== false;
    return Boolean(pCfg.enabled && pCfg.productionVerified);
  };

  let ordered = [];
  const explicitSandboxRoute =
    mode === "SANDBOX"
      ? String(requestedRoute || settings.sandboxExecutionRoute || "").toUpperCase()
      : "";

  if (
    mode === "SANDBOX" &&
    explicitSandboxRoute &&
    explicitSandboxRoute !== "AUTO_ROUTING" &&
    PROVIDERS.includes(explicitSandboxRoute)
  ) {
    // Explicit sandbox route selection: clearly separates Direct Inventory from Telecom Abode / VTUGATE
    ordered = [explicitSandboxRoute];
  } else if (netCfg.strategy === "MANUAL" && netCfg.manualProvider) {
    ordered = [netCfg.manualProvider];
  } else if (planRule?.providerPriority?.length) {
    ordered = [...planRule.providerPriority];
  } else if (netCfg.strategy === "INVENTORY_BASED") {
    const hasInv = await SddeInventory.exists({
      mode,
      network,
      status: { $in: ["ACTIVE", "LOW_STOCK"] },
      availableQuantity: { $gt: 0 },
    });
    ordered = hasInv
      ? ["SERVICEPAY_DIRECT_INVENTORY", "SERVICEPAY_DIRECT_DATA", netCfg.primaryProvider, netCfg.secondaryProvider]
      : [netCfg.primaryProvider, netCfg.secondaryProvider, "SERVICEPAY_DIRECT_INVENTORY"];
  } else if (netCfg.strategy === "HEALTH_BASED") {
    ordered = [...PROVIDERS].sort((a, b) => {
      const ha = settings.providers?.[a]?.healthStatus === "HEALTHY" ? 0 : 1;
      const hb = settings.providers?.[b]?.healthStatus === "HEALTHY" ? 0 : 1;
      return ha - hb || (settings.providers?.[a]?.avgLatencyMs || 9999) - (settings.providers?.[b]?.avgLatencyMs || 9999);
    });
  } else {
    ordered = [netCfg.primaryProvider, netCfg.secondaryProvider, "SERVICEPAY_DIRECT_INVENTORY"];
  }

  const unique = [...new Set(ordered.filter((p) => p && PROVIDERS.includes(p) && isEligible(p)))];
  if (!unique.length) {
    throw fail(`No eligible ${mode} data provider is available for ${network}.`, 503, "NO_ELIGIBLE_PROVIDER");
  }
  return {
    candidates: unique,
    autoFallbackOnDefinitiveFailure: Boolean(netCfg.autoFallbackOnDefinitiveFailure),
  };
}

// ---------- EXECUTE SANDBOX / DIRECT DATA TRANSACTION (IDEMPOTENT & ATOMIC) ----------
async function executeDataTransaction(req, options = {}) {
  const settings = await getOrInitSettings();
  if (settings.emergencyKillSwitch) {
    throw fail(
      `SDDE Emergency Kill Switch is active: ${settings.emergencyKillSwitchReason || "Operations paused by Head Office."}`,
      503,
      "SDDE_KILL_SWITCH_ACTIVE"
    );
  }

  const b = req.body || {};
  const mode = String(options.forceMode || b.mode || settings.mode || "SANDBOX").toUpperCase() === "PRODUCTION"
    ? "PRODUCTION"
    : "SANDBOX";

  if (mode === "PRODUCTION" && (!settings.productionEnabled || !settings.liveRoutingEnabled)) {
    throw fail(
      "ServicePay Direct Data Engine is in Sandbox Mode. Production vending is disabled until verified and explicitly activated by Head Office.",
      503,
      "SDDE_PRODUCTION_DISABLED"
    );
  }

  const network = normNetwork(b.network);
  const category = String(b.category || "SME").toUpperCase();
  const planCode = clean(b.planCode || "MTN_1GB_SME", 40).toUpperCase();
  const recipientPhone = clean(b.recipientPhone, 32);
  const idempotencyKey = clean(b.idempotencyKey || req.headers?.["x-idempotency-key"] || "", 120) || undefined;

  if (!network) throw fail("Valid network (MTN, AIRTEL, GLO, 9MOBILE) is required.");
  if (recipientPhone.replace(/\D/g, "").length < 10) throw fail("Valid recipient phone number is required.");

  // 1. Idempotency check — prevents duplicate data delivery & duplicate deductions!
  if (idempotencyKey) {
    const existing = await SddeTransaction.findOne({ idempotencyKey }).lean();
    if (existing) {
      return { deduplicated: true, transaction: existing };
    }
  }

  const planRule = await SddePricingRule.findOne({ mode, network, planCode, active: true }).lean();
  const volumeMb = Number(b.volumeMb || planRule?.volumeMb || 1024);
  const costPrice = roundMoney(b.costPrice ?? planRule?.costPrice ?? 250);
  const sellingPrice = roundMoney(b.sellingPrice ?? planRule?.sellingPriceNormal ?? 300);

  const requestedRoute = clean(b.sandboxRoute || b.providerOverride || "", 60).toUpperCase();
  const { candidates, autoFallbackOnDefinitiveFailure } = await resolveProviderCandidates({
    settings,
    network,
    planRule,
    mode,
    requestedRoute,
  });

  // 2. Atomic inventory reservation when using SERVICEPAY_DIRECT_INVENTORY / SERVICEPAY_DIRECT_DATA
  let reservedInv = null;
  const qtyGb = roundMoney(volumeMb / 1024);
  const directInventoryProvider =
    candidates[0] === "SERVICEPAY_DIRECT_INVENTORY" || candidates[0] === "SERVICEPAY_DIRECT_DATA";
  const requireInventory = Boolean(b.useInventory || directInventoryProvider);
  if (requireInventory) {
    reservedInv = await reserveInventoryAtomic({
      mode,
      network,
      category: DATA_CATEGORIES.includes(category) ? category : "SME",
      quantity: qtyGb,
      inventoryId: b.inventoryId || null,
    });
    const strict = directInventoryProvider ? b.requireInventoryStrict !== false : Boolean(b.requireInventoryStrict);
    if (!reservedInv && strict) {
      throw fail(`Insufficient ${mode} inventory for ${network} ${category} (${qtyGb} GB required).`, 409, "INSUFFICIENT_INVENTORY");
    }
  }

  const reference = `SDDE-${mode === "SANDBOX" ? "SBX" : "PRD"}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
  const startMs = Date.now();

  let tx;
  try {
    tx = await SddeTransaction.create({
      reference,
      idempotencyKey,
      mode,
      channel: options.channel || (mode === "SANDBOX" ? "SANDBOX_SIMULATOR" : "ADMIN"),
      customerId: options.customerId || req.user?._id || null,
      customerName: clean(b.customerName || options.customerName || req.user?.fullName || "Sandbox Test Customer", 160),
      recipientPhone,
      network,
      category: DATA_CATEGORIES.includes(category) ? category : "SME",
      planCode,
      planName: clean(b.planName || planRule?.planName || `${network} ${volumeMb}MB`, 140),
      volumeMb,
      providerUsed: candidates[0],
      attemptedProviders: [],
      costPrice,
      sellingPrice,
      grossProfit: 0,
      walletBalanceBefore: options.walletBalanceBefore ?? (mode === "SANDBOX" ? 50000 : null),
      walletBalanceAfter: options.walletBalanceAfter ?? (mode === "SANDBOX" ? 50000 : null), // Sandbox never deducts real wallet
      status: "PROCESSING",
      inventoryId: reservedInv?._id || null,
      inventoryQuantityDeducted: reservedInv ? qtyGb : 0,
      inventoryState: reservedInv ? "RESERVED" : "NONE",
      resellerClientId: options.resellerClientId || null,
      createdBy: req.user?._id || null,
    });
  } catch (err) {
    if (reservedInv) await releaseInventoryReservationAtomic(reservedInv._id, qtyGb);
    if (err.code === 11000 && idempotencyKey) {
      const existing = await SddeTransaction.findOne({ idempotencyKey }).lean();
      if (existing) return { deduplicated: true, transaction: existing };
    }
    throw err;
  }

  // 3. Execute across candidate providers with STRICT definitive-failure-only fallback
  const simulatedOutcomes = Array.isArray(b.simulatedProviderOutcomes) ? b.simulatedProviderOutcomes : null;
  let finalResult = null;
  let finalProvider = candidates[0];

  for (let i = 0; i < candidates.length; i++) {
    const providerName = candidates[i];
    finalProvider = providerName;
    tx.attemptedProviders.push(providerName);
    const adapter = getProviderAdapter(providerName);
    const outcomeHint = simulatedOutcomes ? simulatedOutcomes[i] : b.simulatedOutcome;

    const result = await adapter.purchaseData({
      mode,
      network,
      planCode,
      recipientPhone,
      reference,
      simulatedOutcome: outcomeHint,
      providerConfig: settings.providers?.[providerName],
    });
    finalResult = result;

    if (result.status === "SUCCESS") {
      break;
    }

    // CRITICAL SAFETY RULE: NEVER retry or reroute PENDING, TIMEOUT, or AMBIGUOUS transactions!
    if (!result.definitiveFailure) {
      break;
    }

    // Only fallback if explicitly enabled AND previous provider definitively confirmed non-fulfillment
    if (!autoFallbackOnDefinitiveFailure) {
      break;
    }
  }

  tx.providerUsed = finalProvider;
  tx.providerReference = finalResult?.providerReference || "";
  tx.status = finalResult?.status || "FAILED";
  tx.statusMessage = clean(finalResult?.message || "", 500);
  tx.reconciliationRequired = Boolean(finalResult?.reconciliationRequired || tx.status === "AMBIGUOUS_TIMEOUT" || tx.status === "PENDING");
  tx.processingDurationMs = Math.max(1, Date.now() - startMs + (finalResult?.latencyMs || 0));

  if (tx.status === "SUCCESS") {
    tx.grossProfit = roundMoney(tx.sellingPrice - tx.costPrice);
    if (reservedInv && tx.inventoryState === "RESERVED") {
      await commitInventoryReservationAtomic(reservedInv._id, qtyGb);
      tx.inventoryState = "CONSUMED";
    }
  } else if (tx.status === "FAILED" && finalResult?.definitiveFailure) {
    if (reservedInv && tx.inventoryState === "RESERVED") {
      await releaseInventoryReservationAtomic(reservedInv._id, qtyGb);
      tx.inventoryState = "RELEASED";
    }
  }
  // Note: On AMBIGUOUS_TIMEOUT / PENDING, inventoryState stays RESERVED until reconciled!

  await tx.save();
  await writeAudit(req, {
    action: "SDDE_TRANSACTION_EXECUTED",
    entityType: "SddeTransaction",
    entityId: tx._id,
    mode,
    summary: `[${mode}] ${reference} ${network} ${planCode} via ${tx.providerUsed} -> ${tx.status}`,
    metadata: { attemptedProviders: tx.attemptedProviders, reconciliationRequired: tx.reconciliationRequired },
  });

  return { deduplicated: false, transaction: tx.toObject() };
}

// ---------- UNIFIED TRANSACTIONS, REQUERY, IDEMPOTENT REFUND, MARK SUCCESS, WEBHOOKS ----------
async function listTransactions(req) {
  const mode = String(req.query?.mode || "SANDBOX").toUpperCase() === "PRODUCTION" ? "PRODUCTION" : "SANDBOX";
  const filter = { mode };
  if (req.query?.network) {
    const n = normNetwork(req.query.network);
    if (n) filter.network = n;
  }
  if (req.query?.status) filter.status = String(req.query.status).toUpperCase();
  if (req.query?.provider) filter.providerUsed = String(req.query.provider).toUpperCase();
  if (req.query?.search) {
    const rx = new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ reference: rx }, { recipientPhone: rx }, { customerName: rx }, { providerReference: rx }];
  }
  const limit = Math.min(200, Math.max(1, Number(req.query?.limit || 50)));
  return SddeTransaction.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
}

async function requeryTransaction(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid transaction ID.");
  const tx = await SddeTransaction.findById(id);
  if (!tx) throw fail("Transaction not found.", 404);

  const adapter = getProviderAdapter(tx.providerUsed);
  const check = await adapter.checkTransactionStatus({ transaction: tx });
  await writeAudit(req, {
    action: "SDDE_TRANSACTION_REQUERIED",
    entityType: "SddeTransaction",
    entityId: tx._id,
    mode: tx.mode,
    summary: `Requeried ${tx.reference} (${tx.providerUsed}) -> ${check.status}`,
  });
  return { transaction: tx.toObject(), providerCheck: check };
}

async function manualRefundTransaction(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid transaction ID.");
  const reason = clean(req.body?.reason, 500);
  if (!reason) throw fail("A clear refund reason is required.");

  // Atomic idempotent refund guard: cannot refund twice or refund a SUCCESS transaction without explicit reversal
  const existing = await SddeTransaction.findById(id);
  if (!existing) throw fail("Transaction not found.", 404);
  if (existing.status === "REFUNDED" || existing.refundReference) {
    return { alreadyRefunded: true, transaction: existing.toObject() };
  }
  if (existing.status === "SUCCESS") {
    throw fail("Cannot manually refund an already confirmed SUCCESS transaction.", 409, "ALREADY_SUCCESSFUL");
  }

  const unresolvedProvider = existing.status === "AMBIGUOUS_TIMEOUT" || existing.status === "PENDING";
  const refundRef = `SDDE-RFD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

  const willReleaseInventory =
    Boolean(existing.inventoryId) && Number(existing.inventoryQuantityDeducted || 0) > 0 && existing.inventoryState === "RESERVED";

  const updated = await SddeTransaction.findOneAndUpdate(
    { _id: id, status: { $nin: ["REFUNDED", "SUCCESS"] }, refundReference: "" },
    {
      $set: {
        status: "REFUNDED",
        refundReference: refundRef,
        refundedAt: new Date(),
        refundedBy: req.user?._id || null,
        refundReason: reason,
        reconciliationRequired: unresolvedProvider, // Keep flagged if provider outcome was unresolved!
        ...(willReleaseInventory ? { inventoryState: "RELEASED" } : {}),
      },
    },
    { new: true }
  );
  if (!updated) {
    const fresh = await SddeTransaction.findById(id).lean();
    return { alreadyRefunded: true, transaction: fresh };
  }

  if (willReleaseInventory) {
    await releaseInventoryReservationAtomic(updated.inventoryId, updated.inventoryQuantityDeducted);
  }

  await writeAudit(req, {
    action: "SDDE_MANUAL_REFUND",
    entityType: "SddeTransaction",
    entityId: updated._id,
    mode: updated.mode,
    summary: `Manual refund ${refundRef} on ${updated.reference} (unresolvedFlag=${unresolvedProvider}): ${reason}`,
  });

  return { alreadyRefunded: false, transaction: updated.toObject() };
}

async function markTransactionSuccessful(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid transaction ID.");
  const evidence = clean(req.body?.evidence, 500);
  if (!evidence) throw fail("Verified fulfillment evidence is required before marking a transaction successful.");

  const tx = await SddeTransaction.findById(id);
  if (!tx) throw fail("Transaction not found.", 404);
  if (tx.status === "SUCCESS") return tx.toObject();
  if (tx.status === "REFUNDED") {
    throw fail("Cannot mark an already REFUNDED transaction successful without financial reconciliation.", 409);
  }

  tx.status = "SUCCESS";
  tx.grossProfit = roundMoney(tx.sellingPrice - tx.costPrice);
  tx.reconciliationRequired = false;
  tx.markedSuccessfulAt = new Date();
  tx.markedSuccessfulBy = req.user?._id || null;
  tx.markedSuccessfulEvidence = evidence;
  await tx.save();

  if (tx.inventoryId && tx.inventoryQuantityDeducted > 0 && tx.inventoryState === "RESERVED") {
    await commitInventoryReservationAtomic(tx.inventoryId, tx.inventoryQuantityDeducted);
    tx.inventoryState = "CONSUMED";
    await tx.save();
  }

  await writeAudit(req, {
    action: "SDDE_MARKED_SUCCESSFUL",
    entityType: "SddeTransaction",
    entityId: tx._id,
    mode: tx.mode,
    summary: `Marked ${tx.reference} SUCCESS after verified fulfillment: ${evidence}`,
  });

  return tx.toObject();
}

async function processProviderWebhook({ rawBody, signatureHeader, secret, providerName }) {
  const sig = verifyWebhookSignature(rawBody, signatureHeader, secret);
  if (!sig.ok) throw fail(sig.reason, 401, "INVALID_WEBHOOK_SIGNATURE");

  const payload = JSON.parse(rawBody);
  const eventId = clean(payload.eventId || payload.id, 120);
  const reference = clean(payload.reference, 120).toUpperCase();
  const status = String(payload.status || "").toUpperCase();
  if (!eventId || !reference) throw fail("Webhook eventId and reference are required.", 400);

  const tx = await SddeTransaction.findOne({ reference });
  if (!tx) throw fail("Referenced transaction not found.", 404);

  // Replay protection
  if (tx.webhookEventsProcessed.includes(eventId)) {
    return { duplicateEvent: true, transaction: tx.toObject() };
  }
  tx.webhookEventsProcessed.push(eventId);

  // Late provider success after refund -> flag lateFulfillmentFlag + reconciliationRequired (NEVER silently overwrite REFUNDED!)
  if (status === "SUCCESS" && tx.status === "REFUNDED") {
    tx.lateFulfillmentFlag = true;
    tx.reconciliationRequired = true;
    tx.statusMessage = `Late provider SUCCESS webhook (${eventId}) received after REFUNDED — manual reconciliation required.`;
  } else if (status === "SUCCESS" && ["PENDING", "PROCESSING", "AMBIGUOUS_TIMEOUT"].includes(tx.status)) {
    tx.status = "SUCCESS";
    tx.grossProfit = roundMoney(tx.sellingPrice - tx.costPrice);
    tx.reconciliationRequired = false;
    tx.providerReference = clean(payload.providerReference || tx.providerReference, 120);
    if (tx.inventoryId && tx.inventoryQuantityDeducted > 0) {
      await commitInventoryReservationAtomic(tx.inventoryId, tx.inventoryQuantityDeducted);
    }
  } else if (status === "FAILED" && ["PENDING", "PROCESSING", "AMBIGUOUS_TIMEOUT"].includes(tx.status)) {
    tx.status = "FAILED";
    tx.reconciliationRequired = false;
    if (tx.inventoryId && tx.inventoryQuantityDeducted > 0) {
      await releaseInventoryReservationAtomic(tx.inventoryId, tx.inventoryQuantityDeducted);
    }
  }

  await tx.save();
  await writeAudit(null, {
    action: "SDDE_WEBHOOK_PROCESSED",
    entityType: "SddeTransaction",
    entityId: tx._id,
    mode: tx.mode,
    summary: `Processed ${providerName || tx.providerUsed} webhook ${eventId} (${status}) for ${tx.reference}`,
    metadata: { lateFulfillmentFlag: tx.lateFulfillmentFlag },
  });
  return { duplicateEvent: false, transaction: tx.toObject() };
}

// ---------- RESELLER API CLIENTS ----------
async function listResellerClients() {
  return SddeResellerClient.find({})
    .select("-apiKeyHash -webhookSecretEncrypted")
    .sort({ createdAt: -1 })
    .lean();
}

async function createResellerClient(req) {
  const b = req.body || {};
  const name = clean(b.name, 160);
  const contactEmail = clean(b.contactEmail, 160).toLowerCase();
  if (!name || !contactEmail) throw fail("Reseller name and contactEmail are required.");

  const clientCode = `SDRSL-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
  const rawApiKey = `sp_sdde_${crypto.randomBytes(24).toString("hex")}`;
  const rawWebhookSecret = `whsec_sdde_${crypto.randomBytes(20).toString("hex")}`;

  const client = await SddeResellerClient.create({
    clientCode,
    name,
    contactEmail,
    apiKeyPrefix: rawApiKey.slice(0, 14),
    apiKeyHash: hashToken(rawApiKey),
    webhookUrl: clean(b.webhookUrl, 400),
    webhookSecretEncrypted: encryptSecret(rawWebhookSecret),
    ipAllowlist: Array.isArray(b.ipAllowlist) ? b.ipAllowlist.map((ip) => clean(ip, 64)).filter(Boolean) : [],
    rateLimitPerMinute: Math.max(1, Math.min(6000, Number(b.rateLimitPerMinute || 60))),
    sandboxEnabled: true,
    productionEnabled: false, // Production reseller API disabled by default
    createdBy: req.user?._id || null,
  });

  await writeAudit(req, {
    action: "SDDE_RESELLER_CREATED",
    entityType: "SddeResellerClient",
    entityId: client._id,
    mode: "SANDBOX",
    summary: `Created Reseller API client ${name} (${clientCode}) — sandbox only`,
  });

  const safe = client.toObject();
  delete safe.apiKeyHash;
  delete safe.webhookSecretEncrypted;
  return { client: safe, oneTimeApiKey: rawApiKey, oneTimeWebhookSecret: rawWebhookSecret };
}

async function listAuditLogs(req) {
  const limit = Math.min(200, Math.max(1, Number(req.query?.limit || 50)));
  return SddeAuditLog.find({}).sort({ createdAt: -1 }).limit(limit).lean();
}

module.exports = {
  writeAudit,
  logDeviceActivity,
  authenticateControllerDevice,
  getOrInitSettings,
  sanitizeSettings,
  getOverview,
  updateSettings,
  listInventory,
  createInventory,
  reconcileInventory,
  reserveInventoryAtomic,
  commitInventoryReservationAtomic,
  releaseInventoryReservationAtomic,
  listSimDevices,
  registerSimDevice,
  updateSimDevice,
  rotateSimDeviceToken,
  revokeSimDeviceCredentials,
  listSimDeviceActivityLogs,
  computeActualConnectionStatus,
  pairControllerDevice,
  controllerHeartbeat,
  controllerConnectionTest,
  controllerSandboxSimulate,
  controllerListOwnLogs,
  listPricingRules,
  upsertPricingRule,
  updatePricingRuleStatus,
  getProfitReport,
  resolveProviderCandidates,
  executeDataTransaction,
  listTransactions,
  requeryTransaction,
  manualRefundTransaction,
  markTransactionSuccessful,
  processProviderWebhook,
  listResellerClients,
  createResellerClient,
  listAuditLogs,
};
