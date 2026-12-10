"use strict";

/**
 * Lightweight, zero-dependency background dispatcher for non-critical
 * post-transaction side effects (notifications, emails, analytics, timing
 * telemetry). Financial persistence and wallet accounting ALWAYS complete
 * before the HTTP response; only non-critical work is deferred here.
 */
function runInBackground(label, taskFn) {
  if (typeof taskFn !== "function") return;
  setImmediate(async () => {
    try {
      await taskFn();
    } catch (err) {
      console.warn(`Background task [${label}] failed:`, err?.message || err);
    }
  });
}

/**
 * Records non-blocking server-side timing metrics onto an existing Transaction
 * document after the financial write has already succeeded.
 */
function recordTransactionMetricsAsync(TransactionModel, filter, metrics = {}) {
  if (!TransactionModel || !filter) return;
  const startedAt = metrics.startedAt ? new Date(metrics.startedAt) : null;
  const completedAt = metrics.completedAt ? new Date(metrics.completedAt) : new Date();
  const totalDurationMs =
    Number.isFinite(Number(metrics.totalDurationMs)) && Number(metrics.totalDurationMs) >= 0
      ? Math.round(Number(metrics.totalDurationMs))
      : startedAt
      ? Math.max(0, completedAt.getTime() - startedAt.getTime())
      : null;

  const update = {
    "processingMetrics.completedAt": completedAt,
  };
  if (startedAt) update["processingMetrics.startedAt"] = startedAt;
  if (totalDurationMs !== null) update["processingMetrics.totalDurationMs"] = totalDurationMs;
  if (Number.isFinite(Number(metrics.backendDurationMs))) {
    update["processingMetrics.backendDurationMs"] = Math.max(0, Math.round(Number(metrics.backendDurationMs)));
  }
  if (Number.isFinite(Number(metrics.dbDurationMs))) {
    update["processingMetrics.dbDurationMs"] = Math.max(0, Math.round(Number(metrics.dbDurationMs)));
  }
  if (Number.isFinite(Number(metrics.providerDurationMs))) {
    update["processingMetrics.providerDurationMs"] = Math.max(0, Math.round(Number(metrics.providerDurationMs)));
  }

  runInBackground("transaction-metrics", async () => {
    await TransactionModel.updateOne(filter, { $set: update });
  });
}

module.exports = {
  runInBackground,
  recordTransactionMetricsAsync,
};
