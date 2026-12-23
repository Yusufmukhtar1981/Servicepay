const mongoose = require("mongoose");
const User = require("../models/user.model");
const Delivery = require("../models/delivery.model");
const RiderWalletLedger = require("../models/riderWalletLedger.model");
const LogisticsRoute = require("../models/logisticsRoute.model");
const { DeliveryOffice } = require("../models/deliveryCenter.models");
const deliveryPricingService = require("./deliveryPricing.service");
const commissionControl = require("../config/commissionControl");
const { validateProhibitedItemsDeclaration } = require("./prohibitedItemsCompliance.service");
const {
  generateTrackingNumber,
  buildTrackingUrl,
  writeDeliveryAudit,
} = require("./deliveryCenter.territory");
const {
  generateDeliveryDocumentPdf,
  renderDeliveryDocumentHtml,
  normalizeFormat,
} = require("./deliveryDocument.service");

const roundMoney = (v) => Number((Number(v || 0) + Number.EPSILON).toFixed(2));
const cleanText = (v, max = 240) => String(v ?? "").trim().slice(0, max);

const fail = (message, status = 400, code = "RIDER_OPERATION_ERROR") =>
  Object.assign(new Error(message), { status, statusCode: status, code });

async function requireActiveRider(req) {
  const userId = req.user?._id || req.user?.id || req.userId;
  if (!userId) throw fail("Authentication is required.", 401, "UNAUTHORIZED");
  const rider = await User.findById(userId)
    .select(
      "_id fullName phone email role status riderId vehicleType plateNumber riderState riderLga riderAddress availabilityStatus deliveryOfficeId branchId profileImage avatarUrl totalRiderEarnings pendingRiderSettlement settledRiderEarnings"
    )
    .lean();
  if (!rider) throw fail("Rider account not found.", 404, "RIDER_NOT_FOUND");
  if (String(rider.role || "").toUpperCase() !== "DELIVERY_RIDER") {
    throw fail("Only Delivery Riders can access this resource.", 403, "FORBIDDEN");
  }
  if (String(rider.status || "").toUpperCase() !== "ACTIVE") {
    throw fail("Your rider account is not active.", 403, "RIDER_INACTIVE");
  }
  return rider;
}

async function resolveRiderOfficeContext(rider) {
  let office = null;
  if (rider.deliveryOfficeId && mongoose.isValidObjectId(rider.deliveryOfficeId)) {
    office = await DeliveryOffice.findById(rider.deliveryOfficeId).lean();
  }
  if (!office && rider.branchId && mongoose.isValidObjectId(rider.branchId)) {
    office = await DeliveryOffice.findOne({ branchId: rider.branchId, status: { $ne: "INACTIVE" } }).lean();
  }
  let manager = null;
  if (office?.assignedManagerId && mongoose.isValidObjectId(office.assignedManagerId)) {
    manager = await User.findById(office.assignedManagerId)
      .select("_id fullName phone email managerCode")
      .lean();
  }
  return { office, manager };
}

function startOfDay(d = new Date()) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function parseEarningsRange(query = {}) {
  const period = String(query.period || "monthly").trim().toLowerCase();
  const now = new Date();
  let start;
  let end = new Date(now);
  end.setHours(23, 59, 59, 999);

  if (period === "daily" || period === "today") {
    start = startOfDay(now);
  } else if (period === "weekly" || period === "week") {
    start = startOfDay(new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000));
  } else if (period === "yearly" || period === "year") {
    start = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
  } else if (period === "custom" && query.startDate) {
    const parsedStart = new Date(query.startDate);
    if (Number.isNaN(parsedStart.getTime())) throw fail("Invalid startDate.", 400);
    start = startOfDay(parsedStart);
    if (query.endDate) {
      const parsedEnd = new Date(query.endDate);
      if (Number.isNaN(parsedEnd.getTime())) throw fail("Invalid endDate.", 400);
      end = new Date(parsedEnd);
      end.setHours(23, 59, 59, 999);
    }
  } else {
    start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  }
  return { period, start, end };
}

async function getRiderDashboardSummary(req) {
  const rider = await requireActiveRider(req);
  const { office, manager } = await resolveRiderOfficeContext(rider);

  const now = new Date();
  const todayStart = startOfDay(now);
  const weekStart = startOfDay(new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000));
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);

  const riderScopeFilter = {
    $or: [{ assignedRiderId: rider._id }, { createdByRiderId: rider._id }],
  };

  const [orders, commissionState] = await Promise.all([
    Delivery.find(riderScopeFilter)
      .select(
        "_id status paymentStatus deliveryFee riderCommissionAmount riderCommissionStatus riderCommissionCredited assignedRiderId createdByRiderId createdAt deliveredAt"
      )
      .lean(),
    commissionControl.getState().catch(() => ({ commissionsEnabled: false })),
  ]);

  let todayTotalOrders = 0;
  let assignedOrders = 0;
  let createdOrders = 0;
  let pendingOrders = 0;
  let pickedUpOrders = 0;
  let inTransitOrders = 0;
  let deliveredOrders = 0;
  let failedOrCancelledOrders = 0;

  let todayEarnings = 0;
  let weeklyEarnings = 0;
  let monthlyEarnings = 0;
  let totalEarnings = 0;
  let paidEarnings = 0;
  let outstandingEarnings = 0;

  for (const o of orders) {
    const st = String(o.status || "").toUpperCase();
    const createdAt = o.createdAt ? new Date(o.createdAt) : null;
    const deliveredAt = o.deliveredAt ? new Date(o.deliveredAt) : createdAt;
    const isAssigned = o.assignedRiderId && String(o.assignedRiderId) === String(rider._id);
    const isCreated = o.createdByRiderId && String(o.createdByRiderId) === String(rider._id);

    if (createdAt && createdAt >= todayStart) todayTotalOrders += 1;
    if (isAssigned) assignedOrders += 1;
    if (isCreated) createdOrders += 1;

    if (st === "PENDING" || st === "ASSIGNED" || st === "ACCEPTED") pendingOrders += 1;
    else if (st === "PICKED_UP") pickedUpOrders += 1;
    else if (st === "IN_TRANSIT") inTransitOrders += 1;
    else if (st === "DELIVERED") deliveredOrders += 1;
    else if (st === "FAILED" || st === "CANCELLED" || st === "RETURNED") failedOrCancelledOrders += 1;

    // Real recorded commission earnings only — never fabricate when commissions are paused.
    if (isAssigned && st === "DELIVERED") {
      const earned = roundMoney(Number(o.riderCommissionAmount || 0));
      if (earned > 0) {
        totalEarnings = roundMoney(totalEarnings + earned);
        if (deliveredAt && deliveredAt >= todayStart) todayEarnings = roundMoney(todayEarnings + earned);
        if (deliveredAt && deliveredAt >= weekStart) weeklyEarnings = roundMoney(weeklyEarnings + earned);
        if (deliveredAt && deliveredAt >= monthStart) monthlyEarnings = roundMoney(monthlyEarnings + earned);
        if (String(o.riderCommissionStatus || "").toUpperCase() === "SETTLED") {
          paidEarnings = roundMoney(paidEarnings + earned);
        } else {
          outstandingEarnings = roundMoney(outstandingEarnings + earned);
        }
      }
    }
  }

  return {
    rider: {
      id: rider._id,
      riderId: rider.riderId || String(rider._id).slice(-6).toUpperCase(),
      fullName: rider.fullName || "ServicePay Rider",
      phone: rider.phone || "",
      email: rider.email || "",
      availabilityStatus: rider.availabilityStatus || "OFFLINE",
      profilePhoto: rider.profileImage || rider.avatarUrl || "",
      riderState: rider.riderState || "",
      riderLga: rider.riderLga || "",
    },
    office: office
      ? {
          id: office._id,
          name: office.name || "",
          officeCode: office.officeCode || "",
          address: office.address || "",
          lga: office.lga || "",
          state: office.state || "",
          contactPhone: office.contactPhone || "",
          allowRiderSelfAssign: office.allowRiderSelfAssign === true,
        }
      : null,
    deliveryManager: manager
      ? {
          id: manager._id,
          fullName: manager.fullName || "",
          phone: manager.phone || "",
          email: manager.email || "",
          managerCode: manager.managerCode || "",
        }
      : null,
    supportPhone: "09136151515",
    summary: {
      todayTotalOrders,
      assignedOrders,
      createdOrders,
      pendingOrders,
      pickedUpOrders,
      inTransitOrders,
      deliveredOrders,
      failedOrCancelledOrders,
      todayEarnings,
      weeklyEarnings,
      monthlyEarnings,
      totalEarnings,
      paidEarnings,
      outstandingEarnings,
      commissionPaused: commissionState?.commissionsEnabled === false,
    },
  };
}

async function getRiderDeliveryPricing(req) {
  const rider = await requireActiveRider(req);
  const { office } = await resolveRiderOfficeContext(rider);
  const localTariff = await deliveryPricingService.intraState();
  const routes = await LogisticsRoute.find({ active: true })
    .select("_id originState destinationState basePrice pricePerKg expressMultiplier")
    .sort({ originState: 1, destinationState: 1 })
    .limit(100)
    .lean()
    .catch(() => []);

  return {
    currency: "NGN",
    localStandardPrice: roundMoney(localTariff.price),
    localPriceVersion: localTariff.version || 0,
    canOverridePrice: false,
    officeState: office?.state || rider.riderState || "",
    officeName: office?.name || "",
    allowRiderSelfAssign: office?.allowRiderSelfAssign === true,
    interstateRoutes: routes.map((r) => ({
      id: r._id,
      originState: r.originState,
      destinationState: r.destinationState,
      basePrice: roundMoney(r.basePrice || 0),
      pricePerKg: roundMoney(r.pricePerKg || 0),
      expressMultiplier: Number(r.expressMultiplier || 1),
    })),
  };
}

async function createRiderDeliveryOrder(req) {
  const rider = await requireActiveRider(req);
  const { office, manager } = await resolveRiderOfficeContext(rider);
  if (!office) {
    throw fail(
      "Your rider profile is not assigned to an active Delivery Office. Contact your Delivery Manager.",
      403,
      "RIDER_OFFICE_REQUIRED"
    );
  }

  const body = req.body || {};

  // Idempotency protection against duplicate orders on slow/offline sync retries
  const rawKey = cleanText(
    req.headers["idempotency-key"] || body.idempotencyKey || body.riderIdempotencyKey || "",
    120
  );
  if (rawKey) {
    const existing = await Delivery.findOne({
      createdByRiderId: rider._id,
      riderIdempotencyKey: rawKey,
    }).lean();
    if (existing) {
      return {
        order: existing,
        duplicate: true,
        trackingNumber: existing.trackingNumber,
        receiptNumber: `RCP-${existing.trackingNumber}`,
        trackingUrl: buildTrackingUrl(existing.trackingNumber),
      };
    }
  }

  // Mandatory English & Hausa prohibited-items declaration
  const declaration = validateProhibitedItemsDeclaration(body, {
    defaultChannel: "RIDER_DASHBOARD",
    staffId: rider._id,
    recordedByRole: "DELIVERY_RIDER",
  });

  const senderName = cleanText(body.senderName, 120);
  const senderPhone = cleanText(body.senderPhone, 40);
  const receiverName = cleanText(body.receiverName, 120);
  const receiverPhone = cleanText(body.receiverPhone, 40);
  const pickupAddress = cleanText(body.pickupAddress, 300);
  const deliveryAddress = cleanText(body.deliveryAddress, 300);
  const pickupState = cleanText(body.pickupState || office.state || rider.riderState || "", 80);
  const deliveryState = cleanText(body.deliveryState || pickupState, 80);
  const packageDescription = cleanText(body.packageDescription || body.packageName, 300);
  const packageCategory = cleanText(body.packageCategory || "GENERAL", 60).toUpperCase();
  const packageWeight = Math.max(0, Number(body.packageWeight || 0) || 0);
  const packageQuantity = Math.max(1, parseInt(body.packageQuantity || 1, 10) || 1);
  const specialInstructions = cleanText(body.specialInstructions, 400);

  if (!senderName || !senderPhone || !receiverName || !receiverPhone || !pickupAddress || !deliveryAddress) {
    throw fail(
      "Sender details, receiver details, pickup location, and delivery destination are required.",
      400,
      "MISSING_REQUIRED_FIELDS"
    );
  }
  if (!packageDescription) {
    throw fail("Package description is required.", 400, "MISSING_PACKAGE_DESCRIPTION");
  }

  const scopeRaw = cleanText(body.deliveryScope || "INTRASTATE", 20).toUpperCase();
  const deliveryScope = scopeRaw === "INTERSTATE" ? "INTERSTATE" : "INTRASTATE";
  const serviceSpeed = cleanText(body.serviceSpeed || "STANDARD", 20).toUpperCase() === "EXPRESS"
    ? "EXPRESS"
    : "STANDARD";

  // Authoritative centrally configured pricing — riders cannot arbitrarily change official prices
  let officialFee = 0;
  if (deliveryScope === "INTERSTATE") {
    const route = await LogisticsRoute.findOne({
      active: true,
      originState: new RegExp(`^${pickupState.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
      destinationState: new RegExp(`^${deliveryState.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
    }).lean();
    if (!route) {
      throw fail(
        `No approved interstate route is configured from ${pickupState || "origin"} to ${deliveryState || "destination"}.`,
        400,
        "ROUTE_NOT_CONFIGURED"
      );
    }
    const base = Number(route.basePrice || 0) + Number(route.pricePerKg || 0) * Math.max(1, packageWeight);
    officialFee = roundMoney(serviceSpeed === "EXPRESS" ? base * Number(route.expressMultiplier || 1) : base);
  } else {
    const tariff = await deliveryPricingService.intraState();
    officialFee = roundMoney(tariff.price);
  }

  if (body.deliveryFee !== undefined && body.deliveryFee !== null && body.deliveryFee !== "") {
    const submittedFee = roundMoney(Number(body.deliveryFee));
    if (Number.isFinite(submittedFee) && Math.abs(submittedFee - officialFee) > 0.01) {
      throw fail(
        `Official delivery fee is ₦${officialFee.toLocaleString("en-NG", { minimumFractionDigits: 2 })}. Riders cannot change official prices without authorization.`,
        403,
        "PRICE_OVERRIDE_FORBIDDEN"
      );
    }
  }

  const allowedMethods = ["CASH", "POS", "BANK_TRANSFER", "WALLET"];
  const paymentMethod = cleanText(body.paymentMethod || "CASH", 24).toUpperCase();
  if (!allowedMethods.includes(paymentMethod)) {
    throw fail("Select an approved payment method (CASH, POS, BANK_TRANSFER, or WALLET).", 400);
  }

  // Cash collection vs company remittance: never auto-mark unpaid orders as PAID!
  const cashCollectedByRider = paymentMethod === "CASH" && body.cashCollectedByRider === true;
  const requestedPayStatus = cleanText(body.paymentStatus || "UNPAID", 24).toUpperCase();
  if (requestedPayStatus === "PAID" && !cashCollectedByRider) {
    throw fail(
      "Unpaid or unverified orders cannot be marked PAID automatically. Confirm cash collection or wait for Delivery Manager verification.",
      400,
      "PAYMENT_VERIFICATION_REQUIRED"
    );
  }
  // Even when a rider collects cash, company remittance stays false until office reconciliation;
  // order paymentStatus stays UNPAID until office verifies unless explicitly approved cash collection.
  const paymentStatus = "UNPAID";

  // Self-assignment policy check
  const wantsSelfAssign = body.assignToSelf === true;
  if (wantsSelfAssign && office.allowRiderSelfAssign !== true) {
    throw fail(
      "Your office policy requires the Delivery Manager to assign deliveries. Uncheck self-assignment to submit this order for office dispatch.",
      403,
      "SELF_ASSIGNMENT_NOT_ALLOWED"
    );
  }

  const trackingNumber = generateTrackingNumber();
  const now = new Date();
  const orderSource = cleanText(body.orderSource || "RIDER_WALK_IN", 24).toUpperCase() === "RIDER_OFFLINE"
    ? "RIDER_OFFLINE"
    : "RIDER_WALK_IN";

  const doc = await Delivery.create({
    trackingNumber,
    customerId: null,
    createdByRiderId: rider._id,
    riderIdempotencyKey: rawKey || undefined,
    officeId: office._id,
    branchId: office.branchId || rider.branchId || null,
    officeSnapshot: {
      officeId: office._id,
      officeCode: office.officeCode || "",
      name: office.name || "",
      state: office.state || "",
      lga: office.lga || "",
      address: office.address || "",
      contactPhone: office.contactPhone || "",
    },
    managerSnapshot: manager
      ? {
          managerId: manager._id,
          managerCode: manager.managerCode || "",
          fullName: manager.fullName || "",
          phone: manager.phone || "",
        }
      : undefined,
    orderSource,
    deliveryScope,
    serviceSpeed,
    senderName,
    senderPhone,
    receiverName,
    receiverPhone,
    pickupAddress,
    deliveryAddress,
    pickupState,
    deliveryState,
    pickupLga: cleanText(body.pickupLga || office.lga || "", 80),
    deliveryLga: cleanText(body.deliveryLga || "", 80),
    packageName: packageDescription.slice(0, 120),
    packageDescription,
    packageCategory,
    packageQuantity,
    packageWeight,
    specialInstructions,
    deliveryFee: officialFee,
    pricingType: deliveryScope === "INTERSTATE" ? "CUSTOM" : "STANDARD",
    paymentMethod,
    paymentStatus,
    cashCollection: {
      collectedByRider: cashCollectedByRider,
      collectedAmount: cashCollectedByRider ? officialFee : 0,
      collectedAt: cashCollectedByRider ? now : null,
      remittedToCompany: false,
      remittedAt: null,
      remittedByStaffId: null,
    },
    status: wantsSelfAssign ? "ACCEPTED" : "PENDING",
    assignedRiderId: wantsSelfAssign ? rider._id : null,
    riderName: wantsSelfAssign ? rider.fullName || "" : "",
    riderPhone: wantsSelfAssign ? rider.phone || "" : "",
    assignedAt: wantsSelfAssign ? now : null,
    acceptedAt: wantsSelfAssign ? now : null,
    prohibitedItemsDeclaration: declaration,
    trackingHistory: [
      {
        status: wantsSelfAssign ? "ACCEPTED" : "PENDING",
        note: `Order created by Rider ${rider.fullName || rider.riderId || rider._id} at ${office.name}${
          cashCollectedByRider ? " (Cash collected by rider — pending office remittance)" : ""
        }.`,
        updatedBy: rider._id,
        updatedByRole: "DELIVERY_RIDER",
        timestamp: now,
      },
    ],
  });

  await writeDeliveryAudit(req, {
    action: "RIDER_ORDER_CREATED",
    entityType: "DELIVERY",
    entityId: doc._id,
    officeId: office._id,
    details: {
      trackingNumber,
      createdByRiderId: rider._id,
      officeName: office.name,
      orderSource,
      deliveryScope,
      deliveryFee: officialFee,
      paymentMethod,
      cashCollectedByRider,
      selfAssigned: wantsSelfAssign,
    },
  }).catch(() => {});

  return {
    order: doc.toObject(),
    duplicate: false,
    trackingNumber,
    receiptNumber: `RCP-${trackingNumber}`,
    trackingUrl: buildTrackingUrl(trackingNumber),
  };
}

async function getRiderEarningsReport(req) {
  const rider = await requireActiveRider(req);
  const { period, start, end } = parseEarningsRange(req.query);
  const commissionState = await commissionControl.getState().catch(() => ({ commissionsEnabled: false }));

  const orders = await Delivery.find({
    assignedRiderId: rider._id,
    createdAt: { $gte: start, $lte: end },
  })
    .select(
      "_id trackingNumber status paymentStatus deliveryFee riderCommissionAmount riderCommissionStatus createdAt deliveredAt receiverName deliveryAddress"
    )
    .sort({ createdAt: -1 })
    .lean();

  let completedCount = 0;
  let failedOrCancelledCount = 0;
  let totalAttributableRevenue = 0;
  let riderEarnings = 0;
  let paidEarnings = 0;
  let outstandingEarnings = 0;
  const buckets = new Map();
  const history = [];

  for (const o of orders) {
    const st = String(o.status || "").toUpperCase();
    const d = o.deliveredAt ? new Date(o.deliveredAt) : new Date(o.createdAt);
    const key = period === "yearly"
      ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`
      : d.toISOString().slice(0, 10);

    if (!buckets.has(key)) {
      buckets.set(key, { label: key, completed: 0, revenue: 0, earnings: 0 });
    }
    const bucket = buckets.get(key);

    if (st === "DELIVERED") {
      completedCount += 1;
      const fee = roundMoney(Number(o.deliveryFee || 0));
      const comm = roundMoney(Number(o.riderCommissionAmount || 0));
      totalAttributableRevenue = roundMoney(totalAttributableRevenue + fee);
      riderEarnings = roundMoney(riderEarnings + comm);
      if (String(o.riderCommissionStatus || "").toUpperCase() === "SETTLED") {
        paidEarnings = roundMoney(paidEarnings + comm);
      } else {
        outstandingEarnings = roundMoney(outstandingEarnings + comm);
      }
      bucket.completed += 1;
      bucket.revenue = roundMoney(bucket.revenue + fee);
      bucket.earnings = roundMoney(bucket.earnings + comm);
      history.push({
        orderId: o._id,
        trackingNumber: o.trackingNumber,
        deliveredAt: o.deliveredAt || o.createdAt,
        deliveryFee: fee,
        commissionAmount: comm,
        commissionStatus: o.riderCommissionStatus || "PENDING",
        receiverName: o.receiverName || "",
      });
    } else if (st === "FAILED" || st === "CANCELLED" || st === "RETURNED") {
      failedOrCancelledCount += 1;
    }
  }

  const denominator = completedCount + failedOrCancelledCount;
  const successRate = denominator > 0 ? roundMoney((completedCount / denominator) * 100) : 0;

  // Also include recent ledger entries for this rider only
  const ledger = await RiderWalletLedger.find({ riderId: rider._id })
    .sort({ createdAt: -1 })
    .limit(20)
    .select("type amount status reference description createdAt")
    .lean()
    .catch(() => []);

  return {
    period,
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    commissionPaused: commissionState?.commissionsEnabled === false,
    metrics: {
      totalAssignedInPeriod: orders.length,
      completedDeliveries: completedCount,
      failedOrCancelledDeliveries: failedOrCancelledCount,
      deliverySuccessRate: successRate,
      totalAttributableRevenue,
      riderEarnings,
      paidEarnings,
      outstandingEarnings,
    },
    chart: Array.from(buckets.values()).sort((a, b) => a.label.localeCompare(b.label)),
    history: history.slice(0, 50),
    ledger,
  };
}

async function getRiderAuthorizedDeliveryReceipt(req, { pdf = true } = {}) {
  const rider = await requireActiveRider(req);
  const orderId = String(req.params.id || "").trim();
  if (!mongoose.isValidObjectId(orderId)) throw fail("Invalid delivery order ID.", 400);

  const order = await Delivery.findById(orderId).lean();
  if (!order) throw fail("Delivery order not found.", 404);

  const isAssigned = order.assignedRiderId && String(order.assignedRiderId) === String(rider._id);
  const isCreator = order.createdByRiderId && String(order.createdByRiderId) === String(rider._id);
  if (!isAssigned && !isCreator) {
    throw fail("You are not authorized to access this delivery receipt.", 403, "FORBIDDEN");
  }

  const format = normalizeFormat(req.query?.format || "a4");
  const docType = String(req.query?.type || "RECEIPT").toUpperCase() === "WAYBILL" ? "WAYBILL" : "RECEIPT";

  await writeDeliveryAudit(req, {
    action: "RECEIPT_ACCESSED",
    entityType: "DELIVERY",
    entityId: order._id,
    officeId: order.officeId || null,
    details: { trackingNumber: order.trackingNumber, format, docType, output: pdf ? "PDF" : "HTML", role: "DELIVERY_RIDER" },
  }).catch(() => {});

  if (pdf) {
    const buffer = await generateDeliveryDocumentPdf(order, { docType, format });
    const safeTrk = String(order.trackingNumber || order._id).replace(/[^A-Za-z0-9_-]/g, "_");
    return {
      buffer,
      filename: `servicepay-${docType.toLowerCase()}-${safeTrk}-${format}.pdf`,
    };
  }
  const html = await renderDeliveryDocumentHtml(order, { docType, format, autoPrint: req.query?.print === "1" });
  return { html };
}

module.exports = {
  requireActiveRider,
  resolveRiderOfficeContext,
  getRiderDashboardSummary,
  getRiderDeliveryPricing,
  createRiderDeliveryOrder,
  getRiderEarningsReport,
  getRiderAuthorizedDeliveryReceipt,
};
