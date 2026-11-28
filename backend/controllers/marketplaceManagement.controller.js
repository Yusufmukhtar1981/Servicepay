const mongoose = require("mongoose");
const Merchant = require("../models/marketplaceMerchant.model");
const Product = require("../models/marketplace.model");
const Order = require("../models/marketplaceOrder.model");
const Ledger = require("../models/ledgerEntry.model");
const Audit = require("../models/adminAuditLog.model");
const Policy = require("../models/marketplacePolicy.model");
const policyService = require("../services/marketplacePolicy.service");
const reporting = require("../services/marketplaceReporting.service");

const fail = policyService.invalid;
const id = (value) => {
  if (!mongoose.isValidObjectId(value)) throw fail("Invalid Marketplace record ID.");
  return new mongoose.Types.ObjectId(String(value));
};
const text = (value, max = 160) => String(value || "").trim().slice(0, max);
const escape = (value) => text(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isHeadOffice = (req) => req.staffAccess?.isHeadOffice === true &&
  req.staffAccess?.roleName === "HEAD_OFFICE";
const canManagePolicy = (req) => req.user?.role === "HEAD_OFFICE" && isHeadOffice(req) &&
  (req.staffRole?.permissions || []).includes("marketplace.commissions.manage");
const scope = (req) => {
  if (isHeadOffice(req) || (
    req.staffAccess?.roleName === "OPERATIONS_MANAGER" &&
    req.staffAccess?.scope?.type === "GLOBAL" &&
    req.staffAccess?.permissions?.includes("operations.workspace.view")
  )) return {};
  if (!req.user?.branchId) throw fail("An assigned branch is required.", "MARKETPLACE_SCOPE_REQUIRED", 403);
  return { branchId: req.user.branchId };
};
const paging = (query) => ({
  page: Math.max(1, Math.floor(Number(query.page) || 1)),
  limit: Math.min(100, Math.max(1, Math.floor(Number(query.limit) || 30))),
});
function dateRange(query) {
  const range = {};
  for (const [key, operator] of [["from", "$gte"], ["to", "$lte"]]) {
    if (!query[key]) continue;
    const value = new Date(query[key]);
    if (!Number.isFinite(value.getTime())) throw fail("Invalid report date.");
    if (key === "to" && /^\d{4}-\d{2}-\d{2}$/.test(String(query[key]))) {
      value.setUTCHours(23, 59, 59, 999);
    }
    range[operator] = value;
  }
  if (range.$gte && range.$lte && range.$gte > range.$lte) throw fail("Report start must be before report end.");
  return Object.keys(range).length ? { createdAt: range } : {};
}
const wrapped = (handler) => async (req, res) => {
  try { return await handler(req, res); }
  catch (error) {
    const conflict = error.code === 11000;
    return res.status(conflict ? 409 : error.statusCode || 500).json({
      success: false, code: conflict ? "MARKETPLACE_CONFLICT" : error.statusCode ? error.code : undefined,
      message: conflict ? "This record changed. Refresh before retrying."
        : error.statusCode ? error.message : "Marketplace operation could not be completed.",
    });
  }
};
const audit = (req, metadata, session) => Audit.create([{
  actorId: req.user._id, actorRole: req.user.role, actorName: req.user.fullName,
  action: "FINTECH_OPERATION", reason: text(req.body.reason, 1000), metadata,
}], { session });
function requireReason(req) {
  if (text(req.body.reason, 1000).length < 5) throw fail("Enter a reason of at least five characters.");
}
async function transaction(callback) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => { result = await callback(session); });
    return result;
  } finally { await session.endSession(); }
}
const pagination = (page, limit, total) => ({
  page, limit, total, pages: Math.max(1, Math.ceil(total / limit)),
});

exports.merchants = wrapped(async (req, res) => {
  const filter = { ...scope(req), ...dateRange(req.query) };
  if (req.query.status && req.query.status !== "ALL") {
    if (!["ACTIVE", "PENDING", "REJECTED", "SUSPENDED"].includes(req.query.status)) throw fail("Invalid merchant status.");
    filter.status = req.query.status;
  }
  for (const key of ["state", "lga"]) if (req.query[key]) filter[key] = text(req.query[key], 120);
  if (req.query.q) {
    const regex = new RegExp(escape(req.query.q), "i");
    filter.$or = ["storeName", "businessName", "phone", "email"].map((key) => ({ [key]: regex }));
  }
  const { page, limit } = paging(req.query);
  const [merchants, total] = await Promise.all([
    Merchant.find(filter).populate("user", "fullName phone email").sort({ createdAt: -1 })
      .skip((page - 1) * limit).limit(limit).lean(),
    Merchant.countDocuments(filter),
  ]);
  return res.json({ success: true, merchants, pagination: pagination(page, limit, total) });
});

function summary(orders) {
  let totalSales = 0, commissionAmount = 0, merchantNetAmount = 0, settledEarnings = 0;
  for (const order of orders) {
    if (order.paymentStatus !== "PAID") continue;
    totalSales += order.subtotal;
    commissionAmount += order.commissionAmount || 0;
    merchantNetAmount += order.merchantNetAmount ?? order.subtotal;
    if (order.fundsStatus === "SETTLED") settledEarnings += order.merchantNetAmount ?? order.subtotal;
  }
  const round = (n) => Math.round(n * 100) / 100;
  return {
    totalOrders: orders.length,
    completedOrders: orders.filter((o) => o.orderStatus === "DELIVERED").length,
    cancelledOrders: orders.filter((o) => ["CANCELLED", "REFUNDED"].includes(o.orderStatus)).length,
    pendingOrders: orders.filter((o) => !["CANCELLED", "REFUNDED", "DELIVERED"].includes(o.orderStatus)).length,
    totalSales: round(totalSales), commissionAmount: round(commissionAmount),
    merchantNetAmount: round(merchantNetAmount), settledEarnings: round(settledEarnings),
  };
}

exports.merchant = wrapped(async (req, res) => {
  const filterScope = scope(req);
  const merchant = await Merchant.findOne({ _id: id(req.params.id), ...filterScope })
    .populate("user", "fullName phone email kycVerified").lean();
  if (!merchant) throw fail("Merchant not found.", "NOT_FOUND", 404);
  const userId = merchant.user?._id;
  if (!userId) throw fail("Merchant owner could not be resolved.", "MERCHANT_OWNER_UNAVAILABLE", 409);
  const [products, orders] = await Promise.all([
    Product.find({ merchant: userId, ...filterScope }).sort({ createdAt: -1 }).limit(100).lean(),
    Order.find({ "items.merchant": userId, ...filterScope }).sort({ createdAt: -1 }).limit(100).lean(),
  ]);
  const [totals, transactions, walletOwner, kyc] = await Promise.all([
    reporting.merchantSummary(userId, filterScope),
    // Never expose unrelated wallet activity, or activity outside this branch.
    Ledger.find({ user: userId, service: { $in: ["MARKETPLACE_SETTLEMENT", "MARKETPLACE_DELIVERY_SETTLEMENT"] },
      transactionId: { $in: orders.map((order) => order.transaction).filter(Boolean) },
    }).sort({ createdAt: -1 }).limit(100).lean(),
    isHeadOffice(req)
      ? require("../models/user.model").findById(userId).select("walletBalance").lean() : null,
    isHeadOffice(req) && req.user.role === "HEAD_OFFICE"
      ? require("../models/kycProfile.model").findOne({ user: userId })
        .select("status level verifiedAt selfieAssetId idDocumentAssetId idDocumentBackAssetId proofOfAddressAssetId").lean() : null,
  ]);
  return res.json({
    success: true, merchant, products, orders, transactions,
    summary: totals,
    limits: { products: 100, orders: 100, transactions: 100 },
    verification: {
      status: merchant.verified ? "VERIFIED" : "NOT_VERIFIED",
      customerKycVerified: merchant.user.kycVerified === true,
      kycStatus: kyc?.status || null, kycLevel: kyc?.level || null,
      kycId: kyc?._id || null,
      documents: kyc ? [
        ["SELFIE", "selfieAssetId"], ["ID_DOCUMENT", "idDocumentAssetId"],
        ["ID_DOCUMENT_BACK", "idDocumentBackAssetId"], ["PROOF_OF_ADDRESS", "proofOfAddressAssetId"],
      ].filter(([, field]) => kyc[field]).map(([type]) => ({
        type, status: kyc.status,
        // Protected existing KYC workflow serves bytes, never expose asset IDs or URLs.
        path: `/admin/kyc/${kyc._id}/document/${type}`,
      })) : [],
    },
    paymentDetails: { available: false, message: "Marketplace payout bank details have not been configured." },
    wallet: walletOwner ? {
      available: true, balance: walletOwner.walletBalance, currency: "NGN",
      type: "EXISTING_MAIN_WALLET", message: "Existing main wallet; not a separate Marketplace-only balance.",
    } : { available: false, message: "Wallet balances require Head Office access." },
  });
});

exports.merchantStatus = wrapped(async (req, res) => {
  requireReason(req);
  if (!["ACTIVE", "SUSPENDED", "REJECTED"].includes(req.body.status)) throw fail("Invalid merchant status.");
  if (!["PENDING", "ACTIVE", "SUSPENDED", "REJECTED"].includes(req.body.expectedStatus)) throw fail("Expected merchant status is required.");
  const merchant = await transaction(async (session) => {
    const updated = await Merchant.findOneAndUpdate({
      _id: id(req.params.id), ...scope(req), status: req.body.expectedStatus,
    }, { $set: { status: req.body.status } }, { new: true, runValidators: true, session });
    if (!updated) throw fail("Merchant status changed or merchant is outside your scope.", "STATUS_CONFLICT", 409);
    await audit(req, { module: "MARKETPLACE_MERCHANT", merchantId: String(updated._id),
      previousStatus: req.body.expectedStatus, status: req.body.status }, session);
    return updated;
  });
  return res.json({ success: true, merchant });
});

function orderFilter(req) {
  const filter = { ...scope(req), ...dateRange(req.query) };
  const statuses = Order.schema.path("orderStatus").enumValues;
  const paymentStatuses = Order.schema.path("paymentStatus").enumValues;
  for (const [query, field, allowed] of [
    ["status", "orderStatus", statuses], ["paymentStatus", "paymentStatus", paymentStatuses],
    ["fundsStatus", "fundsStatus", ["HELD", "SETTLED", "REFUNDED"]],
  ]) {
    if (!req.query[query] || req.query[query] === "ALL") continue;
    if (!allowed.includes(req.query[query])) throw fail("Invalid order filter.");
    filter[field] = req.query[query];
  }
  if (req.query.merchantId) filter["items.merchant"] = id(req.query.merchantId);
  if (req.query.q) {
    const regex = new RegExp(escape(req.query.q), "i");
    filter.$or = ["orderReference", "customerName", "customerPhone", "paymentReference"].map((key) => ({ [key]: regex }));
  }
  return filter;
}
exports.orders = wrapped(async (req, res) => {
  const filter = orderFilter(req);
  const { page, limit } = paging(req.query);
  const [orders, total] = await Promise.all([
    Order.find(filter).populate("buyer", "fullName phone email").populate("items.merchant", "fullName")
      .sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Order.countDocuments(filter),
  ]);
  return res.json({ success: true, orders, pagination: pagination(page, limit, total) });
});
exports.order = wrapped(async (req, res) => {
  const order = await Order.findOne({ _id: id(req.params.id), ...scope(req) })
    .populate("buyer", "fullName phone email").populate("items.merchant", "fullName phone email").lean();
  if (!order) throw fail("Order not found.", "NOT_FOUND", 404);
  return res.json({ success: true, order });
});
const transitions = { PAID: ["ACCEPTED"], ACCEPTED: ["PROCESSING"], PROCESSING: ["READY"], READY: ["SHIPPED"], SHIPPED: ["OUT_FOR_DELIVERY"] };
exports.orderStatus = wrapped(async (req, res) => {
  requireReason(req);
  const { expectedStatus, status } = req.body;
  if (!(transitions[expectedStatus] || []).includes(status)) throw fail("Only controlled fulfillment transitions are allowed. Payment, refunds and receipt confirmation cannot be overridden.", "INVALID_TRANSITION", 409);
  const order = await transaction(async (session) => {
    const current = await Order.findOne({ _id: id(req.params.id), ...scope(req) }).session(session);
    if (!current) throw fail("Order not found.", "NOT_FOUND", 404);
    if (current.fulfillmentMethod === "PICKUP" && ["SHIPPED", "OUT_FOR_DELIVERY"].includes(status)) throw fail("Pickup orders remain READY until the buyer confirms collection.", "INVALID_TRANSITION", 409);
    const updated = await Order.findOneAndUpdate({
      _id: current._id, ...scope(req), orderStatus: expectedStatus,
      paymentStatus: "PAID", fundsStatus: "HELD",
    }, {
      $set: { orderStatus: status },
      $push: { statusHistory: { status, changedBy: req.user._id, changedAt: new Date(), note: text(req.body.reason, 1000) } },
    }, { new: true, runValidators: true, session });
    if (!updated) throw fail("Order changed or is not eligible for fulfillment.", "STATUS_CONFLICT", 409);
    await audit(req, { module: "MARKETPLACE_ORDER", orderId: String(updated._id), previousStatus: expectedStatus, status }, session);
    return updated;
  });
  return res.json({ success: true, order });
});

exports.settings = wrapped(async (req, res) => res.json({
  success: true, settings: await policyService.readPolicy(), canManage: canManagePolicy(req),
}));
exports.updateSettings = wrapped(async (req, res) => {
  if (!canManagePolicy(req)) throw fail("Explicit Head Office marketplace.commissions.manage permission is required.", "FORBIDDEN", 403);
  requireReason(req);
  if (req.body.confirmation !== "CONFIRM_MARKETPLACE_POLICY") throw fail("Explicit Marketplace policy confirmation is required.");
  if (!Number.isSafeInteger(req.body.expectedVersion) || req.body.expectedVersion < 0) throw fail("Expected policy version is required.");
  const next = policyService.validatePolicy(req.body);
  await policyService.requirePolicyStorage();
  const settings = await transaction(async (session) => {
    const previous = await policyService.readPolicy(session);
    if (previous.version !== req.body.expectedVersion) throw fail("The policy changed. Reload settings before saving.", "POLICY_CONFLICT", 409);
    for (const override of next.merchantOverrides) {
      if (!(await Merchant.exists({ user: override.merchantId }).session(session))) {
        throw fail("Every commission override must reference a registered Marketplace merchant.");
      }
    }
    const saved = await Policy.findOneAndUpdate(
      { _id: "marketplace", version: req.body.expectedVersion },
      { $set: { ...next, updatedBy: req.user._id, version: previous.version + 1 } },
      { upsert: previous.version === 0, new: true, runValidators: true, session },
    );
    if (!saved) throw fail("The policy changed. Reload settings.", "POLICY_CONFLICT", 409);
    await audit(req, { module: "MARKETPLACE_POLICY", previous, settings: next, version: saved.version }, session);
    return saved;
  });
  return res.json({ success: true, settings, canManage: true });
});

exports.analytics = wrapped(async (req, res) => {
  const filterScope = scope(req);
  const filter = { ...filterScope, ...dateRange(req.query) };
  const paid = { $eq: ["$paymentStatus", "PAID"] };
  const [totals, registeredMerchants, activeMerchants, bestMerchants, bestProducts] = await Promise.all([
    Order.aggregate([{ $match: filter }, { $group: {
      _id: null, totalOrders: { $sum: 1 },
      totalSales: { $sum: { $cond: [paid, "$subtotal", 0] } },
      // Only buyer-confirmed settlement is earned commission, not held payments.
      commissionAmount: { $sum: { $cond: [{ $and: [paid, { $eq: ["$fundsStatus", "SETTLED"] }] }, { $ifNull: ["$commissionAmount", 0] }, 0] } },
      merchantNetAmount: { $sum: { $cond: [paid, { $ifNull: ["$merchantNetAmount", "$subtotal"] }, 0] } },
      deliveryFees: { $sum: { $cond: [paid, "$deliveryFee", 0] } },
      completedOrders: { $sum: { $cond: [{ $eq: ["$orderStatus", "DELIVERED"] }, 1, 0] } },
      cancelledOrders: { $sum: { $cond: [{ $in: ["$orderStatus", ["CANCELLED", "REFUNDED"]] }, 1, 0] } },
      pendingOrders: { $sum: { $cond: [{ $in: ["$orderStatus", ["DELIVERED", "CANCELLED", "REFUNDED"]] }, 0, 1] } },
    } }]),
    Merchant.countDocuments(filterScope),
    Merchant.countDocuments({ ...filterScope, status: "ACTIVE" }),
    Order.aggregate([{ $match: { ...filter, paymentStatus: "PAID" } }, { $unwind: "$items" },
      { $group: { _id: "$items.merchant", sales: { $sum: "$items.lineTotal" }, quantity: { $sum: "$items.quantity" } } },
      { $sort: { sales: -1 } }, { $limit: 10 }]),
    Order.aggregate([{ $match: { ...filter, paymentStatus: "PAID" } }, { $unwind: "$items" },
      { $group: { _id: "$items.product", title: { $first: "$items.title" }, sales: { $sum: "$items.lineTotal" }, quantity: { $sum: "$items.quantity" } } },
      { $sort: { quantity: -1 } }, { $limit: 10 }]),
  ]);
  const merchantRows = await Merchant.find({ user: { $in: bestMerchants.map((row) => row._id) }, ...filterScope })
    .select("user storeName").lean();
  const names = new Map(merchantRows.map((row) => [String(row.user), row.storeName]));
  return res.json({ success: true, analytics: {
    totalSales: 0, totalOrders: 0, commissionAmount: 0, merchantNetAmount: 0,
    deliveryFees: 0, pendingOrders: 0, completedOrders: 0, cancelledOrders: 0,
    ...totals[0], registeredMerchants, activeMerchants,
    bestMerchants: bestMerchants.map((row) => ({ ...row, storeName: names.get(String(row._id)) || "Former merchant" })),
    bestProducts,
    deliveryFeeAllocation: "EXPLICIT_POLICY_SNAPSHOT_BUYER_CONFIRMED_RELEASE",
  } });
});
exports.canManagePolicy = canManagePolicy;
exports.scope = scope;
