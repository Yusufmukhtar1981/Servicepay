const startupReadiness = require("./services/startupReadiness.service");
startupReadiness.configure();
const marketplaceRoutes = require('./routes/marketplace.routes');
const adminCardRoutes = require('./routes/adminCard.routes');
const express = require("express");
const http = require("http");
const { attachCallSignaling } = require("./services/callSignaling.service");
const callRoutes = require("./routes/call.routes");

const partnerRoutes = require("./routes/partner.routes");
const partnerApplicationRoutes = require("./routes/partnerApplication.routes");
const adminPartnerRoutes = require("./routes/adminPartner.routes");
const cardRoutes = require('./routes/card.routes');
const managementRoutes = require('./routes/management.routes');
const appSettingsRoutes = require("./routes/appSettings.routes");
const featureControlRoutes = require("./routes/featureControl.routes");
const cors = require("cors");
const helmet = require("helmet");
const fintechControlMiddleware = require("./middleware/fintechControl.middleware");

require("dotenv").config();

const { getBuildInfo } = require("./utils/buildInfo");

const connectDB = require("./config/db");
const {
  startEmailAutomation,
} = require("./services/emailAutomation.service");
const {
  verifyEmailConnection,
} = require("./services/email.service");
const { resumePendingCampaigns } = require("./services/communicationCampaign.service");
const {
  startServicePayTransferMonitor,
} = require("./services/servicePayTransferMonitor.service");
const {
  logFirebaseConfigurationStatus,
} = require("./services/riderDeliveryAlert.service");
const {
  processDocumentAssetCleanup,
} = require("./services/organizationDocument.service");
const {
  startReferralRewardOutboxWorker,
} = require("./services/referralReward.service");
const {
  startTelecomAbodeDataCommissionRecoveryWorker,
} = require("./services/telecomAbodeDataCommissionRecovery.service");
const {
  startClubkonnectAirtimeRecoveryWorker,
} = require("./services/clubkonnectAirtimeRecoveryWorker.service");
const { reconcileEduPaySchoolAssets } = require("./controllers/edupay.controller");

const paystackRoutes = require(
  "./routes/paystack.routes"
);
const telecomAbodeWebhookRoutes = require(
  "./routes/telecomAbodeWebhook.routes"
);
const riderRoutes = require("./routes/rider.routes");

const clubkonnectRoutes = require(
  "./routes/clubkonnect.routes"
);

const securewaveRoutes = require(
  "./routes/securewave.routes"
);
const virtualAccountWebhookRoutes = require(
  "./routes/virtualAccountWebhooks.routes"
);

const authRoutes = require(
  "./routes/auth.routes"
);
const biometricRoutes = require("./routes/biometric.routes");

const transferRoutes = require(
  "./routes/transfer.routes"
);

const idVerificationRoutes = require(
  "./routes/idVerification.routes"
);

const deliveryRoutes = require(
  "./routes/delivery.routes"
);
const deliveryCenterRoutes = require("./routes/deliveryCenter.routes");

const notificationRoutes = require(
  "./routes/notification.routes"
);
const adminCommunicationsRoutes = require(
  "./routes/adminCommunications.routes"
);

const adminRoutes = require(
  "./routes/admin.routes"
);
const hierarchyAssignmentRoutes = require("./routes/hierarchyAssignment.routes");
const kekeFareSettingRoutes = require("./routes/kekeFareSetting.routes");
const adminKekeFareSettingRoutes = require("./routes/adminKekeFareSetting.routes");
const kekeRideRoutes = require("./routes/kekeRide.routes");
const fintechOperationsRoutes = require(
  "./routes/fintechOperations.routes"
);
const supportRoutes = require("./routes/support.routes");

const walletRoutes = require(
  "./routes/wallet.routes"
);
const withdrawalRoutes = require(
  "./routes/withdrawal.routes"
);

const manualFundingRoutes = require(
  "./routes/manualfunding.routes"
);

const announcementRoutes = require(
  "./routes/announcement.routes"
);
const announcementsRoutes = require(
  "./routes/announcements.routes"
);

const transactionRoutes = require(
  "./routes/transaction.routes"
);
const trustRoutes = require("./routes/trust.routes");
const adminTrustRoutes = require(
  "./routes/adminTrust.routes"
);

const electricityRoutes = require(
  "./routes/electricity.routes"
);

const transactionPinRoutes = require(
  "./routes/transactionPin.routes"
);

const app = express();
app.use(require("./middleware/customerResponsePrivacy.middleware").customerResponsePrivacy);

/*
 * Retain the legacy immediate-proxy setting for general request metadata.
 * Financial Telecom Abode callbacks do not authorize through req.ip: their
 * verifier walks the actual chain against explicitly verified proxy CIDRs.
 */
app.set("trust proxy", 1);

const adminPartnerApplicationRoutes = require("./routes/adminPartnerApplication.routes");

const empowermentRoutes = require("./routes/empowerment.routes");
const aiSupportRoutes = require("./routes/aiSupport.routes");
const servicepayFeaturesRoutes = require("./routes/servicepayFeatures.routes");
const businessWalletRoutes = require("./routes/businessWallet.routes");
const airtimeToCashRoutes = require("./routes/airtimeToCash.routes");

const adminKycRoutes = require("./routes/adminKyc.routes");
const kycRoutes = require("./routes/kyc.routes");
const amanaRoutes = require("./routes/amana.routes");
const adminAmanaRoutes = require("./routes/adminAmana.routes");
const staffManagementRoutes = require("./routes/staffManagement.routes");
const adminRoleUsersRoutes = require("./routes/adminRoleUsers.routes");




const sudoRoutes = require("./routes/sudo.routes");
const miniAppRoutes = require("./routes/miniApp.routes");
const solarRoutes = require("./routes/solar.routes");
const solarOfficerRoutes = require("./routes/solarOfficer.routes");
const phoneFinancingRoutes = require("./routes/phoneFinancing.routes");
const businessPartnerRoutes = require("./routes/businessPartner.routes");
const adminAssignmentsRoutes = require("./routes/adminAssignments.routes");
const branchRoutes = require("./routes/branch.routes");
const organizationsRoutes = require("./routes/organizations.routes");
const adminOrganizationsRoutes = require("./routes/adminOrganizations.routes");
const organizationTreasuryWebhookRoutes = require("./routes/organizationTreasuryWebhook.routes");
const interstateLogisticsRoutes = require("./routes/interstateLogistics.routes");
const adminInterstateLogisticsRoutes = require("./routes/adminInterstateLogistics.routes");
const adminLogisticsRoutes = require("./routes/adminLogisticsRoutes.routes");
const branchInterstateLogisticsRoutes = require("./routes/branchInterstateLogistics.routes");
const riderInterstateLogisticsRoutes = require("./routes/riderInterstateLogistics.routes");
const transportLogisticsRoutes = require("./routes/transportLogistics.routes");
const privacyRequestRoutes = require("./routes/privacyRequest.routes");
const svpRoutes = require("./routes/svp.routes");
const edupayRoutes = require("./routes/edupay.routes");
const edupayActivityRoutes = require("./routes/edupayActivity.routes");
const adminEdupayRoutes = require("./routes/adminEdupay.routes");
const edupaySquadWebhookRoutes = require("./routes/edupaySquadWebhook.routes");

app.use(helmet());
const productionCorsOrigins = new Set([
  "https://servicepay.ng",
  "https://www.servicepay.ng",
  "https://admin.servicepay.ng",
  ...require("./config/additionalWebOrigins").additionalWebOrigins(
    process.env.SERVICEPAY_EXTRA_WEB_ORIGINS
  ),
  ...String(process.env.REPLIT_DOMAINS || "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean)
    .map((host) => `https://${host}`),
]);
app.use(cors({
  origin(origin, callback) {
    if (!origin || productionCorsOrigins.has(origin.replace(/\/$/, ""))) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
}));
// Must precede the global JSON parser so Squad HMAC covers the exact bytes.
const { transactionTimingMiddleware } = require("./middleware/transactionTiming.middleware");
app.use(transactionTimingMiddleware);
app.use("/api/edupay/webhooks/squad", edupaySquadWebhookRoutes);
// Telecom Abode owns its bounded JSON parser; mount before the general parser.
app.use("/api/webhooks/telecom-abode", telecomAbodeWebhookRoutes);

/*
 * Keep the original raw JSON payload.
 * SecureWaveNG uses it for HMAC-SHA256
 * webhook signature verification.
 */
// Larger screenshots are bounded to this new authenticated workspace only.
// Existing provider webhook parsing and raw-body verification stay unchanged.
app.use("/api/management/workspace/complaints", express.json({ limit: "800kb" }));
app.use(
  express.json({
    // Voice has an authenticated, rate-limited and bounded parser on its route.
    // Preserve the existing raw-body/HMAC behavior for every other endpoint.
    type: req => !/^\/api\/ai-support\/voice\/(?:transcribe|speech)\/?$/.test(req.path) && req.is("application/json"),
    verify: (req, res, buffer) => {
      req.rawBody = buffer;
    },
  })
);

app.use(
  express.urlencoded({
    extended: true,
  })
);

const buildInfo = getBuildInfo();

function sendServiceHealth(req, res) {
  res.set("Cache-Control", "no-store");
  res.status(200).json({
    success: true,
    status: "OK",
    message:
      "Servicepay Backend is running",
    release: buildInfo.release,
    commit: buildInfo.commit,
  });
}

function sendServiceVersion(req, res) {
  res.status(200).json(buildInfo);
}

app.get("/", sendServiceHealth);
app.get("/health", sendServiceHealth);
app.get("/api/health", sendServiceHealth);
app.get("/version", sendServiceVersion);
app.get("/api/version", sendServiceVersion);


/*
 * ServicePay Fintech Control
 * IMPORTANT:
 * Must execute before ServicePay API routes so settings saved from
 * Admin > Platform Configuration affect live backend requests.
 * Public/auth/admin/webhook exclusions are handled inside the middleware.
 */
app.use(fintechControlMiddleware);
app.use("/api/organizations/treasury-webhooks", organizationTreasuryWebhookRoutes);

app.use(
  "/api/paystack",
  paystackRoutes
);

app.use(
  "/api/clubkonnect",
  clubkonnectRoutes
);
app.use(
  "/api/customer/beneficiaries",
  require("./routes/customerBeneficiary.routes")
);

app.use(
  "/api/auth",
  authRoutes
);
app.use("/api/biometric", biometricRoutes);
app.use("/api/auth/biometric", biometricRoutes);
app.use("/api/privacy", privacyRequestRoutes);

app.use(
  "/api/transfer",
  transferRoutes
);

app.use(
  "/api/securewave",
  securewaveRoutes
);

app.use(
  "/api/virtual-accounts/webhook",
  virtualAccountWebhookRoutes
);

app.use(
  "/api/id-verification",
  idVerificationRoutes
);

app.use(
  "/api/delivery",
  deliveryRoutes
);
app.use("/api/delivery-center", deliveryCenterRoutes);
app.use("/api/printing", require("./routes/printing.routes"));
app.use("/api/sdde", require("./routes/sdde.routes"));
app.use("/api/v1/sdde", require("./routes/sddeReseller.routes"));
app.use("/api/logistics-partners", require("./routes/logisticsPartner.routes"));
app.use("/", require("./routes/logisticsPartnerPages.routes"));

app.use(
  "/api/notifications",
  notificationRoutes
);
app.use("/api/calls", callRoutes);

app.use("/api/admin/revenue", require("./routes/adminRevenue.routes"));
app.use("/api/admin/profit-analytics", require("./routes/adminProfitAnalytics.routes"));
app.use("/api/properties", require("./routes/properties.routes"));
app.use("/api/admin/properties", require("./routes/adminProperties.routes"));
app.use("/api/cash-gifts", require("./routes/cashGift.routes"));
app.use("/api/admin/cash-gifts", require("./routes/adminCashGift.routes"));
app.use("/gift", require("./routes/giftLinkPublic.routes"));
app.use("/api/admin/transaction-performance", require("./routes/adminTransactionPerformance.routes"));
app.use("/api/admin/workforce", require("./routes/adminWorkforce.routes"));
// Optional company-expense storage is provisioned by an approved operator only.
// Its routes fail closed independently; startup never creates its collections.
app.use("/api/admin/expense-management", require("./routes/expenseManagement.routes"));
// New inventory routes have their own existing staff authentication/permissions.
// Mount before the broad legacy Admin router; never provision during startup.
const enterpriseDevices = require("./routes/enterpriseDevice.routes");
app.use("/api/admin/enterprise-devices", enterpriseDevices.createAdminRouter());
app.use("/api/device-companion", enterpriseDevices.createCompanionRouter());
app.use(
  "/api/admin",
  adminRoutes
);
app.use("/api/keke-fare", kekeFareSettingRoutes);
app.use("/api/admin/keke-fare", adminKekeFareSettingRoutes);
app.use("/api/keke-rides", kekeRideRoutes);
app.use(
  "/api/admin/fintech-operations",
  fintechOperationsRoutes
);
app.use(
  "/api/admin/communications",
  adminCommunicationsRoutes
);
app.use("/api/admin/push-notifications", require("./routes/adminPush.routes"));
app.use("/api/support", supportRoutes.customer);
app.use("/api/admin/support", supportRoutes.admin);
app.use("/api/admin/staff-workspace", require("./routes/staffWorkspace.routes"));
app.use("/api/admin/pending-resolution", require("./routes/pendingResolution.routes"));

app.use(
  "/api/wallet",
  walletRoutes
);
app.use(
  "/api/withdrawals",
  withdrawalRoutes
);

app.use(
  "/api/manual-funding",
  manualFundingRoutes
);

app.use(
  "/api/announcement",
  announcementRoutes
);
app.use(
  "/api/announcements",
  announcementsRoutes
);

app.use(
  "/api/transactions",
  transactionRoutes
);

app.use("/api/trust", trustRoutes);
app.use("/api/admin/trust", adminTrustRoutes);

app.use(
  "/api/electricity",
  electricityRoutes
);

app.use(
  "/api/transaction-pin",
  transactionPinRoutes
);
app.use("/api/admin/account-recovery", require("./routes/accountRecovery.routes").adminRouter);
app.use("/api/account-recovery", require("./routes/accountRecovery.routes").customerRouter);


// ServicePay Fintech Control Enforcement
app.use('/api/marketplace', marketplaceRoutes);
app.use("/api/settings", appSettingsRoutes);
// Optional Customer experience features: no startup migrations or workers.
app.use("/api/customer-experience", require("./routes/customerExperience.routes"));
app.use("/api/customer-leaderboard", require("./routes/customerLeaderboard.routes"));
app.use("/api/feature-control", featureControlRoutes);
app.use("/api/edupay", edupayRoutes);
app.use("/api/edupay/activity-center", edupayActivityRoutes);
app.use("/api/admin/edupay", adminEdupayRoutes);
app.use('/api/cards', cardRoutes);

const productCommissionRoutes = require(
"./routes/productCommission.routes"
);

app.use(
  "/api/admin/product-commissions",
  productCommissionRoutes
);

app.use('/api/admin/cards', adminCardRoutes);

// ServicePay management routes
app.use('/api/management', managementRoutes);
const onboardingRoutes = require("./routes/aggregatorOnboarding.routes");
app.use("/api/onboarding", onboardingRoutes.publicRouter);
app.use("/api/admin/onboarding", onboardingRoutes.adminRouter);
app.use("/api/admin/hierarchy", hierarchyAssignmentRoutes);
app.use("/api/admin/management-performance", require("./routes/adminManagementPerformance.routes"));


/* ServicePay Rider API */
app.use('/api/rider', riderRoutes);
app.use('/api/riders', riderRoutes);
app.use('/api/rider-network', require('./routes/riderNetwork.routes'));


app.use("/api/partner", partnerRoutes);
app.use("/api/partner-applications", partnerApplicationRoutes);
app.use("/api/admin/partners", adminPartnerRoutes);
app.use("/api/admin/partner-applications", adminPartnerApplicationRoutes);
/* ServicePay restored API modules */
app.use("/api/empowerment", empowermentRoutes);
app.use("/api/amana", amanaRoutes);
app.use("/api/admin/amana", adminAmanaRoutes);
app.use("/api/ai-support", aiSupportRoutes);
app.use("/api/magic", require("./routes/magicAssistant.routes"));
app.use("/api/servicepay-features", servicepayFeaturesRoutes);
app.use("/api/business-wallet", businessWalletRoutes);
app.use("/api/airtime-to-cash", airtimeToCashRoutes);

/* KYC and Staff Management API modules */
app.use("/api/admin/kyc", adminKycRoutes);
app.use("/api/kyc", kycRoutes);
app.use("/api/staff-management", staffManagementRoutes);
app.use("/api/admin/marketing", require("./routes/marketing.routes"));
app.use("/api/admin/role-users", adminRoleUsersRoutes);
app.use("/api/svp", svpRoutes);

app.use("/api/mini-apps", miniAppRoutes);
app.use("/api/sudo", sudoRoutes);
app.use("/api/solar", solarRoutes);
app.use("/api/solar/officer", solarOfficerRoutes);
app.use("/api/phone-financing", phoneFinancingRoutes);
app.use("/api/business-partner", businessPartnerRoutes);
app.use("/api/admin/assignments", adminAssignmentsRoutes);
app.use("/api/branches", branchRoutes);
app.use("/api/organizations", organizationsRoutes);
app.use("/api/business-network", require("./routes/businessNetwork.routes"));
app.use("/api/admin/organizations", adminOrganizationsRoutes);
/* Interstate logistics is additive; legacy /api/delivery remains untouched. */
app.use("/api/logistics/interstate", interstateLogisticsRoutes);
app.use("/api/admin/logistics/interstate", adminInterstateLogisticsRoutes);
app.use("/api/admin/logistics/routes", adminLogisticsRoutes);
app.use("/api/branch/logistics/interstate", branchInterstateLogisticsRoutes);
app.use("/api/rider/logistics/interstate", riderInterstateLogisticsRoutes);
// Operations dashboard compatibility paths. They use the identical guarded routers.
app.use("/api/admin/logistics", adminInterstateLogisticsRoutes);
app.use("/api/branch/logistics", branchInterstateLogisticsRoutes);
app.use("/api/rider/logistics", riderInterstateLogisticsRoutes);
app.use("/api/logistics/transport", transportLogisticsRoutes);
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message:
      `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

app.use(
  (error, req, res, next) => {
    console.error(
      "Server error:",
      error
    );

    res
      .status(error.status || 500)
      .json({
        success: false,
        message:
          error.message ||
          "Internal server error.",
      });
  }
);

const PORT = process.env.PORT || 5000;
const server = http.createServer(app);
app.set("io", attachCallSignaling(server));

console.log(`Starting ServicePay HTTP server on port ${PORT}`);

async function startServer() {
  // Do not bind until required startup data safety work is complete.
  await connectDB();
  require("./services/interstateTracking.service").startWorker();
  reconcileEduPaySchoolAssets({ limit: 50 }).catch(() => {});
  const edupayAssetReconcileTimer = setInterval(() => reconcileEduPaySchoolAssets({ limit: 50 }).catch(() => {}), 60 * 60 * 1000);
  edupayAssetReconcileTimer.unref?.();
  startReferralRewardOutboxWorker();
  startTelecomAbodeDataCommissionRecoveryWorker();
  require("./services/legacyCommissionOutbox.service").startLegacyCommissionWorker();
  startClubkonnectAirtimeRecoveryWorker();
  // A bounded, best-effort pass resumes durable document cleanup without
  // delaying server startup or affecting settlement paths.
  processDocumentAssetCleanup({ limit: 10 }).catch(() => {});
  const organizationDocumentCleanupTimer = setInterval(
    () => processDocumentAssetCleanup({ limit: 10 }).catch(() => {}),
    60 * 1000,
  );
  organizationDocumentCleanupTimer.unref?.();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "0.0.0.0", resolve);
  });
  console.log(`ServicePay API listening on 0.0.0.0:${PORT}`);
  require("./services/revenueAccount.service").startWorker();
  require("./services/pushCampaign.service").start();
  require("./services/manualPushDispatch.service").start();
  require("./services/manualRefundEmail.service").startWorker();
  require("./services/operationsVirtualAccountJobs.service").startWorker();
  require("./services/pendingResolutionMonitor.service").start();
  require("./services/marketingPerformance.service").startNotifications();
  require("./services/businessNetwork.service").start();
  require("./services/profitSharing.worker").start();
  require("./services/telecomAbodeReconciliationWorker.service").startTelecomAbodeReconciliationWorker();
    require("./services/properties.service").startPropertyExpiryWorker();
  logFirebaseConfigurationStatus();

  // Noncritical provider and campaign initialization must never hold API
  // readiness hostage after the required database migration has completed.
  void (async () => {
    try {
      const emailStatus = await verifyEmailConnection();
      console.log(
        emailStatus.success
          ? `[EMAIL] Provider configured: ${emailStatus.provider}`
          : `[EMAIL] Provider unavailable: ${emailStatus.reason}`
      );
    } catch (error) {
      console.error(`[EMAIL] Provider verification failed: ${error.message}`);
    }
    try {
      await resumePendingCampaigns();
      await startEmailAutomation();
    } catch (error) {
      console.error(`[EMAIL] Automation startup failed: ${error.message}`);
    }
  })();
  startServicePayTransferMonitor();
}

startServer().catch((error) => {
  console.error(`Fatal startup error: ${error.message}`);
  process.exit(1);
});

server.on("error", (error) => {
  console.error(
    `Fatal server startup error: ${error.message}`
  );
  process.exit(1);
});
