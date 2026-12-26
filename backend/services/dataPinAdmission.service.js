"use strict";
const { verifyTransactionPin } = require("./transactionPin.service");
const { compareDataPin } = require("./dataPinHashPool.service");
const { measureDataStage } = require("./dataPerformance.service");

// Serializes DATA PIN admission only, never the purchase/provider operation.
// This prevents off-thread completion order from overturning an older
// reservation in this process. Database guards remain authoritative across
// processes and all other entry points.
function createDataPinAdmission({ verify = verifyTransactionPin,
  compare = compareDataPin, maxPerAccount = 8, maxTotal = 64,
  queueTimeoutMs = 5000 } = {}) {
  const accounts = new Map();
  let total = 0;
  const busy = () => Object.assign(new Error(
    "PIN verification is busy. Please try again using the same purchase request."
  ), { code: "TRANSACTION_PIN_UNAVAILABLE", statusCode: 503 });
  return function admit(userId, pin, options = {}) {
    const key = String(userId);
    const state = accounts.get(key) || { tail: Promise.resolve(), count: 0 };
    if (total >= maxTotal || state.count >= maxPerAccount) return Promise.reject(busy());
    total++; state.count++; accounts.set(key, state);
    const queuedAt = performance.now();
    const result = measureDataStage("security.pin_queue", () => state.tail).then(() => {
      if (performance.now() - queuedAt >= queueTimeoutMs) throw busy();
      return verify(userId, pin, { ...options, comparePin: compare });
    });
    const done = result.finally(() => {
      total--; state.count--;
      if (state.count === 0) accounts.delete(key);
    });
    // Keep FIFO alive after a rejected PIN. Never reuse a verification result.
    state.tail = done.catch(() => {});
    return done;
  };
}
module.exports = { createDataPinAdmission,
  verifyDataTransactionPin: createDataPinAdmission() };
