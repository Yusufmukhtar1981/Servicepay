const mongoose = require("mongoose");

const deliveryOfficeSchema = new mongoose.Schema(
  {
    officeCode: {
      type: String,
      trim: true,
      uppercase: true,
      required: true,
      unique: true,
      index: true,
    },
    name: { type: String, trim: true, required: true, maxlength: 160 },
    address: { type: String, trim: true, required: true, maxlength: 400 },
    state: { type: String, trim: true, uppercase: true, required: true, index: true },
    lga: { type: String, trim: true, required: true, maxlength: 120 },
    geoLocation: {
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      landmark: { type: String, trim: true, default: "", maxlength: 200 },
    },
    contactPhone: { type: String, trim: true, required: true, maxlength: 32 },
    contactEmail: { type: String, trim: true, lowercase: true, default: "", maxlength: 160 },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    territory: {
      states: [{ type: String, trim: true, uppercase: true }],
      lgas: [{ type: String, trim: true }],
      allowInterstate: { type: Boolean, default: true },
    },
    managerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    managerHistory: [
      {
        managerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
        managerCode: { type: String, trim: true, default: "" },
        managerName: { type: String, trim: true, default: "" },
        assignedAt: { type: Date, default: Date.now },
        unassignedAt: { type: Date, default: null },
        reason: { type: String, trim: true, default: "" },
        changedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
      },
    ],
    status: {
      type: String,
      enum: ["ACTIVE", "INACTIVE"],
      default: "ACTIVE",
      index: true,
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

const deliveryExpenseSchema = new mongoose.Schema(
  {
    officeId: { type: mongoose.Schema.Types.ObjectId, ref: "DeliveryOffice", default: null, index: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    state: { type: String, trim: true, uppercase: true, default: "", index: true },
    category: {
      type: String,
      enum: ["FUEL", "MAINTENANCE", "PACKAGING", "OFFICE", "OTHER"],
      required: true,
      index: true,
    },
    amount: { type: Number, required: true, min: 0.01 },
    description: { type: String, trim: true, required: true, maxlength: 500 },
    reference: { type: String, trim: true, default: "", maxlength: 120 },
    evidenceUrl: { type: String, trim: true, default: "", maxlength: 1000 },
    riderId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    incurredAt: { type: Date, default: Date.now, index: true },
    status: {
      type: String,
      enum: ["RECORDED", "APPROVED", "VOIDED"],
      default: "RECORDED",
      index: true,
    },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    approvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

const deliveryCashReconciliationSchema = new mongoose.Schema(
  {
    officeId: { type: mongoose.Schema.Types.ObjectId, ref: "DeliveryOffice", default: null, index: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    state: { type: String, trim: true, uppercase: true, default: "", index: true },
    dateKey: { type: String, trim: true, required: true, index: true }, // YYYY-MM-DD
    expectedCash: { type: Number, default: 0, min: 0 },
    countedCash: { type: Number, required: true, min: 0 },
    variance: { type: Number, default: 0 },
    posTotal: { type: Number, default: 0, min: 0 },
    bankTransferTotal: { type: Number, default: 0, min: 0 },
    walletTotal: { type: Number, default: 0, min: 0 },
    expensesTotal: { type: Number, default: 0, min: 0 },
    notes: { type: String, trim: true, default: "", maxlength: 1000 },
    status: {
      type: String,
      enum: ["SUBMITTED", "VERIFIED"],
      default: "SUBMITTED",
      index: true,
    },
    reconciledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    reconciledAt: { type: Date, default: Date.now },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    verifiedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
deliveryCashReconciliationSchema.index({ dateKey: 1, officeId: 1, branchId: 1, state: 1 });

const deliveryComplaintSchema = new mongoose.Schema(
  {
    complaintNumber: { type: String, trim: true, required: true, unique: true, index: true },
    deliveryId: { type: mongoose.Schema.Types.ObjectId, ref: "Delivery", default: null, index: true },
    trackingNumber: { type: String, trim: true, uppercase: true, default: "", index: true },
    officeId: { type: mongoose.Schema.Types.ObjectId, ref: "DeliveryOffice", default: null, index: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    state: { type: String, trim: true, uppercase: true, default: "", index: true },
    customerName: { type: String, trim: true, required: true, maxlength: 160 },
    customerPhone: { type: String, trim: true, required: true, maxlength: 32 },
    category: {
      type: String,
      enum: ["DELAY", "MISSING_PARCEL", "DAMAGED_PARCEL", "RIDER_BEHAVIOR", "PAYMENT_DISPUTE", "OTHER"],
      default: "OTHER",
      index: true,
    },
    priority: {
      type: String,
      enum: ["LOW", "MEDIUM", "HIGH", "URGENT"],
      default: "MEDIUM",
      index: true,
    },
    status: {
      type: String,
      enum: ["OPEN", "IN_REVIEW", "ESCALATED", "RESOLVED", "CLOSED"],
      default: "OPEN",
      index: true,
    },
    description: { type: String, trim: true, required: true, maxlength: 2000 },
    resolutionNote: { type: String, trim: true, default: "", maxlength: 2000 },
    escalatedToHeadOffice: { type: Boolean, default: false, index: true },
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    resolvedAt: { type: Date, default: null },
    timeline: [
      {
        status: { type: String, trim: true, required: true },
        note: { type: String, trim: true, default: "" },
        actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true }
);

const deliveryAuditLogSchema = new mongoose.Schema(
  {
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    actorRole: { type: String, trim: true, required: true },
    action: { type: String, trim: true, required: true, index: true },
    entityType: { type: String, trim: true, required: true, index: true },
    entityId: { type: String, trim: true, default: "" },
    officeId: { type: mongoose.Schema.Types.ObjectId, ref: "DeliveryOffice", default: null, index: true },
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: "Branch", default: null, index: true },
    state: { type: String, trim: true, uppercase: true, default: "", index: true },
    summary: { type: String, trim: true, required: true, maxlength: 500 },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);
deliveryAuditLogSchema.index({ createdAt: -1 });

module.exports = {
  DeliveryOffice:
    mongoose.models.DeliveryOffice ||
    mongoose.model("DeliveryOffice", deliveryOfficeSchema),
  DeliveryExpense:
    mongoose.models.DeliveryExpense ||
    mongoose.model("DeliveryExpense", deliveryExpenseSchema),
  DeliveryCashReconciliation:
    mongoose.models.DeliveryCashReconciliation ||
    mongoose.model("DeliveryCashReconciliation", deliveryCashReconciliationSchema),
  DeliveryComplaint:
    mongoose.models.DeliveryComplaint ||
    mongoose.model("DeliveryComplaint", deliveryComplaintSchema),
  DeliveryAuditLog:
    mongoose.models.DeliveryAuditLog ||
    mongoose.model("DeliveryAuditLog", deliveryAuditLogSchema),
};
