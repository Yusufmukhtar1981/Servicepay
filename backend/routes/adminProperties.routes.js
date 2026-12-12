const express = require("express");
const { protect } = require("../middleware/auth.middleware");
const {
  loadStaffRole,
  requirePermission,
  STAFF_PERMISSIONS: P,
} = require("../middleware/staffPermission.middleware");
const controller = require("../controllers/properties.controller");

const router = express.Router();

const headOfficeOnly = (req, res, next) => {
  if (!req.staffAccess?.isHeadOffice) {
    return res.status(403).json({
      success: false,
      code: "HEAD_OFFICE_ONLY",
      message: "Properties Management is restricted to Head Office administrators.",
    });
  }
  return next();
};

const noStore = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  next();
};

router.use(protect, loadStaffRole, headOfficeOnly, noStore);

// Overview & Analytics
router.get("/overview", requirePermission(P.DASHBOARD_VIEW), controller.adminOverview);

// Property Moderation & Management
router.get("/listings", requirePermission(P.DASHBOARD_VIEW), controller.adminListProperties);
router.post(
  "/listings/:id/:action",
  requirePermission(P.SETTINGS_EDIT),
  controller.adminModerateProperty
);
router.put(
  "/listings/:id",
  requirePermission(P.SETTINGS_EDIT),
  (req, res, next) => {
    req.params.action = "EDIT";
    return controller.adminModerateProperty(req, res, next);
  }
);
router.delete(
  "/listings/:id",
  requirePermission(P.SETTINGS_EDIT),
  controller.adminDeleteProperty
);

// Agent Management
router.get("/agents", requirePermission(P.DASHBOARD_VIEW), controller.adminListAgents);
router.post(
  "/agents/:id/:action",
  requirePermission(P.SETTINGS_EDIT),
  controller.adminModerateAgent
);

// Pricing Management
router.get("/pricing", requirePermission(P.DASHBOARD_VIEW), controller.adminGetPricing);
router.put("/pricing", requirePermission(P.SETTINGS_EDIT), controller.adminUpdatePricing);

// Plans, Subscriptions & Payment History Management
router.get(
  "/plans-payments",
  requirePermission(P.DASHBOARD_VIEW),
  controller.adminPlansAndPayments
);
router.post(
  "/process-expiry",
  requirePermission(P.SETTINGS_EDIT),
  controller.adminProcessExpiry
);

// Fraud Prevention & Reported Listings
router.get("/reports", requirePermission(P.DASHBOARD_VIEW), controller.adminListReports);
router.post(
  "/reports/:id/review",
  requirePermission(P.SETTINGS_EDIT),
  controller.adminReviewReport
);

// Announcements to Properties Agents
router.post(
  "/announcements",
  requirePermission(P.SETTINGS_EDIT),
  controller.adminSendAnnouncement
);

module.exports = router;
