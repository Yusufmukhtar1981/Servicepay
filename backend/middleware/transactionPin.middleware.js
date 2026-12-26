const {
  verifyTransactionPin,
} = require("../services/transactionPin.service");

const createTransactionPinMiddleware = (verify = verifyTransactionPin) => async (req, res, next) => {
  try {
    const transactionPin = String(
      req.body?.transactionPin ?? req.body?.pin ?? ""
    ).trim();

    if (!/^\d{4}$/.test(transactionPin)) {
      return res.status(400).json({
        success: false,
        code: "TRANSACTION_PIN_REQUIRED",
        message:
          "Enter your valid 4-digit Transaction PIN.",
      });
    }

    const userId = req.user?._id || req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized.",
      });
    }

    await verify(userId, transactionPin, {
      requestKey: req.get?.("Idempotency-Key") || req.body?.idempotencyKey ||
        req.body?.clientReference || req.body?.requestId || req.body?.reference,
    });

    delete req.body.transactionPin;
    delete req.body.pin;

    return next();
  } catch (error) {
    console.error(
      "TRANSACTION PIN VERIFICATION ERROR:",
      { code: /^[A-Z0-9_]{1,64}$/.test(error.code || "") ? error.code : "PIN_VERIFICATION_ERROR",
        status: error.statusCode || 500 }
    );

    if (error.retryAfterSeconds) res.set?.("Retry-After", String(error.retryAfterSeconds));
    return res.status(error.statusCode || 500).json({
      success: false,
      code: error.code,
      ...(error.lockedUntil ? { lockedUntil: error.lockedUntil, retryAfterSeconds: error.retryAfterSeconds } : {}),
      message:
        error.statusCode
          ? error.message
          : "Unable to verify Transaction PIN.",
    });
  }
};

module.exports = {
  createTransactionPinMiddleware,
  requireTransactionPin: createTransactionPinMiddleware(),
  requireDataTransactionPin: createTransactionPinMiddleware(
    require("../services/dataPinAdmission.service").verifyDataTransactionPin
  ),
};
