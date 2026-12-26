"use strict";
// Head Office settings for negotiated fees, independent riders, the open order
// marketplace and online surcharges. Absent settings mean the defaults below;
// nothing is written until Head Office saves a change.
const Settings = require("../models/appSettings.model");

const DEFAULTS = Object.freeze({
  offlineFlexiblePricing: true,
  offlineMinFee: 500,
  offlineMaxFee: 100000,
  independentRidersEnabled: true,
  marketplaceEnabled: true,
  heavyThresholdKg: 0,
  heavyFeePerKg: 0,
  categorySurcharges: {},
  longDistanceSurcharges: [],
});

const fail = (message, status = 400, code = "INVALID_RIDER_NETWORK_SETTING") =>
  Object.assign(new Error(message), { status, statusCode: status, code });
const money = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const naira = (value) => `₦${Number(value).toLocaleString("en-NG")}`;
const areaKey = (value) => String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");

async function read(session = null) {
  const doc = await Settings.findOne({ key: "GLOBAL_SETTINGS" }).select("riderNetwork").session(session).lean();
  const stored = doc?.riderNetwork || {};
  return { ...DEFAULTS, ...stored, version: stored.version || 0 };
}

function amount(value, label, { min = 0, max = 10000000 } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw fail(`${label} must be a number between ${min} and ${max}.`);
  }
  return money(value);
}

function sanitize(input, current) {
  const next = { ...current };
  for (const key of ["offlineFlexiblePricing", "independentRidersEnabled", "marketplaceEnabled"]) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== "boolean") throw fail(`${key} must be ON or OFF.`);
    next[key] = input[key];
  }
  if (input.offlineMinFee !== undefined) next.offlineMinFee = amount(input.offlineMinFee, "Minimum offline fee", { min: 1 });
  if (input.offlineMaxFee !== undefined) next.offlineMaxFee = amount(input.offlineMaxFee, "Maximum offline fee", { min: 1 });
  if (next.offlineMinFee > next.offlineMaxFee) throw fail("The minimum offline fee cannot be above the maximum.");
  if (input.heavyThresholdKg !== undefined) next.heavyThresholdKg = amount(input.heavyThresholdKg, "Heavy package threshold", { max: 10000 });
  if (input.heavyFeePerKg !== undefined) next.heavyFeePerKg = amount(input.heavyFeePerKg, "Heavy package fee per kg");
  if (input.categorySurcharges !== undefined) {
    const entries = Object.entries(input.categorySurcharges || {});
    if (entries.length > 30) throw fail("No more than 30 special categories.");
    next.categorySurcharges = Object.fromEntries(entries
      .map(([name, value]) => [areaKey(name), amount(value, `Surcharge for ${name}`)])
      .filter(([name]) => name));
  }
  if (input.longDistanceSurcharges !== undefined) {
    if (!Array.isArray(input.longDistanceSurcharges) || input.longDistanceSurcharges.length > 200) {
      throw fail("Long-distance surcharges must be a list of no more than 200 area pairs.");
    }
    next.longDistanceSurcharges = input.longDistanceSurcharges.map((row) => {
      const fromLga = String(row?.fromLga || "").trim().slice(0, 80);
      const toLga = String(row?.toLga || "").trim().slice(0, 80);
      if (!fromLga || !toLga) throw fail("Each long-distance surcharge needs a pickup LGA and a destination LGA.");
      return { fromLga, toLga, fee: amount(row.fee, "Long-distance surcharge") };
    });
  }
  return next;
}

// Complete online price for one parcel: the standard tariff plus any surcharge.
function breakdown(base, settings, parcel = {}) {
  const items = [{ label: "Standard delivery", amount: money(base) }];
  const weight = Number(parcel.packageWeight || 0);
  if (settings.heavyFeePerKg > 0 && settings.heavyThresholdKg > 0 && weight > settings.heavyThresholdKg) {
    items.push({ label: "Heavy package", amount: money(Math.ceil(weight - settings.heavyThresholdKg) * settings.heavyFeePerKg) });
  }
  const special = settings.categorySurcharges?.[areaKey(parcel.packageCategory)];
  if (special > 0) items.push({ label: "Special category", amount: money(special) });
  const from = areaKey(parcel.pickupLga), to = areaKey(parcel.deliveryLga);
  const far = from && to && (settings.longDistanceSurcharges || [])
    .find((row) => areaKey(row.fromLga) === from && areaKey(row.toLga) === to);
  if (far?.fee > 0) items.push({ label: "Long distance", amount: money(far.fee) });
  return { total: money(items.reduce((sum, item) => sum + item.amount, 0)), surcharge: items.length > 1, items };
}

function offlineFee(value, settings) {
  const fee = Number(value);
  if (!Number.isFinite(fee) || fee <= 0 || Math.abs(fee * 100 - Math.round(fee * 100)) > 0.000001) {
    throw fail("Enter a valid delivery fee.", 400, "INVALID_DELIVERY_FEE");
  }
  if (fee < settings.offlineMinFee || fee > settings.offlineMaxFee) {
    throw fail(`The delivery fee must be between ${naira(settings.offlineMinFee)} and ${naira(settings.offlineMaxFee)}.`,
      400, "DELIVERY_FEE_OUT_OF_RANGE");
  }
  return money(fee);
}

module.exports = { DEFAULTS, read, sanitize, breakdown, offlineFee, areaKey, money, fail };
