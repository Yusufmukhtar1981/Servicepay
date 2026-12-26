const fs = require("fs");
const path = require("path");
const PDFDocument = require("pdfkit");
const mongoose = require("mongoose");
const User = require("../models/user.model");
const Delivery = require("../models/delivery.model");
const RiderWalletLedger = require("../models/riderWalletLedger.model");
const RiderWithdrawal = require("../models/riderWithdrawal.model");
const AppSettings = require("../models/appSettings.model");
const LogisticsRoute = require("../models/logisticsRoute.model");
const { DeliveryOffice } = require("../models/deliveryCenter.models");
const deliveryPricingService = require("./deliveryPricing.service");
const networkSettings = require("./riderNetwork.settings");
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

const ACTIVE_WITHDRAWAL_STATUSES = ["PENDING", "APPROVED", "PROCESSING"];
const DEFAULT_MIN_WITHDRAWAL = Math.max(Number(process.env.RIDER_MIN_WITHDRAWAL_AMOUNT || 1000), 0);
const DEFAULT_MAX_WITHDRAWAL = Math.max(Number(process.env.RIDER_MAX_WITHDRAWAL_AMOUNT || 500000), DEFAULT_MIN_WITHDRAWAL);
const DEFAULT_WITHDRAWAL_FEE = Math.max(Number(process.env.RIDER_WITHDRAWAL_FEE || 0), 0);

async function readCommissionControlState(rider = null) {
  const category = String(rider?.vehicleType || "").trim().toUpperCase() === "KEKE"
    ? "KEKE_RIDER"
    : "DELIVERY_RIDER";
  try {
    if (commissionControl && typeof commissionControl.isRoleEnabled === "function") {
      const roleEnabled = await commissionControl.isRoleEnabled(category);
      return {
        category,
        commissionsEnabled: roleEnabled === true,
        readOnly: roleEnabled !== true,
        message: roleEnabled ? "" : `${category} commission distribution is currently paused by Head Office.`,
      };
    }
  } catch (err) {
    console.warn("[RIDER_OPS] Role commission control read fell back safely:", err?.message || err);
  }
  return { category, commissionsEnabled: true, readOnly: false, message: "" };
}

function resolveWithdrawalControl(settings) {
  const c = settings?.riderWithdrawalControl || {};
  const minW = Number.isFinite(Number(c.minimumWithdrawal)) ? Math.max(0, Number(c.minimumWithdrawal)) : DEFAULT_MIN_WITHDRAWAL;
  const maxW = Number.isFinite(Number(c.maximumWithdrawal)) ? Math.max(minW, Number(c.maximumWithdrawal)) : DEFAULT_MAX_WITHDRAWAL;
  const fee = Number.isFinite(Number(c.withdrawalFee)) ? Math.max(0, Number(c.withdrawalFee)) : DEFAULT_WITHDRAWAL_FEE;
  return {
    enabled: c.enabled !== false,
    minimumWithdrawal: roundMoney(minW),
    maximumWithdrawal: roundMoney(maxW),
    withdrawalFee: roundMoney(fee),
  };
}

function formatWithdrawalStatusLabel(status) {
  const st = String(status || "").toUpperCase();
  if (st === "PAID") return "SUCCESSFUL";
  return st || "PENDING";
}

function mapWithdrawalItem(w) {
  return {
    id: w._id,
    reference: w.reference || "",
    amount: roundMoney(w.amount || 0),
    fee: roundMoney(w.fee || 0),
    totalDebit: roundMoney(w.totalDebit || w.amount || 0),
    netAmountToReceive: roundMoney(w.amount || 0),
    currency: w.currency || "NGN",
    status: String(w.status || "PENDING").toUpperCase(),
    displayStatus: formatWithdrawalStatusLabel(w.status),
    bankCode: w.bankCode || "",
    bankName: w.bankName || "",
    accountNumber: w.accountNumber || "",
    accountName: w.accountName || "",
    payoutReference: w.payoutReference || w.providerReference || "",
    rejectionReason: w.rejectionReason || "",
    failureReason: w.failureReason || "",
    requestedAt: w.requestedAt || w.createdAt,
    approvedAt: w.approvedAt || null,
    processingAt: w.processingAt || null,
    paidAt: w.paidAt || null,
    rejectedAt: w.rejectedAt || null,
    failedAt: w.failedAt || null,
    createdAt: w.createdAt,
  };
}

async function loadRiderWithdrawalSnapshot(rider) {
  const [activeAgg, paidAgg, recent, settings] = await Promise.all([
    RiderWithdrawal.aggregate([
      { $match: { riderId: rider._id, status: { $in: ACTIVE_WITHDRAWAL_STATUSES } } },
      { $group: { _id: null, amount: { $sum: "$amount" }, totalDebit: { $sum: "$totalDebit" }, count: { $sum: 1 } } },
    ]),
    RiderWithdrawal.aggregate([
      { $match: { riderId: rider._id, status: "PAID" } },
      { $group: { _id: null, amount: { $sum: "$amount" }, count: { $sum: 1 } } },
    ]),
    RiderWithdrawal.find({ riderId: rider._id }).sort({ createdAt: -1 }).limit(15).lean(),
    AppSettings.findOne({ key: "GLOBAL_SETTINGS" }).lean().catch(() => null),
  ]);
  const active = activeAgg[0] || {};
  const paid = paidAgg[0] || {};
  return {
    availableBalance: roundMoney(rider.pendingRiderSettlement || 0),
    totalWithdrawn: roundMoney(Math.max(Number(rider.settledRiderEarnings || 0), Number(paid.amount || 0))),
    pendingWithdrawals: roundMoney(active.totalDebit || active.amount || 0),
    pendingWithdrawalCount: Number(active.count || 0),
    paidWithdrawalCount: Number(paid.count || 0),
    withdrawalControl: resolveWithdrawalControl(settings),
    recentWithdrawals: recent.map(mapWithdrawalItem),
  };
}

const roundMoney = (v) => Number((Number(v || 0) + Number.EPSILON).toFixed(2));
const cleanText = (v, max = 240) => String(v ?? "").trim().slice(0, max);

const fail = (message, status = 400, code = "RIDER_OPERATION_ERROR") =>
  Object.assign(new Error(message), { status, statusCode: status, code });

async function requireActiveRider(req) {
  const userId = req.user?._id || req.user?.id || req.userId;
  if (!userId) throw fail("Authentication is required.", 401, "UNAUTHORIZED");
  const rider = await User.findById(userId)
    .select(
      "_id fullName phone email role status riderType riderId vehicleType plateNumber riderState riderLga riderAddress availabilityStatus deliveryOfficeId branchId profileImage avatarUrl riderVerificationStatus transactionPinSet totalRiderEarnings pendingRiderSettlement settledRiderEarnings"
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

  const [commissionState, orders, withdrawalSnap] = await Promise.all([
    readCommissionControlState(rider),
    Delivery.find(riderScopeFilter)
      .select(
        "_id status paymentStatus deliveryFee riderCommissionAmount riderCommissionStatus riderCommissionCredited assignedRiderId createdByRiderId createdAt deliveredAt"
      )
      .lean(),
    loadRiderWithdrawalSnapshot(rider),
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
  let deliveredTotalEarnings = 0;
  let paidEarnings = 0;
  let pendingEarnings = 0;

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
        deliveredTotalEarnings = roundMoney(deliveredTotalEarnings + earned);
        if (deliveredAt && deliveredAt >= todayStart) todayEarnings = roundMoney(todayEarnings + earned);
        if (deliveredAt && deliveredAt >= weekStart) weeklyEarnings = roundMoney(weeklyEarnings + earned);
        if (deliveredAt && deliveredAt >= monthStart) monthlyEarnings = roundMoney(monthlyEarnings + earned);
        if (String(o.riderCommissionStatus || "").toUpperCase() === "SETTLED") {
          paidEarnings = roundMoney(paidEarnings + earned);
        } else {
          pendingEarnings = roundMoney(pendingEarnings + earned);
        }
      }
    }
  }

  // Preserve historical rider earnings from User record without resetting or recalculating.
  const totalEarnings = roundMoney(Math.max(Number(rider.totalRiderEarnings || 0), deliveredTotalEarnings));

  return {
    rider: {
      id: rider._id,
      riderId: rider.riderId || String(rider._id).slice(-6).toUpperCase(),
      fullName: rider.fullName || "",
      phone: rider.phone || "",
      email: rider.email || "",
      availabilityStatus: rider.availabilityStatus || "OFFLINE",
      verificationStatus: rider.riderVerificationStatus || "PENDING",
      transactionPinSet: rider.transactionPinSet === true,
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
    withdrawalControl: withdrawalSnap.withdrawalControl,
    recentWithdrawals: withdrawalSnap.recentWithdrawals,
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
      availableBalance: withdrawalSnap.availableBalance,
      pendingEarnings,
      totalWithdrawn: withdrawalSnap.totalWithdrawn,
      pendingWithdrawals: withdrawalSnap.pendingWithdrawals,
      pendingWithdrawalCount: withdrawalSnap.pendingWithdrawalCount,
      paidEarnings,
      outstandingEarnings: pendingEarnings,
      commissionPaused: commissionState.commissionsEnabled === false,
      financialDataLoaded: true,
    },
  };
}

// Approved independent riders work without a Delivery Office. Everyone else
// keeps the office requirement.
async function isIndependentOperator(rider) {
  if (rider.riderType !== "INDEPENDENT_RIDER" || rider.deliveryOfficeId) return false;
  if (String(rider.riderVerificationStatus || "").toUpperCase() !== "VERIFIED") {
    throw fail("Head Office has not approved your rider account yet.", 403, "RIDER_NOT_APPROVED");
  }
  if (!(await networkSettings.read()).independentRidersEnabled) {
    throw fail("Independent rider operations are switched off by Head Office.", 403, "INDEPENDENT_RIDERS_DISABLED");
  }
  return true;
}

async function getRiderDeliveryPricing(req) {
  const rider = await requireActiveRider(req);
  const { office } = await resolveRiderOfficeContext(rider);
  const localTariff = await deliveryPricingService.intraState();
  const network = await networkSettings.read();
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
    canOverridePrice: network.offlineFlexiblePricing,
    offlineMinFee: network.offlineMinFee,
    offlineMaxFee: network.offlineMaxFee,
    officeState: office?.state || rider.riderState || "",
    officeName: office?.name || "",
    allowRiderSelfAssign: office?.allowRiderSelfAssign === true ||
      (rider.riderType === "INDEPENDENT_RIDER" && !rider.deliveryOfficeId),
    independent: rider.riderType === "INDEPENDENT_RIDER" && !rider.deliveryOfficeId,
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
  const independent = await isIndependentOperator(rider);
  const { office, manager } = independent ? { office: null, manager: null } : await resolveRiderOfficeContext(rider);
  if (!office && !independent) {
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
    channel: "RIDER_DASHBOARD",
    staffId: rider._id,
    recordedByRole: "DELIVERY_RIDER",
  });

  const senderName = cleanText(body.senderName, 120);
  const senderPhone = cleanText(body.senderPhone, 40);
  const receiverName = cleanText(body.receiverName, 120);
  const receiverPhone = cleanText(body.receiverPhone, 40);
  const pickupAddress = cleanText(body.pickupAddress, 300);
  const deliveryAddress = cleanText(body.deliveryAddress, 300);
  const pickupState = cleanText(body.pickupState || office?.state || rider.riderState || "", 80);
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

  // The configured tariff is the reference price. An offline order may carry a
  // negotiated fee within Head Office limits.
  const network = await networkSettings.read();
  const submitted = body.deliveryFee !== undefined && body.deliveryFee !== null && body.deliveryFee !== "";
  let officialFee = 0;
  if (deliveryScope === "INTERSTATE") {
    const route = await LogisticsRoute.findOne({
      active: true,
      originState: new RegExp(`^${pickupState.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
      destinationState: new RegExp(`^${deliveryState.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
    }).lean();
    if (!route && !(network.offlineFlexiblePricing && submitted)) {
      throw fail(
        `No approved interstate route is configured from ${pickupState || "origin"} to ${deliveryState || "destination"}.`,
        400,
        "ROUTE_NOT_CONFIGURED"
      );
    }
    if (route) {
      const base = Number(route.basePrice || 0) + Number(route.pricePerKg || 0) * Math.max(1, packageWeight);
      officialFee = roundMoney(serviceSpeed === "EXPRESS" ? base * Number(route.expressMultiplier || 1) : base);
    }
  } else {
    const tariff = await deliveryPricingService.intraState();
    officialFee = roundMoney(tariff.price);
  }

  const referenceFee = officialFee;
  let priceSource = "STANDARD";
  if (submitted && Math.abs(roundMoney(Number(body.deliveryFee)) - referenceFee) > 0.01) {
    if (!network.offlineFlexiblePricing) {
      throw fail(
        `Official delivery fee is ₦${referenceFee.toLocaleString("en-NG", { minimumFractionDigits: 2 })}. Riders cannot change official prices without authorization.`,
        403,
        "PRICE_OVERRIDE_FORBIDDEN"
      );
    }
    officialFee = networkSettings.offlineFee(body.deliveryFee, network);
    priceSource = "NEGOTIATED";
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
  // An independent rider has no office to dispatch to, so the job is theirs
  // unless they ask otherwise.
  const wantsSelfAssign = independent ? body.assignToSelf !== false : body.assignToSelf === true;
  if (wantsSelfAssign && String(rider.availabilityStatus || "OFFLINE").toUpperCase() === "OFFLINE") {
    const error = new Error("Go online before assigning a new delivery to yourself.");
    error.status = 409;
    throw error;
  }
  if (wantsSelfAssign && office && office.allowRiderSelfAssign !== true) {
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
    officeId: office?._id || null,
    branchId: office ? office.branchId || rider.branchId || null : null,
    officeSnapshot: office ? {
      officeId: office._id,
      officeCode: office.officeCode || "",
      name: office.name || "",
      state: office.state || "",
      lga: office.lga || "",
      address: office.address || "",
      contactPhone: office.contactPhone || "",
    } : undefined,
    priceBreakdown: { source: priceSource, referenceFee, agreedFee: officialFee, createdByRole: "DELIVERY_RIDER" },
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
    pickupLga: cleanText(body.pickupLga || office?.lga || rider.riderLga || "", 80),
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
        note: `Order created by Rider ${rider.fullName || rider.riderId || rider._id}${office ? ` at ${office.name}` : " (Independent)"}${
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
    officeId: office?._id || null,
    details: {
      trackingNumber,
      createdByRiderId: rider._id,
      officeName: office?.name || "Independent",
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
  const commissionState = await readCommissionControlState(rider);

  const [orders, withdrawalSnap, ledger] = await Promise.all([
    Delivery.find({
      assignedRiderId: rider._id,
      createdAt: { $gte: start, $lte: end },
    })
      .select(
        "_id trackingNumber status paymentStatus deliveryFee riderCommissionAmount riderCommissionStatus createdAt deliveredAt receiverName deliveryAddress"
      )
      .sort({ createdAt: -1 })
      .lean(),
    loadRiderWithdrawalSnapshot(rider),
    RiderWalletLedger.find({ riderId: rider._id })
      .sort({ createdAt: -1 })
      .limit(20)
      .select("type amount status reference description createdAt")
      .lean()
      .catch(() => []),
  ]);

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

  return {
    period,
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    commissionPaused: commissionState.commissionsEnabled === false,
    withdrawalControl: withdrawalSnap.withdrawalControl,
    wallet: {
      availableBalance: withdrawalSnap.availableBalance,
      pendingEarnings: outstandingEarnings,
      totalEarnings: roundMoney(Math.max(Number(rider.totalRiderEarnings || 0), riderEarnings)),
      totalWithdrawn: withdrawalSnap.totalWithdrawn,
      pendingWithdrawals: withdrawalSnap.pendingWithdrawals,
      pendingWithdrawalCount: withdrawalSnap.pendingWithdrawalCount,
      paidWithdrawalCount: withdrawalSnap.paidWithdrawalCount,
      financialDataLoaded: true,
    },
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
    withdrawals: withdrawalSnap.recentWithdrawals,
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

const ASSETS_DIR = path.join(__dirname, "..", "assets");
const LOGO_PATH = path.join(ASSETS_DIR, "branch-counter-logo.png");
const FONT_PATH = path.join(ASSETS_DIR, "DejaVuSans.ttf");

function escapeHtml(v = "") {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtNaira(v = 0) {
  return `₦${roundMoney(v).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function generateWithdrawalReceiptPdf(withdrawal, rider, office) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 40 });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const hasFont = fs.existsSync(FONT_PATH);
    if (hasFont) {
      doc.registerFont("SP-Regular", FONT_PATH);
      doc.font("SP-Regular");
    }

    const pageW = doc.page.width - 80;
    let y = 36;

    // Header band
    doc.roundedRect(40, y, pageW, 74, 8).fill("#0B6E4F");
    if (fs.existsSync(LOGO_PATH)) {
      try { doc.image(LOGO_PATH, 54, y + 13, { width: 48, height: 48 }); } catch (_) {}
    }
    doc.fillColor("#FFFFFF").fontSize(17).text("ServicePay Rider Withdrawal Receipt", 114, y + 16, { width: pageW - 90 });
    doc.fontSize(9.5).fillColor("#D1FAE5").text("Official Rider Commission Payout Document • https://servicepay.ng • Support: 09136151515", 114, y + 40, { width: pageW - 90 });
    y += 90;

    const statusUpper = String(withdrawal.status || "PENDING").toUpperCase();
    const displayStatus = formatWithdrawalStatusLabel(statusUpper);
    const isPaid = statusUpper === "PAID";
    const badgeBg = isPaid ? "#DCFCE7" : statusUpper === "REJECTED" || statusUpper === "FAILED" ? "#FEE2E2" : "#FEF3C7";
    const badgeFg = isPaid ? "#166534" : statusUpper === "REJECTED" || statusUpper === "FAILED" ? "#991B1B" : "#92400E";

    doc.roundedRect(40, y, pageW, 38, 6).fill(badgeBg);
    doc.fillColor(badgeFg).fontSize(11).text(
      `Status: ${displayStatus}${isPaid ? " — PAYOUT CONFIRMED" : " — NOT YET CONFIRMED PAID"}`,
      54,
      y + 12,
      { width: pageW - 28 }
    );
    y += 52;

    const rows = [
      ["Receipt Reference", withdrawal.reference || String(withdrawal._id)],
      ["Rider Name", rider.fullName || "-"],
      ["Rider ID", rider.riderId || String(rider._id).slice(-6).toUpperCase()],
      ["Assigned Office", office ? `${office.name}${office.state ? ` (${office.state})` : ""}` : "Not Assigned"],
      ["Destination Bank", withdrawal.bankName || "-"],
      ["Account Number", withdrawal.accountNumber || "-"],
      ["Verified Account Name", withdrawal.accountName || "-"],
      ["Withdrawal Amount", fmtNaira(withdrawal.amount || 0)],
      ["Applicable Fee", fmtNaira(withdrawal.fee || 0)],
      ["Total Debited from Balance", fmtNaira(withdrawal.totalDebit || withdrawal.amount || 0)],
      ["Net Amount to Receive", fmtNaira(withdrawal.amount || 0)],
      ["Requested At", withdrawal.requestedAt ? new Date(withdrawal.requestedAt).toLocaleString("en-NG") : "-"],
      ["Payout Reference", withdrawal.payoutReference || withdrawal.providerReference || (isPaid ? "Confirmed by Head Office" : "Pending payout confirmation")],
      ...(withdrawal.paidAt ? [["Paid At", new Date(withdrawal.paidAt).toLocaleString("en-NG")]] : []),
      ...(withdrawal.rejectionReason ? [["Rejection Reason", withdrawal.rejectionReason]] : []),
      ...(withdrawal.failureReason ? [["Failure Reason", withdrawal.failureReason]] : []),
    ];

    doc.fontSize(10);
    for (const [label, val] of rows) {
      doc.fillColor("#475569").text(label, 48, y, { width: 185 });
      doc.fillColor("#0F172A").text(String(val), 240, y, { width: pageW - 210 });
      y += 22;
      doc.moveTo(40, y - 5).lineTo(40 + pageW, y - 5).strokeColor("#E2E8F0").lineWidth(0.5).stroke();
    }

    y += 16;
    doc.fillColor("#64748B").fontSize(8.5).text(
      "This receipt reflects the live ServicePay Rider Withdrawal ledger at generation time. Withdrawals are only final when marked SUCCESSFUL (PAID) with confirmed payout.",
      40,
      y,
      { width: pageW }
    );
    doc.end();
  });
}

function renderWithdrawalReceiptHtml(withdrawal, rider, office) {
  const statusUpper = String(withdrawal.status || "PENDING").toUpperCase();
  const displayStatus = formatWithdrawalStatusLabel(statusUpper);
  const logoDataUrl = fs.existsSync(LOGO_PATH)
    ? `data:image/png;base64,${fs.readFileSync(LOGO_PATH).toString("base64")}`
    : "";
  return `<!doctype html><html><head><meta charset="utf-8"><title>Withdrawal Receipt ${escapeHtml(withdrawal.reference)}</title>
  <style>body{font-family:Arial,sans-serif;max-width:680px;margin:24px auto;padding:20px;color:#0f172a}
  .hdr{background:#0B6E4F;color:#fff;padding:18px;border-radius:10px;display:flex;gap:14px;align-items:center}
  .hdr img{height:46px}table{width:100%;border-collapse:collapse;margin-top:16px}td{padding:10px;border-bottom:1px solid #e2e8f0}
  td:first-child{color:#475569;width:42%;font-weight:600}.badge{margin-top:14px;padding:10px 14px;border-radius:8px;font-weight:700;background:${statusUpper === "PAID" ? "#dcfce7;color:#166534" : "#fef3c7;color:#92400e"}}
  </style></head><body>
  <div class="hdr">${logoDataUrl ? `<img src="${logoDataUrl}" alt="ServicePay"/>` : ""}<div><h2 style="margin:0">ServicePay Rider Withdrawal Receipt</h2><div style="font-size:12px;opacity:.9">https://servicepay.ng • Customer Support: 09136151515</div></div></div>
  <div class="badge">Status: ${escapeHtml(displayStatus)}</div>
  <table>
    <tr><td>Reference</td><td>${escapeHtml(withdrawal.reference)}</td></tr>
    <tr><td>Rider</td><td>${escapeHtml(rider.fullName)} (${escapeHtml(rider.riderId || "")})</td></tr>
    <tr><td>Office</td><td>${escapeHtml(office ? office.name : "Not Assigned")}</td></tr>
    <tr><td>Bank</td><td>${escapeHtml(withdrawal.bankName)}</td></tr>
    <tr><td>Account Number</td><td>${escapeHtml(withdrawal.accountNumber)}</td></tr>
    <tr><td>Verified Account Name</td><td>${escapeHtml(withdrawal.accountName)}</td></tr>
    <tr><td>Withdrawal Amount</td><td>${escapeHtml(fmtNaira(withdrawal.amount))}</td></tr>
    <tr><td>Applicable Fee</td><td>${escapeHtml(fmtNaira(withdrawal.fee))}</td></tr>
    <tr><td>Total Debited</td><td>${escapeHtml(fmtNaira(withdrawal.totalDebit || withdrawal.amount))}</td></tr>
    <tr><td>Net Amount to Receive</td><td><strong>${escapeHtml(fmtNaira(withdrawal.amount))}</strong></td></tr>
  </table></body></html>`;
}

async function getRiderAuthorizedWithdrawalReceipt(req, { pdf = true } = {}) {
  const rider = await requireActiveRider(req);
  const withdrawalId = String(req.params.id || "").trim();
  if (!mongoose.isValidObjectId(withdrawalId)) throw fail("Invalid withdrawal ID.", 400);

  const withdrawal = await RiderWithdrawal.findOne({ _id: withdrawalId, riderId: rider._id }).lean();
  if (!withdrawal) throw fail("Withdrawal record not found.", 404);

  const { office } = await resolveRiderOfficeContext(rider);
  if (pdf) {
    const buffer = await generateWithdrawalReceiptPdf(withdrawal, rider, office);
    const safeRef = String(withdrawal.reference || withdrawal._id).replace(/[^A-Za-z0-9_-]/g, "_");
    return { buffer, filename: `servicepay-withdrawal-${safeRef}.pdf` };
  }
  return { html: renderWithdrawalReceiptHtml(withdrawal, rider, office) };
}

module.exports = {
  requireActiveRider,
  resolveRiderOfficeContext,
  readCommissionControlState,
  getRiderDashboardSummary,
  getRiderDeliveryPricing,
  createRiderDeliveryOrder,
  getRiderEarningsReport,
  getRiderAuthorizedDeliveryReceipt,
  getRiderAuthorizedWithdrawalReceipt,
  generateWithdrawalReceiptPdf,
};
