const express = require("express");
const adminTransactionRequeryController = require("../controllers/adminTransactionRequery.controller");
const adminBankReconciliationController = require("../controllers/adminBankReconciliation.controller");
const transactionIntelligenceController = require("../controllers/adminTransactionIntelligence.controller");
const fraudRiskController = require("../controllers/adminFraudRisk.controller");
const customerExportController = require("../controllers/adminCustomerExport.controller");

const {
  getAdminDashboard,
  getAdminTransactions,
  getAdminDeliveries,
  getAvailableRiders,
  assignRiderToDelivery,
  reassignRiderToDelivery,
  unassignRiderFromDelivery,
  updateDeliveryStatus,
  updateDeliveryPrice,
  runRiderPushDiagnostic,
  getAdminUsers,
  createAdminUser,
  updateAdminUserStatus,
  getAdminExecutiveDashboard,
   getAdminDashboardTargets,
   updateAdminDashboardTargets,
   getAdminDashboardExport,
} = require("../controllers/admin.controller");

const {
  protect,
  adminOnly,
} = require("../middleware/auth.middleware");
const {
  loadStaffRole,
  requirePermission,
  requireExplicitPermission,
  requireAnyPermission,
  requireTargetUserScope,
  enforceActiveBranchScope,
  requireAssignedBranchModule,
} = require("../middleware/staffPermission.middleware");
const { STAFF_PERMISSIONS: P } = require("../config/staffPermissions");
const adminMarketplaceController = require("../controllers/adminMarketplace.controller");
const {
  searchCustomers: searchCustomer360,
  getCustomerOverview: getCustomer360Overview,
  getCustomerTimeline: getCustomer360Timeline,
  getCustomerTransactions: getCustomer360Transactions,
} = require("../controllers/adminCustomer360.controller");
const {
  getAdminRiders,
  createAdminRider,
  getAdminRiderDetails,
  updateAdminRider,
  updateAdminRiderStatus,
  updateAdminRiderVerification,
} = require("../controllers/adminRider.controller");
const controlCenter = require("../controllers/adminControlCenter.controller");
const riderWalletAdminController = require("../controllers/adminRiderWallet.controller");
const adminAccessLog = require("../middleware/adminAccessLog.middleware");
const privacyRequestController = require("../controllers/privacyRequest.controller");
const adminReferralController = require("../controllers/adminReferral.controller");
const {
  adjustCustomerWallet,
  searchCustomers: searchWalletCustomers,
  getCustomerWalletAdjustmentHistory,
} = require("../controllers/adminWalletAdjustment.controller");

const router = express.Router();
router.use("/office-live", require("./officeLive.routes"));
router.use("/customer-intelligence", require("./customerIntelligence.routes"));
router.use("/executive-control", require("./executiveControl.routes"));
// Existing branch constraints remain unchanged for every other staff role.
// Only the established GLOBAL Operations workspace can cross branch boundaries,
// and each route still enforces its delivery/marketplace permission afterward.
const globalOperations = req => req.staffAccess?.roleName === "OPERATIONS_MANAGER" &&
  req.staffAccess?.scope?.type === "GLOBAL" &&
  req.staffAccess?.permissions?.includes("operations.workspace.view");
const operationalBranchScope = (req, res, next) => globalOperations(req)
  ? next() : enforceActiveBranchScope(req, res, next);
const marketplaceModule = (req, res, next) => globalOperations(req)
  ? next() : requireAssignedBranchModule("MARKETPLACE")(req, res, next);
router.use("/manual-refunds", require("./manualRefund.routes"));
const customerProfile = require("../controllers/customerProfile.controller");
const contactProposal = require("../controllers/customerContactProposal.controller");
const adminVirtualAccount = require("../controllers/adminVirtualAccount.controller");
router.get("/users/:id/virtual-account", protect, loadStaffRole, requirePermission(P.OPERATIONS_VIRTUAL_ACCOUNTS_VIEW), adminVirtualAccount.get);
router.use("/virtual-account-management", protect, loadStaffRole,
  require("../routes/operationsVirtualAccountJobs.routes"));
router.post("/users/:id/virtual-account", protect, loadStaffRole, requirePermission(P.OPERATIONS_VIRTUAL_ACCOUNTS_GENERATE), adminVirtualAccount.generate);
router.post("/users/:id/virtual-account/paystack", protect, loadStaffRole, requirePermission(P.OPERATIONS_VIRTUAL_ACCOUNTS_GENERATE), adminVirtualAccount.generatePaystack);
router.post("/users/:id/virtual-account/paystack/check-status", protect, loadStaffRole, requirePermission(P.OPERATIONS_VIRTUAL_ACCOUNTS_VIEW), adminVirtualAccount.checkPaystackStatus);
router.get("/users/:id/profile/contact-proposal", protect, loadStaffRole, requirePermission(P.USERS_VIEW), contactProposal.get);
router.put("/users/:id/profile/contact-proposal", protect, loadStaffRole, requirePermission(P.USERS_UPDATE), contactProposal.put);
router.delete("/users/:id/profile/contact-proposal", protect, loadStaffRole, requirePermission(P.USERS_UPDATE), contactProposal.withdraw);
router.put("/users/:id/profile", protect, loadStaffRole, requirePermission(P.USERS_UPDATE), customerProfile.updateAdmin);
router.get("/users/:id/profile/contact-correction", protect, loadStaffRole, requirePermission(P.USERS_VIEW), customerProfile.contactCorrectionAccess);
router.post("/users/:id/profile/contact/request", protect, loadStaffRole, requirePermission(P.USERS_UPDATE), customerProfile.requestAdminContact);
router.get("/users/:id/profile/history", protect, loadStaffRole, requirePermission(P.USERS_VIEW), customerProfile.history);
const customerExportAccess = [protect, loadStaffRole, requirePermission(P.USERS_VIEW),
  requirePermission(P.CUSTOMERS_EXPORT)];
router.get("/customer-exports/customers", ...customerExportAccess, customerExportController.listCustomers);
router.post("/customer-exports/download", ...customerExportAccess, customerExportController.download);
function requireExactWalletPermission(req, res, next) {
  const permissions = req.staffRole?.permissions || [];
  if (!permissions.includes(P.WALLETS_ADJUST) && !permissions.includes("wallets.adjust")) {
    return res.status(403).json({
      success: false,
      message: "The wallets.adjust permission is required for this protected action.",
      requiredPermission: P.WALLETS_ADJUST,
    });
  }
  return next();
}
function requireExactFinanceReconcilePermission(req, res, next) {
  const permissions = (req.staffRole?.permissions || []).map((value) =>
    String(value).trim().toLowerCase(),
  );
  const required = String(P.FINANCE_RECONCILE).trim().toLowerCase();
  if (!required || !permissions.includes(required)) {
    return res.status(403).json({
      success: false,
      message: "The finance.reconcile permission is required for this protected action.",
      requiredPermission: P.FINANCE_RECONCILE,
    });
  }
  return next();
}
const adminSecurewaveDeposits = require("../controllers/adminSecurewaveDeposits.controller");
router.get("/securewave-deposits", protect, adminOnly("HEAD_OFFICE"), loadStaffRole,
  requirePermission(P.TRANSACTIONS_VIEW), adminSecurewaveDeposits.list);
router.post("/securewave-deposits/:id/reconcile", protect, adminOnly("HEAD_OFFICE"), loadStaffRole,
  requireExactFinanceReconcilePermission, adminSecurewaveDeposits.reconcile);
router.use(adminAccessLog);
// SVP access is deliberately isolated to /api/svp.  A permission assigned to
// an SVP must never make an existing administrative route reachable.
router.use((req, res, next) => {
  if (String(req.user?.role || "").trim().toUpperCase() === "SVP") {
    return res.status(403).json({ success: false, message: "SVP access is available only through the dedicated SVP API." });
  }
  return next();
});

const controlCenterBase = [protect, adminOnly("HEAD_OFFICE"), loadStaffRole];
router.use("/data-accounting-review", require("./dataAccountingReview.routes"));
const referralProgrammeController = require("../controllers/referralProgramme.controller");
router.get("/referrals/programme", protect, loadStaffRole, requirePermission(P.REFERRALS_VIEW), referralProgrammeController.getProgramme);
router.patch("/referrals/programme", protect, loadStaffRole, requirePermission(P.REFERRALS_VIEW), requirePermission(P.SETTINGS_UPDATE), referralProgrammeController.updateProgramme);
router.get("/referrals/commissions/export", protect, loadStaffRole, requirePermission(P.REFERRALS_VIEW), referralProgrammeController.exportCommissions);
router.get("/referrals/commissions", protect, loadStaffRole, requirePermission(P.REFERRALS_VIEW), referralProgrammeController.commissions);
router.get("/referrals/summary", protect, loadStaffRole, requirePermission(P.REFERRALS_VIEW), adminReferralController.summary);
router.get("/referrals/readiness", protect, loadStaffRole, requirePermission(P.REFERRALS_VIEW), adminReferralController.readiness);
router.get("/referrals", protect, loadStaffRole, requirePermission(P.REFERRALS_VIEW), adminReferralController.search);
router.get("/referrals/:customerId/progress", protect, loadStaffRole, requirePermission(P.REFERRALS_VIEW), adminReferralController.progress);
router.get("/referrals/:customerId/audit", protect, loadStaffRole, requirePermission(P.REFERRALS_VIEW), adminReferralController.audit);
router.get("/control-center/catalog", ...controlCenterBase, requirePermission(P.DASHBOARD_VIEW), controlCenter.catalog);
router.get("/control-center/audit-logs", ...controlCenterBase, requirePermission(P.AUDIT_VIEW), controlCenter.auditLogs);
router.get("/control-center/security-events", ...controlCenterBase, requirePermission(P.AUDIT_VIEW), controlCenter.securityEvents);
router.patch("/control-center/security-events/:id", ...controlCenterBase, requirePermission(P.AUDIT_MANAGE), controlCenter.updateSecurityEvent);
router.get("/control-center/access-logs", ...controlCenterBase, requirePermission(P.AUDIT_VIEW), controlCenter.accessLogs);
router.post("/control-center/exports/:dataset.csv", ...controlCenterBase, requirePermission(P.AUDIT_EXPORT), controlCenter.exportDataset);
router.get("/control-center/exports/history", ...controlCenterBase, requirePermission(P.AUDIT_EXPORT), controlCenter.exportHistory);
router.get("/control-center/readiness", ...controlCenterBase, requirePermission(P.DASHBOARD_VIEW), controlCenter.readiness);
router.get("/control-center/privacy-requests", ...controlCenterBase, requirePermission(P.USERS_UPDATE), controlCenter.listPrivacy);
router.post("/control-center/privacy-requests", ...controlCenterBase, requirePermission(P.USERS_UPDATE), controlCenter.createPrivacy);
router.patch("/control-center/privacy-requests/:id", ...controlCenterBase, requirePermission(P.USERS_UPDATE), controlCenter.updatePrivacy);
router.get("/control-center/account-deletion-requests", ...controlCenterBase, requirePermission(P.PRIVACY_VIEW), privacyRequestController.listAccountDeletionRequests);
router.get("/control-center/account-deletion-requests/:id", ...controlCenterBase, requirePermission(P.PRIVACY_VIEW), privacyRequestController.getAccountDeletionRequest);
router.patch("/control-center/account-deletion-requests/:id", ...controlCenterBase, requirePermission(P.PRIVACY_MANAGE), privacyRequestController.updateAccountDeletionRequest);
router.get("/control-center/analytics/executive", ...controlCenterBase, requirePermission(P.DASHBOARD_VIEW), controlCenter.executiveAnalytics);
router.get("/control-center/analytics/services", ...controlCenterBase, requirePermission(P.DASHBOARD_VIEW), controlCenter.serviceAnalytics);
router.get("/control-center/analytics/transactions", ...controlCenterBase, requirePermission(P.TRANSACTIONS_VIEW), controlCenter.transactionAnalytics);
router.get("/control-center/analytics/customers", ...controlCenterBase, requirePermission(P.USERS_VIEW), controlCenter.customerAnalytics);

const HEAD_OFFICE_ROLES = [
  "HEAD_OFFICE",
  "ADMIN",
  "SUPER_ADMIN",
  "HEAD_OFFICE_ADMIN",
];

// One display-only feed for customer financial records and existing postings.
router.use("/transaction-history", require("./adminTransactionHistory.routes"));

const MANAGEMENT_ROLES = [
  ...HEAD_OFFICE_ROLES,
  "ZONAL_MANAGER",
  "STATE_MANAGER",
];

const dashboardPermission = (req, res, next) => {
  const role = String(req.user?.role || "").toUpperCase();
  if (role !== "STAFF") return next();
  const permissions = new Set([
    ...(Array.isArray(req.user?.permissions) ? req.user.permissions : []),
    ...(Array.isArray(req.user?.staffRole?.permissions)
      ? req.user.staffRole.permissions
      : []),
  ].map((value) => String(value).trim().toLowerCase()));
  if (permissions.has("*") || permissions.has("dashboard.view")) return next();
  return res.status(403).json({
    success: false,
    message: "Executive dashboard access requires dashboard.view permission.",
  });
};

/*
 * Management dashboard.
 *
 * Important: getAdminDashboard should eventually
 * return records limited to the logged-in manager's
 * zone/state.
 */
router.get(
  "/dashboard",
  protect,
  adminOnly(...MANAGEMENT_ROLES),
  getAdminDashboard
);

router.get(
  "/dashboard/executive",
  protect,
  adminOnly(
    "HEAD_OFFICE",
    "ADMIN",
    "SUPER_ADMIN",
    "HEAD_OFFICE_ADMIN",
    "ZONAL_MANAGER",
    "STATE_MANAGER",
    "STAFF",
  ),
  dashboardPermission,
  getAdminExecutiveDashboard,
);

router.get(
  "/dashboard/executive/targets",
  protect,
  adminOnly("HEAD_OFFICE"),
  getAdminDashboardTargets,
);

router.put(
  "/dashboard/executive/targets",
  protect,
  adminOnly("HEAD_OFFICE"),
  updateAdminDashboardTargets,
);

router.get(
  "/dashboard/executive/export",
  protect,
  adminOnly(
    "HEAD_OFFICE",
    "ADMIN",
    "SUPER_ADMIN",
    "HEAD_OFFICE_ADMIN",
    "ZONAL_MANAGER",
    "STATE_MANAGER",
    "STAFF",
  ),
  getAdminDashboardExport,
);

/*
 * User management.
 */
router.get(
  "/users",
  protect,
  adminOnly(...MANAGEMENT_ROLES),
  getAdminUsers
);

router.post(
  "/users",
  protect,
  adminOnly(...MANAGEMENT_ROLES),
  createAdminUser
);

router.patch(
  "/users/:id/status",
  protect,
  adminOnly(...MANAGEMENT_ROLES),
  updateAdminUserStatus
);

/*
 * Head Office-only financial and operational routes.
 */
router.get(
  "/transactions",
  protect,
  adminOnly(...HEAD_OFFICE_ROLES),
  getAdminTransactions
);

router.get(
  "/deliveries",
  protect,
  loadStaffRole,
  operationalBranchScope,
  requirePermission(P.DELIVERY_VIEW),
  getAdminDeliveries
);

router.get(
  "/deliveries/:id/available-riders",
  protect,
  loadStaffRole,
  operationalBranchScope,
  requirePermission(P.DELIVERY_ASSIGN),
  getAvailableRiders
);

router.patch(
  "/deliveries/:id/assign-rider",
  protect,
  loadStaffRole,
  operationalBranchScope,
  requirePermission(P.DELIVERY_ASSIGN),
  assignRiderToDelivery
);

router.patch(
  "/deliveries/:id/reassign-rider",
  protect,
  loadStaffRole,
  operationalBranchScope,
  requirePermission(P.DELIVERY_ASSIGN),
  reassignRiderToDelivery
);

router.patch(
  "/deliveries/:id/unassign-rider",
  protect,
  loadStaffRole,
  operationalBranchScope,
  requirePermission(P.DELIVERY_ASSIGN),
  unassignRiderFromDelivery
);

router.patch(
  "/deliveries/:id/status",
  protect,
  loadStaffRole,
  operationalBranchScope,
  requirePermission(P.DELIVERY_UPDATE),
  updateDeliveryStatus
);

router.patch(
  "/deliveries/:id/price",
  protect,
  loadStaffRole,
  enforceActiveBranchScope,
  requirePermission(P.DELIVERY_UPDATE),
  updateDeliveryPrice
);

const marketplaceView = [
  protect,
  loadStaffRole,
  operationalBranchScope,
  marketplaceModule,
  requirePermission(P.MARKETPLACE_VIEW),
];
const marketplaceModerate = [
  protect,
  loadStaffRole,
  operationalBranchScope,
  marketplaceModule,
  requirePermission(P.MARKETPLACE_MODERATE),
];

router.get("/marketplace/products", ...marketplaceView, adminMarketplaceController.listMarketplaceProducts);
router.get("/marketplace/products/:id", ...marketplaceView, adminMarketplaceController.getMarketplaceProduct);
router.patch("/marketplace/products/:id/status", ...marketplaceModerate, adminMarketplaceController.updateMarketplaceProductStatus);
router.patch("/marketplace/products/:id/approve", ...marketplaceModerate, adminMarketplaceController.approveMarketplaceProduct);
router.patch("/marketplace/products/:id/reject", ...marketplaceModerate, adminMarketplaceController.rejectMarketplaceProduct);
router.patch("/marketplace/products/:id/suspend", ...marketplaceModerate, adminMarketplaceController.suspendMarketplaceProduct);
const marketplaceManagement = require("../controllers/marketplaceManagement.controller");
router.get("/marketplace/merchants", ...marketplaceView, marketplaceManagement.merchants);
router.get("/marketplace/merchants/:id", ...marketplaceView, marketplaceManagement.merchant);
router.patch("/marketplace/merchants/:id/status", ...marketplaceModerate, marketplaceManagement.merchantStatus);
router.get("/marketplace/orders", ...marketplaceView, marketplaceManagement.orders);
router.get("/marketplace/orders/:id", ...marketplaceView, marketplaceManagement.order);
router.patch("/marketplace/orders/:id/status", ...marketplaceModerate, marketplaceManagement.orderStatus);
router.get("/marketplace/settings", ...marketplaceView, marketplaceManagement.settings);
router.put("/marketplace/settings", ...marketplaceModerate, marketplaceManagement.updateSettings);
router.get("/marketplace/analytics", ...marketplaceView, marketplaceManagement.analytics);

router.use("/central-records", require("./centralCustomerRecords.routes"));
router.get("/customer360/directory", protect, loadStaffRole, requirePermission(P.CUSTOMER360_VIEW),
  require("../controllers/adminCustomer360.controller").directory);
router.get("/customer360/search", protect, loadStaffRole, requirePermission(P.CUSTOMER360_VIEW), searchCustomer360);
const auditCustomerRecordAccess = async (req, res, next) => {
  try {
    await require("../services/centralCustomerRecords.service").log(req,
      "CUSTOMER_360_ACCESS_ADMITTED", req.params.customerId);
    next();
  } catch (_) {
    res.status(503).json({ success: false, message: "Customer records are unavailable because access could not be audited." });
  }
};
router.get("/customer360/:customerId", protect, loadStaffRole, requirePermission(P.CUSTOMER360_VIEW), requireTargetUserScope("customerId"), auditCustomerRecordAccess, getCustomer360Overview);
router.get("/customer360/:customerId/timeline", protect, loadStaffRole, requirePermission(P.CUSTOMER360_VIEW), requireTargetUserScope("customerId"), auditCustomerRecordAccess, getCustomer360Timeline);
router.get(
  "/customer360/:customerId/transactions",
  protect,
  loadStaffRole,
  requirePermission(P.CUSTOMER360_VIEW),
  requireAnyPermission(P.CUSTOMER360_FINANCIAL, P.TRANSACTIONS_VIEW),
  requireTargetUserScope("customerId"),
  auditCustomerRecordAccess,
  getCustomer360Transactions
);

router.get("/riders", protect, loadStaffRole, requirePermission(P.RIDERS_VIEW), getAdminRiders);
router.post("/riders", protect, loadStaffRole, requirePermission(P.RIDERS_MANAGE), createAdminRider);
router.get("/riders/:id", protect, loadStaffRole, requirePermission(P.RIDERS_VIEW), getAdminRiderDetails);
router.patch("/riders/:id", protect, loadStaffRole, requirePermission(P.RIDERS_MANAGE), updateAdminRider);
router.patch("/riders/:id/status", protect, loadStaffRole, requirePermission(P.RIDERS_MANAGE), updateAdminRiderStatus);
router.patch("/riders/:id/verification", protect, loadStaffRole, requirePermission(P.RIDERS_MANAGE), updateAdminRiderVerification);
router.post(
  "/riders/:id/push-diagnostic",
  protect,
  adminOnly("HEAD_OFFICE", "ADMIN", "SUPER_ADMIN"),
  loadStaffRole,
  enforceActiveBranchScope,
  requirePermission(P.DELIVERY_ASSIGN),
  runRiderPushDiagnostic
);
router.patch("/riders/:id/wallet", protect, adminOnly(...HEAD_OFFICE_ROLES), riderWalletAdminController.adjustRiderWallet);
router.get("/rider-withdrawal-control", protect, adminOnly(...HEAD_OFFICE_ROLES), riderWalletAdminController.getWithdrawalControl);
router.patch("/rider-withdrawal-control", protect, adminOnly(...HEAD_OFFICE_ROLES), riderWalletAdminController.updateWithdrawalControl);
router.get("/commission-role-controls", protect, adminOnly(...HEAD_OFFICE_ROLES), riderWalletAdminController.getCommissionRoleControls);
router.patch("/commission-role-controls", protect, adminOnly(...HEAD_OFFICE_ROLES), riderWalletAdminController.updateCommissionRoleControls);
router.get("/commission-reconciliation-report", protect, adminOnly(...HEAD_OFFICE_ROLES), riderWalletAdminController.getMissedRiderCommissionAuditReport);

router.post("/transactions/:reference/reconcile/telecom-abode-data", protect, adminOnly("HEAD_OFFICE"), loadStaffRole, requireExactFinanceReconcilePermission, adminTransactionRequeryController.reconcileTelecomAbodeDataTransaction);
router.post("/transaction-requery", protect, loadStaffRole, requirePermission(P.TRANSACTIONS_REQUERY), adminTransactionRequeryController.adminRequeryTransaction);
router.get("/bank-reconciliation", protect, loadStaffRole, requirePermission(P.FINANCE_RECONCILE), adminBankReconciliationController.listBankReconciliation);

const transactionIntelligenceView = [
  protect,
  loadStaffRole,
  requirePermission(P.TRANSACTION_INTELLIGENCE_VIEW),
];
router.get("/transaction-intelligence/summary", ...transactionIntelligenceView, transactionIntelligenceController.getSummary);
router.get("/transaction-intelligence/transactions", ...transactionIntelligenceView, transactionIntelligenceController.searchTransactions);
router.get("/transaction-intelligence/queue", ...transactionIntelligenceView, transactionIntelligenceController.getReconciliationQueue);
router.get("/transaction-intelligence/providers", protect, loadStaffRole, requirePermission(P.TRANSACTION_INTELLIGENCE_PROVIDER_HEALTH), transactionIntelligenceController.getProviderHealth);
router.get("/transaction-intelligence/alerts", ...transactionIntelligenceView, transactionIntelligenceController.getAlerts);
router.get("/transaction-intelligence/transactions/:transactionId", ...transactionIntelligenceView, transactionIntelligenceController.getTransactionDetail);
router.get("/transaction-intelligence/transactions/:transactionId/timeline", ...transactionIntelligenceView, transactionIntelligenceController.getTransactionTimeline);
router.post("/transaction-intelligence/transactions/:transactionId/requery", protect, loadStaffRole, requirePermission(P.TRANSACTION_INTELLIGENCE_REQUERY), transactionIntelligenceController.requeryTransaction);
router.post("/transaction-intelligence/export.csv", protect, loadStaffRole, requirePermission(P.TRANSACTION_INTELLIGENCE_EXPORT), transactionIntelligenceController.exportTransactions);
router.get("/wallet-adjustment/customers", protect, loadStaffRole, requireExactWalletPermission, searchWalletCustomers);
router.post("/wallet-adjustment", protect, loadStaffRole, requireExactWalletPermission, adjustCustomerWallet);
router.get(
  "/wallet-adjustment/customers/:customerId/history",
  protect,
  loadStaffRole,
  requireExactWalletPermission,
  requireTargetUserScope("customerId", "_id role zone state businessPartnerProfile businessPartnerId"),
  getCustomerWalletAdjustmentHistory
);

const fraudRiskView = [
  protect,
  loadStaffRole,
  enforceActiveBranchScope,
  requirePermission(P.FRAUD_RISK_VIEW),
];
router.post("/fraud-risk/export.csv", ...fraudRiskView, fraudRiskController.exportCsv);

const dataProvidersController = require("../controllers/dataProviders.controller");
const dataProvidersGuard = [protect, adminOnly(...HEAD_OFFICE_ROLES)];
router.get("/data-providers/overview", ...dataProvidersGuard, dataProvidersController.getOverview);
router.patch("/data-providers/config", ...dataProvidersGuard, dataProvidersController.updateConfig);
router.post("/data-providers/test-connection", ...dataProvidersGuard, dataProvidersController.testConnection);
router.post("/data-providers/refresh-balance", ...dataProvidersGuard, dataProvidersController.refreshBalance);
router.post("/data-providers/sync", ...dataProvidersGuard, dataProvidersController.syncPlans);
router.get("/data-providers/plans", ...dataProvidersGuard, dataProvidersController.listPlans);
router.get("/data-providers/transactions", ...dataProvidersGuard, dataProvidersController.listTransactions);
router.post("/data-providers/transactions/:id/requery", ...dataProvidersGuard, dataProvidersController.requeryTransaction);
router.post(
  "/data-providers/transactions/:id/refund",
  ...dataProvidersGuard,
  requireExplicitPermission("transactions.refund"),
  dataProvidersController.refundTransaction
);
router.post(
  "/data-providers/transactions/:id/mark-successful",
  ...dataProvidersGuard,
  requireExplicitPermission("transaction_intelligence.reconcile"),
  dataProvidersController.markTransactionSuccessful
);

module.exports = router;