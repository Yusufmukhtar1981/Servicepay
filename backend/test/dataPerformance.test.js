const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { traceDataHandler, traceDataMiddleware, measureDataStage, bindDataReference } =
  require("../services/dataPerformance.service");

test("stage timings preserve values, errors and do not log request secrets", async () => {
  const events = [];
  const res = new EventEmitter();
  res.statusCode = 202;
  const problem = new Error("secret-error-not-for-logs");
  const handler = traceDataHandler(async () => {
    assert.equal(await measureDataStage("db.example", async () => {
      await delay(3);
      return 17;
    }), 17);
    await assert.rejects(measureDataStage("provider.data_http", () => {
      throw problem;
    }), error => error === problem);
    await measureDataStage("invalid/secret", async () => 2);
    res.emit("finish");
    res.emit("close");
  }, event => events.push(event));
  await handler({ body: { pin: "1234", phone: "08012345678" } }, res);
  assert.equal(events.length, 1);
  assert.equal(events[0].spans.length, 2);
  assert.equal(events[0].spans[0].ok, true);
  assert.equal(events[0].spans[1].ok, false);
  assert.ok(events[0].spans[0].ms >= 0);
  assert.doesNotMatch(JSON.stringify(events), /secret|08012345678|"pin"/);
});

test("concurrent traces stay isolated and logging failure cannot fail a purchase", async () => {
  const events = [];
  await Promise.all(["db.first", "db.second"].map((stage, index) => {
    const res = new EventEmitter();
    res.statusCode = 200;
    return traceDataHandler(async () => {
      await measureDataStage(stage, async () => delay(index * 2));
      res.emit("finish");
    }, event => events.push(event))({}, res);
  }));
  assert.equal(new Set(events.map(e => e.trace)).size, 2);
  assert.deepEqual(events.map(e => e.spans.map(s => s.stage)).sort(),
    [["db.first"], ["db.second"]]);
  const res = new EventEmitter();
  await traceDataHandler(async () => res.emit("finish"),
    () => { throw new Error("logging offline"); })({}, res);
  assert.equal(await measureDataStage("db.outside", async () => 42), 42);
});

test("tracing caps spans and marks premature disconnect without reexecuting work", async () => {
  const events = [];
  const res = new EventEmitter();
  let calls = 0;
  await traceDataHandler(async () => {
    calls++;
    for (let i = 0; i < 80; i++) {
      await measureDataStage("db.bounded", async () => null);
    }
    res.emit("close");
    res.emit("finish");
  }, event => events.push(event))({}, res);
  assert.equal(calls, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "connection_closed");
  assert.equal(events[0].spans.length, 64);
});

test("purchase and status traces correlate without exposing the reference or signing secret", async () => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "timing-only-test-secret";
  const events = [];
  try {
    for (let i = 0; i < 2; i++) {
      const res = new EventEmitter();
      await traceDataHandler(async () => {
        bindDataReference("DATA-private-original-reference");
        res.emit("finish");
      }, event => events.push(event))({}, res);
    }
    assert.match(events[0].purchase, /^[a-f0-9]{24}$/);
    assert.equal(events[0].purchase, events[1].purchase);
    assert.notEqual(events[0].trace, events[1].trace);
    assert.doesNotMatch(JSON.stringify(events), /private-original|timing-only-test-secret/);
  } finally {
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  }
});

test("route timing includes middleware and reuses the trace inside the handler", async () => {
  const events = [], res = new EventEmitter();
  res.statusCode = 200;
  await traceDataHandler(async (req, response) => {
    await traceDataMiddleware("security.pin", async (_, __, next) => {
      await delay(2);
      return next();
    })(req, response, () => traceDataHandler(async () => {
      await measureDataStage("db.admission", async () => 1);
      response.emit("finish");
    }, () => assert.fail("Nested handler must not emit another trace"))(req, response));
  }, event => events.push(event))({}, res);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].spans.map(s => s.stage), ["security.pin", "db.admission"]);
  assert.ok(events[0].spans.every(s => s.startMs >= 0));
  assert.ok(events[0].spans[1].startMs >= events[0].spans[0].startMs);
});

test("rejected middleware is timed without admitting the handler", async () => {
  const events = [], res = new EventEmitter();
  await traceDataHandler((req, response) =>
    traceDataMiddleware("security.pin", (_, r) => {
      r.statusCode = 401;
      r.emit("finish");
    })(req, response, () => assert.fail("Rejected PIN must not dispatch")),
  event => events.push(event))({}, res);
  assert.equal(events[0].spans[0].ok, false);
});

test("performance summary records only allowlisted outcomes and non-additive DB wall time", async () => {
  const events = [], res = new EventEmitter();
  res.statusCode = 422;
  res.json = function () { this.emit("finish"); return this; };
  await traceDataHandler(async (_, response) => {
    await measureDataStage("db.settlement_transaction", async () =>
      measureDataStage("db.refund_wallet_credit", () => delay(3)));
    await measureDataStage("provider.data_http", () => delay(2));
    response.json({ status: "FAILED", dispatchStatus: "REFUNDED",
      pin: "sensitive-pin", reference: "sensitive-reference" });
  }, event => events.push(event))({}, res);
  assert.equal(events[0].version, 2);
  assert.equal(events[0].outcome, "REFUNDED");
  const dbSpans = events[0].spans.filter(s => s.stage.startsWith("db."));
  assert.ok(events[0].timing.dbWallUnionMs < dbSpans.reduce((n, s) => n + s.ms, 0));
  assert.ok(events[0].timing.providerHttpMs > 0);
  assert.doesNotMatch(JSON.stringify(events), /sensitive-pin|sensitive-reference/);
});
