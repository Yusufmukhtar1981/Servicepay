const mongoose = require("mongoose");
const {
  PROHIBITED_ITEMS_DECLARATION_SCHEMA,
  PROHIBITED_ITEMS_REJECTION_SCHEMA,
} = require("../services/prohibitedItemsCompliance.service");

const deliverySchema =
  new mongoose.Schema(
    {
      customerId: {
        type:
          mongoose.Schema.Types.ObjectId,
        ref: "User",
        // Walk-in and offline orders are for people who may have no account.
        required: function () {
          return !this.counter && !["OFFLINE_OFFICE", "OFFLINE_PHONE", "OFFLINE_WALK_IN",
            "RIDER_WALK_IN", "RIDER_OFFLINE"].includes(this.orderSource);
        },
      },
      branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
      officeId: { type: mongoose.Schema.Types.ObjectId, ref: "DeliveryOffice", default: null, index: true },
      officeSnapshot: {
        type: new mongoose.Schema({
          officeId: { type: mongoose.Schema.Types.ObjectId, ref: "DeliveryOffice", default: null },
          officeCode: { type: String, trim: true, default: "" },
          name: { type: String, trim: true, default: "" },
          address: { type: String, trim: true, default: "" },
          state: { type: String, trim: true, default: "" },
          lga: { type: String, trim: true, default: "" },
          contactPhone: { type: String, trim: true, default: "" },
        }, { _id: false }),
        default: undefined,
      },
      responsibleManagerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
      managerSnapshot: {
        type: new mongoose.Schema({
          managerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
          managerCode: { type: String, trim: true, default: "" },
          fullName: { type: String, trim: true, default: "" },
        }, { _id: false }),
        default: undefined,
      },
      counter: { type: mongoose.Schema.Types.Mixed, default: undefined },
      orderType: { type: String, enum: ["LOCAL_DELIVERY"], default: "LOCAL_DELIVERY", immutable: true, index: true },
      assignmentHistory: [{
        riderId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        previousRiderId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        assignedAt: { type: Date, default: Date.now },
        action: { type: String, enum: ["ASSIGNED", "REASSIGNED", "UNASSIGNED"] },
      }],

      trackingNumber: {
        type: String,
        required: true,
        unique: true,
        index: true,
      },
      idempotencyKey: {
        type: String,
        trim: true,
        maxlength: 128,
        default: null,
        select: false,
      },
      idempotencyFingerprint: {
        type: String,
        select: false,
        default: null,
      },

      /*
       * Pickup state and destination state are
       * stored separately from the full addresses.
       *
       * They are nullable for backward compatibility
       * with deliveries created before State Coverage
       * was introduced.
       *
       * All new delivery requests will be required
       * to supply them in the controller.
       */
      pickupState: {
        type: String,
        uppercase: true,
        trim: true,
        default: null,
        index: true,
      },

      deliveryState: {
        type: String,
        uppercase: true,
        trim: true,
        default: null,
        index: true,
      },

      pickupAddress: {
        type: String,
        required: true,
        trim: true,
      },

      deliveryAddress: {
        type: String,
        required: true,
        trim: true,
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
      },

      receiverName: {
        type: String,
        required: true,
        trim: true,
      },

      receiverPhone: {
        type: String,
        required: true,
        trim: true,
      },

      packageName: {
        type: String,
        required: true,
        trim: true,
      },

      packageDescription: {
        type: String,
        default: "",
        trim: true,
      },

      packageWeight: {
        type: Number,
        default: 0,
        min: 0,
      },

      /*
       * Total amount charged for the delivery.
       */
      deliveryFee: {
        type: Number,
        default: 1500,
        min: 0,
      },

      pricingType: {
        type: String,
        enum: ["STANDARD", "CUSTOM"],
        default: "CUSTOM",
      },

      paymentStatus: {
        type: String,
        enum: [
          "UNPAID",
          "PAID",
          "REFUNDED",
        ],
        default: "UNPAID",
        index: true,
      },

      paidAt: {
        type: Date,
        default: null,
      },

      refundedAt: {
        type: Date,
        default: null,
      },

      /*
       * Commission can be calculated as:
       *
       * PERCENTAGE:
       * deliveryFee × riderCommissionValue / 100
       *
       * FIXED:
       * riderCommissionValue
       */
      riderCommissionType: {
        type: String,
        enum: [
          "PERCENTAGE",
          "FIXED",
        ],
        default: "PERCENTAGE",
      },

      riderCommissionValue: {
        type: Number,
        default: 80,
        min: 0,
      },

      /*
       * Older CUSTOM percentage deliveries intentionally retain the
       * historical 40% calculation. Set this only when an Admin explicitly
       * configures a percentage split for this delivery.
       */
      riderCommissionPercentageConfigured: {
        type: Boolean,
        default: false,
      },

      /*
       * Locked calculated amounts for this delivery.
       */
      riderCommissionAmount: {
        type: Number,
        default: 0,
        min: 0,
      },

      servicepayProfit: {
        type: Number,
        default: 0,
        min: 0,
      },

      commissionCalculatedAt: {
        type: Date,
        default: null,
      },

      riderCommissionStatus: {
        type: String,
        enum: [
          "PENDING",
          "CREDITED",
          "SETTLED",
          "CANCELLED",
        ],
        default: "PENDING",
        index: true,
      },

      /*
       * Prevents crediting the same delivery twice.
       */
      riderCommissionCredited: {
        type: Boolean,
        default: false,
        index: true,
      },

      riderCommissionCreditedAt: {
        type: Date,
        default: null,
      },

      riderCommissionSettledAt: {
        type: Date,
        default: null,
      },

      riderCommissionSettledBy: {
        type:
          mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },

      settlementReference: {
        type: String,
        default: "",
        trim: true,
      },

      status: {
        type: String,
        enum: [
          "PENDING",
          "ASSIGNED",
          "ACCEPTED",
          "PICKED_UP",
          "IN_TRANSIT",
          "DELIVERED",
          "CANCELLED",
          "FAILED",
          "RETURNED",
        ],
        default: "PENDING",
        index: true,
      },

      orderSource: {
        type: String,
        enum: [
          "ONLINE_APP",
          "OFFLINE_OFFICE",
          "OFFLINE_PHONE",
          "OFFLINE_WALK_IN",
          "RIDER_WALK_IN",
          "RIDER_OFFLINE",
        ],
        default: "ONLINE_APP",
        index: true,
      },
      createdByRiderId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
        index: true,
      },
      riderIdempotencyKey: {
        type: String,
        default: undefined,
        trim: true,
      },
      packageCategory: {
        type: String,
        default: "GENERAL",
        trim: true,
      },
      cashCollection: {
        collectedByRider: { type: Boolean, default: false },
        collectedAmount: { type: Number, default: 0, min: 0 },
        collectedAt: { type: Date, default: null },
        remittedToCompany: { type: Boolean, default: false },
        remittedAt: { type: Date, default: null },
        remittedByStaffId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          default: null,
        },
        verificationStatus: {
          type: String,
          enum: ["PENDING_VERIFICATION", "VERIFIED", "REJECTED"],
          default: undefined,
        },
        declaredMethod: { type: String, default: undefined },
        declaredReference: { type: String, default: undefined, trim: true },
        declaredAt: { type: Date, default: undefined },
        declaredByRiderId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined },
        rejectionReason: { type: String, default: undefined, trim: true },
      },
      // How the fee was agreed: standard tariff, surcharges or negotiation.
      priceBreakdown: { type: mongoose.Schema.Types.Mixed, default: undefined },
      // A Delivery Manager took this open order for an office.
      marketplaceClaim: {
        type: new mongoose.Schema({
          officeId: { type: mongoose.Schema.Types.ObjectId, ref: "DeliveryOffice" },
          managerId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
          claimedAt: Date,
        }, { _id: false }),
        default: undefined,
      },
      deliveryScope: {
        type: String,
        enum: ["INTRASTATE", "INTERSTATE"],
        default: "INTRASTATE",
        index: true,
      },
      serviceSpeed: {
        type: String,
        enum: ["STANDARD", "EXPRESS"],
        default: "STANDARD",
      },
      pickupLga: { type: String, default: "", trim: true },
      deliveryLga: { type: String, default: "", trim: true },
      packageQuantity: { type: Number, default: 1, min: 1 },
      parcelPhotoUrl: { type: String, default: "", trim: true },
      specialInstructions: { type: String, default: "", trim: true },
      paymentMethod: {
        type: String,
        enum: ["WALLET", "CASH", "POS", "BANK_TRANSFER"],
        default: "WALLET",
        index: true,
      },
      paymentReference: { type: String, default: "", trim: true },
      paymentConfirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      paymentConfirmedAt: { type: Date, default: null },
      scheduledFor: { type: Date, default: null },
      returnedAt: { type: Date, default: null },
      cancellationReason: { type: String, default: "", trim: true },
      failureReason: { type: String, default: "", trim: true },
      returnReason: { type: String, default: "", trim: true },
      proofOfDelivery: {
        type: new mongoose.Schema({
          method: { type: String, enum: ["NONE", "OTP", "SIGNATURE", "PHOTO"], default: "NONE" },
          otpCodeHash: { type: String, default: "", select: false },
          otpVerifiedAt: { type: Date, default: null },
          signatureName: { type: String, default: "", trim: true },
          signatureData: { type: String, default: "" },
          photoUrl: { type: String, default: "", trim: true },
          capturedAt: { type: Date, default: null },
          capturedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        }, { _id: false }),
        default: undefined,
      },
      statusHistory: [{
        status: { type: String, trim: true, required: true },
        note: { type: String, trim: true, default: "" },
        actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        actorRole: { type: String, trim: true, default: "" },
        at: { type: Date, default: Date.now },
      }],

      assignedRiderId: {
        type:
          mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
        index: true,
      },

      riderName: {
        type: String,
        default: "",
        trim: true,
      },

      riderPhone: {
        type: String,
        default: "",
        trim: true,
      },

      assignedBy: {
        type:
          mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },

      assignedAt: {
        type: Date,
        default: null,
      },

      assignmentEventId: {
        type: String,
        default: null,
        index: true,
      },

      riderAcceptedAt: {
        type: Date,
        default: null,
      },

      riderRejectedAt: {
        type: Date,
        default: null,
      },

      riderRejectionReason: {
        type: String,
        default: "",
        trim: true,
      },

      adminNote: {
        type: String,
        default: "",
        trim: true,
      },

      acceptedAt: {
        type: Date,
        default: null,
      },

      pickedUpAt: {
        type: Date,
        default: null,
      },

      inTransitAt: {
        type: Date,
        default: null,
      },

      deliveredAt: {
        type: Date,
        default: null,
      },

      cancelledAt: {
        type: Date,
        default: null,
      },

      failedAt: {
        type: Date,
        default: null,
      },

      prohibitedItemsDeclaration: {
        type: PROHIBITED_ITEMS_DECLARATION_SCHEMA,
        default: undefined,
      },

      prohibitedItemsRejection: {
        type: PROHIBITED_ITEMS_REJECTION_SCHEMA,
        default: undefined,
      },
    },
    {
      timestamps: true,
    }
  );

deliverySchema.index({ customerId: 1, status: 1, paymentStatus: 1, createdAt: 1 });

/*
 * Rider delivery lookup.
 */
deliverySchema.index({
  assignedRiderId: 1,
  status: 1,
  createdAt: -1,
});
deliverySchema.index(
  { customerId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      idempotencyKey: { $type: "string" },
    },
  }
);

deliverySchema.index(
  { createdByRiderId: 1, riderIdempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      riderIdempotencyKey: { $type: "string" },
    },
  }
);

/*
 * State delivery and coverage reporting.
 */
deliverySchema.index({
  pickupState: 1,
  deliveryState: 1,
  status: 1,
  createdAt: -1,
});

/*
 * Pickup-state delivery lookup.
 */
deliverySchema.index({
  pickupState: 1,
  createdAt: -1,
});

/*
 * Destination-state delivery lookup.
 */
deliverySchema.index({
  deliveryState: 1,
  createdAt: -1,
});

/*
 * Pending and credited commission lookup.
 */
deliverySchema.index({
  assignedRiderId: 1,
  riderCommissionStatus: 1,
  deliveredAt: -1,
});

/*
 * Head Office settlement lookup.
 */
deliverySchema.index({
  riderCommissionStatus: 1,
  riderCommissionCredited: 1,
  createdAt: -1,
});
deliverySchema.index({ createdAt: -1 });

/*
 * Calculate and lock Rider commission and
 * ServicePay profit for this delivery.
 */
deliverySchema.methods.calculateCommission =
  function () {
    if (!require("../config/commissionControl").isRoleEnabledSync("DELIVERY_RIDER")) return {
      riderCommissionAmount: Number(this.riderCommissionAmount || 0),
      servicepayProfit: Number(this.servicepayProfit || 0),
      disabled: true,
    };
    const deliveryFee = Number(
      this.deliveryFee || 0
    );

    const commissionValue = Number(
      this.riderCommissionValue || 0
    );

    let riderCommissionAmount = 0;

    if (this.pricingType === "STANDARD") {
      riderCommissionAmount =
        deliveryFee *
        this.constructor.STANDARD_RIDER_SHARE_RATE;
    } else if (
      this.riderCommissionType ===
      "FIXED"
    ) {
      riderCommissionAmount =
        commissionValue;
    } else if (this.riderCommissionPercentageConfigured === true) {
      riderCommissionAmount =
        deliveryFee * commissionValue / 100;
    } else {
      riderCommissionAmount = deliveryFee * 0.40;
    }

    /*
     * Rider commission must not exceed
     * the total delivery fee.
     */
    riderCommissionAmount = Math.min(
      riderCommissionAmount,
      deliveryFee
    );

    riderCommissionAmount = Math.max(
      riderCommissionAmount,
      0
    );

    this.riderCommissionAmount =
      Number(
        riderCommissionAmount.toFixed(2)
      );

    this.servicepayProfit =
      Number(
        (
          deliveryFee -
          this.riderCommissionAmount
        ).toFixed(2)
      );

    this.commissionCalculatedAt =
      new Date();

    return {
      deliveryFee,

      riderCommissionAmount:
        this.riderCommissionAmount,

      servicepayProfit:
        this.servicepayProfit,
    };
  };

deliverySchema.statics.STANDARD_DELIVERY_FEE = 1500;
deliverySchema.statics.STANDARD_RIDER_SHARE_RATE = 0.30;

deliverySchema.plugin(require("../services/referralEvents.plugin"), { type: "DELIVERY" });

module.exports = mongoose.model(
  "Delivery",
  deliverySchema
);