"use strict";

const Transaction = require("../models/transaction.model");
const { recordTransactionMetricsAsync } = require("../services/backgroundTask.service");

const TIMED_TX_PATH_RX =
  /^\/api\/(clubkonnect|vtu|airtime|data|electricity|cable|exam|transfers|bank-transfers|wallet|transactions)/i;

/**
 * Non-blocking response-time & transaction-duration telemetry middleware.
 * Sets X-Response-Time-Ms on responses and asynchronously persists
 * processingMetrics onto newly completed Transaction documents without
 * ever delaying the customer HTTP response.
 */
function transactionTimingMiddleware(req, res, next) {
  const startedAtMs = Date.now();
  const startedAtHr = process.hrtime.bigint();
  req.txStartedAt = startedAtMs;

  const origJson = res.json.bind(res);
  res.json = (body) => {
    const elapsedMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - startedAtHr) / 1e6));
    if (!res.headersSent) {
      res.setHeader("X-Response-Time-Ms", String(elapsedMs));
    }

    if (
      req.method === "POST" &&
      TIMED_TX_PATH_RX.test(req.originalUrl || req.url || "") &&
      body &&
      typeof body === "object"
    ) {
      const ref =
        body.reference ||
        body.transaction?.reference ||
        body.data?.reference ||
        body.data?.transaction?.reference ||
        null;
      if (typeof ref === "string" && ref.trim().length >= 6) {
        const providerDurationMs = Number(
          res.locals?.providerDurationMs ??
            body.timing?.providerMs ??
            body.data?.timing?.providerMs
        );
        recordTransactionMetricsAsync(
          Transaction,
          { reference: ref.trim() },
          {
            startedAt: new Date(startedAtMs),
            completedAt: new Date(),
            totalDurationMs: elapsedMs,
            backendDurationMs: Number.isFinite(providerDurationMs)
              ? Math.max(0, elapsedMs - providerDurationMs)
              : elapsedMs,
            providerDurationMs: Number.isFinite(providerDurationMs)
              ? providerDurationMs
              : undefined,
          }
        );
      }
    }
    return origJson(body);
  };

  return next();
}

module.exports = { transactionTimingMiddleware };
