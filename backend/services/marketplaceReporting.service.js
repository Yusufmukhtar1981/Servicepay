const Order = require("../models/marketplaceOrder.model");

function period(query = {}) {
  const createdAt = {};
  for (const [field, operator] of [["from", "$gte"], ["to", "$lte"]]) {
    if (!query[field]) continue;
    const value = new Date(query[field]);
    if (!Number.isFinite(value.getTime())) throw Object.assign(new Error("Invalid report date."), { statusCode: 400 });
    if (field === "to" && /^\d{4}-\d{2}-\d{2}$/.test(String(query[field]))) {
      value.setUTCHours(23, 59, 59, 999);
    }
    createdAt[operator] = value;
  }
  if (createdAt.$gte && createdAt.$lte && createdAt.$gte > createdAt.$lte) {
    throw Object.assign(new Error("Report start must be before report end."), { statusCode: 400 });
  }
  return Object.keys(createdAt).length ? { createdAt } : {};
}

async function merchantSummary(merchantId, filter = {}) {
  // Item attribution remains correct for historical multi-merchant orders.
  const ownSubtotal = { $sum: { $map: {
    input: { $filter: { input: "$items", as: "item", cond: { $eq: ["$$item.merchant", merchantId] } } },
    as: "item", in: "$$item.lineTotal",
  } } };
  const ownCommissionKobo = { $sum: { $map: {
    input: { $filter: { input: { $ifNull: ["$commissionSnapshot.lines", []] },
      as: "line", cond: { $eq: [{ $toString: "$$line.merchant" }, String(merchantId)] } } },
    as: "line", in: "$$line.amountKobo",
  } } };
  const paid = { $eq: ["$paymentStatus", "PAID"] };
  const net = { $subtract: ["$ownSubtotal", { $divide: ["$ownCommissionKobo", 100] }] };
  const [row] = await Order.aggregate([
    { $match: { ...filter, "items.merchant": merchantId } },
    { $set: { ownSubtotal, ownCommissionKobo } },
    { $group: {
      _id: null, totalOrders: { $sum: 1 },
      completedOrders: { $sum: { $cond: [{ $eq: ["$orderStatus", "DELIVERED"] }, 1, 0] } },
      cancelledOrders: { $sum: { $cond: [{ $in: ["$orderStatus", ["REFUNDED", "CANCELLED"]] }, 1, 0] } },
      pendingOrders: { $sum: { $cond: [{ $in: ["$orderStatus", ["DELIVERED", "REFUNDED", "CANCELLED"]] }, 0, 1] } },
      totalSales: { $sum: { $cond: [paid, "$ownSubtotal", 0] } },
      commissionAmount: { $sum: { $cond: [paid, { $divide: ["$ownCommissionKobo", 100] }, 0] } },
      merchantNetAmount: { $sum: { $cond: [paid, net, 0] } },
      settledEarnings: { $sum: { $cond: [{ $and: [paid, { $eq: ["$fundsStatus", "SETTLED"] }] }, net, 0] } },
      heldEarnings: { $sum: { $cond: [{ $and: [paid, { $eq: ["$fundsStatus", "HELD"] }] }, net, 0] } },
      deliveryEarnings: { $sum: { $cond: [{ $and: [
        paid, { $eq: ["$deliveryFundsStatus", "SETTLED"] }, { $eq: ["$deliveryFeeRecipient", merchantId] },
      ] }, "$deliveryFee", 0] } },
    } },
  ]);
  return {
    totalOrders: 0, completedOrders: 0, cancelledOrders: 0, pendingOrders: 0,
    totalSales: 0, commissionAmount: 0, merchantNetAmount: 0, settledEarnings: 0,
    heldEarnings: 0, deliveryEarnings: 0, ...row,
  };
}
module.exports = { period, merchantSummary };
