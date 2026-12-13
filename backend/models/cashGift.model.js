const mongoose = require("mongoose");

const CASH_GIFT_OCCASIONS = [
  "Birthday",
  "Congratulations",
  "Wedding",
  "Thank You",
  "Eid Mubarak",
  "Just Because",
];

const CASH_GIFT_STATUSES = [
  "PENDING",
  "SUCCESS",
  "FAILED",
  "REVERSED",
];

const GIFT_LINK_DELIVERY_MODES = ["DIRECT", "LINK"];

const GIFT_LINK_STATUSES = [
  "PENDING",
  "CLAIMED",
  "EXPIRED",
  "CANCELLED",
  "REFUNDED",
];

const CAMPAIGN_STATUSES = [
  "ACTIVE",
  "COMPLETED",
  "EXPIRED",
  "CANCELLED",
];

const cashGiftClaimSchema = new mongoose.Schema(
  {
    claimReference: {
      type: String,
      required: true,
      trim: true,
    },
    recipientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    recipientName: {
      type: String,
      required: true,
      trim: true,
    },
    recipientPhone: {
      type: String,
      required: true,
      trim: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
    },
    claimIdempotencyKey: {
      type: String,
      trim: true,
      default: "",
    },
    recipientBalanceBefore: { type: Number, default: null },
    recipientBalanceAfter: { type: Number, default: null },
    recipientLedgerEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "LedgerEntry",
      default: null,
    },
    recipientTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },
    claimedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: true }
);

const cashGiftSchema = new mongoose.Schema(
  {
    reference: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    deliveryMode: {
      type: String,
      enum: GIFT_LINK_DELIVERY_MODES,
      default: "DIRECT",
      index: true,
    },
    giftTokenHash: {
      type: String,
      trim: true,
      default: undefined,
    },
    giftTokenEncrypted: {
      type: String,
      default: "",
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
    },
    claimIdempotencyKey: {
      type: String,
      trim: true,
      default: "",
    },
    senderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    senderName: {
      type: String,
      required: true,
      trim: true,
    },
    senderPhone: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    recipientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    recipientName: {
      type: String,
      trim: true,
      default: "",
    },
    recipientPhone: {
      type: String,
      trim: true,
      default: "",
      index: true,
    },
    intendedRecipientPhone: {
      type: String,
      trim: true,
      default: "",
      index: true,
    },
    intendedRecipientName: {
      type: String,
      trim: true,
      default: "",
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
    },
    totalBudget: {
      type: Number,
      default: null,
      min: 1,
    },
    amountPerPerson: {
      type: Number,
      default: null,
      min: 1,
    },
    maxRecipients: {
      type: Number,
      default: 1,
      min: 1,
      max: 500,
    },
    amountClaimed: {
      type: Number,
      default: 0,
      min: 0,
    },
    remainingBudget: {
      type: Number,
      default: null,
      min: 0,
    },
    successfulClaimsCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    remainingRecipients: {
      type: Number,
      default: null,
      min: 0,
    },
    refundedAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    campaignStatus: {
      type: String,
      enum: CAMPAIGN_STATUSES,
      default: undefined,
      index: true,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },
    claimedRecipientIds: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: "User",
      default: [],
    },
    claims: {
      type: [cashGiftClaimSchema],
      default: [],
    },
    currency: {
      type: String,
      default: "NGN",
      trim: true,
    },
    occasion: {
      type: String,
      enum: CASH_GIFT_OCCASIONS,
      required: true,
      index: true,
    },
    message: {
      type: String,
      trim: true,
      maxlength: 300,
      default: "",
    },
    status: {
      type: String,
      enum: CASH_GIFT_STATUSES,
      default: "PENDING",
      index: true,
    },
    giftStatus: {
      type: String,
      enum: GIFT_LINK_STATUSES,
      default: "PENDING",
      index: true,
    },
    failureReason: {
      type: String,
      trim: true,
      default: "",
    },
    refundReason: {
      type: String,
      trim: true,
      default: "",
    },
    senderBalanceBefore: { type: Number, default: null },
    senderBalanceAfter: { type: Number, default: null },
    recipientBalanceBefore: { type: Number, default: null },
    recipientBalanceAfter: { type: Number, default: null },
    senderTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },
    recipientTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },
    senderLedgerEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "LedgerEntry",
      default: null,
    },
    recipientLedgerEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "LedgerEntry",
      default: null,
    },
    reversalLedgerEntryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "LedgerEntry",
      default: null,
    },
    senderNotificationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Notification",
      default: null,
    },
    recipientNotificationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Notification",
      default: null,
    },
    claimOtpChallenge: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    expiresAt: { type: Date, default: null, index: true },
    claimedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    expiredAt: { type: Date, default: null },
    refundedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    reversedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

cashGiftSchema.index({ senderId: 1, idempotencyKey: 1 }, { unique: true });
cashGiftSchema.index({ giftTokenHash: 1 }, { unique: true, sparse: true });
cashGiftSchema.index({ createdAt: -1, status: 1 });
cashGiftSchema.index({ deliveryMode: 1, giftStatus: 1, createdAt: -1 });
cashGiftSchema.index({ deliveryMode: 1, campaignStatus: 1, expiresAt: 1 });
cashGiftSchema.index({ claimedRecipientIds: 1, createdAt: -1 });
cashGiftSchema.index({ recipientId: 1, createdAt: -1 });
cashGiftSchema.index({ senderId: 1, createdAt: -1 });

const cashGiftConfigSchema = new mongoose.Schema(
  {
    singletonKey: {
      type: String,
      default: "DEFAULT",
      unique: true,
    },
    enabled: {
      type: Boolean,
      default: true,
    },
    giftLinkEnabled: {
      type: Boolean,
      default: true,
    },
    defaultLinkExpiryDays: {
      type: Number,
      default: 7,
      min: 1,
      max: 30,
    },
    minAmount: {
      type: Number,
      default: 100,
      min: 1,
    },
    maxAmount: {
      type: Number,
      default: 500000,
      min: 100,
    },
    disabledMessage: {
      type: String,
      trim: true,
      maxlength: 240,
      default: "ServicePay Cash Gift is currently unavailable. Please try again later.",
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
  },
  { timestamps: true }
);

const cashGiftAuditLogSchema = new mongoose.Schema(
  {
    action: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    actorRole: {
      type: String,
      trim: true,
      default: "",
    },
    targetId: {
      type: String,
      trim: true,
      default: "",
    },
    reference: {
      type: String,
      trim: true,
      default: "",
    },
    summary: {
      type: String,
      trim: true,
      default: "",
    },
    metadata: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  { timestamps: true }
);

cashGiftAuditLogSchema.index({ createdAt: -1 });

const CashGift =
  mongoose.models.CashGift || mongoose.model("CashGift", cashGiftSchema);
const CashGiftConfig =
  mongoose.models.CashGiftConfig ||
  mongoose.model("CashGiftConfig", cashGiftConfigSchema);
const CashGiftAuditLog =
  mongoose.models.CashGiftAuditLog ||
  mongoose.model("CashGiftAuditLog", cashGiftAuditLogSchema);

module.exports = {
  CASH_GIFT_OCCASIONS,
  CASH_GIFT_STATUSES,
  GIFT_LINK_DELIVERY_MODES,
  GIFT_LINK_STATUSES,
  CAMPAIGN_STATUSES,
  CashGift,
  CashGiftConfig,
  CashGiftAuditLog,
};
