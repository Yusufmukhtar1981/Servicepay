"use strict";
/**
 * Boundary for authorized telecom or supplier integrations.
 * AUTOMATIC_EXECUTION_ENABLED is a code constant on purpose: no setting, request
 * or environment value enables real execution. Turning it on needs a reviewed
 * release after authorization, the supported integration method and commercial
 * distribution terms are verified, with a documented API for that network.
 * No USSD, SMS or accessibility automation belongs here.
 */
const AUTOMATIC_EXECUTION_ENABLED = false;
const NETWORKS = ["MTN", "AIRTEL", "GLO", "9MOBILE"];
const OPERATIONS = ["requestTransfer", "balanceInquiry", "transferStatusInquiry", "reconcile"];

function fail(message, code, status = 503) {
  return Object.assign(new Error(message), { status, code });
}
const disabled = () =>
  fail("Automatic real data execution is disabled until an authorized integration is verified.", "AUTOMATIC_EXECUTION_DISABLED");

function disabledAdapter(network) {
  return Object.freeze({
    network,
    isMock: false,
    authorization: "NOT_VERIFIED",
    ...Object.fromEntries(OPERATIONS.map((name) => [name, async () => { throw disabled(); }])),
  });
}

const productionRegistry = Object.freeze(Object.fromEntries(NETWORKS.map((n) => [n, disabledAdapter(n)])));

/** Only a mock under the test runner is executable while real execution is disabled. */
function requireExecutable(registry, network) {
  const adapter = registry?.[network];
  const mockInTest = adapter?.isMock === true && process.env.NODE_ENV === "test";
  if (!adapter || (!AUTOMATIC_EXECUTION_ENABLED && !mockInTest)) throw disabled();
  return adapter;
}

/** Normalize a provider reply. Anything short of explicit, referenced evidence stays uncertain. */
function interpret(result) {
  const providerReference = String(result?.providerReference || "").slice(0, 120);
  const message = String(result?.message || "No provider response").slice(0, 400);
  const outcome = String(result?.outcome || "").toUpperCase();
  if (outcome === "DELIVERED" && providerReference) return { status: "SUCCESS", providerReference, message };
  if (outcome === "NOT_DELIVERED" && result?.definitive === true) return { status: "FAILED", providerReference, message };
  return { status: "PENDING_RECONCILIATION", providerReference, message };
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(fail("Provider did not answer in time.", "PROVIDER_TIMEOUT", 504)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function describeAdapter() {
  return {
    automaticExecutionEnabled: AUTOMATIC_EXECUTION_ENABLED,
    status: "DISABLED_AWAITING_AUTHORIZATION",
    executionMethod: "OPERATOR_ASSISTED",
    operations: OPERATIONS,
    networks: Object.fromEntries(NETWORKS.map((n) => [n, "NOT_AUTHORIZED"])),
    controls: ["rate limit", "daily transfer limits", "emergency stop", "device control", "network control"],
  };
}

module.exports = {
  AUTOMATIC_EXECUTION_ENABLED, OPERATIONS, productionRegistry,
  requireExecutable, interpret, withTimeout, describeAdapter,
};
