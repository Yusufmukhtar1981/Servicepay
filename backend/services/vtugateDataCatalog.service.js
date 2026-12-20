/**
 * VTUGATE Automatic & Manual Data Plan Synchronization + Strict Plan Matching
 *
 * Guarantees:
 *   - Discovers services dynamically via POST /api/v1/fetchallservices (never hardcodes service IDs or plan codes).
 *   - Always stores and uses `service_id` and `code` from the SAME returned plan row.
 *   - Imports MTN, Airtel, Glo, and 9mobile wherever supported.
 *   - Never deletes existing ServicePay plans when VTUGATE becomes unavailable.
 *   - Strict matching by network, size (MB), validity (days), category, and availability.
 *   - Never substitutes a smaller bundle or shorter validity.
 *   - Never automatically increases customer selling prices; blocks unprofitable routes unless explicitly approved.
 */

const AppSettings = require("../models/appSettings.model");
const vtugateClient = require("./vtugate.service");

const NETWORK_MAP = Object.freeze({
  mtn: { networkCode: "01", network: "MTN" },
  "01": { networkCode: "01", network: "MTN" },
  glo: { networkCode: "02", network: "Glo" },
  "02": { networkCode: "02", network: "Glo" },
  "9mobile": { networkCode: "03", network: "9mobile" },
  etisalat: { networkCode: "03", network: "9mobile" },
  t2mobile: { networkCode: "03", network: "9mobile" },
  "03": { networkCode: "03", network: "9mobile" },
  airtel: { networkCode: "04", network: "Airtel" },
  "04": { networkCode: "04", network: "Airtel" },
});

const normalizeNetworkInfo = (raw) => {
  const key = String(raw || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  return NETWORK_MAP[key] || null;
};

const normalizeCategory = (raw) => {
  const text = String(raw || "").trim().toLowerCase();
  if (!text) return "general";
  if (text.includes("sme2") || text.includes("sme 2")) return "sme2";
  if (text.includes("sme")) return "sme";
  if (text.includes("awoof")) return "awoof";
  if (text.includes("corporate") || text === "cg" || /\bcg\b/.test(text)) return "cg";
  if (text.includes("data gifting") || text === "dg" || /\bdg\b/.test(text)) return "dg";
  if (text.includes("data_share") || text.includes("datashare") || text.includes("data share")) return "data_share";
  if (text.includes("broadband") || text.includes("router") || text.includes("mifi")) return "broadband";
  if (text.includes("gifting")) return "gifting";
  return "general";
};

/**
 * Deterministic parser for Telecom Abode / ServicePay plan names, e.g.:
 *   "MTN 1GB SME (30 Days)", "1GB Monthly - 30", "60GB Broadband - 30"
 */
const parsePlanAttributes = (planName, explicitCategory = "") => {
  const text = String(planName || "").trim();
  const upper = text.toUpperCase();

  // Size in MB (decimal 1GB = 1000MB to match VTUGATE size_mb convention)
  let sizeMb = null;
  const tbMatch = /(\d+(?:\.\d+)?)\s*TB\b/i.exec(upper);
  const gbMatch = /(\d+(?:\.\d+)?)\s*GB\b/i.exec(upper);
  const mbMatch = /(\d+(?:\.\d+)?)\s*MB\b/i.exec(upper);
  if (tbMatch) sizeMb = Math.round(Number(tbMatch[1]) * 1_000_000);
  else if (gbMatch) sizeMb = Math.round(Number(gbMatch[1]) * 1000);
  else if (mbMatch) sizeMb = Math.round(Number(mbMatch[1]));

  // Validity in days
  let validityDays = null;
  const daysMatch = /(\d+)\s*DAY(?:S)?\b/i.exec(upper);
  const weeksMatch = /(\d+)\s*WEEK(?:S)?\b/i.exec(upper);
  const monthsMatch = /(\d+)\s*MONTH(?:S)?\b/i.exec(upper);
  const trailingDaysMatch = /-\s*(\d+)\s*$/.exec(upper);
  if (daysMatch) validityDays = Number(daysMatch[1]);
  else if (weeksMatch) validityDays = Number(weeksMatch[1]) * 7;
  else if (monthsMatch) validityDays = Number(monthsMatch[1]) * 30;
  else if (trailingDaysMatch) validityDays = Number(trailingDaysMatch[1]);
  else if (/\bDAILY\b/i.test(upper)) validityDays = 1;
  else if (/\bWEEKLY\b/i.test(upper)) validityDays = 7;
  else if (/\bMONTHLY\b/i.test(upper)) validityDays = 30;
  else if (/\bYEARLY\b|\bANNUAL\b/i.test(upper)) validityDays = 365;

  const category = normalizeCategory(explicitCategory || text);
  return { sizeMb, validityDays, category };
};

const categoriesCompatible = (targetCategory, candidateCategory) => {
  const a = normalizeCategory(targetCategory);
  const b = normalizeCategory(candidateCategory);
  if (a === "general" || b === "general") return true;
  if (a === b) return true;
  // SME and SME2 are compatible SME family; DG and Gifting are compatible gifting family
  if ((a === "sme" && b === "sme2") || (a === "sme2" && b === "sme")) return true;
  if ((a === "dg" && b === "gifting") || (a === "gifting" && b === "dg")) return true;
  return false;
};

/**
 * Normalize a single VTUGATE plan row returned by POST /api/v1/fetchdataplans.
 * ALWAYS reads `service_id` and `code` from the SAME plan row.
 */
const normalizeVtugatePlanRow = (row, serviceMeta = {}, syncedAtIso = new Date().toISOString()) => {
  if (!row || typeof row !== "object") return null;
  const planCode = String(row.code ?? "").trim();
  const rowServiceId = String(row.service_id ?? "").trim();
  const costPrice = Number(row.price);
  if (!planCode || !rowServiceId || !Number.isFinite(costPrice) || costPrice <= 0) {
    return null;
  }

  const netInfo = normalizeNetworkInfo(row.network_name || serviceMeta.network_name);
  if (!netInfo) return null;

  const name = String(row.name || `${netInfo.network} ${planCode}`).trim();
  const parsed = parsePlanAttributes(name, serviceMeta.data_type || row.data_type || "");
  const sizeMb = Number.isFinite(Number(row.size_mb)) && Number(row.size_mb) > 0
    ? Math.round(Number(row.size_mb))
    : parsed.sizeMb;
  const validityDays = Number.isFinite(Number(row.validity_days)) && Number(row.validity_days) > 0
    ? Math.round(Number(row.validity_days))
    : parsed.validityDays;
  const faceValue = row.face_value !== null && row.face_value !== undefined && Number.isFinite(Number(row.face_value))
    ? Number(row.face_value)
    : null;
  const deliveryRate = row.delivery_rate !== null && row.delivery_rate !== undefined && Number.isFinite(Number(row.delivery_rate))
    ? Number(row.delivery_rate)
    : null;

  return {
    provider: "VTUGATE",
    key: `VTUGATE:${rowServiceId}:${planCode}`,
    network: netInfo.network,
    networkCode: netInfo.networkCode,
    dataCategory: normalizeCategory(serviceMeta.data_type || row.data_type || parsed.category),
    planCode,
    serviceId: rowServiceId,
    queriedServiceId: String(serviceMeta.service_id ?? rowServiceId),
    name,
    sizeMb: sizeMb || null,
    validityDays: validityDays || null,
    costPrice,
    faceValue,
    deliveryRate,
    deliveryComment: String(row.delivery_comment || "").trim(),
    available: true,
    lastSyncedAt: syncedAtIso,
  };
};

/**
 * Synchronize all supported Nigerian Data plans from VTUGATE for the given mode (SANDBOX or LIVE).
 * Persists snapshot inside AppSettings (GLOBAL_SETTINGS.vtugateDataCatalog[mode]) without deleting
 * existing ServicePay plans if VTUGATE is unreachable.
 */
const syncVtugateDataPlans = async ({
  mode = "SANDBOX",
  client = vtugateClient,
  settingsModel = AppSettings,
  persist = true,
} = {}) => {
  const normalizedMode = client.normalizeMode(mode);
  const syncedAtIso = new Date().toISOString();

  const allServicesRes = await client.fetchAllServices({ mode: normalizedMode });
  const dataServices = (allServicesRes.services || []).filter((svc) => {
    const type = String(svc?.service_type || "").trim().toLowerCase();
    const net = normalizeNetworkInfo(svc?.network_name);
    return type === "data" && Boolean(net);
  });

  const byKey = new Map();
  const errors = [];
  const countsByNetwork = { MTN: 0, Airtel: 0, Glo: 0, "9mobile": 0 };

  for (const svc of dataServices) {
    try {
      const plansRes = await client.fetchDataPlans({
        mode: normalizedMode,
        serviceId: svc.service_id,
      });
      for (const row of plansRes.plans || []) {
        const normalized = normalizeVtugatePlanRow(row, svc, syncedAtIso);
        if (!normalized) continue;
        // Deduplicate by exact (serviceId, planCode), keeping lowest cost if duplicated
        const existing = byKey.get(normalized.key);
        if (!existing || normalized.costPrice < existing.costPrice) {
          byKey.set(normalized.key, normalized);
        }
      }
    } catch (err) {
      errors.push({
        serviceId: String(svc.service_id),
        network: String(svc.network_name || ""),
        dataType: String(svc.data_type || ""),
        message: String(err?.message || "Failed to fetch plans").slice(0, 180),
      });
    }
  }

  const plans = [...byKey.values()];
  for (const p of plans) {
    if (Object.hasOwn(countsByNetwork, p.network)) {
      countsByNetwork[p.network] += 1;
    }
  }

  const snapshot = {
    mode: normalizedMode,
    lastSyncedAt: syncedAtIso,
    discoveredServicesCount: dataServices.length,
    totalPlans: plans.length,
    countsByNetwork,
    errors,
    plans,
  };

  if (persist && settingsModel) {
    await settingsModel.findOneAndUpdate(
      { key: "GLOBAL_SETTINGS" },
      {
        $set: {
          [`vtugateDataCatalog.${normalizedMode}`]: snapshot,
        },
      },
      { upsert: true, new: false },
    );
  }

  return snapshot;
};

const getStoredVtugateCatalog = async ({
  mode = "SANDBOX",
  settingsModel = AppSettings,
} = {}) => {
  const normalizedMode = vtugateClient.normalizeMode(mode);
  const doc = await settingsModel
    .findOne({ key: "GLOBAL_SETTINGS" })
    .select(`vtugateDataCatalog.${normalizedMode}`)
    .lean();
  const stored = doc?.vtugateDataCatalog?.[normalizedMode];
  if (!stored || !Array.isArray(stored.plans)) {
    return {
      mode: normalizedMode,
      lastSyncedAt: null,
      discoveredServicesCount: 0,
      totalPlans: 0,
      countsByNetwork: { MTN: 0, Airtel: 0, Glo: 0, "9mobile": 0 },
      errors: [],
      plans: [],
    };
  }
  return stored;
};

/**
 * Strictly match a ServicePay / Telecom Abode plan to an eligible VTUGATE plan.
 *
 * Rules:
 *   1. Exact networkCode match required.
 *   2. Candidate must be available === true and have valid serviceId + planCode + costPrice > 0.
 *   3. Candidate sizeMb MUST be >= target sizeMb (NEVER substitute a smaller bundle).
 *      Exact size match is required unless target size is identical within ±5% (e.g. 1000MB vs 1024MB).
 *   4. Candidate validityDays MUST be >= target validityDays (NEVER substitute a shorter validity).
 *   5. Category must be compatible (SME, CG, Gifting, Awoof, etc.).
 *   6. Among qualifying candidates, prefer exact size + exact validity + highest delivery rate + lowest cost.
 */
const matchPlanToVtugate = (targetPlan, vtugatePlans = []) => {
  if (!targetPlan || !Array.isArray(vtugatePlans) || vtugatePlans.length === 0) {
    return { matched: false, reason: "NO_VTUGATE_PLANS_AVAILABLE", candidate: null };
  }

  const netInfo = normalizeNetworkInfo(targetPlan.networkCode || targetPlan.network);
  if (!netInfo) {
    return { matched: false, reason: "UNKNOWN_NETWORK", candidate: null };
  }

  const parsed = parsePlanAttributes(
    targetPlan.name || targetPlan.planName || "",
    targetPlan.dataCategory || targetPlan.category || "",
  );
  const targetSizeMb = Number.isFinite(Number(targetPlan.sizeMb)) && Number(targetPlan.sizeMb) > 0
    ? Number(targetPlan.sizeMb)
    : parsed.sizeMb;
  const targetValidityDays = Number.isFinite(Number(targetPlan.validityDays)) && Number(targetPlan.validityDays) > 0
    ? Number(targetPlan.validityDays)
    : parsed.validityDays;
  const targetCategory = parsed.category;

  if (!targetSizeMb || !targetValidityDays) {
    return {
      matched: false,
      reason: "TARGET_PLAN_ATTRIBUTES_INCOMPLETE",
      candidate: null,
    };
  }

  // Allow 1000MB <-> 1024MB equivalence, but NEVER smaller than 97.5% of target size
  const minAllowedSizeMb = Math.floor(targetSizeMb * 0.975);
  const maxAllowedSizeMb = Math.ceil(targetSizeMb * 1.03);

  const eligible = vtugatePlans.filter((cand) => {
    if (!cand || cand.available === false) return false;
    if (!cand.serviceId || !cand.planCode || !Number.isFinite(Number(cand.costPrice)) || Number(cand.costPrice) <= 0) {
      return false;
    }
    if (cand.networkCode !== netInfo.networkCode) return false;
    if (!Number.isFinite(Number(cand.sizeMb)) || Number(cand.sizeMb) < minAllowedSizeMb || Number(cand.sizeMb) > maxAllowedSizeMb) {
      return false;
    }
    // NEVER substitute shorter validity
    if (!Number.isFinite(Number(cand.validityDays)) || Number(cand.validityDays) < targetValidityDays) {
      return false;
    }
    if (!categoriesCompatible(targetCategory, cand.dataCategory)) return false;
    return true;
  });

  if (!eligible.length) {
    return { matched: false, reason: "NO_EQUIVALENT_VTUGATE_PLAN", candidate: null };
  }

  eligible.sort((a, b) => {
    // 1. Prefer exact validity match over longer validity
    const aExactVal = a.validityDays === targetValidityDays ? 0 : 1;
    const bExactVal = b.validityDays === targetValidityDays ? 0 : 1;
    if (aExactVal !== bExactVal) return aExactVal - bExactVal;

    // 2. Prefer exact category match
    const aExactCat = normalizeCategory(a.dataCategory) === targetCategory ? 0 : 1;
    const bExactCat = normalizeCategory(b.dataCategory) === targetCategory ? 0 : 1;
    if (aExactCat !== bExactCat) return aExactCat - bExactCat;

    // 3. Prefer lower cost price
    if (a.costPrice !== b.costPrice) return a.costPrice - b.costPrice;

    // 4. Prefer higher delivery rate
    const aRate = Number.isFinite(Number(a.deliveryRate)) ? Number(a.deliveryRate) : 0;
    const bRate = Number.isFinite(Number(b.deliveryRate)) ? Number(b.deliveryRate) : 0;
    return bRate - aRate;
  });

  return {
    matched: true,
    reason: "MATCHED",
    candidate: eligible[0],
  };
};

/**
 * Evaluate profitability for routing a plan through a provider.
 * NEVER auto-increases customerSellingPrice.
 * Blocks unprofitable routes unless Head Office explicitly configured an approved exception.
 */
const evaluateRouteProfitability = ({
  customerSellingPrice,
  providerCostPrice,
  allowUnprofitableException = false,
} = {}) => {
  const selling = Number(customerSellingPrice);
  const cost = Number(providerCostPrice);
  if (!Number.isFinite(selling) || selling <= 0) {
    return {
      allowed: false,
      profitable: false,
      profit: null,
      reason: "CUSTOMER_SELLING_PRICE_MISSING",
    };
  }
  if (!Number.isFinite(cost) || cost <= 0) {
    return {
      allowed: false,
      profitable: false,
      profit: null,
      reason: "PROVIDER_COST_PRICE_INVALID",
    };
  }
  const profit = Number((selling - cost).toFixed(2));
  const profitable = profit >= 0;
  if (!profitable && !allowUnprofitableException) {
    return {
      allowed: false,
      profitable: false,
      profit,
      reason: "UNPROFITABLE_ROUTE_BLOCKED",
    };
  }
  return {
    allowed: true,
    profitable,
    profit,
    exceptionApplied: !profitable && allowUnprofitableException,
    reason: profitable ? "PROFITABLE" : "APPROVED_LOSS_EXCEPTION",
  };
};

module.exports = {
  NETWORK_MAP,
  normalizeNetworkInfo,
  normalizeCategory,
  parsePlanAttributes,
  categoriesCompatible,
  normalizeVtugatePlanRow,
  syncVtugateDataPlans,
  getStoredVtugateCatalog,
  matchPlanToVtugate,
  evaluateRouteProfitability,
};
