// Read-only native MongoDB profit analytics service.
// Never modifies transactions, wallet balances, or provider records, and never uses server-side JS.
const mongoose = require("mongoose");
const Transaction = require("../models/transaction.model");
const User = require("../models/user.model");

const LAGOS_OFFSET_MS = 3600 * 1000; // Africa/Lagos is permanently UTC+1 (no DST)

// Excluded from service profit unless an actual fee is earned:
// WALLET_FUNDING, TRANSFER, BANK_TRANSFER, REFUND, REFERRAL_BONUS,
// REFERRAL_BONUS_REVERSAL, EMPOWERMENT_FUNDING, EMPOWERMENT_DISBURSEMENT
const SERVICE_TYPES = Object.freeze([
  "DATA",
  "AIRTIME",
  "ELECTRICITY",
  "CABLE",
  "EXAM_PIN",
  "DELIVERY",
  "INTERSTATE_LOGISTICS",
  "ID_VERIFICATION",
  "MARKETPLACE",
  "EDUPAY",
  "AMANA",
  "PROTECTED_DEAL",
  "SOLAR_DEPOSIT",
  "SOLAR_INSTALLMENT",
  "PHONE_FINANCING_DEPOSIT",
  "PHONE_FINANCING_INSTALLMENT",
]);

const PRIMARY_SERVICES = Object.freeze([
  "DATA",
  "AIRTIME",
  "ELECTRICITY",
  "CABLE",
  "EXAM_PIN",
]);

const PERIODS = Object.freeze([
  "today",
  "yesterday",
  "this_week",
  "last_week",
  "this_month",
  "last_month",
  "this_year",
  "previous_year",
  "custom",
  "all_time",
]);

const CUSTOMER_SORTS = Object.freeze([
  "highest_profit",
  "lowest_profit",
  "volume",
]);

const fail = (message, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode });

const escapeRegex = (s) =>
  String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function lagosDateParts(now = new Date()) {
  const shifted = new Date(now.getTime() + LAGOS_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(), // 0-based
    day: shifted.getUTCDate(),
    dayOfWeek: shifted.getUTCDay(), // 0 = Sun, 1 = Mon ... 6 = Sat
  };
}

function lagosMidnightUtc(year, monthIndex, day) {
  return new Date(Date.UTC(year, monthIndex, day, 0, 0, 0, 0) - LAGOS_OFFSET_MS);
}

function parseIsoDay(value, label) {
  const str = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    throw fail(`Invalid ${label} date. Use YYYY-MM-DD.`);
  }
  const [y, m, d] = str.split("-").map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (
    Number.isNaN(check.getTime()) ||
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== m - 1 ||
    check.getUTCDate() !== d
  ) {
    throw fail(`Invalid ${label} date.`);
  }
  return { y, m: m - 1, d, iso: str };
}

function resolvePeriodRange(periodInput = "this_month", fromInput = "", toInput = "", now = new Date()) {
  const period = String(periodInput || "this_month").trim().toLowerCase();
  if (!PERIODS.includes(period)) {
    throw fail("Invalid reporting period.");
  }

  const { year, month, day, dayOfWeek } = lagosDateParts(now);

  if (period === "all_time") {
    return { period, timezone: "Africa/Lagos", start: null, end: null };
  }

  if (period === "today") {
    return {
      period,
      timezone: "Africa/Lagos",
      start: lagosMidnightUtc(year, month, day),
      end: lagosMidnightUtc(year, month, day + 1),
    };
  }

  if (period === "yesterday") {
    return {
      period,
      timezone: "Africa/Lagos",
      start: lagosMidnightUtc(year, month, day - 1),
      end: lagosMidnightUtc(year, month, day),
    };
  }

  if (period === "this_week" || period === "last_week") {
    // Monday-based business week in Africa/Lagos
    const daysSinceMonday = (dayOfWeek + 6) % 7;
    const thisMondayDay = day - daysSinceMonday;
    if (period === "this_week") {
      return {
        period,
        timezone: "Africa/Lagos",
        start: lagosMidnightUtc(year, month, thisMondayDay),
        end: lagosMidnightUtc(year, month, thisMondayDay + 7),
      };
    }
    return {
      period,
      timezone: "Africa/Lagos",
      start: lagosMidnightUtc(year, month, thisMondayDay - 7),
      end: lagosMidnightUtc(year, month, thisMondayDay),
    };
  }

  if (period === "this_month") {
    return {
      period,
      timezone: "Africa/Lagos",
      start: lagosMidnightUtc(year, month, 1),
      end: lagosMidnightUtc(year, month + 1, 1),
    };
  }

  if (period === "last_month") {
    return {
      period,
      timezone: "Africa/Lagos",
      start: lagosMidnightUtc(year, month - 1, 1),
      end: lagosMidnightUtc(year, month, 1),
    };
  }

  if (period === "this_year") {
    return {
      period,
      timezone: "Africa/Lagos",
      start: lagosMidnightUtc(year, 0, 1),
      end: lagosMidnightUtc(year + 1, 0, 1),
    };
  }

  if (period === "previous_year") {
    return {
      period,
      timezone: "Africa/Lagos",
      start: lagosMidnightUtc(year - 1, 0, 1),
      end: lagosMidnightUtc(year, 0, 1),
    };
  }

  // custom
  const fromStr = String(fromInput || "").trim();
  const toStr = String(toInput || "").trim();
  if (!fromStr && !toStr) {
    throw fail("Custom date range requires a start date or end date.");
  }
  const fromParsed = fromStr ? parseIsoDay(fromStr, "start") : null;
  const toParsed = toStr ? parseIsoDay(toStr, "end") : null;
  if (fromParsed && toParsed && fromParsed.iso > toParsed.iso) {
    throw fail("Start date must precede or equal end date.");
  }
  return {
    period: "custom",
    timezone: "Africa/Lagos",
    start: fromParsed ? lagosMidnightUtc(fromParsed.y, fromParsed.m, fromParsed.d) : null,
    end: toParsed ? lagosMidnightUtc(toParsed.y, toParsed.m, toParsed.d + 1) : null,
    from: fromParsed?.iso || null,
    to: toParsed?.iso || null,
  };
}

function parseFilters(query = {}, now = new Date()) {
  const range = resolvePeriodRange(query.period || "this_month", query.from, query.to, now);
  const service = String(query.service || "").trim().toUpperCase();
  if (service && service !== "ALL" && service !== "OTHER" && !SERVICE_TYPES.includes(service)) {
    throw fail("Invalid service filter.");
  }
  const status = String(query.status || "").trim().toUpperCase();
  if (status && !["ALL", "SUCCESSFUL", "FAILED", "PENDING", "REFUNDED"].includes(status)) {
    throw fail("Invalid status filter.");
  }
  const verification = String(query.verification || "").trim().toUpperCase();
  if (verification && !["ALL", "VERIFIED", "UNVERIFIED"].includes(verification)) {
    throw fail("Invalid verification filter.");
  }
  const q = String(query.q || "").trim();
  if (q.length > 120) {
    throw fail("Search query is limited to 120 characters.");
  }
  const sort = String(query.sort || "highest_profit").trim().toLowerCase();
  if (!CUSTOMER_SORTS.includes(sort)) {
    throw fail("Invalid sort option.");
  }
  let customerObjectId = null;
  if (query.customerId) {
    const rawCid = String(query.customerId).trim();
    if (!mongoose.Types.ObjectId.isValid(rawCid)) {
      throw fail("Invalid customer ID.");
    }
    customerObjectId = new mongoose.Types.ObjectId(rawCid);
  }
  return {
    range,
    service: service && service !== "ALL" ? service : "",
    status: status && status !== "ALL" ? status : "",
    verification: verification && verification !== "ALL" ? verification : "",
    q,
    sort,
    customerObjectId,
  };
}

function parsePagination(query = {}, maxLimit = 100) {
  const page = Number(query.page || 1);
  const limit = Number(query.limit || 25);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw fail("Invalid pagination parameters.");
  }
  return { page, limit, skip: (page - 1) * limit };
}

function buildBaseMatch(filters) {
  const match = {};
  if (filters.service === "OTHER") {
    match.serviceType = { $in: SERVICE_TYPES.filter((s) => !PRIMARY_SERVICES.includes(s)) };
  } else if (filters.service) {
    match.serviceType = filters.service;
  } else {
    match.serviceType = { $in: SERVICE_TYPES };
  }

  if (filters.customerObjectId) {
    match.customerId = filters.customerObjectId;
  }

  if (filters.range.start || filters.range.end) {
    match.createdAt = {};
    if (filters.range.start) match.createdAt.$gte = filters.range.start;
    if (filters.range.end) match.createdAt.$lt = filters.range.end;
  }

  return match;
}

// Native MongoDB kobo converter: converts finite number >= 0 to integer kobo, else null.
const toKobo = (expr) => ({
  $cond: [
    {
      $and: [
        { $isNumber: expr },
        { $gte: [expr, 0] },
        { $lt: [expr, Number.MAX_SAFE_INTEGER / 100] },
      ],
    },
    { $floor: { $add: [{ $multiply: [{ $add: [expr, Number.EPSILON] }, 100] }, 0.5] } },
    null,
  ],
});

const isEmptyField = (expr) => ({ $in: [{ $ifNull: [expr, ""] }, ["", null]] });
const koboToNaira = (kobo) => (kobo === null || kobo === undefined ? null : Math.round(kobo) / 100);

// Core profit enrichment stages applied after initial $match.
// Formula: Net Transaction Profit = Customer Amount Paid - Actual Provider Cost.
function profitEnrichmentStages() {
  const invoice = "$providerResponse.financialAccounting";
  return [
    // Satisfies the existing partial index on reversedTransactionId ($type: objectId)
    {
      $lookup: {
        from: Transaction.collection.name,
        localField: "_id",
        foreignField: "reversedTransactionId",
        let: { owner: "$customerId" },
        pipeline: [
          {
            $match: {
              reversedTransactionId: { $type: "objectId" },
              serviceType: "REFUND",
              status: { $in: ["SUCCESS", "SUCCESSFUL", "REFUNDED"] },
              $expr: { $eq: ["$customerId", "$$owner"] },
            },
          },
          { $limit: 1 },
          { $project: { _id: 1 } },
        ],
        as: "_linkedRefund",
      },
    },
    {
      $set: {
        _hasReversal: {
          $or: [
            { $eq: ["$status", "REFUNDED"] },
            { $not: [isEmptyField("$reversalReference")] },
            { $not: [isEmptyField("$reversalTransactionId")] },
            { $not: [isEmptyField("$reversedTransactionId")] },
            { $gt: [{ $size: "$_linkedRefund" }, 0] },
          ],
        },
        _amountKobo: toKobo("$amount"),
        _invoiceCostKobo: toKobo(`${invoice}.providerCost`),
        _dataPriceKobo: toKobo("$providerResponse.providerPrice"),
        _topLevelCostKobo: toKobo("$providerCost"),
      },
    },
    {
      $set: {
        _effectiveStatus: {
          $switch: {
            branches: [
              { case: "$_hasReversal", then: "REFUNDED" },
              { case: { $in: ["$status", ["SUCCESS", "SUCCESSFUL"]] }, then: "SUCCESSFUL" },
              { case: { $eq: ["$status", "FAILED"] }, then: "FAILED" },
            ],
            default: "PENDING",
          },
        },
        _providerCostKobo: {
          $switch: {
            branches: [
              {
                case: {
                  $and: [
                    { $ne: ["$_invoiceCostKobo", null] },
                    {
                      $not: [
                        {
                          $in: [
                            `${invoice}.status`,
                            ["AWAITING_FULFILLMENT", "PROVIDER_COST_UNCONFIRMED", "AWAITING_PROVIDER_COST"],
                          ],
                        },
                      ],
                    },
                  ],
                },
                then: "$_invoiceCostKobo",
              },
              {
                case: {
                  $and: [
                    { $eq: ["$serviceType", "DATA"] },
                    { $gt: ["$_dataPriceKobo", 0] },
                  ],
                },
                then: "$_dataPriceKobo",
              },
              {
                case: { $ne: ["$_topLevelCostKobo", null] },
                then: "$_topLevelCostKobo",
              },
            ],
            default: null,
          },
        },
      },
    },
    {
      $set: {
        _isRealizedSuccess: {
          $and: [
            { $eq: ["$_effectiveStatus", "SUCCESSFUL"] },
            { $ne: ["$_amountKobo", null] },
          ],
        },
      },
    },
    {
      $set: {
        _isVerifiedProfit: {
          $and: ["$_isRealizedSuccess", { $ne: ["$_providerCostKobo", null] }],
        },
        _isUnverifiedProfit: {
          $and: ["$_isRealizedSuccess", { $eq: ["$_providerCostKobo", null] }],
        },
        _netProfitKobo: {
          $cond: [
            { $and: ["$_isRealizedSuccess", { $ne: ["$_providerCostKobo", null] }] },
            { $subtract: ["$_amountKobo", "$_providerCostKobo"] },
            null,
          ],
        },
        _profitStatus: {
          $switch: {
            branches: [
              { case: { $not: ["$_isRealizedSuccess"] }, then: "EXCLUDED" },
              { case: { $ne: ["$_providerCostKobo", null] }, then: "VERIFIED" },
            ],
            default: "UNVERIFIED",
          },
        },
        _serviceBucket: {
          $cond: [
            { $in: ["$serviceType", PRIMARY_SERVICES] },
            "$serviceType",
            "OTHER",
          ],
        },
      },
    },
  ];
}

function customerLookupStages() {
  return [
    {
      $lookup: {
        from: User.collection.name,
        localField: "customerId",
        foreignField: "_id",
        pipeline: [{ $project: { fullName: 1, phone: 1 } }],
        as: "_customerDoc",
      },
    },
    {
      $set: {
        _customer: { $arrayElemAt: ["$_customerDoc", 0] },
      },
    },
    {
      $set: {
        customerName: { $ifNull: ["$_customer.fullName", "Customer"] },
        customerPhone: { $ifNull: ["$_customer.phone", ""] },
      },
    },
  ];
}

function trendBucketGroup(dateFormat) {
  return [
    { $match: { _isRealizedSuccess: true } },
    {
      $group: {
        _id: {
          $dateToString: {
            date: "$createdAt",
            format: dateFormat,
            timezone: "Africa/Lagos",
          },
        },
        grossRevenueKobo: { $sum: "$_amountKobo" },
        providerCostKobo: { $sum: { $ifNull: ["$_providerCostKobo", 0] } },
        netProfitKobo: { $sum: { $ifNull: ["$_netProfitKobo", 0] } },
        successfulTransactions: { $sum: 1 },
        verifiedTransactions: { $sum: { $cond: ["$_isVerifiedProfit", 1, 0] } },
        unverifiedTransactions: { $sum: { $cond: ["$_isUnverifiedProfit", 1, 0] } },
      },
    },
    { $sort: { _id: 1 } },
  ];
}

function formatTrendRows(rows = []) {
  return rows.map((r) => ({
    bucket: r._id,
    grossRevenue: koboToNaira(r.grossRevenueKobo || 0),
    providerCost: koboToNaira(r.providerCostKobo || 0),
    netProfit: koboToNaira(r.netProfitKobo || 0),
    successfulTransactions: r.successfulTransactions || 0,
    verifiedTransactions: r.verifiedTransactions || 0,
    unverifiedTransactions: r.unverifiedTransactions || 0,
  }));
}

async function getOverview(query = {}, now = new Date()) {
  const filters = parseFilters(query, now);
  const match = buildBaseMatch(filters);

  const [result] = await Transaction.aggregate([
    { $match: match },
    ...profitEnrichmentStages(),
    {
      $facet: {
        summary: [
          {
            $group: {
              _id: null,
              totalGrossRevenueKobo: {
                $sum: { $cond: ["$_isRealizedSuccess", "$_amountKobo", 0] },
              },
              verifiedGrossRevenueKobo: {
                $sum: { $cond: ["$_isVerifiedProfit", "$_amountKobo", 0] },
              },
              totalProviderCostKobo: {
                $sum: { $cond: ["$_isVerifiedProfit", "$_providerCostKobo", 0] },
              },
              totalNetProfitKobo: {
                $sum: { $cond: ["$_isVerifiedProfit", "$_netProfitKobo", 0] },
              },
              totalSuccessfulTransactions: {
                $sum: { $cond: ["$_isRealizedSuccess", 1, 0] },
              },
              verifiedProfitTransactions: {
                $sum: { $cond: ["$_isVerifiedProfit", 1, 0] },
              },
              unverifiedProfitTransactions: {
                $sum: { $cond: ["$_isUnverifiedProfit", 1, 0] },
              },
              failedTransactions: {
                $sum: { $cond: [{ $eq: ["$_effectiveStatus", "FAILED"] }, 1, 0] },
              },
              pendingTransactions: {
                $sum: { $cond: [{ $eq: ["$_effectiveStatus", "PENDING"] }, 1, 0] },
              },
              refundedTransactions: {
                $sum: { $cond: [{ $eq: ["$_effectiveStatus", "REFUNDED"] }, 1, 0] },
              },
              totalRefundedAmountKobo: {
                $sum: {
                  $cond: [
                    { $eq: ["$_effectiveStatus", "REFUNDED"] },
                    { $ifNull: ["$_amountKobo", 0] },
                    0,
                  ],
                },
              },
            },
          },
        ],
        services: [
          {
            $group: {
              _id: "$_serviceBucket",
              grossRevenueKobo: {
                $sum: { $cond: ["$_isRealizedSuccess", "$_amountKobo", 0] },
              },
              providerCostKobo: {
                $sum: { $cond: ["$_isVerifiedProfit", "$_providerCostKobo", 0] },
              },
              netProfitKobo: {
                $sum: { $cond: ["$_isVerifiedProfit", "$_netProfitKobo", 0] },
              },
              transactionCount: {
                $sum: { $cond: ["$_isRealizedSuccess", 1, 0] },
              },
              verifiedCount: {
                $sum: { $cond: ["$_isVerifiedProfit", 1, 0] },
              },
              unverifiedCount: {
                $sum: { $cond: ["$_isUnverifiedProfit", 1, 0] },
              },
              failedCount: {
                $sum: { $cond: [{ $eq: ["$_effectiveStatus", "FAILED"] }, 1, 0] },
              },
              refundedCount: {
                $sum: { $cond: [{ $eq: ["$_effectiveStatus", "REFUNDED"] }, 1, 0] },
              },
            },
          },
        ],
        daily: trendBucketGroup("%Y-%m-%d"),
        weekly: trendBucketGroup("%G-W%V"),
        monthly: trendBucketGroup("%Y-%m"),
        yearly: trendBucketGroup("%Y"),
      },
    },
  ]).option({ maxTimeMS: 30000 });

  const s = (result && result.summary && result.summary[0]) || {};
  const verifiedTx = s.verifiedProfitTransactions || 0;
  const totalNetProfitKobo = s.totalNetProfitKobo || 0;
  const avgProfitKobo = verifiedTx > 0 ? Math.round(totalNetProfitKobo / verifiedTx) : 0;

  const SERVICE_LABELS = {
    DATA: "Data",
    AIRTIME: "Airtime",
    ELECTRICITY: "Electricity",
    CABLE: "Cable TV",
    EXAM_PIN: "Exam PIN",
    OTHER: "Other Services",
  };
  const serviceMap = new Map((result?.services || []).map((r) => [r._id, r]));
  const services = [...PRIMARY_SERVICES, "OTHER"].map((key) => {
    const r = serviceMap.get(key) || {};
    return {
      serviceKey: key,
      label: SERVICE_LABELS[key] || key,
      grossRevenue: koboToNaira(r.grossRevenueKobo || 0),
      providerCost: koboToNaira(r.providerCostKobo || 0),
      netProfit: koboToNaira(r.netProfitKobo || 0),
      transactionCount: r.transactionCount || 0,
      verifiedCount: r.verifiedCount || 0,
      unverifiedCount: r.unverifiedCount || 0,
      failedCount: r.failedCount || 0,
      refundedCount: r.refundedCount || 0,
    };
  });

  return {
    period: filters.range.period,
    timezone: filters.range.timezone,
    range: {
      start: filters.range.start ? filters.range.start.toISOString() : null,
      end: filters.range.end ? filters.range.end.toISOString() : null,
    },
    overview: {
      totalGrossRevenue: koboToNaira(s.totalGrossRevenueKobo || 0),
      verifiedGrossRevenue: koboToNaira(s.verifiedGrossRevenueKobo || 0),
      totalProviderCost: koboToNaira(s.totalProviderCostKobo || 0),
      totalNetProfit: koboToNaira(totalNetProfitKobo),
      totalSuccessfulTransactions: s.totalSuccessfulTransactions || 0,
      verifiedProfitTransactions: verifiedTx,
      unverifiedProfitTransactions: s.unverifiedProfitTransactions || 0,
      averageProfitPerTransaction: koboToNaira(avgProfitKobo),
      failedTransactions: s.failedTransactions || 0,
      pendingTransactions: s.pendingTransactions || 0,
      refundedTransactions: s.refundedTransactions || 0,
      totalRefundedAmount: koboToNaira(s.totalRefundedAmountKobo || 0),
    },
    services,
    trends: {
      daily: formatTrendRows(result?.daily),
      weekly: formatTrendRows(result?.weekly),
      monthly: formatTrendRows(result?.monthly),
      yearly: formatTrendRows(result?.yearly),
    },
  };
}

function buildCustomerSortStage(sort) {
  if (sort === "lowest_profit") {
    return { $sort: { totalProfitKobo: 1, totalTransactions: -1, _id: 1 } };
  }
  if (sort === "volume") {
    return { $sort: { totalTransactions: -1, totalProfitKobo: -1, _id: 1 } };
  }
  return { $sort: { totalProfitKobo: -1, totalTransactions: -1, _id: 1 } };
}

function buildCustomersPipeline(filters) {
  const match = buildBaseMatch(filters);
  const pipeline = [
    { $match: match },
    ...profitEnrichmentStages(),
    // Only realized (non-refunded, successful) transactions contribute to customer profit metrics
    { $match: { _isRealizedSuccess: true } },
    {
      $group: {
        _id: "$customerId",
        totalTransactions: { $sum: 1 },
        verifiedTransactions: { $sum: { $cond: ["$_isVerifiedProfit", 1, 0] } },
        unverifiedTransactions: { $sum: { $cond: ["$_isUnverifiedProfit", 1, 0] } },
        totalAmountPaidKobo: { $sum: "$_amountKobo" },
        totalProviderCostKobo: {
          $sum: { $cond: ["$_isVerifiedProfit", "$_providerCostKobo", 0] },
        },
        totalProfitKobo: {
          $sum: { $cond: ["$_isVerifiedProfit", "$_netProfitKobo", 0] },
        },
      },
    },
    {
      $lookup: {
        from: User.collection.name,
        localField: "_id",
        foreignField: "_id",
        pipeline: [{ $project: { fullName: 1, phone: 1 } }],
        as: "_customerDoc",
      },
    },
    {
      $set: {
        _customer: { $arrayElemAt: ["$_customerDoc", 0] },
      },
    },
    {
      $set: {
        customerId: { $toString: "$_id" },
        customerName: { $ifNull: ["$_customer.fullName", "Customer"] },
        phone: { $ifNull: ["$_customer.phone", ""] },
      },
    },
  ];

  if (filters.q) {
    const rx = escapeRegex(filters.q);
    pipeline.push({
      $match: {
        $or: [
          { customerName: { $regex: rx, $options: "i" } },
          { phone: { $regex: rx, $options: "i" } },
          { customerId: { $regex: rx, $options: "i" } },
        ],
      },
    });
  }

  pipeline.push(buildCustomerSortStage(filters.sort));
  return pipeline;
}

function formatCustomerRow(r) {
  return {
    customerId: r.customerId || String(r._id),
    customerName: r.customerName || "Customer",
    phone: r.phone || "",
    totalTransactions: r.totalTransactions || 0,
    verifiedTransactions: r.verifiedTransactions || 0,
    unverifiedTransactions: r.unverifiedTransactions || 0,
    totalAmountPaid: koboToNaira(r.totalAmountPaidKobo || 0),
    totalProviderCost: koboToNaira(r.totalProviderCostKobo || 0),
    totalProfitGenerated: koboToNaira(r.totalProfitKobo || 0),
  };
}

async function getCustomers(query = {}, now = new Date()) {
  const filters = parseFilters(query, now);
  const pg = parsePagination(query, 100);
  const pipeline = buildCustomersPipeline(filters);

  const [res] = await Transaction.aggregate([
    ...pipeline,
    {
      $facet: {
        total: [{ $count: "count" }],
        items: [{ $skip: pg.skip }, { $limit: pg.limit }],
      },
    },
  ]).option({ maxTimeMS: 30000 });

  const total = res?.total?.[0]?.count || 0;
  const items = (res?.items || []).map(formatCustomerRow);
  return {
    items,
    page: pg.page,
    limit: pg.limit,
    total,
    pages: Math.ceil(total / pg.limit),
  };
}

function buildTransactionsPipeline(filters, { deferCustomerLookup = false } = {}) {
  const match = buildBaseMatch(filters);
  const pipeline = [
    { $match: match },
    ...profitEnrichmentStages(),
  ];

  if (filters.status) {
    pipeline.push({ $match: { _effectiveStatus: filters.status } });
  }
  if (filters.verification) {
    pipeline.push({ $match: { _profitStatus: filters.verification } });
  }

  if (filters.q || !deferCustomerLookup) {
    pipeline.push(...customerLookupStages());
  }

  if (filters.q) {
    const rx = escapeRegex(filters.q);
    pipeline.push({
      $match: {
        $or: [
          { reference: { $regex: rx, $options: "i" } },
          { customerName: { $regex: rx, $options: "i" } },
          { customerPhone: { $regex: rx, $options: "i" } },
          { serviceType: { $regex: rx, $options: "i" } },
        ],
      },
    });
  }

  pipeline.push({ $sort: { createdAt: -1, _id: -1 } });
  return pipeline;
}

function formatTransactionRow(r) {
  return {
    transactionId: String(r._id),
    reference: String(r.reference || ""),
    customerId: String(r.customerId || ""),
    customerName: r.customerName || "Customer",
    phone: r.customerPhone || "",
    serviceType: r.serviceType || "",
    provider: r.provider || "",
    amountPaid: koboToNaira(r._amountKobo ?? 0),
    providerCost: r._isVerifiedProfit ? koboToNaira(r._providerCostKobo) : null,
    netProfit: r._isVerifiedProfit ? koboToNaira(r._netProfitKobo) : null,
    status: r._effectiveStatus || r.status || "",
    profitStatus: r._profitStatus || "EXCLUDED",
    profitLabel:
      r._profitStatus === "VERIFIED"
        ? "Verified Profit"
        : r._profitStatus === "UNVERIFIED"
          ? "Unverified Profit"
          : "Excluded",
    createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
  };
}

async function getTransactions(query = {}, now = new Date()) {
  const filters = parseFilters(query, now);
  const pg = parsePagination(query, 100);
  const deferLookup = !filters.q;
  const pipeline = buildTransactionsPipeline(filters, { deferCustomerLookup: deferLookup });

  const itemStages = [
    { $skip: pg.skip },
    { $limit: pg.limit },
    ...(deferLookup ? customerLookupStages() : []),
    {
      $project: {
        reference: 1,
        customerId: 1,
        customerName: 1,
        customerPhone: 1,
        serviceType: 1,
        provider: 1,
        status: 1,
        createdAt: 1,
        _amountKobo: 1,
        _providerCostKobo: 1,
        _netProfitKobo: 1,
        _effectiveStatus: 1,
        _profitStatus: 1,
        _isVerifiedProfit: 1,
      },
    },
  ];

  const [res] = await Transaction.aggregate([
    ...pipeline,
    {
      $facet: {
        total: [{ $count: "count" }],
        items: itemStages,
      },
    },
  ]).option({ maxTimeMS: 30000 });

  const total = res?.total?.[0]?.count || 0;
  const items = (res?.items || []).map(formatTransactionRow);
  return {
    items,
    page: pg.page,
    limit: pg.limit,
    total,
    pages: Math.ceil(total / pg.limit),
  };
}

async function getCustomerTransactions(customerId, query = {}, now = new Date()) {
  return getTransactions({ ...query, customerId }, now);
}

async function* streamExportRows(reportType, query = {}, now = new Date()) {
  const filters = parseFilters(query, now);
  if (reportType === "customers") {
    const cursor = Transaction.aggregate(buildCustomersPipeline(filters))
      .option({ maxTimeMS: 60000 })
      .cursor({ batchSize: 200 });
    for await (const doc of cursor) {
      yield formatCustomerRow(doc);
    }
    return;
  }

  const pipeline = [
    ...buildTransactionsPipeline(filters),
    {
      $project: {
        reference: 1,
        customerId: 1,
        customerName: 1,
        customerPhone: 1,
        serviceType: 1,
        provider: 1,
        status: 1,
        createdAt: 1,
        _amountKobo: 1,
        _providerCostKobo: 1,
        _netProfitKobo: 1,
        _effectiveStatus: 1,
        _profitStatus: 1,
        _isVerifiedProfit: 1,
      },
    },
  ];
  const cursor = Transaction.aggregate(pipeline)
    .option({ maxTimeMS: 60000 })
    .cursor({ batchSize: 200 });
  for await (const doc of cursor) {
    yield formatTransactionRow(doc);
  }
}

module.exports = {
  SERVICE_TYPES,
  PRIMARY_SERVICES,
  PERIODS,
  CUSTOMER_SORTS,
  resolvePeriodRange,
  parseFilters,
  getOverview,
  getCustomers,
  getTransactions,
  getCustomerTransactions,
  streamExportRows,
};
