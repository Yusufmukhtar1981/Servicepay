const { createHash } = require("node:crypto");

// Presentation preferences only: never update a transaction, ledger or provider.
const preferenceKey = id => createHash("sha256").update(String(id)).digest("hex");
const canHideHistoryItem = (item, now = Date.now()) => {
  const status = String(item?.status || "").toUpperCase();
  if (["FAILED", "CANCELLED", "CANCELED"].includes(status)) return true;
  const created = item?.createdAt ? new Date(item.createdAt).getTime() : NaN;
  return status === "PENDING" && Number.isFinite(created) &&
    now - created >= 24 * 60 * 60 * 1000;
};
const historyVisibility = (item, preferences = {}) => {
  const entry = preferences[preferenceKey(item.id)];
  // A subsequently successful payment must reappear even if it was hidden
  // while pending. Hiding is never evidence of cancellation or non-delivery.
  return {
    ...item,
    canHide: canHideHistoryItem(item),
    customerHidden: entry?.hidden === true && canHideHistoryItem(item),
  };
};
const getHistoryPreferences = async userId => {
  const User = require("../models/user.model");
  const user = await User.findById(userId).select("+customerHistoryVisibility").lean();
  return user?.customerHistoryVisibility || {};
};

module.exports = {
  preferenceKey, canHideHistoryItem, historyVisibility, getHistoryPreferences,
};
