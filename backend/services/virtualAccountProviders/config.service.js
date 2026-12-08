"use strict";

const mongoose = require("mongoose");
const AppSettings = require("../../models/appSettings.model");
const AdminAuditLog = require("../../models/adminAuditLog.model");

const PROVIDERS = Object.freeze(["SECUREWAVENG", "PAYSTACK", "FINCRA"]);

const DEFAULT_PRIORITY = Object.freeze(["SECUREWAVENG", "PAYSTACK", "FINCRA"]);

const DEFAULT_STATES = Object.freeze({
  SECUREWAVENG: { enabled: true },
  PAYSTACK: { enabled: false },
  FINCRA: { enabled: false },
});

// In-memory latest health checks (keyed by provider) to avoid unnecessary DB writes on reads.
const runtimeHealth = new Map();

function normalizeProviderId(value) {
  const key = String(value || "").trim().toUpperCase();
  return PROVIDERS.includes(key) ? key : null;
}

function normalizeConfig(raw) {
  const priorityInput = Array.isArray(raw?.priorityOrder)
    ? raw.priorityOrder.map(normalizeProviderId).filter(Boolean)
    : [];
  const seen = new Set();
  const priorityOrder = [];
  for (const provider of [...priorityInput, ...DEFAULT_PRIORITY]) {
    if (!seen.has(provider)) {
      seen.add(provider);
      priorityOrder.push(provider);
    }
  }

  const rawProviders = raw?.providers && typeof raw.providers === "object"
    ? raw.providers
    : {};
  const providers = {};
  for (const id of PROVIDERS) {
    const entry = rawProviders[id] && typeof rawProviders[id] === "object"
      ? rawProviders[id]
      : {};
    providers[id] = {
      enabled: typeof entry.enabled === "boolean"
        ? entry.enabled
        : DEFAULT_STATES[id].enabled,
      updatedAt: entry.updatedAt || null,
    };
  }

  return {
    priorityOrder,
    providers,
    updatedAt: raw?.updatedAt || null,
    updatedBy: raw?.updatedBy ? String(raw.updatedBy) : null,
  };
}

async function getVirtualAccountProviderConfig(session = null) {
  let query = AppSettings.findOne({ key: "GLOBAL_SETTINGS" })
    .select("virtualAccountProviderManagement");
  if (session) query = query.session(session);
  const settings = await query.lean();
  return normalizeConfig(settings?.virtualAccountProviderManagement);
}

function validatePriorityOrder(priorityOrder) {
  if (!Array.isArray(priorityOrder)) {
    throw Object.assign(new Error("priorityOrder must be an array of providers."), {
      statusCode: 400,
    });
  }
  const normalized = priorityOrder.map(normalizeProviderId);
  if (normalized.some((p) => !p)) {
    throw Object.assign(
      new Error(`priorityOrder contains an unsupported provider. Allowed: ${PROVIDERS.join(", ")}.`),
      { statusCode: 400 }
    );
  }
  const unique = new Set(normalized);
  if (unique.size !== PROVIDERS.length || normalized.length !== PROVIDERS.length) {
    throw Object.assign(
      new Error(`priorityOrder must list all ${PROVIDERS.length} providers exactly once.`),
      { statusCode: 400 }
    );
  }
  return normalized;
}

async function updateVirtualAccountProviderConfig({
  actor,
  providers: providerUpdates,
  priorityOrder,
  reason = "",
}) {
  if (!actor?._id) {
    throw Object.assign(new Error("Authenticated Head Office actor is required."), {
      statusCode: 401,
    });
  }

  const session = await mongoose.startSession();
  let nextConfig = null;
  try {
    await session.withTransaction(async () => {
      const settings = await AppSettings.getGlobalSettings({ session });
      const current = normalizeConfig(settings.virtualAccountProviderManagement);
      const next = {
        priorityOrder: [...current.priorityOrder],
        providers: {
          SECUREWAVENG: { ...current.providers.SECUREWAVENG },
          FINCRA: { ...current.providers.FINCRA },
          PAYSTACK: { ...current.providers.PAYSTACK },
        },
        updatedAt: new Date().toISOString(),
        updatedBy: String(actor._id),
      };

      if (priorityOrder !== undefined) {
        next.priorityOrder = validatePriorityOrder(priorityOrder);
      }

      if (providerUpdates !== undefined) {
        if (!providerUpdates || typeof providerUpdates !== "object" || Array.isArray(providerUpdates)) {
          throw Object.assign(new Error("providers must be an object keyed by provider ID."), {
            statusCode: 400,
          });
        }
        for (const [rawKey, patch] of Object.entries(providerUpdates)) {
          const id = normalizeProviderId(rawKey);
          if (!id) {
            throw Object.assign(new Error(`Unsupported virtual account provider: ${rawKey}`), {
              statusCode: 400,
            });
          }
          if (!patch || typeof patch !== "object" || typeof patch.enabled !== "boolean") {
            throw Object.assign(new Error(`Provider ${id} requires a boolean enabled flag.`), {
              statusCode: 400,
            });
          }
          next.providers[id] = {
            enabled: patch.enabled,
            updatedAt: next.updatedAt,
          };
        }
      }

      settings.virtualAccountProviderManagement = next;
      settings.markModified("virtualAccountProviderManagement");
      await settings.save({ session });

      await AdminAuditLog.create(
        [
          {
            actorId: actor._id,
            actorRole: actor.role || "HEAD_OFFICE",
            actorName: actor.fullName || "",
            action: "FINTECH_OPERATION",
            reason: String(reason || "Updated virtual account provider configuration").slice(0, 300),
            metadata: {
              operation: "VIRTUAL_ACCOUNT_PROVIDER_CONFIG_UPDATED",
              previousPriorityOrder: current.priorityOrder,
              nextPriorityOrder: next.priorityOrder,
              previousEnabled: Object.fromEntries(
                PROVIDERS.map((id) => [id, current.providers[id].enabled])
              ),
              nextEnabled: Object.fromEntries(
                PROVIDERS.map((id) => [id, next.providers[id].enabled])
              ),
            },
          },
        ],
        { session }
      );

      nextConfig = next;
    });
  } finally {
    await session.endSession();
  }

  return nextConfig;
}

function recordProviderHealth(provider, health) {
  const id = normalizeProviderId(provider);
  if (!id) return null;
  const snapshot = {
    provider: id,
    status: health.status || "UNKNOWN",
    ok: Boolean(health.ok),
    httpStatus: Number.isInteger(health.httpStatus) ? health.httpStatus : null,
    latencyMs: Number.isFinite(health.latencyMs) ? Math.max(0, Math.round(health.latencyMs)) : null,
    category: health.category || null,
    checkedAt: health.checkedAt || new Date().toISOString(),
  };
  runtimeHealth.set(id, snapshot);
  return snapshot;
}

function getProviderHealthSnapshot(provider) {
  const id = normalizeProviderId(provider);
  return (id && runtimeHealth.get(id)) || {
    provider: id || String(provider || ""),
    status: "UNCHECKED",
    ok: null,
    httpStatus: null,
    latencyMs: null,
    category: null,
    checkedAt: null,
  };
}

function resetRuntimeHealth() {
  runtimeHealth.clear();
}

module.exports = {
  PROVIDERS,
  DEFAULT_PRIORITY,
  normalizeProviderId,
  normalizeConfig,
  getVirtualAccountProviderConfig,
  updateVirtualAccountProviderConfig,
  recordProviderHealth,
  getProviderHealthSnapshot,
  resetRuntimeHealth,
};
