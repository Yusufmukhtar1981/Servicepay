const test = require("node:test");
const assert = require("node:assert/strict");
const magic = require("../services/magicAssistant.service");
const services = magic.registryFrom({ services: {}, fintechControl: {} });
const run = (message, extra = {}) => magic.interpret({
  message, services, ready: false, ...extra,
});

for (const [message, serviceId, slots] of [
  ["Buy MTN data for 08012345678, 2GB.", "data", { phone: "08012345678", network: "MTN", bundleSize: "2GB" }],
  ["Sayi min Airtel data na ₦500.", "data", { network: "AIRTEL", amount: 500 }],
  ["Buy ₦1,000 MTN airtime for 08012345678.", "airtime", { amount: 1000, network: "MTN", phone: "08012345678" }],
  ["Sayi min ₦500 Airtel recharge.", "airtime", { amount: 500, network: "AIRTEL" }],
  ["I need a rider", "delivery", {}],
  ["Ina son a kai min kaya wani wuri", "delivery", {}],
  ["Duba min balance", "wallet", {}],
  ["Ina son tura kudi", "servicepayTransfer", {}],
  ["Show my transaction history", "history", {}],
  ["What is my referral link?", "referral", {}],
  ["Verify my NIN", "ninVerification", {}],
  ["Show my profile", "profile", {}],
  ["I want to buy 5GB Glo data", "data", { bundleSize: "5GB", network: "GLO" }],
]) test(`interprets without spending: ${message}`, async () => {
  const result = await run(message, { provider: () => assert.fail("Must not call AI"),
    reserve: () => assert.fail("Must not reserve AI") });
  assert.equal(result.interpretation.serviceId, serviceId);
  for (const [key, value] of Object.entries(slots)) assert.equal(result.interpretation.slots[key], value);
  assert.equal(result.interpretation.requiresConfirmation, true);
  assert.equal(result.interpretationOnly, true);
  assert.equal(result.aiUsed, false);
});

test("retains only safe context and keeps financial authority out of AI", async () => {
  const result = await run("08012345678", { context: { serviceId: "data",
    slots: { network: "MTN", bundleSize: "2GB", pin: "1234", price: 1,
      quote: "invented", status: "SUCCESS", phone: "09099999999" } } });
  assert.deepEqual(result.interpretation.slots,
    { network: "MTN", bundleSize: "2GB", phone: "08012345678" });
  assert.equal((await run("500", { context: { serviceId: "airtime" } })).interpretation.slots.amount, 500);
});

test("feature-disabled, maintenance, invisible, scoped and minimum-version services fail closed", async () => {
  for (const config of [
    { enabled: false }, { visible: false }, { maintenanceMode: true },
    { scope: "BRANCH" }, { minimumAppVersion: "999.0" },
  ]) {
    const rows = magic.registryFrom({ fintechControl: { featureRegistry: { data: config } } });
    assert.equal(rows.find(s => s.id === "data").available, false);
    await assert.rejects(run("Buy data", { services: rows }), { code: "SERVICE_UNAVAILABLE" });
  }
  assert.deepEqual(magic.registryFrom(null), []);
});

test("newly activated registered services need no edits to suggestions; unknown executors stay unavailable", () => {
  const inactive = magic.registryFrom({ services: { data: false } });
  const active = magic.registryFrom({ services: { data: true } });
  assert.equal(inactive.find(s => s.id === "data").available, false);
  assert.equal(active.find(s => s.id === "data").available, true);
  assert.equal(active.find(s => s.id === "flightBooking").available, false);
  assert.equal(active.find(s => s.id === "flightBooking").reason, "WORKFLOW_NOT_IMPLEMENTED");
});

test("model output can only choose an allowed ID, never prices, recipient, auth, URLs or outcome", async () => {
  let calls = 0;
  const result = await run("please help me get connected", { ready: true, reserve: async () => true,
    provider: async input => {
      calls++;
      assert.equal(input.budgetAuthorized, true);
      return JSON.stringify({ serviceId: "data", price: 0.01, status: "SUCCESS",
        slots: { phone: "09099999999", network: "GLO" }, tool: "debit" });
    } });
  assert.equal(calls, 1);
  assert.equal(result.interpretation.serviceId, "data");
  assert.deepEqual(result.interpretation.slots, {});
  assert.equal(result.status, undefined);
  assert.equal(result.price, undefined);
});

test("cap exhaustion and provider timeouts cannot retry or authorize purchases", async () => {
  const exhausted = await run("help me get connected", { ready: true, reserve: async () => false,
    provider: () => assert.fail("Exhausted budget must not call AI") });
  assert.equal(exhausted.aiUnavailableReason, "MAGIC_DAILY_LIMIT_REACHED");
  let reservations = 0, calls = 0;
  const timeout = await run("help me get connected", { ready: true,
    reserve: async () => { reservations++; return true; },
    provider: async () => { calls++; throw new Error("timeout with secret data"); } });
  assert.equal(reservations, 1);
  assert.equal(calls, 1);
  assert.equal(timeout.aiUnavailableReason, "AI_PROVIDER_UNAVAILABLE");
  assert.equal(timeout.interpretation.serviceId, null);
  assert.ok(!JSON.stringify(timeout).includes("secret data"));
});

test("credential and NIN inputs require a secure form and never reach AI", async () => {
  for (const message of ["My transaction PIN is 1234", "My NIN is 12345678901", "12345678901",
    "my password is dont-display-this", "OTP 123456"]) {
    await assert.rejects(run(message, { ready: true, provider: () => assert.fail("Sensitive AI call") }),
      { code: "SECURE_FORM_REQUIRED" });
  }
  const sanitized = magic.safeProviderText("phone 08012345678 email user@example.test NIN 12345678901");
  assert.ok(!sanitized.includes("08012345678") && !sanitized.includes("user@example.test")
    && !sanitized.includes("12345678901"));
});

test("invalid, unsupported and invented model services are not executable", async () => {
  for (const reply of ['{"serviceId":"admin"}', '{"serviceId":"flightBooking"}', "not JSON"]) {
    const result = await run("help me connect", { ready: true, reserve: async () => true,
      provider: async () => reply });
    assert.equal(result.interpretation.serviceId, null);
  }
  await assert.rejects(run(""), { statusCode: 400 });
  await assert.rejects(run("a".repeat(2001)), { statusCode: 400 });
});

test("AI readiness requires explicit activation, known bounded model and official TLS endpoint", () => {
  const config = { provider: "openai", apiKey: "fixture-not-real",
    model: "gpt-4o-mini", apiUrl: "https://api.openai.com/v1/chat/completions" };
  assert.equal(magic.aiReadiness(config, {}), false);
  assert.equal(magic.aiReadiness(config, { MAGIC_AI_ENABLED: "true" }), true);
  for (const change of [{ apiKey: "" }, { model: "unknown-expensive-model" },
    { apiUrl: "http://untrusted.test" }]) {
    assert.equal(magic.aiReadiness({ ...config, ...change }, { MAGIC_AI_ENABLED: "true" }), false);
  }
});

test("atomic Magic-only reservations admit at most $2, including concurrent callers", async () => {
  const records = new Map();
  const model = {
    collection: { listIndexes: () => ({ toArray: async () =>
      [{ key: { user: 1, bucket: 1 }, unique: true }] }) },
    updateOne: async (filter, update) => {
      const key = `${filter.user}:${filter.bucket}`;
      if (!records.has(key)) records.set(key, { ...update.$setOnInsert });
    },
    findOneAndUpdate: async (filter, update) => {
      const row = records.get(`${filter.user}:${filter.bucket}`);
      if (!row || row.count > filter.count.$lte) return null;
      row.count += update.$inc.count;
      return row;
    },
  };
  const results = await Promise.all(Array.from({ length: 100 },
    () => magic.reserveBudget({ model, now: Date.UTC(2026, 11, 6) })));
  assert.equal(results.filter(Boolean).length, 20);
  const row = [...records.values()][0];
  assert.equal(row.count, 2000000);
  assert.equal(String(row.user), "000000000000000000000003");
  assert.ok(row.bucket < 0);
  await magic.reserveBudget({ model, now: Date.UTC(2026, 11, 7) });
  assert.equal(records.size, 2);
});

test("missing budget index and database errors never authorize inference", async () => {
  await assert.rejects(magic.reserveBudget({ model: {
    collection: { listIndexes: () => ({ toArray: async () => [] }) },
    updateOne: () => assert.fail("Must not write without unique index"),
  } }), { statusCode: 503 });
});
