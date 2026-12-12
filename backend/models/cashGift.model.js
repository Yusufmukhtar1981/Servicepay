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

const cashGiftSchema = new mongoose.Schema(
  {
    reference: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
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
      required: true,
      index: true,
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
      index: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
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
    failureReason: {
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
    completedAt: { type: Date, default: null },
    reversedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

cashGiftSchema.index({ senderId: 1, idempotencyKey: 1 }, { unique: true });
cashGiftSchema.index({ createdAt: -1, status: 1 });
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
  CashGift,
  CashGiftConfig,
  CashGiftAuditLog,
};
