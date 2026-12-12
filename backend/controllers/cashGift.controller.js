const cashGiftService = require("../services/cashGift.service");

function handleError(res, error, fallbackMessage) {
  const status = error?.statusCode || 500;
  const code = error?.code || "CASH_GIFT_ERROR";
  if (status >= 500) {
    console.error("cash_gift_controller_error", {
      code,
      message: error?.message || fallbackMessage,
    });
  }
  return res.status(status).json({
    success: false,
    code,
    message: error?.message || fallbackMessage,
    ...(error?.details && Object.keys(error.details).length ? { details: error.details } : {}),
  });
}

function getUserId(req) {
  return req.user?._id || req.user?.id || req.userId;
}

exports.getConfig = async (req, res) => {
  try {
    const data = await cashGiftService.getCustomerCashGiftConfig(getUserId(req));
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleError(res, error, "Unable to load Cash Gift configuration.");
  }
};

exports.lookupRecipient = async (req, res) => {
  try {
    const recipient = await cashGiftService.lookupRecipient({
      senderId: getUserId(req),
      phone: req.params.phone || req.query.phone,
    });
    return res.status(200).json({
      success: true,
      message: "Recipient verified successfully.",
      data: { recipient },
    });
  } catch (error) {
    return handleError(res, error, "Unable to verify recipient.");
  }
};

exports.sendGift = async (req, res) => {
  try {
    const {
      recipientPhone,
      amount,
      occasion,
      message,
      pin,
      biometricApproval,
      idempotencyKey,
    } = req.body || {};

    const resolvedIdempotencyKey =
      idempotencyKey ||
      req.headers["idempotency-key"] ||
      req.headers["x-idempotency-key"];

    const result = await cashGiftService.sendCashGift({
      senderId: getUserId(req),
      recipientPhone,
      amount,
      occasion,
      message,
      pin,
      biometricApproval,
      idempotencyKey: resolvedIdempotencyKey,
    });

    return res.status(200).json({
      success: true,
      duplicate: result.duplicate,
      message: result.duplicate
        ? "This Cash Gift was already completed."
        : "Your Cash Gift has been successfully delivered.",
      data: result,
    });
  } catch (error) {
    return handleError(res, error, "Unable to send Cash Gift.");
  }
};

exports.getReceivedGifts = async (req, res) => {
  try {
    const data = await cashGiftService.listCustomerGifts({
      userId: getUserId(req),
      scope: "received",
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleError(res, error, "Unable to load received gifts.");
  }
};

exports.getSentGifts = async (req, res) => {
  try {
    const data = await cashGiftService.listCustomerGifts({
      userId: getUserId(req),
      scope: "sent",
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleError(res, error, "Unable to load sent gifts.");
  }
};

exports.getGiftHistory = async (req, res) => {
  try {
    const data = await cashGiftService.listCustomerGifts({
      userId: getUserId(req),
      scope: "all",
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleError(res, error, "Unable to load gift history.");
  }
};

exports.getGiftDetails = async (req, res) => {
  try {
    const gift = await cashGiftService.getCustomerGiftByIdOrReference({
      userId: getUserId(req),
      idOrReference: req.params.idOrReference || req.params.reference,
    });
    return res.status(200).json({ success: true, data: { gift } });
  } catch (error) {
    return handleError(res, error, "Unable to load gift details.");
  }
};

// ================= ADMIN =================

exports.adminOverview = async (req, res) => {
  try {
    const data = await cashGiftService.getAdminOverview({
      startDate: req.query.startDate,
      endDate: req.query.endDate,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleError(res, error, "Unable to load Cash Gift analytics.");
  }
};

exports.adminListGifts = async (req, res) => {
  try {
    const data = await cashGiftService.listAdminGifts({
      search: req.query.search,
      status: req.query.status,
      occasion: req.query.occasion,
      startDate: req.query.startDate,
      endDate: req.query.endDate,
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleError(res, error, "Unable to load Cash Gift records.");
  }
};

exports.adminUpdateConfig = async (req, res) => {
  try {
    const { enabled, minAmount, maxAmount, disabledMessage } = req.body || {};
    const config = await cashGiftService.updateAdminConfig({
      actorId: getUserId(req),
      actorRole: req.user?.role || "ADMIN",
      enabled,
      minAmount,
      maxAmount,
      disabledMessage,
    });
    return res.status(200).json({
      success: true,
      message: "Cash Gift settings updated successfully.",
      data: { config },
    });
  } catch (error) {
    return handleError(res, error, "Unable to update Cash Gift settings.");
  }
};

exports.adminAuditLogs = async (req, res) => {
  try {
    const logs = await cashGiftService.listAdminAuditLogs({
      limit: req.query.limit,
    });
    return res.status(200).json({ success: true, data: { logs } });
  } catch (error) {
    return handleError(res, error, "Unable to load Cash Gift audit logs.");
  }
};
