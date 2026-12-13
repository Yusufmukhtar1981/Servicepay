const cashGiftService = require("../services/cashGift.service");
const giftLinkService = require("../services/giftLink.service");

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
      giftStatus: req.query.giftStatus,
      deliveryMode: req.query.deliveryMode,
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
    const {
      enabled,
      giftLinkEnabled,
      defaultLinkExpiryDays,
      minAmount,
      maxAmount,
      disabledMessage,
    } = req.body || {};
    const config = await cashGiftService.updateAdminConfig({
      actorId: getUserId(req),
      actorRole: req.user?.role || "ADMIN",
      enabled,
      giftLinkEnabled,
      defaultLinkExpiryDays,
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

// ================= GIFT LINKS =================

exports.createGiftLink = async (req, res) => {
  try {
    const {
      amount,
      totalBudget,
      amountPerPerson,
      maxRecipients,
      occasion,
      description,
      message,
      intendedRecipientPhone,
      intendedRecipientName,
      expiryDays,
      expiresAt,
      noExpiry,
      pin,
      biometricApproval,
      idempotencyKey,
    } = req.body || {};

    const resolvedIdempotencyKey =
      idempotencyKey ||
      req.headers["idempotency-key"] ||
      req.headers["x-idempotency-key"];

    const result = await giftLinkService.createGiftLink({
      senderId: getUserId(req),
      amount,
      totalBudget,
      amountPerPerson,
      maxRecipients,
      occasion,
      description,
      message,
      intendedRecipientPhone,
      intendedRecipientName,
      expiryDays,
      expiresAt,
      noExpiry,
      pin,
      biometricApproval,
      idempotencyKey: resolvedIdempotencyKey,
    });

    return res.status(200).json({
      success: true,
      duplicate: result.duplicate,
      message: result.duplicate
        ? "This Gift Link was already created."
        : "Your ServicePay Gift Link is ready to share!",
      data: result,
    });
  } catch (error) {
    return handleError(res, error, "Unable to create Gift Link.");
  }
};

exports.getPublicGiftLinkPreview = async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
    const preview = await giftLinkService.getPublicGiftLinkPreview(req.params.token);
    return res.status(200).json({ success: true, data: { gift: preview } });
  } catch (error) {
    return handleError(res, error, "Unable to load Gift Link.");
  }
};

exports.requestGiftLinkClaimOtp = async (req, res) => {
  try {
    const result = await giftLinkService.requestClaimOtp({
      token: req.params.token,
      recipientId: getUserId(req),
    });
    return res.status(200).json({
      success: true,
      message: result.message,
      data: result,
    });
  } catch (error) {
    return handleError(res, error, "Unable to send phone verification code.");
  }
};

exports.claimGiftLink = async (req, res) => {
  try {
    const { claimIdempotencyKey, idempotencyKey } = req.body || {};
    const resolvedClaimKey =
      claimIdempotencyKey ||
      idempotencyKey ||
      req.headers["idempotency-key"] ||
      req.headers["x-idempotency-key"];

    const result = await giftLinkService.claimGiftLink({
      token: req.params.token,
      recipientId: getUserId(req),
      claimIdempotencyKey: resolvedClaimKey,
    });

    return res.status(200).json({
      success: true,
      duplicate: result.duplicate,
      message: result.duplicate
        ? "This Gift Link has already been claimed into your wallet."
        : "Cash Gift claimed! Your ServicePay wallet has been credited.",
      data: result,
    });
  } catch (error) {
    return handleError(res, error, "Unable to claim Gift Link.");
  }
};

exports.cancelGiftLink = async (req, res) => {
  try {
    const result = await giftLinkService.cancelGiftLink({
      senderId: getUserId(req),
      giftIdOrReference: req.params.idOrReference,
      reason: req.body?.reason,
    });
    return res.status(200).json({
      success: true,
      duplicate: result.duplicate,
      message: result.duplicate
        ? "This Gift Link was already cancelled and refunded."
        : "Gift Link cancelled and refunded to your ServicePay wallet.",
      data: result,
    });
  } catch (error) {
    return handleError(res, error, "Unable to cancel Gift Link.");
  }
};

exports.adminSweepExpiredLinks = async (req, res) => {
  try {
    const result = await giftLinkService.sweepExpiredGiftLinks({
      limit: req.body?.limit || req.query?.limit,
    });
    return res.status(200).json({
      success: true,
      message: `Processed ${result.refundedCount} expired Gift Link(s).`,
      data: result,
    });
  } catch (error) {
    return handleError(res, error, "Unable to process expired Gift Links.");
  }
};
