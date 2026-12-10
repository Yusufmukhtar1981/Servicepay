const {
  getCustomerHistory,
  getCustomerHistoryItem,
} = require("../services/customerHistory.service");
const {
  getHistoryPreferences, preferenceKey, canHideHistoryItem, historyVisibility,
} = require("../services/customerHistoryVisibility.service");

const getMyTransactions = async (req, res) => {
  try {
    const userId = req.user?._id || req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized user.",
      });
    }

    const { limit, before } = req.query;

    const [history, preferences] = await Promise.all([
      getCustomerHistory({
        userId,
        limit,
        before,
      }),
      getHistoryPreferences(userId),
    ]);
    const hidden = req.query.hidden === "true";
    history.transactions = history.transactions
      .map(item => historyVisibility(item, preferences))
      .filter(item => item.customerHidden === hidden);

    return res.status(200).json({
      success: true,
      message:
        "Transactions fetched successfully.",
      data: {
        transactions: history.transactions,
        pagination: history.pagination,
      },
      transactions: history.transactions,
      pagination: history.pagination,
    });
  } catch (error) {
    console.error(
      "Get transactions error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to fetch transactions.",
    });
  }
};

const getTransactionById = async (
  req,
  res
) => {
  try {
    const userId = req.user?._id || req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized user.",
      });
    }

    const [rawTransaction, preferences] = await Promise.all([
      getCustomerHistoryItem({
        userId,
        lookupId: req.params.id,
      }),
      getHistoryPreferences(userId),
    ]);

    if (!rawTransaction) {
      return res.status(404).json({
        success: false,
        message:
          "Transaction not found.",
      });
    }

    const transaction = historyVisibility(rawTransaction, preferences);
    return res.status(200).json({
      success: true,
      transaction,
      data: transaction,
      statusCheck: {
        status: transaction.status,
        liveProviderCheck: false,
        message:
          "Latest recorded status loaded. Live provider requery is not available for this transaction type.",
      },
    });
  } catch (error) {
    console.error(
      "Get transaction details error:",
      error
    );

    return res.status(404).json({
      success: false,
      message:
        "Transaction not found or no longer available.",
    });
  }
};

const setTransactionVisibility = async (req, res) => {
  const userId = req.user?._id || req.user?.id;
  if (!userId || String(req.user?.role).toUpperCase() !== "CUSTOMER")
    return res.status(403).json({ success: false, message: "Customer access only." });
  if (typeof req.body?.hidden !== "boolean")
    return res.status(400).json({ success: false, message: "Choose hide or restore." });
  try {
    const item = await getCustomerHistoryItem({ userId, lookupId: req.params.id });
    if (!item) return res.status(404).json({ success: false, message: "Transaction not found." });
    if (req.body.hidden && !canHideHistoryItem(item))
      return res.status(409).json({ success: false,
        message: "Only failed, cancelled or pending transactions older than 24 hours can be hidden. Successful payments cannot be hidden." });
    const User = require("../models/user.model");
    const key = preferenceKey(item.id);
    const preferences = await getHistoryPreferences(userId);
    if (!preferences[key] && Object.keys(preferences).length >= 1000)
      return res.status(409).json({ success: false,
        message: "Your history preference limit has been reached. Contact support." });
    const prefix = `customerHistoryVisibility.${key}`;
    const updated = await User.updateOne({ _id: userId, $or: [
      { [prefix]: { $exists: true } },
      { $expr: { $lt: [
        { $size: { $objectToArray: { $ifNull: ["$customerHistoryVisibility", {}] } } },
        1000,
      ] } },
    ] }, { $set: {
      [`${prefix}.lookupId`]: item.id,
      [`${prefix}.hidden`]: req.body.hidden,
      [`${prefix}.${req.body.hidden ? "hiddenAt" : "restoredAt"}`]: new Date(),
    } });
    if (updated.matchedCount !== 1)
      return res.status(409).json({ success: false, message: "History preference could not be saved. Please refresh and try again." });
    return res.json({ success: true, hidden: req.body.hidden,
      message: req.body.hidden ? "Hidden from your history. Payment status and funds are unchanged." : "Restored to your history." });
  } catch (_) {
    return res.status(503).json({ success: false, message: "Unable to update history. Please try again." });
  }
};

module.exports = {
  getMyTransactions,
  getTransactionById,
  setTransactionVisibility,
};
