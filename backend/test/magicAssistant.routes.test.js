const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createRouter } = require("../routes/magicAssistant.routes");
const { featureBindingsForRequest } = require("../config/featureRouteRegistry");

const serve = async (options, callback) => {
  const app = express();
  app.use(express.json({ limit: "8kb" }));
  const auth = (req, res, next) => {
    const role = req.get("X-Test-Role");
    if (!role) return res.status(401).json({ success: false });
    req.user = { _id: "000000000000000000000123", role }; next();
  };
  const service = { DAILY_LIMIT_USD: 2, aiReadiness: () => false,
    admitRequest: async () => true,
    loadRegistry: async () => [{ id: "data", available: true }, { id: "delivery", available: true }],
    interpret: async () => ({ success: true, interpretationOnly: true }), ...options.service };
  app.use("/api/magic", createRouter({ authenticate: auth, service, delivery: options.delivery }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const request = (path, role, body) => fetch(`http://127.0.0.1:${server.address().port}/api/magic${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(role ? { "X-Test-Role": role } : {}), "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try { await callback(request); } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
};

test("all Marketing/staff/anonymous identities are denied customer Magic access", async () => {
  await serve({}, async request => {
    for (const route of ["/services", "/interpret", "/delivery",
      "/voice/capabilities", "/voice/transcribe", "/voice/speak"]) {
      for (const role of [undefined, "HEAD_OFFICE", "DELIVERY_RIDER", "ADMIN"]) {
        const result = await request(route, role,
          ["/services", "/voice/capabilities"].includes(route) ? undefined : {});
        assert.equal(result.status, role ? 403 : 401);
      }
    }
  });
});

test("authenticated registry is not cacheable and reports the separate Magic cap", async () => {
  await serve({}, async request => {
    const response = await request("/services", "CUSTOMER");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal((await response.json()).ai.dailyLimitUsd, 2);
  });
});

test("rate-limit and database failures fail closed without invoking interpretation", async () => {
  for (const [admitRequest, expected] of [
    [async () => false, 429], [async () => { throw new Error("private db diagnostic"); }, 503],
  ]) await serve({ service: { admitRequest, interpret: () => assert.fail("Rejected request") } },
    async request => {
      const result = await request("/interpret", "CUSTOMER", { message: "Buy data" });
      assert.equal(result.status, expected);
      assert.ok(!(await result.text()).includes("private db diagnostic"));
    });
});

test("Magic delivery cannot debit on missing confirmation, stale price, disabled service or bad PIN", async () => {
  const base = { confirmed: true, confirmedDeliveryFee: 1500, confirmedPricingVersion: "v1" };
  for (const [body, disabled, badPin, expected] of [
    [{}, false, false, 400], [{ ...base, confirmed: false }, false, false, 400],
    [{ ...base, confirmedDeliveryFee: 1 }, false, false, 409],
    [{ ...base, confirmedPricingVersion: "v0" }, false, false, 409],
    [base, true, false, 409], [base, false, true, 400],
  ]) {
    await serve({
      service: disabled ? { loadRegistry: async () => [] } : {},
      delivery: { pricing: async () => ({ price: 1500, version: "v1" }),
        pin: (req, res, next) => badPin ? res.status(400).json({ code: "TRANSACTION_PIN_REQUIRED" }) : next(),
        coverage: (req, res, next) => next(),
        create: () => assert.fail("No debit or delivery creation allowed") },
    }, async request => assert.equal((await request("/delivery", "CUSTOMER", body)).status, expected));
  }
});

test("confirmed delivery runs server PIN and coverage before the original creation handler", async () => {
  const order = [];
  await serve({ delivery: {
    pricing: async () => ({ price: 1500, version: "v1" }),
    pin: (req, res, next) => { order.push("pin"); delete req.body.transactionPin; next(); },
    coverage: (req, res, next) => { order.push("coverage"); next(); },
    create: (req, res) => {
      order.push("create");
      assert.equal(req.body.transactionPin, undefined);
      assert.equal(req.body.deliveryPriceVersion, "v1");
      assert.equal(req.get("Idempotency-Key"), undefined);
      // Real controller requires its own valid durable idempotency key.
      assert.equal(req.body.idempotencyKey, "fixture-magic-delivery-0001");
      res.json({ success: true, delivery: { status: "PENDING" } });
    },
  } }, async request => {
    const response = await request("/delivery", "CUSTOMER", { confirmed: true,
      confirmedDeliveryFee: 1500, confirmedPricingVersion: "v1",
      transactionPin: "1234", idempotencyKey: "fixture-magic-delivery-0001" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).delivery.status, "PENDING");
  });
  assert.deepEqual(order, ["pin", "coverage", "create"]);
});

test("Magic delivery is bound to the same global Delivery feature gate as the original route", () => {
  const keys = featureBindingsForRequest({ method: "POST", path: "/api/magic/delivery",
    originalUrl: "/api/magic/delivery", body: {} });
  assert.ok(keys.includes("delivery"));
});
