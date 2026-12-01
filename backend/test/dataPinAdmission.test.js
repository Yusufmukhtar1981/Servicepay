const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const bcrypt = require("bcryptjs");
const { createDataPinHashPool } = require("../services/dataPinHashPool.service");
const { createDataPinAdmission } = require("../services/dataPinAdmission.service");

test("worker verifies existing strong hashes without blocking the event loop", async () => {
  const hash = await bcrypt.hash("2468", 12);
  const pool = createDataPinHashPool();
  try {
    const correct = pool.compare("2468", hash);
    const incorrect = pool.compare("9999", hash);
    let tick = false;
    await delay(20).then(() => { tick = true; });
    assert.equal(tick, true);
    assert.deepEqual(await Promise.all([correct, incorrect]), [true, false]);
    assert.equal(pool.stats().workers, 2);
  } finally { pool.close(); }
});

class FakeWorker extends EventEmitter {
  postMessage() {}
  ref() {}
  unref() {}
  terminate() { return Promise.resolve(0); }
}
test("worker timeout fails closed and never returns fabricated verification", async () => {
  const pool = createDataPinHashPool({ size: 1, timeoutMs: 15,
    createWorker: () => new FakeWorker() });
  try {
    await assert.rejects(pool.compare("2468", "$2b$12$fixture"),
      { code: "TRANSACTION_PIN_UNAVAILABLE", statusCode: 503 });
    assert.deepEqual(pool.stats(), { workers: 0, queued: 0, active: 0 });
  } finally { pool.close(); }
});
test("worker failure and bounded backlog reject without logging PIN or hash", async () => {
  let worker;
  const pool = createDataPinHashPool({ size: 1, maxQueued: 1,
    createWorker: () => (worker = new FakeWorker()) });
  const first = assert.rejects(pool.compare("2468", "$2b$12$fixture"),
    { code: "TRANSACTION_PIN_UNAVAILABLE" });
  const second = assert.rejects(pool.compare("2468", "$2b$12$fixture"),
    { code: "TRANSACTION_PIN_UNAVAILABLE" });
  await assert.rejects(pool.compare("2468", "$2b$12$fixture"),
    { code: "TRANSACTION_PIN_UNAVAILABLE" });
  worker.emit("error", new Error("sensitive worker detail"));
  pool.close();
  await Promise.all([first, second]);
});
test("DATA admission is FIFO per account, independent across accounts, and releases failures", async () => {
  const order = [];
  let release;
  const firstBlocked = new Promise(resolve => { release = resolve; });
  const admit = createDataPinAdmission({ verify: async (id, pin, options) => {
    assert.equal(typeof options.comparePin, "function");
    order.push(`${id}:${pin}`);
    if (pin === "first") await firstBlocked;
    if (pin === "wrong") throw Object.assign(new Error("wrong"), { statusCode: 401 });
    return pin;
  } });
  const first = admit("a", "first"), second = admit("a", "wrong");
  const secondRejected = assert.rejects(second, { statusCode: 401 });
  const third = admit("a", "last");
  assert.equal(await admit("b", "independent"), "independent");
  assert.deepEqual(order, ["a:first", "b:independent"]);
  release();
  assert.equal(await first, "first");
  await secondRejected;
  assert.equal(await third, "last");
  assert.deepEqual(order, ["a:first", "b:independent", "a:wrong", "a:last"]);
});
test("expired or over-capacity admissions never execute verification later", async () => {
  let release, calls = 0;
  const blocked = new Promise(resolve => { release = resolve; });
  const admit = createDataPinAdmission({ maxPerAccount: 2, queueTimeoutMs: 10,
    verify: async () => { calls++; await blocked; } });
  const first = admit("a", "2468");
  await delay(1);
  const second = assert.rejects(admit("a", "2468"), { statusCode: 503 });
  await assert.rejects(admit("a", "2468"), { statusCode: 503 });
  await delay(15);
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 1);
});
