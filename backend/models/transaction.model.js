const mongoose = require("mongoose");

const transactionSchema =
  new mongoose.Schema(
    {
      reference: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        index: true,
      },

      customerId: {
        type:
          mongoose.Schema.Types
            .ObjectId,
        ref: "User",
        required: true,
        index: true,
      },
      branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null, index: true },

      agentId: {
        type:
          mongoose.Schema.Types
            .ObjectId,
        ref: "User",
        default: null,
      },

      stateManagerId: {
        type:
          mongoose.Schema.Types
            .ObjectId,
        ref: "User",
        default: null,
      },

      zonalManagerId: {
        type:
          mongoose.Schema.Types
            .ObjectId,
        ref: "User",
        default: null,
      },
      // Present on new records, including transactions made by customers
      // without a manager. Older records lack this timestamp and retain the
      // legacy reporting fallback only until their custody is reconciled.
      hierarchyCapturedAt: { type: Date },

      serviceType: {
        type: String,
        enum: [
          "AIRTIME",
          "DATA",
          "CABLE",
          "ELECTRICITY",
          "EXAM_PIN",
          "WALLET_FUNDING",
          "TRANSFER",
          "BANK_TRANSFER",
          "DELIVERY",
          "ID_VERIFICATION",
          "AMANA",
          "EMPOWERMENT_FUNDING",
          "EMPOWERMENT_DISBURSEMENT",
          "MARKETPLACE",
          "REFERRAL_BONUS",
          "REFERRAL_BONUS_REVERSAL",
           "SOLAR_DEPOSIT",
           "SOLAR_INSTALLMENT",
           "PHONE_FINANCING_DEPOSIT",
           "PHONE_FINANCING_INSTALLMENT",
           "PHONE_FINANCING_REFUND",
           "PROTECTED_DEAL",
           "INTERSTATE_LOGISTICS",
          "REFUND",
           "EDUPAY",
           "CASH_GIFT",
        ],
        required: true,
        index: true,
      },

      provider: {
        type: String,
        trim: true,
        default: null,
      },

      // Optional provider evidence; old transactions remain valid without these fields.
      providerReference: { type: String, trim: true, default: "" },
      providerRequestId: { type: String, trim: true, default: "" },
      providerStatus: { type: String, default: "UNKNOWN" },
      // Optional server-side performance telemetry for Admin Transaction Performance analytics.
      processingMetrics: {
        startedAt: { type: Date, default: null },
        completedAt: { type: Date, default: null },
        backendDurationMs: { type: Number, default: null },
        dbDurationMs: { type: Number, default: null },
        providerDurationMs: { type: Number, default: null },
        totalDurationMs: { type: Number, default: null },
      },
      // DATA purchase admission and provider dispatch are separately durable.
      // These optional fields are intentionally absent on legacy transactions.
      idempotencyKey: { type: String, trim: true, default: undefined },
      dispatchStatus: {
        type: String,
        enum: ["READY", "CLAIMED", "SENDING", "UNKNOWN", "SUCCEEDED", "FAILED", "REFUNDED"],
        default: null,
      },
      dispatchClaimedAt: { type: Date, default: null },
      dispatchStartedAt: { type: Date, default: null },
      debitLedgerEntryId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "LedgerEntry",
        default: null,
      },
      reversalLedgerEntryId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "LedgerEntry",
        default: null,
      },

      phone: {
        type: String,
        trim: true,
        default: null,
      },

      amount: {
        type: Number,
        required: true,
        min: 0,
      },

      agentCommission: {
        type: Number,
        default: 0,
        min: 0,
      },

      stateManagerCommission: {
        type: Number,
        default: 0,
        min: 0,
      },

      zonalManagerCommission: {
        type: Number,
        default: 0,
        min: 0,
      },

      servicepayProfit: {
        type: Number,
        default: 0,
        min: 0,
      },

      status: {
        type: String,
        enum: [
          "PENDING",
          "SUCCESSFUL",
          "FAILED",
          "REFUNDED",
        ],
        default: "PENDING",
        index: true,
      },

      providerResponse: {
        type:
          mongoose.Schema.Types.Mixed,
        default: null,
      },
      // Campaign tracking excludes successful records that were later
      // reversed. These references are optional for legacy transactions.
      reversalReference: { type: String, default: "" },
      reversalTransactionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Transaction",
        default: null,
      },
      reversedTransactionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Transaction",
        default: null,
      },
    },
    {
      timestamps: true,
    }
  );

transactionSchema.index({
  customerId: 1,
  createdAt: -1,
});
transactionSchema.index(
  { customerId: 1, serviceType: 1, idempotencyKey: 1 },
  {
    unique: true,
    name: "uniq_customer_service_idempotency_key",
    partialFilterExpression: {
      idempotencyKey: { $type: "string" },
    },
  },
);
// Historical manager reports use these snapshot keys after a reporting-line
// change; without them a zonal overview can scan the whole transaction ledger.
transactionSchema.index({ zonalManagerId: 1, hierarchyCapturedAt: 1, createdAt: -1 });
transactionSchema.index({ stateManagerId: 1, hierarchyCapturedAt: 1, createdAt: -1 });
transactionSchema.index({ agentId: 1, hierarchyCapturedAt: 1, createdAt: -1 });
transactionSchema.index({ branchId: 1, createdAt: -1 });
transactionSchema.index({ createdAt: -1 });

transactionSchema.index({
  serviceType: 1,
  status: 1,
  createdAt: -1,
});

transactionSchema.index({ status: 1, createdAt: 1 });
// Global campaign reports constrain status/service/date before grouping by
// customer; keep the date window before the grouping key in this index.
transactionSchema.index({
  status: 1,
  serviceType: 1,
  createdAt: 1,
  customerId: 1,
  _id: 1,
});

// Campaign progress always scopes by customer, successful status, service
// type, and the eligibility window. Keep the existing indexes intact.
transactionSchema.index({
  customerId: 1,
  status: 1,
  serviceType: 1,
  createdAt: 1,
});

transactionSchema.index({
  provider: 1,
  createdAt: -1,
});

transactionSchema.index({
  amount: 1,
  createdAt: -1,
});

/*
 * Reward money movements are terminal financial records. They may be
 * created once, but they must never be changed or deleted afterward. DATA
 * and other ordinary transactions retain their existing mutation behavior.
 */
const IMMUTABLE_REWARD_SERVICES = new Set([
  "REFERRAL_BONUS",
  "REFERRAL_BONUS_REVERSAL",
]);
const immutableRewardError = () =>
  new Error("Referral reward transactions are immutable and cannot be modified or deleted.");
const serviceFromUpdate = (update = {}) =>
  update?.serviceType || update?.$set?.serviceType || update?.$setOnInsert?.serviceType;

const guardRewardMutation = async function () {
  const query = this.getQuery?.() || {};
  const update = this.getUpdate?.() || {};
  if (IMMUTABLE_REWARD_SERVICES.has(String(query.serviceType || "").toUpperCase())) {
    throw immutableRewardError();
  }
  if (IMMUTABLE_REWARD_SERVICES.has(String(serviceFromUpdate(update) || "").toUpperCase())) {
    throw immutableRewardError();
  }
  const model = this.model || this;
  const hasImmutableReward = await model.exists({
    $and: [
      query,
      { serviceType: { $in: [...IMMUTABLE_REWARD_SERVICES] } },
    ],
  });
  if (hasImmutableReward) {
    throw immutableRewardError();
  }
};

transactionSchema.pre("save", async function () {
  if (!this.isNew && IMMUTABLE_REWARD_SERVICES.has(String(this.serviceType || "").toUpperCase())) {
    throw immutableRewardError();
  }
  if (!this.isNew) return;
  if (this.reversedTransactionId) {
    const original = await this.constructor.findById(this.reversedTransactionId)
      .select("agentId stateManagerId zonalManagerId hierarchyCapturedAt")
      .session(this.$session())
      .lean();
    if (!original) {
      throw new Error("Cannot capture hierarchy for a reversal without its original transaction.");
    }
    this.agentId = original.agentId || null;
    this.stateManagerId = original.stateManagerId || null;
    this.zonalManagerId = original.zonalManagerId || null;
    if (original.hierarchyCapturedAt) this.hierarchyCapturedAt = new Date();
    return;
  }
  const User = require("./user.model");
  const captureToken = new mongoose.Types.ObjectId().toString();
  const session = this.$session();
  const customer = await User.findOneAndUpdate({
    _id: this.customerId,
  }, {
    $inc: { hierarchyVersion: 1 },
    $addToSet: { hierarchyCapturePending: captureToken },
  }, {
    returnDocument: "after",
    ...(session ? { session } : {}),
    timestamps: false,
  })
    .select("agentId stateManagerId zonalManagerId")
    .lean();
  if (!customer) throw new Error("Cannot capture hierarchy for a missing transaction customer.");
  this.$locals.hierarchyCaptureToken = captureToken;
  this.agentId = customer.agentId || null;
  this.stateManagerId = customer.stateManagerId || null;
  this.zonalManagerId = customer.zonalManagerId || null;
  this.hierarchyCapturedAt = new Date();
});
const releaseHierarchyCapture = async (transaction) => {
  const token = transaction?.$locals?.hierarchyCaptureToken;
  if (!token) return;
  const User = require("./user.model");
  const session = transaction.$session();
  await User.updateOne(
    { _id: transaction.customerId },
    { $pull: { hierarchyCapturePending: token } },
    { ...(session ? { session } : {}), timestamps: false },
  );
  delete transaction.$locals.hierarchyCaptureToken;
};

transactionSchema.post("save", async function () {
  try {
    await releaseHierarchyCapture(this);
  } catch (error) {
    console.error("Unable to release hierarchy snapshot fence:", error.message);
  }
});

transactionSchema.post("save", function (error, transaction, next) {
  releaseHierarchyCapture(transaction)
    .catch((releaseError) => {
      console.error("Unable to release hierarchy snapshot fence:", releaseError.message);
    })
    .finally(() => next(error));
});
["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace",
  "deleteOne", "deleteMany", "findOneAndDelete"].forEach((operation) => {
  transactionSchema.pre(operation, { document: false, query: true }, guardRewardMutation);
});
transactionSchema.pre("deleteOne", { document: true, query: false }, function () {
  if (IMMUTABLE_REWARD_SERVICES.has(String(this.serviceType || "").toUpperCase())) {
    throw immutableRewardError();
  }
});
transactionSchema.pre("bulkWrite", async function (operations = []) {
  for (const operation of operations) {
    const payload = operation?.updateOne || operation?.updateMany || operation?.deleteOne || operation?.deleteMany || {};
    const serviceType =
      payload.filter?.serviceType ||
      payload.update?.serviceType ||
      payload.update?.$set?.serviceType ||
      payload.update?.$setOnInsert?.serviceType;
    if (IMMUTABLE_REWARD_SERVICES.has(String(serviceType || "").toUpperCase())) {
      throw immutableRewardError();
    }
    if (payload.filter) {
      const hasImmutableReward = await this.findOne({
        $and: [
          payload.filter,
          { serviceType: { $in: [...IMMUTABLE_REWARD_SERVICES] } },
        ],
      }).select("_id").lean();
      if (hasImmutableReward) throw immutableRewardError();
    }
  }
});

transactionSchema.plugin(require("../services/referralEvents.plugin"), { type: "TRANSACTION" });

const Transaction =
  mongoose.model(
    "Transaction",
    transactionSchema
  );

module.exports = Transaction;