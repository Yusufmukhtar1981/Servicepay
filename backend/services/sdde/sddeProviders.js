const crypto = require("crypto");
const { verifyWebhookSignature } = require("./sddeCrypto");

/**
 * Standardized SDDE Provider Adapter Interface.
 * Every adapter implements:
 *   - purchaseData(ctx)
 *   - checkTransactionStatus(ctx)
 *   - checkAvailableInventory(ctx)
 *   - checkProviderBalance(ctx)
 *   - retrieveDataPlans(ctx)
 *   - validateNetworkConfig(ctx)
 *   - processAuthenticatedCallback(ctx)
 *   - monitorHealth(ctx)
 *
 * CRITICAL SAFETY GUARANTEE:
 * - Never invents external provider endpoints, credentials, or fake production successes.
 * - Production execution fails closed unless an authorized, verified integration is configured.
 * - Sandbox mode simulates realistic outcomes (SUCCESS, DEFINITIVE_FAILURE, TIMEOUT, LATE_SUCCESS)
 *   with zero real wallet debits and zero real telecom fulfillment.
 */

function makeBaseAdapter(name, meta) {
  return {
    name,
    ...meta,
    async validateNetworkConfig({ network }) {
      const supported = ["MTN", "AIRTEL", "GLO", "9MOBILE"];
      return {
        valid: supported.includes(String(network || "").toUpperCase()),
        network: String(network || "").toUpperCase(),
        provider: name,
      };
    },
    async checkAvailableInventory() {
      return { provider: name, verified: false, availableUnits: null, note: "Supplier balance verification not configured." };
    },
    async checkProviderBalance() {
      return { provider: name, verified: false, balanceNgn: null, note: "External balance check not configured." };
    },
    async retrieveDataPlans() {
      return { provider: name, plans: [], note: "No live catalogue synced for this adapter." };
    },
    async checkTransactionStatus({ transaction }) {
      return {
        provider: name,
        status: transaction?.status || "PENDING",
        definitive: false,
        note: "Live provider status endpoint not configured.",
      };
    },
    async processAuthenticatedCallback({ rawBody, signatureHeader, secret }) {
      const sig = verifyWebhookSignature(rawBody, signatureHeader, secret);
      if (!sig.ok) return { accepted: false, statusCode: 401, reason: sig.reason };
      const payload = JSON.parse(rawBody);
      return { accepted: true, payload };
    },
    async monitorHealth({ providerConfig }) {
      if (!providerConfig?.enabled) {
        return { provider: name, status: "OFFLINE", configured: false, latencyMs: 0 };
      }
      return {
        provider: name,
        status: providerConfig.productionVerified ? "HEALTHY" : "UNCONFIGURED",
        configured: Boolean(providerConfig.productionVerified),
        latencyMs: providerConfig.avgLatencyMs || 0,
      };
    },
    async purchaseData({ mode, simulatedOutcome, reference }) {
      if (mode === "SANDBOX") {
        const outcome = String(simulatedOutcome || "SUCCESS").toUpperCase();
        if (outcome === "DEFINITIVE_FAILURE" || outcome === "FAILED") {
          return {
            status: "FAILED",
            definitiveFailure: true,
            providerReference: `SBX-FAIL-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
            message: `[SANDBOX] ${name} definitively declined transaction (safe for fallback).`,
            latencyMs: 120,
          };
        }
        if (outcome === "TIMEOUT" || outcome === "AMBIGUOUS") {
          return {
            status: "AMBIGUOUS_TIMEOUT",
            definitiveFailure: false,
            reconciliationRequired: true,
            providerReference: `SBX-TMO-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
            message: `[SANDBOX] ${name} timed out before confirmation; reconciliation required — fallback blocked.`,
            latencyMs: 5000,
          };
        }
        if (outcome === "PENDING") {
          return {
            status: "PENDING",
            definitiveFailure: false,
            reconciliationRequired: true,
            providerReference: `SBX-PND-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
            message: `[SANDBOX] ${name} accepted order as PENDING; awaiting callback/requery.`,
            latencyMs: 240,
          };
        }
        return {
          status: "SUCCESS",
          definitiveFailure: false,
          providerReference: `SBX-OK-${reference || crypto.randomBytes(4).toString("hex").toUpperCase()}`,
          message: `[SANDBOX] Simulated fulfillment succeeded via ${name} (no real data sent).`,
          latencyMs: 180,
        };
      }

      // Production Mode: strictly fail closed — never fabricate real vending success
      return {
        status: "FAILED",
        definitiveFailure: true,
        providerReference: "",
        message: `${name} production integration is not configured or verified by Head Office.`,
        latencyMs: 0,
      };
    },
  };
}

const ADAPTERS = {
  SERVICEPAY_DIRECT_INVENTORY: makeBaseAdapter("SERVICEPAY_DIRECT_INVENTORY", {
    label: "ServicePay Direct Inventory",
    description: "Atomic ServicePay direct data inventory pool (Sandbox simulation enabled; Production disabled until verified telecom/supplier integration is approved).",
  }),
  SERVICEPAY_DIRECT_DATA: makeBaseAdapter("SERVICEPAY_DIRECT_DATA", {
    label: "ServicePay Direct Data",
    description: "ServicePay independent direct data vending engine (Sandbox enabled; Production requires verified supplier/telco integration).",
  }),
  TELECOM_ABODE: {
    ...makeBaseAdapter("TELECOM_ABODE", {
      label: "Telecom Abode",
      description: "Existing live Telecom Abode integration (preserved untouched; read-only health/status visibility).",
    }),
    async monitorHealth() {
      const configured = Boolean(process.env.TELECOM_ABODE_API_KEY);
      return {
        provider: "TELECOM_ABODE",
        status: configured ? "HEALTHY" : "UNCONFIGURED",
        configured,
        latencyMs: 0,
      };
    },
  },
  VTUGATE: {
    ...makeBaseAdapter("VTUGATE", {
      label: "VTUGATE",
      description: "Existing live VTUGATE integration (preserved untouched; read-only health/status visibility).",
    }),
    async monitorHealth() {
      const configured = Boolean(process.env.VTUGATE_API_KEY);
      return {
        provider: "VTUGATE",
        status: configured ? "HEALTHY" : "UNCONFIGURED",
        configured,
        latencyMs: 0,
      };
    },
  },
  SIM_HOSTING: makeBaseAdapter("SIM_HOSTING", {
    label: "Authorized SIM Hosting",
    description: "Future-ready interface for approved Android controllers, GSM gateways, and cloud SIM hosting (disabled until approved).",
  }),
  DIRECT_TELCO_API: makeBaseAdapter("DIRECT_TELCO_API", {
    label: "Direct Telco API",
    description: "Future-ready interface for direct MTN/Airtel/Glo/9mobile enterprise APIs (disabled until contracted & verified).",
  }),
  WHOLESALE_SUPPLIER: makeBaseAdapter("WHOLESALE_SUPPLIER", {
    label: "Wholesale Data Supplier",
    description: "Future-ready interface for authorized wholesale data partnerships (disabled until configured & verified).",
  }),
};

function getProviderAdapter(providerName) {
  return ADAPTERS[String(providerName || "").toUpperCase()] || null;
}

module.exports = {
  ADAPTERS,
  getProviderAdapter,
};
