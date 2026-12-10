"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const http = require("node:http");

const { NIGERIA_TERRITORIES, ZONES, validateTerritory } = require("../config/nigeriaTerritories");
const wf = require("../services/workforce.service");
const workforceRouter = require("../routes/adminWorkforce.routes");

test("Nigeria geographical directory covers all 6 geopolitical zones, 36 states + FCT (37), and 774 LGAs", () => {
  assert.equal(ZONES.length, 6);
  assert.equal(NIGERIA_TERRITORIES.length, 37);
  const totalLgas = NIGERIA_TERRITORIES.reduce((s, st) => s + st.lgas.length, 0);
  assert.equal(totalLgas, 774);

  const valid = validateTerritory({ state: "Kano", lga: "Nasarawa" });
  assert.equal(valid.valid, true);
  assert.equal(valid.zone, "North West");
  assert.equal(valid.state, "Kano");
  assert.equal(valid.lga, "Nasarawa");

  const fct = validateTerritory({ state: "Abuja", lga: "Bwari" });
  assert.equal(fct.valid, true);
  assert.equal(fct.state, "FCT");

  const badLga = validateTerritory({ state: "Lagos", lga: "Nasarawa" });
  assert.equal(badLga.valid, false);
});

test("Workforce role normalization maps Aggregator to canonical AGENT while preserving hierarchy roles", () => {
  assert.equal(wf.normalizeWorkforceRole("Aggregator"), "AGENT");
  assert.equal(wf.normalizeWorkforceRole("AGENT"), "AGENT");
  assert.equal(wf.normalizeWorkforceRole("State Manager"), "STATE_MANAGER");
  assert.equal(wf.normalizeWorkforceRole("Zonal Manager"), "ZONAL_MANAGER");
  assert.equal(wf.normalizeWorkforceRole("CUSTOMER"), null);
});

test("Weighted KPI score and performance-based salary calculation are accurate and never penalize provider/system failures", () => {
  const cfg = {
    monthlyBaseSalary: 150000,
    targets: {
      customerAcquisition: 100,
      activeCustomers: 50,
      transactionCount: 200,
      transactionVolume: 1000000,
    },
    kpiWeights: {
      customerAcquisition: 25,
      activeCustomers: 25,
      transactionCount: 25,
      transactionVolume: 25,
    },
    performanceBonusPool: 100000,
    maxPayableBonus: 80000,
  };

  // 100% attainment with 500 failed/reversed provider tx -> still 100% score (no automatic penalty!), capped at maxPayableBonus 80,000
  const full = wf.calculatePerformanceAndPayable(
    {
      customerRegistrations: 120,
      activeCustomers: 60,
      successfulTransactions: 250,
      failedOrReversedTransactions: 500,
      transactionVolume: 1500000,
    },
    cfg,
    12500,
    [{ amount: -5000, reason: "Authorized late-report adjustment" }]
  );
  assert.equal(full.performanceScore, 100);
  assert.equal(full.calculatedBonus, 80000);
  // Final Payable = 150,000 + 80,000 + 12,500 - 5,000 = 237,500
  assert.equal(full.finalPayable, 237500);

  // 50% attainment across all 4 KPIs -> 50% score -> 50,000 bonus
  const half = wf.calculatePerformanceAndPayable(
    {
      customerRegistrations: 50,
      activeCustomers: 25,
      successfulTransactions: 100,
      transactionVolume: 500000,
    },
    cfg,
    0,
    []
  );
  assert.equal(half.performanceScore, 50);
  assert.equal(half.calculatedBonus, 50000);
  assert.equal(half.finalPayable, 200000);
});

test("Workforce CSV report builder escapes values and outputs all required performance columns", () => {
  const csv = wf.buildPerformanceCsv([
    {
      staffId: "SP-SM-0001",
      fullName: 'Musa, "Test" Ibrahim',
      displayRole: "State Manager",
      zone: "North West",
      state: "Kano",
      lga: "Nasarawa",
      isActive: true,
      metrics: {
        customerRegistrations: 40,
        verifiedCustomers: 30,
        activeCustomers: 25,
        inactiveCustomers: 15,
        successfulTransactions: 180,
        failedOrReversedTransactions: 5,
        transactionVolume: 420000,
        revenueGenerated: 15000,
        customerRetentionPct: 62.5,
      },
      performanceScore: 78.5,
    },
  ]);
  assert.ok(csv.includes('"Staff ID","Full Name","Role"'));
  assert.ok(csv.includes('"Musa, ""Test"" Ibrahim"'));
  assert.ok(csv.includes('"78.5"'));
});

test("Workforce API rejects unauthenticated requests with 401", async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/admin/workforce", workforceRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/workforce/overview`);
    assert.equal(res.status, 401);
  } finally {
    server.close();
  }
});
