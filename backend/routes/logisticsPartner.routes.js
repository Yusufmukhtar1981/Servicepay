const express = require("express");
const { protect } = require("../middleware/auth.middleware");
const { loadStaffRole } = require("../middleware/staffPermission.middleware");
const {
  LogisticsPartner,
  PartnerBranch,
  PartnerMembership,
  PartnerRider,
  PartnerCustomer,
  PartnerDeliveryOrder,
  PartnerReceipt,
  PartnerPricing,
  PartnerBillingConfiguration,
  PartnerServiceCreditLedger,
  PartnerPlatformFee,
  PartnerPaymentRecord,
  PartnerExpense,
  PartnerComplaint,
  PartnerCollaboration,
  PartnerNotification,
  PartnerAuditLog,
} = require("../models/logisticsPartner.models");
const { findPartnerOrderForMember } = require("./printing.routes");
const {
  authenticatePartner,
  requirePartnerPermission,
  requireHeadOfficeOnly,
  writeAudit,
} = require("../services/logisticsPartner/lpnAuth.service");
const lpn = require("../services/logisticsPartner/lpnEngine.service");
const receiptSvc = require("../services/logisticsPartner/lpnReceipt.service");

const router = express.Router();

const wrap = (fn) => async (req, res) => {
  try {
    const data = await fn(req, res);
    if (!res.headersSent) res.status(200).json({ success: true, data });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error("[LPN_ROUTE]", err);
    res.status(status).json({
      success: false,
      message: err.message || "Logistics Partner Network request failed.",
      ...(err.code ? { code: err.code } : {}),
    });
  }
};

// ============================================================================
// 1. PUBLIC ENDPOINTS (NO LOGIN REQUIRED — STRICT PRIVACY & FEATURE FLAGS)
// ============================================================================

router.get("/public/config", wrap(async () => {
  const s = await lpn.getOrInitPlatformSettings();
  return {
    publicOnboardingEnabled: s.publicOnboardingEnabled,
    interstateNetworkEnabled: s.interstateNetworkEnabled,
    partnershipAgreementVersion: s.partnershipAgreementVersion,
    partnershipAgreementTemplate: s.partnershipAgreementTemplate,
    privacyNoticeTemplate: s.privacyNoticeTemplate,
    requiredComplianceDocuments: s.requiredComplianceDocuments,
  };
}));

router.post("/public/register", wrap((req) => lpn.submitPublicPartnerApplication({ body: req.body })));
router.get("/public/track/:trackingNumber", wrap((req) => lpn.getPublicTracking({ trackingNumber: req.params.trackingNumber })));
router.get("/public/booking/:slug", wrap((req) => lpn.getPublicPartnerBookingPage({ slug: req.params.slug })));
router.post("/public/booking/:slug/orders", wrap((req) => lpn.submitPublicPartnerBooking({ slug: req.params.slug, body: req.body })));

// Partner Portal Auth
router.post("/auth/login", wrap((req) => lpn.partnerLogin({ body: req.body })));
router.post("/auth/activate", wrap((req) => lpn.activatePartnerAccount({ body: req.body })));
router.post("/auth/forgot-password", wrap((req) => lpn.requestPartnerPasswordReset({ body: req.body })));
router.post("/auth/reset-password", wrap((req) => lpn.completePartnerPasswordReset({ body: req.body })));

// ============================================================================
// 2. AUTHENTICATED PARTNER PORTAL ENDPOINTS (STRICT SERVER-SIDE TENANT ISOLATION)
// ============================================================================

const p = express.Router();
p.use(authenticatePartner);

p.get("/me", wrap(async (req) => ({ member: req.partnerMember, partner: req.partner, mustChangePassword: Boolean(req.partnerMember?.mustChangePassword) })));
p.post("/change-password", wrap((req) => lpn.changePartnerPassword({ partnerMember: req.partnerMember, body: req.body })));
p.patch("/company-settings", requirePartnerPermission("MANAGE_COMPANY_SETTINGS"), wrap(async (req) => {
  const allowed = ["companyLogoUrl", "supportPhone", "officeAddress", "coverageAreas", "bankAccount", "podConfig", "interstateOptIn"];
  const patch = {};
  for (const k of allowed) if (req.body[k] !== undefined) patch[k] = req.body[k];
  const updated = await LogisticsPartner.findOneAndUpdate(
    { partnerId: req.tenantPartnerId },
    { $set: patch },
    { returnDocument: "after" }
  ).lean();
  await writeAudit({ partnerId: req.tenantPartnerId, actor: req.partnerMember, action: "COMPANY_SETTINGS_UPDATED", summary: "Updated partner company settings" });
  return updated;
}));

const COMPANY_WIDE_ROLES = new Set(["LOGISTICS_PARTNER_OWNER", "LOGISTICS_PARTNER_ADMIN"]);
function getEnforcedBranchId(req) {
  const m = req.partnerMember;
  if (!m) return null;
  if (COMPANY_WIDE_ROLES.has(m.role)) return req.query.branchId || null;
  if (m.role === "LOGISTICS_PARTNER_MANAGER" && !m.branchId) return req.query.branchId || null;
  return m.branchId ? String(m.branchId) : (req.query.branchId || null);
}

p.get("/dashboard", wrap((req) => lpn.getPartnerDashboard({
  tenantPartnerId: req.tenantPartnerId,
  partner: req.partner,
  partnerMember: req.partnerMember,
  query: req.query,
})));

// Branches
p.get("/branches", wrap((req) => {
  const q = { partnerId: req.tenantPartnerId };
  const branchScope = getEnforcedBranchId(req);
  if (branchScope && !COMPANY_WIDE_ROLES.has(req.partnerMember.role) && req.partnerMember.branchId) {
    q._id = branchScope;
  }
  return PartnerBranch.find(q).sort({ createdAt: -1 }).lean();
}));
p.post("/branches", requirePartnerPermission("CREATE_BRANCHES"), wrap((req) => lpn.createBranch(req)));

// Employees / Staff
p.get("/staff", wrap((req) => {
  const q = { partnerId: req.tenantPartnerId };
  const branchScope = getEnforcedBranchId(req);
  if (branchScope && !COMPANY_WIDE_ROLES.has(req.partnerMember.role) && req.partnerMember.branchId) {
    q.branchId = branchScope;
  }
  return PartnerMembership.find(q).select("-passwordHash -activationTokenHash -resetTokenHash").sort({ createdAt: -1 }).lean();
}));
p.post("/staff", requirePartnerPermission("MANAGE_COMPANY_SETTINGS"), wrap((req) => lpn.createStaffMember(req)));

// Riders
p.get("/riders", wrap((req) => {
  const q = { partnerId: req.tenantPartnerId };
  const branchScope = getEnforcedBranchId(req);
  if (branchScope) q.branchId = branchScope;
  return PartnerRider.find(q).sort({ createdAt: -1 }).lean();
}));
// A partner rider switches only their own availability.
p.post("/riders/me/availability", wrap(async (req) => {
  const status = String(req.body?.status || "").trim().toUpperCase();
  if (req.partnerMember.role !== "LOGISTICS_PARTNER_RIDER") { const e = new Error("Only riders can change their own availability."); e.status = 403; throw e; }
  if (!["AVAILABLE", "OFFLINE"].includes(status)) { const e = new Error("Status must be AVAILABLE or OFFLINE."); e.status = 400; throw e; }
  const rider = await PartnerRider.findOneAndUpdate(
    { partnerId: req.tenantPartnerId, membershipId: req.partnerMember._id, status: { $in: ["AVAILABLE", "BUSY", "OFFLINE"] } },
    { $set: { status } },
    { returnDocument: "after" }
  ).lean();
  if (!rider) { const e = new Error("Your rider profile is not active."); e.status = 403; throw e; }
  return rider;
}));
p.post("/riders", requirePartnerPermission("CREATE_RIDERS"), wrap((req) => lpn.createRider(req)));
p.patch("/riders/:id", requirePartnerPermission("CREATE_RIDERS"), wrap(async (req) => {
  const q = { _id: req.params.id, partnerId: req.tenantPartnerId };
  const branchScope = getEnforcedBranchId(req);
  if (branchScope && !COMPANY_WIDE_ROLES.has(req.partnerMember.role) && req.partnerMember.branchId) {
    q.branchId = branchScope;
  }
  const rider = await PartnerRider.findOneAndUpdate(
    q,
    { $set: { ...(req.body.status ? { status: req.body.status } : {}), ...(req.body.operatingArea !== undefined ? { operatingArea: req.body.operatingArea } : {}) } },
    { returnDocument: "after" }
  ).lean();
  if (!rider) { const e = new Error("Rider not found."); e.status = 404; throw e; }
  return rider;
}));

// Customers
p.get("/customers", wrap((req) => PartnerCustomer.find({ partnerId: req.tenantPartnerId }).sort({ updatedAt: -1 }).limit(200).lean()));

// Pricing
p.get("/pricing", wrap((req) => PartnerPricing.find({ partnerId: req.tenantPartnerId }).sort({ createdAt: -1 }).lean()));
p.post("/pricing", requirePartnerPermission("MANAGE_COMPANY_SETTINGS"), wrap((req) => PartnerPricing.create({ ...req.body, partnerId: req.tenantPartnerId })));
p.post("/pricing/quote", wrap((req) => lpn.calculateQuote(req)));

// Delivery Orders & Offline Draft Sync (strict tenant + branch isolation, optional pagination)
p.get("/orders", wrap(async (req) => {
  const q = { partnerId: req.tenantPartnerId };
  const branchScope = getEnforcedBranchId(req);
  if (branchScope) q.branchId = branchScope;
  if (req.query.status && String(req.query.status).toUpperCase() !== "ALL") q.status = String(req.query.status).toUpperCase();
  if (req.query.paymentStatus && String(req.query.paymentStatus).toUpperCase() !== "ALL") q.paymentStatus = String(req.query.paymentStatus).toUpperCase();
  if (req.query.deliveryType && String(req.query.deliveryType).toUpperCase() !== "ALL") q.deliveryType = String(req.query.deliveryType).toUpperCase();
  if (req.query.riderId) q.assignedRiderId = req.query.riderId;
  if (req.query.from || req.query.to) {
    q.createdAt = {};
    if (req.query.from) q.createdAt.$gte = new Date(req.query.from);
    if (req.query.to) {
      const endDt = new Date(req.query.to);
      endDt.setHours(23, 59, 59, 999);
      q.createdAt.$lte = endDt;
    }
  }
  if (req.query.search) {
    const rx = new RegExp(String(req.query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    q.$or = [
      { trackingNumber: rx },
      { senderName: rx },
      { receiverName: rx },
      { senderPhone: rx },
      { receiverPhone: rx },
      { pickupState: rx },
      { destinationState: rx },
      { assignedRiderName: rx },
    ];
  }
  if (req.partnerMember.role === "LOGISTICS_PARTNER_RIDER") {
    const rider = await PartnerRider.findOne({ partnerId: req.tenantPartnerId, membershipId: req.partnerMember._id }).lean();
    q.assignedRiderId = rider?._id || null;
  }
  if (String(req.query.paginated || "") === "1") {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 15));
    const [items, total] = await Promise.all([
      PartnerDeliveryOrder.find(q).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      PartnerDeliveryOrder.countDocuments(q),
    ]);
    return { items, total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) };
  }
  return PartnerDeliveryOrder.find(q).sort({ createdAt: -1 }).limit(200).lean();
}));

p.post("/orders", requirePartnerPermission("CREATE_ORDERS"), wrap((req) => lpn.createPartnerOrder(req)));
p.post("/orders/sync-drafts", requirePartnerPermission("CREATE_ORDERS"), wrap(async (req) => {
  const drafts = Array.isArray(req.body.drafts) ? req.body.drafts : [];
  const results = [];
  for (const draft of drafts) {
    try {
      const res = await lpn.createPartnerOrder({
        tenantPartnerId: req.tenantPartnerId,
        partner: req.partner,
        partnerMember: req.partnerMember,
        body: { ...draft, paymentStatus: "UNPAID", idempotencyKey: draft.clientDraftId || draft.idempotencyKey },
      });
      results.push({ clientDraftId: draft.clientDraftId, synced: true, deduplicated: res.deduplicated, trackingNumber: res.order.trackingNumber });
    } catch (err) {
      results.push({ clientDraftId: draft.clientDraftId, synced: false, error: err.message });
    }
  }
  return { syncedCount: results.filter((r) => r.synced).length, results };
}));

p.get("/orders/:id", wrap(async (req) => {
  const q = { _id: req.params.id, partnerId: req.tenantPartnerId };
  const branchScope = getEnforcedBranchId(req);
  if (branchScope && !COMPANY_WIDE_ROLES.has(req.partnerMember.role) && req.partnerMember.branchId) {
    q.branchId = branchScope;
  }
  const order = await PartnerDeliveryOrder.findOne(q).lean();
  if (!order) { const e = new Error("Order not found in your authorized scope."); e.status = 404; throw e; }
  return order;
}));

p.post("/orders/:id/status", wrap((req) => lpn.transitionOrderStatus(req)));

// Receipts (HTML, PDF A4 / 80mm / 58mm, SVG Image)
p.get("/orders/:id/receipt.html", requirePartnerPermission("PRINT_RECEIPTS"), async (req, res) => {
  try {
    const order = await findPartnerOrderForMember(req, req.params.id).catch((e) => { if (e.status === 404 || e.status === 400) return null; throw e; });
    if (!order) return res.status(404).send("Order not found.");
    const receipt = await PartnerReceipt.findOneAndUpdate(
      { partnerId: req.tenantPartnerId, orderId: order._id },
      { $inc: { reprintCount: 1 }, $set: { lastPrintedAt: new Date() } },
      { returnDocument: "after" }
    ).lean();
    res.set("Content-Type", "text/html; charset=utf-8");
    return res.status(200).send(receiptSvc.buildCoBrandedReceiptHtml({ partner: req.partner, order, receipt, format: req.query.format || "a4" }));
  } catch (err) {
    return res.status(500).send(err.message);
  }
});

p.get("/orders/:id/receipt.pdf", requirePartnerPermission("PRINT_RECEIPTS"), async (req, res) => {
  try {
    const order = await findPartnerOrderForMember(req, req.params.id).catch((e) => { if (e.status === 404 || e.status === 400) return null; throw e; });
    if (!order) return res.status(404).json({ success: false, message: "Order not found." });
    const receipt = await PartnerReceipt.findOne({ partnerId: req.tenantPartnerId, orderId: order._id }).lean();
    const pdf = await receiptSvc.generateCoBrandedReceiptPdf({ partner: req.partner, order, receipt, format: req.query.format || "a4" });
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `attachment; filename="receipt-${order.trackingNumber}-${req.query.format || "a4"}.pdf"`);
    return res.status(200).send(pdf);
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

p.get("/orders/:id/receipt.svg", requirePartnerPermission("PRINT_RECEIPTS"), async (req, res) => {
  try {
    const order = await findPartnerOrderForMember(req, req.params.id).catch((e) => { if (e.status === 404 || e.status === 400) return null; throw e; });
    if (!order) return res.status(404).send("Order not found.");
    const receipt = await PartnerReceipt.findOne({ partnerId: req.tenantPartnerId, orderId: order._id }).lean();
    res.set("Content-Type", "image/svg+xml; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="receipt-${order.trackingNumber}.svg"`);
    return res.status(200).send(receiptSvc.buildReceiptSvgImage({ partner: req.partner, order, receipt }));
  } catch (err) {
    return res.status(500).send(err.message);
  }
});

p.get("/orders/:id/receipt.png", requirePartnerPermission("PRINT_RECEIPTS"), async (req, res) => {
  try {
    const order = await findPartnerOrderForMember(req, req.params.id).catch((e) => { if (e.status === 404 || e.status === 400) return null; throw e; });
    if (!order) return res.status(404).json({ success: false, message: "Order not found." });
    const receipt = await PartnerReceipt.findOne({ partnerId: req.tenantPartnerId, orderId: order._id }).lean();
    const png = receiptSvc.generateReceiptPngBuffer({ partner: req.partner, order, receipt });
    res.set("Content-Type", "image/png");
    res.set("Content-Disposition", `attachment; filename="receipt-${order.trackingNumber}.png"`);
    return res.status(200).send(png);
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
});

// Payments, Expenses & Financial Export
p.post("/orders/:id/payments", requirePartnerPermission("CONFIRM_PAYMENTS"), wrap(async (req) => {
  const order = await PartnerDeliveryOrder.findOne({ _id: req.params.id, partnerId: req.tenantPartnerId });
  if (!order) { const e = new Error("Order not found."); e.status = 404; throw e; }
  const amount = Math.max(0, Number(req.body.amountNgn || 0));
  if (amount <= 0) { const e = new Error("Payment amount must be positive."); e.status = 400; throw e; }
  const rec = await PartnerPaymentRecord.create({
    partnerId: req.tenantPartnerId,
    branchId: order.branchId,
    orderId: order._id,
    trackingNumber: order.trackingNumber,
    amountNgn: amount,
    paymentMethod: req.body.paymentMethod || order.paymentMethod,
    paymentReference: String(req.body.paymentReference || ""),
    status: "CONFIRMED",
    confirmedByMemberId: req.partnerMember._id,
    confirmedByName: req.partnerMember.fullName,
    confirmedAt: new Date(),
    notes: String(req.body.notes || ""),
  });
  order.amountCollected = Number((order.amountCollected + amount).toFixed(2));
  order.outstandingAmount = Math.max(0, Number((order.totalAmount - order.amountCollected).toFixed(2)));
  order.paymentStatus = order.outstandingAmount <= 0 ? "PAID" : "PART_PAYMENT";
  await order.save();
  if (order.paymentStatus === "PAID") {
    await PartnerReceipt.updateOne({ partnerId: req.tenantPartnerId, orderId: order._id }, { $set: { documentKind: "RECEIPT" } });
  }
  return { paymentRecord: rec.toObject(), order: order.toObject() };
}));

p.get("/payments", requirePartnerPermission("VIEW_FINANCIAL_REPORTS"), wrap((req) => {
  const q = { partnerId: req.tenantPartnerId };
  const branchScope = getEnforcedBranchId(req);
  if (branchScope) q.branchId = branchScope;
  return PartnerPaymentRecord.find(q).sort({ confirmedAt: -1, createdAt: -1 }).limit(200).lean();
}));

p.get("/expenses", requirePartnerPermission("VIEW_FINANCIAL_REPORTS"), wrap((req) => {
  const q = { partnerId: req.tenantPartnerId };
  const branchScope = getEnforcedBranchId(req);
  if (branchScope) q.branchId = branchScope;
  return PartnerExpense.find(q).sort({ expenseDate: -1 }).lean();
}));
p.post("/expenses", requirePartnerPermission("MANAGE_EXPENSES"), wrap((req) => {
  const branchScope = getEnforcedBranchId(req);
  return PartnerExpense.create({
    partnerId: req.tenantPartnerId,
    branchId: branchScope || req.body.branchId || req.partnerMember.branchId || null,
    category: req.body.category || "OTHER",
    title: String(req.body.title || "Operating Expense").trim(),
    amountNgn: Math.max(0, Number(req.body.amountNgn || 0)),
    supportingDocumentUrl: String(req.body.supportingDocumentUrl || ""),
    notes: String(req.body.notes || ""),
    recordedByMemberId: req.partnerMember._id,
    recordedByName: req.partnerMember.fullName,
  });
}));

p.get("/billing", wrap(async (req) => {
  const [config, ledger, fees] = await Promise.all([
    PartnerBillingConfiguration.findOne({ partnerId: req.tenantPartnerId }).lean(),
    PartnerServiceCreditLedger.find({ partnerId: req.tenantPartnerId }).sort({ createdAt: -1 }).limit(100).lean(),
    PartnerPlatformFee.find({ partnerId: req.tenantPartnerId }).sort({ createdAt: -1 }).limit(100).lean(),
  ]);
  return {
    availableServiceCreditBalance: req.partner.serviceCreditBalance,
    outstandingPlatformFees: req.partner.outstandingPlatformFees,
    trialEndsAt: req.partner.trialEndsAt,
    config,
    ledger,
    fees,
  };
}));

// Complaints
p.get("/complaints", wrap((req) => PartnerComplaint.find({ partnerId: req.tenantPartnerId }).sort({ createdAt: -1 }).lean()));
p.post("/complaints", wrap((req) => PartnerComplaint.create({
  partnerId: req.tenantPartnerId,
  complaintReference: `CMP-${Date.now().toString(36).toUpperCase()}`,
  orderId: req.body.orderId || null,
  trackingNumber: String(req.body.trackingNumber || ""),
  customerName: String(req.body.customerName || "Customer").trim(),
  customerPhone: String(req.body.customerPhone || ""),
  category: req.body.category || "OTHER",
  description: String(req.body.description || "").trim(),
  history: [{ action: "CREATED", actorName: req.partnerMember.fullName, note: "Complaint logged" }],
})));
p.patch("/complaints/:id", wrap(async (req) => {
  const c = await PartnerComplaint.findOne({ _id: req.params.id, partnerId: req.tenantPartnerId });
  if (!c) { const e = new Error("Complaint not found."); e.status = 404; throw e; }
  if (req.body.status) c.status = req.body.status;
  if (req.body.resolutionNotes !== undefined) c.resolutionNotes = req.body.resolutionNotes;
  if (req.body.status === "RESOLVED") c.resolvedAt = new Date();
  c.history.push({ action: req.body.status || "UPDATED", actorName: req.partnerMember.fullName, note: req.body.resolutionNotes || "" });
  await c.save();
  return c.toObject();
}));

// Interstate Partner Network (complete collaboration lifecycle)
p.get("/interstate/discover", wrap((req) => lpn.discoverInterstatePartners({ tenantPartnerId: req.tenantPartnerId, query: req.query })));
p.get("/interstate/collaborations", wrap(async (req) => {
  const s = await lpn.getOrInitPlatformSettings();
  if (!s.interstateNetworkEnabled) {
    const e = new Error("Interstate Partner Network is currently disabled by ServicePay Head Office.");
    e.status = 403;
    e.code = "INTERSTATE_NETWORK_DISABLED";
    throw e;
  }
  return PartnerCollaboration.find({ $or: [{ originPartnerId: req.tenantPartnerId }, { destinationPartnerId: req.tenantPartnerId }] }).sort({ createdAt: -1 }).lean();
}));
p.post("/interstate/collaborations", wrap((req) => lpn.createInterstateCollaboration(req)));
p.post("/interstate/collaborations/:id/respond", wrap((req) => lpn.respondInterstateCollaboration(req)));
p.post("/interstate/collaborations/:id/handover", wrap((req) => lpn.recordInterstateHandover(req)));
p.post("/interstate/collaborations/:id/arrive", wrap((req) => lpn.recordInterstateArrival(req)));
p.post("/interstate/collaborations/:id/complete", wrap((req) => lpn.completeInterstateDelivery(req)));
p.post("/interstate/collaborations/:id/dispute", wrap((req) => lpn.reportInterstateDispute(req)));

// Notifications & Audit Logs
p.get("/notifications", wrap((req) => PartnerNotification.find({ partnerId: req.tenantPartnerId }).sort({ createdAt: -1 }).limit(100).lean()));
p.post("/notifications/mark-read", wrap(async (req) => {
  const res = await PartnerNotification.updateMany(
    { partnerId: req.tenantPartnerId, readAt: null },
    { $set: { readAt: new Date() } }
  );
  return { markedRead: res.modifiedCount || 0 };
}));
p.get("/audit-logs", wrap((req) => PartnerAuditLog.find({ partnerId: req.tenantPartnerId }).sort({ createdAt: -1 }).limit(100).lean()));

router.use("/portal", p);

// ============================================================================
// 3. HEAD OFFICE CONTROL CENTER ENDPOINTS (/api/logistics-partners/admin/*)
// ============================================================================

const ho = express.Router();
ho.use(protect, loadStaffRole, requireHeadOfficeOnly);

// Lightweight in-memory rate limiter for Head Office security/password actions (max 20 per 10 mins per admin)
const hoSecurityRateBuckets = new Map();
function rateLimitHoSecurity(req, res, next) {
  const key = `${req.user?._id || req.ip || "anon"}:${req.path}`;
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  const maxReqs = 20;
  const arr = (hoSecurityRateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
  if (arr.length >= maxReqs) {
    return res.status(429).json({
      success: false,
      message: "Too many password/security actions in a short window. Please wait a few minutes and try again.",
    });
  }
  arr.push(now);
  hoSecurityRateBuckets.set(key, arr);
  return next();
}

ho.get("/overview", wrap(lpn.getHeadOfficeOverview));
ho.get("/pending-count", wrap(lpn.getHeadOfficePendingCount));
ho.patch("/settings", wrap(lpn.updatePlatformSettings));
ho.get("/rankings", wrap(lpn.getPartnerPerformanceRankings));
ho.post("/partners", wrap(lpn.headOfficeCreatePartner));
ho.patch("/partners/:partnerId", wrap(lpn.headOfficeEditPartnerDetails));
ho.patch("/partners/:partnerId/status", wrap(lpn.headOfficeUpdatePartnerStatus));
ho.post("/partners/:partnerId/request-info", wrap(lpn.headOfficeRequestAdditionalInfo));
ho.post("/partners/:partnerId/reset-password", rateLimitHoSecurity, wrap(lpn.headOfficeResetPartnerPassword));
ho.post("/partners/:partnerId/force-password-change", rateLimitHoSecurity, wrap(lpn.headOfficeForcePasswordChange));
ho.post("/partners/:partnerId/revoke-sessions", rateLimitHoSecurity, wrap(lpn.headOfficeRevokePartnerSessions));
ho.post("/partners/:partnerId/notify", wrap(lpn.headOfficeSendPartnerNotification));
ho.get("/interstate", wrap(() => PartnerCollaboration.find().sort({ createdAt: -1 }).limit(150).lean()));
ho.post("/partners/:partnerId/credits", wrap((req) => lpn.creditPartnerServiceCredits({
  partnerId: req.params.partnerId,
  amountNgn: req.body.amountNgn,
  entryType: req.body.entryType || "CREDIT_PURCHASE",
  paymentChannel: req.body.paymentChannel || "HEAD_OFFICE_RECORDED",
  externalPaymentRef: req.body.externalPaymentRef || "",
  notes: req.body.notes || "",
  actor: req.user,
})));
ho.patch("/partners/:partnerId/billing", wrap(async (req) => {
  const cfg = await PartnerBillingConfiguration.findOneAndUpdate(
    { partnerId: String(req.params.partnerId).toUpperCase() },
    { $set: { ...req.body, updatedBy: req.user?._id || null } },
    { upsert: true, returnDocument: "after" }
  ).lean();
  await writeAudit({ partnerId: String(req.params.partnerId).toUpperCase(), actor: req.user, action: "BILLING_CONFIG_UPDATED", summary: "Head Office updated partner billing configuration" });
  return cfg;
}));
ho.get("/partners/:partnerId/details", wrap(lpn.getHeadOfficePartnerFullDetails));
ho.get("/partners/:partnerId/documents/:docIndex", async (req, res) => {
  try {
    const doc = await lpn.getHeadOfficePartnerDocument({ params: req.params, user: req.user });
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", doc.mimeType || "application/octet-stream");
    const safeName = String(doc.fileName || "document").replace(/[^a-zA-Z0-9._-]/g, "_");
    const disposition = req.query.download === "1" ? "attachment" : "inline";
    res.setHeader("Content-Disposition", `${disposition}; filename="${safeName}"`);
    return res.send(doc.buffer);
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, message: err.message || "Unable to load document." });
  }
});
ho.get("/complaints", wrap(() => PartnerComplaint.find().sort({ createdAt: -1 }).limit(150).lean()));
ho.get("/audit-logs", wrap(() => PartnerAuditLog.find().sort({ createdAt: -1 }).limit(150).lean()));

router.use("/admin", ho);

module.exports = router;
