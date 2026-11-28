const mongoose = require("mongoose");
const Policy = require("../models/marketplacePolicy.model");
const Commission = require("../models/marketplaceCommission.model");

const absentPolicy = () => ({
  // Owner-approved starting rate. Still inactive until Head Office explicitly
  // saves and confirms a provisioned policy; subsequent rates are configurable.
  version: 0, enabled: false, defaultRateBps: 300,
  merchantOverrides: [], categoryOverrides: [],
  deliveryEnabled: false, deliveryFee: null, deliveryFeeRecipient: null,
});
const invalid = (message, code = "INVALID_MARKETPLACE_POLICY", statusCode = 400) =>
  Object.assign(new Error(message), { statusCode, code });
const integer = (value, min, max) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

function moneyKobo(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw invalid("Invalid Marketplace monetary amount.");
  }
  const kobo = Math.round(value * 100);
  if (!Number.isSafeInteger(kobo) || Math.abs(value * 100 - kobo) > 0.00001) {
    throw invalid("Marketplace amounts must be within range and have at most two decimal places.");
  }
  return kobo;
}

function validatePolicy(body) {
  if (typeof body.enabled !== "boolean" || typeof body.deliveryEnabled !== "boolean") {
    throw invalid("Commission and delivery enablement must be explicit booleans.");
  }
  const rate = body.defaultRateBps;
  if (rate !== null && !integer(rate, 0, 10000)) throw invalid("Enter a default commission rate between 0 and 10000 basis points.");
  if (body.enabled && rate === null) throw invalid("An explicit default commission rate is required before activation.");
  const parseOverrides = (values, key) => {
    if (!Array.isArray(values) || values.length > 200) throw invalid("Provide at most 200 commission overrides.");
    const seen = new Set();
    return values.map((entry) => {
      if (!entry || typeof entry !== "object" || !integer(entry.rateBps, 0, 10000)) {
        throw invalid("Invalid commission override rate.");
      }
      const id = String(entry[key] || "").trim();
      if (!id || (key === "merchantId" && !mongoose.isValidObjectId(id)) || id.length > 120) {
        throw invalid("Invalid commission override identity.");
      }
      const normalized = id.toLowerCase();
      if (seen.has(normalized)) throw invalid("Duplicate commission override.");
      seen.add(normalized);
      return { [key]: key === "merchantId" ? normalized : id, rateBps: entry.rateBps };
    });
  };
  if (body.deliveryFee !== null) moneyKobo(body.deliveryFee);
  if (body.deliveryEnabled && body.deliveryFee === null) throw invalid("Configure an explicit delivery fee before enabling delivery.");
  const deliveryFeeRecipient = body.deliveryFeeRecipient ?? null;
  if (![null, "MERCHANT"].includes(deliveryFeeRecipient)) throw invalid("Unsupported Marketplace delivery fee recipient.");
  if (body.deliveryEnabled && body.deliveryFee > 0 && deliveryFeeRecipient !== "MERCHANT") {
    throw invalid("Explicitly select merchant-managed delivery before enabling a positive delivery fee.");
  }
  return {
    enabled: body.enabled, defaultRateBps: rate,
    merchantOverrides: parseOverrides(body.merchantOverrides, "merchantId"),
    categoryOverrides: parseOverrides(body.categoryOverrides, "category"),
    deliveryEnabled: body.deliveryEnabled, deliveryFee: body.deliveryFee, deliveryFeeRecipient,
  };
}

async function readPolicy(session) {
  let query = Policy.findById("marketplace");
  if (session) query = query.session(session);
  return (await query.lean()) || absentPolicy();
}

// A read-only readiness gate, never createCollection/syncIndexes on a request.
async function requirePolicyStorage() {
  for (const model of [Policy, Commission]) {
    const exists = await mongoose.connection.db.listCollections(
      { name: model.collection.name }, { nameOnly: true },
    ).hasNext();
    if (!exists) {
      throw invalid("Marketplace policy and commission storage require separately approved provisioning.", "MARKETPLACE_STORAGE_NOT_PROVISIONED", 503);
    }
    const indexes = await model.collection.indexes();
    if (!indexes.some((index) => index.key?._id === 1)) {
      throw invalid("Marketplace storage is missing its native idempotency index.", "MARKETPLACE_STORAGE_NOT_READY", 503);
    }
  }
}

function commissionSnapshot(policy, items) {
  if (!policy.enabled) return null; // Legacy behavior, not an invented zero-rate rule.
  const lines = items.map((item) => {
    const merchant = (policy.merchantOverrides || []).find((entry) =>
      String(entry.merchantId) === String(item.merchant));
    const category = (policy.categoryOverrides || []).find((entry) =>
      String(entry.category).toLowerCase() === String(item.category || "").toLowerCase());
    const rateBps = merchant?.rateBps ?? category?.rateBps ?? policy.defaultRateBps;
    if (!integer(rateBps, 0, 10000)) throw invalid("Marketplace commission configuration is incomplete.", "MARKETPLACE_POLICY_INCOMPLETE", 503);
    const subtotalKobo = moneyKobo(item.lineTotal);
    // BigInt avoids multiplication losing precision for large valid amounts.
    const amountKobo = Number((BigInt(subtotalKobo) * BigInt(rateBps) + 5000n) / 10000n);
    return {
      product: item.product, merchant: item.merchant, category: item.category || "",
      subtotalKobo, rateBps, amountKobo,
    };
  });
  const subtotalKobo = lines.reduce((sum, line) => sum + line.subtotalKobo, 0);
  const amountKobo = lines.reduce((sum, line) => sum + line.amountKobo, 0);
  if (!Number.isSafeInteger(subtotalKobo) || !Number.isSafeInteger(amountKobo)) throw invalid("Marketplace totals exceed the supported range.");
  return { policyVersion: policy.version, amountKobo, merchantNetKobo: subtotalKobo - amountKobo, lines };
}

async function appendCommission(order, event, session) {
  if (!order.commissionSnapshot) return;
  if (!session?.inTransaction()) throw invalid("A transaction is required for commission posting.", "COMMISSION_TRANSACTION_REQUIRED", 503);
  const snapshot = order.commissionSnapshot;
  const subtotalKobo = moneyKobo(order.subtotal);
  if (!integer(snapshot.amountKobo, 0, subtotalKobo) ||
      !integer(snapshot.merchantNetKobo, 0, subtotalKobo) ||
      snapshot.amountKobo + snapshot.merchantNetKobo !== subtotalKobo) {
    throw invalid("Marketplace commission snapshot does not reconcile to the recorded subtotal.", "INVALID_COMMISSION_SNAPSHOT", 409);
  }
  const merchantIds = [...new Set(order.items.map((item) => String(item.merchant)))];
  if (merchantIds.length !== 1) throw invalid("Commission posting requires a single merchant.");
  await Commission.create([{
    _id: `${order._id}:${event}`, order: order._id, merchant: merchantIds[0],
    event, amountKobo: snapshot.amountKobo, policyVersion: snapshot.policyVersion,
    reference: order.orderReference,
  }], { session });
}

module.exports = {
  absentPolicy, validatePolicy, readPolicy, requirePolicyStorage,
  moneyKobo, commissionSnapshot, appendCommission, invalid,
};
