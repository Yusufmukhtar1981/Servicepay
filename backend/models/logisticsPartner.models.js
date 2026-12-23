const mongoose = require("mongoose");
const {
  PROHIBITED_ITEMS_DECLARATION_SCHEMA,
  PROHIBITED_ITEMS_REJECTION_SCHEMA,
} = require("../services/prohibitedItemsCompliance.service");
const { Schema } = mongoose;

const PARTNER_ROLES = [
  "LOGISTICS_PARTNER_OWNER",
  "LOGISTICS_PARTNER_ADMIN",
  "LOGISTICS_PARTNER_MANAGER",
  "LOGISTICS_PARTNER_BRANCH_MANAGER",
  "LOGISTICS_PARTNER_STAFF",
  "LOGISTICS_PARTNER_ACCOUNTANT",
  "LOGISTICS_PARTNER_RIDER",
];

const PARTNER_PERMISSIONS = [
  "CREATE_ORDERS",
  "EDIT_ORDERS",
  "ASSIGN_RIDERS",
  "CANCEL_ORDERS",
  "CONFIRM_PAYMENTS",
  "VIEW_FINANCIAL_REPORTS",
  "MANAGE_EXPENSES",
  "CREATE_RIDERS",
  "CREATE_BRANCHES",
  "PRINT_RECEIPTS",
  "EXPORT_REPORTS",
  "MANAGE_CUSTOMERS",
  "MANAGE_COMPANY_SETTINGS",
];

const ORDER_STATUSES = [
  "ORDER_CREATED",
  "AWAITING_PICKUP",
  "RIDER_ASSIGNED",
  "PACKAGE_PICKED_UP",
  "IN_TRANSIT",
  "ARRIVED_AT_DESTINATION_OFFICE",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
  "FAILED_DELIVERY",
  "RETURNED",
  "CANCELLED",
];

const DELIVERY_TYPES = [
  "STANDARD_DELIVERY",
  "EXPRESS_DELIVERY",
  "SAME_DAY_DELIVERY",
  "INTERSTATE_DELIVERY",
  "SCHEDULED_DELIVERY",
  "OFFICE_PICKUP",
  "DOOR_TO_DOOR_DELIVERY",
];

const ORDER_SOURCES = [
  "ONLINE",
  "WALK_IN",
  "PHONE_CALL",
  "WHATSAPP",
  "STAFF_CREATED",
  "PARTNER_WEBSITE",
];

const PAYMENT_METHODS = ["CASH", "BANK_TRANSFER", "POS", "CASH_ON_DELIVERY", "UNPAID", "PART_PAYMENT"];
const PAYMENT_STATUSES = ["UNPAID", "PART_PAYMENT", "PAID", "COD_PENDING", "COD_COLLECTED"];

// 0. Global Platform Settings & Feature Flags (publicOnboardingEnabled = false, interstateNetworkEnabled = false by default)
const LogisticsPartnerPlatformSettingsSchema = new Schema(
  {
    key: { type: String, unique: true, default: "DEFAULT" },
    publicOnboardingEnabled: { type: Boolean, default: false },
    interstateNetworkEnabled: { type: Boolean, default: false },
    defaultBillingModel: {
      type: String,
      enum: ["PAY_PER_DELIVERY", "MONTHLY_SUBSCRIPTION", "PERCENTAGE_FEE", "FREE_TRIAL", "CUSTOM_ENTERPRISE"],
      default: "PAY_PER_DELIVERY",
    },
    defaultPlatformFeeNgn: { type: Number, default: 50, min: 0 },
    defaultPercentageFee: { type: Number, default: 0, min: 0, max: 100 },
    defaultMonthlySubscriptionNgn: { type: Number, default: 0, min: 0 },
    defaultFreeTrialDays: { type: Number, default: 30, min: 0 },
    restrictNewOrdersWhenCreditsLow: { type: Boolean, default: true },
    lowCreditAlertThresholdNgn: { type: Number, default: 1000, min: 0 },
    partnershipAgreementVersion: { type: String, default: "v1.0-draft-legal-review" },
    partnershipAgreementTemplate: {
      type: String,
      default:
        "SERVICEPAY LOGISTICS PARTNER NETWORK AGREEMENT (TEMPLATE FOR LEGAL REVIEW): ServicePay provides multi-tenant logistics software infrastructure ('Your Business. Our Technology.'). Each independent logistics partner remains solely responsible for its delivery operations, regulatory licences (including CAC and applicable Nigerian courier/postal authorizations), riders, parcels, customer agreements, and tax compliance. Partnership with ServicePay does not grant any government or regulatory courier licence.",
    },
    privacyNoticeTemplate: {
      type: String,
      default:
        "SERVICEPAY LOGISTICS PARTNER PRIVACY NOTICE (TEMPLATE FOR LEGAL REVIEW): Partner customer records are isolated per partner tenant. Public tracking displays only non-sensitive milestone status and masks private phone numbers, full addresses, and financial amounts.",
    },
    requiredComplianceDocuments: {
      type: [String],
      default: ["CAC_CERTIFICATE", "COURIER_OR_LOGISTICS_LICENCE", "OWNER_GOVERNMENT_ID"],
    },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true, collection: "lpn_platform_settings" }
);

// 1. LogisticsPartner (Tenant Root)
const LogisticsPartnerSchema = new Schema(
  {
    partnerId: { type: String, required: true, unique: true, uppercase: true, trim: true }, // e.g. SP-LPN-000101
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    companyName: { type: String, required: true, trim: true },
    companyLogoUrl: { type: String, default: "", trim: true },
    companyDescription: { type: String, default: "", trim: true },
    cacRegistrationNumber: { type: String, default: "", trim: true },
    courierLicenceDetails: { type: String, default: "", trim: true },
    ownerIdentificationInfo: { type: String, default: "", trim: true },
    registrationDocuments: [
      {
        docType: { type: String, default: "BUSINESS_DOC" },
        fileName: { type: String, default: "" },
        mimeType: { type: String, default: "" },
        url: { type: String, default: "" },
        dataBase64: { type: String, default: "" },
        uploadedAt: { type: Date, default: Date.now },
        verified: { type: Boolean, default: false },
      },
    ],
    ownerFullName: { type: String, required: true, trim: true },
    ownerPhone: { type: String, required: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    supportPhone: { type: String, default: "", trim: true },
    officeAddress: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true },
    lga: { type: String, required: true, trim: true },
    coverageAreas: { type: [String], default: [] },
    declaredBranchCount: { type: Number, default: 1, min: 1 },
    declaredRiderCount: { type: Number, default: 0, min: 0 },
    maxBranchesAllowed: { type: Number, default: 0, min: 0 }, // 0 = unlimited
    bankAccount: {
      bankName: { type: String, default: "" },
      accountNumber: { type: String, default: "" },
      accountName: { type: String, default: "" },
    },
    partnershipAgreementAccepted: { type: Boolean, default: false },
    partnershipAgreementAcceptedAt: { type: Date, default: null },
    partnershipAgreementVersion: { type: String, default: "" },
    privacyConsentAccepted: { type: Boolean, default: false },
    status: {
      type: String,
      enum: ["PENDING_REVIEW", "APPROVED", "ACTIVE", "SUSPENDED", "REJECTED", "DEACTIVATED"],
      default: "PENDING_REVIEW",
      index: true,
    },
    statusReason: { type: String, default: "" },
    approvalNotes: { type: String, default: "" },
    additionalInfoRequested: { type: Boolean, default: false },
    additionalInfoRequestNote: { type: String, default: "" },
    additionalInfoRequestedAt: { type: Date, default: null },
    onboardingSource: { type: String, enum: ["PUBLIC_APPLICATION", "HEAD_OFFICE_CREATED"], default: "PUBLIC_APPLICATION" },
    approvedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    approvedAt: { type: Date, default: null },
    podConfig: {
      requireOtp: { type: Boolean, default: false },
      requireSignature: { type: Boolean, default: false },
      requirePhoto: { type: Boolean, default: false },
      requireReceiverName: { type: Boolean, default: true },
      allowAuthorizedOverride: { type: Boolean, default: true },
    },
    interstateOptIn: { type: Boolean, default: false },
    serviceCreditBalance: { type: Number, default: 0 },
    outstandingPlatformFees: { type: Number, default: 0, min: 0 },
    trialStartsAt: { type: Date, default: null },
    trialEndsAt: { type: Date, default: null },
  },
  { timestamps: true, collection: "lpn_partners" }
);
LogisticsPartnerSchema.index({ state: 1, lga: 1, status: 1 });
LogisticsPartnerSchema.index({ email: 1 });

// 2. PartnerBranch
const PartnerBranchSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    branchCode: { type: String, required: true, uppercase: true, trim: true },
    branchName: { type: String, required: true, trim: true },
    address: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true },
    lga: { type: String, required: true, trim: true },
    managerMemberId: { type: Schema.Types.ObjectId, ref: "PartnerMembership", default: null },
    managerName: { type: String, default: "", trim: true },
    contactPhone: { type: String, default: "", trim: true },
    operatingHours: { type: String, default: "Mon–Sat, 8:00 AM – 6:00 PM" },
    deliveryCoverage: { type: [String], default: [] },
    status: { type: String, enum: ["ACTIVE", "INACTIVE", "SUSPENDED"], default: "ACTIVE" },
    isHeadquarters: { type: Boolean, default: false },
  },
  { timestamps: true, collection: "lpn_branches" }
);
PartnerBranchSchema.index({ partnerId: 1, branchCode: 1 }, { unique: true });

// 3. PartnerMembership (Partner Portal Staff & Owner Accounts)
const PartnerMembershipSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "PartnerBranch", default: null, index: true },
    fullName: { type: String, required: true, trim: true },
    loginIdentifier: { type: String, default: "", lowercase: true, trim: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    phone: { type: String, required: true, trim: true },
    passwordHash: { type: String, required: true },
    mustChangePassword: { type: Boolean, default: false },
    tempPasswordExpiresAt: { type: Date, default: null },
    passwordChangedAt: { type: Date, default: null },
    role: { type: String, enum: PARTNER_ROLES, required: true },
    permissions: { type: [String], default: [] },
    status: { type: String, enum: ["PENDING_ACTIVATION", "ACTIVE", "SUSPENDED", "INACTIVE"], default: "ACTIVE" },
    activationTokenHash: { type: String, default: "" },
    activationTokenExpiresAt: { type: Date, default: null },
    resetTokenHash: { type: String, default: "" },
    resetTokenExpiresAt: { type: Date, default: null },
    tokenVersion: { type: Number, default: 1 },
    lastLoginAt: { type: Date, default: null },
    createdByMemberId: { type: Schema.Types.ObjectId, default: null },
  },
  { timestamps: true, collection: "lpn_memberships" }
);
PartnerMembershipSchema.index({ partnerId: 1, email: 1 }, { unique: true });
PartnerMembershipSchema.index({ email: 1 });

// 4. PartnerRider
const PartnerRiderSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "PartnerBranch", default: null, index: true },
    membershipId: { type: Schema.Types.ObjectId, ref: "PartnerMembership", default: null },
    riderCode: { type: String, required: true, uppercase: true, trim: true },
    fullName: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    email: { type: String, default: "", lowercase: true, trim: true },
    photoUrl: { type: String, default: "" },
    idType: { type: String, default: "NIN" },
    idNumberMasked: { type: String, default: "" },
    emergencyContactName: { type: String, default: "" },
    emergencyContactPhone: { type: String, default: "" },
    vehicleType: { type: String, default: "MOTORCYCLE" },
    vehicleRegistrationNumber: { type: String, default: "" },
    operatingArea: { type: String, default: "" },
    employmentStatus: { type: String, enum: ["FULL_TIME", "PART_TIME", "CONTRACT"], default: "FULL_TIME" },
    status: { type: String, enum: ["AVAILABLE", "BUSY", "OFFLINE", "SUSPENDED", "INACTIVE"], default: "AVAILABLE", index: true },
    compensationModel: { type: String, enum: ["FIXED_SALARY", "PER_DELIVERY", "HYBRID"], default: "PER_DELIVERY" },
    compensationRateNgn: { type: Number, default: 0, min: 0 },
    lastKnownLocation: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
      updatedAt: { type: Date, default: null },
      authorizedForSharing: { type: Boolean, default: false },
    },
  },
  { timestamps: true, collection: "lpn_riders" }
);
PartnerRiderSchema.index({ partnerId: 1, riderCode: 1 }, { unique: true });

// 5. PartnerCustomer
const PartnerCustomerSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    fullName: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    email: { type: String, default: "", lowercase: true, trim: true },
    address: { type: String, default: "" },
    state: { type: String, default: "" },
    lga: { type: String, default: "" },
    totalOrders: { type: Number, default: 0, min: 0 },
    completedOrders: { type: Number, default: 0, min: 0 },
    outstandingBalance: { type: Number, default: 0, min: 0 },
    notes: { type: String, default: "" },
    marketingConsent: { type: Boolean, default: false },
  },
  { timestamps: true, collection: "lpn_customers" }
);
PartnerCustomerSchema.index({ partnerId: 1, phone: 1 }, { unique: true });

// 6. PartnerDeliveryOrder
const PartnerDeliveryOrderSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "PartnerBranch", default: null, index: true },
    trackingNumber: { type: String, required: true, unique: true, uppercase: true, trim: true },
    publicTrackingToken: { type: String, required: true },
    idempotencyKey: { type: String, required: true },
    clientDraftId: { type: String, default: "" },
    orderSource: { type: String, enum: ORDER_SOURCES, default: "WALK_IN" },
    deliveryType: { type: String, enum: DELIVERY_TYPES, default: "STANDARD_DELIVERY" },
    customerId: { type: Schema.Types.ObjectId, ref: "PartnerCustomer", default: null },
    senderName: { type: String, required: true, trim: true },
    senderPhone: { type: String, required: true, trim: true },
    senderAddress: { type: String, required: true, trim: true },
    receiverName: { type: String, required: true, trim: true },
    receiverPhone: { type: String, required: true, trim: true },
    receiverAddress: { type: String, required: true, trim: true },
    pickupState: { type: String, required: true, trim: true },
    pickupLga: { type: String, default: "", trim: true },
    destinationState: { type: String, required: true, trim: true },
    destinationLga: { type: String, default: "", trim: true },
    packageDescription: { type: String, required: true, trim: true },
    packageCategory: { type: String, default: "GENERAL" },
    packageWeightKg: { type: Number, default: 1, min: 0 },
    packageQuantity: { type: Number, default: 1, min: 1 },
    declaredValueNgn: { type: Number, default: 0, min: 0 },
    packagePhotoUrls: { type: [String], default: [] },
    deliveryInstructions: { type: String, default: "" },
    deliveryPrice: { type: Number, required: true, min: 0 },
    discount: { type: Number, default: 0, min: 0 },
    additionalCharges: { type: Number, default: 0, min: 0 },
    totalAmount: { type: Number, required: true, min: 0 },
    amountCollected: { type: Number, default: 0, min: 0 },
    outstandingAmount: { type: Number, default: 0, min: 0 },
    paymentMethod: { type: String, enum: PAYMENT_METHODS, default: "CASH" },
    paymentStatus: { type: String, enum: PAYMENT_STATUSES, default: "UNPAID" },
    codAmount: { type: Number, default: 0, min: 0 },
    codCollected: { type: Boolean, default: false },
    assignedRiderId: { type: Schema.Types.ObjectId, ref: "PartnerRider", default: null, index: true },
    assignedRiderName: { type: String, default: "" },
    status: { type: String, enum: ORDER_STATUSES, default: "ORDER_CREATED", index: true },
    statusReason: { type: String, default: "" },
    estimatedDeliveryDate: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    deliveryOtpHash: { type: String, default: "" },
    deliveryOtpHint: { type: String, default: "" },
    platformFeeCharged: { type: Boolean, default: false },
    platformFeeAmount: { type: Number, default: 0 },
    platformFeeId: { type: Schema.Types.ObjectId, ref: "PartnerPlatformFee", default: null },
    branchSnapshot: {
      branchName: { type: String, default: "" },
      branchAddress: { type: String, default: "" },
      branchManagerName: { type: String, default: "" },
    },
    createdByMemberId: { type: Schema.Types.ObjectId, default: null },
    createdByName: { type: String, default: "" },
    prohibitedItemsDeclaration: { type: PROHIBITED_ITEMS_DECLARATION_SCHEMA, default: undefined },
    prohibitedItemsRejection: { type: PROHIBITED_ITEMS_REJECTION_SCHEMA, default: undefined },
  },
  { timestamps: true, collection: "lpn_delivery_orders" }
);
PartnerDeliveryOrderSchema.index({ partnerId: 1, idempotencyKey: 1 }, { unique: true });
PartnerDeliveryOrderSchema.index({ partnerId: 1, createdAt: -1 });
PartnerDeliveryOrderSchema.index({ partnerId: 1, status: 1, createdAt: -1 });

// 7. PartnerDeliveryStatusHistory
const PartnerDeliveryStatusHistorySchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    orderId: { type: Schema.Types.ObjectId, ref: "PartnerDeliveryOrder", required: true, index: true },
    trackingNumber: { type: String, required: true, index: true },
    fromStatus: { type: String, default: "" },
    toStatus: { type: String, enum: ORDER_STATUSES, required: true },
    branchId: { type: Schema.Types.ObjectId, ref: "PartnerBranch", default: null },
    riderId: { type: Schema.Types.ObjectId, ref: "PartnerRider", default: null },
    actorMemberId: { type: Schema.Types.ObjectId, default: null },
    actorName: { type: String, default: "" },
    actorRole: { type: String, default: "" },
    reason: { type: String, default: "" },
    notes: { type: String, default: "" },
  },
  { timestamps: true, collection: "lpn_delivery_status_history" }
);

// 8. PartnerReceipt
const PartnerReceiptSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    orderId: { type: Schema.Types.ObjectId, ref: "PartnerDeliveryOrder", required: true, index: true },
    receiptNumber: { type: String, required: true, unique: true, uppercase: true },
    documentKind: { type: String, enum: ["RECEIPT", "ORDER_CONFIRMATION_INVOICE"], default: "ORDER_CONFIRMATION_INVOICE" },
    trackingNumber: { type: String, required: true },
    reprintCount: { type: Number, default: 0 },
    lastPrintedAt: { type: Date, default: null },
    snapshot: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, collection: "lpn_receipts" }
);

// 9. PartnerPricing
const PartnerPricingSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    ruleName: { type: String, required: true, trim: true },
    pricingType: {
      type: String,
      enum: ["FIXED", "DISTANCE_BASED", "WEIGHT_BASED", "STATE_TO_STATE", "LGA_TO_LGA"],
      default: "FIXED",
    },
    deliveryType: { type: String, enum: DELIVERY_TYPES, default: "STANDARD_DELIVERY" },
    originState: { type: String, default: "" },
    originLga: { type: String, default: "" },
    destinationState: { type: String, default: "" },
    destinationLga: { type: String, default: "" },
    basePriceNgn: { type: Number, required: true, min: 0 },
    perKmRateNgn: { type: Number, default: 0, min: 0 },
    perKgRateNgn: { type: Number, default: 0, min: 0 },
    expressSurchargeNgn: { type: Number, default: 0, min: 0 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true, collection: "lpn_pricing_rules" }
);

// 10. PartnerBillingConfiguration (Per-Partner Override)
const PartnerBillingConfigurationSchema = new Schema(
  {
    partnerId: { type: String, required: true, unique: true },
    billingModel: {
      type: String,
      enum: ["PAY_PER_DELIVERY", "MONTHLY_SUBSCRIPTION", "PERCENTAGE_FEE", "FREE_TRIAL", "CUSTOM_ENTERPRISE"],
      default: "PAY_PER_DELIVERY",
    },
    platformFeeNgn: { type: Number, default: 50, min: 0 },
    percentageFee: { type: Number, default: 0, min: 0, max: 100 },
    monthlySubscriptionNgn: { type: Number, default: 0, min: 0 },
    freeTrialDays: { type: Number, default: 30, min: 0 },
    restrictNewOrdersWhenCreditsLow: { type: Boolean, default: true },
    chargeOnCancelledOrFailed: { type: Boolean, default: false },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true, collection: "lpn_billing_configs" }
);

// 11. PartnerServiceCreditLedger (Prepaid non-transferable ServicePay platform credits)
const PartnerServiceCreditLedgerSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    reference: { type: String, required: true, unique: true },
    entryType: { type: String, enum: ["CREDIT_PURCHASE", "HEAD_OFFICE_ADJUSTMENT", "PLATFORM_FEE_DEDUCTION", "FEE_REVERSAL"], required: true },
    amountNgn: { type: Number, required: true }, // positive for credit, negative for deduction
    balanceAfterNgn: { type: Number, required: true },
    paymentChannel: { type: String, default: "HEAD_OFFICE_RECORDED" },
    externalPaymentRef: { type: String, default: "" },
    orderId: { type: Schema.Types.ObjectId, ref: "PartnerDeliveryOrder", default: null },
    notes: { type: String, default: "" },
    actorName: { type: String, default: "" },
  },
  { timestamps: true, collection: "lpn_service_credit_ledger" }
);
PartnerServiceCreditLedgerSchema.index({ partnerId: 1, createdAt: -1 });

// 12. PartnerPlatformFee (Unique per orderId — prevents duplicate charging!)
const PartnerPlatformFeeSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    orderId: { type: Schema.Types.ObjectId, ref: "PartnerDeliveryOrder", required: true, unique: true },
    billingReference: { type: String, required: true, unique: true },
    billingModel: { type: String, required: true },
    feeAmountNgn: { type: Number, required: true, min: 0 },
    waivedReason: { type: String, default: "" }, // e.g. FREE_TRIAL_ACTIVE
    status: { type: String, enum: ["DEDUCTED", "WAIVED_TRIAL", "OUTSTANDING", "REVERSED"], default: "DEDUCTED" },
    reversedAt: { type: Date, default: null },
    reversalReason: { type: String, default: "" },
  },
  { timestamps: true, collection: "lpn_platform_fees" }
);

// 13. PartnerPaymentRecord (Partner's direct customer payment collections — never debits ServicePay customer wallets)
const PartnerPaymentRecordSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "PartnerBranch", default: null },
    orderId: { type: Schema.Types.ObjectId, ref: "PartnerDeliveryOrder", required: true, index: true },
    trackingNumber: { type: String, required: true },
    amountNgn: { type: Number, required: true, min: 0 },
    paymentMethod: { type: String, enum: PAYMENT_METHODS, required: true },
    paymentReference: { type: String, default: "" },
    status: { type: String, enum: ["PENDING_CONFIRMATION", "CONFIRMED", "REVERSED"], default: "PENDING_CONFIRMATION" },
    confirmedByMemberId: { type: Schema.Types.ObjectId, default: null },
    confirmedByName: { type: String, default: "" },
    confirmedAt: { type: Date, default: null },
    notes: { type: String, default: "" },
  },
  { timestamps: true, collection: "lpn_payment_records" }
);

// 14. PartnerExpense
const PartnerExpenseSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    branchId: { type: Schema.Types.ObjectId, ref: "PartnerBranch", default: null },
    category: {
      type: String,
      enum: ["RIDER_COMPENSATION", "FUEL", "OFFICE", "MAINTENANCE", "OTHER"],
      default: "OTHER",
    },
    title: { type: String, required: true, trim: true },
    amountNgn: { type: Number, required: true, min: 0 },
    expenseDate: { type: Date, default: Date.now },
    supportingDocumentUrl: { type: String, default: "" },
    notes: { type: String, default: "" },
    recordedByMemberId: { type: Schema.Types.ObjectId, default: null },
    recordedByName: { type: String, default: "" },
  },
  { timestamps: true, collection: "lpn_expenses" }
);
PartnerExpenseSchema.index({ partnerId: 1, expenseDate: -1 });

// 15. PartnerProofOfDelivery
const PartnerProofOfDeliverySchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    orderId: { type: Schema.Types.ObjectId, ref: "PartnerDeliveryOrder", required: true, unique: true },
    trackingNumber: { type: String, required: true },
    receiverName: { type: String, required: true, trim: true },
    verificationMethod: { type: String, enum: ["OTP", "SIGNATURE", "PHOTO", "AUTHORIZED_OVERRIDE", "RECEIVER_CONFIRMATION"], required: true },
    otpVerified: { type: Boolean, default: false },
    signatureDataUrl: { type: String, default: "" },
    photoUrl: { type: String, default: "" },
    gpsLocation: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
    },
    overrideAuthorizedBy: { type: String, default: "" },
    overrideReason: { type: String, default: "" },
    notes: { type: String, default: "" },
    recordedByName: { type: String, default: "" },
    deliveredAt: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: "lpn_proof_of_delivery" }
);

// 16. PartnerComplaint
const PartnerComplaintSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    complaintReference: { type: String, required: true, unique: true, uppercase: true },
    orderId: { type: Schema.Types.ObjectId, ref: "PartnerDeliveryOrder", default: null },
    trackingNumber: { type: String, default: "" },
    customerName: { type: String, required: true, trim: true },
    customerPhone: { type: String, default: "" },
    category: {
      type: String,
      enum: ["MISSING_PACKAGE", "DELAYED_DELIVERY", "DAMAGED_PACKAGE", "PAYMENT_DISPUTE", "RIDER_COMPLAINT", "INCORRECT_DELIVERY", "OTHER"],
      default: "OTHER",
    },
    description: { type: String, required: true },
    evidenceUrls: { type: [String], default: [] },
    status: { type: String, enum: ["OPEN", "INVESTIGATING", "ESCALATED_TO_HEAD_OFFICE", "RESOLVED", "CLOSED"], default: "OPEN", index: true },
    assignedToName: { type: String, default: "" },
    resolutionNotes: { type: String, default: "" },
    resolvedAt: { type: Date, default: null },
    escalatedToHeadOffice: { type: Boolean, default: false },
    history: [
      {
        action: String,
        actorName: String,
        note: String,
        at: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: true, collection: "lpn_complaints" }
);

// 17. PartnerCollaboration (Optional Interstate Partner Network — disabled by default)
const PartnerCollaborationSchema = new Schema(
  {
    collaborationRef: { type: String, required: true, unique: true, uppercase: true },
    originPartnerId: { type: String, required: true, index: true },
    destinationPartnerId: { type: String, required: true, index: true },
    orderId: { type: Schema.Types.ObjectId, ref: "PartnerDeliveryOrder", required: true },
    trackingNumber: { type: String, required: true },
    originState: { type: String, required: true },
    destinationState: { type: String, required: true },
    originBranchId: { type: Schema.Types.ObjectId, ref: "PartnerBranch", default: null },
    destinationBranchId: { type: Schema.Types.ObjectId, ref: "PartnerBranch", default: null },
    destinationRiderId: { type: Schema.Types.ObjectId, ref: "PartnerRider", default: null },
    destinationRiderName: { type: String, default: "" },
    agreedServiceChargeNgn: { type: Number, default: 0, min: 0 },
    status: { type: String, enum: ["REQUESTED", "ACCEPTED", "REJECTED", "HANDED_OVER", "ARRIVED", "COMPLETED", "DISPUTED"], default: "REQUESTED" },
    handoverPhotoUrls: { type: [String], default: [] },
    handoverNotes: { type: String, default: "" },
    arrivedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    disputeResolution: { type: String, default: "" },
    chainOfCustody: [
      {
        stage: String,
        partnerId: String,
        actorName: String,
        note: String,
        at: { type: Date, default: Date.now },
      },
    ],
    disputeReason: { type: String, default: "" },
  },
  { timestamps: true, collection: "lpn_collaborations" }
);

// 18. PartnerNotification
const PartnerNotificationSchema = new Schema(
  {
    partnerId: { type: String, required: true, index: true },
    recipientMemberId: { type: Schema.Types.ObjectId, default: null },
    eventType: { type: String, required: true },
    title: { type: String, required: true },
    message: { type: String, required: true },
    channel: { type: String, enum: ["IN_APP", "EMAIL", "PUSH"], default: "IN_APP" },
    deliveryStatus: { type: String, enum: ["RECORDED", "QUEUED", "SENT", "FAILED"], default: "RECORDED" },
    read: { type: Boolean, default: false },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, collection: "lpn_notifications" }
);
PartnerNotificationSchema.index({ partnerId: 1, createdAt: -1 });

// 19. PartnerAuditLog
const PartnerAuditLogSchema = new Schema(
  {
    partnerId: { type: String, default: "HEAD_OFFICE", index: true },
    actorId: { type: Schema.Types.ObjectId, default: null },
    actorName: { type: String, default: "" },
    actorRole: { type: String, default: "" },
    action: { type: String, required: true, index: true },
    entityType: { type: String, default: "" },
    entityId: { type: String, default: "" },
    summary: { type: String, default: "" },
    before: { type: Schema.Types.Mixed, default: null },
    after: { type: Schema.Types.Mixed, default: null },
  },
  { timestamps: true, collection: "lpn_audit_logs" }
);
PartnerAuditLogSchema.index({ partnerId: 1, createdAt: -1 });

const m = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

module.exports = {
  PARTNER_ROLES,
  PARTNER_PERMISSIONS,
  ORDER_STATUSES,
  DELIVERY_TYPES,
  ORDER_SOURCES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  LogisticsPartnerPlatformSettings: m("LogisticsPartnerPlatformSettings", LogisticsPartnerPlatformSettingsSchema),
  LogisticsPartner: m("LogisticsPartner", LogisticsPartnerSchema),
  PartnerBranch: m("PartnerBranch", PartnerBranchSchema),
  PartnerMembership: m("PartnerMembership", PartnerMembershipSchema),
  PartnerRider: m("PartnerRider", PartnerRiderSchema),
  PartnerCustomer: m("PartnerCustomer", PartnerCustomerSchema),
  PartnerDeliveryOrder: m("PartnerDeliveryOrder", PartnerDeliveryOrderSchema),
  PartnerDeliveryStatusHistory: m("PartnerDeliveryStatusHistory", PartnerDeliveryStatusHistorySchema),
  PartnerReceipt: m("PartnerReceipt", PartnerReceiptSchema),
  PartnerPricing: m("PartnerPricing", PartnerPricingSchema),
  PartnerBillingConfiguration: m("PartnerBillingConfiguration", PartnerBillingConfigurationSchema),
  PartnerServiceCreditLedger: m("PartnerServiceCreditLedger", PartnerServiceCreditLedgerSchema),
  PartnerPlatformFee: m("PartnerPlatformFee", PartnerPlatformFeeSchema),
  PartnerPaymentRecord: m("PartnerPaymentRecord", PartnerPaymentRecordSchema),
  PartnerExpense: m("PartnerExpense", PartnerExpenseSchema),
  PartnerProofOfDelivery: m("PartnerProofOfDelivery", PartnerProofOfDeliverySchema),
  PartnerComplaint: m("PartnerComplaint", PartnerComplaintSchema),
  PartnerCollaboration: m("PartnerCollaboration", PartnerCollaborationSchema),
  PartnerNotification: m("PartnerNotification", PartnerNotificationSchema),
  PartnerAuditLog: m("PartnerAuditLog", PartnerAuditLogSchema),
};
