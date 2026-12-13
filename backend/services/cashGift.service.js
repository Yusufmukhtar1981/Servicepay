const crypto = require("crypto");
const mongoose = require("mongoose");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const {
  CASH_GIFT_OCCASIONS,
  CASH_GIFT_STATUSES,
  GIFT_LINK_DELIVERY_MODES,
  GIFT_LINK_STATUSES,
  CashGift,
  CashGiftConfig,
  CashGiftAuditLog,
} = require("../models/cashGift.model");
const {
  postDebit,
  postCredit,
  reverseLedgerEntry,
} = require("./ledger.service");
const {
  authorizeTransaction,
  BIOMETRIC_OPERATIONS,
} = require("./biometric.service");
const { createInAppNotification } = require("./inAppNotification.service");

const RECIPIENT_NOTIFICATION_TEXT =
  "You received a Cash Gift on ServicePay! Open the app to view your gift.";
const SENDER_NOTIFICATION_TEXT =
  "Your Cash Gift has been successfully delivered.";

class CashGiftError extends Error {
  constructor(message, statusCode = 400, code = "CASH_GIFT_ERROR", details = {}) {
    super(message);
    this.name = "CashGiftError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function roundMoney(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return NaN;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function normalizePhone(raw) {
  const digits = String(raw || "").replace(/[^\d+]/g, "").trim();
  if (digits.startsWith("+234") && digits.length === 14) {
    return `0${digits.slice(4)}`;
  }
  if (digits.startsWith("234") && digits.length === 13) {
    return `0${digits.slice(3)}`;
  }
  return digits.replace(/[^\d]/g, "");
}

function generateGiftReference() {
  return `SPG-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

function recipientTxReference(reference) {
  return `SPGR-${crypto.createHash("sha256").update(reference).digest("hex").slice(0, 20).toUpperCase()}`;
}

function formatGiftDto(gift, viewerId = null) {
  if (!gift) return null;
  const obj = typeof gift.toObject === "function" ? gift.toObject() : { ...gift };
  if (obj.deliveryMode === "LINK") {
    const { formatGiftLinkDto } = require("./giftLink.service");
    return formatGiftLinkDto(obj, viewerId);
  }
  const viewerStr = viewerId ? String(viewerId) : null;
  let direction = null;
  if (viewerStr) {
    if (String(obj.senderId) === viewerStr) direction = "SENT";
    else if (obj.recipientId && String(obj.recipientId) === viewerStr) direction = "RECEIVED";
  }
  return {
    id: String(obj._id),
    _id: String(obj._id),
    reference: obj.reference,
    deliveryMode: "DIRECT",
    senderId: String(obj.senderId),
    senderName: obj.senderName,
    senderPhone: obj.senderPhone,
    recipientId: obj.recipientId ? String(obj.recipientId) : null,
    recipientName: obj.recipientName || "",
    recipientPhone: obj.recipientPhone || "",
    amount: obj.amount,
    currency: obj.currency || "NGN",
    occasion: obj.occasion,
    message: obj.message || "",
    status: obj.status,
    giftStatus: obj.status === "SUCCESS" ? "CLAIMED" : obj.status === "REVERSED" ? "REFUNDED" : obj.status,
    failureReason: obj.failureReason || "",
    direction,
    canCancel: false,
    senderTransactionId: obj.senderTransactionId ? String(obj.senderTransactionId) : null,
    recipientTransactionId: obj.recipientTransactionId ? String(obj.recipientTransactionId) : null,
    completedAt: obj.completedAt || null,
    reversedAt: obj.reversedAt || null,
    createdAt: obj.createdAt,
    updatedAt: obj.updatedAt,
  };
}

async function getCashGiftConfig() {
  let config = null;
  try {
    config = await CashGiftConfig.findOne({ singletonKey: "DEFAULT" }).lean();
  } catch (_) {
    config = null;
  }
  return {
    enabled: config ? config.enabled !== false : true,
    giftLinkEnabled: config ? config.giftLinkEnabled !== false : true,
    defaultLinkExpiryDays: Number(config?.defaultLinkExpiryDays || 7),
    minAmount: Number(config?.minAmount || 100),
    maxAmount: Number(config?.maxAmount || 500000),
    disabledMessage:
      config?.disabledMessage ||
      "ServicePay Cash Gift is currently unavailable. Please try again later.",
    occasions: CASH_GIFT_OCCASIONS,
    updatedAt: config?.updatedAt || null,
  };
}

async function getCustomerCashGiftConfig(userId) {
  const [config, user] = await Promise.all([
    getCashGiftConfig(),
    User.findById(userId).select("walletBalance fullName phone status").lean(),
  ]);
  return {
    ...config,
    walletBalance: Number(user?.walletBalance || 0),
    senderName: user?.fullName || "",
    senderPhone: user?.phone || "",
  };
}

async function lookupRecipient({ senderId, phone }) {
  if (!senderId) {
    throw new CashGiftError("Please sign in to look up a recipient.", 401, "UNAUTHORIZED");
  }
  const normalizedPhone = normalizePhone(phone);
  if (!/^\d{11}$/.test(normalizedPhone)) {
    throw new CashGiftError("Enter a valid 11-digit phone number.", 400, "INVALID_PHONE");
  }

  const recipient = await User.findOne({ phone: normalizedPhone })
    .select("_id fullName phone status role")
    .lean();

  if (!recipient) {
    throw new CashGiftError(
      "No ServicePay user was found with this phone number.",
      404,
      "RECIPIENT_NOT_FOUND"
    );
  }

  if (String(recipient._id) === String(senderId)) {
    throw new CashGiftError(
      "You cannot send a Cash Gift to your own account.",
      400,
      "SELF_GIFT_NOT_ALLOWED"
    );
  }

  const status = String(recipient.status || "").trim().toUpperCase();
  if (status !== "ACTIVE") {
    throw new CashGiftError(
      "This recipient account is currently not eligible to receive Cash Gifts.",
      403,
      "RECIPIENT_INELIGIBLE"
    );
  }

  return {
    id: String(recipient._id),
    fullName: recipient.fullName,
    phone: recipient.phone,
  };
}

async function sendGiftNotifications({ gift, notifyFn = createInAppNotification }) {
  let recipientNotif = null;
  let senderNotif = null;

  try {
    recipientNotif = await notifyFn({
      userId: gift.recipientId,
      title: "Cash Gift Received",
      message: RECIPIENT_NOTIFICATION_TEXT,
      type: "CASH_GIFT",
      category: "TRANSACTION",
      action: "CASH_GIFT",
      referenceType: "CASH_GIFT",
      referenceId: gift._id,
      reference: gift.reference,
      relatedStatus: "SUCCESS",
      dedupeKey: `CASH_GIFT:RECIPIENT:${gift.reference}`,
      metadata: {
        giftId: String(gift._id),
        reference: gift.reference,
        occasion: gift.occasion,
        direction: "RECEIVED",
      },
    });
  } catch (err) {
    console.warn("cash_gift_recipient_notification_failed", {
      reference: gift.reference,
      error: err?.message || "unknown",
    });
  }

  try {
    senderNotif = await notifyFn({
      userId: gift.senderId,
      title: "Cash Gift Delivered",
      message: SENDER_NOTIFICATION_TEXT,
      type: "CASH_GIFT",
      category: "TRANSACTION",
      action: "CASH_GIFT",
      referenceType: "CASH_GIFT",
      referenceId: gift._id,
      reference: gift.reference,
      relatedStatus: "SUCCESS",
      dedupeKey: `CASH_GIFT:SENDER:${gift.reference}`,
      metadata: {
        giftId: String(gift._id),
        reference: gift.reference,
        occasion: gift.occasion,
        direction: "SENT",
      },
    });
  } catch (err) {
    console.warn("cash_gift_sender_notification_failed", {
      reference: gift.reference,
      error: err?.message || "unknown",
    });
  }

  if (recipientNotif?._id || senderNotif?._id) {
    await CashGift.updateOne(
      { _id: gift._id },
      {
        $set: {
          ...(recipientNotif?._id ? { recipientNotificationId: recipientNotif._id } : {}),
          ...(senderNotif?._id ? { senderNotificationId: senderNotif._id } : {}),
        },
      }
    ).catch(() => {});
  }

  return { recipientNotif, senderNotif };
}

function isTransactionUnsupportedError(error) {
  const msgs = [
    error?.message,
    error?.originalError?.message,
    error?.errorResponse?.originalError?.message,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    msgs.includes("Transaction numbers are only allowed on a replica set member or mongos") ||
    msgs.includes("does not support retryable writes") ||
    msgs.includes("replica set") ||
    error?.code === 20
  );
}

async function sendCashGift({
  senderId,
  recipientPhone,
  amount,
  occasion,
  message = "",
  pin,
  biometricApproval = null,
  idempotencyKey,
  hooks = {},
  notifyFn = createInAppNotification,
  authorizeFn = authorizeTransaction,
}) {
  if (!senderId) {
    throw new CashGiftError("Authentication required.", 401, "UNAUTHORIZED");
  }

  const config = await getCashGiftConfig();
  if (!config.enabled) {
    throw new CashGiftError(config.disabledMessage, 503, "CASH_GIFT_DISABLED");
  }

  const normalizedPhone = normalizePhone(recipientPhone);
  if (!/^\d{11}$/.test(normalizedPhone)) {
    throw new CashGiftError("Enter a valid 11-digit recipient phone number.", 400, "INVALID_PHONE");
  }

  const cleanOccasion = String(occasion || "").trim();
  if (!CASH_GIFT_OCCASIONS.includes(cleanOccasion)) {
    throw new CashGiftError(
      `Invalid gift occasion. Choose one of: ${CASH_GIFT_OCCASIONS.join(", ")}.`,
      400,
      "INVALID_OCCASION"
    );
  }

  const cleanAmount = roundMoney(amount);
  if (!Number.isFinite(cleanAmount) || cleanAmount <= 0) {
    throw new CashGiftError("Enter a valid gift amount greater than zero.", 400, "INVALID_AMOUNT");
  }
  if (cleanAmount < config.minAmount) {
    throw new CashGiftError(
      `Minimum Cash Gift amount is ₦${config.minAmount.toLocaleString("en-NG")}.`,
      400,
      "AMOUNT_BELOW_MINIMUM"
    );
  }
  if (cleanAmount > config.maxAmount) {
    throw new CashGiftError(
      `Maximum Cash Gift amount is ₦${config.maxAmount.toLocaleString("en-NG")}.`,
      400,
      "AMOUNT_ABOVE_MAXIMUM"
    );
  }

  const cleanMessage = String(message || "").trim();
  if (cleanMessage.length > 300) {
    throw new CashGiftError(
      "Personal message must be 300 characters or fewer.",
      400,
      "MESSAGE_TOO_LONG"
    );
  }

  const cleanIdempotencyKey = String(idempotencyKey || "").trim();
  if (!cleanIdempotencyKey || cleanIdempotencyKey.length < 6 || cleanIdempotencyKey.length > 128) {
    throw new CashGiftError(
      "A valid idempotencyKey is required to protect against duplicate gifts.",
      400,
      "INVALID_IDEMPOTENCY_KEY"
    );
  }

  // Idempotency check BEFORE PIN/wallet debit so retries of completed requests return safely.
  const existing = await CashGift.findOne({
    senderId,
    idempotencyKey: cleanIdempotencyKey,
  });
  if (existing) {
    if (existing.status === "SUCCESS") {
      const senderNow = await User.findById(senderId).select("walletBalance").lean();
      return {
        duplicate: true,
        gift: formatGiftDto(existing, senderId),
        senderWalletBalance: Number(senderNow?.walletBalance ?? existing.senderBalanceAfter ?? 0),
      };
    }
    if (existing.status === "PENDING") {
      throw new CashGiftError(
        "This Cash Gift request is already being processed. Please check your gift status before retrying.",
        409,
        "GIFT_IN_PROGRESS",
        { reference: existing.reference, giftId: String(existing._id), status: existing.status }
      );
    }
    // Existing FAILED or REVERSED record with the same idempotencyKey: reject reuse so
    // caller creates a fresh idempotencyKey for a deliberate new attempt.
    throw new CashGiftError(
      existing.failureReason || "Previous Cash Gift attempt did not complete. Please initiate a new gift.",
      409,
      "PREVIOUS_ATTEMPT_FAILED",
      { reference: existing.reference, giftId: String(existing._id), status: existing.status }
    );
  }

  const [sender, recipient] = await Promise.all([
    User.findById(senderId).select("_id fullName phone status walletBalance transactionPin pinFailedAttempts pinLockedUntil branchId"),
    User.findOne({ phone: normalizedPhone }).select("_id fullName phone status walletBalance branchId"),
  ]);

  if (!sender) {
    throw new CashGiftError("Sender account not found.", 404, "SENDER_NOT_FOUND");
  }
  if (String(sender.status || "").trim().toUpperCase() !== "ACTIVE") {
    throw new CashGiftError("Your account is not active.", 403, "SENDER_INACTIVE");
  }
  if (!recipient) {
    throw new CashGiftError(
      "No ServicePay user was found with this phone number.",
      404,
      "RECIPIENT_NOT_FOUND"
    );
  }
  if (String(recipient._id) === String(sender._id)) {
    throw new CashGiftError(
      "You cannot send a Cash Gift to your own account.",
      400,
      "SELF_GIFT_NOT_ALLOWED"
    );
  }
  if (String(recipient.status || "").trim().toUpperCase() !== "ACTIVE") {
    throw new CashGiftError(
      "This recipient account is not eligible to receive Cash Gifts.",
      403,
      "RECIPIENT_INELIGIBLE"
    );
  }

  // Verify Transaction PIN using ServicePay's existing authorization engine (never logs PIN).
  try {
    await authorizeFn({
      userId: sender._id,
      body: {
        pin,
        transactionPin: pin,
        ...(biometricApproval && typeof biometricApproval === "object" ? biometricApproval : {}),
      },
      operation: BIOMETRIC_OPERATIONS?.TRANSFER_SERVICEPAY || "TRANSFER_SERVICEPAY",
      idempotencyKey: cleanIdempotencyKey,
    });
  } catch (pinErr) {
    throw new CashGiftError(
      pinErr?.message || "Invalid transaction PIN.",
      pinErr?.statusCode || pinErr?.status || 400,
      pinErr?.code || "INVALID_PIN"
    );
  }

  const currentSenderBalance = roundMoney(sender.walletBalance || 0);
  if (currentSenderBalance < cleanAmount) {
    throw new CashGiftError(
      `Insufficient wallet balance. Available balance is ₦${currentSenderBalance.toLocaleString("en-NG")}.`,
      400,
      "INSUFFICIENT_BALANCE"
    );
  }

  const reference = generateGiftReference();
  let giftDoc;
  try {
    giftDoc = await CashGift.create({
      reference,
      idempotencyKey: cleanIdempotencyKey,
      senderId: sender._id,
      senderName: sender.fullName,
      senderPhone: sender.phone,
      recipientId: recipient._id,
      recipientName: recipient.fullName,
      recipientPhone: recipient.phone,
      amount: cleanAmount,
      currency: "NGN",
      occasion: cleanOccasion,
      message: cleanMessage,
      status: "PENDING",
    });
  } catch (createErr) {
    if (createErr?.code === 11000) {
      const raced = await CashGift.findOne({ senderId, idempotencyKey: cleanIdempotencyKey });
      if (raced && raced.status === "SUCCESS") {
        const senderNow = await User.findById(senderId).select("walletBalance").lean();
        return {
          duplicate: true,
          gift: formatGiftDto(raced, senderId),
          senderWalletBalance: Number(senderNow?.walletBalance ?? raced.senderBalanceAfter ?? 0),
        };
      }
      throw new CashGiftError(
        "Duplicate Cash Gift request detected. Please check your gift status.",
        409,
        "DUPLICATE_REQUEST"
      );
    }
    throw createErr;
  }

  const executeAtomicTransfer = async (session = null) => {
    const opts = session ? { new: true, session } : { new: true };
    const debitedSender = await User.findOneAndUpdate(
      {
        _id: sender._id,
        status: "ACTIVE",
        walletBalance: { $gte: cleanAmount },
      },
      { $inc: { walletBalance: -cleanAmount } },
      opts
    );

    if (!debitedSender) {
      throw new CashGiftError(
        "Insufficient wallet balance for this Cash Gift.",
        400,
        "INSUFFICIENT_BALANCE"
      );
    }

    const senderBalanceAfter = roundMoney(debitedSender.walletBalance);
    const senderBalanceBefore = roundMoney(senderBalanceAfter + cleanAmount);

    const debitLedger = await postDebit({
      userId: sender._id,
      amount: cleanAmount,
      openingBalance: senderBalanceBefore,
      closingBalance: senderBalanceAfter,
      service: "CASH_GIFT",
      reference,
      idempotencyKey: `cashgift:debit:${reference}`,
      relatedUser: recipient._id,
      narration: `Cash Gift (${cleanOccasion}) sent to ${recipient.fullName}`,
      metadata: {
        giftId: String(giftDoc._id),
        occasion: cleanOccasion,
        recipientId: String(recipient._id),
        recipientPhone: recipient.phone,
      },
      session,
    });

    const senderTxPayload = {
      reference,
      customerId: sender._id,
      branchId: sender.branchId || null,
      serviceType: "CASH_GIFT",
      provider: "SERVICEPAY_WALLET",
      amount: cleanAmount,
      status: "SUCCESSFUL",
      debitLedgerEntryId: debitLedger.entry._id,
      providerResponse: {
        direction: "SENT",
        giftId: String(giftDoc._id),
        occasion: cleanOccasion,
        message: cleanMessage,
        recipientId: String(recipient._id),
        recipientName: recipient.fullName,
        recipientPhone: recipient.phone,
        openingBalance: senderBalanceBefore,
        closingBalance: senderBalanceAfter,
      },
    };
    const [senderTx] = await Transaction.create(
      [senderTxPayload],
      session ? { session } : undefined
    );

    if (typeof hooks.beforeRecipientCredit === "function") {
      await hooks.beforeRecipientCredit({
        gift: giftDoc,
        senderBalanceBefore,
        senderBalanceAfter,
        debitLedgerEntryId: debitLedger.entry._id,
        senderTransactionId: senderTx._id,
      });
    }

    const creditedRecipient = await User.findOneAndUpdate(
      {
        _id: recipient._id,
        status: "ACTIVE",
      },
      { $inc: { walletBalance: cleanAmount } },
      opts
    );

    if (!creditedRecipient) {
      throw new CashGiftError(
        "Recipient account became unavailable during transfer.",
        409,
        "RECIPIENT_CREDIT_FAILED"
      );
    }

    const recipientBalanceAfter = roundMoney(creditedRecipient.walletBalance);
    const recipientBalanceBefore = roundMoney(recipientBalanceAfter - cleanAmount);

    const creditLedger = await postCredit({
      userId: recipient._id,
      amount: cleanAmount,
      openingBalance: recipientBalanceBefore,
      closingBalance: recipientBalanceAfter,
      service: "CASH_GIFT",
      reference,
      idempotencyKey: `cashgift:credit:${reference}`,
      relatedUser: sender._id,
      narration: `Cash Gift (${cleanOccasion}) received from ${sender.fullName}`,
      metadata: {
        giftId: String(giftDoc._id),
        occasion: cleanOccasion,
        senderId: String(sender._id),
        senderPhone: sender.phone,
      },
      session,
    });

    const [recipientTx] = await Transaction.create(
      [
        {
          reference: recipientTxReference(reference),
          customerId: recipient._id,
          branchId: recipient.branchId || null,
          serviceType: "CASH_GIFT",
          provider: "SERVICEPAY_WALLET",
          amount: cleanAmount,
          status: "SUCCESSFUL",
          providerResponse: {
            direction: "RECEIVED",
            giftId: String(giftDoc._id),
            giftReference: reference,
            occasion: cleanOccasion,
            message: cleanMessage,
            senderId: String(sender._id),
            senderName: sender.fullName,
            senderPhone: sender.phone,
            openingBalance: recipientBalanceBefore,
            closingBalance: recipientBalanceAfter,
            creditLedgerEntryId: String(creditLedger.entry._id),
          },
        },
      ],
      session ? { session } : undefined
    );

    const completedGift = await CashGift.findByIdAndUpdate(
      giftDoc._id,
      {
        $set: {
          status: "SUCCESS",
          senderBalanceBefore,
          senderBalanceAfter,
          recipientBalanceBefore,
          recipientBalanceAfter,
          senderTransactionId: senderTx._id,
          recipientTransactionId: recipientTx._id,
          senderLedgerEntryId: debitLedger.entry._id,
          recipientLedgerEntryId: creditLedger.entry._id,
          completedAt: new Date(),
        },
      },
      opts
    );

    return {
      completedGift,
      senderBalanceAfter,
    };
  };

  let completedGift = null;
  let senderBalanceAfter = null;

  // Attempt MongoDB multi-document transaction first; fall back safely with automatic reversal if unsupported.
  let session = null;
  let usedTransaction = false;
  try {
    session = await mongoose.startSession();
    usedTransaction = true;
    await session.withTransaction(async () => {
      const res = await executeAtomicTransfer(session);
      completedGift = res.completedGift;
      senderBalanceAfter = res.senderBalanceAfter;
    });
  } catch (txError) {
    if (isTransactionUnsupportedError(txError)) {
      usedTransaction = false;
      // Standalone MongoDB fallback with explicit compensation/reversal if credit fails after debit.
      let debitedAmount = false;
      let debitEntryId = null;
      let senderTxId = null;
      try {
        const debitedSender = await User.findOneAndUpdate(
          {
            _id: sender._id,
            status: "ACTIVE",
            walletBalance: { $gte: cleanAmount },
          },
          { $inc: { walletBalance: -cleanAmount } },
          { new: true }
        );
        if (!debitedSender) {
          throw new CashGiftError(
            "Insufficient wallet balance for this Cash Gift.",
            400,
            "INSUFFICIENT_BALANCE"
          );
        }
        debitedAmount = true;
        const sbAfter = roundMoney(debitedSender.walletBalance);
        const sbBefore = roundMoney(sbAfter + cleanAmount);

        const debitLedger = await postDebit({
          userId: sender._id,
          amount: cleanAmount,
          openingBalance: sbBefore,
          closingBalance: sbAfter,
          service: "CASH_GIFT",
          reference,
          idempotencyKey: `cashgift:debit:${reference}`,
          relatedUser: recipient._id,
          narration: `Cash Gift (${cleanOccasion}) sent to ${recipient.fullName}`,
          metadata: { giftId: String(giftDoc._id), occasion: cleanOccasion },
        });
        debitEntryId = debitLedger.entry._id;

        const senderTx = await Transaction.create({
          reference,
          customerId: sender._id,
          branchId: sender.branchId || null,
          serviceType: "CASH_GIFT",
          provider: "SERVICEPAY_WALLET",
          amount: cleanAmount,
          status: "SUCCESSFUL",
          debitLedgerEntryId: debitEntryId,
          providerResponse: {
            direction: "SENT",
            giftId: String(giftDoc._id),
            occasion: cleanOccasion,
            message: cleanMessage,
            recipientId: String(recipient._id),
            recipientName: recipient.fullName,
            recipientPhone: recipient.phone,
            openingBalance: sbBefore,
            closingBalance: sbAfter,
          },
        });
        senderTxId = senderTx._id;

        if (typeof hooks.beforeRecipientCredit === "function") {
          await hooks.beforeRecipientCredit({
            gift: giftDoc,
            senderBalanceBefore: sbBefore,
            senderBalanceAfter: sbAfter,
            debitLedgerEntryId: debitEntryId,
            senderTransactionId: senderTxId,
          });
        }

        const creditedRecipient = await User.findOneAndUpdate(
          { _id: recipient._id, status: "ACTIVE" },
          { $inc: { walletBalance: cleanAmount } },
          { new: true }
        );
        if (!creditedRecipient) {
          throw new CashGiftError(
            "Recipient account became unavailable during transfer.",
            409,
            "RECIPIENT_CREDIT_FAILED"
          );
        }
        const rbAfter = roundMoney(creditedRecipient.walletBalance);
        const rbBefore = roundMoney(rbAfter - cleanAmount);

        const creditLedger = await postCredit({
          userId: recipient._id,
          amount: cleanAmount,
          openingBalance: rbBefore,
          closingBalance: rbAfter,
          service: "CASH_GIFT",
          reference,
          idempotencyKey: `cashgift:credit:${reference}`,
          relatedUser: sender._id,
          narration: `Cash Gift (${cleanOccasion}) received from ${sender.fullName}`,
          metadata: { giftId: String(giftDoc._id), occasion: cleanOccasion },
        });

        const recipientTx = await Transaction.create({
          reference: recipientTxReference(reference),
          customerId: recipient._id,
          branchId: recipient.branchId || null,
          serviceType: "CASH_GIFT",
          provider: "SERVICEPAY_WALLET",
          amount: cleanAmount,
          status: "SUCCESSFUL",
          providerResponse: {
            direction: "RECEIVED",
            giftId: String(giftDoc._id),
            giftReference: reference,
            occasion: cleanOccasion,
            message: cleanMessage,
            senderId: String(sender._id),
            senderName: sender.fullName,
            senderPhone: sender.phone,
            openingBalance: rbBefore,
            closingBalance: rbAfter,
            creditLedgerEntryId: String(creditLedger.entry._id),
          },
        });

        completedGift = await CashGift.findByIdAndUpdate(
          giftDoc._id,
          {
            $set: {
              status: "SUCCESS",
              senderBalanceBefore: sbBefore,
              senderBalanceAfter: sbAfter,
              recipientBalanceBefore: rbBefore,
              recipientBalanceAfter: rbAfter,
              senderTransactionId: senderTx._id,
              recipientTransactionId: recipientTx._id,
              senderLedgerEntryId: debitEntryId,
              recipientLedgerEntryId: creditLedger.entry._id,
              completedAt: new Date(),
            },
          },
          { new: true }
        );
        senderBalanceAfter = sbAfter;
      } catch (fallbackErr) {
        if (debitedAmount) {
          const refundedSender = await User.findByIdAndUpdate(
            sender._id,
            { $inc: { walletBalance: cleanAmount } },
            { new: true }
          );
          const revClosing = roundMoney(refundedSender?.walletBalance || 0);
          const revOpening = roundMoney(revClosing - cleanAmount);
          let revLedgerId = null;
          if (debitEntryId) {
            const rev = await reverseLedgerEntry({
              originalEntryId: debitEntryId,
              openingBalance: revOpening,
              closingBalance: revClosing,
              idempotencyKey: `cashgift:reversal:${reference}`,
              narration: `Automatic reversal of failed Cash Gift ${reference}`,
              metadata: { giftId: String(giftDoc._id), reason: fallbackErr.message },
            });
            revLedgerId = rev.entry._id;
          }
          if (senderTxId) {
            await Transaction.updateOne(
              { _id: senderTxId },
              {
                $set: {
                  status: "FAILED",
                  reversalLedgerEntryId: revLedgerId,
                },
              }
            );
          }
          await CashGift.updateOne(
            { _id: giftDoc._id },
            {
              $set: {
                status: "REVERSED",
                failureReason: fallbackErr.message || "Transfer failed and was reversed.",
                reversalLedgerEntryId: revLedgerId,
                reversedAt: new Date(),
              },
            }
          );
          await CashGiftAuditLog.create({
            action: "GIFT_REVERSED",
            actorId: sender._id,
            actorRole: "CUSTOMER",
            targetId: String(giftDoc._id),
            reference,
            summary: `Cash Gift reversed automatically after transfer failure: ${fallbackErr.message}`,
            metadata: { amount: cleanAmount, occasion: cleanOccasion },
          }).catch(() => {});
        } else {
          await CashGift.updateOne(
            { _id: giftDoc._id },
            {
              $set: {
                status: "FAILED",
                failureReason: fallbackErr.message || "Cash Gift transfer failed.",
              },
            }
          );
        }
        throw fallbackErr;
      }
    } else {
      // MongoDB transaction aborted cleanly — sender and recipient balances were rolled back atomically!
      const isReversalScenario =
        txError?.code === "RECIPIENT_CREDIT_FAILED" ||
        txError?.code === "SIMULATED_TRANSFER_FAILURE";
      await CashGift.updateOne(
        { _id: giftDoc._id },
        {
          $set: {
            status: isReversalScenario ? "REVERSED" : "FAILED",
            failureReason: txError?.message || "Cash Gift transfer failed.",
            ...(isReversalScenario ? { reversedAt: new Date() } : {}),
          },
        }
      );
      if (isReversalScenario) {
        await CashGiftAuditLog.create({
          action: "GIFT_REVERSED",
          actorId: sender._id,
          actorRole: "CUSTOMER",
          targetId: String(giftDoc._id),
          reference,
          summary: `Cash Gift transaction rolled back cleanly: ${txError.message}`,
          metadata: { amount: cleanAmount, occasion: cleanOccasion },
        }).catch(() => {});
      }
      throw txError;
    }
  } finally {
    if (session) {
      await session.endSession().catch(() => {});
    }
  }

  // Send notifications only AFTER confirmed atomic commit
  await sendGiftNotifications({ gift: completedGift, notifyFn });

  await CashGiftAuditLog.create({
    action: "GIFT_SENT",
    actorId: sender._id,
    actorRole: "CUSTOMER",
    targetId: String(completedGift._id),
    reference: completedGift.reference,
    summary: `Cash Gift (${cleanOccasion}) of ₦${cleanAmount} sent successfully.`,
    metadata: {
      amount: cleanAmount,
      occasion: cleanOccasion,
      usedTransaction,
    },
  }).catch(() => {});

  return {
    duplicate: false,
    gift: formatGiftDto(completedGift, senderId),
    senderWalletBalance: senderBalanceAfter,
  };
}

async function listCustomerGifts({ userId, scope = "all", page = 1, limit = 30 }) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 30));
  const skip = (safePage - 1) * safeLimit;

  let filter;
  if (scope === "sent") {
    filter = { senderId: userId };
  } else if (scope === "received") {
    filter = {
      $or: [
        { recipientId: userId, status: "SUCCESS" },
        { claimedRecipientIds: userId },
      ],
    };
  } else {
    filter = {
      $or: [
        { senderId: userId },
        { recipientId: userId, status: "SUCCESS" },
        { claimedRecipientIds: userId },
      ],
    };
  }

  const [rows, total] = await Promise.all([
    CashGift.find(filter).sort({ createdAt: -1 }).skip(skip).limit(safeLimit).lean(),
    CashGift.countDocuments(filter),
  ]);

  return {
    gifts: rows.map((row) => formatGiftDto(row, userId)),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages: Math.ceil(total / safeLimit) || 1,
    },
  };
}

async function getCustomerGiftByIdOrReference({ userId, idOrReference }) {
  const key = String(idOrReference || "").trim();
  if (!key) {
    throw new CashGiftError("Gift ID or reference is required.", 400, "INVALID_GIFT_ID");
  }
  const query = mongoose.Types.ObjectId.isValid(key)
    ? { $or: [{ _id: key }, { reference: key }] }
    : { reference: key };

  const gift = await CashGift.findOne(query).lean();
  if (!gift) {
    throw new CashGiftError("Cash Gift not found.", 404, "GIFT_NOT_FOUND");
  }

  const isSender = String(gift.senderId) === String(userId);
  const isClaimedRecipient =
    Array.isArray(gift.claimedRecipientIds) &&
    gift.claimedRecipientIds.some((id) => String(id) === String(userId));
  const isRecipient = String(gift.recipientId) === String(userId) || isClaimedRecipient;
  if (!isSender && !isRecipient) {
    throw new CashGiftError("You are not authorized to view this Cash Gift.", 403, "FORBIDDEN");
  }
  if (isRecipient && !isSender && !isClaimedRecipient && gift.status !== "SUCCESS") {
    throw new CashGiftError("Cash Gift not found.", 404, "GIFT_NOT_FOUND");
  }

  return formatGiftDto(gift, userId);
}

// =====================================================================
// ADMIN MANAGEMENT & REPORTING (NO WALLET BALANCE MUTATIONS ALLOWED)
// =====================================================================

function buildAdminFilter({
  search,
  status,
  giftStatus,
  deliveryMode,
  occasion,
  startDate,
  endDate,
}) {
  const filter = {};
  const normalizedMode = String(deliveryMode || "").trim().toUpperCase();
  if (normalizedMode && GIFT_LINK_DELIVERY_MODES.includes(normalizedMode)) {
    filter.deliveryMode = normalizedMode;
  }
  const normalizedGiftStatus = String(giftStatus || "").trim().toUpperCase();
  const normalizedStatus = String(status || "").trim().toUpperCase();
  if (normalizedGiftStatus && GIFT_LINK_STATUSES.includes(normalizedGiftStatus)) {
    filter.giftStatus = normalizedGiftStatus;
  } else if (normalizedStatus && CASH_GIFT_STATUSES.includes(normalizedStatus)) {
    filter.status = normalizedStatus;
  } else if (normalizedStatus && GIFT_LINK_STATUSES.includes(normalizedStatus)) {
    filter.giftStatus = normalizedStatus;
  }
  if (occasion && CASH_GIFT_OCCASIONS.includes(String(occasion).trim())) {
    filter.occasion = String(occasion).trim();
  }
  if (startDate || endDate) {
    filter.createdAt = {};
    if (startDate) {
      const d = new Date(startDate);
      if (!Number.isNaN(d.getTime())) filter.createdAt.$gte = d;
    }
    if (endDate) {
      const d = new Date(endDate);
      if (!Number.isNaN(d.getTime())) {
        d.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = d;
      }
    }
    if (Object.keys(filter.createdAt).length === 0) delete filter.createdAt;
  }
  const q = String(search || "").trim();
  if (q) {
    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(escaped, "i");
    filter.$or = [
      { reference: regex },
      { senderPhone: regex },
      { recipientPhone: regex },
      { intendedRecipientPhone: regex },
      { senderName: regex },
      { recipientName: regex },
      { intendedRecipientName: regex },
    ];
  }
  return filter;
}

async function getAdminOverview({ startDate, endDate } = {}) {
  const dateFilter = buildAdminFilter({ startDate, endDate });
  const [config, statusAgg, linkStatusAgg, occasionAgg, dailyAgg] = await Promise.all([
    getCashGiftConfig(),
    CashGift.aggregate([
      { $match: dateFilter },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          volume: { $sum: "$amount" },
        },
      },
    ]),
    CashGift.aggregate([
      { $match: { ...dateFilter, deliveryMode: "LINK" } },
      {
        $group: {
          _id: "$giftStatus",
          count: { $sum: 1 },
          volume: { $sum: "$amount" },
        },
      },
    ]),
    CashGift.aggregate([
      { $match: { ...dateFilter, status: "SUCCESS" } },
      {
        $group: {
          _id: "$occasion",
          count: { $sum: 1 },
          volume: { $sum: "$amount" },
        },
      },
      { $sort: { volume: -1 } },
    ]),
    CashGift.aggregate([
      { $match: dateFilter },
      {
        $group: {
          _id: {
            $dateToString: { format: "%Y-%m-%d", date: "$createdAt" },
          },
          totalCount: { $sum: 1 },
          successCount: {
            $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, 1, 0] },
          },
          failedCount: {
            $sum: { $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0] },
          },
          reversedCount: {
            $sum: { $cond: [{ $eq: ["$status", "REVERSED"] }, 1, 0] },
          },
          successVolume: {
            $sum: { $cond: [{ $eq: ["$status", "SUCCESS"] }, "$amount", 0] },
          },
        },
      },
      { $sort: { _id: -1 } },
      { $limit: 30 },
    ]),
  ]);

  const byStatus = {
    SUCCESS: { count: 0, volume: 0 },
    FAILED: { count: 0, volume: 0 },
    REVERSED: { count: 0, volume: 0 },
    PENDING: { count: 0, volume: 0 },
  };
  for (const row of statusAgg) {
    if (byStatus[row._id]) {
      byStatus[row._id] = { count: row.count, volume: roundMoney(row.volume) };
    }
  }

  const byLinkStatus = {
    PENDING: { count: 0, volume: 0 },
    CLAIMED: { count: 0, volume: 0 },
    EXPIRED: { count: 0, volume: 0 },
    CANCELLED: { count: 0, volume: 0 },
    REFUNDED: { count: 0, volume: 0 },
  };
  for (const row of linkStatusAgg) {
    if (byLinkStatus[row._id]) {
      byLinkStatus[row._id] = { count: row.count, volume: roundMoney(row.volume) };
    }
  }

  return {
    config,
    summary: {
      totalGiftVolume: byStatus.SUCCESS.volume,
      totalGiftsCount:
        byStatus.SUCCESS.count +
        byStatus.FAILED.count +
        byStatus.REVERSED.count +
        byStatus.PENDING.count,
      successfulCount: byStatus.SUCCESS.count,
      successfulVolume: byStatus.SUCCESS.volume,
      failedCount: byStatus.FAILED.count,
      failedVolume: byStatus.FAILED.volume,
      reversedCount: byStatus.REVERSED.count,
      reversedVolume: byStatus.REVERSED.volume,
      pendingCount: byStatus.PENDING.count,
      pendingVolume: byStatus.PENDING.volume,
    },
    giftLinks: {
      totalLinks:
        byLinkStatus.PENDING.count +
        byLinkStatus.CLAIMED.count +
        byLinkStatus.EXPIRED.count +
        byLinkStatus.CANCELLED.count +
        byLinkStatus.REFUNDED.count,
      pendingCount: byLinkStatus.PENDING.count,
      pendingReservedVolume: byLinkStatus.PENDING.volume,
      claimedCount: byLinkStatus.CLAIMED.count,
      claimedVolume: byLinkStatus.CLAIMED.volume,
      expiredCount: byLinkStatus.EXPIRED.count,
      cancelledCount: byLinkStatus.CANCELLED.count,
      refundedCount: byLinkStatus.REFUNDED.count,
      refundedVolume: roundMoney(
        byLinkStatus.CANCELLED.volume + byLinkStatus.REFUNDED.volume
      ),
    },
    analytics: {
      byOccasion: occasionAgg.map((r) => ({
        occasion: r._id,
        count: r.count,
        volume: roundMoney(r.volume),
      })),
      dailyActivity: dailyAgg.map((r) => ({
        date: r._id,
        totalCount: r.totalCount,
        successCount: r.successCount,
        failedCount: r.failedCount,
        reversedCount: r.reversedCount,
        successVolume: roundMoney(r.successVolume),
      })),
    },
  };
}

async function listAdminGifts({
  search = "",
  status = "",
  giftStatus = "",
  deliveryMode = "",
  occasion = "",
  startDate = "",
  endDate = "",
  page = 1,
  limit = 40,
} = {}) {
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 40));
  const skip = (safePage - 1) * safeLimit;
  const filter = buildAdminFilter({
    search,
    status,
    giftStatus,
    deliveryMode,
    occasion,
    startDate,
    endDate,
  });

  const [rows, total] = await Promise.all([
    CashGift.find(filter).sort({ createdAt: -1 }).skip(skip).limit(safeLimit).lean(),
    CashGift.countDocuments(filter),
  ]);

  return {
    gifts: rows.map((row) => formatGiftDto(row)),
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      pages: Math.ceil(total / safeLimit) || 1,
    },
  };
}

async function updateAdminConfig({
  actorId,
  actorRole,
  enabled,
  giftLinkEnabled,
  defaultLinkExpiryDays,
  minAmount,
  maxAmount,
  disabledMessage,
}) {
  const current = await getCashGiftConfig();
  const next = {
    enabled: typeof enabled === "boolean" ? enabled : current.enabled,
    giftLinkEnabled:
      typeof giftLinkEnabled === "boolean"
        ? giftLinkEnabled
        : current.giftLinkEnabled,
    defaultLinkExpiryDays:
      defaultLinkExpiryDays !== undefined
        ? Math.min(30, Math.max(1, Math.round(Number(defaultLinkExpiryDays) || 7)))
        : current.defaultLinkExpiryDays,
    minAmount: minAmount !== undefined ? roundMoney(minAmount) : current.minAmount,
    maxAmount: maxAmount !== undefined ? roundMoney(maxAmount) : current.maxAmount,
    disabledMessage:
      disabledMessage !== undefined
        ? String(disabledMessage || "").trim().slice(0, 240)
        : current.disabledMessage,
    updatedBy: actorId,
  };

  if (!Number.isFinite(next.minAmount) || next.minAmount < 1) {
    throw new CashGiftError("Minimum amount must be at least ₦1.", 400, "INVALID_CONFIG");
  }
  if (!Number.isFinite(next.maxAmount) || next.maxAmount < next.minAmount) {
    throw new CashGiftError(
      "Maximum amount must be greater than or equal to minimum amount.",
      400,
      "INVALID_CONFIG"
    );
  }

  await CashGiftConfig.findOneAndUpdate(
    { singletonKey: "DEFAULT" },
    { $set: next },
    { upsert: true, new: true }
  );

  await CashGiftAuditLog.create({
    action: "CONFIG_UPDATED",
    actorId,
    actorRole: String(actorRole || "ADMIN"),
    targetId: "DEFAULT",
    summary: `Cash Gift ${next.enabled ? "enabled" : "disabled"} (min ₦${next.minAmount}, max ₦${next.maxAmount}).`,
    metadata: {
      previous: {
        enabled: current.enabled,
        minAmount: current.minAmount,
        maxAmount: current.maxAmount,
      },
      updated: {
        enabled: next.enabled,
        minAmount: next.minAmount,
        maxAmount: next.maxAmount,
      },
    },
  });

  return getCashGiftConfig();
}

async function listAdminAuditLogs({ limit = 50 } = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  return CashGiftAuditLog.find({})
    .sort({ createdAt: -1 })
    .limit(safeLimit)
    .populate("actorId", "fullName email role")
    .lean();
}

module.exports = {
  CASH_GIFT_OCCASIONS,
  CASH_GIFT_STATUSES,
  RECIPIENT_NOTIFICATION_TEXT,
  SENDER_NOTIFICATION_TEXT,
  CashGiftError,
  normalizePhone,
  getCashGiftConfig,
  getCustomerCashGiftConfig,
  lookupRecipient,
  sendCashGift,
  listCustomerGifts,
  getCustomerGiftByIdOrReference,
  getAdminOverview,
  listAdminGifts,
  updateAdminConfig,
  listAdminAuditLogs,
};
