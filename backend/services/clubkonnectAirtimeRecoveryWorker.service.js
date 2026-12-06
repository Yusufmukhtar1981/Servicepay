const {
  createClubkonnectAirtimeLifecycleService,
} = require("./clubkonnectAirtimeLifecycle.service");
const { createTelecomAbodeAirtimeLifecycle } = require("./telecomAbodeAirtimeLifecycle.service");

let timer = null;
const createAirtimeAccountingWorker = ({ lifecycles = [
  createClubkonnectAirtimeLifecycleService(),
  createTelecomAbodeAirtimeLifecycle(),
], batchSize = 10 } = {}) => {
  let running = false;
  const health = { lastStartedAt: null, lastCompletedAt: null, lastErrorCode: null };
  const runBatch = async () => {
    if (!require("../config/commissionControl").enabled()) return { status: "DISABLED", outcomes: [] };
    if (running) return;
    running = true;
    health.lastStartedAt = new Date();
    try {
      // Separate provider scopes share the existing transaction outbox and
      // atomic lifecycle implementation. No purchase/status API is called.
      const outcomes = await Promise.allSettled(lifecycles.map(lifecycle =>
        lifecycle.processPendingCommissions(Math.max(1, Math.min(batchSize, 25)))));
      health.lastErrorCode = outcomes.some(row => row.status === "rejected")
        ? "AIRTIME_RECOVERY_UNAVAILABLE" : null;
      health.lastCompletedAt = new Date();
      return outcomes.map(row => row.status === "fulfilled" ? row.value
        : { status: "FAILED", code: "AIRTIME_RECOVERY_UNAVAILABLE" });
    } catch (_error) {
      health.lastErrorCode = "AIRTIME_RECOVERY_UNAVAILABLE";
    } finally {
      running = false;
    }
  };
  return { runBatch, health };
};
let worker;
const startClubkonnectAirtimeRecoveryWorker = () => {
  if (!require("../config/commissionControl").enabled()) return null;
  if (timer) return timer;
  worker = createAirtimeAccountingWorker();
  timer = setInterval(() => worker.runBatch(), 15000);
  timer.unref?.();
  void worker.runBatch();
  return timer;
};

module.exports = { startClubkonnectAirtimeRecoveryWorker, createAirtimeAccountingWorker,
  getAirtimeAccountingWorkerHealth: () => worker?.health || null };