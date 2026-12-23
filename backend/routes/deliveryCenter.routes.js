const express = require("express");
const { protect } = require("../middleware/auth.middleware");
const { loadStaffRole, requirePermission } = require("../middleware/staffPermission.middleware");
const { STAFF_PERMISSIONS } = require("../config/staffPermissions");
const svc = require("../services/deliveryCenter.service");

const router = express.Router();

const wrap = (fn) => async (req, res) => {
  try {
    const data = await fn(req, res);
    if (!res.headersSent) {
      res.status(200).json({ success: true, data });
    }
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error("[DELIVERY_CENTER_ROUTE]", err);
    res.status(status).json({
      success: false,
      message: err.message || "Delivery Center request failed.",
      ...(err.code ? { code: err.code } : {}),
      ...(err.existingAccount ? { existingAccount: err.existingAccount } : {}),
    });
  }
};

// Public privacy-safe tracking lookup (masks phone numbers, exposes no internal staff/financial data)
router.get(
  "/public/track/:trackingNumber",
  wrap((req) => svc.publicTrackOrder(req.params.trackingNumber))
);

// All operational routes require authenticated staff with loaded role/territory
router.use(protect, loadStaffRole);

router.get("/dashboard", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.getDashboardSummary));
router.get("/branches", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.listAvailableBranches));
router.get("/customers", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.listOfficeCustomers));
router.get("/employees", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.listOfficeEmployees));

// Orders (Online + Offline)
router.get("/orders", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.listOrders));
router.post("/orders/offline", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_ORDERS_CREATE), wrap(svc.createOfflineOrder));
router.patch("/orders/:id", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_ORDERS_MANAGE), wrap(svc.editOrRescheduleOrder));
router.post("/orders/:id/assign", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_ORDERS_MANAGE), wrap(svc.assignOrReassignRider));
router.post("/orders/:id/status", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_ORDERS_MANAGE), wrap(svc.updateOrderStatus));
router.post("/orders/:id/reject-prohibited", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_ORDERS_MANAGE), wrap(svc.rejectProhibitedItemsOrder));
router.post("/orders/:id/confirm-payment", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_PAYMENTS_CONFIRM), wrap(svc.confirmOfflinePayment));

router.get("/orders/:id/receipt.pdf", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), async (req, res) => {
  try {
    const { buffer, filename } = await svc.getOrderDocumentPdf(req, "RECEIPT");
    const disp = req.query?.download === "1" ? "attachment" : "inline";
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `${disp}; filename="${filename}"`);
    res.set("Cache-Control", "no-store");
    res.status(200).send(buffer);
  } catch (err) {
    res.status(err.status || 500).json({ success: false, message: err.message || "Unable to generate receipt PDF." });
  }
});

router.get("/orders/:id/waybill.pdf", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), async (req, res) => {
  try {
    const { buffer, filename } = await svc.getOrderDocumentPdf(req, "WAYBILL");
    const disp = req.query?.download === "1" ? "attachment" : "inline";
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `${disp}; filename="${filename}"`);
    res.set("Cache-Control", "no-store");
    res.status(200).send(buffer);
  } catch (err) {
    res.status(err.status || 500).json({ success: false, message: err.message || "Unable to generate waybill PDF." });
  }
});

router.get("/orders/:id/receipt", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), async (req, res) => {
  try {
    const html = await svc.getOrderDocumentHtml(req, "RECEIPT");
    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "no-store");
    res.status(200).send(html);
  } catch (err) {
    res.status(err.status || 500).json({ success: false, message: err.message || "Unable to render receipt." });
  }
});

router.get("/orders/:id/waybill", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), async (req, res) => {
  try {
    const html = await svc.getOrderDocumentHtml(req, "WAYBILL");
    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "no-store");
    res.status(200).send(html);
  } catch (err) {
    res.status(err.status || 500).json({ success: false, message: err.message || "Unable to render waybill." });
  }
});

// Riders
router.get("/riders", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.listRiders));
router.get("/riders/:id", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.getRiderById));
router.post("/riders", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_RIDERS_MANAGE), wrap(svc.createRider));
router.post("/riders/link-account", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_RIDERS_MANAGE), wrap(svc.linkExistingAccountAsRider));
router.patch("/riders/:id", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_RIDERS_MANAGE), wrap(svc.updateRiderProfile));
router.post("/riders/:id/documents", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_RIDERS_MANAGE), wrap(svc.submitRiderDocuments));
router.post("/riders/:id/transfer-office", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_MANAGERS_MANAGE), wrap(svc.transferRiderBetweenOffices));

// Pricing, Delivery Price Calculator & Quotations
router.get("/pricing", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.getPricingOverview));
router.post("/pricing/calculate", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.calculateDeliveryPrice));
router.get("/quotations", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.listQuotations));
router.post("/quotations", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.createQuotation));
router.post("/quotations/:id/convert", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_ORDERS_CREATE), wrap(svc.convertQuotationToOrder));

// Financials, Expenses & Daily Cash Reconciliation
router.get("/expenses", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_FINANCE_VIEW), wrap(svc.listExpenses));
router.post("/expenses", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_EXPENSES_MANAGE), wrap(svc.recordExpense));
router.get("/reconciliations", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_FINANCE_VIEW), wrap(svc.listCashReconciliations));
router.post("/reconciliations", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_EXPENSES_MANAGE), wrap(svc.submitCashReconciliation));
router.get("/audit-logs", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_FINANCE_VIEW), wrap(svc.listAuditLogs));

// Reports & CSV Export
router.get("/reports/analytics", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.getAnalyticsReport));
router.get("/reports/export.csv", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_REPORTS_EXPORT), async (req, res) => {
  try {
    const csv = await svc.exportOrdersCsv(req);
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="servicepay-delivery-report-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.status(200).send(csv);
  } catch (err) {
    res.status(err.status || 500).json({ success: false, message: err.message || "Unable to export report." });
  }
});

// Customer Support, Complaints & Head Office Support Tickets
router.get("/complaints", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_SUPPORT_MANAGE), wrap(svc.listComplaints));
router.post("/complaints", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_SUPPORT_MANAGE), wrap(svc.createComplaint));
router.patch("/complaints/:id", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_SUPPORT_MANAGE), wrap(svc.updateComplaint));

router.get("/support-tickets", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.listSupportTickets));
router.post("/support-tickets", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.createSupportTicket));
router.post("/support-tickets/:id/reply", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.replySupportTicket));
router.patch("/support-tickets/:id", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.updateSupportTicket));

// Delivery Offices & Head Office Office Management
router.get("/offices", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW), wrap(svc.listOffices));
router.get("/offices/comparison", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_MANAGERS_MANAGE), wrap(svc.getOfficePerformanceComparison));
router.post("/offices", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_MANAGERS_MANAGE), wrap(svc.createOffice));
router.patch("/offices/:id", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_MANAGERS_MANAGE), wrap(svc.updateOffice));
router.post("/offices/:id/assign-manager", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_MANAGERS_MANAGE), wrap(svc.assignOrReplaceOfficeManager));

// Head Office Only: Delivery Manager Accounts & Territory Control
router.get("/managers", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_MANAGERS_MANAGE), wrap(svc.listDeliveryManagers));
router.post("/managers", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_MANAGERS_MANAGE), wrap(svc.createDeliveryManager));
router.patch("/managers/:id/territory", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_MANAGERS_MANAGE), wrap(svc.updateDeliveryManagerTerritory));
router.post("/managers/:id/transfer-office", requirePermission(STAFF_PERMISSIONS.DELIVERY_CENTER_MANAGERS_MANAGE), wrap(svc.transferManagerBetweenOffices));

module.exports = router;
