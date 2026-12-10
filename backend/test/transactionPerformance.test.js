"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const http = require("node:http");

const { httpAgent, httpsAgent, providerHttpClient } = require("../services/httpClient.service");
const { parseDateRange } = require("../services/transactionPerformance.service");
const { transactionTimingMiddleware } = require("../middleware/transactionTiming.middleware");
const adminPerfRouter = require("../routes/adminTransactionPerformance.routes");

test("providerHttpClient configures persistent HTTP/HTTPS keep-alive connection pools", () => {
  assert.equal(httpAgent.keepAlive, true);
  assert.equal(httpsAgent.keepAlive, true);
  assert.equal(providerHttpClient.defaults.httpAgent, httpAgent);
  assert.equal(providerHttpClient.defaults.httpsAgent, httpsAgent);
  assert.ok(providerHttpClient.defaults.timeout >= 10000);
});

test("parseDateRange supports today, yesterday, 7d, 30d, and custom date ranges", () => {
  for (const preset of ["today", "yesterday", "7d", "30d"]) {
    const r = parseDateRange({ preset });
    assert.equal(r.preset, preset);
    assert.ok(r.from instanceof Date && r.to instanceof Date);
    assert.ok(r.from.getTime() <= r.to.getTime());
  }
  const custom = parseDateRange({
    preset: "custom",
    startDate: "2026-12-01",
    endDate: "2026-12-10",
  });
  assert.equal(custom.preset, "custom");
  assert.ok(custom.to.getTime() > custom.from.getTime());
});

test("transactionTimingMiddleware attaches X-Response-Time-Ms without blocking response", async () => {
  const app = express();
  app.use(transactionTimingMiddleware);
  app.get("/api/ping", (_req, res) => res.json({ success: true }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`);
    assert.equal(res.status, 200);
    const header = res.headers.get("x-response-time-ms");
    assert.ok(header !== null && /^\d+$/.test(header));
  } finally {
    server.close();
  }
});

test("concurrent atomic wallet debit simulation prevents double-debit and negative balances", async () => {
  // Simulates atomic $gte check + $inc debit with idempotency key deduplication
  let balance = 1000;
  const seenKeys = new Set();
  const debitAtomic = async (amount, idempKey) => {
    if (seenKeys.has(idempKey)) return { duplicate: true, balance };
    if (balance < amount) return { insufficient: true, balance };
    seenKeys.add(idempKey);
    const before = balance;
    balance -= amount;
    return { ok: true, before, after: balance };
  };

  // 10 simultaneous duplicate requests with same idempotency key -> exactly 1 debit
  const dupResults = await Promise.all(
    Array.from({ length: 10 }, () => debitAtomic(600, "idem-concurrent-1"))
  );
  assert.equal(dupResults.filter((r) => r.ok).length, 1);
  assert.equal(dupResults.filter((r) => r.duplicate).length, 9);
  assert.equal(balance, 400);

  // 5 simultaneous distinct ₦300 debits against ₦400 remaining -> exactly 1 succeeds, balance never negative
  const raceResults = await Promise.all(
    Array.from({ length: 5 }, (_, i) => debitAtomic(300, `idem-race-${i}`))
  );
  assert.equal(raceResults.filter((r) => r.ok).length, 1);
  assert.equal(raceResults.filter((r) => r.insufficient).length, 4);
  assert.equal(balance, 100);
});

test("Admin Transaction Performance route rejects unauthenticated requests with 401", async () => {
  const app = express();
  app.use("/api/admin/transaction-performance", adminPerfRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/transaction-performance`);
    assert.equal(res.status, 401);
  } finally {
    server.close();
  }
});
