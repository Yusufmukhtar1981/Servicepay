"use strict";

/**
 * Controlled Sandbox Verification Runner for ServicePay Virtual Account Providers.
 *
 * Safety rules:
 * - Never connects to MongoDB or mutates customer records.
 * - Never prints secret values, API keys, webhook secrets, or BVN values.
 * - Requires SANDBOX_MODE=true to perform live outbound HTTP checks against sandbox endpoints.
 * - Refuses to call live Fincra (api.fincra.com) or live Paystack (sk_live_*) in sandbox mode.
 *
 * Usage:
 *   # Dry-run readiness & local HMAC signature check (no network calls):
 *   node scripts/sandboxVirtualAccountCheck.js
 *
 *   # Live sandbox health checks (read-only) with sandbox credentials:
 *   SANDBOX_MODE=true \
 *   FINCRA_BASE_URL=https://sandboxapi.fincra.com \
 *   FINCRA_API_KEY=<fincra_sandbox_key> \
 *   FINCRA_WEBHOOK_SECRET=<fincra_sandbox_webhook_secret> \
 *   PAYSTACK_SECRET_KEY=sk_test_<paystack_test_key> \
 *   node scripts/sandboxVirtualAccountCheck.js
 */

const crypto = require("node:crypto");
const securewaveAdapter = require("../services/virtualAccountProviders/securewave.adapter");
const fincraAdapter = require("../services/virtualAccountProviders/fincra.adapter");
const paystackAdapter = require("../services/virtualAccountProviders/paystack.adapter");

function isSandboxMode() {
  return String(process.env.SANDBOX_MODE || "").trim().toLowerCase() === "true";
}

function checkLocalSignatureVerification() {
  const samplePayload = Buffer.from(
    JSON.stringify({ event: "sandbox.ping", reference: "SP_SANDBOX_001" }),
    "utf8"
  );

  const fincraSecret = String(process.env.FINCRA_WEBHOOK_SECRET || "").trim();
  const paystackSecret = String(
    process.env.PAYSTACK_WEBHOOK_SECRET || process.env.PAYSTACK_SECRET_KEY || ""
  ).trim();

  const results = {};

  if (fincraSecret) {
    const validSig = crypto.createHmac("sha512", fincraSecret).update(samplePayload).digest("hex");
    results.FINCRA = {
      validSignatureAccepted: fincraAdapter.verifyWebhookSignature(samplePayload, validSig).valid,
      tamperedSignatureRejected: !fincraAdapter.verifyWebhookSignature(samplePayload, "deadbeef").valid,
    };
  } else {
    results.FINCRA = { skipped: true, reason: "FINCRA_WEBHOOK_SECRET not set" };
  }

  if (paystackSecret) {
    const validSig = crypto.createHmac("sha512", paystackSecret).update(samplePayload).digest("hex");
    results.PAYSTACK = {
      validSignatureAccepted: paystackAdapter.verifyWebhookSignature(samplePayload, validSig).valid,
      tamperedSignatureRejected: !paystackAdapter.verifyWebhookSignature(samplePayload, "deadbeef").valid,
    };
  } else {
    results.PAYSTACK = { skipped: true, reason: "PAYSTACK_SECRET_KEY / PAYSTACK_WEBHOOK_SECRET not set" };
  }

  return results;
}

async function runSandboxProbes() {
  const probes = {};

  // 1. SecureWaveNG (read-only bank list probe if configured)
  const swReady = securewaveAdapter.getReadiness();
  if (!swReady.credentialsConfigured) {
    probes.SECUREWAVENG = { skipped: true, reason: "SecureWaveNG credentials not set in shell" };
  } else {
    probes.SECUREWAVENG = await securewaveAdapter.healthCheck();
  }

  // 2. Fincra Sandbox (refuse live api.fincra.com in sandbox runner)
  const fincraBase = String(process.env.FINCRA_BASE_URL || "").trim().toLowerCase();
  const fincraReady = fincraAdapter.getReadiness();
  if (!fincraReady.credentialsConfigured) {
    probes.FINCRA = { skipped: true, reason: "FINCRA_API_KEY not set" };
  } else if (!fincraBase.includes("sandbox")) {
    probes.FINCRA = {
      blocked: true,
      reason: "Refusing sandbox probe without FINCRA_BASE_URL pointing to sandboxapi.fincra.com",
    };
  } else {
    probes.FINCRA = await fincraAdapter.healthCheck();
  }

  // 3. Paystack Test Mode (refuse sk_live_ keys in sandbox runner)
  const psKey = String(process.env.PAYSTACK_SECRET_KEY || "").trim();
  if (!psKey) {
    probes.PAYSTACK = { skipped: true, reason: "PAYSTACK_SECRET_KEY not set" };
  } else if (!psKey.startsWith("sk_test_")) {
    probes.PAYSTACK = {
      blocked: true,
      reason: "Refusing sandbox probe with non-test Paystack key (must start with sk_test_)",
    };
  } else {
    probes.PAYSTACK = await paystackAdapter.healthCheck();
  }

  return probes;
}

async function main() {
  const report = {
    mode: isSandboxMode() ? "SANDBOX_LIVE_PROBE" : "DRY_RUN_READINESS_ONLY",
    timestamp: new Date().toISOString(),
    readiness: {
      SECUREWAVENG: securewaveAdapter.getReadiness(),
      FINCRA: fincraAdapter.getReadiness(),
      PAYSTACK: paystackAdapter.getReadiness(),
    },
    webhookSignatureSelfCheck: checkLocalSignatureVerification(),
    sandboxProbes: isSandboxMode()
      ? await runSandboxProbes()
      : { skipped: true, reason: "Set SANDBOX_MODE=true with sandbox credentials to run live probes." },
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(JSON.stringify({ event: "sandbox_check.failed", message: error.message }));
  process.exit(1);
});
