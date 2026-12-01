const { AsyncLocalStorage } = require("node:async_hooks");
const { performance } = require("node:perf_hooks");
const { randomBytes, createHmac } = require("node:crypto");

// No payloads, identities, URLs, credentials or exception messages enter logs.
const context = new AsyncLocalStorage();
const safeStage = value => /^[a-z][a-z0-9_.]{0,63}$/.test(value);
const elapsed = start => Math.round((performance.now() - start) * 1000) / 1000;
const record = (trace, stage, start, ok) => {
  const ended = performance.now();
  if (trace.spans.length < 64) trace.spans.push({
    stage, ms: Math.round((ended - start) * 1000) / 1000,
    startMs: Math.round((start - trace.started) * 1000) / 1000, ok,
  });
};
const publish = event => {
  try { console.info("[DATA_PERFORMANCE]", JSON.stringify(event)); } catch (_) {}
};
const allowedOutcomes = new Set(["SUCCESSFUL", "FAILED", "PENDING", "UNKNOWN",
  "REFUNDED", "REVERSED"]);
const unionMs = spans => {
  const intervals = spans.map(s => [s.startMs, s.startMs + s.ms])
    .sort((a, b) => a[0] - b[0]);
  let total = 0, end = -1;
  for (const [start, stop] of intervals) {
    total += Math.max(0, stop - Math.max(start, end));
    end = Math.max(end, stop);
  }
  return Math.round(total * 1000) / 1000;
};

function bindDataReference(reference) {
  const trace = context.getStore();
  const key = process.env.JWT_SECRET;
  if (!trace || !key || typeof reference !== "string" || reference.length > 128) return;
  trace.purchase = createHmac("sha256", key)
    .update("servicepay:data-performance:v1\0").update(reference).digest("hex").slice(0, 24);
}

async function measureDataStage(stage, action) {
  const trace = context.getStore();
  if (!trace || !safeStage(stage)) return action();
  const start = performance.now();
  let ok = false;
  try {
    const result = await action();
    ok = true;
    return result;
  } finally {
    record(trace, stage, start, ok);
  }
}

function traceDataMiddleware(stage, middleware) {
  return function timedMiddleware(req, res, next) {
    const trace = context.getStore();
    if (!trace || !safeStage(stage)) return middleware(req, res, next);
    const start = performance.now();
    let ended = false;
    const finish = ok => {
      if (ended) return;
      ended = true;
      res.removeListener?.("finish", rejected);
      record(trace, stage, start, ok);
    };
    const rejected = () => finish(res.statusCode < 400);
    res.prependOnceListener?.("finish", rejected);
    const advance = error => { finish(!error); return next(error); };
    try {
      const pending = middleware(req, res, advance);
      return pending?.catch ? pending.catch(advance) : pending;
    } catch (error) { return advance(error); }
  };
}

function traceDataHandler(handler, emit = publish) {
  return function tracedDataHandler(req, res, next) {
    if (context.getStore()) return handler(req, res, next);
    const trace = { trace: randomBytes(12).toString("hex"), spans: [],
      started: performance.now() };
    res.setHeader?.("X-ServicePay-Data-Trace", trace.trace);
    // Observe only a fixed status allowlist, never retain/log response payloads.
    if (typeof res.json === "function") {
      const json = res.json;
      res.json = function (payload) {
        if (payload && typeof payload === "object") {
          if (allowedOutcomes.has(payload.status)) trace.outcome = payload.status;
          if (payload.dispatchStatus === "REFUNDED") trace.outcome = "REFUNDED";
        }
        return json.call(this, payload);
      };
    }
    let emitted = false;
    const finish = event => {
      if (emitted) return;
      emitted = true;
      try {
        const totalMs = elapsed(trace.started);
        const providerHttpMs = unionMs(trace.spans.filter(s =>
          s.stage === "provider.data_http" || s.stage === "provider.data_status_http"));
        emit({ version: 2, trace: trace.trace,
          ...(trace.purchase ? { purchase: trace.purchase } : {}), event,
          ...(trace.outcome ? { outcome: trace.outcome } : {}),
          totalMs, status: res.statusCode, timing: {
            providerHttpMs,
            otherRequestMs: Math.max(0, Math.round((totalMs - providerHttpMs) * 1000) / 1000),
            dbWallUnionMs: unionMs(trace.spans.filter(s => s.stage.startsWith("db."))),
            spansCapped: trace.spans.length >= 64,
          }, spans: [...trace.spans] });
      } catch (_) {}
    };
    res.once?.("finish", () => finish("response_finished"));
    res.once?.("close", () => finish("connection_closed"));
    return context.run(trace, () => handler(req, res, next));
  };
}

module.exports = { measureDataStage, traceDataHandler, traceDataMiddleware, bindDataReference };
