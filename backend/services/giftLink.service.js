const crypto = require("crypto");
const mongoose = require("mongoose");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const {
  CASH_GIFT_OCCASIONS,
  GIFT_LINK_STATUSES,
  CAMPAIGN_STATUSES,
  CashGift,
  CashGiftAuditLog,
} = require("../models/cashGift.model");
const { postDebit, postCredit } = require("./ledger.service");
const { authorizeTransaction, BIOMETRIC_OPERATIONS } = require("./biometric.service");
const { createInAppNotification } = require("./inAppNotification.service");
const {
  CashGiftError,
  normalizePhone,
  getCashGiftConfig,
} = require("./cashGift.service");

const DEFAULT_GIFT_LINK_BASE_URL = "https://api.servicepay.ng";
const MAX_CAMPAIGN_RECIPIENTS = 500;
const MAX_CAMPAIGN_BUDGET_FLOOR = 5000000;

function roundMoney(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return NaN;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function generateGiftReference() {
  return `SPGL-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

function recipientTxReference(reference, recipientId = null) {
  const seed = recipientId ? `${reference}:${String(recipientId)}` : reference;
  return `SPGR-${crypto
    .createHash("sha256")
    .update(seed)
    .digest("hex")
    .slice(0, 20)
    .toUpperCase()}`;
}

function generateClaimReference(giftReference, recipientId) {
  return `SPGC-${crypto
    .createHash("sha256")
    .update(`${giftReference}:${String(recipientId)}`)
    .digest("hex")
    .slice(0, 16)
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

function buildShareText({ senderName, amount, amountPerPerson, maxRecipients = 1, occasion, giftUrl }) {
  const perPerson = Number(amountPerPerson || amount || 0);
  const amt = perPerson.toLocaleString("en-NG");
  if (Number(maxRecipients) > 1) {
    return `${senderName} is sharing ₦${amt} each via a ServicePay Cash Gift Link (${occasion})! Open this secure link to claim yours directly to your ServicePay wallet: ${giftUrl}`;
  }
  return `${senderName} sent you a ₦${amt} ServicePay Cash Gift (${occasion})! Open this secure link to claim it to your ServicePay wallet: ${giftUrl}`;
}

function maskPhone(phone) {
  const digits = normalizePhone(phone);
  if (digits.length < 7) return "";
  return `${digits.slice(0, 4)}****${digits.slice(-3)}`;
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

function normalizeCampaignMetrics(obj, now = new Date()) {
  const maxRecipients = Math.max(1, Number(obj.maxRecipients || 1));
  const totalBudget = roundMoney(obj.totalBudget ?? obj.amount ?? 0);
  const amountPerPerson = roundMoney(
    obj.amountPerPerson ?? (maxRecipients > 1 ? totalBudget / maxRecipients : totalBudget)
  );
  const claimsList = Array.isArray(obj.claims) ? obj.claims : [];
  const legacyClaimed =
    obj.deliveryMode === "LINK" &&
    claimsList.length === 0 &&
    (obj.giftStatus === "CLAIMED" || Boolean(obj.claimedAt));

  const successfulClaimsCount =
    typeof obj.successfulClaimsCount === "number" && (obj.successfulClaimsCount > 0 || !legacyClaimed)
      ? obj.successfulClaimsCount
      : legacyClaimed
      ? 1
      : claimsList.length;

  const amountClaimed =
    typeof obj.amountClaimed === "number" && (obj.amountClaimed > 0 || !legacyClaimed)
      ? roundMoney(obj.amountClaimed)
      : roundMoney(successfulClaimsCount * amountPerPerson);

  const isTerminalCancelledOrRefunded =
    obj.campaignStatus === "CANCELLED" ||
    obj.campaignStatus === "EXPIRED" ||
    obj.giftStatus === "CANCELLED" ||
    obj.giftStatus === "REFUNDED" ||
    Boolean(obj.refundedAt);

  const remainingRecipients =
    typeof obj.remainingRecipients === "number"
      ? Math.max(0, obj.remainingRecipients)
      : isTerminalCancelledOrRefunded
      ? 0
      : Math.max(0, maxRecipients - successfulClaimsCount);

  const remainingBudget =
    typeof obj.remainingBudget === "number"
      ? Math.max(0, roundMoney(obj.remainingBudget))
      : isTerminalCancelledOrRefunded
      ? 0
      : Math.max(0, roundMoney(totalBudget - amountClaimed));

  const refundedAmount = roundMoney(obj.refundedAmount || 0);

  return {
    maxRecipients,
    totalBudget,
    amountPerPerson,
    successfulClaimsCount,
    remainingRecipients,
    amountClaimed,
    remainingBudget,
    refundedAmount,
    claimsList,
  };
}

function deriveCampaignStatus(obj, now = new Date()) {
  if (!obj) return "ACTIVE";
  if (obj.deliveryMode !== "LINK") {
    if (obj.status === "SUCCESS") return "COMPLETED";
    if (obj.status === "REVERSED" || obj.status === "FAILED") return "CANCELLED";
    return "ACTIVE";
  }
  const metrics = normalizeCampaignMetrics(obj, now);
  if (obj.campaignStatus === "CANCELLED" || obj.giftStatus === "CANCELLED") {
    return "CANCELLED";
  }
  if (
    obj.campaignStatus === "COMPLETED" ||
    obj.giftStatus === "CLAIMED" ||
    metrics.remainingRecipients === 0
  ) {
    return "COMPLETED";
  }
  if (
    obj.campaignStatus === "EXPIRED" ||
    obj.giftStatus === "EXPIRED" ||
    obj.giftStatus === "REFUNDED" ||
    (obj.expiresAt && new Date(obj.expiresAt) <= now)
  ) {
    return "EXPIRED";
  }
  return "ACTIVE";
}

function deriveEffectiveGiftStatus(obj, now = new Date()) {
  if (!obj) return "PENDING";
  if (obj.deliveryMode !== "LINK") {
    if (obj.status === "SUCCESS") return "CLAIMED";
    if (obj.status === "REVERSED") return "REFUNDED";
    return obj.status || "PENDING";
  }
  const cStatus = deriveCampaignStatus(obj, now);
  if (cStatus === "COMPLETED") return "CLAIMED";
  if (cStatus === "CANCELLED") return "CANCELLED";
  if (cStatus === "EXPIRED") {
    return obj.refundedAt || obj.giftStatus === "REFUNDED" ? "REFUNDED" : "EXPIRED";
  }
  return "PENDING";
}

function formatGiftLinkDto(gift, viewerId = null, { includeShareUrl = false, now = new Date() } = {}) {
  if (!gift) return null;
  const obj = typeof gift.toObject === "function" ? gift.toObject() : { ...gift };
  const viewerStr = viewerId ? String(viewerId) : null;
  const isSender = Boolean(viewerStr && String(obj.senderId) === viewerStr);
  const metrics = normalizeCampaignMetrics(obj, now);

  const viewerClaim = viewerStr
    ? metrics.claimsList.find((c) => String(c.recipientId) === viewerStr) || null
    : null;
  const isRecipient = Boolean(
    viewerStr &&
      ((obj.recipientId && String(obj.recipientId) === viewerStr) || Boolean(viewerClaim))
  );

  let direction = null;
  if (isSender) direction = "SENT";
  else if (isRecipient) direction = "RECEIVED";

  const campaignStatus = deriveCampaignStatus(obj, now);
  const effectiveGiftStatus =
    !isSender && isRecipient && viewerClaim
      ? "CLAIMED"
      : deriveEffectiveGiftStatus(obj, now);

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
        amount: metrics.totalBudget,
        amountPerPerson: metrics.amountPerPerson,
        maxRecipients: metrics.maxRecipients,
        occasion: obj.occasion,
        giftUrl,
      });
    }
  }

  // Only expose full claimed-recipients list to the sender (or Admin when viewerId is null);
  // a recipient sees only their own claim entry.
  const visibleClaims =
    isSender || !viewerStr
      ? metrics.claimsList.map((c) => ({
          claimReference: c.claimReference || "",
          recipientId: c.recipientId ? String(c.recipientId) : null,
          recipientName: c.recipientName || "",
          recipientPhone: c.recipientPhone ? maskPhone(c.recipientPhone) : "",
          amount: roundMoney(c.amount || metrics.amountPerPerson),
          claimedAt: c.claimedAt || null,
        }))
      : viewerClaim
      ? [
          {
            claimReference: viewerClaim.claimReference || "",
            recipientId: viewerClaim.recipientId ? String(viewerClaim.recipientId) : null,
            recipientName: viewerClaim.recipientName || "",
            recipientPhone: viewerClaim.recipientPhone ? maskPhone(viewerClaim.recipientPhone) : "",
            amount: roundMoney(viewerClaim.amount || metrics.amountPerPerson),
            claimedAt: viewerClaim.claimedAt || null,
          },
        ]
      : [];

  // Legacy single-recipient claimed doc without claims[] array
  if (
    visibleClaims.length === 0 &&
    metrics.successfulClaimsCount === 1 &&
    obj.recipientId &&
    (isSender || isRecipient || !viewerStr)
  ) {
    visibleClaims.push({
      claimReference: generateClaimReference(obj.reference, obj.recipientId),
      recipientId: String(obj.recipientId),
      recipientName: obj.recipientName || "",
      recipientPhone: obj.recipientPhone ? maskPhone(obj.recipientPhone) : "",
      amount: metrics.amountPerPerson,
      claimedAt: obj.claimedAt || obj.completedAt || null,
    });
  }

  const displayAmount = !isSender && viewerClaim ? roundMoney(viewerClaim.amount) : metrics.totalBudget;
  const description = obj.description || obj.message || "";

  return {
    id: String(obj._id),
    _id: String(obj._id),
    reference: obj.reference,
    deliveryMode: obj.deliveryMode || "DIRECT",
    isCampaign: metrics.maxRecipients > 1,
    senderId: String(obj.senderId),
    senderName: obj.senderName,
    senderPhone: isSender || !viewerStr ? obj.senderPhone : "",
    recipientId: viewerClaim
      ? String(viewerClaim.recipientId)
      : obj.recipientId
      ? String(obj.recipientId)
      : null,
    recipientName: viewerClaim
      ? viewerClaim.recipientName
      : obj.recipientName || obj.intendedRecipientName || "",
    recipientPhone: viewerClaim
      ? viewerClaim.recipientPhone
      : obj.recipientPhone || obj.intendedRecipientPhone || "",
    intendedRecipientPhone: isSender || !viewerStr ? obj.intendedRecipientPhone || "" : "",
    intendedRecipientName: obj.intendedRecipientName || "",
    amount: displayAmount,
    totalBudget: metrics.totalBudget,
    amountPerPerson: metrics.amountPerPerson,
    maxRecipients: metrics.maxRecipients,
    amountClaimed: metrics.amountClaimed,
    remainingBudget: metrics.remainingBudget,
    successfulClaimsCount: metrics.successfulClaimsCount,
    remainingRecipients: metrics.remainingRecipients,
    refundedAmount: metrics.refundedAmount,
    claims: visibleClaims,
    currency: obj.currency || "NGN",
    occasion: obj.occasion,
    description,
    message: description,
    status: obj.status,
    giftStatus: effectiveGiftStatus,
    campaignStatus,
    failureReason: obj.failureReason || "",
    refundReason: obj.refundReason || "",
    direction,
    giftUrl,
    shareText,
    canCancel: Boolean(
      isSender &&
        obj.deliveryMode === "LINK" &&
        campaignStatus === "ACTIVE" &&
        metrics.remainingBudget > 0 &&
        !obj.refundedAt
    ),
    senderTransactionId: obj.senderTransactionId ? String(obj.senderTransactionId) : null,
    recipientTransactionId: viewerClaim?.recipientTransactionId
      ? String(viewerClaim.recipientTransactionId)
      : obj.recipientTransactionId
      ? String(obj.recipientTransactionId)
      : null,
    expiresAt: obj.expiresAt || null,
    claimedAt: viewerClaim?.claimedAt || obj.claimedAt || null,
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

function validateAndResolveCampaignBudget({
  amount,
  totalBudget,
  amountPerPerson,
  maxRecipients,
  config,
}) {
  const hasBulkInputs =
    totalBudget !== undefined && totalBudget !== null && totalBudget !== "";
  const hasPerPerson =
    amountPerPerson !== undefined && amountPerPerson !== null && amountPerPerson !== "";
  const hasMaxRec =
    maxRecipients !== undefined && maxRecipients !== null && maxRecipients !== "";

  let resolvedTotalBudget;
  let resolvedAmountPerPerson;
  let resolvedMaxRecipients;

  if (hasBulkInputs && hasPerPerson) {
    resolvedTotalBudget = roundMoney(totalBudget);
    resolvedAmountPerPerson = roundMoney(amountPerPerson);
    if (!Number.isFinite(resolvedTotalBudget) || resolvedTotalBudget <= 0) {
      throw new CashGiftError("Enter a valid Total Gift Budget greater than zero.", 400, "INVALID_BUDGET");
    }
    if (!Number.isFinite(resolvedAmountPerPerson) || resolvedAmountPerPerson <= 0) {
      throw new CashGiftError("Enter a valid Gift Amount Per Person greater than zero.", 400, "INVALID_AMOUNT");
    }
    if (resolvedAmountPerPerson > resolvedTotalBudget) {
      throw new CashGiftError(
        "Gift Amount Per Person cannot exceed Total Gift Budget.",
        400,
        "INVALID_BUDGET_RATIO"
      );
    }
    const rawCount = resolvedTotalBudget / resolvedAmountPerPerson;
    const roundedCount = Math.round(rawCount);
    if (
      roundedCount < 1 ||
      roundMoney(roundedCount * resolvedAmountPerPerson) !== resolvedTotalBudget
    ) {
      throw new CashGiftError(
        "Total Gift Budget must equal Gift Amount Per Person multiplied by a whole number of recipients.",
        400,
        "BUDGET_NOT_DIVISIBLE"
      );
    }
    resolvedMaxRecipients = roundedCount;
    if (hasMaxRec) {
      const requestedMax = Number(maxRecipients);
      if (!Number.isInteger(requestedMax) || requestedMax !== resolvedMaxRecipients) {
        throw new CashGiftError(
          `Maximum recipients (${maxRecipients}) does not match Total Budget ÷ Amount Per Person (${resolvedMaxRecipients}).`,
          400,
          "RECIPIENT_COUNT_MISMATCH"
        );
      }
    }
  } else if (hasPerPerson && hasMaxRec) {
    resolvedAmountPerPerson = roundMoney(amountPerPerson);
    resolvedMaxRecipients = Number(maxRecipients);
    if (!Number.isFinite(resolvedAmountPerPerson) || resolvedAmountPerPerson <= 0) {
      throw new CashGiftError("Enter a valid Gift Amount Per Person greater than zero.", 400, "INVALID_AMOUNT");
    }
    if (!Number.isInteger(resolvedMaxRecipients) || resolvedMaxRecipients < 1) {
      throw new CashGiftError("Maximum Number of Recipients must be a whole number of at least 1.", 400, "INVALID_RECIPIENT_COUNT");
    }
    resolvedTotalBudget = roundMoney(resolvedAmountPerPerson * resolvedMaxRecipients);
  } else {
    // Legacy single-recipient Gift Link
    const singleAmount = roundMoney(hasBulkInputs ? totalBudget : hasPerPerson ? amountPerPerson : amount);
    if (!Number.isFinite(singleAmount) || singleAmount <= 0) {
      throw new CashGiftError("Enter a valid gift amount greater than zero.", 400, "INVALID_AMOUNT");
    }
    resolvedAmountPerPerson = singleAmount;
    resolvedMaxRecipients = 1;
    resolvedTotalBudget = singleAmount;
  }

  if (resolvedMaxRecipients > MAX_CAMPAIGN_RECIPIENTS) {
    throw new CashGiftError(
      `Maximum Number of Recipients cannot exceed ${MAX_CAMPAIGN_RECIPIENTS} per campaign.`,
      400,
      "TOO_MANY_RECIPIENTS"
    );
  }
  if (resolvedAmountPerPerson < config.minAmount) {
    throw new CashGiftError(
      `Minimum Cash Gift amount per person is ₦${config.minAmount.toLocaleString("en-NG")}.`,
      400,
      "AMOUNT_BELOW_MINIMUM"
    );
  }
  if (resolvedAmountPerPerson > config.maxAmount) {
    throw new CashGiftError(
      `Maximum Cash Gift amount per person is ₦${config.maxAmount.toLocaleString("en-NG")}.`,
      400,
      "AMOUNT_ABOVE_MAXIMUM"
    );
  }
  const maxCampaignBudget = Math.max(Number(config.maxAmount || 500000), MAX_CAMPAIGN_BUDGET_FLOOR);
  if (resolvedTotalBudget > maxCampaignBudget) {
    throw new CashGiftError(
      `Maximum Cash Gift campaign budget is ₦${maxCampaignBudget.toLocaleString("en-NG")}.`,
      400,
      "BUDGET_ABOVE_MAXIMUM"
    );
  }

  return {
    totalBudget: resolvedTotalBudget,
    amountPerPerson: resolvedAmountPerPerson,
    maxRecipients: resolvedMaxRecipients,
  };
}

function resolveExpiryDate({ expiryDays, expiresAt, noExpiry = false, config, now }) {
  if (noExpiry === true || expiresAt === null || expiryDays === 0 || expiryDays === null) {
    return null;
  }
  if (expiresAt !== undefined && expiresAt !== "") {
    const parsed = new Date(expiresAt);
    if (Number.isNaN(parsed.getTime())) {
      throw new CashGiftError("Invalid expiry date format.", 400, "INVALID_EXPIRY");
    }
    if (parsed.getTime() <= now.getTime()) {
      throw new CashGiftError("Expiry date must be in the future.", 400, "INVALID_EXPIRY");
    }
    const maxAllowedMs = 365 * 24 * 60 * 60 * 1000;
    if (parsed.getTime() - now.getTime() > maxAllowedMs) {
      throw new CashGiftError("Expiry date cannot be more than 365 days in the future.", 400, "INVALID_EXPIRY");
    }
    return parsed;
  }
  const requestedExpiry =
    expiryDays !== undefined && expiryDays !== ""
      ? Number(expiryDays)
      : Number(config.defaultLinkExpiryDays || 7);
  if (!Number.isFinite(requestedExpiry) || requestedExpiry < 1 || requestedExpiry > 365) {
    throw new CashGiftError(
      "Gift link expiry must be between 1 and 365 days.",
      400,
      "INVALID_EXPIRY"
    );
  }
  return new Date(now.getTime() + requestedExpiry * 24 * 60 * 60 * 1000);
}

async function createGiftLink({
  senderId,
  amount,
  totalBudget,
  amountPerPerson,
  maxRecipients,
  occasion = "Just Because",
  description = "",
  message = "",
  intendedRecipientPhone = "",
  intendedRecipientName = "",
  expiryDays,
  expiresAt: rawExpiresAt,
  noExpiry = false,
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

  const cleanOccasion = String(occasion || "Just Because").trim() || "Just Because";
  if (!CASH_GIFT_OCCASIONS.includes(cleanOccasion)) {
    throw new CashGiftError(
      `Invalid gift occasion. Choose one of: ${CASH_GIFT_OCCASIONS.join(", ")}.`,
      400,
      "INVALID_OCCASION"
    );
  }

  const budget = validateAndResolveCampaignBudget({
    amount,
    totalBudget,
    amountPerPerson,
    maxRecipients,
    config,
  });

  const cleanDescription = String(description || message || "").trim();
  if (cleanDescription.length > 300) {
    throw new CashGiftError(
      "Gift description must be 300 characters or fewer.",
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
  if (budget.maxRecipients > 1 && cleanIntendedPhone) {
    throw new CashGiftError(
      "Phone lock is only supported for single-recipient Gift Links.",
      400,
      "PHONE_LOCK_UNSUPPORTED_FOR_BULK"
    );
  }
  const cleanIntendedName = String(intendedRecipientName || "").trim().slice(0, 80);

  const expiresAt = resolveExpiryDate({
    expiryDays,
    expiresAt: rawExpiresAt,
    noExpiry,
    config,
    now,
  });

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
      const dto = formatGiftLinkDto(existing, senderId, { includeShareUrl: true, now });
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
  if (currentSenderBalance < budget.totalBudget) {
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
      amount: budget.totalBudget,
      totalBudget: budget.totalBudget,
      amountPerPerson: budget.amountPerPerson,
      maxRecipients: budget.maxRecipients,
      amountClaimed: 0,
      remainingBudget: budget.totalBudget,
      successfulClaimsCount: 0,
      remainingRecipients: budget.maxRecipients,
      refundedAmount: 0,
      campaignStatus: "ACTIVE",
      description: cleanDescription,
      claimedRecipientIds: [],
      claims: [],
      currency: "NGN",
      occasion: cleanOccasion,
      message: cleanDescription,
      status: "PENDING",
      giftStatus: "PENDING",
      expiresAt,
    });
  } catch (createErr) {
    if (createErr?.code === 11000) {
      const raced = await CashGift.findOne({ senderId, idempotencyKey: cleanIdempotencyKey });
      if (raced && raced.deliveryMode === "LINK" && raced.status !== "FAILED") {
        const senderNow = await User.findById(senderId).select("walletBalance").lean();
        const dto = formatGiftLinkDto(raced, senderId, { includeShareUrl: true, now });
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
        walletBalance: { $gte: budget.totalBudget },
      },
      { $inc: { walletBalance: -budget.totalBudget } },
      opts
    );
    if (!debitedSender) {
      throw new CashGiftError(
        "Insufficient wallet balance for this Gift Link campaign.",
        400,
        "INSUFFICIENT_BALANCE"
      );
    }

    const senderBalanceAfter = roundMoney(debitedSender.walletBalance);
    const senderBalanceBefore = roundMoney(senderBalanceAfter + budget.totalBudget);

    const narration =
      budget.maxRecipients > 1
        ? `ServicePay Cash Gift Campaign (${budget.maxRecipients} × ₦${budget.amountPerPerson.toLocaleString("en-NG")}) reserved`
        : `ServicePay Gift Link (${cleanOccasion}) reserved — pending claim`;

    const debitLedger = await postDebit({
      userId: sender._id,
      amount: budget.totalBudget,
      openingBalance: senderBalanceBefore,
      closingBalance: senderBalanceAfter,
      service: "CASH_GIFT",
      reference,
      idempotencyKey: `cashgift:link:reserve:${reference}`,
      narration,
      metadata: {
        giftId: String(giftDoc._id),
        deliveryMode: "LINK",
        occasion: cleanOccasion,
        totalBudget: budget.totalBudget,
        amountPerPerson: budget.amountPerPerson,
        maxRecipients: budget.maxRecipients,
        intendedRecipientPhone: cleanIntendedPhone || null,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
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
          amount: budget.totalBudget,
          status: "PENDING",
          debitLedgerEntryId: debitLedger.entry._id,
          providerResponse: {
            direction: "SENT",
            deliveryMode: "LINK",
            giftId: String(giftDoc._id),
            occasion: cleanOccasion,
            message: cleanDescription,
            description: cleanDescription,
            totalBudget: budget.totalBudget,
            amountPerPerson: budget.amountPerPerson,
            maxRecipients: budget.maxRecipients,
            intendedRecipientPhone: cleanIntendedPhone,
            intendedRecipientName: cleanIntendedName,
            expiresAt: expiresAt ? expiresAt.toISOString() : null,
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
              campaignStatus: "CANCELLED",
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
            campaignStatus: "CANCELLED",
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
    action: budget.maxRecipients > 1 ? "GIFT_CAMPAIGN_CREATED" : "GIFT_LINK_CREATED",
    actorId: sender._id,
    actorRole: "CUSTOMER",
    targetId: String(reservedGift._id),
    reference: reservedGift.reference,
    summary:
      budget.maxRecipients > 1
        ? `Bulk Cash Gift campaign of ₦${budget.totalBudget} (${budget.maxRecipients} × ₦${budget.amountPerPerson}) created and reserved.`
        : `Gift Link (${cleanOccasion}) of ₦${budget.totalBudget} created and reserved.`,
    metadata: {
      totalBudget: budget.totalBudget,
      amountPerPerson: budget.amountPerPerson,
      maxRecipients: budget.maxRecipients,
      occasion: cleanOccasion,
      expiresAt: expiresAt ? expiresAt.toISOString() : null,
    },
  }).catch(() => {});

  const dto = formatGiftLinkDto(reservedGift, senderId, { includeShareUrl: true, now });
  return {
    duplicate: false,
    gift: dto,
    giftUrl: dto.giftUrl || buildGiftUrl(rawToken),
    shareText:
      dto.shareText ||
      buildShareText({
        senderName: sender.fullName,
        amount: budget.totalBudget,
        amountPerPerson: budget.amountPerPerson,
        maxRecipients: budget.maxRecipients,
        occasion: cleanOccasion,
        giftUrl: buildGiftUrl(rawToken),
      }),
    senderWalletBalance: senderBalanceAfter,
  };
}

/**
 * Hydrates legacy single-recipient Gift Link documents created before the
 * multi-recipient upgrade so atomic $inc/$addToSet operations work seamlessly.
 */
async function ensureLegacyCampaignFields(gift) {
  if (!gift || gift.deliveryMode !== "LINK") return gift;
  if (
    gift.campaignStatus &&
    typeof gift.remainingRecipients === "number" &&
    typeof gift.remainingBudget === "number"
  ) {
    return gift;
  }
  const metrics = normalizeCampaignMetrics(gift);
  const derivedStatus = deriveCampaignStatus(gift);
  await CashGift.updateOne(
    {
      _id: gift._id,
      $or: [
        { campaignStatus: { $exists: false } },
        { campaignStatus: null },
        { remainingRecipients: null },
        { remainingBudget: null },
      ],
    },
    {
      $set: {
        totalBudget: metrics.totalBudget,
        amountPerPerson: metrics.amountPerPerson,
        maxRecipients: metrics.maxRecipients,
        amountClaimed: metrics.amountClaimed,
        remainingBudget: metrics.remainingBudget,
        successfulClaimsCount: metrics.successfulClaimsCount,
        remainingRecipients: metrics.remainingRecipients,
        campaignStatus: derivedStatus,
        description: gift.description || gift.message || "",
        claimedRecipientIds:
          Array.isArray(gift.claimedRecipientIds) && gift.claimedRecipientIds.length > 0
            ? gift.claimedRecipientIds
            : gift.recipientId && gift.claimedAt
            ? [gift.recipientId]
            : [],
      },
    }
  );
  return CashGift.findById(gift._id);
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
  let existing = await CashGift.findById(giftId);
  if (!existing || existing.deliveryMode !== "LINK") {
    throw new CashGiftError("Gift Link not found.", 404, "GIFT_LINK_NOT_FOUND");
  }
  existing = await ensureLegacyCampaignFields(existing);

  const currentMetrics = normalizeCampaignMetrics(existing, now);
  const currentCampaignStatus = deriveCampaignStatus(existing, now);

  if (
    existing.refundedAt ||
    existing.campaignStatus === "CANCELLED" ||
    existing.giftStatus === "CANCELLED" ||
    existing.giftStatus === "REFUNDED"
  ) {
    const senderNow = await User.findById(existing.senderId).select("walletBalance").lean();
    return {
      duplicate: true,
      refundedAmount: roundMoney(existing.refundedAmount || 0),
      gift: formatGiftLinkDto(existing, existing.senderId, { now }),
      senderWalletBalance: Number(senderNow?.walletBalance ?? 0),
    };
  }

  if (
    currentCampaignStatus === "COMPLETED" ||
    currentMetrics.remainingRecipients === 0 ||
    currentMetrics.remainingBudget <= 0
  ) {
    throw new CashGiftError(
      "All gifts in this campaign have already been claimed and cannot be cancelled or refunded.",
      409,
      "GIFT_ALREADY_CLAIMED"
    );
  }

  const targetCampaignStatus =
    targetGiftStatus === "CANCELLED" ? "CANCELLED" : "EXPIRED";

  const executeRefund = async (session = null) => {
    const preOpts = session ? { new: false, session } : { new: false };
    const postOpts = session ? { new: true, session } : { new: true };

    // Return the pre-update document atomically so remainingBudget is race-free
    // even if a claim completed right before cancellation/expiry.
    const beforeLock = await CashGift.findOneAndUpdate(
      {
        _id: existing._id,
        deliveryMode: "LINK",
        campaignStatus: { $in: ["ACTIVE", "EXPIRED"] },
        remainingBudget: { $gt: 0 },
        refundedAt: null,
      },
      {
        $set: {
          campaignStatus: targetCampaignStatus,
          giftStatus: targetGiftStatus,
          refundReason,
          refundedAt: now,
          reversedAt: now,
          ...(targetCampaignStatus === "CANCELLED"
            ? { cancelledAt: now }
            : { expiredAt: existing.expiredAt || now }),
        },
      },
      preOpts
    );

    if (!beforeLock) {
      const current = await CashGift.findById(existing._id).session(session || null);
      const currentStat = deriveCampaignStatus(current, now);
      if (currentStat === "COMPLETED" && !current?.refundedAt) {
        throw new CashGiftError(
          "All gifts in this campaign have already been claimed and cannot be refunded.",
          409,
          "GIFT_ALREADY_CLAIMED"
        );
      }
      return {
        alreadyRefunded: true,
        refundedAmount: roundMoney(current?.refundedAmount || 0),
        gift: current,
        senderBalanceAfter: null,
      };
    }

    const refundAmount = roundMoney(beforeLock.remainingBudget);
    const hasPartialClaims = Number(beforeLock.successfulClaimsCount || 0) > 0;
    const finalStatus = hasPartialClaims ? "SUCCESS" : "REVERSED";

    const creditedSender = await User.findOneAndUpdate(
      { _id: beforeLock.senderId },
      { $inc: { walletBalance: refundAmount } },
      postOpts
    );
    if (!creditedSender) {
      throw new CashGiftError("Sender wallet not found for refund.", 404, "SENDER_NOT_FOUND");
    }

    const senderBalanceAfter = roundMoney(creditedSender.walletBalance);
    const senderBalanceBefore = roundMoney(senderBalanceAfter - refundAmount);

    const reversalLedger = await postCredit({
      userId: beforeLock.senderId,
      amount: refundAmount,
      openingBalance: senderBalanceBefore,
      closingBalance: senderBalanceAfter,
      service: "CASH_GIFT",
      reference: beforeLock.reference,
      idempotencyKey: `cashgift:link:refund:${beforeLock.reference}`,
      reversalOf: beforeLock.senderLedgerEntryId || null,
      narration:
        targetCampaignStatus === "CANCELLED"
          ? hasPartialClaims
            ? `ServicePay Cash Gift campaign (${beforeLock.reference}) cancelled — unused balance ₦${refundAmount.toLocaleString("en-NG")} refunded`
            : `ServicePay Gift Link (${beforeLock.occasion}) cancelled — refunded to wallet`
          : hasPartialClaims
          ? `ServicePay Cash Gift campaign (${beforeLock.reference}) expired — unused balance ₦${refundAmount.toLocaleString("en-NG")} refunded`
          : `ServicePay Gift Link (${beforeLock.occasion}) expired — refunded to wallet`,
      metadata: {
        giftId: String(beforeLock._id),
        deliveryMode: "LINK",
        refundReason,
        refundedAmount: refundAmount,
        alreadyClaimedCount: Number(beforeLock.successfulClaimsCount || 0),
        alreadyClaimedAmount: roundMoney(beforeLock.amountClaimed || 0),
      },
      session,
    });

    const updatedGift = await CashGift.findByIdAndUpdate(
      beforeLock._id,
      {
        $set: {
          status: finalStatus,
          remainingBudget: 0,
          remainingRecipients: 0,
          refundedAmount: refundAmount,
          reversalLedgerEntryId: reversalLedger.entry._id,
        },
      },
      postOpts
    );

    if (beforeLock.senderTransactionId) {
      await Transaction.updateOne(
        { _id: beforeLock.senderTransactionId },
        {
          $set: {
            status: hasPartialClaims ? "SUCCESSFUL" : "REVERSED",
            "providerResponse.giftStatus": targetGiftStatus,
            "providerResponse.campaignStatus": targetCampaignStatus,
            "providerResponse.refundReason": refundReason,
            "providerResponse.refundedAmount": refundAmount,
            "providerResponse.refundedAt": now.toISOString(),
            "providerResponse.reversalLedgerEntryId": String(reversalLedger.entry._id),
          },
        },
        session ? { session } : undefined
      );
    }

    return {
      alreadyRefunded: false,
      refundedAmount: refundAmount,
      gift: updatedGift,
      senderBalanceAfter,
    };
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
      refundedAmount: result.refundedAmount,
      gift: formatGiftLinkDto(result.gift, existing.senderId, { now }),
      senderWalletBalance: Number(senderNow?.walletBalance ?? 0),
    };
  }

  const amtText = Number(result.refundedAmount || 0).toLocaleString("en-NG");
  const isCancel = targetCampaignStatus === "CANCELLED";
  await safeNotify(notifyFn, {
    userId: result.gift.senderId,
    title: isCancel ? "Cash Gift Cancelled & Refunded" : "Expired Cash Gift Refunded",
    message: isCancel
      ? `Your Cash Gift (${result.gift.reference}) was cancelled and the unused balance of ₦${amtText} has been refunded to your wallet.`
      : `Your Cash Gift (${result.gift.reference}) expired and the unused balance of ₦${amtText} has been refunded to your wallet.`,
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
      campaignStatus: targetCampaignStatus,
      refundedAmount: result.refundedAmount,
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
      ? `Cash Gift ${result.gift.reference} cancelled and unused ₦${result.refundedAmount} refunded.`
      : `Expired Cash Gift ${result.gift.reference} unused ₦${result.refundedAmount} refunded.`,
    metadata: {
      refundedAmount: result.refundedAmount,
      amountClaimed: result.gift.amountClaimed,
      successfulClaimsCount: result.gift.successfulClaimsCount,
      refundReason,
      campaignStatus: targetCampaignStatus,
    },
  }).catch(() => {});

  return {
    duplicate: false,
    refundedAmount: result.refundedAmount,
    gift: formatGiftLinkDto(result.gift, result.gift.senderId, { now }),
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
    refundedAt: null,
    expiresAt: { $ne: null, $lte: now },
    $or: [
      {
        campaignStatus: { $in: ["ACTIVE", "EXPIRED"] },
        remainingBudget: { $gt: 0 },
      },
      {
        campaignStatus: { $exists: false },
        giftStatus: { $in: ["PENDING", "EXPIRED"] },
        claimedAt: null,
      },
    ],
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

async function getPublicGiftLinkPreview(
  rawToken,
  { now = new Date(), notifyFn = createInAppNotification } = {}
) {
  let gift = await findGiftLinkByRawToken(rawToken);
  const initialStatus = deriveCampaignStatus(gift, now);

  if (
    initialStatus === "EXPIRED" &&
    !gift.refundedAt &&
    normalizeCampaignMetrics(gift, now).remainingBudget > 0 &&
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

  const metrics = normalizeCampaignMetrics(gift, now);
  const campaignStatus = deriveCampaignStatus(gift, now);
  const effectiveStatus = deriveEffectiveGiftStatus(gift, now);
  const claimable =
    campaignStatus === "ACTIVE" &&
    metrics.remainingRecipients > 0 &&
    metrics.remainingBudget >= metrics.amountPerPerson &&
    !gift.refundedAt;

  // Never expose sensitive customer details, sender phone, wallet balances, or other recipients!
  return {
    reference: gift.reference,
    senderName: gift.senderName,
    amount: metrics.amountPerPerson,
    amountPerPerson: metrics.amountPerPerson,
    isCampaign: metrics.maxRecipients > 1,
    maxRecipients: metrics.maxRecipients,
    remainingRecipients: metrics.remainingRecipients,
    successfulClaimsCount: metrics.successfulClaimsCount,
    currency: gift.currency || "NGN",
    occasion: gift.occasion,
    description: gift.description || gift.message || "",
    message: gift.description || gift.message || "",
    giftStatus: effectiveStatus,
    campaignStatus,
    claimable,
    otpRequired: false,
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

/**
 * Deprecated no-op retained solely so any older installed app calling
 * POST /links/:token/claim/request-otp receives a clear response without
 * requiring SMS or Twilio Verify.
 */
async function requestClaimOtp() {
  return {
    otpRequired: false,
    provider: "NONE",
    message: "No verification code is required. You can claim this Cash Gift directly.",
  };
}

async function claimGiftLink({
  token,
  recipientId,
  claimIdempotencyKey,
  notifyFn = createInAppNotification,
  now = new Date(),
}) {
  if (!recipientId) {
    throw new CashGiftError("Please sign in or register to claim this Gift Link.", 401, "UNAUTHORIZED");
  }

  let [gift, recipient] = await Promise.all([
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

  gift = await ensureLegacyCampaignFields(gift);
  const cleanClaimKey = String(claimIdempotencyKey || "").trim();
  const recipientIdStr = String(recipient._id);

  // Check if this recipient already claimed this campaign
  const existingClaim = (gift.claims || []).find(
    (c) => String(c.recipientId) === recipientIdStr
  );
  const legacySameRecipient =
    gift.giftStatus === "CLAIMED" &&
    gift.recipientId &&
    String(gift.recipientId) === recipientIdStr;

  if (existingClaim || legacySameRecipient) {
    const storedKey = existingClaim?.claimIdempotencyKey || gift.claimIdempotencyKey || "";
    if (cleanClaimKey && storedKey && storedKey === cleanClaimKey) {
      return {
        duplicate: true,
        claimedAmount: roundMoney(existingClaim?.amount || gift.amountPerPerson || gift.amount),
        gift: formatGiftLinkDto(gift, recipient._id, { now }),
        recipientWalletBalance: roundMoney(recipient.walletBalance || 0),
      };
    }
    throw new CashGiftError(
      "You have already claimed a gift from this Cash Gift link.",
      409,
      "ALREADY_CLAIMED_BY_YOU"
    );
  }

  const campaignStatus = deriveCampaignStatus(gift, now);
  if (campaignStatus === "COMPLETED") {
    throw new CashGiftError(
      gift.maxRecipients > 1
        ? "All gifts in this Cash Gift campaign have already been claimed."
        : "This Gift Link has already been claimed.",
      409,
      "GIFT_ALREADY_CLAIMED"
    );
  }
  if (campaignStatus === "CANCELLED") {
    throw new CashGiftError("This Gift Link was cancelled by the sender.", 409, "GIFT_CANCELLED");
  }
  if (campaignStatus === "EXPIRED") {
    if (!gift.refundedAt && Number(gift.remainingBudget || 0) > 0) {
      await refundUnclaimedGiftLink({
        giftId: gift._id,
        targetGiftStatus: "REFUNDED",
        refundReason: "EXPIRED",
        actorRole: "SYSTEM",
        notifyFn,
        now,
      }).catch(() => {});
    }
    throw new CashGiftError(
      "This Gift Link has expired and any unused funds have been refunded to the sender.",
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

  const claimAmount = roundMoney(gift.amountPerPerson || gift.amount);
  const effectiveClaimKey = cleanClaimKey || `claim:${gift.reference}:${recipientIdStr}`;
  const claimReference = generateClaimReference(gift.reference, recipient._id);

  const executeAtomicClaim = async (session = null) => {
    const opts = session ? { new: true, session } : { new: true };

    // Atomic slot + budget + single-claim-per-account lock.
    // MongoDB's document write lock guarantees concurrent claims can never
    // exceed maxRecipients, overspend totalBudget, or let one user claim twice.
    const lockedGift = await CashGift.findOneAndUpdate(
      {
        _id: gift._id,
        deliveryMode: "LINK",
        campaignStatus: "ACTIVE",
        cancelledAt: null,
        refundedAt: null,
        remainingRecipients: { $gte: 1 },
        remainingBudget: { $gte: claimAmount },
        claimedRecipientIds: { $ne: recipient._id },
        $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
      },
      {
        $inc: {
          successfulClaimsCount: 1,
          remainingRecipients: -1,
          amountClaimed: claimAmount,
          remainingBudget: -claimAmount,
        },
        $addToSet: { claimedRecipientIds: recipient._id },
        $push: {
          claims: {
            claimReference,
            recipientId: recipient._id,
            recipientName: recipient.fullName,
            recipientPhone,
            amount: claimAmount,
            claimIdempotencyKey: effectiveClaimKey,
            claimedAt: now,
          },
        },
      },
      opts
    );

    if (!lockedGift) {
      const latest = await CashGift.findById(gift._id).session(session || null).lean();
      const alreadyMine =
        latest &&
        Array.isArray(latest.claimedRecipientIds) &&
        latest.claimedRecipientIds.some((id) => String(id) === recipientIdStr);
      if (alreadyMine) {
        throw new CashGiftError(
          "You have already claimed a gift from this Cash Gift link.",
          409,
          "ALREADY_CLAIMED_BY_YOU"
        );
      }
      if (latest?.campaignStatus === "CANCELLED" || latest?.giftStatus === "CANCELLED") {
        throw new CashGiftError("This Gift Link was cancelled by the sender.", 409, "GIFT_CANCELLED");
      }
      if (latest?.expiresAt && new Date(latest.expiresAt) <= now) {
        throw new CashGiftError("This Gift Link has expired.", 410, "GIFT_EXPIRED");
      }
      throw new CashGiftError(
        "All gifts in this Cash Gift link have already been claimed.",
        409,
        "GIFT_ALREADY_CLAIMED"
      );
    }

    const isNowCompleted =
      Number(lockedGift.remainingRecipients) <= 0 || Number(lockedGift.remainingBudget) < claimAmount;

    let creditedRecipient;
    try {
      creditedRecipient = await User.findOneAndUpdate(
        { _id: recipient._id, status: "ACTIVE" },
        { $inc: { walletBalance: claimAmount } },
        opts
      );
      if (!creditedRecipient) {
        throw new CashGiftError(
          "Recipient account became unavailable during claim.",
          409,
          "RECIPIENT_CREDIT_FAILED"
        );
      }
    } catch (creditErr) {
      // Explicit rollback if running without a MongoDB multi-document transaction
      if (!session) {
        await CashGift.updateOne(
          { _id: gift._id, claimedRecipientIds: recipient._id },
          {
            $inc: {
              successfulClaimsCount: -1,
              remainingRecipients: 1,
              amountClaimed: -claimAmount,
              remainingBudget: claimAmount,
            },
            $pull: {
              claimedRecipientIds: recipient._id,
              claims: { claimReference },
            },
          }
        ).catch(() => {});
      }
      throw creditErr;
    }

    const recipientBalanceAfter = roundMoney(creditedRecipient.walletBalance);
    const recipientBalanceBefore = roundMoney(recipientBalanceAfter - claimAmount);

    const creditLedger = await postCredit({
      userId: recipient._id,
      amount: claimAmount,
      openingBalance: recipientBalanceBefore,
      closingBalance: recipientBalanceAfter,
      service: "CASH_GIFT",
      reference: lockedGift.reference,
      idempotencyKey: `cashgift:link:claim:${lockedGift.reference}:${recipientIdStr}`,
      relatedUser: lockedGift.senderId,
      narration: `ServicePay Cash Gift (${lockedGift.occasion}) claimed from ${lockedGift.senderName}`,
      metadata: {
        giftId: String(lockedGift._id),
        claimReference,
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
          reference: recipientTxReference(lockedGift.reference, recipient._id),
          customerId: recipient._id,
          branchId: recipient.branchId || null,
          serviceType: "CASH_GIFT",
          provider: "SERVICEPAY_WALLET",
          amount: claimAmount,
          status: "SUCCESSFUL",
          providerResponse: {
            direction: "RECEIVED",
            deliveryMode: "LINK",
            giftId: String(lockedGift._id),
            giftReference: lockedGift.reference,
            claimReference,
            occasion: lockedGift.occasion,
            message: lockedGift.description || lockedGift.message || "",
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

    const topLevelUpdates = {
      "claims.$.recipientBalanceBefore": recipientBalanceBefore,
      "claims.$.recipientBalanceAfter": recipientBalanceAfter,
      "claims.$.recipientLedgerEntryId": creditLedger.entry._id,
      "claims.$.recipientTransactionId": recipientTx._id,
    };

    if (lockedGift.maxRecipients === 1) {
      topLevelUpdates.recipientId = recipient._id;
      topLevelUpdates.recipientName = recipient.fullName;
      topLevelUpdates.recipientPhone = recipientPhone;
      topLevelUpdates.claimedAt = now;
      topLevelUpdates.claimIdempotencyKey = effectiveClaimKey;
      topLevelUpdates.recipientBalanceBefore = recipientBalanceBefore;
      topLevelUpdates.recipientBalanceAfter = recipientBalanceAfter;
      topLevelUpdates.recipientLedgerEntryId = creditLedger.entry._id;
      topLevelUpdates.recipientTransactionId = recipientTx._id;
    }

    if (isNowCompleted) {
      topLevelUpdates.campaignStatus = "COMPLETED";
      topLevelUpdates.giftStatus = "CLAIMED";
      topLevelUpdates.status = "SUCCESS";
      topLevelUpdates.completedAt = now;
      topLevelUpdates.remainingBudget = 0;
      topLevelUpdates.remainingRecipients = 0;
    }

    const updatedGift = await CashGift.findOneAndUpdate(
      { _id: lockedGift._id, "claims.claimReference": claimReference },
      { $set: topLevelUpdates },
      opts
    );

    if (lockedGift.senderTransactionId) {
      await Transaction.updateOne(
        { _id: lockedGift.senderTransactionId },
        {
          $set: {
            ...(isNowCompleted ? { status: "SUCCESSFUL" } : {}),
            "providerResponse.giftStatus": isNowCompleted ? "CLAIMED" : "PENDING",
            "providerResponse.campaignStatus": isNowCompleted ? "COMPLETED" : "ACTIVE",
            "providerResponse.successfulClaimsCount": lockedGift.successfulClaimsCount,
            "providerResponse.remainingRecipients": Math.max(0, lockedGift.remainingRecipients),
            "providerResponse.amountClaimed": roundMoney(lockedGift.amountClaimed),
            "providerResponse.remainingBudget": Math.max(0, roundMoney(lockedGift.remainingBudget)),
            ...(lockedGift.maxRecipients === 1
              ? {
                  "providerResponse.recipientId": recipientIdStr,
                  "providerResponse.recipientName": recipient.fullName,
                  "providerResponse.recipientPhone": recipientPhone,
                  "providerResponse.claimedAt": now.toISOString(),
                }
              : {}),
          },
        },
        session ? { session } : undefined
      );
    }

    return {
      completedGift: updatedGift || lockedGift,
      recipientBalanceAfter,
      isNowCompleted,
    };
  };

  let completedGift;
  let recipientBalanceAfter;
  let isNowCompleted = false;
  let session = null;

  try {
    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      const r = await executeAtomicClaim(session);
      completedGift = r.completedGift;
      recipientBalanceAfter = r.recipientBalanceAfter;
      isNowCompleted = r.isNowCompleted;
    });
  } catch (txErr) {
    if (isTransactionUnsupportedError(txErr)) {
      const r = await executeAtomicClaim(null);
      completedGift = r.completedGift;
      recipientBalanceAfter = r.recipientBalanceAfter;
      isNowCompleted = r.isNowCompleted;
    } else {
      throw txErr;
    }
  } finally {
    if (session) await session.endSession().catch(() => {});
  }

  const amtText = Number(claimAmount || 0).toLocaleString("en-NG");
  const isBulk = Number(completedGift.maxRecipients || 1) > 1;

  // Notify sender on claim, recipient on claim, and sender again when campaign completes
  const notifTasks = [
    safeNotify(notifyFn, {
      userId: completedGift.senderId,
      title: "Cash Gift Claimed",
      message: isBulk
        ? `${recipient.fullName} claimed ₦${amtText} from your Cash Gift campaign (${completedGift.successfulClaimsCount}/${completedGift.maxRecipients} claimed).`
        : `${recipient.fullName} has claimed your ₦${amtText} ServicePay Gift Link (${completedGift.occasion}).`,
      type: "CASH_GIFT",
      category: "TRANSACTION",
      action: "CASH_GIFT",
      referenceType: "CASH_GIFT",
      referenceId: completedGift._id,
      reference: completedGift.reference,
      relatedStatus: "SUCCESS",
      dedupeKey: `CASH_GIFT:LINK_CLAIMED:SENDER:${completedGift.reference}:${recipientIdStr}`,
      metadata: {
        giftId: String(completedGift._id),
        reference: completedGift.reference,
        claimReference,
        direction: "SENT",
        campaignStatus: isNowCompleted ? "COMPLETED" : "ACTIVE",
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
      dedupeKey: `CASH_GIFT:LINK_CLAIMED:RECIPIENT:${completedGift.reference}:${recipientIdStr}`,
      metadata: {
        giftId: String(completedGift._id),
        reference: completedGift.reference,
        claimReference,
        direction: "RECEIVED",
        giftStatus: "CLAIMED",
      },
    }),
  ];

  if (isNowCompleted && isBulk) {
    const totalText = Number(completedGift.totalBudget || completedGift.amount || 0).toLocaleString("en-NG");
    notifTasks.push(
      safeNotify(notifyFn, {
        userId: completedGift.senderId,
        title: "Cash Gift Campaign Completed!",
        message: `All ${completedGift.maxRecipients} recipients have claimed your ₦${totalText} Cash Gift campaign (${completedGift.reference}).`,
        type: "CASH_GIFT",
        category: "TRANSACTION",
        action: "CASH_GIFT",
        referenceType: "CASH_GIFT",
        referenceId: completedGift._id,
        reference: completedGift.reference,
        relatedStatus: "SUCCESS",
        dedupeKey: `CASH_GIFT:CAMPAIGN_COMPLETED:SENDER:${completedGift.reference}`,
        metadata: {
          giftId: String(completedGift._id),
          reference: completedGift.reference,
          direction: "SENT",
          campaignStatus: "COMPLETED",
        },
      })
    );
  }

  const [senderNotif, recipientNotif] = await Promise.all(notifTasks);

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
    action: isNowCompleted && isBulk ? "GIFT_CAMPAIGN_COMPLETED" : "GIFT_LINK_CLAIMED",
    actorId: recipient._id,
    actorRole: "CUSTOMER",
    targetId: String(completedGift._id),
    reference: completedGift.reference,
    summary: `Cash Gift ${completedGift.reference} (₦${claimAmount}) claimed by ${recipient.fullName} (${completedGift.successfulClaimsCount}/${completedGift.maxRecipients}).`,
    metadata: {
      claimReference,
      amount: claimAmount,
      occasion: completedGift.occasion,
      recipientPhone,
      successfulClaimsCount: completedGift.successfulClaimsCount,
      maxRecipients: completedGift.maxRecipients,
      campaignStatus: isNowCompleted ? "COMPLETED" : "ACTIVE",
    },
  }).catch(() => {});

  return {
    duplicate: false,
    claimedAmount: claimAmount,
    claimReference,
    campaignCompleted: isNowCompleted,
    gift: formatGiftLinkDto(completedGift, recipient._id, { now }),
    recipientWalletBalance: recipientBalanceAfter,
  };
}

module.exports = {
  GIFT_LINK_STATUSES,
  CAMPAIGN_STATUSES,
  MAX_CAMPAIGN_RECIPIENTS,
  generateGiftToken,
  hashGiftToken,
  encryptGiftToken,
  decryptGiftToken,
  buildGiftUrl,
  buildShareText,
  normalizeCampaignMetrics,
  deriveCampaignStatus,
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
