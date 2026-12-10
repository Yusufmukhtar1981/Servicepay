"use strict";

const mongoose = require("mongoose");

const territoryAssignmentSchema = new mongoose.Schema(
  {
    staffId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    staffRole: {
      type: String,
      enum: ["ZONAL_MANAGER", "STATE_MANAGER", "AGENT"],
      required: true,
      index: true,
    },
    zone: { type: String, trim: true, default: null, index: true },
    state: { type: String, trim: true, default: null, index: true },
    lga: { type: String, trim: true, default: null, index: true },
    territoryKey: { type: String, trim: true, required: true, index: true },
    exclusive: { type: Boolean, default: true },
    status: {
      type: String,
      enum: ["ACTIVE", "ENDED", "TRANSFERRED"],
      default: "ACTIVE",
      index: true,
    },
    effectiveDate: { type: Date, required: true, default: Date.now },
    endedAt: { type: Date, default: null },
    reason: { type: String, trim: true, maxlength: 500, default: "" },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    endedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true, collection: "workforce_territory_assignments" }
);

territoryAssignmentSchema.index({ territoryKey: 1, staffRole: 1, status: 1 });
territoryAssignmentSchema.index({ staffId: 1, status: 1, effectiveDate: -1 });

const salaryConfigSchema = new mongoose.Schema(
  {
    scope: { type: String, enum: ["ROLE_DEFAULT", "STAFF_OVERRIDE"], required: true, index: true },
    role: {
      type: String,
      enum: ["ZONAL_MANAGER", "STATE_MANAGER", "AGENT"],
      required: true,
      index: true,
    },
    staffId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    monthlyBaseSalary: { type: Number, default: 0, min: 0 },
    targetPeriod: { type: String, enum: ["DAILY", "WEEKLY", "MONTHLY"], default: "MONTHLY" },
    targets: {
      customerAcquisition: { type: Number, default: 50, min: 0 },
      activeCustomers: { type: Number, default: 30, min: 0 },
      transactionCount: { type: Number, default: 200, min: 0 },
      transactionVolume: { type: Number, default: 500000, min: 0 },
    },
    kpiWeights: {
      customerAcquisition: { type: Number, default: 25, min: 0, max: 100 },
      activeCustomers: { type: Number, default: 25, min: 0, max: 100 },
      transactionCount: { type: Number, default: 25, min: 0, max: 100 },
      transactionVolume: { type: Number, default: 25, min: 0, max: 100 },
    },
    performanceBonusPool: { type: Number, default: 0, min: 0 },
    maxPayableBonus: { type: Number, default: 0, min: 0 },
    commissionRatePct: { type: Number, default: 0, min: 0, max: 100 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true, collection: "workforce_salary_configs" }
);

salaryConfigSchema.index({ scope: 1, role: 1, staffId: 1 }, { unique: true });

const adjustmentSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ["BONUS_ADDITION", "PENALTY", "CORRECTION"], required: true },
    amount: { type: Number, required: true }, // positive adds to payable, negative deducts
    reason: { type: String, required: true, trim: true, maxlength: 500 },
    addedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    addedByName: { type: String, trim: true, default: "" },
    addedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const payrollRecordSchema = new mongoose.Schema(
  {
    staffId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    staffName: { type: String, trim: true, default: "" },
    staffCode: { type: String, trim: true, default: "" },
    staffRole: { type: String, enum: ["ZONAL_MANAGER", "STATE_MANAGER", "AGENT"], required: true, index: true },
    periodMonth: { type: String, required: true, trim: true, index: true }, // YYYY-MM
    territorySnapshot: {
      zone: { type: String, default: null },
      state: { type: String, default: null },
      lga: { type: String, default: null },
    },
    metricsSnapshot: {
      customerRegistrations: { type: Number, default: 0 },
      activeCustomers: { type: Number, default: 0 },
      successfulTransactions: { type: Number, default: 0 },
      transactionVolume: { type: Number, default: 0 },
      revenueGenerated: { type: Number, default: 0 },
      performanceScore: { type: Number, default: 0 },
    },
    baseSalary: { type: Number, required: true, min: 0 },
    calculatedBonus: { type: Number, default: 0, min: 0 },
    approvedBonus: { type: Number, default: 0, min: 0 },
    approvedCommission: { type: Number, default: 0, min: 0 },
    authorizedAdjustmentsTotal: { type: Number, default: 0 },
    adjustments: { type: [adjustmentSchema], default: [] },
    finalPayable: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ["DRAFT", "PENDING_APPROVAL", "APPROVED", "REJECTED", "PAID"],
      default: "PENDING_APPROVAL",
      index: true,
    },
    rejectionReason: { type: String, trim: true, default: "" },
    paymentReference: { type: String, trim: true, default: "" },
    generatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    approvedAt: { type: Date, default: null },
    paidBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    paidAt: { type: Date, default: null },
  },
  { timestamps: true, collection: "workforce_payroll_records" }
);

payrollRecordSchema.index({ staffId: 1, periodMonth: 1 }, { unique: true });

const WorkforceTerritoryAssignment =
  mongoose.models.WorkforceTerritoryAssignment ||
  mongoose.model("WorkforceTerritoryAssignment", territoryAssignmentSchema);

const WorkforceSalaryConfig =
  mongoose.models.WorkforceSalaryConfig ||
  mongoose.model("WorkforceSalaryConfig", salaryConfigSchema);

const WorkforcePayrollRecord =
  mongoose.models.WorkforcePayrollRecord ||
  mongoose.model("WorkforcePayrollRecord", payrollRecordSchema);

module.exports = {
  WorkforceTerritoryAssignment,
  WorkforceSalaryConfig,
  WorkforcePayrollRecord,
};
