/**
 * Manual Per-Plan Provider Routing Verification Suite
 * Tests all four routing options (DEFAULT, TELECOM_ABODE, VTUGATE, CHEAPEST),
 * bidirectional safe failover, unprofitable-route protection, bulk updates,
 * Reset to Default, MongoDB persistence, and Admin Audit Log recording.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const {
  DEFAULT_DATA_PROVIDER_CONFIG,
  normalizePlanRoutingOption,
  selectDataProviderRoute,
  canFailoverAfterProviderOutcome,
} = require("../services/dataProviderRouter.service");

const baseConfig = {
  ...DEFAULT_DATA_PROVIDER_CONFIG,
  primaryProvider: "TELECOM_ABODE",
  backupProvider: "VTUGATE",
  telecomAbodeEnabled: true,
  vtugateEnabled: true,
  autoFailoverEnabled: true,
  vtugateMode: "SANDBOX",
};

const sampleVtugatePlans = [
  {
    provider: "VTUGATE",
    networkCode: "01",
    network: "MTN",
    dataCategory: "sme",
    planCode: "vtu-mtn-1gb",
    serviceId: "149",
    sizeMb: 1000,
    validityDays: 30,
    costPrice: 487,
    faceValue: 500,
    deliveryRate: 99,
    available: true,
  },
  {
    provider: "VTUGATE",
    networkCode: "01",
    network: "MTN",
    dataCategory: "sme",
    planCode: "vtu-mtn-500mb",
    serviceId: "149",
    sizeMb: 500,
    validityDays: 7,
    costPrice: 254,
    faceValue: 260,
    deliveryRate: 99,
    available: true,
  },
];

test("1. All four routing options normalize and route accurately (DEFAULT, TELECOM_ABODE, VTUGATE, CHEAPEST)", () => {
  assert.equal(normalizePlanRoutingOption("AUTO"), "DEFAULT");
  assert.equal(normalizePlanRoutingOption("DEFAULT"), "DEFAULT");
  assert.equal(normalizePlanRoutingOption("TELECOM_ABODE"), "TELECOM_ABODE");
  assert.equal(normalizePlanRoutingOption("VTUGATE"), "VTUGATE");
  assert.equal(normalizePlanRoutingOption("CHEAPEST"), "CHEAPEST");

  // 1a. DEFAULT -> global primary (Telecom Abode)
  const rDefault = selectDataProviderRoute({
    config: baseConfig,
    planCode: "DATA-MTN-1GB",
    targetPlan: { networkCode: "01", name: "1GB Monthly - 30" },
    customerSellingPrice: 550,
    abodeCostPrice: 505,
    vtugatePlans: sampleVtugatePlans,
    allowSandboxRouting: true,
  });
  assert.equal(rDefault.allowed, true);
  assert.equal(rDefault.selectedProvider, "TELECOM_ABODE");
  assert.equal(rDefault.routingOption, "DEFAULT");

  // 1b. TELECOM_ABODE -> Telecom Abode
  const rAbode = selectDataProviderRoute({
    config: { ...baseConfig, planProviderOverrides: { "DATA-MTN-1GB": "TELECOM_ABODE" } },
    planCode: "DATA-MTN-1GB",
    targetPlan: { networkCode: "01", name: "1GB Monthly - 30" },
    customerSellingPrice: 550,
    abodeCostPrice: 505,
    vtugatePlans: sampleVtugatePlans,
    allowSandboxRouting: true,
  });
  assert.equal(rAbode.allowed, true);
  assert.equal(rAbode.selectedProvider, "TELECOM_ABODE");
  assert.equal(rAbode.routingOption, "TELECOM_ABODE");

  // 1c. VTUGATE -> VTUGATE (matched, profitable)
  const rVtugate = selectDataProviderRoute({
    config: { ...baseConfig, planProviderOverrides: { "DATA-MTN-1GB": "VTUGATE" } },
    planCode: "DATA-MTN-1GB",
    targetPlan: { networkCode: "01", name: "1GB Monthly - 30" },
    customerSellingPrice: 550,
    abodeCostPrice: 505,
    vtugatePlans: sampleVtugatePlans,
    allowSandboxRouting: true,
  });
  assert.equal(rVtugate.allowed, true);
  assert.equal(rVtugate.selectedProvider, "VTUGATE");
  assert.equal(rVtugate.routingOption, "VTUGATE");
  assert.equal(rVtugate.vtugatePlan.costPrice, 487);

  // 1d. CHEAPEST -> picks VTUGATE when VTUGATE (487) < Abode (505)
  const rCheapestVtu = selectDataProviderRoute({
    config: { ...baseConfig, planProviderOverrides: { "DATA-MTN-1GB": "CHEAPEST" } },
    planCode: "DATA-MTN-1GB",
    targetPlan: { networkCode: "01", name: "1GB Monthly - 30" },
    customerSellingPrice: 550,
    abodeCostPrice: 505,
    vtugatePlans: sampleVtugatePlans,
    allowSandboxRouting: true,
  });
  assert.equal(rCheapestVtu.allowed, true);
  assert.equal(rCheapestVtu.selectedProvider, "VTUGATE");
  assert.equal(rCheapestVtu.reason, "AUTO_CHEAPEST_VTUGATE");

  // 1e. CHEAPEST -> picks Telecom Abode when Abode (220) < VTUGATE (254)
  const rCheapestAbode = selectDataProviderRoute({
    config: { ...baseConfig, planProviderOverrides: { "DATA-MTN-500MB": "CHEAPEST" } },
    planCode: "DATA-MTN-500MB",
    targetPlan: { networkCode: "01", name: "500MB Weekly - 7" },
    customerSellingPrice: 260,
    abodeCostPrice: 220,
    vtugatePlans: sampleVtugatePlans,
    allowSandboxRouting: true,
  });
  assert.equal(rCheapestAbode.allowed, true);
  assert.equal(rCheapestAbode.selectedProvider, "TELECOM_ABODE");
  assert.equal(rCheapestAbode.reason, "AUTO_CHEAPEST_TELECOM_ABODE");
});

test("2. Bidirectional safe automatic failover works in both directions and blocks pending/ambiguous rerouting", () => {
  // 2a. TELECOM_ABODE override -> Abode unavailable pre-submit -> fails over to VTUGATE
  const abodeToVtu = selectDataProviderRoute({
    config: { ...baseConfig, planProviderOverrides: { "DATA-MTN-1GB": "TELECOM_ABODE" } },
    planCode: "DATA-MTN-1GB",
    targetPlan: { networkCode: "01", name: "1GB Monthly - 30" },
    customerSellingPrice: 550,
    abodeCostPrice: 505,
    abodePlanAvailable: false,
    vtugatePlans: sampleVtugatePlans,
    allowSandboxRouting: true,
  });
  assert.equal(abodeToVtu.allowed, true);
  assert.equal(abodeToVtu.selectedProvider, "VTUGATE");
  assert.equal(abodeToVtu.failoverUsed, true);

  // 2b. VTUGATE override -> VTUGATE balance insufficient pre-submit -> fails over to Telecom Abode
  const vtuToAbode = selectDataProviderRoute({
    config: { ...baseConfig, planProviderOverrides: { "DATA-MTN-1GB": "VTUGATE" } },
    planCode: "DATA-MTN-1GB",
    targetPlan: { networkCode: "01", name: "1GB Monthly - 30" },
    customerSellingPrice: 550,
    abodeCostPrice: 505,
    vtugatePlans: sampleVtugatePlans,
    vtugateBalanceSufficient: false,
    allowSandboxRouting: true,
  });
  assert.equal(vtuToAbode.allowed, true);
  assert.equal(vtuToAbode.selectedProvider, "TELECOM_ABODE");
  assert.equal(vtuToAbode.failoverUsed, true);

  // 2c. Post-submission failover allowed ONLY for definitive non-reversible failures in either direction
  assert.equal(
    canFailoverAfterProviderOutcome({
      config: baseConfig,
      failedProvider: "VTUGATE",
      outcome: "FAILED",
      definitiveNonReversibleFailure: true,
    }).allowed,
    true,
  );
  assert.equal(
    canFailoverAfterProviderOutcome({
      config: baseConfig,
      failedProvider: "VTUGATE",
      outcome: "PENDING",
      definitiveNonReversibleFailure: false,
    }).allowed,
    false,
  );
  assert.equal(
    canFailoverAfterProviderOutcome({
      config: baseConfig,
      failedProvider: "TELECOM_ABODE",
      outcome: "UNKNOWN",
      definitiveNonReversibleFailure: false,
    }).allowed,
    false,
  );
});

test("3. Unprofitable plan routes are blocked unless explicitly profitable or Head Office approved", () => {
  // Selling at ₦240 while VTUGATE costs ₦254 -> VTUGATE blocked; fails over to profitable Abode (₦220)
  const res = selectDataProviderRoute({
    config: { ...baseConfig, planProviderOverrides: { "DATA-MTN-500MB": "VTUGATE" } },
    planCode: "DATA-MTN-500MB",
    targetPlan: { networkCode: "01", name: "500MB Weekly - 7" },
    customerSellingPrice: 240,
    abodeCostPrice: 220,
    vtugatePlans: sampleVtugatePlans,
    allowSandboxRouting: true,
  });
  assert.equal(res.allowed, true);
  assert.equal(res.selectedProvider, "TELECOM_ABODE");
  assert.equal(res.failoverUsed, true);
  assert.match(res.reason, /UNPROFITABLE_ROUTE_BLOCKED/);
});

test("4. Controller bulk updates, Reset to Default, MongoDB persistence & Audit Log recording", async () => {
  const mongod = await MongoMemoryServer.create();
  try {
    await mongoose.connect(mongod.getUri());
    const AppSettings = require("../models/appSettings.model");
    const AdminAuditLog = require("../models/adminAuditLog.model");
    const controller = require("../controllers/dataProviders.controller");

    const invokeUpdate = async (body) => {
      let statusCode = 200;
      let payload = null;
      const req = {
        body,
        user: { _id: new mongoose.Types.ObjectId(), email: "ho@servicepay.ng", role: "HEAD_OFFICE" },
        ip: "127.0.0.1",
      };
      const res = {
        status(c) { statusCode = c; return this; },
        json(d) { payload = d; return this; },
      };
      await controller.updateConfig(req, res);
      return { statusCode, payload };
    };

    // Bulk apply CHEAPEST to 3 plans
    const bulk = await invokeUpdate({
      bulkPlanOverrides: {
        planCodes: ["DATA-MTN-1GB", "DATA-MTN-2GB", "DATA-AIRTEL-1GB"],
        provider: "CHEAPEST",
      },
    });
    assert.equal(bulk.statusCode, 200);
    assert.equal(bulk.payload.data.config.planProviderOverrides["DATA-MTN-1GB"], "CHEAPEST");
    assert.equal(bulk.payload.data.config.planProviderOverrides["DATA-MTN-2GB"], "CHEAPEST");
    assert.equal(bulk.payload.data.config.planProviderOverrides["DATA-AIRTEL-1GB"], "CHEAPEST");

    // Verify persisted in MongoDB
    const saved = await AppSettings.findOne({ key: "GLOBAL_SETTINGS" }).lean();
    assert.equal(saved.vtugateDataConfig.planProviderOverrides["DATA-MTN-1GB"], "CHEAPEST");

    // Reset all back to Default Provider
    const reset = await invokeUpdate({ resetPlanOverrides: true });
    assert.equal(reset.statusCode, 200);
    assert.deepEqual(reset.payload.data.config.planProviderOverrides, {});

    // Verify Audit Logs recorded both BULK_UPDATE and RESET
    const logs = await AdminAuditLog.find({ "metadata.module": "DATA_PROVIDERS" }).sort({ createdAt: 1 }).lean();
    assert.ok(logs.some((l) => l.action === "BULK_UPDATE_PLAN_PROVIDER_ROUTING"));
    assert.ok(logs.some((l) => l.action === "RESET_PLAN_PROVIDER_ROUTING"));
  } finally {
    await mongoose.disconnect();
    await mongod.stop();
  }
});
