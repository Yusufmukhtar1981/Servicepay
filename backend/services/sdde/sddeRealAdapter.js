"use strict";
/**
 * Boundary for a future MTN-authorized or wholesale execution integration.
 * Nothing here talks to a network. AUTOMATIC_EXECUTION_ENABLED is a code
 * constant on purpose: no setting, request or environment value can enable it.
 * Turning it on requires a reviewed release after authorization, the supported
 * integration method and commercial distribution terms are verified.
 */
const AUTOMATIC_EXECUTION_ENABLED = false;

const OPERATIONS = [
  "balanceInquiry",
  "requestTransfer",
  "transferStatusInquiry",
  "transferConfirmation",
  "reconcile",
];

function disabled() {
  const err = new Error("Automatic real data execution is disabled until an authorized MTN or wholesale integration is verified.");
  err.status = 503;
  err.code = "AUTOMATIC_EXECUTION_DISABLED";
  throw err;
}

const authorizedExecutionAdapter = Object.freeze(
  Object.fromEntries(OPERATIONS.map((name) => [name, async () => disabled()]))
);

function describeAdapter() {
  return {
    automaticExecutionEnabled: AUTOMATIC_EXECUTION_ENABLED,
    status: "DISABLED_AWAITING_AUTHORIZATION",
    executionMethod: "OPERATOR_ASSISTED",
    operations: OPERATIONS,
    // Controls any future integration must pass; enforced today for operator-assisted tests.
    controls: ["rate limit", "daily transfer limits", "emergency stop", "device control", "network control"],
  };
}

module.exports = { AUTOMATIC_EXECUTION_ENABLED, OPERATIONS, authorizedExecutionAdapter, describeAdapter };
