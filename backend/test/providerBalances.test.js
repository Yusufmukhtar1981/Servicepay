/**
 * Provider Wallet Balance & Connectivity Verification Suite
 * Tests official Telecom Abode GET /api/user and VTUGATE POST /api/v1/accountdetails
 * (both LIVE and SANDBOX), 45s caching, stale/unavailable fallbacks (never fake ₦0),
 * and default ₦10,000 low-balance thresholds.
 */

const test = require("node:test");
const assert = require("node:assert/strict");

const telecomAbode = require("../services/telecomAbode.service");
const { createTelecomAbodeService } = telecomAbode;
const vtugateClient = require("../services/vtugate.service");
const { DEFAULT_DATA_PROVIDER_CONFIG, sanitizeDataProviderConfig } = require("../services/dataProviderRouter.service");

const HAS_ABODE_KEY = Boolean(String(process.env.TELECOM_ABODE_API_KEY || "").trim());
const HAS_VTUGATE_LIVE = Boolean(String(process.env.VTUGATE_API_KEY || "").trim());
const HAS_VTUGATE_SANDBOX = Boolean(String(process.env.VTUGATE_TEST_API_KEY || "").trim());

test("1. Live Telecom Abode official GET /api/user retrieves actual LIVE NGN balance and caches for 45s", { skip: !HAS_ABODE_KEY }, async () => {
  const fresh = await telecomAbode.getAccountBalance({ bypassCache: true });
  assert.equal(typeof fresh.balance, "number");
  assert.equal(Number.isFinite(fresh.balance), true);
  assert.equal(fresh.currency, "NGN");
  assert.equal(fresh.cached, false);
  assert.ok(fresh.updatedAt, "Expected ISO updatedAt timestamp");

  const second = await telecomAbode.getAccountBalance();
  assert.equal(second.cached, true, "Second call within 45s TTL should serve cached balance");
  assert.equal(second.balance, fresh.balance);
});

test("2. Live VTUGATE LIVE and SANDBOX balances are retrieved and clearly separated", { skip: !(HAS_VTUGATE_LIVE && HAS_VTUGATE_SANDBOX) }, async () => {
  const [live, sandbox] = await Promise.all([
    vtugateClient.getAccountDetails({ mode: "LIVE", bypassCache: true }),
    vtugateClient.getAccountDetails({ mode: "SANDBOX", bypassCache: true }),
  ]);
  assert.equal(live.mode, "LIVE");
  assert.equal(sandbox.mode, "SANDBOX");
  assert.equal(live.connected, true);
  assert.equal(sandbox.connected, true);
  assert.equal(typeof live.walletBalance, "number");
  assert.equal(typeof sandbox.walletBalance, "number");
});

test("3. Telecom Abode balance parser rejects missing/non-numeric balance (never returns fake ₦0)", async () => {
  const mockSvc = createTelecomAbodeService({
    apiKey: "test-key",
    transport: async () => ({ status: 200, data: { status: "success", user: { name: "Test" } } }),
  });
  await assert.rejects(
    () => mockSvc.getAccountBalance({ bypassCache: true }),
    /valid numeric wallet balance/,
  );
});

test("4. Default low-balance warning thresholds are ₦10,000 for both providers and configurable", () => {
  assert.equal(DEFAULT_DATA_PROVIDER_CONFIG.lowBalanceThresholds.TELECOM_ABODE, 10000);
  assert.equal(DEFAULT_DATA_PROVIDER_CONFIG.lowBalanceThresholds.VTUGATE, 10000);

  const custom = sanitizeDataProviderConfig({
    lowBalanceThresholds: { TELECOM_ABODE: 25000, VTUGATE: 15000 },
  });
  assert.equal(custom.lowBalanceThresholds.TELECOM_ABODE, 25000);
  assert.equal(custom.lowBalanceThresholds.VTUGATE, 15000);
});
