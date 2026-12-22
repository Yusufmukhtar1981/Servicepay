// Read-only native MongoDB expressions; no provider calls, writes or server-side JS.
const Transaction = require("../models/transaction.model");
const Commission = require("../models/commission.model");
const User = require("../models/user.model");
const Order = require("../models/marketplaceOrder.model");
const MarketplaceCommission = require("../models/marketplaceCommission.model");
const rules = require("./revenueAccountingRules");

const SERVICES = [...rules.SERVICES, "MARKETPLACE", "EXAM_PIN", "ID_VERIFICATION",
  "DELIVERY", "INTERSTATE_LOGISTICS", "EDUPAY", "AMANA", "PROTECTED_DEAL",
  "SOLAR_DEPOSIT", "SOLAR_INSTALLMENT", "PHONE_FINANCING_DEPOSIT", "PHONE_FINANCING_INSTALLMENT"];
const success = { $in: ["$status", ["SUCCESS", "SUCCESSFUL"]] };
const empty = p => ({ $in: [{ $ifNull: [p, ""] }, ["", null]] });
const minor = p => ({ $cond: [
  { $and: [{ $isNumber: p }, { $gte: [p, 0] }, { $lt: [p, Number.MAX_SAFE_INTEGER / 100] }] },
  { $floor: { $add: [{ $multiply: [{ $add: [p, Number.EPSILON] }, 100] }, 0.5] } }, null,
] });
const nz = p => ({ $ifNull: [p, 0] });
const major = p => ({ $divide: [p, 100] });
const add = (...values) => ({ $add: values });
const condSum = (condition, value = 1) => ({ $sum: { $cond: [condition, value, 0] } });
const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const date = p => ({ $dateToString: { date: p, format: "%Y-%m-%d", timezone: "Africa/Lagos" } });
function names() {
  return [{ $lookup: { from: User.collection.name, localField: "customerId", foreignField: "_id",
    pipeline: [{ $project: { fullName: 1 } }], as: "_customer" } },
  { $set: { customerName: { $ifNull: [{ $arrayElemAt: ["$_customer.fullName", 0] }, "Customer"] } } }];
}
function base(match, q = "") {
  const stages = [{ $match: match }];
  if (q) stages.push(...names(), { $match: { $or: [
    { reference: { $regex: escapeRegex(q), $options: "i" } },
    { customerName: { $regex: escapeRegex(q), $options: "i" } },
    { $expr: { $regexMatch: { input: { $toString: "$_id" }, regex: escapeRegex(q), options: "i" } } },
  ] } });
  return stages;
}
function accounting() {
  const invoice = "$providerResponse.financialAccounting";
  const response = "$providerResponse.response";
  const providerStatus = { $toLower: { $trim: { input: { $convert: {
    input: { $ifNull: [`${response}.status`, `${response}.Status`] }, to: "string", onError: "", onNull: "",
  } } } } };
  const echoed = { $trim: { input: { $convert: {
    input: { $ifNull: [`${response}.requestId`, { $ifNull: [`${response}.request_id`, `${response}.request-id`] }] },
    to: "string", onError: "", onNull: "",
  } } } };
  const noReversal = { $and: [empty("$reversalReference"), empty("$reversalTransactionId"),
    empty("$reversedTransactionId"), { $eq: [{ $size: "$_refund" }, 0] }] };
  const providerProof = { $or: [
    { $and: [{ $eq: ["$providerEvidenceCorrelated", true] }, { $eq: ["$providerEvidenceOutcome", "SUCCESS"] }] },
    { $and: [{ $eq: ["$providerResponse.telecomAbodeSettlement.outcome", "SUCCESS"] },
      { $eq: ["$providerResponse.telecomAbodeSettlement.requestIdMatches", true] }] },
    { $and: [
      { $eq: ["$provider", "VTUGATE"] },
      { $eq: ["$providerResponse.outcome", "SUCCESS"] },
      { $eq: ["$providerResponse.reconciliationState", "SETTLED"] },
      { $ne: [{ $ifNull: ["$providerRequestId", ""] }, ""] },
      { $eq: [
        { $trim: { input: { $convert: { input: "$providerResponse.clientReference", to: "string", onError: "", onNull: "" } } } },
        { $trim: { input: { $convert: { input: "$providerRequestId", to: "string", onError: "invalid", onNull: "invalid" } } } },
      ] },
    ] },
    ...["airtimeLifecycle", "electricityLifecycle"].map(k =>
      ({ $in: [`$providerResponse.${k}.reasonCode`, ["CORRELATED_PROVIDER_SUCCESS", "CORRELATED_SUCCESS"]] })),
    { $and: [{ $ne: [{ $ifNull: ["$providerRequestId", ""] }, ""] },
      { $eq: [echoed, { $trim: { input: { $convert: {
        input: "$providerRequestId", to: "string", onError: "invalid", onNull: "invalid",
      } } } }] },
      { $in: [providerStatus, ["success", "successful", "completed", "delivered"]] }] },
  ] };
  return [
    // The type predicate explicitly satisfies the existing partial reversal index.
    { $lookup: { from: Transaction.collection.name, localField: "_id", foreignField: "reversedTransactionId",
      let: { owner: "$customerId" }, pipeline: [
        { $match: { reversedTransactionId: { $type: "objectId" }, serviceType: "REFUND",
          status: { $in: ["SUCCESS", "SUCCESSFUL", "REFUNDED"] },
          $expr: { $eq: ["$customerId", "$$owner"] } } }, { $limit: 1 }, { $project: { _id: 1 } },
      ], as: "_refund" } },
    { $lookup: { from: Commission.collection.name, localField: "_id", foreignField: "transactionId",
      pipeline: [{ $match: { beneficiaryRole: { $ne: "HEAD_OFFICE" },
        status: { $nin: ["FAILED", "REVERSED", "CANCELLED"] } } },
      { $group: { _id: null, amount: { $sum: nz(minor("$commissionAmount")) } } }], as: "_commissions" } },
    { $lookup: { from: Order.collection.name, localField: "reference", foreignField: "orderReference",
      let: { tx: "$_id", owner: "$customerId", service: "$serviceType" }, pipeline: [
        { $match: { $expr: { $and: [{ $eq: ["$$service", "MARKETPLACE"] },
          { $eq: ["$transaction", "$$tx"] }, { $eq: ["$buyer", "$$owner"] }] } } },
        { $limit: 1 }, { $project: { fundsStatus: 1, paymentStatus: 1, commissionSnapshot: 1, totalAmount: 1, subtotal: 1 } },
      ], as: "_orders" } },
    { $set: { _order: { $arrayElemAt: ["$_orders", 0] }, _payment: minor("$amount"),
      _invoiceCost: minor(`${invoice}.providerCost`), _dataCost: minor("$providerResponse.providerPrice"),
      _vtuRawCost: minor("$providerResponse.providerCost"),
      _vtuComm: nz(minor("$providerResponse.providerCommission")),
      _fees: add(nz(minor(`${invoice}.providerFee`)), nz(minor(`${invoice}.processingFee`))),
      _other: nz(minor(`${invoice}.otherDirectCosts`)),
      _commission: { $ifNull: [{ $arrayElemAt: ["$_commissions.amount", 0] },
        add(...["agentCommission", "stateManagerCommission", "zonalManagerCommission"].map(k => nz(minor("$" + k))))] },
    } },
    { $set: {
      _vtuNetCost: { $cond: [{ $and: [{ $ne: ["$_vtuRawCost", null] }, { $gt: ["$_vtuRawCost", 0] }] },
        { $max: [0, { $subtract: ["$_vtuRawCost", "$_vtuComm"] }] }, null] },
      _earnedKey: { $concat: [{ $ifNull: [{ $toString: "$_order._id" }, "missing"] }, ":EARNED"] },
      _reversedKey: { $concat: [{ $ifNull: [{ $toString: "$_order._id" }, "missing"] }, ":REVERSED"] },
    } },
    // Both joins use the native unique _id, not an unindexed order scan.
    { $lookup: { from: MarketplaceCommission.collection.name, localField: "_earnedKey", foreignField: "_id", as: "_earned" } },
    { $lookup: { from: MarketplaceCommission.collection.name, localField: "_reversedKey", foreignField: "_id", as: "_reversed" } },
    { $set: { _market: { $eq: ["$serviceType", "MARKETPLACE"] },
      _earnedEvent: { $arrayElemAt: ["$_earned", 0] },
      _cost: { $switch: { branches: [
        { case: { $and: [{ $ne: ["$_invoiceCost", null] },
          { $not: [{ $in: [`${invoice}.status`, ["AWAITING_FULFILLMENT", "PROVIDER_COST_UNCONFIRMED", "AWAITING_PROVIDER_COST"]] }] }] },
        then: "$_invoiceCost" },
        { case: { $and: [{ $eq: ["$serviceType", "DATA"] }, { $eq: ["$provider", "VTUGATE"] },
          { $ne: ["$_vtuNetCost", null] }] }, then: "$_vtuNetCost" },
        { case: { $and: [{ $eq: ["$serviceType", "DATA"] }, { $eq: ["$provider", "TELECOM_ABODE"] },
          { $gt: ["$_dataCost", 0] }] }, then: "$_dataCost" },
      ], default: null } },
      _costSource: { $switch: { branches: [
        { case: { $and: [{ $ne: ["$_invoiceCost", null] },
          { $not: [{ $in: [`${invoice}.status`, ["AWAITING_FULFILLMENT", "PROVIDER_COST_UNCONFIRMED", "AWAITING_PROVIDER_COST"]] }] }] },
        then: "RECORDED_PROVIDER_INVOICE" },
        { case: { $and: [{ $eq: ["$serviceType", "DATA"] }, { $eq: ["$provider", "VTUGATE"] },
          { $ne: ["$_vtuNetCost", null] }] }, then: "VTUGATE_SETTLEMENT_COST" },
        { case: { $and: [{ $eq: ["$serviceType", "DATA"] }, { $eq: ["$provider", "TELECOM_ABODE"] }, { $gt: ["$_dataCost", 0] }] },
          then: "TRANSACTION_PROVIDER_PRICE_SNAPSHOT" },
      ], default: "UNCONFIRMED" } },
      _providerConfirmed: { $and: [success, noReversal, providerProof, { $ne: ["$_payment", null] }] },
    } },
    { $set: { _marketRevenue: { $cond: [
      { $and: [{ $isNumber: "$_order.commissionSnapshot.amountKobo" },
        { $gte: ["$_order.commissionSnapshot.amountKobo", 0] },
        { $eq: ["$_order.commissionSnapshot.amountKobo", { $trunc: { $convert: {
          input: "$_order.commissionSnapshot.amountKobo", to: "double", onError: null, onNull: null,
        } } }] },
        { $lte: ["$_order.commissionSnapshot.amountKobo", minor("$_order.subtotal")] },
        { $eq: [minor("$_order.totalAmount"), "$_payment"] },
        { $eq: ["$_earnedEvent.amountKobo", "$_order.commissionSnapshot.amountKobo"] },
        { $eq: ["$_earnedEvent.order", "$_order._id"] },
        { $eq: ["$_earnedEvent.event", "EARNED"] },
        { $eq: [{ $size: "$_reversed" }, 0] }] }, "$_order.commissionSnapshot.amountKobo", null,
    ] } } },
    { $set: { confirmed: { $cond: ["$_market",
      { $and: [success, noReversal, { $eq: ["$_order.paymentStatus", "PAID"] },
        { $eq: ["$_order.fundsStatus", "SETTLED"] }, { $ne: ["$_marketRevenue", null] },
        { $ne: ["$_payment", null] }] }, "$_providerConfirmed"] },
    } },
    { $set: {
      _gross: { $cond: [{ $and: ["$confirmed", { $not: ["$_market"] }, { $ne: ["$_cost", null] }] },
        { $subtract: ["$_payment", "$_cost"] }, null] },
      _company: { $cond: ["$confirmed", { $cond: ["$_market", "$_marketRevenue",
        { $cond: [{ $ne: ["$_cost", null] }, { $subtract: ["$_payment", "$_cost"] }, null] }] }, null] },
    } },
    { $set: {
      _net: { $cond: [{ $ne: ["$_gross", null] },
        { $subtract: ["$_gross", add("$_fees", "$_commission", "$_other")] }, null] },
      accountingStatus: { $switch: { branches: [
        { case: { $eq: ["$_payment", null] }, then: "INVALID_AMOUNT" },
        { case: { $not: [success] }, then: "NOT_EARNED" },
        { case: { $not: ["$confirmed"] }, then: "PROVIDER_EVIDENCE_REQUIRED" },
        { case: "$_market", then: "VERIFIED_MARKETPLACE_COMMISSION_COSTS_UNCONFIRMED" },
        { case: { $eq: ["$_cost", null] }, then: "PROVIDER_COST_UNCONFIRMED" },
      ], default: "VERIFIED" } },
    } },
  ];
}
function rowProjection() {
  return { $project: {
    _id: 0, transactionId: { $toString: "$_id" }, reference: 1, serviceType: 1, status: 1,
    provider: { $ifNull: ["$provider", ""] }, customerName: 1, date: "$createdAt", confirmed: 1, accountingStatus: 1,
    customerPayment: major("$_payment"), companyRevenue: major("$_company"),
    providerCost: { $cond: [{ $and: ["$confirmed", { $not: ["$_market"] }] }, major("$_cost"), null] },
    grossProfit: major("$_gross"), netProfit: major("$_net"),
    fees: major("$_fees"), commissions: major("$_commission"), otherDirectCosts: major("$_other"),
    costSource: { $cond: ["$_market", "IMMUTABLE_MARKETPLACE_EARNED_COMMISSION", "$_costSource"] },
  } };
}
function group(id = null) {
  const costed = { $ne: ["$_gross", null] };
  return { $group: { _id: id, totalTransactions: { $sum: 1 },
    grossRevenue: condSum("$confirmed", "$_payment"), companyRevenue: { $sum: "$_company" },
    providerCosts: condSum(costed, "$_cost"), grossProfit: { $sum: "$_gross" }, netProfit: { $sum: "$_net" },
    fees: condSum("$confirmed", "$_fees"), commissions: condSum("$confirmed", "$_commission"),
    otherDirectCosts: condSum("$confirmed", "$_other"),
    successfulTransactions: condSum("$confirmed"), costedTransactions: condSum(costed),
    companyRevenueTransactions: condSum({ $ne: ["$_company", null] }),
    unverifiedTransactions: condSum({ $and: [success, { $not: ["$confirmed"] }] }),
    invalidTransactions: condSum({ $eq: ["$_payment", null] }),
  } };
}
function totals(row = {}) {
  const result = { ...row };
  for (const key of ["totalTransactions", "successfulTransactions", "costedTransactions",
    "companyRevenueTransactions", "unverifiedTransactions", "invalidTransactions"]) result[key] ||= 0;
  for (const key of ["grossRevenue", "companyRevenue", "providerCosts", "grossProfit", "netProfit",
    "fees", "commissions", "otherDirectCosts"]) result[key] = (row[key] || 0) / 100;
  if (!result.costedTransactions && result.successfulTransactions) result.netProfit = result.grossProfit = null;
  if (!result.companyRevenueTransactions && result.successfulTransactions) result.companyRevenue = null;
  result.uncostedTransactions = result.successfulTransactions - result.costedTransactions;
  result.excludedTransactions = result.totalTransactions - result.successfulTransactions;
  result.accountingComplete = !result.uncostedTransactions && !result.unverifiedTransactions && !result.invalidTransactions;
  result.companyRevenueComplete = result.companyRevenueTransactions === result.successfulTransactions &&
    !result.unverifiedTransactions && !result.invalidTransactions;
  delete result._id;
  return result;
}
module.exports = { SERVICES, base, names, accounting, rowProjection, group, totals, date, escapeRegex };
