const mongoose = require("mongoose");

const virtualAccountWebhookEventSchema = new mongoose.Schema(
  {
    provider: {
      type: String,
      enum: ["FINCRA", "PAYSTACK"],
      required: true,
      index: true,
    },
    eventKey: {
      type: String,
      required: true,
      trim: true,
    },
    paymentReference: {
      type: String,
      default: undefined,
      trim: true,
    },
    eventType: {
      type: String,
      default: null,
      trim: true,
    },
    accountNumber: {
      type: String,
      default: null,
      trim: true,
      index: true,
    },
    providerAccountId: {
      type: String,
      default: null,
      trim: true,
      index: true,
    },
    amount: {
      type: Number,
      default: 0,
    },
    fees: {
      type: Number,
      default: 0,
    },
    currency: {
      type: String,
      default: "NGN",
      trim: true,
    },
    status: {
      type: String,
      enum: [
        "RECEIVED",
        "PROCESSING",
        "VERIFIED",
        "PROCESSED",
        "FAILED",
        "IGNORED",
      ],
      default: "RECEIVED",
      index: true,
    },
    verificationStatus: {
      type: String,
      enum: ["UNVERIFIED", "VERIFIED", "MISMATCH", "FAILED"],
      default: "UNVERIFIED",
    },
    verifiedAt: {
      type: Date,
      default: null,
    },
    creditedUserId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    walletCreditedAmount: {
      type: Number,
      default: 0,
    },
    transactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Transaction",
      default: null,
    },
    failureReason: {
      type: String,
      default: null,
      trim: true,
    },
    payload: {
      type: mongoose.Schema.Types.Mixed,
      required: true,
    },
    receipt: {
      type: new mongoose.Schema(
        {
          rawPayload: { type: String, required: true },
          signature: { type: String, required: true },
          digest: { type: String, required: true },
          verifiedAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      select: false,
      default: undefined,
    },
    processedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

virtualAccountWebhookEventSchema.index(
  { provider: 1, eventKey: 1 },
  { name: "va_webhook_provider_eventKey_1", unique: true }
);

virtualAccountWebhookEventSchema.index(
  { provider: 1, paymentReference: 1 },
  {
    name: "va_webhook_provider_paymentRef_1",
    unique: true,
    partialFilterExpression: {
      paymentReference: { $type: "string", $gt: "" },
    },
  }
);

module.exports = mongoose.model(
  "VirtualAccountWebhookEvent",
  virtualAccountWebhookEventSchema
);
