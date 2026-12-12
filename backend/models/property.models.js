const mongoose = require("mongoose");

const PROPERTY_CATEGORIES = [
  "RENT_HOUSE",
  "BUY_HOUSE",
  "BUY_LAND",
  "COMMERCIAL",
  "SHORT_LET",
];

const PROPERTY_TRANSACTION_TYPES = ["RENT", "SALE"];

const PROPERTY_STATUSES = [
  "DRAFT",
  "PENDING_APPROVAL",
  "APPROVED",
  "REJECTED",
  "AVAILABLE",
  "RENTED",
  "SOLD",
  "SUSPENDED",
];

const AVAILABILITY_STATUSES = ["AVAILABLE", "RENTED", "SOLD", "UNAVAILABLE"];
const VERIFICATION_STATUSES = ["PENDING", "APPROVED", "REJECTED"];
const FURNISHING_STATUSES = [
  "UNFURNISHED",
  "SEMI_FURNISHED",
  "FURNISHED",
  "NOT_APPLICABLE",
];
const PAYMENT_TERMS = [
  "ANNUAL",
  "MONTHLY",
  "DAILY",
  "OUTRIGHT",
  "INSTALLMENT",
  "NEGOTIABLE",
];
const KYC_ID_TYPES = [
  "NIN",
  "CAC",
  "Voter Card",
  "Driver's License",
  "International Passport",
];

const propertyAgentSchema = new mongoose.Schema(
  {
    agentCode: {
      type: String,
      trim: true,
      default: "",
      maxlength: 32,
      index: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      unique: true,
      index: true,
    },
    accountType: {
      type: String,
      enum: ["AGENT", "OWNER"],
      default: "AGENT",
      index: true,
    },
    fullName: { type: String, required: true, trim: true, maxlength: 140 },
    businessName: { type: String, trim: true, default: "", maxlength: 160 },
    phone: { type: String, required: true, trim: true, maxlength: 30 },
    whatsappNumber: { type: String, trim: true, default: "", maxlength: 30 },
    email: { type: String, trim: true, lowercase: true, default: "", maxlength: 160 },
    officeAddress: { type: String, trim: true, default: "", maxlength: 260 },
    profilePhotoUrl: { type: String, trim: true, default: "", maxlength: 600 },
    publicContactApproved: { type: Boolean, default: true },
    publicListingEnabled: { type: Boolean, default: false, index: true },
    kycStatus: {
      type: String,
      enum: ["UNVERIFIED", "PENDING", "VERIFIED", "REJECTED"],
      default: "PENDING",
      index: true,
    },
    kycIdType: { type: String, trim: true, default: "", maxlength: 60 },
    kycIdNumber: { type: String, trim: true, default: "", maxlength: 80 },
    kycDocumentUrl: { type: String, trim: true, default: "", maxlength: 600 },
    verificationBadge: { type: Boolean, default: false, index: true },
    status: {
      type: String,
      enum: ["ACTIVE", "SUSPENDED"],
      default: "ACTIVE",
      index: true,
    },
    rejectionReason: { type: String, trim: true, default: "", maxlength: 400 },
    suspensionReason: { type: String, trim: true, default: "", maxlength: 400 },
    verifiedAt: { type: Date, default: null },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    subscriptionPlan: {
      type: String,
      enum: ["FREE", "PREMIUM"],
      default: "FREE",
      index: true,
    },
    subscriptionStatus: {
      type: String,
      enum: ["NONE", "ACTIVE", "EXPIRING_SOON", "EXPIRED", "CANCELLED"],
      default: "NONE",
      index: true,
    },
    subscriptionStartedAt: { type: Date, default: null },
    subscriptionExpiresAt: { type: Date, default: null, index: true },
    subscriptionCancelledAt: { type: Date, default: null },
  },
  { timestamps: true }
);

const propertyImageSchema = new mongoose.Schema(
  {
    url: { type: String, required: true, trim: true, maxlength: 600 },
    publicId: { type: String, trim: true, default: "", maxlength: 260 },
    width: { type: Number, default: 0 },
    height: { type: Number, default: 0 },
    bytes: { type: Number, default: 0 },
    format: { type: String, trim: true, default: "", maxlength: 20 },
  },
  { _id: false }
);

const propertySchema = new mongoose.Schema(
  {
    propertyCode: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    ownerUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    agentProfile: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PropertyAgent",
      required: true,
      index: true,
    },
    title: { type: String, required: true, trim: true, maxlength: 180 },
    description: { type: String, required: true, trim: true, maxlength: 5000 },
    category: {
      type: String,
      enum: PROPERTY_CATEGORIES,
      required: true,
      index: true,
    },
    transactionType: {
      type: String,
      enum: PROPERTY_TRANSACTION_TYPES,
      required: true,
      index: true,
    },
    state: { type: String, required: true, trim: true, maxlength: 80, index: true },
    city: { type: String, required: true, trim: true, maxlength: 100, index: true },
    lga: { type: String, trim: true, default: "", maxlength: 100, index: true },
    neighborhood: { type: String, trim: true, default: "", maxlength: 120, index: true },
    address: { type: String, required: true, trim: true, maxlength: 260 },
    gps: {
      lat: { type: Number, default: null },
      lng: { type: Number, default: null },
    },
    price: { type: Number, required: true, min: 0, index: true },
    paymentTerms: {
      type: String,
      enum: PAYMENT_TERMS,
      default: "ANNUAL",
    },
    bedrooms: { type: Number, default: 0, min: 0, max: 50, index: true },
    bathrooms: { type: Number, default: 0, min: 0, max: 50, index: true },
    furnishingStatus: {
      type: String,
      enum: FURNISHING_STATUSES,
      default: "UNFURNISHED",
      index: true,
    },
    features: { type: [String], default: [] },
    images: { type: [propertyImageSchema], default: [] },
    videoUrl: { type: String, trim: true, default: "", maxlength: 600 },
    videoPublicId: { type: String, trim: true, default: "", maxlength: 260 },
    status: {
      type: String,
      enum: PROPERTY_STATUSES,
      default: "PENDING_APPROVAL",
      index: true,
    },
    availabilityStatus: {
      type: String,
      enum: AVAILABILITY_STATUSES,
      default: "AVAILABLE",
      index: true,
    },
    verificationStatus: {
      type: String,
      enum: VERIFICATION_STATUSES,
      default: "PENDING",
      index: true,
    },
    rejectionReason: { type: String, trim: true, default: "", maxlength: 400 },
    suspensionReason: { type: String, trim: true, default: "", maxlength: 400 },
    basicListingPaid: { type: Boolean, default: false, index: true },
    basicListingPaymentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PropertyListingPayment",
      default: null,
    },
    basicFeeWaivedByPremium: { type: Boolean, default: false },
    isFeatured: { type: Boolean, default: false, index: true },
    featuredPendingApproval: { type: Boolean, default: false, index: true },
    featuredDurationDays: { type: Number, default: 14, min: 1, max: 365 },
    featuredStartedAt: { type: Date, default: null },
    featuredUntil: { type: Date, default: null, index: true },
    isPremiumAgentListing: { type: Boolean, default: false, index: true },
    isPromotional: { type: Boolean, default: false, index: true },
    promotionalUntil: { type: Date, default: null },
    listingExpiresAt: { type: Date, default: null },
    viewsCount: { type: Number, default: 0, min: 0 },
    inquiriesCount: { type: Number, default: 0, min: 0 },
    favoritesCount: { type: Number, default: 0, min: 0 },
    reportsCount: { type: Number, default: 0, min: 0 },
    approvedAt: { type: Date, default: null },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

propertySchema.index({
  verificationStatus: 1,
  status: 1,
  availabilityStatus: 1,
  isFeatured: -1,
  createdAt: -1,
});
propertySchema.index({ state: 1, city: 1, category: 1, price: 1 });
propertySchema.index({ ownerUser: 1, createdAt: -1 });

const propertyInquirySchema = new mongoose.Schema(
  {
    property: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Property",
      required: true,
      index: true,
    },
    agentUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    senderUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    senderDisplayName: { type: String, required: true, trim: true, maxlength: 120 },
    senderContactPhone: { type: String, trim: true, default: "", maxlength: 30 },
    message: { type: String, required: true, trim: true, maxlength: 1500 },
    channel: {
      type: String,
      enum: ["IN_APP", "WHATSAPP", "CALL"],
      default: "IN_APP",
    },
    status: {
      type: String,
      enum: ["NEW", "READ", "REPLIED", "ARCHIVED"],
      default: "NEW",
      index: true,
    },
    agentReply: { type: String, trim: true, default: "", maxlength: 1500 },
    repliedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

propertyInquirySchema.index({ agentUser: 1, createdAt: -1 });

const propertyFavoriteSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    property: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Property",
      required: true,
      index: true,
    },
  },
  { timestamps: true }
);

propertyFavoriteSchema.index({ user: 1, property: 1 }, { unique: true });

const propertyReportSchema = new mongoose.Schema(
  {
    property: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Property",
      required: true,
      index: true,
    },
    reporterUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    reason: {
      type: String,
      enum: [
        "FRAUD_SCAM",
        "FAKE_PHOTOS",
        "WRONG_PRICE",
        "UNAVAILABLE",
        "DUPLICATE",
        "ABUSE",
        "OTHER",
      ],
      required: true,
    },
    details: { type: String, trim: true, default: "", maxlength: 1500 },
    status: {
      type: String,
      enum: ["OPEN", "UNDER_REVIEW", "RESOLVED", "DISMISSED"],
      default: "OPEN",
      index: true,
    },
    adminNotes: { type: String, trim: true, default: "", maxlength: 1000 },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

propertyReportSchema.index({ status: 1, createdAt: -1 });

const propertyListingPaymentSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true, trim: true },
    idempotencyKey: { type: String, required: true, unique: true, trim: true },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    agentProfile: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PropertyAgent",
      default: null,
    },
    accountType: {
      type: String,
      enum: ["AGENT", "OWNER"],
      default: "AGENT",
      index: true,
    },
    property: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Property",
      default: null,
      index: true,
    },
    paymentType: {
      type: String,
      enum: [
        "BASIC_LISTING",
        "FEATURED_LISTING",
        "AGENT_SUBSCRIPTION",
        "PROMOTIONAL_AD",
      ],
      required: true,
      index: true,
    },
    planType: { type: String, trim: true, default: "" },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: "NGN" },
    paymentMethod: { type: String, enum: ["WALLET"], default: "WALLET" },
    status: {
      type: String,
      enum: ["SUCCESSFUL", "FAILED"],
      default: "SUCCESSFUL",
      index: true,
    },
    subscriptionStatus: {
      type: String,
      enum: ["ONE_TIME", "PENDING_APPROVAL", "ACTIVE", "EXPIRING_SOON", "EXPIRED", "CANCELLED"],
      default: "ONE_TIME",
      index: true,
    },
    durationDays: { type: Number, default: 30, min: 1 },
    startsAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null, index: true },
    verifiedServerSide: { type: Boolean, default: true },
    walletId: { type: String, trim: true, default: "" },
    walletBalanceBefore: { type: Number, default: null },
    walletBalanceAfter: { type: Number, default: null },
    walletTransactionRef: { type: String, trim: true, default: "" },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

propertyListingPaymentSchema.index({ status: 1, createdAt: -1 });

const propertyPricingConfigSchema = new mongoose.Schema(
  {
    configKey: { type: String, required: true, unique: true, default: "DEFAULT" },
    pricingVersion: { type: Number, default: 2 },
    paidListingsEnabled: { type: Boolean, default: true },
    basicListingFee: { type: Number, default: 500, min: 0 },
    basicListingDurationDays: { type: Number, default: 30, min: 1, max: 365 },
    featuredListingFee: { type: Number, default: 1000, min: 0 },
    featuredListingDurationDays: { type: Number, default: 14, min: 1, max: 365 },
    premiumSubscriptionFee: { type: Number, default: 5000, min: 0 },
    premiumSubscriptionDurationDays: { type: Number, default: 30, min: 1, max: 365 },
    promotionalListingFee: { type: Number, default: 0, min: 0 },
    promotionalListingDurationDays: { type: Number, default: 14, min: 1, max: 365 },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    updatedByEmail: { type: String, trim: true, default: "" },
  },
  { timestamps: true }
);

const PropertyAgent =
  mongoose.models.PropertyAgent ||
  mongoose.model("PropertyAgent", propertyAgentSchema, "property_agents");
const Property =
  mongoose.models.Property ||
  mongoose.model("Property", propertySchema, "properties");
const PropertyInquiry =
  mongoose.models.PropertyInquiry ||
  mongoose.model("PropertyInquiry", propertyInquirySchema, "property_inquiries");
const PropertyFavorite =
  mongoose.models.PropertyFavorite ||
  mongoose.model("PropertyFavorite", propertyFavoriteSchema, "property_favorites");
const PropertyReport =
  mongoose.models.PropertyReport ||
  mongoose.model("PropertyReport", propertyReportSchema, "property_reports");
const PropertyListingPayment =
  mongoose.models.PropertyListingPayment ||
  mongoose.model(
    "PropertyListingPayment",
    propertyListingPaymentSchema,
    "property_listing_payments"
  );
const PropertyPricingConfig =
  mongoose.models.PropertyPricingConfig ||
  mongoose.model(
    "PropertyPricingConfig",
    propertyPricingConfigSchema,
    "property_pricing_configs"
  );

module.exports = {
  PROPERTY_CATEGORIES,
  PROPERTY_TRANSACTION_TYPES,
  PROPERTY_STATUSES,
  AVAILABILITY_STATUSES,
  VERIFICATION_STATUSES,
  FURNISHING_STATUSES,
  PAYMENT_TERMS,
  KYC_ID_TYPES,
  PropertyAgent,
  Property,
  PropertyInquiry,
  PropertyFavorite,
  PropertyReport,
  PropertyListingPayment,
  PropertyPricingConfig,
};
