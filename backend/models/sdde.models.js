const mongoose = require("mongoose");

const NETWORKS = ["MTN", "AIRTEL", "GLO", "9MOBILE"];
const DATA_CATEGORIES = ["SME", "CORPORATE_GIFTING", "DIRECT_DATA", "OTHER"];
const PROVIDERS = [
  "SERVICEPAY_DIRECT_INVENTORY",
  "SERVICEPAY_DIRECT_DATA",
  "TELECOM_ABODE",
  "VTUGATE",
  "SIM_HOSTING",
  "DIRECT_TELCO_API",
  "WHOLESALE_SUPPLIER",
];
const SANDBOX_EXECUTION_ROUTES = [
  "SERVICEPAY_DIRECT_INVENTORY",
  "TELECOM_ABODE",
  "VTUGATE",
  "AUTO_ROUTING",
];
const ROUTING_STRATEGIES = [
  "PRIMARY_SECONDARY",
  "LOWEST_COST",
  "HEALTH_BASED",
  "INVENTORY_BASED",
  "MANUAL",
];

const providerConfigSubSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: false },
    sandboxEnabled: { type: Boolean, default: true },
    productionVerified: { type: Boolean, default: false },
    verifiedAt: { type: Date, default: null },
    baseUrl: { type: String, trim: true, default: "" },
    encryptedCredentials: { type: String, default: "" },
    webhookSecretHash: { type: String, default: "" },
    timeoutMs: { type: Number, default: 5000, min: 1000, max: 60000 },
    healthStatus: { type: String, enum: ["HEALTHY", "DEGRADED", "OFFLINE", "UNCONFIGURED"], default: "UNCONFIGURED" },
    lastHealthCheckAt: { type: Date, default: null },
    lastKnownBalance: { type: Number, default: null },
    avgLatencyMs: { type: Number, default: 0 },
    successCount: { type: Number, default: 0 },
    failureCount: { type: Number, default: 0 },
  },
  { _id: false }
);

const networkRoutingSubSchema = new mongoose.Schema(
  {
    primaryProvider: { type: String, enum: PROVIDERS, default: "TELECOM_ABODE" },
    secondaryProvider: { type: String, enum: [...PROVIDERS, ""], default: "VTUGATE" },
    strategy: { type: String, enum: ROUTING_STRATEGIES, default: "PRIMARY_SECONDARY" },
    manualProvider: { type: String, enum: [...PROVIDERS, ""], default: "" },
    autoFallbackOnDefinitiveFailure: { type: Boolean, default: false },
    enabled: { type: Boolean, default: true },
  },
  { _id: false }
);

const sddeSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, unique: true, default: "DEFAULT" },
    mode: { type: String, enum: ["SANDBOX", "PRODUCTION"], default: "SANDBOX" },
    productionEnabled: { type: Boolean, default: false },
    liveRoutingEnabled: { type: Boolean, default: false },
    emergencyKillSwitch: { type: Boolean, default: false },
    emergencyKillSwitchReason: { type: String, trim: true, default: "" },
    emergencyKillSwitchAt: { type: Date, default: null },
    resellerProductionEnabled: { type: Boolean, default: false },
    simHostingExecutionEnabled: { type: Boolean, default: false },
    sandboxExecutionRoute: {
      type: String,
      enum: SANDBOX_EXECUTION_ROUTES,
      default: "SERVICEPAY_DIRECT_INVENTORY",
    },
    defaultTimeoutMs: { type: Number, default: 5000, min: 1000, max: 60000 },
    providers: {
      SERVICEPAY_DIRECT_INVENTORY: { type: providerConfigSubSchema, default: () => ({ enabled: false, sandboxEnabled: true, healthStatus: "HEALTHY" }) },
      SERVICEPAY_DIRECT_DATA: { type: providerConfigSubSchema, default: () => ({ enabled: false, sandboxEnabled: true }) },
      TELECOM_ABODE: { type: providerConfigSubSchema, default: () => ({ enabled: true, sandboxEnabled: true, healthStatus: "HEALTHY" }) },
      VTUGATE: { type: providerConfigSubSchema, default: () => ({ enabled: true, sandboxEnabled: true, healthStatus: "HEALTHY" }) },
      SIM_HOSTING: { type: providerConfigSubSchema, default: () => ({ enabled: false, sandboxEnabled: false }) },
      DIRECT_TELCO_API: { type: providerConfigSubSchema, default: () => ({ enabled: false, sandboxEnabled: false }) },
      WHOLESALE_SUPPLIER: { type: providerConfigSubSchema, default: () => ({ enabled: false, sandboxEnabled: false }) },
    },
    networkRouting: {
      MTN: { type: networkRoutingSubSchema, default: () => ({}) },
      AIRTEL: { type: networkRoutingSubSchema, default: () => ({}) },
      GLO: { type: networkRoutingSubSchema, default: () => ({}) },
      "9MOBILE": { type: networkRoutingSubSchema, default: () => ({}) },
    },
    realLab: {
      emergencyStop: { type: Boolean, default: false },
      emergencyStopReason: { type: String, trim: true, default: "", maxlength: 300 },
      queueTimeoutMinutes: { type: Number, default: 30, min: 5, max: 240 },
      processingTimeoutMinutes: { type: Number, default: 30, min: 5, max: 120 },
      autoAssignEnabled: { type: Boolean, default: true },
      // Advisory only; nothing in live customer routing reads this.
      shadowRouting: { type: mongoose.Schema.Types.Mixed, default: {} },
      networkEnabled: {
        MTN: { type: Boolean, default: true },
        AIRTEL: { type: Boolean, default: false },
        GLO: { type: Boolean, default: false },
        "9MOBILE": { type: Boolean, default: false },
      },
      approvedRecipients: [
        {
          label: { type: String, trim: true, required: true, maxlength: 80 },
          phoneHash: { type: String, required: true },
          phoneEncrypted: { type: String, required: true },
          addedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
          addedAt: { type: Date, default: Date.now },
        },
      ],
    },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

const sddeInventorySchema = new mongoose.Schema(
  {
    mode: { type: String, enum: ["SANDBOX", "PRODUCTION"], default: "SANDBOX", index: true },
    network: { type: String, enum: NETWORKS, required: true, index: true },
    category: { type: String, enum: DATA_CATEGORIES, required: true, index: true },
    supplierName: { type: String, trim: true, required: true, maxlength: 160 },
    supplierVerified: { type: Boolean, default: false },
    unit: { type: String, enum: ["MB", "GB", "BUNDLES"], default: "GB" },
    totalQuantity: { type: Number, required: true, min: 0 },
    availableQuantity: { type: Number, required: true, min: 0 },
    reservedQuantity: { type: Number, default: 0, min: 0 },
    consumedQuantity: { type: Number, default: 0, min: 0 },
    expiredQuantity: { type: Number, default: 0, min: 0 },
    purchaseCostTotal: { type: Number, required: true, min: 0 },
    unitCost: { type: Number, required: true, min: 0 },
    sellingPriceNormal: { type: Number, required: true, min: 0 },
    lowStockThreshold: { type: Number, default: 10, min: 0 },
    expiresAt: { type: Date, default: null, index: true },
    lastReconciledAt: { type: Date, default: null },
    lastReconciledSupplierBalance: { type: Number, default: null },
    reconciliationNotes: { type: String, trim: true, default: "", maxlength: 500 },
    status: {
      type: String,
      enum: ["ACTIVE", "LOW_STOCK", "EXHAUSTED", "EXPIRED", "DISABLED"],
      default: "ACTIVE",
      index: true,
    },
    purchaseHistory: [
      {
        quantity: { type: Number, required: true },
        cost: { type: Number, required: true },
        supplierReference: { type: String, trim: true, default: "" },
        recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
        recordedAt: { type: Date, default: Date.now },
      },
    ],
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

const sddeSimDeviceSchema = new mongoose.Schema(
  {
    deviceCode: { type: String, trim: true, uppercase: true, required: true, unique: true, index: true },
    mode: { type: String, enum: ["SANDBOX", "PRODUCTION"], default: "SANDBOX", index: true },
    label: { type: String, trim: true, required: true, maxlength: 140 },
    network: { type: String, enum: NETWORKS, required: true, index: true },
    simPhoneMasked: { type: String, trim: true, required: true, maxlength: 32 },
    simPhoneEncrypted: { type: String, default: "" },
    deviceType: {
      type: String,
      enum: ["ANDROID_CONTROLLER", "GSM_GATEWAY", "CLOUD_SIM_HOSTING", "DIRECT_TELCO_API"],
      default: "CLOUD_SIM_HOSTING",
    },
    adapterType: { type: String, trim: true, default: "AUTHORIZED_API_ADAPTER", maxlength: 80 },
    endpointUrl: { type: String, trim: true, default: "", maxlength: 400 },
    encryptedCredentials: { type: String, default: "" },
    authTokenHash: { type: String, default: "" },
    credentialStatus: { type: String, enum: ["ACTIVE", "REVOKED"], default: "ACTIVE", index: true },
    credentialRevokedAt: { type: Date, default: null },
    deviceUid: { type: String, trim: true, default: "", maxlength: 120 },
    deviceModel: { type: String, trim: true, default: "", maxlength: 120 },
    androidVersion: { type: String, trim: true, default: "", maxlength: 60 },
    appVersion: { type: String, trim: true, default: "", maxlength: 60 },
    networkOperator: { type: String, trim: true, default: "", maxlength: 120 },
    batteryLevel: { type: Number, default: null, min: 0, max: 100 },
    isCharging: { type: Boolean, default: false },
    connectivityType: {
      type: String,
      enum: ["WIFI", "CELLULAR", "ETHERNET", "NONE", "UNKNOWN"],
      default: "UNKNOWN",
    },
    pairedAt: { type: Date, default: null },
    lastHeartbeatAt: { type: Date, default: null },
    adapterStatus: {
      type: String,
      enum: ["DISABLED_AWAITING_APPROVAL", "SANDBOX_ONLY", "APPROVED"],
      default: "DISABLED_AWAITING_APPROVAL",
    },
    lastError: { type: String, trim: true, default: "", maxlength: 300 },
    onlineStatus: { type: String, enum: ["ONLINE", "OFFLINE", "DEGRADED"], default: "OFFLINE" },
    availableDataMb: { type: Number, default: 0, min: 0 },
    simBalanceNgn: { type: Number, default: 0, min: 0 },
    lastSyncAt: { type: Date, default: null },
    healthScore: { type: Number, default: 0, min: 0, max: 100 },
    enabled: { type: Boolean, default: false, index: true },
    approvedIntegration: { type: Boolean, default: false },
    transactionCount: { type: Number, default: 0, min: 0 },
    // Held while a controlled real test transfer is unresolved (one per device).
    activeRealTransferId: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

const sddeDeviceActivityLogSchema = new mongoose.Schema(
  {
    deviceId: { type: mongoose.Schema.Types.ObjectId, ref: "SddeSimDevice", required: true, index: true },
    deviceCode: { type: String, trim: true, uppercase: true, required: true, index: true },
    eventType: {
      type: String,
      enum: [
        "REGISTERED",
        "PAIRED",
        "HEARTBEAT",
        "CONNECTION_TEST",
        "SANDBOX_SIMULATION",
        "REMOTE_ENABLED",
        "REMOTE_DISABLED",
        "CREDENTIAL_ROTATED",
        "CREDENTIAL_REVOKED",
        "AUTH_REJECTED",
        "REAL_TEST_TRANSFER",
      ],
      required: true,
      index: true,
    },
    status: { type: String, enum: ["OK", "WARN", "ERROR"], default: "OK" },
    message: { type: String, trim: true, required: true, maxlength: 400 },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

const sddePricingRuleSchema = new mongoose.Schema(
  {
    mode: { type: String, enum: ["SANDBOX", "PRODUCTION"], default: "SANDBOX", index: true },
    network: { type: String, enum: NETWORKS, required: true, index: true },
    category: { type: String, enum: DATA_CATEGORIES, required: true },
    planCode: { type: String, trim: true, uppercase: true, required: true },
    planName: { type: String, trim: true, required: true, maxlength: 140 },
    supplierName: { type: String, trim: true, default: "ServicePay Direct Inventory", maxlength: 160 },
    volumeMb: { type: Number, required: true, min: 1 },
    validityDays: { type: Number, default: 30, min: 1 },
    costPrice: { type: Number, required: true, min: 0 },
    sellingPriceNormal: { type: Number, required: true, min: 0 },
    sellingPriceAggregator: { type: Number, required: true, min: 0 },
    sellingPriceMerchant: { type: Number, required: true, min: 0 },
    sellingPriceReseller: { type: Number, required: true, min: 0 },
    minProfitMargin: { type: Number, default: 0, min: 0 },
    providerPriority: [{ type: String, enum: PROVIDERS }],
    active: { type: Boolean, default: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);
sddePricingRuleSchema.index({ mode: 1, network: 1, category: 1, planCode: 1 }, { unique: true });

const sddeTransactionSchema = new mongoose.Schema(
  {
    reference: { type: String, trim: true, uppercase: true, required: true, unique: true, index: true },
    idempotencyKey: { type: String, trim: true, default: undefined, unique: true, sparse: true },
    mode: { type: String, enum: ["SANDBOX", "PRODUCTION"], default: "SANDBOX", index: true },
    channel: {
      type: String,
      enum: ["SANDBOX_SIMULATOR", "ADMIN", "RESELLER_API", "CUSTOMER_APP"],
      default: "SANDBOX_SIMULATOR",
    },
    customerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    customerName: { type: String, trim: true, default: "Sandbox Test Customer", maxlength: 160 },
    recipientPhone: { type: String, trim: true, required: true, maxlength: 32 },
    network: { type: String, enum: NETWORKS, required: true, index: true },
    category: { type: String, enum: DATA_CATEGORIES, default: "SME" },
    planCode: { type: String, trim: true, uppercase: true, required: true },
    planName: { type: String, trim: true, default: "", maxlength: 140 },
    volumeMb: { type: Number, default: 0, min: 0 },
    providerUsed: { type: String, enum: PROVIDERS, required: true, index: true },
    providerReference: { type: String, trim: true, default: "" },
    attemptedProviders: [{ type: String }],
    costPrice: { type: Number, default: 0, min: 0 },
    sellingPrice: { type: Number, default: 0, min: 0 },
    grossProfit: { type: Number, default: 0 },
    walletBalanceBefore: { type: Number, default: null },
    walletBalanceAfter: { type: Number, default: null },
    status: {
      type: String,
      enum: ["PENDING", "PROCESSING", "SUCCESS", "FAILED", "AMBIGUOUS_TIMEOUT", "REFUNDED"],
      default: "PENDING",
      index: true,
    },
    statusMessage: { type: String, trim: true, default: "", maxlength: 500 },
    reconciliationRequired: { type: Boolean, default: false, index: true },
    lateFulfillmentFlag: { type: Boolean, default: false },
    processingDurationMs: { type: Number, default: 0, min: 0 },
    inventoryId: { type: mongoose.Schema.Types.ObjectId, ref: "SddeInventory", default: null },
    inventoryQuantityDeducted: { type: Number, default: 0, min: 0 },
    inventoryState: {
      type: String,
      enum: ["NONE", "RESERVED", "CONSUMED", "RELEASED"],
      default: "NONE",
    },
    refundReference: { type: String, trim: true, default: "" },
    refundedAt: { type: Date, default: null },
    refundedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    refundReason: { type: String, trim: true, default: "", maxlength: 500 },
    markedSuccessfulAt: { type: Date, default: null },
    markedSuccessfulBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    markedSuccessfulEvidence: { type: String, trim: true, default: "", maxlength: 500 },
    webhookEventsProcessed: [{ type: String }],
    resellerClientId: { type: mongoose.Schema.Types.ObjectId, ref: "SddeResellerClient", default: null, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

const sddeResellerClientSchema = new mongoose.Schema(
  {
    clientCode: { type: String, trim: true, uppercase: true, required: true, unique: true },
    name: { type: String, trim: true, required: true, maxlength: 160 },
    contactEmail: { type: String, trim: true, lowercase: true, required: true, maxlength: 160 },
    apiKeyPrefix: { type: String, trim: true, required: true },
    apiKeyHash: { type: String, trim: true, required: true, unique: true },
    webhookUrl: { type: String, trim: true, default: "", maxlength: 400 },
    webhookSecretEncrypted: { type: String, default: "" },
    ipAllowlist: [{ type: String, trim: true }],
    rateLimitPerMinute: { type: Number, default: 60, min: 1, max: 6000 },
    sandboxBalance: { type: Number, default: 100000, min: 0 },
    productionBalance: { type: Number, default: 0, min: 0 },
    sandboxEnabled: { type: Boolean, default: true },
    productionEnabled: { type: Boolean, default: false },
    status: { type: String, enum: ["ACTIVE", "SUSPENDED"], default: "ACTIVE" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

const sddeAuditLogSchema = new mongoose.Schema(
  {
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    actorRole: { type: String, trim: true, default: "SYSTEM" },
    action: { type: String, trim: true, required: true, index: true },
    entityType: { type: String, trim: true, required: true },
    entityId: { type: String, trim: true, default: "" },
    mode: { type: String, enum: ["SANDBOX", "PRODUCTION", "SYSTEM"], default: "SANDBOX" },
    summary: { type: String, trim: true, required: true, maxlength: 500 },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

// ---------- CONTROLLED REAL TEST (never mixed with sandbox or customer records) ----------
const REAL_TRANSFER_STATUSES = [
  "CREATED",
  "QUEUED",
  "DEVICE_RECEIVED",
  "AWAITING_OPERATOR",
  "PROCESSING",
  "AWAITING_VERIFICATION",
  "SUCCESS",
  "FAILED",
  "PENDING_RECONCILIATION",
  "CANCELLED",
];

const sddeRealInventorySchema = new mongoose.Schema(
  {
    network: { type: String, enum: NETWORKS, required: true },
    deviceId: { type: mongoose.Schema.Types.ObjectId, ref: "SddeSimDevice", required: true },
    simPhoneEncrypted: { type: String, required: true },
    originalBundleMb: { type: Number, required: true, min: 1 },
    verifiedBalanceMb: { type: Number, required: true, min: 0 },
    reservedMb: { type: Number, default: 0, min: 0 },
    transferredMb: { type: Number, default: 0, min: 0 },
    purchaseCost: { type: Number, required: true, min: 0 },
    costPerGb: { type: Number, required: true, min: 0 },
    expiresAt: { type: Date, required: true },
    minRemainingMb: { type: Number, required: true, min: 0 },
    minTransferMb: { type: Number, required: true, min: 1 },
    maxTransferMb: { type: Number, required: true, min: 1 },
    dailyMaxTransfers: { type: Number, required: true, min: 1, max: 20 },
    dailyMaxMb: { type: Number, required: true, min: 1 },
    lastVerifiedAt: { type: Date, required: true },
    lowAlertMb: { type: Number, default: 1024, min: 0 },
    // Append-only stock history; unexplained differences stay here until investigated.
    movements: [
      {
        type: { type: String, enum: ["BALANCE_VERIFIED", "BUNDLE_LOADED", "TRANSFER", "ADJUSTMENT"], required: true },
        at: { type: Date, default: Date.now },
        deltaMb: { type: Number, default: 0 },
        expectedMb: { type: Number, default: null },
        observedMb: { type: Number, default: null },
        status: { type: String, enum: ["", "PENDING_INVESTIGATION", "EXPLAINED"], default: "" },
        note: { type: String, default: "", maxlength: 600 },
        transferId: { type: mongoose.Schema.Types.ObjectId, default: null },
        actorId: { type: mongoose.Schema.Types.ObjectId, default: null },
        resolvedAt: { type: Date, default: null },
        resolutionNote: { type: String, default: "", maxlength: 600 },
      },
    ],
    enabled: { type: Boolean, default: true },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);
sddeRealInventorySchema.index({ deviceId: 1, network: 1 }, { unique: true });

const sddeRealTransferSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true },
    idempotencyKey: { type: String, required: true, unique: true },
    // Empty while the request waits in the queue for an eligible controller.
    deviceId: { type: mongoose.Schema.Types.ObjectId, ref: "SddeSimDevice", default: null, index: true },
    deviceCode: { type: String, default: "" },
    inventoryId: { type: mongoose.Schema.Types.ObjectId, ref: "SddeRealInventory", default: null },
    waitingReason: { type: String, default: "", maxlength: 200 },
    recipientPhoneHash: { type: String, default: "" },
    // Present only while unresolved, so an identical request cannot be queued twice.
    openKey: { type: String, default: undefined, unique: true, sparse: true },
    providerReference: { type: String, default: "", maxlength: 120 },
    network: { type: String, enum: NETWORKS, required: true },
    recipientPhoneEncrypted: { type: String, required: true },
    recipientLabel: { type: String, default: "" },
    quantityMb: { type: Number, required: true, min: 1 },
    estimatedCost: { type: Number, required: true, min: 0 },
    status: { type: String, enum: REAL_TRANSFER_STATUSES, default: "CREATED", index: true },
    executionMethod: { type: String, enum: ["OPERATOR_ASSISTED", "AUTOMATIC"], default: "OPERATOR_ASSISTED" },
    operatorOutcome: { type: String, enum: ["", "SENT", "NOT_SENT", "UNCERTAIN"], default: "" },
    networkResponse: { type: String, default: "", maxlength: 1000 },
    evidenceImageEncrypted: { type: String, default: "" },
    acceptedAt: { type: Date, default: null },
    submittedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    operatorDurationMs: { type: Number, default: null },
    totalDurationMs: { type: Number, default: null },
    recipientConfirmed: { type: Boolean, default: false },
    verificationNote: { type: String, default: "", maxlength: 600 },
    balanceAfterMb: { type: Number, default: null },
    history: [
      {
        _id: false,
        status: String,
        at: Date,
        actor: String,
        note: { type: String, maxlength: 400 },
      },
    ],
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true }
);

module.exports = {
  REAL_TRANSFER_STATUSES,
  SddeRealInventory:
    mongoose.models.SddeRealInventory || mongoose.model("SddeRealInventory", sddeRealInventorySchema),
  SddeRealTransfer: mongoose.models.SddeRealTransfer || mongoose.model("SddeRealTransfer", sddeRealTransferSchema),
  NETWORKS,
  DATA_CATEGORIES,
  PROVIDERS,
  SANDBOX_EXECUTION_ROUTES,
  ROUTING_STRATEGIES,
  SddeSettings: mongoose.models.SddeSettings || mongoose.model("SddeSettings", sddeSettingsSchema),
  SddeInventory: mongoose.models.SddeInventory || mongoose.model("SddeInventory", sddeInventorySchema),
  SddeSimDevice: mongoose.models.SddeSimDevice || mongoose.model("SddeSimDevice", sddeSimDeviceSchema),
  SddeDeviceActivityLog:
    mongoose.models.SddeDeviceActivityLog || mongoose.model("SddeDeviceActivityLog", sddeDeviceActivityLogSchema),
  SddePricingRule: mongoose.models.SddePricingRule || mongoose.model("SddePricingRule", sddePricingRuleSchema),
  SddeTransaction: mongoose.models.SddeTransaction || mongoose.model("SddeTransaction", sddeTransactionSchema),
  SddeResellerClient: mongoose.models.SddeResellerClient || mongoose.model("SddeResellerClient", sddeResellerClientSchema),
  SddeAuditLog: mongoose.models.SddeAuditLog || mongoose.model("SddeAuditLog", sddeAuditLogSchema),
};
