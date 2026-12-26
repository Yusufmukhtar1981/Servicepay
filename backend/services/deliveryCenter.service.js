const crypto = require("crypto");
const { isOffline, OFFLINE_ASSIGNMENT_MESSAGE } = require("./riderAvailability.service");
const mongoose = require("mongoose");
const Delivery = require("../models/delivery.model");
const Branch = require("../models/branch.model");
const User = require("../models/user.model");
const {
  DeliveryOffice,
  DeliveryExpense,
  DeliveryCashReconciliation,
  DeliveryComplaint,
  DeliverySupportTicket,
  DeliveryQuotation,
  DeliveryAuditLog,
} = require("../models/deliveryCenter.models");
const LogisticsRoute = require("../models/logisticsRoute.model");
const commissionControl = require("../config/commissionControl");
const adminDeliveryPricingService = require("./adminDeliveryPricing.service");
const deliveryPricingService = require("./deliveryPricing.service");
const networkSettings = require("./riderNetwork.settings");
const riderAlertService = require("./riderDeliveryAlert.service");
const {
  validateProhibitedItemsDeclaration,
  validateProhibitedItemsRejectionReason,
} = require("./prohibitedItemsCompliance.service");
const {
  fail,
  normalizeState,
  ALLOWED_TRANSITIONS,
  getTerritoryContext,
  buildDeliveryTerritoryFilter,
  assertOrderInTerritory,
  assertBranchOrStateInTerritory,
  parseDateRange,
  resolveResponsibleOfficeAttribution,
  writeDeliveryAudit,
  generateManagerCode,
  generateTrackingNumber,
  generateQrSvgDataUrl,
  buildTrackingUrl,
  renderDocumentHtml,
} = require("./deliveryCenter.territory");
const officeService = require("./deliveryCenter.offices");
const riderService = require("./deliveryCenter.riders");

const roundMoney = (v) => Number((Number(v || 0) + Number.EPSILON).toFixed(2));
const cleanText = (v, max = 200) => String(v ?? "").trim().slice(0, max);

function maskPhone(phone) {
  const s = String(phone || "").trim();
  if (s.length <= 4) return "****";
  return `${s.slice(0, 4)}****${s.slice(-2)}`;
}

function buildTerritorySubFilter(req, fieldMap = {}) {
  const ctx = getTerritoryContext(req);
  if (ctx.isHeadOffice) {
    if (ctx.officeId && fieldMap.office !== false) {
      return { [fieldMap.office || "officeId"]: new mongoose.Types.ObjectId(ctx.officeId) };
    }
    return {};
  }
  // STRICT OFFICE-LEVEL ISOLATION: When a Delivery Manager is assigned to an office,
  // isolate complaints, expenses, reconciliations, quotations, support tickets, and audit logs
  // strictly to their verified officeId — never leak another office's records in the same state.
  if (ctx.assignedOfficeId && mongoose.isValidObjectId(ctx.assignedOfficeId) && fieldMap.office !== false) {
    return { [fieldMap.office || "officeId"]: new mongoose.Types.ObjectId(ctx.assignedOfficeId) };
  }
  return { _id: { $in: [] } };
}

function riderShareForOrder(order) {
  if (Number(order.riderCommissionAmount || 0) > 0) return roundMoney(order.riderCommissionAmount);
  const fee = Number(order.deliveryFee || 0);
  if (order.paymentStatus !== "PAID" || fee <= 0) return 0;
  // Preserve legacy CUSTOM 40% vs STANDARD 30% rules unless explicitly configured.
  const pct =
    order.pricingType === "STANDARD"
      ? 30
      : order.riderCommissionPercentageConfigured
      ? Number(order.riderCommissionValue || 40)
      : 40;
  return roundMoney((fee * pct) / 100);
}

/* =========================================================
 * 1. DASHBOARD OVERVIEW & KPIs
 * ========================================================= */
async function getDashboardSummary(req) {
  const range = parseDateRange(req.query);
  const dateFilter = range.start ? { createdAt: { $gte: range.start, $lte: range.end } } : {};
  const deliveryFilter = buildDeliveryTerritoryFilter(req, dateFilter);
  const expenseFilter = {
    ...buildTerritorySubFilter(req),
    status: { $ne: "VOIDED" },
    ...(range.start ? { incurredAt: { $gte: range.start, $lte: range.end } } : {}),
  };
  const riderFilter = riderService.buildRiderScopeFilter(req);

  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todayEnd = new Date();
  todayEnd.setHours(23, 59, 59, 999);
  const todayDeliveryFilter = buildDeliveryTerritoryFilter(req, { createdAt: { $gte: todayStart, $lte: todayEnd } });

  const [orders, todayDeliveriesCount, expenses, riders, openComplaints, recentOrders, identity] = await Promise.all([
    Delivery.find(deliveryFilter)
      .select(
        "trackingNumber senderName senderPhone receiverName receiverPhone orderSource deliveryScope status paymentStatus paymentMethod deliveryFee pricingType riderCommissionAmount riderCommissionValue riderCommissionPercentageConfigured servicepayProfit assignedRiderId riderName pickupState deliveryState branchId officeId officeSnapshot managerSnapshot createdAt deliveredAt"
      )
      .lean(),
    Delivery.countDocuments(todayDeliveryFilter),
    DeliveryExpense.find(expenseFilter).lean(),
    User.find(riderFilter).select("_id fullName name status availabilityStatus isAvailable isOnline state branchId deliveryOfficeId").lean(),
    DeliveryComplaint.countDocuments({
      ...buildTerritorySubFilter(req),
      status: { $in: ["OPEN", "IN_REVIEW", "ESCALATED"] },
    }),
    Delivery.find(deliveryFilter)
      .sort({ createdAt: -1 })
      .limit(12)
      .select("trackingNumber senderName senderPhone receiverName receiverPhone pickupAddress deliveryAddress pickupState deliveryState status paymentStatus paymentMethod orderSource deliveryScope deliveryFee riderName officeSnapshot managerSnapshot createdAt")
      .lean(),
    officeService.getAuthenticatedManagerAndOffice(req),
  ]);

  const statusCounts = {
    PENDING: 0, ASSIGNED: 0, ACCEPTED: 0, PICKED_UP: 0,
    IN_TRANSIT: 0, DELIVERED: 0, FAILED: 0, CANCELLED: 0, RETURNED: 0,
  };
  let onlineOrders = 0;
  let offlineOrders = 0;
  let onlineRevenue = 0;
  let offlineRevenue = 0;
  let localCount = 0;
  let interstateCount = 0;
  let localRevenue = 0;
  let interstateRevenue = 0;
  let totalRevenue = 0;
  let collectedPayments = 0;
  let outstandingPayments = 0;
  let refundedAmount = 0;
  let riderEarnings = 0;
  let companyEarnings = 0;
  const byPaymentMethod = { CASH: 0, POS: 0, BANK_TRANSFER: 0, WALLET: 0 };
  const dailyMap = new Map();
  const uniqueCustomerKeys = new Set();
  const riderPerfMap = new Map();
  let overdueUnassigned = 0;
  let unconfirmedOfflinePayments = 0;
  const nowMs = Date.now();

  for (const o of orders) {
    const st = String(o.status || "PENDING").toUpperCase();
    if (Object.prototype.hasOwnProperty.call(statusCounts, st)) statusCounts[st] += 1;

    const src = String(o.orderSource || (o.counter ? "OFFLINE_OFFICE" : "ONLINE_APP")).toUpperCase();
    const fee = Number(o.deliveryFee || 0);
    if (src === "ONLINE_APP") {
      onlineOrders += 1;
      if (st !== "CANCELLED") onlineRevenue += fee;
    } else {
      offlineOrders += 1;
      if (st !== "CANCELLED") offlineRevenue += fee;
    }

    const isInterstate =
      String(o.deliveryScope || "").toUpperCase() === "INTERSTATE" ||
      (o.pickupState && o.deliveryState && normalizeState(o.pickupState) !== normalizeState(o.deliveryState));
    if (isInterstate) {
      interstateCount += 1;
      if (st !== "CANCELLED") interstateRevenue += fee;
    } else {
      localCount += 1;
      if (st !== "CANCELLED") localRevenue += fee;
    }

    const cKey = String(o.senderPhone || o.senderName || "").trim().toLowerCase();
    if (cKey) uniqueCustomerKeys.add(cKey);
    const rKey = String(o.receiverPhone || o.receiverName || "").trim().toLowerCase();
    if (rKey) uniqueCustomerKeys.add(rKey);

    const payStatus = String(o.paymentStatus || "UNPAID").toUpperCase();
    const payMethod = String(o.paymentMethod || o.counter?.payment?.method || "WALLET").toUpperCase();

    let orderRiderShare = 0;
    if (st !== "CANCELLED") totalRevenue += fee;
    if (payStatus === "PAID") {
      collectedPayments += fee;
      if (Object.prototype.hasOwnProperty.call(byPaymentMethod, payMethod)) {
        byPaymentMethod[payMethod] += fee;
      }
      orderRiderShare = riderShareForOrder(o);
      riderEarnings += orderRiderShare;
      companyEarnings += Math.max(0, fee - orderRiderShare);
    } else if (payStatus === "REFUNDED") {
      refundedAmount += fee;
    } else if (st !== "CANCELLED") {
      outstandingPayments += fee;
      if (src !== "ONLINE_APP") unconfirmedOfflinePayments += 1;
    }

    if (o.assignedRiderId) {
      const rid = String(o.assignedRiderId);
      const rp = riderPerfMap.get(rid) || { riderId: rid, riderName: o.riderName || "Rider", totalAssigned: 0, delivered: 0, failed: 0, earned: 0 };
      rp.totalAssigned += 1;
      if (st === "DELIVERED") rp.delivered += 1;
      if (st === "FAILED") rp.failed += 1;
      rp.earned = roundMoney(rp.earned + orderRiderShare);
      riderPerfMap.set(rid, rp);
    }

    if (st === "PENDING" && !o.assignedRiderId && o.createdAt && nowMs - new Date(o.createdAt).getTime() > 30 * 60 * 1000) {
      overdueUnassigned += 1;
    }

    const dayKey = new Date(o.createdAt || Date.now()).toISOString().slice(0, 10);
    const bucket = dailyMap.get(dayKey) || { date: dayKey, orders: 0, delivered: 0, failed: 0, revenue: 0, collected: 0, expenses: 0 };
    bucket.orders += 1;
    if (st === "DELIVERED") bucket.delivered += 1;
    if (st === "FAILED" || st === "RETURNED") bucket.failed += 1;
    if (st !== "CANCELLED") bucket.revenue = roundMoney(bucket.revenue + fee);
    if (payStatus === "PAID") bucket.collected = roundMoney(bucket.collected + fee);
    dailyMap.set(dayKey, bucket);
  }

  let fuelExpenses = 0;
  let maintenanceExpenses = 0;
  let otherExpenses = 0;
  for (const e of expenses) {
    const amt = Number(e.amount || 0);
    if (e.category === "FUEL") fuelExpenses += amt;
    else if (e.category === "MAINTENANCE") maintenanceExpenses += amt;
    else otherExpenses += amt;
    const dayKey = new Date(e.incurredAt || e.createdAt || Date.now()).toISOString().slice(0, 10);
    const bucket = dailyMap.get(dayKey) || { date: dayKey, orders: 0, delivered: 0, failed: 0, revenue: 0, collected: 0, expenses: 0 };
    bucket.expenses = roundMoney(bucket.expenses + amt);
    dailyMap.set(dayKey, bucket);
  }
  const totalExpenses = roundMoney(fuelExpenses + maintenanceExpenses + otherExpenses);
  const netProfit = roundMoney(companyEarnings - totalExpenses);

  const onlineRiders = riders.filter((r) => {
    const st = String(r.status || "ACTIVE").toUpperCase();
    const av = String(r.availabilityStatus || "").toUpperCase();
    return st === "ACTIVE" && (av === "ONLINE" || av === "BUSY" || (!av && Boolean(r.isOnline || r.isAvailable)));
  }).length;
  const availableRiders = riders.filter((r) => {
    const st = String(r.status || "ACTIVE").toUpperCase();
    const av = String(r.availabilityStatus || "").toUpperCase();
    return st === "ACTIVE" && (av === "ONLINE" || (!av && r.isAvailable));
  }).length;
  const activeRiders = onlineRiders;
  const inactiveRiders = Math.max(0, riders.length - activeRiders);

  for (const r of riders) {
    const rid = String(r._id);
    if (!riderPerfMap.has(rid)) {
      riderPerfMap.set(rid, {
        riderId: rid,
        riderName: r.fullName || r.name || "Rider",
        totalAssigned: 0,
        delivered: 0,
        failed: 0,
        earned: 0,
      });
    } else if (r.fullName || r.name) {
      riderPerfMap.get(rid).riderName = r.fullName || r.name;
    }
  }
  const sortedDaily = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  const riderPerformance = [...riderPerfMap.values()].sort((a, b) => b.delivered - a.delivered || b.totalAssigned - a.totalAssigned);

  const alerts = [];
  if (overdueUnassigned > 0) {
    alerts.push({ severity: "HIGH", code: "OVERDUE_UNASSIGNED", message: `${overdueUnassigned} pending order(s) unassigned for over 30 minutes.` });
  }
  if (unconfirmedOfflinePayments > 0) {
    alerts.push({ severity: "MEDIUM", code: "UNCONFIRMED_OFFLINE_PAYMENTS", message: `${unconfirmedOfflinePayments} offline order(s) awaiting manual payment confirmation.` });
  }
  if (statusCounts.FAILED > 0) {
    alerts.push({ severity: "HIGH", code: "FAILED_DELIVERIES", message: `${statusCounts.FAILED} failed delivery order(s) require follow-up or return.` });
  }
  if (openComplaints > 0) {
    alerts.push({ severity: "MEDIUM", code: "OPEN_COMPLAINTS", message: `${openComplaints} customer support complaint(s) currently open.` });
  }

  return {
    period: range.period,
    range: { start: range.start, end: range.end },
    managerProfile: identity.managerProfile,
    assignedOffice: identity.assignedOffice,
    territory: getTerritoryContext(req),
    commissionControl: commissionControl.status(),
    kpis: {
      totalDeliveries: orders.length,
      todayDeliveries: todayDeliveriesCount,
      onlineOrders,
      offlineOrders,
      statusCounts,
      activeRiders,
      onlineRiders,
      availableRiders,
      inactiveRiders,
      totalRiders: riders.length,
      totalCustomers: uniqueCustomerKeys.size,
      totalRevenue: roundMoney(totalRevenue),
      collectedPayments: roundMoney(collectedPayments),
      outstandingPayments: roundMoney(outstandingPayments),
      refundedAmount: roundMoney(refundedAmount),
      riderEarnings: roundMoney(riderEarnings),
      companyEarnings: roundMoney(companyEarnings),
      fuelExpenses: roundMoney(fuelExpenses),
      maintenanceExpenses: roundMoney(maintenanceExpenses),
      otherExpenses: roundMoney(otherExpenses),
      totalExpenses,
      netProfit,
      byPaymentMethod: {
        CASH: roundMoney(byPaymentMethod.CASH),
        POS: roundMoney(byPaymentMethod.POS),
        BANK_TRANSFER: roundMoney(byPaymentMethod.BANK_TRANSFER),
        WALLET: roundMoney(byPaymentMethod.WALLET),
      },
    },
    chartSeries: sortedDaily,
    charts: {
      deliveryPerformance: sortedDaily.map((d) => ({ date: d.date, orders: d.orders, delivered: d.delivered, failed: d.failed })),
      revenueTrends: sortedDaily.map((d) => ({ date: d.date, revenue: d.revenue, collected: d.collected })),
      statusDistribution: statusCounts,
      onlineVsOffline: {
        onlineCount: onlineOrders,
        offlineCount: offlineOrders,
        onlineRevenue: roundMoney(onlineRevenue),
        offlineRevenue: roundMoney(offlineRevenue),
      },
      revenueVsExpenses: sortedDaily.map((d) => ({ date: d.date, revenue: d.collected, expenses: d.expenses, netRevenue: roundMoney(d.collected - d.expenses) })),
      riderPerformance,
      localVsInterstate: {
        localCount,
        interstateCount,
        localRevenue: roundMoney(localRevenue),
        interstateRevenue: roundMoney(interstateRevenue),
      },
    },
    recentOrders,
    alerts,
  };
}

/* =========================================================
 * 2. ONLINE & OFFLINE ORDERS + COMPLETE OPERATIONS
 * ========================================================= */
async function listOrders(req) {
  const { status, source, scope, paymentStatus, search, limit = 50, page = 1 } = req.query;
  const range = parseDateRange(req.query);
  const extra = {};
  if (range.start) extra.createdAt = { $gte: range.start, $lte: range.end };
  if (status && status !== "ALL") extra.status = String(status).toUpperCase();
  if (source && source !== "ALL") extra.orderSource = String(source).toUpperCase();
  if (scope && scope !== "ALL") extra.deliveryScope = String(scope).toUpperCase();
  if (paymentStatus && paymentStatus !== "ALL") extra.paymentStatus = String(paymentStatus).toUpperCase();
  if (search && String(search).trim()) {
    const q = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    extra.$or = [
      { trackingNumber: q },
      { senderName: q },
      { senderPhone: q },
      { receiverName: q },
      { receiverPhone: q },
      { pickupAddress: q },
      { deliveryAddress: q },
      { pickupState: q },
      { deliveryState: q },
      { packageName: q },
      { riderName: q },
    ];
  }

  const filter = buildDeliveryTerritoryFilter(req, extra);
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const safePage = Math.max(1, Number(page) || 1);

  const [items, total] = await Promise.all([
    Delivery.find(filter)
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit)
      .populate("branchId", "name state lga code")
      .populate("assignedRiderId", "fullName name phone email isAvailable isOnline")
      .lean(),
    Delivery.countDocuments(filter),
  ]);

  return {
    items: items.map((o) => ({
      ...o,
      trackingUrl: buildTrackingUrl(o.trackingNumber),
    })),
    total,
    page: safePage,
    limit: safeLimit,
  };
}

async function createOfflineOrder(req) {
  const b = req.body || {};
  const idempotencyKey = cleanText(b.idempotencyKey || req.headers["idempotency-key"], 128);
  if (idempotencyKey) {
    const existing = await Delivery.findOne({ idempotencyKey }).lean();
    if (existing) {
      return {
        order: existing,
        duplicatePrevented: true,
        trackingUrl: buildTrackingUrl(existing.trackingNumber),
        qrDataUrl: generateQrSvgDataUrl(buildTrackingUrl(existing.trackingNumber)),
      };
    }
  }

  const senderName = cleanText(b.senderName, 140);
  const senderPhone = cleanText(b.senderPhone, 32);
  const receiverName = cleanText(b.receiverName, 140);
  const receiverPhone = cleanText(b.receiverPhone, 32);
  const pickupAddress = cleanText(b.pickupAddress, 400);
  const deliveryAddress = cleanText(b.deliveryAddress, 400);
  const pickupState = normalizeState(b.pickupState || b.state);
  const deliveryState = normalizeState(b.deliveryState || b.pickupState || b.state);
  const pickupLga = cleanText(b.pickupLga || b.lga, 120);
  const deliveryLga = cleanText(b.deliveryLga || b.lga, 120);
  const packageName = cleanText(b.packageName || b.parcelDescription, 160);
  const packageDescription = cleanText(b.packageDescription || b.parcelDescription, 600);
  const packageQuantity = Math.max(1, Number(b.packageQuantity || b.quantity || 1));
  const packageWeight = Math.max(0, Number(b.packageWeight || b.weight || 0));
  const deliveryFee = Number(b.deliveryFee);
  const orderSource = ["OFFLINE_OFFICE", "OFFLINE_PHONE", "OFFLINE_WALK_IN"].includes(String(b.orderSource || "").toUpperCase())
    ? String(b.orderSource).toUpperCase()
    : "OFFLINE_WALK_IN";
  const deliveryScope =
    String(b.deliveryScope || "").toUpperCase() === "INTERSTATE" || (pickupState && deliveryState && pickupState !== deliveryState)
      ? "INTERSTATE"
      : "INTRASTATE";
  const serviceSpeed = String(b.serviceSpeed || "").toUpperCase() === "EXPRESS" ? "EXPRESS" : "STANDARD";
  const paymentMethod = String(b.paymentMethod || "CASH").toUpperCase();

  if (!senderName || !senderPhone || !receiverName || !receiverPhone || !pickupAddress || !deliveryAddress) {
    throw fail("Sender name/phone, receiver name/phone, and pickup/destination addresses are required.");
  }
  if (!pickupState) throw fail("Pickup state is required.");
  if (!packageName) throw fail("Parcel description/name is required.");
  if (!Number.isFinite(deliveryFee) || deliveryFee <= 0) throw fail("Enter a valid positive delivery fee.");
  if (!["CASH", "POS", "BANK_TRANSFER", "WALLET"].includes(paymentMethod)) {
    throw fail("Payment method must be CASH, POS, BANK_TRANSFER, or WALLET.");
  }
  networkSettings.offlineFee(deliveryFee, await networkSettings.read());

  const prohibitedItemsDeclaration = validateProhibitedItemsDeclaration(b, {
    channel: orderSource || "DELIVERY_MANAGER_OFFLINE",
    customerId: mongoose.isValidObjectId(b.customerId) ? b.customerId : null,
    staffId: req.user?._id || null,
    recordedByRole: req.user?.role || "STAFF",
  });

  // SECURITY: Staff must NEVER debit a customer wallet or auto-confirm payments without authorization/verification!
  if (paymentMethod === "WALLET") {
    throw fail(
      "Wallet payments cannot be debited by staff without valid customer authorization. Ask the customer to authorize payment from their ServicePay app, or collect via Cash, POS, or Bank Transfer.",
      403
    );
  }

  const branchId = mongoose.isValidObjectId(b.branchId) ? b.branchId : req.user.branchId || null;
  const requestedOfficeId = mongoose.isValidObjectId(b.officeId) ? b.officeId : req.user.deliveryOfficeId || null;
  assertBranchOrStateInTerritory(req, { officeId: requestedOfficeId, branchId, state: pickupState });

  const officeAttribution = await resolveResponsibleOfficeAttribution({
    officeId: requestedOfficeId,
    branchId,
    state: pickupState,
    fallbackManager: req.user,
  });

  const ctx = getTerritoryContext(req);
  if (deliveryScope === "INTERSTATE" && !ctx.allowInterstate) {
    throw fail("Your territory does not include Interstate delivery creation.", 403);
  }

  // Duplicate order guard (same sender/receiver/address/fee within 5 minutes)
  const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000);
  const recentDup = await Delivery.findOne({
    senderPhone,
    receiverPhone,
    pickupAddress,
    deliveryAddress,
    deliveryFee,
    status: { $ne: "CANCELLED" },
    createdAt: { $gte: fiveMinsAgo },
  }).lean();
  if (recentDup) {
    throw fail(`Duplicate order blocked: an identical order (${recentDup.trackingNumber}) was created less than 5 minutes ago.`, 409);
  }

  let branchDoc = null;
  if (branchId) {
    branchDoc = await Branch.findById(branchId).select("_id name state lga code").lean();
  }

  let riderDoc = null;
  if (mongoose.isValidObjectId(b.assignedRiderId)) {
    riderDoc = await User.findOne({ _id: b.assignedRiderId, role: "DELIVERY_RIDER" }).select("_id fullName name phone availabilityStatus").lean();
    if (!riderDoc) throw fail("Selected rider not found.", 404);
    if (isOffline(riderDoc)) throw fail(OFFLINE_ASSIGNMENT_MESSAGE, 409);
  }

  const trackingNumber = generateTrackingNumber(deliveryScope);
  const initialStatus = riderDoc ? "ASSIGNED" : "PENDING";
  const now = new Date();
  const assignmentEventId = riderDoc ? crypto.randomUUID() : null;

  // Payment ALWAYS starts UNPAID on creation — requires explicit verification step!
  const order = await Delivery.create({
    customerId: mongoose.isValidObjectId(b.customerId) ? b.customerId : undefined,
    priceBreakdown: { source: "NEGOTIATED", agreedFee: deliveryFee, createdByRole: req.user?.role || "STAFF" },
    prohibitedItemsDeclaration,
    branchId: branchDoc?._id || branchId || null,
    ...officeAttribution,
    counter: {
      createdBy: req.user._id,
      createdByName: req.user.fullName || req.user.name || req.user.email || "Delivery Manager",
      source: orderSource,
      branch: branchDoc ? { _id: branchDoc._id, name: branchDoc.name, state: branchDoc.state, lga: branchDoc.lga } : null,
      sender: { name: senderName, phone: senderPhone, address: pickupAddress, state: pickupState, lga: pickupLga },
      receiver: { name: receiverName, phone: receiverPhone, address: deliveryAddress, state: deliveryState, lga: deliveryLga },
      parcel: { description: packageDescription || packageName, quantity: packageQuantity, weightKg: packageWeight },
      deliveryFee,
      total: deliveryFee,
      payment: { method: paymentMethod, status: "UNPAID", reference: cleanText(b.paymentReference, 120) },
    },
    trackingNumber,
    idempotencyKey: idempotencyKey || undefined,
    pickupState,
    deliveryState,
    pickupLga,
    deliveryLga,
    pickupAddress,
    deliveryAddress,
    senderName,
    senderPhone,
    receiverName,
    receiverPhone,
    packageName,
    packageDescription,
    packageQuantity,
    packageWeight,
    parcelPhotoUrl: cleanText(b.parcelPhotoUrl, 1000),
    specialInstructions: cleanText(b.specialInstructions, 500),
    deliveryFee,
    pricingType: "CUSTOM",
    paymentMethod,
    paymentStatus: "UNPAID",
    paymentReference: cleanText(b.paymentReference, 120),
    orderSource,
    deliveryScope,
    serviceSpeed,
    status: initialStatus,
    assignedRiderId: riderDoc?._id || null,
    riderName: riderDoc ? riderDoc.fullName || riderDoc.name || "" : "",
    riderPhone: riderDoc?.phone || "",
    assignedBy: riderDoc ? req.user._id : null,
    assignedAt: riderDoc ? now : null,
    assignmentEventId,
    scheduledFor: b.scheduledFor ? new Date(b.scheduledFor) : null,
    assignmentHistory: riderDoc
      ? [{ riderId: riderDoc._id, previousRiderId: null, actorId: req.user._id, assignedAt: now, action: "ASSIGNED" }]
      : [],
    statusHistory: [
      {
        status: initialStatus,
        note: `Offline order (${orderSource}) created by ${req.user.fullName || req.user.name || req.user.email}. Payment pending verification.`,
        actorId: req.user._id,
        actorRole: req.staffAccess?.roleName || req.user.role,
        at: now,
      },
    ],
  });

  if (riderDoc) {
    riderAlertService
      .sendAssignmentAlertIfOnline({ riderId: riderDoc._id, delivery: order, assignmentEventId })
      .catch((err) => console.error("[DELIVERY_CENTER] rider alert error:", err.message));
  }

  await writeDeliveryAudit(req, {
    action: "OFFLINE_ORDER_CREATED",
    entityType: "Delivery",
    entityId: order._id,
    branchId: order.branchId,
    state: pickupState,
    summary: `Created ${orderSource} ${deliveryScope} order ${trackingNumber} (NGN ${deliveryFee}, ${paymentMethod}, UNPAID)`,
    metadata: { trackingNumber, orderSource, deliveryScope, deliveryFee, paymentMethod },
  });

  const trackingUrl = buildTrackingUrl(trackingNumber);
  return {
    order: order.toObject(),
    duplicatePrevented: false,
    trackingUrl,
    qrDataUrl: generateQrSvgDataUrl(trackingUrl),
  };
}

async function confirmOfflinePayment(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid delivery ID.");
  const order = await Delivery.findById(id);
  assertOrderInTerritory(req, order);

  const method = String(req.body?.paymentMethod || order.paymentMethod || "").toUpperCase();
  if (method === "WALLET") {
    throw fail("Wallet payments require customer authorization and cannot be manually confirmed by staff.", 403);
  }
  if (!["CASH", "POS", "BANK_TRANSFER"].includes(method)) {
    throw fail("Select CASH, POS, or BANK_TRANSFER to confirm offline payment.");
  }
  if (order.paymentStatus === "PAID") {
    throw fail("Duplicate payment blocked: this delivery order is already marked PAID.", 409);
  }
  if (order.status === "CANCELLED") {
    throw fail("Cannot confirm payment for a cancelled order.", 409);
  }

  const reference = cleanText(req.body?.paymentReference || order.paymentReference, 120);
  if ((method === "POS" || method === "BANK_TRANSFER") && !reference) {
    throw fail(`A payment reference/receipt number is required to confirm ${method} payment.`);
  }
  const amountReceived = Number(req.body?.amountReceived ?? order.deliveryFee);
  if (!Number.isFinite(amountReceived) || Math.abs(amountReceived - Number(order.deliveryFee)) > 0.01) {
    throw fail(`Confirmed amount must match the exact delivery fee (NGN ${order.deliveryFee}).`);
  }

  const now = new Date();
  order.paymentMethod = method;
  order.paymentStatus = "PAID";
  if (order.cashCollection?.collectedByRider) {
    order.cashCollection.verificationStatus = "VERIFIED";
    order.cashCollection.remittedToCompany = true;
    order.cashCollection.remittedAt = now;
    order.cashCollection.remittedByStaffId = req.user._id;
  }
  order.paymentReference = reference || `CASH-${order.trackingNumber}`;
  order.paymentConfirmedBy = req.user._id;
  order.paymentConfirmedAt = now;
  order.paidAt = now;
  if (order.counter) {
    order.counter = {
      ...order.counter,
      payment: {
        ...(order.counter.payment || {}),
        method,
        status: "PAID",
        reference: order.paymentReference,
        confirmedBy: req.user._id,
        confirmedAt: now,
        confirmationMode: "MANUAL_MANAGER_VERIFICATION",
      },
    };
  }
  order.statusHistory.push({
    status: order.status,
    note: `Manual payment verified (${method}, Ref: ${order.paymentReference}, NGN ${order.deliveryFee}).`,
    actorId: req.user._id,
    actorRole: req.staffAccess?.roleName || req.user.role,
    at: now,
  });
  await order.save();

  await writeDeliveryAudit(req, {
    action: "OFFLINE_PAYMENT_CONFIRMED",
    entityType: "Delivery",
    entityId: order._id,
    branchId: order.branchId,
    state: order.pickupState,
    summary: `Manually confirmed ${method} payment of NGN ${order.deliveryFee} for ${order.trackingNumber} (Ref: ${order.paymentReference})`,
    metadata: { trackingNumber: order.trackingNumber, method, reference: order.paymentReference, amount: order.deliveryFee },
  });

  // A delivered job whose cash has now been verified can settle the rider's share.
  if (order.status === "DELIVERED" && order.assignedRiderId) {
    await require("./riderCommission.service")
      .creditRiderCommissionIfEligible({ deliveryId: order._id })
      .catch((error) => console.error("[DELIVERY_CENTER] rider earnings pending:", error.message));
  }

  return order.toObject();
}

async function assignOrReassignRider(req) {
  const { id } = req.params;
  const { riderId, note } = req.body || {};
  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(riderId)) {
    throw fail("Valid delivery ID and rider ID are required.");
  }
  const [order, rider] = await Promise.all([
    Delivery.findById(id),
    User.findOne({ _id: riderId, role: "DELIVERY_RIDER" }),
  ]);
  assertOrderInTerritory(req, order);
  if (!rider) throw fail("Rider account not found.", 404);
  riderService.assertRiderInOfficeScope(req, rider);
  if (String(rider.status || "ACTIVE").toUpperCase() !== "ACTIVE") {
    throw fail("Cannot assign an inactive or suspended rider.", 409);
  }
  if (String(order.assignedRiderId || "") !== String(rider._id) && isOffline(rider)) {
    throw fail(OFFLINE_ASSIGNMENT_MESSAGE, 409);
  }
  if (["DELIVERED", "CANCELLED", "RETURNED"].includes(order.status)) {
    throw fail(`Cannot assign a rider to a ${order.status} delivery.`, 409);
  }

  const prevRiderId = order.assignedRiderId;
  const prevEventId = order.assignmentEventId;
  const isReassign = Boolean(prevRiderId && String(prevRiderId) !== String(rider._id));
  const now = new Date();
  const assignmentEventId = crypto.randomUUID();

  order.assignedRiderId = rider._id;
  order.riderName = rider.fullName || rider.name || "";
  order.riderPhone = rider.phone || "";
  order.assignedBy = req.user._id;
  order.assignedAt = now;
  order.assignmentEventId = assignmentEventId;
  if (order.status === "PENDING" || order.status === "FAILED") {
    order.status = "ASSIGNED";
  }
  order.assignmentHistory.push({
    riderId: rider._id,
    previousRiderId: prevRiderId || null,
    actorId: req.user._id,
    assignedAt: now,
    action: isReassign ? "REASSIGNED" : "ASSIGNED",
  });
  order.statusHistory.push({
    status: order.status,
    note: cleanText(note, 300) || `${isReassign ? "Reassigned" : "Assigned"} to rider ${order.riderName}.`,
    actorId: req.user._id,
    actorRole: req.staffAccess?.roleName || req.user.role,
    at: now,
  });
  await order.save();

  if (isReassign && prevRiderId) {
    riderAlertService
      .sendAssignmentCancellation({ riderId: prevRiderId, delivery: order, assignmentEventId: prevEventId })
      .catch(() => {});
  }
  riderAlertService
    .sendAssignmentAlertIfOnline({ riderId: rider._id, delivery: order, assignmentEventId })
    .catch((err) => console.error("[DELIVERY_CENTER] rider alert error:", err.message));

  await writeDeliveryAudit(req, {
    action: isReassign ? "ORDER_REASSIGNED" : "ORDER_ASSIGNED",
    entityType: "Delivery",
    entityId: order._id,
    branchId: order.branchId,
    state: order.pickupState,
    summary: `${isReassign ? "Reassigned" : "Assigned"} ${order.trackingNumber} to ${order.riderName}`,
    metadata: { trackingNumber: order.trackingNumber, riderId: rider._id, previousRiderId: prevRiderId },
  });

  return order.toObject();
}

async function updateOrderStatus(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid delivery ID.");
  const order = await Delivery.findById(id).select("+proofOfDelivery.otpCodeHash");
  assertOrderInTerritory(req, order);

  const nextStatus = String(req.body?.status || "").trim().toUpperCase();
  const note = cleanText(req.body?.note || req.body?.reason, 400);
  const allowed = ALLOWED_TRANSITIONS[order.status] || [];
  if (!allowed.includes(nextStatus)) {
    throw fail(`Invalid status transition from ${order.status} to ${nextStatus}. Allowed: ${allowed.join(", ") || "none"}.`, 409);
  }

  const now = new Date();
  if (nextStatus === "CANCELLED") {
    if (!note) throw fail("A cancellation reason is required.");
    order.cancelledAt = now;
    order.cancellationReason = note;
  } else if (nextStatus === "FAILED") {
    if (!note) throw fail("A failed delivery reason is required.");
    order.failedAt = now;
    order.failureReason = note;
  } else if (nextStatus === "RETURNED") {
    if (!note) throw fail("A parcel return reason is required.");
    order.returnedAt = now;
    order.returnReason = note;
  } else if (nextStatus === "ACCEPTED") {
    order.acceptedAt = now;
    order.riderAcceptedAt = now;
  } else if (nextStatus === "PICKED_UP") {
    order.pickedUpAt = now;
  } else if (nextStatus === "IN_TRANSIT") {
    order.inTransitAt = now;
  } else if (nextStatus === "DELIVERED") {
    const pod = req.body?.proofOfDelivery || {};
    const method = String(pod.method || "NONE").toUpperCase();
    if (!["OTP", "SIGNATURE", "PHOTO", "NONE"].includes(method)) {
      throw fail("Proof of delivery method must be OTP, SIGNATURE, or PHOTO.");
    }
    if (method === "OTP" && order.proofOfDelivery?.otpCodeHash) {
      const suppliedHash = crypto.createHash("sha256").update(String(pod.otpCode || "").trim()).digest("hex");
      if (suppliedHash !== order.proofOfDelivery.otpCodeHash) {
        throw fail("Invalid delivery OTP code.", 400);
      }
    }
    order.deliveredAt = now;
    order.proofOfDelivery = {
      ...(order.proofOfDelivery ? order.proofOfDelivery.toObject() : {}),
      method,
      otpVerifiedAt: method === "OTP" ? now : order.proofOfDelivery?.otpVerifiedAt || null,
      signatureName: cleanText(pod.signatureName, 140),
      signatureData: cleanText(pod.signatureData, 20000),
      photoUrl: cleanText(pod.photoUrl, 1000),
      capturedAt: now,
      capturedBy: req.user._id,
    };
  }

  const prevStatus = order.status;
  order.status = nextStatus;
  order.statusHistory.push({
    status: nextStatus,
    note: note || `Status updated from ${prevStatus} to ${nextStatus}.`,
    actorId: req.user._id,
    actorRole: req.staffAccess?.roleName || req.user.role,
    at: now,
  });
  await order.save();

  await writeDeliveryAudit(req, {
    action: "ORDER_STATUS_UPDATED",
    entityType: "Delivery",
    entityId: order._id,
    branchId: order.branchId,
    state: order.pickupState,
    summary: `Updated ${order.trackingNumber} from ${prevStatus} to ${nextStatus}`,
    metadata: { trackingNumber: order.trackingNumber, prevStatus, nextStatus, note },
  });

  const result = order.toObject();
  if (result.proofOfDelivery) delete result.proofOfDelivery.otpCodeHash;
  return result;
}

async function editOrRescheduleOrder(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid delivery ID.");
  const order = await Delivery.findById(id);
  assertOrderInTerritory(req, order);
  if (["DELIVERED", "CANCELLED", "RETURNED"].includes(order.status)) {
    throw fail(`Cannot edit a ${order.status} delivery order.`, 409);
  }

  const b = req.body || {};
  const changed = [];
  for (const field of ["pickupAddress", "deliveryAddress", "receiverName", "receiverPhone", "specialInstructions", "packageDescription"]) {
    if (b[field] !== undefined && cleanText(b[field], 500) !== String(order[field] || "")) {
      order[field] = cleanText(b[field], 500);
      changed.push(field);
    }
  }
  if (b.scheduledFor !== undefined) {
    order.scheduledFor = b.scheduledFor ? new Date(b.scheduledFor) : null;
    changed.push("scheduledFor");
  }
  if (changed.length === 0) return order.toObject();

  order.statusHistory.push({
    status: order.status,
    note: `Order updated (${changed.join(", ")}).`,
    actorId: req.user._id,
    actorRole: req.staffAccess?.roleName || req.user.role,
    at: new Date(),
  });
  await order.save();

  await writeDeliveryAudit(req, {
    action: "ORDER_EDITED",
    entityType: "Delivery",
    entityId: order._id,
    branchId: order.branchId,
    state: order.pickupState,
    summary: `Edited ${order.trackingNumber}: ${changed.join(", ")}`,
    metadata: { trackingNumber: order.trackingNumber, changed },
  });
  return order.toObject();
}

async function getOrderDocumentHtml(req, docType) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid delivery ID.");
  const order = await Delivery.findById(id).lean();
  assertOrderInTerritory(req, order);
  const { renderDeliveryDocumentHtml } = require("./deliveryDocument.service");
  return renderDeliveryDocumentHtml(order, {
    docType,
    format: req.query?.format || "a4",
    autoPrint: req.query?.print === "1" || req.query?.print === "true",
  });
}

async function getOrderDocumentPdf(req, docType) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid delivery ID.");
  const order = await Delivery.findById(id).lean();
  assertOrderInTerritory(req, order);
  const { generateDeliveryDocumentPdf, normalizeFormat, normalizeDocType } = require("./deliveryDocument.service");
  const format = normalizeFormat(req.query?.format);
  const type = normalizeDocType(docType);
  const buffer = await generateDeliveryDocumentPdf(order, { docType: type, format });
  const safeTracking = String(order.trackingNumber || order._id || "order").replace(/[^A-Za-z0-9_-]/g, "_");
  const filename = `servicepay-${type.toLowerCase()}-${safeTracking}-${format}.pdf`;
  return { buffer, filename };
}

async function publicTrackOrder(trackingNumber) {
  const code = cleanText(trackingNumber, 64).toUpperCase();
  if (!code) throw fail("Tracking number is required.");
  const order = await Delivery.findOne({ trackingNumber: code })
    .select(
      "trackingNumber status deliveryScope orderSource pickupState deliveryState packageName paymentStatus createdAt assignedAt pickedUpAt inTransitAt deliveredAt cancelledAt failedAt returnedAt statusHistory senderPhone receiverPhone"
    )
    .lean();
  if (!order) throw fail("Tracking number not found.", 404);
  return {
    trackingNumber: order.trackingNumber,
    status: order.status,
    deliveryScope: order.deliveryScope || "INTRASTATE",
    pickupState: order.pickupState,
    deliveryState: order.deliveryState,
    packageName: order.packageName,
    paymentStatus: order.paymentStatus,
    senderPhoneMasked: maskPhone(order.senderPhone),
    receiverPhoneMasked: maskPhone(order.receiverPhone),
    timestamps: {
      createdAt: order.createdAt,
      assignedAt: order.assignedAt,
      pickedUpAt: order.pickedUpAt,
      inTransitAt: order.inTransitAt,
      deliveredAt: order.deliveredAt,
      cancelledAt: order.cancelledAt,
      failedAt: order.failedAt,
      returnedAt: order.returnedAt,
    },
    history: (order.statusHistory || []).map((h) => ({ status: h.status, note: h.note, at: h.at })),
  };
}

/* =========================================================
 * 3. RIDER MANAGEMENT (REAL-ONLY GPS, NEVER SIMULATED)
 * ========================================================= */
async function listRiders(req) {
  const filter = { role: "DELIVERY_RIDER", ...buildTerritorySubFilter(req) };
  const riders = await User.find(filter)
    .select(
      "_id fullName name email phone state lga branchId status isAvailable isOnline currentLocation riderProfile riderWalletBalance createdAt"
    )
    .populate("branchId", "name state code")
    .sort({ createdAt: -1 })
    .lean();

  const riderIds = riders.map((r) => r._id);
  const stats = await Delivery.aggregate([
    { $match: { assignedRiderId: { $in: riderIds } } },
    {
      $group: {
        _id: "$assignedRiderId",
        totalAssigned: { $sum: 1 },
        delivered: { $sum: { $cond: [{ $eq: ["$status", "DELIVERED"] }, 1, 0] } },
        failed: { $sum: { $cond: [{ $eq: ["$status", "FAILED"] }, 1, 0] } },
        inProgress: {
          $sum: { $cond: [{ $in: ["$status", ["ASSIGNED", "ACCEPTED", "PICKED_UP", "IN_TRANSIT"]] }, 1, 0] },
        },
        earnedTotal: {
          $sum: { $cond: [{ $eq: ["$paymentStatus", "PAID"] }, { $ifNull: ["$riderCommissionAmount", 0] }, 0] },
        },
      },
    },
  ]);
  const statMap = new Map(stats.map((s) => [String(s._id), s]));

  return riders.map((r) => {
    const st = statMap.get(String(r._id)) || { totalAssigned: 0, delivered: 0, failed: 0, inProgress: 0, earnedTotal: 0 };
    const coords = r.currentLocation?.coordinates;
    const hasRealGps =
      r.riderProfile?.gpsConsentGranted === true &&
      Array.isArray(coords) &&
      coords.length === 2 &&
      (Number(coords[0]) !== 0 || Number(coords[1]) !== 0);

    return {
      _id: r._id,
      fullName: r.fullName || r.name || "",
      email: r.email || "",
      phone: r.phone || "",
      state: r.state || "",
      lga: r.lga || "",
      branch: r.branchId || null,
      status: r.status || "ACTIVE",
      isAvailable: Boolean(r.isAvailable),
      isOnline: Boolean(r.isOnline),
      riderProfile: r.riderProfile || { verificationStatus: "PENDING", documents: [] },
      walletBalance: roundMoney(r.riderWalletBalance || 0),
      performance: {
        ...st,
        completionRate: st.totalAssigned > 0 ? roundMoney((st.delivered / st.totalAssigned) * 100) : 0,
      },
      // NEVER display simulated GPS locations as real locations!
      gps: hasRealGps
        ? {
            status: "LIVE_CONSENTED",
            longitude: Number(coords[0]),
            latitude: Number(coords[1]),
          }
        : {
            status: "UNAVAILABLE",
            message: "No verified live GPS telemetry from rider app.",
          },
    };
  });
}

async function updateRiderProfile(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid rider ID.");
  const rider = await User.findOne({ _id: id, role: "DELIVERY_RIDER" });
  if (!rider) throw fail("Rider not found.", 404);
  assertBranchOrStateInTerritory(req, { branchId: rider.branchId, state: rider.state });

  const b = req.body || {};
  if (typeof b.isAvailable === "boolean") rider.isAvailable = b.isAvailable;
  if (b.status && ["ACTIVE", "SUSPENDED"].includes(String(b.status).toUpperCase())) {
    rider.status = String(b.status).toUpperCase();
  }
  const current = rider.riderProfile ? rider.riderProfile.toObject() : {};
  rider.riderProfile = {
    ...current,
    ...(b.motorcyclePlate !== undefined ? { motorcyclePlate: cleanText(b.motorcyclePlate, 32).toUpperCase() } : {}),
    ...(b.motorcycleModel !== undefined ? { motorcycleModel: cleanText(b.motorcycleModel, 80) } : {}),
    ...(b.licenseNumber !== undefined ? { licenseNumber: cleanText(b.licenseNumber, 64) } : {}),
    ...(b.verificationStatus && ["PENDING", "VERIFIED", "REJECTED"].includes(String(b.verificationStatus).toUpperCase())
      ? {
          verificationStatus: String(b.verificationStatus).toUpperCase(),
          verifiedBy: req.user._id,
          verifiedAt: new Date(),
        }
      : {}),
    ...(Array.isArray(b.documents)
      ? {
          documents: b.documents.slice(0, 10).map((d) => ({
            docType: cleanText(d.docType, 60),
            label: cleanText(d.label, 120),
            reference: cleanText(d.reference, 200),
            uploadedAt: d.uploadedAt ? new Date(d.uploadedAt) : new Date(),
          })),
        }
      : {}),
  };
  await rider.save();

  await writeDeliveryAudit(req, {
    action: "RIDER_PROFILE_UPDATED",
    entityType: "User",
    entityId: rider._id,
    branchId: rider.branchId,
    state: rider.state,
    summary: `Updated rider ${rider.fullName || rider.name || rider.phone} profile/verification`,
    metadata: { verificationStatus: rider.riderProfile.verificationStatus, isAvailable: rider.isAvailable, status: rider.status },
  });

  return rider.toObject();
}

/* =========================================================
 * 4. PRICING, DELIVERY PRICE CALCULATOR & QUOTATIONS
 *    (REAL PRODUCTION DB PRICING — NEVER FAKE ₦0.00 FALLBACK)
 * ========================================================= */
async function getPricingOverview(req) {
  let existing = {};
  let intra = null;
  let routes = [];
  try {
    existing = await adminDeliveryPricingService.overview();
    intra = existing?.intraState || null;
    routes = Array.isArray(existing?.routes) ? existing.routes : [];
  } catch (err) {
    existing = { error: err.message };
  }

  const activeRoutes = routes.filter((r) => String(r.status || "").toUpperCase() === "ACTIVE");
  const intraPrice = intra && Number.isFinite(Number(intra.price)) && Number(intra.price) > 0
    ? roundMoney(intra.price)
    : null;

  const weightRoutes = activeRoutes.filter((r) => Number(r.pricePerKg || 0) > 0 || r.weightPricingMode === "PER_KG");
  const distanceRoutes = activeRoutes.filter((r) => Number(r.pricePerKm || 0) > 0 || r.pricingMode === "DISTANCE");
  const expressRoutes = activeRoutes.filter((r) => Number(r.expressFee || r.expressSurcharge || 0) > 0);
  const additionalChargeRoutes = activeRoutes.filter((r) => Number(r.handlingFee || r.insuranceFee || 0) > 0);

  return {
    commissionControl: commissionControl.status(),
    canManagePricing: getTerritoryContext(req).isHeadOffice || getTerritoryContext(req).canManagePricing,
    intraStateStandardFee: intraPrice, // null when not configured — NEVER fake 0
    intraState: {
      configured: intraPrice !== null,
      price: intraPrice,
      version: intra?.version ?? 0,
      updatedAt: intra?.updatedAt || null,
    },
    interstate: {
      configured: activeRoutes.length > 0,
      activeRouteCount: activeRoutes.length,
      routes: activeRoutes.map((r) => ({
        _id: r._id,
        name: r.name || `${r.originState} -> ${r.destinationState}`,
        originState: r.originState,
        destinationState: r.destinationState,
        pricingMode: r.pricingMode || "FIXED",
        baseFare: Number.isFinite(Number(r.baseFare)) && Number(r.baseFare) > 0 ? roundMoney(r.baseFare) : null,
        weightPricingMode: r.weightPricingMode || "LEGACY",
        pricePerKg: Number(r.pricePerKg || 0) > 0 ? roundMoney(r.pricePerKg) : null,
        expressFee: Number(r.expressFee || r.expressSurcharge || 0) > 0 ? roundMoney(r.expressFee || r.expressSurcharge) : null,
        status: r.status,
        updatedAt: r.updatedAt || null,
      })),
    },
    pricingModels: {
      standardDelivery: { configured: intraPrice !== null, price: intraPrice, label: "Standard Intra-State Delivery" },
      interstateDelivery: { configured: activeRoutes.length > 0, activeRoutes: activeRoutes.length, label: "Interstate Route Delivery" },
      distanceBased: { configured: distanceRoutes.length > 0, count: distanceRoutes.length, label: "Distance-Based Pricing" },
      zoneBased: { configured: activeRoutes.length > 0, count: activeRoutes.length, label: "Zone / State-Pair Pricing" },
      weightBased: { configured: weightRoutes.length > 0, count: weightRoutes.length, label: "Weight-Based Pricing" },
      expressDelivery: { configured: expressRoutes.length > 0, count: expressRoutes.length, label: "Express Delivery Surcharge" },
      additionalCharges: { configured: additionalChargeRoutes.length > 0, count: additionalChargeRoutes.length, label: "Additional Handling / Insurance Charges" },
    },
    existingCatalog: existing,
    pricingModelsSupported: ["INTRASTATE", "INTERSTATE", "DISTANCE_BASED", "ZONE_BASED", "WEIGHT_BASED", "EXPRESS", "STANDARD"],
  };
}

async function computeQuoteFromApprovedPricing(body = {}) {
  const pickupState = normalizeState(body.pickupState);
  const destinationState = normalizeState(body.destinationState || body.deliveryState);
  if (!pickupState || !destinationState) {
    throw fail("Pickup state and destination state are required to calculate delivery price.", 400);
  }
  const deliveryType = String(body.deliveryType || body.serviceSpeed || "STANDARD").trim().toUpperCase();
  const packageType = cleanText(body.packageType || "PARCEL", 60) || "PARCEL";
  const packageWeight = Math.max(0.1, Number(body.packageWeight ?? body.weightKg ?? 1) || 1);
  const distanceKm = Math.max(0, Number(body.distanceKm ?? body.distance ?? 0) || 0);
  const isInterstate = pickupState !== destinationState || String(body.deliveryScope || "").toUpperCase() === "INTERSTATE";
  const deliveryScope = isInterstate ? "INTERSTATE" : "INTRASTATE";

  if (!isInterstate) {
    const intra = await deliveryPricingService.intraState();
    const baseFee = intra && Number(intra.price) > 0 ? roundMoney(intra.price) : null;
    if (baseFee === null) {
      return {
        pricingConfigured: false,
        deliveryScope,
        pickupState,
        destinationState,
        deliveryType,
        packageType,
        packageWeight,
        distanceKm,
        baseFee: null,
        weightSurcharge: 0,
        expressSurcharge: 0,
        additionalCharges: 0,
        totalFee: null,
        pricingSource: "NOT_CONFIGURED",
        message: "Intra-state delivery pricing is not configured. Please contact Head Office.",
      };
    }
    return {
      pricingConfigured: true,
      deliveryScope,
      pickupState,
      destinationState,
      deliveryType,
      packageType,
      packageWeight,
      distanceKm,
      baseFee,
      weightSurcharge: 0,
      expressSurcharge: 0,
      additionalCharges: 0,
      totalFee: baseFee,
      pricingSource: `GLOBAL_INTRA_STATE_V${intra.version || 0}`,
      message: `Approved intra-state tariff (${pickupState}).`,
    };
  }

  // Interstate route lookup (case-insensitive state match)
  const route = await LogisticsRoute.findOne({
    originState: new RegExp(`^${pickupState.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
    destinationState: new RegExp(`^${destinationState.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
    status: "ACTIVE",
    isArchived: { $ne: true },
  }).lean();

  if (!route || !(Number(route.baseFare) > 0)) {
    return {
      pricingConfigured: false,
      deliveryScope,
      pickupState,
      destinationState,
      deliveryType,
      packageType,
      packageWeight,
      distanceKm,
      baseFee: null,
      weightSurcharge: 0,
      expressSurcharge: 0,
      additionalCharges: 0,
      totalFee: null,
      pricingSource: "NOT_CONFIGURED",
      message: `No approved active interstate route configured for ${pickupState} -> ${destinationState}. Please contact Head Office.`,
    };
  }

  const baseFee = roundMoney(route.baseFare);
  const pricePerKg = Number(route.pricePerKg || 0);
  const weightSurcharge = pricePerKg > 0 && packageWeight > 1
    ? roundMoney((packageWeight - 1) * pricePerKg)
    : 0;
  const expressRate = Number(route.expressFee || route.expressSurcharge || 0);
  const expressSurcharge = deliveryType === "EXPRESS" && expressRate > 0 ? roundMoney(expressRate) : 0;
  const additionalCharges = roundMoney(Number(route.handlingFee || 0) + Number(route.insuranceFee || 0));
  const totalFee = roundMoney(baseFee + weightSurcharge + expressSurcharge + additionalCharges);

  return {
    pricingConfigured: true,
    routeId: route._id,
    routeName: route.name || `${pickupState} -> ${destinationState}`,
    deliveryScope,
    pickupState,
    destinationState,
    deliveryType,
    packageType,
    packageWeight,
    distanceKm,
    baseFee,
    weightSurcharge,
    expressSurcharge,
    additionalCharges,
    totalFee,
    pricingSource: `INTERSTATE_ROUTE:${route.name || `${pickupState}-${destinationState}`}`,
    message: `Approved interstate route tariff (${pickupState} -> ${destinationState}).`,
  };
}

async function calculateDeliveryPrice(req) {
  return computeQuoteFromApprovedPricing(req.body || {});
}

async function listQuotations(req) {
  return DeliveryQuotation.find(buildTerritorySubFilter(req))
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
}

async function createQuotation(req) {
  const b = req.body || {};
  const calc = await computeQuoteFromApprovedPricing(b);
  if (!calc.pricingConfigured || !(calc.totalFee > 0)) {
    throw fail(calc.message || "Pricing is not configured for this route. Contact Head Office.", 422);
  }
  const ctx = getTerritoryContext(req);
  const officeId = ctx.isHeadOffice && mongoose.isValidObjectId(b.officeId)
    ? b.officeId
    : ctx.assignedOfficeId || null;
  const office = officeId ? await DeliveryOffice.findById(officeId).lean() : null;

  const quotationNumber = `SPQ-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
  const doc = await DeliveryQuotation.create({
    quotationNumber,
    officeId: office?._id || officeId || null,
    officeCode: office?.officeCode || "",
    officeName: office?.name || "",
    branchId: office?.branchId || req.user.branchId || null,
    state: calc.pickupState,
    pickupState: calc.pickupState,
    pickupLga: cleanText(b.pickupLga, 120),
    pickupAddress: cleanText(b.pickupAddress, 300),
    destinationState: calc.destinationState,
    destinationLga: cleanText(b.destinationLga || b.deliveryLga, 120),
    destinationAddress: cleanText(b.destinationAddress || b.deliveryAddress, 300),
    packageType: calc.packageType,
    packageWeight: calc.packageWeight,
    deliveryType: calc.deliveryType,
    deliveryScope: calc.deliveryScope,
    distanceKm: calc.distanceKm,
    pricingConfigured: true,
    pricingSource: calc.pricingSource,
    baseFee: calc.baseFee,
    weightSurcharge: calc.weightSurcharge,
    expressSurcharge: calc.expressSurcharge,
    additionalCharges: calc.additionalCharges,
    totalFee: calc.totalFee,
    createdBy: req.user._id,
  });

  await writeDeliveryAudit(req, {
    action: "DELIVERY_QUOTATION_CREATED",
    entityType: "DeliveryQuotation",
    entityId: doc._id,
    officeId: doc.officeId,
    branchId: doc.branchId,
    state: doc.pickupState,
    summary: `Generated quotation ${quotationNumber} (${doc.pickupState} -> ${doc.destinationState}, NGN ${doc.totalFee})`,
    metadata: { quotationNumber, totalFee: doc.totalFee, deliveryScope: doc.deliveryScope },
  });

  return doc.toObject();
}

async function convertQuotationToOrder(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid quotation ID.", 400);
  const quote = await DeliveryQuotation.findById(id);
  if (!quote) throw fail("Quotation not found.", 404);

  const ctx = getTerritoryContext(req);
  if (!ctx.isHeadOffice && (!ctx.assignedOfficeId || String(quote.officeId || "") !== ctx.assignedOfficeId)) {
    throw fail("You are not authorized to convert another office's quotation.", 403);
  }
  if (quote.status === "CONVERTED" && quote.convertedOrderId) {
    throw fail(`Quotation ${quote.quotationNumber} has already been converted to order ${quote.convertedTrackingNumber}.`, 409);
  }

  const b = req.body || {};
  const syntheticReq = {
    ...req,
    body: {
      deliveryScope: quote.deliveryScope,
      orderSource: b.orderSource || "OFFLINE_OFFICE",
      serviceSpeed: quote.deliveryType === "EXPRESS" ? "EXPRESS" : "STANDARD",
      senderName: cleanText(b.senderName, 160),
      senderPhone: cleanText(b.senderPhone, 32),
      receiverName: cleanText(b.receiverName, 160),
      receiverPhone: cleanText(b.receiverPhone, 32),
      pickupAddress: cleanText(b.pickupAddress || quote.pickupAddress || `${quote.pickupLga || ""} ${quote.pickupState}`.trim(), 300),
      deliveryAddress: cleanText(b.deliveryAddress || quote.destinationAddress || `${quote.destinationLga || ""} ${quote.destinationState}`.trim(), 300),
      pickupState: quote.pickupState,
      deliveryState: quote.destinationState,
      pickupLga: quote.pickupLga,
      packageName: cleanText(b.packageName || quote.packageType || "Parcel", 160),
      packageDescription: cleanText(b.packageDescription || `${quote.packageType} (${quote.packageWeight}kg) — Ref ${quote.quotationNumber}`, 300),
      packageQuantity: Math.max(1, Number(b.packageQuantity || 1)),
      packageWeight: quote.packageWeight,
      deliveryFee: quote.totalFee,
      paymentMethod: b.paymentMethod || "CASH",
      idempotencyKey: `quote-${quote._id}`,
    },
  };

  const created = await createOfflineOrder(syntheticReq);
  quote.status = "CONVERTED";
  quote.convertedOrderId = created.order._id;
  quote.convertedTrackingNumber = created.order.trackingNumber;
  await quote.save();

  return { quotation: quote.toObject(), order: created.order, trackingUrl: created.trackingUrl };
}

/* =========================================================
 * 5. FINANCIALS, EXPENSES, DAILY CASH RECONCILIATION & AUDIT
 * ========================================================= */
async function recordExpense(req) {
  const b = req.body || {};
  const category = String(b.category || "OTHER").toUpperCase();
  const amount = Number(b.amount);
  const description = cleanText(b.description, 500);
  if (!["FUEL", "MAINTENANCE", "PACKAGING", "OFFICE", "OTHER"].includes(category)) {
    throw fail("Invalid expense category.");
  }
  if (!Number.isFinite(amount) || amount <= 0) throw fail("Enter a valid positive expense amount.");
  if (!description) throw fail("Expense description is required.");

  const officeId = mongoose.isValidObjectId(b.officeId) ? b.officeId : req.user.deliveryOfficeId || null;
  const branchId = mongoose.isValidObjectId(b.branchId) ? b.branchId : req.user.branchId || null;
  const state = normalizeState(b.state || req.user.state || getTerritoryContext(req).states[0] || "");
  assertBranchOrStateInTerritory(req, { officeId, branchId, state });

  const expense = await DeliveryExpense.create({
    officeId,
    branchId,
    state,
    category,
    amount: roundMoney(amount),
    description,
    reference: cleanText(b.reference, 120),
    evidenceUrl: cleanText(b.evidenceUrl, 1000),
    riderId: mongoose.isValidObjectId(b.riderId) ? b.riderId : null,
    incurredAt: b.incurredAt ? new Date(b.incurredAt) : new Date(),
    recordedBy: req.user._id,
  });

  await writeDeliveryAudit(req, {
    action: "DELIVERY_EXPENSE_RECORDED",
    entityType: "DeliveryExpense",
    entityId: expense._id,
    branchId,
    state,
    summary: `Recorded ${category} expense of NGN ${expense.amount}: ${description}`,
    metadata: { category, amount: expense.amount, reference: expense.reference },
  });

  return expense.toObject();
}

async function listExpenses(req) {
  const range = parseDateRange(req.query);
  const filter = {
    ...buildTerritorySubFilter(req),
    ...(range.start ? { incurredAt: { $gte: range.start, $lte: range.end } } : {}),
  };
  return DeliveryExpense.find(filter)
    .sort({ incurredAt: -1 })
    .limit(200)
    .populate("recordedBy", "fullName name email")
    .lean();
}

async function submitCashReconciliation(req) {
  const b = req.body || {};
  const dateKey = cleanText(b.dateKey || new Date().toISOString().slice(0, 10), 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) throw fail("Date must be in YYYY-MM-DD format.");
  const countedCash = Number(b.countedCash);
  if (!Number.isFinite(countedCash) || countedCash < 0) throw fail("Enter a valid non-negative counted cash amount.");

  const officeId = mongoose.isValidObjectId(b.officeId) ? b.officeId : req.user.deliveryOfficeId || null;
  const branchId = mongoose.isValidObjectId(b.branchId) ? b.branchId : req.user.branchId || null;
  const state = normalizeState(b.state || req.user.state || getTerritoryContext(req).states[0] || "");
  assertBranchOrStateInTerritory(req, { officeId, branchId, state });

  const dayStart = new Date(`${dateKey}T00:00:00.000Z`);
  const dayEnd = new Date(`${dateKey}T23:59:59.999Z`);
  const orderFilter = buildDeliveryTerritoryFilter(req, {
    paymentStatus: "PAID",
    paidAt: { $gte: dayStart, $lte: dayEnd },
  });
  const [paidOrders, dayExpenses] = await Promise.all([
    Delivery.find(orderFilter).select("deliveryFee paymentMethod counter").lean(),
    DeliveryExpense.find({
      ...buildTerritorySubFilter(req),
      status: { $ne: "VOIDED" },
      incurredAt: { $gte: dayStart, $lte: dayEnd },
    }).lean(),
  ]);

  let expectedCash = 0;
  let posTotal = 0;
  let bankTransferTotal = 0;
  let walletTotal = 0;
  for (const o of paidOrders) {
    const m = String(o.paymentMethod || o.counter?.payment?.method || "WALLET").toUpperCase();
    const fee = Number(o.deliveryFee || 0);
    if (m === "CASH") expectedCash += fee;
    else if (m === "POS") posTotal += fee;
    else if (m === "BANK_TRANSFER") bankTransferTotal += fee;
    else walletTotal += fee;
  }
  const expensesTotal = roundMoney(dayExpenses.reduce((s, e) => s + Number(e.amount || 0), 0));
  const variance = roundMoney(countedCash - expectedCash);

  const rec = await DeliveryCashReconciliation.create({
    officeId,
    branchId,
    state,
    dateKey,
    expectedCash: roundMoney(expectedCash),
    countedCash: roundMoney(countedCash),
    variance,
    posTotal: roundMoney(posTotal),
    bankTransferTotal: roundMoney(bankTransferTotal),
    walletTotal: roundMoney(walletTotal),
    expensesTotal,
    notes: cleanText(b.notes, 1000),
    reconciledBy: req.user._id,
  });

  await writeDeliveryAudit(req, {
    action: "CASH_RECONCILIATION_SUBMITTED",
    entityType: "DeliveryCashReconciliation",
    entityId: rec._id,
    branchId,
    state,
    summary: `Submitted daily cash reconciliation for ${dateKey}: Expected NGN ${rec.expectedCash}, Counted NGN ${rec.countedCash}, Variance NGN ${rec.variance}`,
    metadata: { dateKey, expectedCash: rec.expectedCash, countedCash: rec.countedCash, variance: rec.variance },
  });

  return rec.toObject();
}

async function listCashReconciliations(req) {
  return DeliveryCashReconciliation.find(buildTerritorySubFilter(req))
    .sort({ dateKey: -1, createdAt: -1 })
    .limit(90)
    .populate("reconciledBy", "fullName name email")
    .lean();
}

/* =========================================================
 * 6. REPORTS, ANALYTICS & CSV EXPORT
 * ========================================================= */
async function getAnalyticsReport(req) {
  const range = parseDateRange(req.query);
  const filter = buildDeliveryTerritoryFilter(req, range.start ? { createdAt: { $gte: range.start, $lte: range.end } } : {});
  const orders = await Delivery.find(filter)
    .populate("branchId", "name state")
    .populate("assignedRiderId", "fullName name phone")
    .lean();

  const byState = {};
  const byBranch = {};
  const byPaymentMethod = {};
  const bySource = {};
  const byScope = {};
  const byRider = {};
  let deliveredCount = 0;
  let totalDurationMins = 0;
  let durationSamples = 0;

  for (const o of orders) {
    const fee = Number(o.deliveryFee || 0);
    const paid = o.paymentStatus === "PAID";
    const stKey = o.pickupState || "UNSPECIFIED";
    const brKey = o.branchId?.name || "Unassigned Branch";
    const pmKey = o.paymentMethod || o.counter?.payment?.method || "WALLET";
    const srcKey = o.orderSource || (o.counter ? "OFFLINE_OFFICE" : "ONLINE_APP");
    const scKey = o.deliveryScope || "INTRASTATE";

    for (const [bucket, key] of [
      [byState, stKey],
      [byBranch, brKey],
      [byPaymentMethod, pmKey],
      [bySource, srcKey],
      [byScope, scKey],
    ]) {
      bucket[key] = bucket[key] || { count: 0, delivered: 0, paidRevenue: 0 };
      bucket[key].count += 1;
      if (o.status === "DELIVERED") bucket[key].delivered += 1;
      if (paid) bucket[key].paidRevenue = roundMoney(bucket[key].paidRevenue + fee);
    }

    if (o.status === "DELIVERED") {
      deliveredCount += 1;
      if (o.deliveredAt && o.createdAt) {
        const mins = (new Date(o.deliveredAt).getTime() - new Date(o.createdAt).getTime()) / 60000;
        if (mins >= 0 && mins < 60 * 24 * 30) {
          totalDurationMins += mins;
          durationSamples += 1;
        }
      }
    }

    if (o.assignedRiderId) {
      const rId = String(o.assignedRiderId._id || o.assignedRiderId);
      const rName = o.assignedRiderId.fullName || o.assignedRiderId.name || o.riderName || "Rider";
      byRider[rId] = byRider[rId] || { riderId: rId, riderName: rName, assigned: 0, delivered: 0, failed: 0, revenue: 0 };
      byRider[rId].assigned += 1;
      if (o.status === "DELIVERED") byRider[rId].delivered += 1;
      if (o.status === "FAILED") byRider[rId].failed += 1;
      if (paid) byRider[rId].revenue = roundMoney(byRider[rId].revenue + fee);
    }
  }

  const riderRankings = Object.values(byRider)
    .map((r) => ({
      ...r,
      completionRate: r.assigned > 0 ? roundMoney((r.delivered / r.assigned) * 100) : 0,
    }))
    .sort((a, b) => b.delivered - a.delivered || b.completionRate - a.completionRate);

  return {
    period: range.period,
    range: { start: range.start, end: range.end },
    totalOrders: orders.length,
    completionRate: orders.length > 0 ? roundMoney((deliveredCount / orders.length) * 100) : 0,
    averageDeliveryMinutes: durationSamples > 0 ? roundMoney(totalDurationMins / durationSamples) : 0,
    byState,
    byBranch,
    byPaymentMethod,
    bySource,
    byScope,
    riderRankings,
  };
}

async function exportOrdersCsv(req) {
  const { items } = await listOrders({ ...req, query: { ...req.query, limit: 2000, page: 1 } });
  const headers = [
    "TrackingNumber", "CreatedAt", "Source", "Scope", "Status", "PaymentStatus",
    "PaymentMethod", "DeliveryFee", "PickupState", "DeliveryState",
    "SenderName", "ReceiverName", "RiderName", "PaymentReference",
  ];
  const csvEsc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = items.map((o) => [
    o.trackingNumber,
    o.createdAt ? new Date(o.createdAt).toISOString() : "",
    o.orderSource || "ONLINE_APP",
    o.deliveryScope || "INTRASTATE",
    o.status,
    o.paymentStatus,
    o.paymentMethod || "WALLET",
    o.deliveryFee || 0,
    o.pickupState || "",
    o.deliveryState || "",
    o.senderName || "",
    o.receiverName || "",
    o.riderName || "",
    o.paymentReference || "",
  ].map(csvEsc).join(","));

  return [headers.join(","), ...rows].join("\n");
}

/* =========================================================
 * 7. CUSTOMER SUPPORT, COMPLAINTS & HEAD OFFICE TICKETS
 * ========================================================= */
async function createComplaint(req) {
  const b = req.body || {};
  const customerName = cleanText(b.customerName, 160);
  const customerPhone = cleanText(b.customerPhone, 32);
  const description = cleanText(b.description, 2000);
  if (!customerName || !customerPhone || !description) {
    throw fail("Customer name, phone number, and complaint description are required.");
  }

  let delivery = null;
  if (mongoose.isValidObjectId(b.deliveryId)) {
    delivery = await Delivery.findById(b.deliveryId).lean();
  } else if (b.trackingNumber) {
    delivery = await Delivery.findOne({ trackingNumber: cleanText(b.trackingNumber, 64).toUpperCase() }).lean();
  }
  if (delivery) assertOrderInTerritory(req, delivery);

  const ctx = getTerritoryContext(req);
  const officeId = ctx.isHeadOffice
    ? (delivery?.officeId || (mongoose.isValidObjectId(b.officeId) ? b.officeId : null))
    : ctx.assignedOfficeId;
  if (!ctx.isHeadOffice && !officeId) {
    throw fail("Head Office must assign a Delivery Office to your account before creating complaints.", 403);
  }
  const branchId = delivery?.branchId || (mongoose.isValidObjectId(b.branchId) ? b.branchId : req.user.branchId || null);
  const state = normalizeState(delivery?.pickupState || b.state || req.user.state || ctx.states[0] || "");
  if (!delivery && !ctx.isHeadOffice) assertBranchOrStateInTerritory(req, { officeId, branchId, state });

  const evidenceUrls = Array.isArray(b.evidenceUrls)
    ? b.evidenceUrls.map((u) => cleanText(u, 1000)).filter(Boolean).slice(0, 5)
    : b.evidenceUrl
    ? [cleanText(b.evidenceUrl, 1000)].filter(Boolean)
    : [];

  const complaintNumber = `SPDC-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
  const complaint = await DeliveryComplaint.create({
    complaintNumber,
    deliveryId: delivery?._id || null,
    trackingNumber: delivery?.trackingNumber || cleanText(b.trackingNumber, 64).toUpperCase(),
    officeId,
    branchId,
    state,
    customerName,
    customerPhone,
    category: ["DELAY", "MISSING_PARCEL", "DAMAGED_PARCEL", "RIDER_BEHAVIOR", "PAYMENT_DISPUTE", "OTHER"].includes(String(b.category || "").toUpperCase())
      ? String(b.category).toUpperCase()
      : "OTHER",
    priority: ["LOW", "MEDIUM", "HIGH", "URGENT"].includes(String(b.priority || "").toUpperCase())
      ? String(b.priority).toUpperCase()
      : "MEDIUM",
    description,
    evidenceUrls,
    createdBy: req.user._id,
    timeline: [{ status: "OPEN", note: "Complaint logged in Delivery Management Center.", actorId: req.user._id, at: new Date() }],
  });

  await writeDeliveryAudit(req, {
    action: "DELIVERY_COMPLAINT_CREATED",
    entityType: "DeliveryComplaint",
    entityId: complaint._id,
    officeId,
    branchId,
    state,
    summary: `Logged complaint ${complaintNumber} (${complaint.category}) for ${customerName}`,
    metadata: { complaintNumber, trackingNumber: complaint.trackingNumber, category: complaint.category },
  });

  return complaint.toObject();
}

async function listComplaints(req) {
  const filter = { ...buildTerritorySubFilter(req) };
  if (req.query.status && req.query.status !== "ALL") filter.status = String(req.query.status).toUpperCase();
  return DeliveryComplaint.find(filter).sort({ createdAt: -1 }).limit(150).lean();
}

async function updateComplaint(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid complaint ID.");
  const complaint = await DeliveryComplaint.findById(id);
  if (!complaint) throw fail("Complaint not found.", 404);
  const ctx = getTerritoryContext(req);
  if (!ctx.isHeadOffice) {
    if (!ctx.assignedOfficeId || String(complaint.officeId || "") !== ctx.assignedOfficeId) {
      throw fail("You are not authorized to access complaints belonging to another delivery office.", 403);
    }
  }

  const b = req.body || {};
  const nextStatus = b.status ? String(b.status).toUpperCase() : complaint.status;
  if (!["OPEN", "IN_PROGRESS", "IN_REVIEW", "ESCALATED", "RESOLVED", "CLOSED"].includes(nextStatus)) {
    throw fail("Invalid complaint status.");
  }
  const note = cleanText(b.responseMessage || b.resolutionNote || b.note, 2000);
  complaint.status = nextStatus;
  if (nextStatus === "ESCALATED") complaint.escalatedToHeadOffice = true;
  if (nextStatus === "RESOLVED" || nextStatus === "CLOSED") {
    complaint.resolvedBy = req.user._id;
    complaint.resolvedAt = new Date();
    if (note) complaint.resolutionNote = note;
  }
  if (note) {
    complaint.responses.push({
      actorId: req.user._id,
      actorName: req.user.fullName || req.user.name || req.user.email || "Staff",
      actorRole: ctx.isHeadOffice ? "HEAD_OFFICE" : "DELIVERY_MANAGER",
      message: note,
      at: new Date(),
    });
  }
  complaint.timeline.push({
    status: nextStatus,
    note: note || `Complaint moved to ${nextStatus}.`,
    actorId: req.user._id,
    at: new Date(),
  });
  await complaint.save();

  await writeDeliveryAudit(req, {
    action: "DELIVERY_COMPLAINT_UPDATED",
    entityType: "DeliveryComplaint",
    entityId: complaint._id,
    officeId: complaint.officeId,
    branchId: complaint.branchId,
    state: complaint.state,
    summary: `Updated complaint ${complaint.complaintNumber} to ${nextStatus}`,
    metadata: { complaintNumber: complaint.complaintNumber, status: nextStatus },
  });

  return complaint.toObject();
}

async function listSupportTickets(req) {
  const filter = { ...buildTerritorySubFilter(req) };
  if (req.query.status && req.query.status !== "ALL") filter.status = String(req.query.status).toUpperCase();
  if (req.query.category && req.query.category !== "ALL") filter.category = String(req.query.category).toUpperCase();
  return DeliverySupportTicket.find(filter).sort({ updatedAt: -1 }).limit(150).lean();
}

async function createSupportTicket(req) {
  const b = req.body || {};
  const subject = cleanText(b.subject, 200);
  const description = cleanText(b.description, 3000);
  if (!subject || !description) {
    throw fail("Ticket subject and description are required.", 400);
  }
  const ctx = getTerritoryContext(req);
  const officeId = ctx.isHeadOffice
    ? (mongoose.isValidObjectId(b.officeId) ? b.officeId : null)
    : ctx.assignedOfficeId;
  if (!ctx.isHeadOffice && !officeId) {
    throw fail("Head Office must assign a Delivery Office to your account before creating support tickets.", 403);
  }
  const office = officeId ? await DeliveryOffice.findById(officeId).lean() : null;
  const allowedCats = ["PRICING", "RIDER", "DELIVERY", "PAYMENT", "TECHNICAL", "INTERSTATE", "OTHER"];
  const category = allowedCats.includes(String(b.category || "").toUpperCase())
    ? String(b.category).toUpperCase()
    : "OTHER";
  const priority = ["LOW", "MEDIUM", "HIGH", "URGENT"].includes(String(b.priority || "").toUpperCase())
    ? String(b.priority).toUpperCase()
    : "MEDIUM";
  const attachments = Array.isArray(b.attachments)
    ? b.attachments.map((u) => cleanText(u, 1000)).filter(Boolean).slice(0, 5)
    : [];

  const ticketNumber = `SPT-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
  const ticket = await DeliverySupportTicket.create({
    ticketNumber,
    officeId: office?._id || officeId || null,
    officeCode: office?.officeCode || "",
    officeName: office?.name || "",
    branchId: office?.branchId || req.user.branchId || null,
    state: office?.state || normalizeState(req.user.state || ""),
    category,
    priority,
    status: "OPEN",
    subject,
    description,
    attachments,
    createdBy: req.user._id,
    createdByName: req.user.fullName || req.user.name || req.user.email || "Delivery Manager",
    replies: [],
  });

  await writeDeliveryAudit(req, {
    action: "SUPPORT_TICKET_CREATED",
    entityType: "DeliverySupportTicket",
    entityId: ticket._id,
    officeId: ticket.officeId,
    branchId: ticket.branchId,
    state: ticket.state,
    summary: `Opened Head Office support ticket ${ticketNumber} (${category} / ${priority}): ${subject}`,
    metadata: { ticketNumber, category, priority },
  });

  return ticket.toObject();
}

async function replySupportTicket(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid support ticket ID.", 400);
  const ticket = await DeliverySupportTicket.findById(id);
  if (!ticket) throw fail("Support ticket not found.", 404);
  const ctx = getTerritoryContext(req);
  if (!ctx.isHeadOffice && (!ctx.assignedOfficeId || String(ticket.officeId || "") !== ctx.assignedOfficeId)) {
    throw fail("You are not authorized to access another office's support ticket.", 403);
  }
  const message = cleanText(req.body?.message, 2000);
  if (!message) throw fail("Reply message is required.", 400);

  ticket.replies.push({
    actorId: req.user._id,
    actorName: req.user.fullName || req.user.name || req.user.email || "Staff",
    actorRole: ctx.isHeadOffice ? "HEAD_OFFICE" : "DELIVERY_MANAGER",
    message,
    at: new Date(),
  });
  if (req.body?.status && ["OPEN", "IN_PROGRESS", "WAITING_ON_OFFICE", "RESOLVED", "CLOSED"].includes(String(req.body.status).toUpperCase())) {
    ticket.status = String(req.body.status).toUpperCase();
  } else if (ctx.isHeadOffice && ticket.status === "OPEN") {
    ticket.status = "IN_PROGRESS";
  }
  if (["RESOLVED", "CLOSED"].includes(ticket.status)) {
    ticket.resolvedBy = req.user._id;
    ticket.resolvedAt = new Date();
  }
  await ticket.save();

  await writeDeliveryAudit(req, {
    action: "SUPPORT_TICKET_REPLIED",
    entityType: "DeliverySupportTicket",
    entityId: ticket._id,
    officeId: ticket.officeId,
    branchId: ticket.branchId,
    state: ticket.state,
    summary: `${ctx.isHeadOffice ? "Head Office" : "Delivery Manager"} replied to ticket ${ticket.ticketNumber} (${ticket.status})`,
    metadata: { ticketNumber: ticket.ticketNumber, status: ticket.status },
  });

  return ticket.toObject();
}

async function updateSupportTicket(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid support ticket ID.", 400);
  const ticket = await DeliverySupportTicket.findById(id);
  if (!ticket) throw fail("Support ticket not found.", 404);
  const ctx = getTerritoryContext(req);
  if (!ctx.isHeadOffice && (!ctx.assignedOfficeId || String(ticket.officeId || "") !== ctx.assignedOfficeId)) {
    throw fail("You are not authorized to update another office's support ticket.", 403);
  }
  const b = req.body || {};
  if (b.status && ["OPEN", "IN_PROGRESS", "WAITING_ON_OFFICE", "RESOLVED", "CLOSED"].includes(String(b.status).toUpperCase())) {
    ticket.status = String(b.status).toUpperCase();
    if (["RESOLVED", "CLOSED"].includes(ticket.status)) {
      ticket.resolvedBy = req.user._id;
      ticket.resolvedAt = new Date();
    }
  }
  if (b.priority && ["LOW", "MEDIUM", "HIGH", "URGENT"].includes(String(b.priority).toUpperCase())) {
    ticket.priority = String(b.priority).toUpperCase();
  }
  await ticket.save();
  return ticket.toObject();
}

/* =========================================================
 * 8. HEAD OFFICE: DELIVERY MANAGER ACCOUNT & TERRITORY CONTROL
 * ========================================================= */
async function listDeliveryManagers() {
  return User.find({ role: "DELIVERY_MANAGER" })
    .select("_id fullName name email phone status state lga branchId deliveryOfficeId managerCode profilePhotoUrl deliveryTerritory createdAt updatedAt")
    .populate("branchId", "name state code")
    .populate("deliveryOfficeId", "officeCode name state lga address contactPhone status")
    .populate("deliveryTerritory.branchIds", "name state code")
    .sort({ createdAt: -1 })
    .lean();
}

async function createDeliveryManager(req) {
  const b = req.body || {};
  const fullName = cleanText(b.fullName || b.name, 140);
  const email = cleanText(b.email, 160).toLowerCase();
  const phone = cleanText(b.phone, 32);
  const password = String(b.password || "");
  if (!fullName || !email || !phone || password.length < 8) {
    throw fail("Full name, email, phone, and a password of at least 8 characters are required.");
  }
  const existing = await User.findOne({ $or: [{ email }, { phone }] }).lean();
  if (existing) throw fail("A user with this email or phone already exists.", 409);

  const states = (Array.isArray(b.states) ? b.states : b.state ? [b.state] : []).map(normalizeState).filter(Boolean);
  const branchIds = (Array.isArray(b.branchIds) ? b.branchIds : []).filter((id) => mongoose.isValidObjectId(id));
  const lgas = (Array.isArray(b.lgas) ? b.lgas : []).map((x) => cleanText(x, 80)).filter(Boolean);

  const user = await User.create({
    fullName,
    name: fullName,
    email,
    phone,
    password,
    role: "DELIVERY_MANAGER",
    isStaff: true,
    department: "DELIVERY",
    status: "ACTIVE",
    managerCode: cleanText(b.managerCode, 32).toUpperCase() || generateManagerCode(),
    profilePhotoUrl: cleanText(b.profilePhotoUrl, 1000) || undefined,
    mustChangePassword: b.mustChangePassword !== false,
    state: states[0] || null,
    lga: lgas[0] || null,
    branchId: branchIds[0] || null,
    deliveryTerritory: {
      branchIds,
      states,
      lgas,
      allowInterstate: b.allowInterstate !== false,
      canManagePricing: b.canManagePricing === true,
    },
  });

  if (mongoose.isValidObjectId(b.officeId)) {
    await officeService.assignOrReplaceOfficeManager({
      ...req,
      params: { id: String(b.officeId) },
      body: { managerId: String(user._id), reason: "Assigned on manager account creation" },
    });
  }

  await writeDeliveryAudit(req, {
    action: "DELIVERY_MANAGER_CREATED",
    entityType: "User",
    entityId: user._id,
    state: states[0] || "",
    summary: `Head Office created DELIVERY_MANAGER ${fullName} (${email}) for states [${states.join(", ")}]`,
    metadata: { email, states, branchIds, canManagePricing: b.canManagePricing === true },
  });

  const safe = user.toObject();
  delete safe.password;
  return safe;
}

async function updateDeliveryManagerTerritory(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid Delivery Manager ID.");
  const manager = await User.findOne({ _id: id, role: "DELIVERY_MANAGER" });
  if (!manager) throw fail("Delivery Manager account not found.", 404);

  const b = req.body || {};
  const states = (Array.isArray(b.states) ? b.states : manager.deliveryTerritory?.states || []).map(normalizeState).filter(Boolean);
  const branchIds = (Array.isArray(b.branchIds) ? b.branchIds : manager.deliveryTerritory?.branchIds || []).filter((x) => mongoose.isValidObjectId(x));
  const lgas = (Array.isArray(b.lgas) ? b.lgas : manager.deliveryTerritory?.lgas || []).map((x) => cleanText(x, 80)).filter(Boolean);

  manager.state = states[0] || null;
  manager.lga = lgas[0] || null;
  manager.branchId = branchIds[0] || null;
  manager.deliveryTerritory = {
    branchIds,
    states,
    lgas,
    allowInterstate: b.allowInterstate !== undefined ? Boolean(b.allowInterstate) : manager.deliveryTerritory?.allowInterstate !== false,
    canManagePricing: b.canManagePricing !== undefined ? Boolean(b.canManagePricing) : manager.deliveryTerritory?.canManagePricing === true,
  };
  if (b.status && ["ACTIVE", "SUSPENDED"].includes(String(b.status).toUpperCase())) {
    manager.status = String(b.status).toUpperCase();
  }
  await manager.save();

  await writeDeliveryAudit(req, {
    action: "DELIVERY_MANAGER_TERRITORY_UPDATED",
    entityType: "User",
    entityId: manager._id,
    state: states[0] || "",
    summary: `Head Office updated DELIVERY_MANAGER ${manager.fullName || manager.email} territory/status (${manager.status})`,
    metadata: { states, branchIds, lgas, status: manager.status, canManagePricing: manager.deliveryTerritory.canManagePricing },
  });

  const safe = manager.toObject();
  delete safe.password;
  return safe;
}

async function listAuditLogs(req) {
  return DeliveryAuditLog.find(buildTerritorySubFilter(req))
    .sort({ createdAt: -1 })
    .limit(150)
    .populate("actorId", "fullName name email role")
    .lean();
}

async function listOfficeCustomers(req) {
  const filter = buildDeliveryTerritoryFilter(req);
  const search = cleanText(req.query?.search, 100).toLowerCase();
  const orders = await Delivery.find(filter)
    .select("senderName senderPhone receiverName receiverPhone deliveryFee paymentStatus status createdAt")
    .sort({ createdAt: -1 })
    .limit(1000)
    .lean();

  const map = new Map();
  for (const o of orders) {
    const key = String(o.senderPhone || o.senderName || "").trim().toLowerCase();
    if (!key) continue;
    const rec = map.get(key) || {
      name: o.senderName || "Walk-in Customer",
      phone: o.senderPhone || "",
      totalOrders: 0,
      completedOrders: 0,
      totalSpent: 0,
      outstandingBalance: 0,
      lastOrderAt: o.createdAt || null,
    };
    rec.totalOrders += 1;
    if (String(o.status || "").toUpperCase() === "DELIVERED") rec.completedOrders += 1;
    const fee = Number(o.deliveryFee || 0);
    if (String(o.status || "").toUpperCase() !== "CANCELLED") {
      rec.totalSpent = roundMoney(rec.totalSpent + fee);
      if (String(o.paymentStatus || "").toUpperCase() !== "PAID") {
        rec.outstandingBalance = roundMoney(rec.outstandingBalance + fee);
      }
    }
    map.set(key, rec);
  }
  let rows = [...map.values()];
  if (search) {
    rows = rows.filter((c) => c.name.toLowerCase().includes(search) || c.phone.toLowerCase().includes(search));
  }
  return rows.sort((a, b) => b.totalOrders - a.totalOrders);
}

async function listOfficeEmployees(req) {
  const ctx = getTerritoryContext(req);
  const filter = { role: { $in: ["DELIVERY_MANAGER", "BRANCH_MANAGER", "STAFF"] } };
  if (ctx.isHeadOffice) {
    if (ctx.officeId && mongoose.isValidObjectId(ctx.officeId)) {
      filter.deliveryOfficeId = new mongoose.Types.ObjectId(ctx.officeId);
    }
  } else if (ctx.assignedOfficeId && mongoose.isValidObjectId(ctx.assignedOfficeId)) {
    filter.deliveryOfficeId = new mongoose.Types.ObjectId(ctx.assignedOfficeId);
  } else {
    return [];
  }
  return User.find(filter)
    .select("_id fullName name email phone role status managerCode state lga deliveryOfficeId branchId createdAt")
    .sort({ createdAt: -1 })
    .limit(200)
    .lean();
}

async function listAvailableBranches(req) {
  const ctx = getTerritoryContext(req);
  const filter = { status: "ACTIVE" };
  if (!ctx.isHeadOffice) {
    const or = [];
    if (ctx.branchIds.length > 0) or.push({ _id: { $in: ctx.branchIds } });
    if (ctx.states.length > 0) or.push({ state: { $in: ctx.states } });
    if (or.length === 0) return [];
    filter.$or = or;
  }
  return Branch.find(filter).select("_id name code state lga assignedModules").sort({ name: 1 }).lean();
}

async function rejectProhibitedItemsOrder(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid delivery order ID.");
  const reason = validateProhibitedItemsRejectionReason(req.body);
  const order = await Delivery.findById(id);
  if (!order) throw fail("Delivery order not found.", 404);
  assertOrderInTerritory(req, order);
  if (["DELIVERED", "CANCELLED"].includes(String(order.status || "").toUpperCase())) {
    throw fail(`Cannot reject order in ${order.status} status.`, 409);
  }
  const now = new Date();
  order.status = "CANCELLED";
  order.cancelledAt = now;
  order.prohibitedItemsRejection = {
    rejected: true,
    reason,
    rejectedAt: now,
    rejectedBy: String(req.user._id),
    rejectedByRole: String(req.user.role || "STAFF").toUpperCase(),
  };
  await order.save();
  await writeDeliveryAudit(req, {
    action: "PROHIBITED_ITEMS_REJECTED",
    entityType: "DELIVERY_ORDER",
    entityId: order._id,
    summary: `Order ${order.trackingNumber} rejected for suspected prohibited items: ${reason}`,
    metadata: { trackingNumber: order.trackingNumber, reason },
  });
  return { order: order.toObject(), rejected: true, reason };
}

module.exports = {
  getDashboardSummary,
  listOrders,
  createOfflineOrder,
  confirmOfflinePayment,
  assignOrReassignRider,
  updateOrderStatus,
  rejectProhibitedItemsOrder,
  editOrRescheduleOrder,
  getOrderDocumentHtml,
  getOrderDocumentPdf,
  publicTrackOrder,
  listRiders: riderService.listRiders,
  getRiderById: riderService.getRiderById,
  createRider: riderService.createRider,
  linkExistingAccountAsRider: riderService.linkExistingAccountAsRider,
  updateRiderProfile: riderService.updateRiderProfile,
  submitRiderDocuments: riderService.submitRiderDocuments,
  transferRiderBetweenOffices: riderService.transferRiderBetweenOffices,
  getPricingOverview,
  calculateDeliveryPrice,
  listQuotations,
  createQuotation,
  convertQuotationToOrder,
  recordExpense,
  listExpenses,
  submitCashReconciliation,
  listCashReconciliations,
  getAnalyticsReport,
  exportOrdersCsv,
  createComplaint,
  listComplaints,
  updateComplaint,
  listSupportTickets,
  createSupportTicket,
  replySupportTicket,
  updateSupportTicket,
  listDeliveryManagers,
  createDeliveryManager,
  updateDeliveryManagerTerritory,
  listOffices: officeService.listOffices,
  createOffice: officeService.createOffice,
  updateOffice: officeService.updateOffice,
  assignOrReplaceOfficeManager: officeService.assignOrReplaceOfficeManager,
  transferManagerBetweenOffices: officeService.transferManagerBetweenOffices,
  getOfficePerformanceComparison: officeService.getOfficePerformanceComparison,
  listAuditLogs,
  listAvailableBranches,
  listOfficeCustomers,
  listOfficeEmployees,
};
