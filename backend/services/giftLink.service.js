const crypto = require("crypto");
const mongoose = require("mongoose");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const {
  CASH_GIFT_OCCASIONS,
  GIFT_LINK_STATUSES,
  CashGift,
  CashGiftAuditLog,
} = require("../models/cashGift.model");
const { postDebit, postCredit } = require("./ledger.service");
const { authorizeTransaction, BIOMETRIC_OPERATIONS } = require("./biometric.service");
const { createInAppNotification } = require("./inAppNotification.service");
const twilioVerify = require("./twilioVerify.service");
const {
  CashGiftError,
  normalizePhone,
  getCashGiftConfig,
} = require("./cashGift.service");

const DEFAULT_GIFT_LINK_BASE_URL = "https://api.servicepay.ng";
const OTP_EXPIRY_MS = 10 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;

function roundMoney(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return NaN;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function generateGiftReference() {
  return `SPGL-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

function recipientTxReference(reference) {
  return `SPGR-${crypto
    .createHash("sha256")
    .update(reference)
    .digest("hex")
    .slice(0, 20)
    .toUpperCase()}`;
}

function generateGiftToken() {
  return crypto.randomBytes(24).toString("base64url");
}

function hashGiftToken(rawToken) {
  const clean = String(rawToken || "").trim();
  if (!clean) return "";
  return crypto.createHash("sha256").update(`spg-link:${clean}`).digest("hex");
}

function getTokenEncryptionKey() {
  const secret =
    process.env.GIFT_LINK_TOKEN_SECRET ||
    process.env.EDUPAY_ACCOUNT_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    process.env.SESSION_SECRET ||
    "servicepay-gift-link-local-dev-key";
  return crypto.createHash("sha256").update(secret).digest();
}

function encryptGiftToken(rawToken) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getTokenEncryptionKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(String(rawToken), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

function decryptGiftToken(ciphertext) {
  if (!ciphertext || typeof ciphertext !== "string") return "";
  const parts = ciphertext.split(".");
  if (parts.length !== 3) return "";
  try {
    const iv = Buffer.from(parts[0], "base64url");
    const tag = Buffer.from(parts[1], "base64url");
    const data = Buffer.from(parts[2], "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", getTokenEncryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
  } catch (_) {
    return "";
  }
}

function buildGiftUrl(rawToken) {
  const base = String(
    process.env.SERVICEPAY_GIFT_LINK_BASE_URL || DEFAULT_GIFT_LINK_BASE_URL
  )
    .trim()
    .replace(/\/+$/, "");
  return `${base}/gift/${encodeURIComponent(rawToken)}`;
}

function buildShareText({ senderName, amount, occasion, giftUrl }) {
  const amt = Number(amount || 0).toLocaleString("en-NG");
  return `${senderName} sent you a ₦${amt} ServicePay Cash Gift (${occasion})! Open this secure link to claim it to your ServicePay wallet: ${giftUrl}`;
}

function maskPhone(phone) {
  const digits = normalizePhone(phone);
  if (digits.length < 7) return "";
  return `${digits.slice(0, 4)}****${digits.slice(-3)}`;
}

function hashOtpCode({ giftId, userId, phone, code }) {
  return crypto
    .createHash("sha256")
    .update(`spg-otp:${giftId}:${userId}:${normalizePhone(phone)}:${String(code).trim()}`)
    .digest("hex");
}

function timingSafeEqualHex(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch (_) {
    return false;
  }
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

function deriveEffectiveGiftStatus(obj, now = new Date()) {
  if (!obj) return "PENDING";
  if (obj.deliveryMode !== "LINK") {
    if (obj.status === "SUCCESS") return "CLAIMED";
    if (obj.status === "REVERSED") return "REFUNDED";
    return obj.status || "PENDING";
  }
  const gs = obj.giftStatus || "PENDING";
  if (gs === "PENDING" && obj.expiresAt && new Date(obj.expiresAt) <= now) {
    return "EXPIRED";
  }
  return gs;
}

function formatGiftLinkDto(gift, viewerId = null, { includeShareUrl = false } = {}) {
  if (!gift) return null;
  const obj = typeof gift.toObject === "function" ? gift.toObject() : { ...gift };
  const viewerStr = viewerId ? String(viewerId) : null;
  const isSender = viewerStr && String(obj.senderId) === viewerStr;
  const isRecipient = viewerStr && obj.recipientId && String(obj.recipientId) === viewerStr;
  let direction = null;
  if (isSender) direction = "SENT";
  else if (isRecipient) direction = "RECEIVED";

  const effectiveGiftStatus = deriveEffectiveGiftStatus(obj);
  let giftUrl = null;
  let shareText = null;
  if (
    obj.deliveryMode === "LINK" &&
    (includeShareUrl || isSender) &&
    obj.giftTokenEncrypted
  ) {
    const rawToken = decryptGiftToken(obj.giftTokenEncrypted);
    if (rawToken) {
      giftUrl = buildGiftUrl(rawToken);
      shareText = buildShareText({
        senderName: obj.senderName,
        amount: obj.amount,
        occasion: obj.occasion,
        giftUrl,
      });
    }
  }

  return {
    id: String(obj._id),
    _id: String(obj._id),
    reference: obj.reference,
    deliveryMode: obj.deliveryMode || "DIRECT",
    senderId: String(obj.senderId),
    senderName: obj.senderName,
    senderPhone: obj.senderPhone,
    recipientId: obj.recipientId ? String(obj.recipientId) : null,
    recipientName: obj.recipientName || obj.intendedRecipientName || "",
    recipientPhone: obj.recipientPhone || obj.intendedRecipientPhone || "",
    intendedRecipientPhone: obj.intendedRecipientPhone || "",
    intendedRecipientName: obj.intendedRecipientName || "",
    amount: obj.amount,
    currency: obj.currency || "NGN",
    occasion: obj.occasion,
    message: obj.message || "",
    status: obj.status,
    giftStatus: effectiveGiftStatus,
    failureReason: obj.failureReason || "",
    refundReason: obj.refundReason || "",
    direction,
    giftUrl,
    shareText,
    canCancel: Boolean(
      isSender &&
        obj.deliveryMode === "LINK" &&
        effectiveGiftStatus === "PENDING" &&
        !obj.claimedAt &&
        !obj.refundedAt
    ),
    senderTransactionId: obj.senderTransactionId ? String(obj.senderTransactionId) : null,
    recipientTransactionId: obj.recipientTransactionId ? String(obj.recipientTransactionId) : null,
    expiresAt: obj.expiresAt || null,
    claimedAt: obj.claimedAt || null,
    cancelledAt: obj.cancelledAt || null,
    expiredAt: obj.expiredAt || null,
    refundedAt: obj.refundedAt || null,
    completedAt: obj.completedAt || null,
    reversedAt: obj.reversedAt || null,
    createdAt: obj.createdAt,
    updatedAt: obj.updatedAt,
  };
}

async function safeNotify(notifyFn, payload) {
  try {
    return await notifyFn(payload);
  } catch (err) {
    console.warn("gift_link_notification_failed", {
      dedupeKey: payload?.dedupeKey,
      error: err?.message || "unknown",
    });
    return null;
  }
}

async function createGiftLink({
  senderId,
  amount,
  occasion,
  message = "",
  intendedRecipientPhone = "",
  intendedRecipientName = "",
  expiryDays,
  pin,
  biometricApproval = null,
  idempotencyKey,
  authorizeFn = authorizeTransaction,
  notifyFn = createInAppNotification,
  now = new Date(),
}) {
  if (!senderId) {
    throw new CashGiftError("Authentication required.", 401, "UNAUTHORIZED");
  }

  const config = await getCashGiftConfig();
  if (!config.enabled || config.giftLinkEnabled === false) {
    throw new CashGiftError(
      config.disabledMessage || "ServicePay Gift Link is currently unavailable.",
      503,
      "CASH_GIFT_DISABLED"
    );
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

  const cleanIntendedPhone = intendedRecipientPhone ? normalizePhone(intendedRecipientPhone) : "";
  if (cleanIntendedPhone && !/^\d{11}$/.test(cleanIntendedPhone)) {
    throw new CashGiftError(
      "Intended recipient phone must be a valid 11-digit number or left blank.",
      400,
      "INVALID_PHONE"
    );
  }
  const cleanIntendedName = String(intendedRecipientName || "").trim().slice(0, 80);

  const requestedExpiry = expiryDays !== undefined && expiryDays !== null
    ? Number(expiryDays)
    : Number(config.defaultLinkExpiryDays || 7);
  if (!Number.isFinite(requestedExpiry) || requestedExpiry < 1 || requestedExpiry > 30) {
    throw new CashGiftError(
      "Gift link expiry must be between 1 and 30 days.",
      400,
      "INVALID_EXPIRY"
    );
  }

  const cleanIdempotencyKey = String(idempotencyKey || "").trim();
  if (!cleanIdempotencyKey || cleanIdempotencyKey.length < 6 || cleanIdempotencyKey.length > 128) {
    throw new CashGiftError(
      "A valid idempotencyKey is required to protect against duplicate Gift Links.",
      400,
      "INVALID_IDEMPOTENCY_KEY"
    );
  }

  // Idempotency check BEFORE PIN or wallet debit
  const existing = await CashGift.findOne({
    senderId,
    idempotencyKey: cleanIdempotencyKey,
  });
  if (existing) {
    if (existing.deliveryMode === "LINK" && existing.status !== "FAILED") {
      const senderNow = await User.findById(senderId).select("walletBalance").lean();
      const dto = formatGiftLinkDto(existing, senderId, { includeShareUrl: true });
      return {
        duplicate: true,
        gift: dto,
        giftUrl: dto.giftUrl,
        shareText: dto.shareText,
        senderWalletBalance: Number(senderNow?.walletBalance ?? existing.senderBalanceAfter ?? 0),
      };
    }
    throw new CashGiftError(
      existing.failureReason || "Previous Gift Link attempt did not complete. Please create a new Gift Link.",
      409,
      "PREVIOUS_ATTEMPT_FAILED",
      { reference: existing.reference, giftId: String(existing._id), status: existing.status }
    );
  }

  const sender = await User.findById(senderId).select(
    "_id fullName phone status walletBalance transactionPin pinFailedAttempts pinLockedUntil branchId"
  );
  if (!sender) {
    throw new CashGiftError("Sender account not found.", 404, "SENDER_NOT_FOUND");
  }
  if (String(sender.status || "").trim().toUpperCase() !== "ACTIVE") {
    throw new CashGiftError("Your account is not active.", 403, "SENDER_INACTIVE");
  }
  if (cleanIntendedPhone && cleanIntendedPhone === normalizePhone(sender.phone)) {
    throw new CashGiftError(
      "You cannot create a Gift Link for your own phone number.",
      400,
      "SELF_GIFT_NOT_ALLOWED"
    );
  }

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
  const rawToken = generateGiftToken();
  const giftTokenHash = hashGiftToken(rawToken);
  const giftTokenEncrypted = encryptGiftToken(rawToken);
  const expiresAt = new Date(now.getTime() + requestedExpiry * 24 * 60 * 60 * 1000);

  let giftDoc;
  try {
    giftDoc = await CashGift.create({
      reference,
      deliveryMode: "LINK",
      giftTokenHash,
      giftTokenEncrypted,
      idempotencyKey: cleanIdempotencyKey,
      senderId: sender._id,
      senderName: sender.fullName,
      senderPhone: sender.phone,
      recipientId: null,
      recipientName: cleanIntendedName,
      recipientPhone: cleanIntendedPhone,
      intendedRecipientPhone: cleanIntendedPhone,
      intendedRecipientName: cleanIntendedName,
      amount: cleanAmount,
      currency: "NGN",
      occasion: cleanOccasion,
      message: cleanMessage,
      status: "PENDING",
      giftStatus: "PENDING",
      expiresAt,
    });
  } catch (createErr) {
    if (createErr?.code === 11000) {
      const raced = await CashGift.findOne({ senderId, idempotencyKey: cleanIdempotencyKey });
      if (raced && raced.deliveryMode === "LINK" && raced.status !== "FAILED") {
        const senderNow = await User.findById(senderId).select("walletBalance").lean();
        const dto = formatGiftLinkDto(raced, senderId, { includeShareUrl: true });
        return {
          duplicate: true,
          gift: dto,
          giftUrl: dto.giftUrl,
          shareText: dto.shareText,
          senderWalletBalance: Number(senderNow?.walletBalance ?? raced.senderBalanceAfter ?? 0),
        };
      }
      throw new CashGiftError(
        "Duplicate Gift Link request detected. Please check your Gift History.",
        409,
        "DUPLICATE_REQUEST"
      );
    }
    throw createErr;
  }

  const executeReserve = async (session = null) => {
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
        "Insufficient wallet balance for this Gift Link.",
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
      idempotencyKey: `cashgift:link:reserve:${reference}`,
      narration: `ServicePay Gift Link (${cleanOccasion}) reserved — pending claim`,
      metadata: {
        giftId: String(giftDoc._id),
        deliveryMode: "LINK",
        occasion: cleanOccasion,
        intendedRecipientPhone: cleanIntendedPhone || null,
        expiresAt: expiresAt.toISOString(),
      },
      session,
    });

    const [senderTx] = await Transaction.create(
      [
        {
          reference,
          customerId: sender._id,
          branchId: sender.branchId || null,
          serviceType: "CASH_GIFT",
          provider: "SERVICEPAY_WALLET",
          amount: cleanAmount,
          status: "PENDING",
          debitLedgerEntryId: debitLedger.entry._id,
          providerResponse: {
            direction: "SENT",
            deliveryMode: "LINK",
            giftId: String(giftDoc._id),
            occasion: cleanOccasion,
            message: cleanMessage,
            intendedRecipientPhone: cleanIntendedPhone,
            intendedRecipientName: cleanIntendedName,
            expiresAt: expiresAt.toISOString(),
            openingBalance: senderBalanceBefore,
            closingBalance: senderBalanceAfter,
          },
        },
      ],
      session ? { session } : undefined
    );

    const reservedGift = await CashGift.findByIdAndUpdate(
      giftDoc._id,
      {
        $set: {
          senderBalanceBefore,
          senderBalanceAfter,
          senderLedgerEntryId: debitLedger.entry._id,
          senderTransactionId: senderTx._id,
        },
      },
      opts
    );

    return { reservedGift, senderBalanceAfter };
  };

  let reservedGift;
  let senderBalanceAfter;
  let session = null;

  try {
    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      const r = await executeReserve(session);
      reservedGift = r.reservedGift;
      senderBalanceAfter = r.senderBalanceAfter;
    });
  } catch (txErr) {
    if (isTransactionUnsupportedError(txErr)) {
      try {
        const r = await executeReserve(null);
        reservedGift = r.reservedGift;
        senderBalanceAfter = r.senderBalanceAfter;
      } catch (fallbackErr) {
        await CashGift.updateOne(
          { _id: giftDoc._id },
          {
            $set: {
              status: "FAILED",
              failureReason: fallbackErr.message || "Gift Link reservation failed.",
            },
          }
        );
        throw fallbackErr;
      }
    } else {
      await CashGift.updateOne(
        { _id: giftDoc._id },
        {
          $set: {
            status: "FAILED",
            failureReason: txErr?.message || "Gift Link reservation failed.",
          },
        }
      );
      throw txErr;
    }
  } finally {
    if (session) await session.endSession().catch(() => {});
  }

  await CashGiftAuditLog.create({
    action: "GIFT_LINK_CREATED",
    actorId: sender._id,
    actorRole: "CUSTOMER",
    targetId: String(reservedGift._id),
    reference: reservedGift.reference,
    summary: `Gift Link (${cleanOccasion}) of ₦${cleanAmount} created and reserved.`,
    metadata: {
      amount: cleanAmount,
      occasion: cleanOccasion,
      expiresAt: expiresAt.toISOString(),
    },
  }).catch(() => {});

  const dto = formatGiftLinkDto(reservedGift, senderId, { includeShareUrl: true });
  return {
    duplicate: false,
    gift: dto,
    giftUrl: dto.giftUrl || buildGiftUrl(rawToken),
    shareText:
      dto.shareText ||
      buildShareText({
        senderName: sender.fullName,
        amount: cleanAmount,
        occasion: cleanOccasion,
        giftUrl: buildGiftUrl(rawToken),
      }),
    senderWalletBalance: senderBalanceAfter,
  };
}

async function refundUnclaimedGiftLink({
  giftId,
  targetGiftStatus,
  refundReason,
  actorId,
  actorRole = "SYSTEM",
  notifyFn = createInAppNotification,
  now = new Date(),
}) {
  const existing = await CashGift.findById(giftId);
  if (!existing || existing.deliveryMode !== "LINK") {
    throw new CashGiftError("Gift Link not found.", 404, "GIFT_LINK_NOT_FOUND");
  }
  if (existing.giftStatus === "CLAIMED" || existing.claimedAt) {
    throw new CashGiftError(
      "This Gift Link has already been claimed and cannot be cancelled or refunded.",
      409,
      "GIFT_ALREADY_CLAIMED"
    );
  }
  if (
    existing.refundedAt ||
    existing.giftStatus === "CANCELLED" ||
    existing.giftStatus === "REFUNDED"
  ) {
    const senderNow = await User.findById(existing.senderId).select("walletBalance").lean();
    return {
      duplicate: true,
      gift: formatGiftLinkDto(existing, existing.senderId),
      senderWalletBalance: Number(senderNow?.walletBalance ?? 0),
    };
  }

  const executeRefund = async (session = null) => {
    const opts = session ? { new: true, session } : { new: true };
    const locked = await CashGift.findOneAndUpdate(
      {
        _id: existing._id,
        deliveryMode: "LINK",
        giftStatus: { $in: ["PENDING", "EXPIRED"] },
        claimedAt: null,
        refundedAt: null,
      },
      {
        $set: {
          giftStatus: targetGiftStatus,
          status: "REVERSED",
          refundReason,
          refundedAt: now,
          reversedAt: now,
          ...(targetGiftStatus === "CANCELLED"
            ? { cancelledAt: now }
            : { expiredAt: existing.expiredAt || now }),
        },
      },
      opts
    );

    if (!locked) {
      const current = await CashGift.findById(existing._id).session(session || null);
      if (current?.giftStatus === "CLAIMED" || current?.claimedAt) {
        throw new CashGiftError(
          "This Gift Link has already been claimed and cannot be refunded.",
          409,
          "GIFT_ALREADY_CLAIMED"
        );
      }
      return { alreadyRefunded: true, gift: current, senderBalanceAfter: null };
    }

    const creditedSender = await User.findOneAndUpdate(
      { _id: locked.senderId },
      { $inc: { walletBalance: locked.amount } },
      opts
    );
    if (!creditedSender) {
      throw new CashGiftError("Sender wallet not found for refund.", 404, "SENDER_NOT_FOUND");
    }

    const senderBalanceAfter = roundMoney(creditedSender.walletBalance);
    const senderBalanceBefore = roundMoney(senderBalanceAfter - locked.amount);

    const reversalLedger = await postCredit({
      userId: locked.senderId,
      amount: locked.amount,
      openingBalance: senderBalanceBefore,
      closingBalance: senderBalanceAfter,
      service: "CASH_GIFT",
      reference: locked.reference,
      idempotencyKey: `cashgift:link:refund:${locked.reference}`,
      reversalOf: locked.senderLedgerEntryId || null,
      narration:
        targetGiftStatus === "CANCELLED"
          ? `ServicePay Gift Link (${locked.occasion}) cancelled — refunded to wallet`
          : `ServicePay Gift Link (${locked.occasion}) expired — refunded to wallet`,
      metadata: {
        giftId: String(locked._id),
        deliveryMode: "LINK",
        refundReason,
      },
      session,
    });

    const updatedGift = await CashGift.findByIdAndUpdate(
      locked._id,
      { $set: { reversalLedgerEntryId: reversalLedger.entry._id } },
      opts
    );

    if (locked.senderTransactionId) {
      await Transaction.updateOne(
        { _id: locked.senderTransactionId },
        {
          $set: {
            status: "REVERSED",
            "providerResponse.giftStatus": targetGiftStatus,
            "providerResponse.refundReason": refundReason,
            "providerResponse.refundedAt": now.toISOString(),
            "providerResponse.reversalLedgerEntryId": String(reversalLedger.entry._id),
          },
        },
        session ? { session } : undefined
      );
    }

    return { alreadyRefunded: false, gift: updatedGift, senderBalanceAfter };
  };

  let result;
  let session = null;
  try {
    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      result = await executeRefund(session);
    });
  } catch (txErr) {
    if (isTransactionUnsupportedError(txErr)) {
      result = await executeRefund(null);
    } else {
      throw txErr;
    }
  } finally {
    if (session) await session.endSession().catch(() => {});
  }

  if (result.alreadyRefunded) {
    const senderNow = await User.findById(existing.senderId).select("walletBalance").lean();
    return {
      duplicate: true,
      gift: formatGiftLinkDto(result.gift, existing.senderId),
      senderWalletBalance: Number(senderNow?.walletBalance ?? 0),
    };
  }

  const amtText = Number(result.gift.amount || 0).toLocaleString("en-NG");
  const isCancel = targetGiftStatus === "CANCELLED";
  await safeNotify(notifyFn, {
    userId: result.gift.senderId,
    title: isCancel ? "Gift Link Cancelled & Refunded" : "Expired Gift Link Refunded",
    message: isCancel
      ? `Your Gift Link (${result.gift.reference}) was cancelled and ₦${amtText} has been refunded to your wallet.`
      : `Your unclaimed Gift Link (${result.gift.reference}) expired and ₦${amtText} has been refunded to your wallet.`,
    type: "CASH_GIFT",
    category: "TRANSACTION",
    action: "CASH_GIFT",
    referenceType: "CASH_GIFT",
    referenceId: result.gift._id,
    reference: result.gift.reference,
    relatedStatus: "REVERSED",
    dedupeKey: `CASH_GIFT:LINK_REFUND:${result.gift.reference}`,
    metadata: {
      giftId: String(result.gift._id),
      reference: result.gift.reference,
      giftStatus: targetGiftStatus,
      refundReason,
    },
  });

  await CashGiftAuditLog.create({
    action: isCancel ? "GIFT_LINK_CANCELLED" : "GIFT_LINK_EXPIRED_REFUNDED",
    actorId: actorId || result.gift.senderId,
    actorRole,
    targetId: String(result.gift._id),
    reference: result.gift.reference,
    summary: isCancel
      ? `Gift Link ${result.gift.reference} cancelled and ₦${result.gift.amount} refunded.`
      : `Expired Gift Link ${result.gift.reference} refunded (₦${result.gift.amount}).`,
    metadata: { amount: result.gift.amount, refundReason, giftStatus: targetGiftStatus },
  }).catch(() => {});

  return {
    duplicate: false,
    gift: formatGiftLinkDto(result.gift, result.gift.senderId),
    senderWalletBalance: result.senderBalanceAfter,
  };
}

async function cancelGiftLink({
  senderId,
  giftIdOrReference,
  reason = "CANCELLED_BY_SENDER",
  notifyFn = createInAppNotification,
  now = new Date(),
}) {
  if (!senderId) {
    throw new CashGiftError("Authentication required.", 401, "UNAUTHORIZED");
  }
  const key = String(giftIdOrReference || "").trim();
  if (!key) {
    throw new CashGiftError("Gift ID or reference is required.", 400, "INVALID_GIFT_ID");
  }
  const query = mongoose.Types.ObjectId.isValid(key)
    ? { $or: [{ _id: key }, { reference: key }] }
    : { reference: key };

  const gift = await CashGift.findOne(query);
  if (!gift || gift.deliveryMode !== "LINK") {
    throw new CashGiftError("Gift Link not found.", 404, "GIFT_LINK_NOT_FOUND");
  }
  if (String(gift.senderId) !== String(senderId)) {
    throw new CashGiftError(
      "Only the sender can cancel this Gift Link.",
      403,
      "FORBIDDEN"
    );
  }

  return refundUnclaimedGiftLink({
    giftId: gift._id,
    targetGiftStatus: "CANCELLED",
    refundReason: String(reason || "CANCELLED_BY_SENDER").trim().slice(0, 120),
    actorId: senderId,
    actorRole: "CUSTOMER",
    notifyFn,
    now,
  });
}

async function sweepExpiredGiftLinks({
  now = new Date(),
  limit = 50,
  notifyFn = createInAppNotification,
} = {}) {
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const expiredDocs = await CashGift.find({
    deliveryMode: "LINK",
    giftStatus: { $in: ["PENDING", "EXPIRED"] },
    claimedAt: null,
    refundedAt: null,
    expiresAt: { $lte: now },
  })
    .select("_id reference")
    .limit(safeLimit)
    .lean();

  const refunded = [];
  const errors = [];
  for (const doc of expiredDocs) {
    try {
      const r = await refundUnclaimedGiftLink({
        giftId: doc._id,
        targetGiftStatus: "REFUNDED",
        refundReason: "EXPIRED",
        actorRole: "SYSTEM",
        notifyFn,
        now,
      });
      if (!r.duplicate) refunded.push(doc.reference);
    } catch (err) {
      errors.push({ reference: doc.reference, message: err?.message || "refund_failed" });
    }
  }
  return { scanned: expiredDocs.length, refundedCount: refunded.length, refunded, errors };
}

async function findGiftLinkByRawToken(rawToken) {
  const token = String(rawToken || "").trim();
  if (!token || token.length < 16 || token.length > 128) {
    throw new CashGiftError("This ServicePay Gift Link is invalid.", 404, "INVALID_GIFT_LINK");
  }
  const tokenHash = hashGiftToken(token);
  const gift = await CashGift.findOne({ deliveryMode: "LINK", giftTokenHash: tokenHash });
  if (!gift) {
    throw new CashGiftError("This ServicePay Gift Link was not found.", 404, "GIFT_LINK_NOT_FOUND");
  }
  return gift;
}

async function getPublicGiftLinkPreview(rawToken, { now = new Date(), notifyFn = createInAppNotification } = {}) {
  let gift = await findGiftLinkByRawToken(rawToken);

  if (
    gift.giftStatus === "PENDING" &&
    !gift.claimedAt &&
    !gift.refundedAt &&
    gift.expiresAt &&
    new Date(gift.expiresAt) <= now
  ) {
    try {
      await refundUnclaimedGiftLink({
        giftId: gift._id,
        targetGiftStatus: "REFUNDED",
        refundReason: "EXPIRED",
        actorRole: "SYSTEM",
        notifyFn,
        now,
      });
      gift = await CashGift.findById(gift._id);
    } catch (_) {}
  }

  const effectiveStatus = deriveEffectiveGiftStatus(gift, now);
  return {
    reference: gift.reference,
    senderName: gift.senderName,
    amount: gift.amount,
    currency: gift.currency || "NGN",
    occasion: gift.occasion,
    message: gift.message || "",
    giftStatus: effectiveStatus,
    claimable: effectiveStatus === "PENDING" && !gift.claimedAt && !gift.refundedAt,
    requiresSpecificPhone: Boolean(gift.intendedRecipientPhone),
    intendedRecipientPhoneHint: gift.intendedRecipientPhone
      ? maskPhone(gift.intendedRecipientPhone)
      : "",
    intendedRecipientName: gift.intendedRecipientName || "",
    expiresAt: gift.expiresAt || null,
    claimedAt: gift.claimedAt || null,
    cancelledAt: gift.cancelledAt || null,
    refundedAt: gift.refundedAt || null,
    createdAt: gift.createdAt,
  };
}

async function requestClaimOtp({
  token,
  recipientId,
  twilioVerifyService = twilioVerify,
  notifyFn = createInAppNotification,
  now = new Date(),
  exposeTestCode = false,
}) {
  if (!recipientId) {
    throw new CashGiftError("Please sign in or register to claim this Gift Link.", 401, "UNAUTHORIZED");
  }

  const [gift, recipient] = await Promise.all([
    findGiftLinkByRawToken(token),
    User.findById(recipientId).select("_id fullName phone email status").lean(),
  ]);

  if (!recipient) {
    throw new CashGiftError("Recipient account not found.", 404, "RECIPIENT_NOT_FOUND");
  }
  if (String(recipient.status || "").trim().toUpperCase() !== "ACTIVE") {
    throw new CashGiftError("Your account is not eligible to claim Cash Gifts.", 403, "RECIPIENT_INELIGIBLE");
  }
  if (String(gift.senderId) === String(recipient._id)) {
    throw new CashGiftError("You cannot claim a Gift Link that you created.", 400, "SELF_CLAIM_NOT_ALLOWED");
  }

  if (gift.giftStatus === "PENDING" && gift.expiresAt && new Date(gift.expiresAt) <= now) {
    await refundUnclaimedGiftLink({
      giftId: gift._id,
      targetGiftStatus: "REFUNDED",
      refundReason: "EXPIRED",
      actorRole: "SYSTEM",
      notifyFn,
      now,
    }).catch(() => {});
    throw new CashGiftError(
      "This Gift Link has expired and the funds have been returned to the sender.",
      410,
      "GIFT_EXPIRED"
    );
  }

  if (gift.giftStatus === "CLAIMED" || gift.claimedAt) {
    throw new CashGiftError("This Gift Link has already been claimed.", 409, "GIFT_ALREADY_CLAIMED");
  }
  if (gift.giftStatus === "CANCELLED") {
    throw new CashGiftError("This Gift Link was cancelled by the sender.", 409, "GIFT_CANCELLED");
  }
  if (gift.giftStatus === "REFUNDED" || gift.giftStatus === "EXPIRED") {
    throw new CashGiftError("This Gift Link is no longer available to claim.", 410, "GIFT_EXPIRED");
  }

  const recipientPhone = normalizePhone(recipient.phone);
  if (!/^\d{11}$/.test(recipientPhone)) {
    throw new CashGiftError(
      "Your account must have a valid phone number before claiming a Gift Link.",
      400,
      "INVALID_RECIPIENT_PHONE"
    );
  }
  if (gift.intendedRecipientPhone && gift.intendedRecipientPhone !== recipientPhone) {
    throw new CashGiftError(
      "This Gift Link was sent to a different phone number.",
      403,
      "RECIPIENT_PHONE_MISMATCH"
    );
  }

  const expiresAt = new Date(now.getTime() + OTP_EXPIRY_MS);
  const useTwilio =
    twilioVerifyService &&
    typeof twilioVerifyService.enabled === "function" &&
    twilioVerifyService.enabled(recipientPhone);

  if (useTwilio) {
    let startRes = null;
    try {
      startRes = await twilioVerifyService.start(recipientPhone);
    } catch (_) {
      startRes = null;
    }
    if (startRes?.success) {
      await CashGift.updateOne(
        { _id: gift._id },
        {
          $set: {
            claimOtpChallenge: {
              provider: "TWILIO_VERIFY",
              userId: String(recipient._id),
              phone: recipientPhone,
              verificationSid: startRes.verificationSid,
              serviceFingerprint: startRes.serviceFingerprint,
              expiresAt,
              attempts: 0,
              verifiedAt: null,
            },
          },
        }
      );
      return {
        provider: "TWILIO_VERIFY",
        phoneHint: maskPhone(recipientPhone),
        expiresAt,
        message: `A 6-digit verification code has been sent via SMS to ${maskPhone(recipientPhone)}.`,
      };
    }
    // Fallback to authenticated in-app ServicePay OTP when SMS delivery is unavailable
  }

  // Reuses authenticated ServicePay account notification channel when SMS Verify is not active.
  const code = String(crypto.randomInt(100000, 999999));
  const codeHash = hashOtpCode({
    giftId: String(gift._id),
    userId: String(recipient._id),
    phone: recipientPhone,
    code,
  });

  await CashGift.updateOne(
    { _id: gift._id },
    {
      $set: {
        claimOtpChallenge: {
          provider: "APP_OTP",
          userId: String(recipient._id),
          phone: recipientPhone,
          codeHash,
          expiresAt,
          attempts: 0,
          verifiedAt: null,
        },
      },
    }
  );

  await safeNotify(notifyFn, {
    userId: recipient._id,
    title: "Gift Link Claim Verification Code",
    message: `Your ServicePay Gift Link verification code is ${code}. It expires in 10 minutes.`,
    type: "CASH_GIFT",
    category: "SECURITY",
    action: "CASH_GIFT",
    referenceType: "CASH_GIFT",
    referenceId: gift._id,
    reference: gift.reference,
    relatedStatus: "PENDING",
    dedupeKey: `CASH_GIFT:CLAIM_OTP:${gift.reference}:${recipient._id}:${now.getTime()}`,
    metadata: { giftId: String(gift._id), reference: gift.reference },
  });

  return {
    provider: "APP_OTP",
    phoneHint: maskPhone(recipientPhone),
    expiresAt,
    message: `A 6-digit verification code has been sent to your ServicePay notifications for ${maskPhone(recipientPhone)}.`,
    ...(exposeTestCode ? { verificationCode: code } : {}),
  };
}

async function claimGiftLink({
  token,
  recipientId,
  otpCode,
  claimIdempotencyKey,
  twilioVerifyService = twilioVerify,
  notifyFn = createInAppNotification,
  now = new Date(),
}) {
  if (!recipientId) {
    throw new CashGiftError("Please sign in or register to claim this Gift Link.", 401, "UNAUTHORIZED");
  }

  const [gift, recipient] = await Promise.all([
    findGiftLinkByRawToken(token),
    User.findById(recipientId).select("_id fullName phone status walletBalance branchId").lean(),
  ]);

  if (!recipient) {
    throw new CashGiftError("Recipient account not found.", 404, "RECIPIENT_NOT_FOUND");
  }
  if (String(recipient.status || "").trim().toUpperCase() !== "ACTIVE") {
    throw new CashGiftError("Your account is not eligible to claim Cash Gifts.", 403, "RECIPIENT_INELIGIBLE");
  }
  if (String(gift.senderId) === String(recipient._id)) {
    throw new CashGiftError("You cannot claim your own Gift Link.", 400, "SELF_CLAIM_NOT_ALLOWED");
  }

  const cleanClaimKey = String(claimIdempotencyKey || "").trim();

  // Safe idempotent replay for the SAME recipient who already claimed with the same key
  if (
    gift.giftStatus === "CLAIMED" &&
    String(gift.recipientId) === String(recipient._id) &&
    cleanClaimKey &&
    gift.claimIdempotencyKey === cleanClaimKey
  ) {
    return {
      duplicate: true,
      gift: formatGiftLinkDto(gift, recipient._id),
      recipientWalletBalance: roundMoney(recipient.walletBalance || 0),
    };
  }

  if (gift.giftStatus === "CLAIMED" || gift.claimedAt) {
    throw new CashGiftError("This Gift Link has already been claimed.", 409, "GIFT_ALREADY_CLAIMED");
  }
  if (gift.giftStatus === "CANCELLED") {
    throw new CashGiftError("This Gift Link was cancelled by the sender.", 409, "GIFT_CANCELLED");
  }
  if (gift.giftStatus === "REFUNDED") {
    throw new CashGiftError("This Gift Link has expired and been refunded.", 410, "GIFT_REFUNDED");
  }
  if (gift.giftStatus === "EXPIRED" || (gift.expiresAt && new Date(gift.expiresAt) <= now)) {
    await refundUnclaimedGiftLink({
      giftId: gift._id,
      targetGiftStatus: "REFUNDED",
      refundReason: "EXPIRED",
      actorRole: "SYSTEM",
      notifyFn,
      now,
    }).catch(() => {});
    throw new CashGiftError(
      "This Gift Link has expired and the funds have been refunded to the sender.",
      410,
      "GIFT_EXPIRED"
    );
  }

  const recipientPhone = normalizePhone(recipient.phone);
  if (!/^\d{11}$/.test(recipientPhone)) {
    throw new CashGiftError(
      "Your account must have a valid phone number before claiming.",
      400,
      "INVALID_RECIPIENT_PHONE"
    );
  }
  if (gift.intendedRecipientPhone && gift.intendedRecipientPhone !== recipientPhone) {
    throw new CashGiftError(
      "This Gift Link was restricted to a different phone number.",
      403,
      "RECIPIENT_PHONE_MISMATCH"
    );
  }

  // Verify phone ownership OTP challenge
  const cleanCode = String(otpCode || "").trim();
  if (!/^\d{6}$/.test(cleanCode)) {
    throw new CashGiftError(
      "Enter the 6-digit phone verification code to claim this Gift Link.",
      400,
      "INVALID_CLAIM_OTP"
    );
  }

  const challenge = gift.claimOtpChallenge;
  if (
    !challenge ||
    String(challenge.userId) !== String(recipient._id) ||
    normalizePhone(challenge.phone) !== recipientPhone
  ) {
    throw new CashGiftError(
      "Please request a fresh phone verification code before claiming this Gift Link.",
      400,
      "OTP_REQUIRED"
    );
  }
  if (challenge.expiresAt && new Date(challenge.expiresAt) <= now) {
    throw new CashGiftError(
      "Your verification code has expired. Please request a new code.",
      400,
      "OTP_EXPIRED"
    );
  }
  if (Number(challenge.attempts || 0) >= OTP_MAX_ATTEMPTS) {
    throw new CashGiftError(
      "Too many invalid verification attempts. Please request a new code.",
      429,
      "OTP_MAX_ATTEMPTS"
    );
  }

  let otpVerified = false;
  if (challenge.provider === "TWILIO_VERIFY") {
    const checkRes = await twilioVerifyService.check({
      verificationSid: challenge.verificationSid,
      phone: recipientPhone,
      code: cleanCode,
      serviceFingerprint: challenge.serviceFingerprint,
    });
    otpVerified = Boolean(checkRes?.success && checkRes.status === "APPROVED");
  } else {
    const expectedHash = hashOtpCode({
      giftId: String(gift._id),
      userId: String(recipient._id),
      phone: recipientPhone,
      code: cleanCode,
    });
    otpVerified = timingSafeEqualHex(challenge.codeHash, expectedHash);
  }

  if (!otpVerified) {
    await CashGift.updateOne(
      { _id: gift._id },
      { $inc: { "claimOtpChallenge.attempts": 1 } }
    );
    throw new CashGiftError(
      "Invalid verification code. Please check the code and try again.",
      400,
      "INVALID_CLAIM_OTP"
    );
  }

  const effectiveClaimKey =
    cleanClaimKey || `claim:${gift.reference}:${recipient._id}`;

  const executeAtomicClaim = async (session = null) => {
    const opts = session ? { new: true, session } : { new: true };

    // Atomic single-claim lock: ONLY ONE concurrent request can ever win!
    const lockedGift = await CashGift.findOneAndUpdate(
      {
        _id: gift._id,
        deliveryMode: "LINK",
        giftStatus: "PENDING",
        claimedAt: null,
        cancelledAt: null,
        refundedAt: null,
        expiresAt: { $gt: now },
      },
      {
        $set: {
          giftStatus: "CLAIMED",
          status: "SUCCESS",
          recipientId: recipient._id,
          recipientName: recipient.fullName,
          recipientPhone,
          claimedAt: now,
          completedAt: now,
          claimIdempotencyKey: effectiveClaimKey,
          "claimOtpChallenge.verifiedAt": now,
        },
      },
      opts
    );

    if (!lockedGift) {
      throw new CashGiftError(
        "This Gift Link has already been claimed or is no longer active.",
        409,
        "GIFT_ALREADY_CLAIMED"
      );
    }

    const creditedRecipient = await User.findOneAndUpdate(
      { _id: recipient._id, status: "ACTIVE" },
      { $inc: { walletBalance: lockedGift.amount } },
      opts
    );
    if (!creditedRecipient) {
      throw new CashGiftError(
        "Recipient account became unavailable during claim.",
        409,
        "RECIPIENT_CREDIT_FAILED"
      );
    }

    const recipientBalanceAfter = roundMoney(creditedRecipient.walletBalance);
    const recipientBalanceBefore = roundMoney(recipientBalanceAfter - lockedGift.amount);

    const creditLedger = await postCredit({
      userId: recipient._id,
      amount: lockedGift.amount,
      openingBalance: recipientBalanceBefore,
      closingBalance: recipientBalanceAfter,
      service: "CASH_GIFT",
      reference: lockedGift.reference,
      idempotencyKey: `cashgift:link:claim:${lockedGift.reference}`,
      relatedUser: lockedGift.senderId,
      narration: `ServicePay Gift Link (${lockedGift.occasion}) claimed from ${lockedGift.senderName}`,
      metadata: {
        giftId: String(lockedGift._id),
        deliveryMode: "LINK",
        occasion: lockedGift.occasion,
        senderId: String(lockedGift.senderId),
        senderPhone: lockedGift.senderPhone,
      },
      session,
    });

    const [recipientTx] = await Transaction.create(
      [
        {
          reference: recipientTxReference(lockedGift.reference),
          customerId: recipient._id,
          branchId: recipient.branchId || null,
          serviceType: "CASH_GIFT",
          provider: "SERVICEPAY_WALLET",
          amount: lockedGift.amount,
          status: "SUCCESSFUL",
          providerResponse: {
            direction: "RECEIVED",
            deliveryMode: "LINK",
            giftId: String(lockedGift._id),
            giftReference: lockedGift.reference,
            occasion: lockedGift.occasion,
            message: lockedGift.message || "",
            senderId: String(lockedGift.senderId),
            senderName: lockedGift.senderName,
            senderPhone: lockedGift.senderPhone,
            openingBalance: recipientBalanceBefore,
            closingBalance: recipientBalanceAfter,
            creditLedgerEntryId: String(creditLedger.entry._id),
          },
        },
      ],
      session ? { session } : undefined
    );

    if (lockedGift.senderTransactionId) {
      await Transaction.updateOne(
        { _id: lockedGift.senderTransactionId },
        {
          $set: {
            status: "SUCCESSFUL",
            "providerResponse.giftStatus": "CLAIMED",
            "providerResponse.recipientId": String(recipient._id),
            "providerResponse.recipientName": recipient.fullName,
            "providerResponse.recipientPhone": recipientPhone,
            "providerResponse.claimedAt": now.toISOString(),
          },
        },
        session ? { session } : undefined
      );
    }

    const completedGift = await CashGift.findByIdAndUpdate(
      lockedGift._id,
      {
        $set: {
          recipientBalanceBefore,
          recipientBalanceAfter,
          recipientLedgerEntryId: creditLedger.entry._id,
          recipientTransactionId: recipientTx._id,
        },
      },
      opts
    );

    return { completedGift, recipientBalanceAfter };
  };

  let completedGift;
  let recipientBalanceAfter;
  let session = null;

  try {
    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      const r = await executeAtomicClaim(session);
      completedGift = r.completedGift;
      recipientBalanceAfter = r.recipientBalanceAfter;
    });
  } catch (txErr) {
    if (isTransactionUnsupportedError(txErr)) {
      const r = await executeAtomicClaim(null);
      completedGift = r.completedGift;
      recipientBalanceAfter = r.recipientBalanceAfter;
    } else {
      throw txErr;
    }
  } finally {
    if (session) await session.endSession().catch(() => {});
  }

  const amtText = Number(completedGift.amount || 0).toLocaleString("en-NG");

  // Notify sender and recipient after atomic commit
  const [senderNotif, recipientNotif] = await Promise.all([
    safeNotify(notifyFn, {
      userId: completedGift.senderId,
      title: "Gift Link Claimed",
      message: `${recipient.fullName} has claimed your ₦${amtText} ServicePay Gift Link (${completedGift.occasion}).`,
      type: "CASH_GIFT",
      category: "TRANSACTION",
      action: "CASH_GIFT",
      referenceType: "CASH_GIFT",
      referenceId: completedGift._id,
      reference: completedGift.reference,
      relatedStatus: "SUCCESS",
      dedupeKey: `CASH_GIFT:LINK_CLAIMED:SENDER:${completedGift.reference}`,
      metadata: {
        giftId: String(completedGift._id),
        reference: completedGift.reference,
        direction: "SENT",
        giftStatus: "CLAIMED",
      },
    }),
    safeNotify(notifyFn, {
      userId: recipient._id,
      title: "Cash Gift Claimed!",
      message: `You received and claimed a ₦${amtText} Cash Gift from ${completedGift.senderName}. Your ServicePay wallet has been credited.`,
      type: "CASH_GIFT",
      category: "TRANSACTION",
      action: "CASH_GIFT",
      referenceType: "CASH_GIFT",
      referenceId: completedGift._id,
      reference: completedGift.reference,
      relatedStatus: "SUCCESS",
      dedupeKey: `CASH_GIFT:LINK_CLAIMED:RECIPIENT:${completedGift.reference}`,
      metadata: {
        giftId: String(completedGift._id),
        reference: completedGift.reference,
        direction: "RECEIVED",
        giftStatus: "CLAIMED",
      },
    }),
  ]);

  if (senderNotif?._id || recipientNotif?._id) {
    await CashGift.updateOne(
      { _id: completedGift._id },
      {
        $set: {
          ...(senderNotif?._id ? { senderNotificationId: senderNotif._id } : {}),
          ...(recipientNotif?._id ? { recipientNotificationId: recipientNotif._id } : {}),
        },
      }
    ).catch(() => {});
  }

  await CashGiftAuditLog.create({
    action: "GIFT_LINK_CLAIMED",
    actorId: recipient._id,
    actorRole: "CUSTOMER",
    targetId: String(completedGift._id),
    reference: completedGift.reference,
    summary: `Gift Link ${completedGift.reference} (₦${completedGift.amount}) claimed by ${recipient.fullName}.`,
    metadata: {
      amount: completedGift.amount,
      occasion: completedGift.occasion,
      recipientPhone,
    },
  }).catch(() => {});

  return {
    duplicate: false,
    gift: formatGiftLinkDto(completedGift, recipient._id),
    recipientWalletBalance: recipientBalanceAfter,
  };
}

module.exports = {
  GIFT_LINK_STATUSES,
  generateGiftToken,
  hashGiftToken,
  encryptGiftToken,
  decryptGiftToken,
  buildGiftUrl,
  buildShareText,
  deriveEffectiveGiftStatus,
  formatGiftLinkDto,
  createGiftLink,
  getPublicGiftLinkPreview,
  requestClaimOtp,
  claimGiftLink,
  cancelGiftLink,
  refundUnclaimedGiftLink,
  sweepExpiredGiftLinks,
};
