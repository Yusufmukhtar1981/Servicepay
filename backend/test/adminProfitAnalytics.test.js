const test = require("node:test");
const assert = require("node:assert/strict");
const { Writable } = require("node:stream");

const service = require("../services/profitAnalytics.service");
const controller = require("../controllers/adminProfitAnalytics.controller");
const routes = require("../routes/adminProfitAnalytics.routes");

test("resolvePeriodRange computes all 10 Africa/Lagos reporting periods accurately", () => {
  // Reference: Thursday, Dec 10, 2026 at 14:30 WAT (13:30 UTC)
  const now = new Date("2026-12-10T13:30:00.000Z");

  const today = service.resolvePeriodRange("today", "", "", now);
  assert.equal(today.timezone, "Africa/Lagos");
  assert.equal(today.start.toISOString(), "2026-12-09T23:00:00.000Z"); // Dec 10 00:00 WAT
  assert.equal(today.end.toISOString(), "2026-12-10T23:00:00.000Z");   // Dec 11 00:00 WAT

  const yesterday = service.resolvePeriodRange("yesterday", "", "", now);
  assert.equal(yesterday.start.toISOString(), "2026-12-08T23:00:00.000Z");
  assert.equal(yesterday.end.toISOString(), "2026-12-09T23:00:00.000Z");

  // Dec 10, 2026 is Thursday -> Monday of this week is Dec 7, 2026 00:00 WAT = Dec 6 23:00 UTC
  const thisWeek = service.resolvePeriodRange("this_week", "", "", now);
  assert.equal(thisWeek.start.toISOString(), "2026-12-06T23:00:00.000Z");
  assert.equal(thisWeek.end.toISOString(), "2026-12-13T23:00:00.000Z");

  const lastWeek = service.resolvePeriodRange("last_week", "", "", now);
  assert.equal(lastWeek.start.toISOString(), "2026-11-29T23:00:00.000Z");
  assert.equal(lastWeek.end.toISOString(), "2026-12-06T23:00:00.000Z");

  const thisMonth = service.resolvePeriodRange("this_month", "", "", now);
  assert.equal(thisMonth.start.toISOString(), "2026-11-30T23:00:00.000Z");
  assert.equal(thisMonth.end.toISOString(), "2026-12-31T23:00:00.000Z");

  const lastMonth = service.resolvePeriodRange("last_month", "", "", now);
  assert.equal(lastMonth.start.toISOString(), "2026-10-31T23:00:00.000Z");
  assert.equal(lastMonth.end.toISOString(), "2026-11-30T23:00:00.000Z");

  const thisYear = service.resolvePeriodRange("this_year", "", "", now);
  assert.equal(thisYear.start.toISOString(), "2025-12-31T23:00:00.000Z");
  assert.equal(thisYear.end.toISOString(), "2026-12-31T23:00:00.000Z");

  const prevYear = service.resolvePeriodRange("previous_year", "", "", now);
  assert.equal(prevYear.start.toISOString(), "2024-12-31T23:00:00.000Z");
  assert.equal(prevYear.end.toISOString(), "2025-12-31T23:00:00.000Z");

  const custom = service.resolvePeriodRange("custom", "2026-12-01", "2026-12-05", now);
  assert.equal(custom.start.toISOString(), "2026-11-30T23:00:00.000Z");
  assert.equal(custom.end.toISOString(), "2026-12-05T23:00:00.000Z");

  const allTime = service.resolvePeriodRange("all_time", "", "", now);
  assert.equal(allTime.start, null);
  assert.equal(allTime.end, null);
});

test("parseFilters rejects invalid period, reversed custom range, and invalid sort", () => {
  assert.throws(() => service.parseFilters({ period: "invalid_period" }), /Invalid reporting period/);
  assert.throws(() => service.parseFilters({ period: "custom" }), /Custom date range requires/);
  assert.throws(
    () => service.parseFilters({ period: "custom", from: "2026-12-10", to: "2026-12-01" }),
    /Start date must precede/,
  );
  assert.throws(() => service.parseFilters({ sort: "hack" }), /Invalid sort option/);
  assert.throws(() => service.parseFilters({ customerId: "not-an-objectid" }), /Invalid customer ID/);
});

test("SERVICE_TYPES excludes wallet funding, internal transfers, and refunds from service profit", () => {
  for (const excluded of [
    "WALLET_FUNDING",
    "TRANSFER",
    "BANK_TRANSFER",
    "REFUND",
    "REFERRAL_BONUS",
    "REFERRAL_BONUS_REVERSAL",
  ]) {
    assert.equal(service.SERVICE_TYPES.includes(excluded), false, `${excluded} must be excluded`);
  }
  for (const included of ["DATA", "AIRTIME", "ELECTRICITY", "CABLE", "EXAM_PIN", "DELIVERY"]) {
    assert.equal(service.SERVICE_TYPES.includes(included), true, `${included} must be included`);
  }
});

test("headOfficeOnly middleware blocks non-Head-Office and scoped roles with HTTP 403", () => {
  const cases = [
    { staffAccess: null },
    { staffAccess: { isHeadOffice: false, scope: { type: "GLOBAL" } } },
    { staffAccess: { isHeadOffice: true, scope: { type: "BRANCH" } } },
  ];
  for (const req of cases) {
    let status = 200;
    let body = null;
    let nextCalled = false;
    routes.headOfficeOnly(
      req,
      {
        status(code) {
          status = code;
          return this;
        },
        json(payload) {
          body = payload;
        },
      },
      () => {
        nextCalled = true;
      },
    );
    assert.equal(nextCalled, false);
    assert.equal(status, 403);
    assert.equal(body.success, false);
  }

  let allowed = false;
  routes.headOfficeOnly(
    { staffAccess: { isHeadOffice: true, scope: { type: "GLOBAL" } } },
    {},
    () => {
      allowed = true;
    },
  );
  assert.equal(allowed, true);
});

test("exportReport generates valid Excel (XLSX) and PDF streams for customer and transaction reports", async () => {
  const originalStream = service.streamExportRows;
  service.streamExportRows = async function* (reportType) {
    if (reportType === "customers") {
      yield {
        customerName: "Amina Musa",
        customerId: "65f1a2b3c4d5e6f7a8b9c0d1",
        phone: "08012345678",
        totalTransactions: 5,
        verifiedTransactions: 4,
        unverifiedTransactions: 1,
        totalAmountPaid: 5000,
        totalProviderCost: 3800,
        totalProfitGenerated: 200,
      };
    } else {
      yield {
        reference: "DATA-TEST-001",
        customerName: "Amina Musa",
        phone: "08012345678",
        serviceType: "DATA",
        amountPaid: 1000,
        providerCost: 950,
        netProfit: 50,
        status: "SUCCESSFUL",
        profitLabel: "Verified Profit",
        createdAt: "2026-12-10T10:00:00.000Z",
      };
      yield {
        reference: "AIRTIME-TEST-002",
        customerName: "Amina Musa",
        phone: "08012345678",
        serviceType: "AIRTIME",
        amountPaid: 500,
        providerCost: null,
        netProfit: null,
        status: "SUCCESSFUL",
        profitLabel: "Unverified Profit",
        createdAt: "2026-12-10T10:05:00.000Z",
      };
    }
  };

  try {
    for (const [format, reportType, magic] of [
      ["xlsx", "customers", Buffer.from([0x50, 0x4b, 0x03, 0x04])],
      ["xlsx", "transactions", Buffer.from([0x50, 0x4b, 0x03, 0x04])],
      ["pdf", "customers", Buffer.from("%PDF-")],
      ["pdf", "transactions", Buffer.from("%PDF-")],
    ]) {
      const chunks = [];
      const headers = {};
      const res = new Writable({
        write(chunk, _enc, cb) {
          chunks.push(Buffer.from(chunk));
          cb();
        },
      });
      res.set = (k, v) => { headers[k.toLowerCase()] = v; };
      res.attachment = (name) => { headers["content-disposition"] = `attachment; filename="${name}"`; };
      res.type = (t) => { headers["content-type"] = t; };
      res.status = () => res;
      res.json = () => res;
      res.headersSent = false;

      const done = new Promise((resolve) => res.once("finish", resolve));
      await controller.exportReport(
        { query: { format, reportType, period: "this_month" } },
        res,
      );
      await done;
      const buf = Buffer.concat(chunks);
      assert.ok(buf.length > 200, `${format}/${reportType} should produce non-empty output`);
      assert.ok(
        buf.subarray(0, magic.length).equals(magic),
        `${format}/${reportType} should have valid ${format.toUpperCase()} header`,
      );
    }
  } finally {
    service.streamExportRows = originalStream;
  }
});
