const crypto = require("crypto");
const mongoose = require("mongoose");
const Delivery = require("../models/delivery.model");
const User = require("../models/user.model");
const { DeliveryOffice } = require("../models/deliveryCenter.models");
const {
  fail,
  normalizeState,
  getTerritoryContext,
  assertBranchOrStateInTerritory,
  parseDateRange,
  writeDeliveryAudit,
} = require("./deliveryCenter.territory");

const roundMoney = (v) => Number((Number(v || 0) + Number.EPSILON).toFixed(2));
const cleanText = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const normalizePhone = (v) => String(v ?? "").trim().replace(/\s+/g, "");

const ALLOWED_VEHICLE_TYPES = Object.freeze([
  "MOTORCYCLE",
  "TRICYCLE",
  "BICYCLE",
  "CAR",
  "VAN",
  "TRUCK",
  "OTHER",
]);

const ALLOWED_DOC_TYPES = Object.freeze([
  "NIN_SLIP",
  "DRIVERS_LICENSE",
  "VEHICLE_REGISTRATION",
  "UTILITY_BILL",
  "PASSPORT_PHOTO",
  "GUARANTOR_FORM",
  "NATIONAL_ID",
  "OTHER",
]);

const NON_LINKABLE_ROLES = new Set([
  "HEAD_OFFICE",
  "HEAD_OFFICE_ADMIN",
  "SUPER_ADMIN",
  "ADMIN",
  "SVP",
  "STAFF",
  "DELIVERY_MANAGER",
  "BRANCH_MANAGER",
  "STATE_MANAGER",
  "ZONAL_MANAGER",
  "BUSINESS_PARTNER",
]);

function maskPhone(phone) {
  const s = String(phone || "").trim();
  if (s.length <= 4) return "****";
  return `${s.slice(0, 4)}****${s.slice(-2)}`;
}

function maskName(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "ServicePay User";
  return parts
    .map((p) => (p.length <= 2 ? `${p[0] || "*"}*` : `${p.slice(0, 2)}${"*".repeat(Math.min(4, p.length - 2))}`))
    .join(" ");
}

function maskNin(rawNin) {
  const digits = String(rawNin || "").replace(/\D+/g, "");
  if (!digits) return null;
  if (digits.length !== 11) {
    throw fail("NIN must be exactly 11 digits.", 400);
  }
  return {
    masked: `${digits.slice(0, 3)}****${digits.slice(-4)}`,
    hash: crypto.createHash("sha256").update(`servicepay-nin:${digits}`).digest("hex").slice(0, 24),
  };
}

function sanitizeProfilePhoto(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (/^https:\/\/[^\s]{5,1000}$/i.test(value)) return value;
  if (/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]{10,480000}$/i.test(value)) {
    return value;
  }
  throw fail("Profile photo must be a valid HTTPS image URL or PNG/JPEG/WEBP image under 350KB.", 400);
}

function generateRiderCode() {
  const ts = Date.now().toString().slice(-6);
  const rand = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `SPR-${ts}-${rand}`;
}

async function allocateUniqueRiderId() {
  let code = generateRiderCode();
  for (let i = 0; i < 8; i++) {
    const exists = await User.exists({ riderId: code });
    if (!exists) return code;
    code = generateRiderCode();
  }
  return `SPR-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

async function resolveTargetOffice(req, { requireOffice = true } = {}) {
  const ctx = getTerritoryContext(req);
  const requestedOfficeId = cleanText(req.body?.officeId || req.body?.deliveryOfficeId || req.query?.officeId, 64);

  if (ctx.isHeadOffice) {
    if (!requestedOfficeId) {
      if (requireOffice) throw fail("Head Office must select a Delivery Office for this rider.", 400);
      return { ctx, office: null };
    }
    if (!mongoose.isValidObjectId(requestedOfficeId)) {
      throw fail("Invalid Delivery Office ID.", 400);
    }
    const office = await DeliveryOffice.findById(requestedOfficeId).lean();
    if (!office) throw fail("Selected Delivery Office was not found.", 404);
    return { ctx, office };
  }

  // Delivery Manager: strictly bound to their assigned Delivery Office
  if (!ctx.assignedOfficeId || !mongoose.isValidObjectId(ctx.assignedOfficeId)) {
    throw fail(
      "Head Office must assign a Delivery Office to your account before you can create or manage riders.",
      403
    );
  }
  if (requestedOfficeId && requestedOfficeId !== ctx.assignedOfficeId) {
    throw fail("You cannot create or manage riders belonging to another delivery office.", 403);
  }
  const office = await DeliveryOffice.findById(ctx.assignedOfficeId).lean();
  if (!office) {
    throw fail(
      "Your assigned Delivery Office could not be found. Please contact Head Office.",
      403
    );
  }
  return { ctx, office };
}

function assertRiderInOfficeScope(req, rider) {
  const ctx = getTerritoryContext(req);
  if (ctx.isHeadOffice) return true;
  if (!rider) throw fail("Rider not found.", 404);

  if (!ctx.assignedOfficeId || !mongoose.isValidObjectId(ctx.assignedOfficeId)) {
    throw fail(
      "Head Office must assign a Delivery Office to your account before you can manage riders.",
      403
    );
  }
  const riderOfficeId = rider.deliveryOfficeId
    ? String(rider.deliveryOfficeId._id || rider.deliveryOfficeId)
    : "";
  // STRICT OFFICE-LEVEL ISOLATION: A Delivery Manager may ONLY access riders explicitly
  // assigned, registered under, or transferred to their verified office. Being in the same
  // state, LGA, or branch NEVER grants access to unassigned or another office's riders.
  if (!riderOfficeId || riderOfficeId !== ctx.assignedOfficeId) {
    throw fail("You are not authorized to view or manage riders belonging to another delivery office.", 403);
  }
  return true;
}

function buildRiderScopeFilter(req) {
  const ctx = getTerritoryContext(req);
  const filter = { role: "DELIVERY_RIDER" };
  if (ctx.isHeadOffice) {
    if (ctx.officeId && mongoose.isValidObjectId(ctx.officeId)) {
      filter.deliveryOfficeId = new mongoose.Types.ObjectId(ctx.officeId);
    }
    return filter;
  }
  if (!ctx.assignedOfficeId || !mongoose.isValidObjectId(ctx.assignedOfficeId)) {
    return { _id: { $in: [] } };
  }
  // STRICT OFFICE-LEVEL ISOLATION: exact verified deliveryOfficeId match ONLY.
  filter.deliveryOfficeId = new mongoose.Types.ObjectId(ctx.assignedOfficeId);
  return filter;
}

function formatRiderSummary(r, statMap, periodStatMap, windowMaps, rangePeriod) {
  const idStr = String(r._id);
  const st = statMap.get(idStr) || { totalAssigned: 0, delivered: 0, failed: 0, inProgress: 0, earnedTotal: 0 };
  const pst = periodStatMap.get(idStr) || { totalAssigned: 0, delivered: 0, failed: 0, inProgress: 0, earnedTotal: 0 };
  const daily = windowMaps.daily.get(idStr) || { delivered: 0, earnedTotal: 0, totalAssigned: 0 };
  const weekly = windowMaps.weekly.get(idStr) || { delivered: 0, earnedTotal: 0, totalAssigned: 0 };
  const monthly = windowMaps.monthly.get(idStr) || { delivered: 0, earnedTotal: 0, totalAssigned: 0 };
  const yearly = windowMaps.yearly.get(idStr) || { delivered: 0, earnedTotal: 0, totalAssigned: 0 };

  const coords =
    (Array.isArray(r.riderCurrentLocation?.coordinates) && r.riderCurrentLocation.coordinates.length === 2
      ? r.riderCurrentLocation.coordinates
      : null) ||
    (Array.isArray(r.currentLocation?.coordinates) && r.currentLocation.coordinates.length === 2
      ? r.currentLocation.coordinates
      : null);

  const hasCoords = Array.isArray(coords) && (Number(coords[0]) !== 0 || Number(coords[1]) !== 0);
  const hasConsent = r.riderProfile?.gpsConsentGranted === true || Boolean(r.riderLastOnlineAt && hasCoords);
  const hasRealGps = hasConsent && hasCoords;

  const verificationStatus = String(
    r.riderVerificationStatus || r.riderProfile?.verificationStatus || "PENDING"
  ).toUpperCase();

  const availabilityStatus = String(
    r.availabilityStatus || (r.isAvailable ? "ONLINE" : "OFFLINE")
  ).toUpperCase();

  const office = r.deliveryOfficeId && typeof r.deliveryOfficeId === "object" ? r.deliveryOfficeId : null;
  const totalEarned = roundMoney(Math.max(Number(r.totalRiderEarnings || 0), Number(st.earnedTotal || 0)));
  const outstandingBalance = roundMoney(Number(r.pendingRiderSettlement || 0));
  const settledTotal = roundMoney(Number(r.settledRiderEarnings || 0));
  const walletBalance = roundMoney(Number(r.riderWalletBalance || r.pendingRiderSettlement || 0));

  return {
    _id: r._id,
    riderId: r.riderId || `SPR-${String(r._id).slice(-6).toUpperCase()}`,
    fullName: r.fullName || r.name || "",
    email: r.email || "",
    phone: r.phone || "",
    profilePhotoUrl: r.profilePhotoUrl || "",
    state: r.riderState || r.state || "",
    lga: r.riderLga || r.lga || "",
    riderAddress: r.riderAddress || "",
    operationalLocation: r.riderOperationalLocation || [r.riderLga || r.lga, r.riderState || r.state].filter(Boolean).join(", "),
    vehicleType: r.vehicleType || "MOTORCYCLE",
    plateNumber: r.plateNumber || r.riderProfile?.motorcyclePlate || "",
    emergencyContact: {
      name: r.riderEmergencyContactName || "",
      phone: r.riderEmergencyContactPhone || "",
    },
    ninMasked: r.ninNumberMasked || "",
    ninVerificationStatus: r.ninVerificationStatus || (r.ninNumberMasked ? "PENDING" : "NOT_SUBMITTED"),
    branch: r.branchId || null,
    deliveryOffice: office
      ? {
          _id: office._id,
          officeCode: office.officeCode || "",
          name: office.name || "",
          state: office.state || "",
          lga: office.lga || "",
          address: office.address || "",
        }
      : null,
    status: r.status || "ACTIVE",
    availabilityStatus,
    isAvailable: availabilityStatus === "ONLINE" || Boolean(r.isAvailable),
    isOnline: availabilityStatus === "ONLINE" || availabilityStatus === "BUSY" || Boolean(r.isOnline),
    riderVerificationStatus: verificationStatus,
    riderVerificationNote: r.riderVerificationNote || "",
    riderVerifiedAt: r.riderVerifiedAt || null,
    riderProfile: {
      ...(r.riderProfile || {}),
      motorcyclePlate: r.plateNumber || r.riderProfile?.motorcyclePlate || "",
      verificationStatus,
      documents: Array.isArray(r.riderProfile?.documents) ? r.riderProfile.documents : [],
    },
    officeHistory: Array.isArray(r.riderOfficeHistory) ? r.riderOfficeHistory : [],
    walletBalance,
    earnings: {
      totalEarned,
      outstandingBalance,
      settledTotal,
      walletBalance,
    },
    performance: {
      totalAssigned: st.totalAssigned,
      delivered: st.delivered,
      completed: st.delivered,
      failed: st.failed,
      inProgress: st.inProgress,
      earnedTotal: roundMoney(st.earnedTotal),
      completionRate: st.totalAssigned > 0 ? roundMoney((st.delivered / st.totalAssigned) * 100) : 0,
      period: rangePeriod,
      periodAssigned: pst.totalAssigned,
      periodDelivered: pst.delivered,
      periodFailed: pst.failed,
      periodEarned: roundMoney(pst.earnedTotal),
      windows: {
        daily: { delivered: daily.delivered, assigned: daily.totalAssigned, earned: roundMoney(daily.earnedTotal) },
        weekly: { delivered: weekly.delivered, assigned: weekly.totalAssigned, earned: roundMoney(weekly.earnedTotal) },
        monthly: { delivered: monthly.delivered, assigned: monthly.totalAssigned, earned: roundMoney(monthly.earnedTotal) },
        yearly: { delivered: yearly.delivered, assigned: yearly.totalAssigned, earned: roundMoney(yearly.earnedTotal) },
      },
    },
    gps: hasRealGps
      ? {
          status: "LIVE_CONSENTED",
          longitude: Number(coords[0]),
          latitude: Number(coords[1]),
          updatedAt: r.riderLastOnlineAt || r.updatedAt || null,
        }
      : {
          status: "UNAVAILABLE",
          message: "Live location appears only when rider grants GPS permission during active deliveries.",
        },
    createdAt: r.createdAt || null,
  };
}

async function listRiders(req) {
  const ctx = getTerritoryContext(req);
  const filter = buildRiderScopeFilter(req);
  const search = cleanText(req.query?.search, 100);
  if (search) {
    const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    const searchOr = [
      { fullName: rx },
      { name: rx },
      { phone: rx },
      { email: rx },
      { riderId: rx },
      { plateNumber: rx },
      { "riderProfile.motorcyclePlate": rx },
    ];
    if (filter.$or) {
      filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
      delete filter.$or;
    } else {
      filter.$or = searchOr;
    }
  }

  const range = parseDateRange(req.query || { period: "monthly" });
  const riders = await User.find(filter)
    .select(
      "_id riderId fullName name email phone profilePhotoUrl state lga riderState riderLga riderAddress riderOperationalLocation vehicleType plateNumber riderEmergencyContactName riderEmergencyContactPhone ninNumberMasked ninVerificationStatus branchId deliveryOfficeId status availabilityStatus isAvailable isOnline currentLocation riderCurrentLocation riderLastOnlineAt riderVerificationStatus riderVerificationNote riderVerifiedAt riderProfile riderOfficeHistory riderWalletBalance totalRiderEarnings pendingRiderSettlement settledRiderEarnings createdAt updatedAt"
    )
    .populate("branchId", "name state code")
    .populate("deliveryOfficeId", "officeCode name state lga address contactPhone status")
    .sort({ createdAt: -1 })
    .lean();

  const riderIds = riders.map((r) => r._id);
  const now = new Date();
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const weekStart = new Date(dayStart);
  weekStart.setDate(weekStart.getDate() - 6);
  const monthStart = new Date(dayStart);
  monthStart.setDate(monthStart.getDate() - 29);
  const yearStart = new Date(dayStart);
  yearStart.setFullYear(yearStart.getFullYear() - 1);

  // Scope rider delivery stats strictly to the manager's office so transferred riders
  // never expose historical delivery/financial records from their previous office.
  const officeMatch = !ctx.isHeadOffice && ctx.assignedOfficeId && mongoose.isValidObjectId(ctx.assignedOfficeId)
    ? { officeId: new mongoose.Types.ObjectId(ctx.assignedOfficeId) }
    : ctx.isHeadOffice && ctx.officeId && mongoose.isValidObjectId(ctx.officeId)
    ? { officeId: new mongoose.Types.ObjectId(ctx.officeId) }
    : {};

  const aggForRange = (startDate) =>
    Delivery.aggregate([
      {
        $match: {
          assignedRiderId: { $in: riderIds },
          ...officeMatch,
          ...(startDate ? { createdAt: { $gte: startDate, $lte: range.end } } : {}),
        },
      },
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

  const [allStats, periodStats, dailyStats, weeklyStats, monthlyStats, yearlyStats] = riderIds.length
    ? await Promise.all([
        aggForRange(null),
        aggForRange(range.start),
        aggForRange(dayStart),
        aggForRange(weekStart),
        aggForRange(monthStart),
        aggForRange(yearStart),
      ])
    : [[], [], [], [], [], []];

  const toMap = (rows) => new Map(rows.map((s) => [String(s._id), s]));
  return riders.map((r) =>
    formatRiderSummary(
      r,
      toMap(allStats),
      toMap(periodStats),
      {
        daily: toMap(dailyStats),
        weekly: toMap(weeklyStats),
        monthly: toMap(monthlyStats),
        yearly: toMap(yearlyStats),
      },
      range.period
    )
  );
}

async function createRider(req) {
  const { ctx, office } = await resolveTargetOffice(req, { requireOffice: true });
  const b = req.body || {};

  const fullName = cleanText(b.fullName, 160);
  const phone = normalizePhone(b.phone);
  const email = cleanText(b.email, 160).toLowerCase();
  const riderAddress = cleanText(b.riderAddress || b.residentialAddress, 300);
  const vehicleType = String(b.vehicleType || "MOTORCYCLE").trim().toUpperCase();
  const plateNumber = cleanText(b.plateNumber || b.vehicleRegistrationNumber || b.motorcyclePlate, 40).toUpperCase();
  const emergencyName = cleanText(b.riderEmergencyContactName || b.emergencyContactName, 120);
  const emergencyPhone = normalizePhone(b.riderEmergencyContactPhone || b.emergencyContactPhone);
  const operationalLocation = cleanText(b.operationalLocation || b.riderOperationalLocation, 200);
  const riderState = normalizeState(b.riderState || b.state || office.state || "");
  const riderLga = cleanText(b.riderLga || b.lga || office.lga || "", 120);
  const passcode = String(b.passcode ?? b.password ?? "").trim();
  const profilePhotoUrl = sanitizeProfilePhoto(b.profilePhotoUrl || b.profilePhoto || "");
  const ninInfo = b.nin ? maskNin(b.nin) : null;
  const licenseNumber = cleanText(b.licenseNumber || b.idNumber, 64);
  const motorcycleModel = cleanText(b.motorcycleModel || b.vehicleModel, 80);

  if (!fullName) throw fail("Rider full name is required.", 400);
  if (!phone || phone.length < 7) throw fail("A valid rider phone number is required.", 400);
  if (!riderAddress) throw fail("Residential address is required.", 400);
  if (!ALLOWED_VEHICLE_TYPES.includes(vehicleType)) {
    throw fail(`Invalid vehicle type. Allowed: ${ALLOWED_VEHICLE_TYPES.join(", ")}.`, 400);
  }
  if (vehicleType !== "BICYCLE" && !plateNumber) {
    throw fail("Vehicle registration / plate number is required.", 400);
  }
  if (!emergencyName || !emergencyPhone) {
    throw fail("Emergency contact name and phone number are required.", 400);
  }
  if (passcode.length < 6) {
    throw fail("A secure passcode or password of at least 6 characters is required.", 400);
  }

  // Prevent duplicate accounts; offer secure account-linking workflow when eligible
  const dupQuery = [{ phone }];
  if (email) dupQuery.push({ email });
  const existing = await User.findOne({ $or: dupQuery })
    .select("_id fullName name phone email role status deliveryOfficeId")
    .lean();

  if (existing) {
    const existingRole = String(existing.role || "CUSTOMER").toUpperCase();
    const alreadyOtherOffice =
      existing.deliveryOfficeId && String(existing.deliveryOfficeId) !== String(office._id);
    const canLink =
      !NON_LINKABLE_ROLES.has(existingRole) &&
      (existingRole === "CUSTOMER" || (existingRole === "DELIVERY_RIDER" && (!alreadyOtherOffice || ctx.isHeadOffice)));

    const err = fail(
      canLink
        ? "A ServicePay account with this phone number or email already exists. Use the secure Account Linking workflow to link this account to your office."
        : "This phone number or email belongs to an existing ServicePay staff or another office's account and cannot be duplicated.",
      409
    );
    err.code = canLink ? "ACCOUNT_EXISTS_LINKABLE" : "ACCOUNT_EXISTS_LOCKED";
    err.existingAccount = {
      userId: existing._id,
      maskedName: maskName(existing.fullName || existing.name),
      maskedPhone: maskPhone(existing.phone),
      role: existingRole,
      canLink,
    };
    throw err;
  }

  const riderId = await allocateUniqueRiderId();
  const verifyNow = ctx.isHeadOffice && b.verifyImmediately === true;
  const verificationStatus = verifyNow ? "VERIFIED" : "PENDING";
  const initialDocs = Array.isArray(b.documents)
    ? b.documents.slice(0, 10).map((d) => ({
        docType: ALLOWED_DOC_TYPES.includes(String(d.docType || "").toUpperCase())
          ? String(d.docType).toUpperCase()
          : "OTHER",
        label: cleanText(d.label || d.docType || "Identity Document", 120),
        reference: cleanText(d.reference || "", 200),
        uploadedAt: new Date(),
      }))
    : [];

  if (ninInfo && !initialDocs.some((d) => d.docType === "NIN_SLIP")) {
    initialDocs.push({
      docType: "NIN_SLIP",
      label: "NIN Identity Details",
      reference: ninInfo.masked,
      uploadedAt: new Date(),
    });
  }

  const now = new Date();
  const rider = await User.create({
    fullName,
    phone,
    email: email || undefined,
    password: passcode,
    mustChangePassword: b.mustChangePassword === true,
    role: "DELIVERY_RIDER",
    status: b.activateAccount === false ? "SUSPENDED" : "ACTIVE",
    riderId,
    deliveryOfficeId: office._id,
    branchId: office.branchId || null,
    state: riderState,
    lga: riderLga,
    riderState,
    riderLga,
    riderAddress,
    riderOperationalLocation: operationalLocation || [riderLga, riderState].filter(Boolean).join(", "),
    profilePhotoUrl: profilePhotoUrl || undefined,
    vehicleType,
    plateNumber: plateNumber || null,
    riderEmergencyContactName: emergencyName,
    riderEmergencyContactPhone: emergencyPhone,
    ninNumberMasked: ninInfo ? ninInfo.masked : undefined,
    ninVerificationStatus: ninInfo ? (verifyNow ? "VERIFIED" : "PENDING") : undefined,
    ninVerificationReference: ninInfo ? ninInfo.hash : undefined,
    ninVerifiedAt: ninInfo && verifyNow ? now : null,
    availabilityStatus: "OFFLINE",
    riderVerificationStatus: verificationStatus,
    riderVerificationNote: cleanText(b.verificationNote, 300) || null,
    riderVerifiedBy: verifyNow ? req.user._id : null,
    riderVerifiedAt: verifyNow ? now : null,
    riderCreatedBy: req.user._id,
    riderJoinedAt: now,
    riderProfile: {
      motorcyclePlate: plateNumber || "",
      motorcycleModel,
      licenseNumber,
      verificationStatus,
      verifiedBy: verifyNow ? req.user._id : null,
      verifiedAt: verifyNow ? now : null,
      gpsConsentGranted: false,
      documents: initialDocs,
    },
    riderOfficeHistory: [
      {
        officeId: office._id,
        officeCode: office.officeCode || "",
        officeName: office.name || "",
        assignedAt: now,
        unassignedAt: null,
        reason: ctx.isHeadOffice ? "Created by Head Office" : "Created by Delivery Manager",
        changedBy: req.user._id,
      },
    ],
  });

  await writeDeliveryAudit(req, {
    action: "RIDER_CREATED",
    entityType: "User",
    entityId: rider._id,
    officeId: office._id,
    branchId: office.branchId || null,
    state: office.state,
    summary: `Created rider ${rider.fullName} (${rider.riderId}) for office ${office.name} (${office.officeCode})`,
    metadata: { riderId: rider.riderId, officeCode: office.officeCode, vehicleType, verificationStatus },
  });

  const populated = await User.findById(rider._id)
    .populate("deliveryOfficeId", "officeCode name state lga address contactPhone")
    .lean();
  const emptyMap = new Map();
  return formatRiderSummary(
    populated,
    emptyMap,
    emptyMap,
    { daily: emptyMap, weekly: emptyMap, monthly: emptyMap, yearly: emptyMap },
    "monthly"
  );
}

async function linkExistingAccountAsRider(req) {
  const { ctx, office } = await resolveTargetOffice(req, { requireOffice: true });
  const b = req.body || {};

  if (b.confirmLink !== true) {
    throw fail("Explicit confirmation (confirmLink: true) is required to link an existing ServicePay account.", 400);
  }

  const phone = normalizePhone(b.phone);
  const email = cleanText(b.email, 160).toLowerCase();
  if (!phone && !email) {
    throw fail("Provide the existing account's phone number or email address to link.", 400);
  }

  const query = [];
  if (phone) query.push({ phone });
  if (email) query.push({ email });
  const user = await User.findOne({ $or: query });
  if (!user) throw fail("No existing ServicePay account matched that phone number or email.", 404);

  const currentRole = String(user.role || "CUSTOMER").toUpperCase();
  if (NON_LINKABLE_ROLES.has(currentRole)) {
    throw fail("Staff, Manager, Partner, or Admin accounts cannot be linked as Delivery Riders.", 403);
  }
  if (
    currentRole === "DELIVERY_RIDER" &&
    user.deliveryOfficeId &&
    String(user.deliveryOfficeId) !== String(office._id) &&
    !ctx.isHeadOffice
  ) {
    throw fail("This rider is already assigned to another delivery office. Only Head Office can transfer riders.", 403);
  }

  const vehicleType = String(b.vehicleType || user.vehicleType || "MOTORCYCLE").trim().toUpperCase();
  if (!ALLOWED_VEHICLE_TYPES.includes(vehicleType)) {
    throw fail(`Invalid vehicle type. Allowed: ${ALLOWED_VEHICLE_TYPES.join(", ")}.`, 400);
  }
  const plateNumber = cleanText(b.plateNumber || b.vehicleRegistrationNumber || user.plateNumber, 40).toUpperCase();
  const riderAddress = cleanText(b.riderAddress || b.residentialAddress || user.riderAddress, 300);
  const emergencyName = cleanText(b.riderEmergencyContactName || b.emergencyContactName || user.riderEmergencyContactName, 120);
  const emergencyPhone = normalizePhone(b.riderEmergencyContactPhone || b.emergencyContactPhone || user.riderEmergencyContactPhone);
  const operationalLocation = cleanText(b.operationalLocation || b.riderOperationalLocation || user.riderOperationalLocation, 200);
  const ninInfo = b.nin ? maskNin(b.nin) : null;
  const profilePhotoUrl = b.profilePhotoUrl ? sanitizeProfilePhoto(b.profilePhotoUrl) : "";

  const now = new Date();
  if (!user.riderId) user.riderId = await allocateUniqueRiderId();
  user.role = "DELIVERY_RIDER";
  user.status = "ACTIVE";
  user.deliveryOfficeId = office._id;
  user.branchId = office.branchId || user.branchId || null;
  user.riderState = normalizeState(b.riderState || b.state || office.state || user.state || "");
  user.state = user.riderState || user.state;
  user.riderLga = cleanText(b.riderLga || b.lga || office.lga || user.lga || "", 120);
  user.lga = user.riderLga || user.lga;
  if (riderAddress) user.riderAddress = riderAddress;
  if (operationalLocation) user.riderOperationalLocation = operationalLocation;
  if (profilePhotoUrl) user.profilePhotoUrl = profilePhotoUrl;
  user.vehicleType = vehicleType;
  if (plateNumber) user.plateNumber = plateNumber;
  if (emergencyName) user.riderEmergencyContactName = emergencyName;
  if (emergencyPhone) user.riderEmergencyContactPhone = emergencyPhone;
  if (ninInfo) {
    user.ninNumberMasked = ninInfo.masked;
    user.ninVerificationReference = ninInfo.hash;
    user.ninVerificationStatus = ctx.isHeadOffice && b.verifyImmediately === true ? "VERIFIED" : "PENDING";
  }
  if (!user.riderJoinedAt) user.riderJoinedAt = now;
  const verificationStatus =
    ctx.isHeadOffice && b.verifyImmediately === true
      ? "VERIFIED"
      : user.riderVerificationStatus === "VERIFIED"
      ? "VERIFIED"
      : "PENDING";
  user.riderVerificationStatus = verificationStatus;
  if (verificationStatus === "VERIFIED" && !user.riderVerifiedAt) {
    user.riderVerifiedBy = req.user._id;
    user.riderVerifiedAt = now;
  }

  const currentProfile = user.riderProfile ? user.riderProfile.toObject() : {};
  user.riderProfile = {
    ...currentProfile,
    motorcyclePlate: plateNumber || currentProfile.motorcyclePlate || "",
    motorcycleModel: cleanText(b.motorcycleModel || currentProfile.motorcycleModel, 80),
    licenseNumber: cleanText(b.licenseNumber || currentProfile.licenseNumber, 64),
    verificationStatus,
    documents: Array.isArray(currentProfile.documents) ? currentProfile.documents : [],
  };

  const history = Array.isArray(user.riderOfficeHistory) ? user.riderOfficeHistory : [];
  for (const h of history) {
    if (!h.unassignedAt) h.unassignedAt = now;
  }
  history.push({
    officeId: office._id,
    officeCode: office.officeCode || "",
    officeName: office.name || "",
    assignedAt: now,
    unassignedAt: null,
    reason: "Existing ServicePay account securely linked as Delivery Rider",
    changedBy: req.user._id,
  });
  user.riderOfficeHistory = history;
  await user.save();

  await writeDeliveryAudit(req, {
    action: "RIDER_ACCOUNT_LINKED",
    entityType: "User",
    entityId: user._id,
    officeId: office._id,
    branchId: office.branchId || null,
    state: office.state,
    summary: `Linked existing account ${user.fullName || user.phone} (${user.riderId}) to office ${office.name} (${office.officeCode})`,
    metadata: { riderId: user.riderId, officeCode: office.officeCode, previousRole: currentRole },
  });

  const populated = await User.findById(user._id)
    .populate("deliveryOfficeId", "officeCode name state lga address contactPhone")
    .lean();
  const emptyMap = new Map();
  return formatRiderSummary(
    populated,
    emptyMap,
    emptyMap,
    { daily: emptyMap, weekly: emptyMap, monthly: emptyMap, yearly: emptyMap },
    "monthly"
  );
}

async function updateRiderProfile(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid rider ID.", 400);
  const rider = await User.findOne({ _id: id, role: "DELIVERY_RIDER" });
  if (!rider) throw fail("Rider not found.", 404);
  assertRiderInOfficeScope(req, rider);

  const ctx = getTerritoryContext(req);
  const b = req.body || {};

  if (b.fullName !== undefined) {
    const name = cleanText(b.fullName, 160);
    if (!name) throw fail("Rider full name cannot be empty.", 400);
    rider.fullName = name;
  }
  if (b.email !== undefined) {
    const email = cleanText(b.email, 160).toLowerCase();
    if (email) {
      const dup = await User.findOne({ email, _id: { $ne: rider._id } }).lean();
      if (dup) throw fail("Another account already uses this email address.", 409);
      rider.email = email;
    } else {
      rider.email = undefined;
    }
  }
  if (b.riderAddress !== undefined || b.residentialAddress !== undefined) {
    rider.riderAddress = cleanText(b.riderAddress ?? b.residentialAddress, 300);
  }
  if (b.operationalLocation !== undefined || b.riderOperationalLocation !== undefined) {
    rider.riderOperationalLocation = cleanText(b.operationalLocation ?? b.riderOperationalLocation, 200);
  }
  if (b.vehicleType !== undefined) {
    const vt = String(b.vehicleType || "").trim().toUpperCase();
    if (vt && !ALLOWED_VEHICLE_TYPES.includes(vt)) {
      throw fail(`Invalid vehicle type. Allowed: ${ALLOWED_VEHICLE_TYPES.join(", ")}.`, 400);
    }
    rider.vehicleType = vt || rider.vehicleType;
  }
  if (b.plateNumber !== undefined || b.motorcyclePlate !== undefined || b.vehicleRegistrationNumber !== undefined) {
    const plate = cleanText(b.plateNumber ?? b.vehicleRegistrationNumber ?? b.motorcyclePlate, 40).toUpperCase();
    rider.plateNumber = plate || null;
  }
  if (b.riderEmergencyContactName !== undefined || b.emergencyContactName !== undefined) {
    rider.riderEmergencyContactName = cleanText(b.riderEmergencyContactName ?? b.emergencyContactName, 120);
  }
  if (b.riderEmergencyContactPhone !== undefined || b.emergencyContactPhone !== undefined) {
    rider.riderEmergencyContactPhone = normalizePhone(b.riderEmergencyContactPhone ?? b.emergencyContactPhone);
  }
  if (b.profilePhotoUrl !== undefined) {
    rider.profilePhotoUrl = sanitizeProfilePhoto(b.profilePhotoUrl);
  }
  if (b.nin) {
    const ninInfo = maskNin(b.nin);
    rider.ninNumberMasked = ninInfo.masked;
    rider.ninVerificationReference = ninInfo.hash;
    if (rider.ninVerificationStatus !== "VERIFIED") rider.ninVerificationStatus = "PENDING";
  }

  if (typeof b.isAvailable === "boolean") {
    rider.isAvailable = b.isAvailable;
    rider.availabilityStatus = b.isAvailable ? "ONLINE" : "OFFLINE";
  }

  // Head Office verification control
  if (b.verificationStatus !== undefined) {
    const nextVer = String(b.verificationStatus).trim().toUpperCase();
    if (!["PENDING", "VERIFIED", "REJECTED"].includes(nextVer)) {
      throw fail("Verification status must be PENDING, VERIFIED, or REJECTED.", 400);
    }
    if (!ctx.isHeadOffice && nextVer === "VERIFIED") {
      throw fail("Only Head Office can mark a rider as VERIFIED.", 403);
    }
    rider.riderVerificationStatus = nextVer;
    if (b.verificationNote !== undefined) {
      rider.riderVerificationNote = cleanText(b.verificationNote, 300);
    }
    if (nextVer === "VERIFIED") {
      rider.riderVerifiedBy = req.user._id;
      rider.riderVerifiedAt = new Date();
      if (rider.ninNumberMasked) {
        rider.ninVerificationStatus = "VERIFIED";
        rider.ninVerifiedAt = new Date();
      }
    }
  }

  // Account activation / suspension control
  if (b.status !== undefined) {
    const nextStatus = String(b.status).trim().toUpperCase();
    if (!["ACTIVE", "SUSPENDED"].includes(nextStatus)) {
      throw fail("Status must be ACTIVE or SUSPENDED.", 400);
    }
    if (nextStatus === "ACTIVE" && !ctx.isHeadOffice) {
      const effectiveVer = String(
        rider.riderVerificationStatus || rider.riderProfile?.verificationStatus || "PENDING"
      ).toUpperCase();
      if (effectiveVer !== "VERIFIED") {
        throw fail(
          "Only verified riders can be activated by a Delivery Manager. Submit verification documents for Head Office verification first.",
          409
        );
      }
    }
    rider.status = nextStatus;
    if (nextStatus !== "ACTIVE") {
      rider.isAvailable = false;
      rider.availabilityStatus = "OFFLINE";
    }
  }

  const current = rider.riderProfile ? rider.riderProfile.toObject() : {};
  rider.riderProfile = {
    ...current,
    motorcyclePlate: rider.plateNumber || current.motorcyclePlate || "",
    ...(b.motorcycleModel !== undefined ? { motorcycleModel: cleanText(b.motorcycleModel, 80) } : {}),
    ...(b.licenseNumber !== undefined ? { licenseNumber: cleanText(b.licenseNumber, 64) } : {}),
    verificationStatus: ["PENDING", "VERIFIED", "REJECTED"].includes(String(rider.riderVerificationStatus || "").toUpperCase())
      ? String(rider.riderVerificationStatus).toUpperCase()
      : current.verificationStatus || "PENDING",
    ...(rider.riderVerifiedAt ? { verifiedBy: rider.riderVerifiedBy, verifiedAt: rider.riderVerifiedAt } : {}),
    ...(Array.isArray(b.documents)
      ? {
          documents: b.documents.slice(0, 15).map((d) => ({
            docType: ALLOWED_DOC_TYPES.includes(String(d.docType || "").toUpperCase())
              ? String(d.docType).toUpperCase()
              : "OTHER",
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
    officeId: rider.deliveryOfficeId || null,
    branchId: rider.branchId,
    state: rider.riderState || rider.state,
    summary: `Updated rider ${rider.fullName || rider.phone} (${rider.riderId || rider._id})`,
    metadata: {
      verificationStatus: rider.riderVerificationStatus,
      status: rider.status,
      isAvailable: rider.isAvailable,
    },
  });

  const populated = await User.findById(rider._id)
    .populate("deliveryOfficeId", "officeCode name state lga address contactPhone")
    .lean();
  const emptyMap = new Map();
  return formatRiderSummary(
    populated,
    emptyMap,
    emptyMap,
    { daily: emptyMap, weekly: emptyMap, monthly: emptyMap, yearly: emptyMap },
    "monthly"
  );
}

async function submitRiderDocuments(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid rider ID.", 400);
  const rider = await User.findOne({ _id: id, role: "DELIVERY_RIDER" });
  if (!rider) throw fail("Rider not found.", 404);
  assertRiderInOfficeScope(req, rider);

  const incoming = Array.isArray(req.body?.documents)
    ? req.body.documents
    : req.body?.docType || req.body?.label
    ? [req.body]
    : [];

  if (!incoming.length) {
    throw fail("Provide at least one verification document.", 400);
  }

  const current = rider.riderProfile ? rider.riderProfile.toObject() : {};
  const existingDocs = Array.isArray(current.documents) ? current.documents : [];
  const added = incoming.slice(0, 10).map((d) => ({
    docType: ALLOWED_DOC_TYPES.includes(String(d.docType || "").toUpperCase())
      ? String(d.docType).toUpperCase()
      : "OTHER",
    label: cleanText(d.label || d.docType || "Verification Document", 120),
    reference: cleanText(d.reference || d.documentNumber || "", 200),
    uploadedAt: new Date(),
  }));

  rider.riderProfile = {
    ...current,
    documents: [...existingDocs, ...added].slice(-20),
    verificationStatus: rider.riderVerificationStatus === "VERIFIED" ? "VERIFIED" : "PENDING",
  };
  if (rider.riderVerificationStatus !== "VERIFIED") {
    rider.riderVerificationStatus = "PENDING";
  }
  await rider.save();

  await writeDeliveryAudit(req, {
    action: "RIDER_DOCUMENTS_SUBMITTED",
    entityType: "User",
    entityId: rider._id,
    officeId: rider.deliveryOfficeId || null,
    branchId: rider.branchId,
    state: rider.riderState || rider.state,
    summary: `Submitted ${added.length} verification document(s) for rider ${rider.fullName || rider.phone}`,
    metadata: { docTypes: added.map((d) => d.docType) },
  });

  return {
    riderId: rider.riderId,
    verificationStatus: rider.riderVerificationStatus,
    documents: rider.riderProfile.documents,
  };
}

async function transferRiderBetweenOffices(req) {
  const ctx = getTerritoryContext(req);
  if (!ctx.isHeadOffice) {
    throw fail("Only Head Office can transfer riders between delivery offices.", 403);
  }
  const { id } = req.params;
  const targetOfficeId = cleanText(req.body?.targetOfficeId || req.body?.officeId, 64);
  const reason = cleanText(req.body?.reason, 300) || "Transferred by Head Office";

  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(targetOfficeId)) {
    throw fail("Valid rider ID and target Delivery Office ID are required.", 400);
  }

  const [rider, targetOffice] = await Promise.all([
    User.findOne({ _id: id, role: "DELIVERY_RIDER" }),
    DeliveryOffice.findById(targetOfficeId).lean(),
  ]);
  if (!rider) throw fail("Rider not found.", 404);
  if (!targetOffice) throw fail("Target Delivery Office not found.", 404);

  const prevOfficeId = rider.deliveryOfficeId ? String(rider.deliveryOfficeId) : null;
  if (prevOfficeId === String(targetOffice._id)) {
    throw fail("Rider is already assigned to this delivery office.", 409);
  }

  const now = new Date();
  const history = Array.isArray(rider.riderOfficeHistory) ? rider.riderOfficeHistory : [];
  for (const h of history) {
    if (!h.unassignedAt) {
      h.unassignedAt = now;
      if (!h.reason) h.reason = reason;
    }
  }
  history.push({
    officeId: targetOffice._id,
    officeCode: targetOffice.officeCode || "",
    officeName: targetOffice.name || "",
    assignedAt: now,
    unassignedAt: null,
    reason,
    changedBy: req.user._id,
  });

  // Update active office pointer ONLY — historical Delivery records and earnings remain completely untouched!
  rider.deliveryOfficeId = targetOffice._id;
  rider.branchId = targetOffice.branchId || rider.branchId || null;
  rider.riderState = targetOffice.state || rider.riderState;
  rider.state = targetOffice.state || rider.state;
  rider.riderLga = targetOffice.lga || rider.riderLga;
  rider.lga = targetOffice.lga || rider.lga;
  rider.riderOfficeHistory = history;
  await rider.save();

  await writeDeliveryAudit(req, {
    action: "RIDER_TRANSFERRED_OFFICE",
    entityType: "User",
    entityId: rider._id,
    officeId: targetOffice._id,
    branchId: targetOffice.branchId || null,
    state: targetOffice.state,
    summary: `Head Office transferred rider ${rider.fullName || rider.phone} (${rider.riderId}) to ${targetOffice.name} (${targetOffice.officeCode})`,
    metadata: {
      riderId: rider.riderId,
      previousOfficeId: prevOfficeId,
      targetOfficeId: targetOffice._id,
      targetOfficeCode: targetOffice.officeCode,
      reason,
    },
  });

  const populated = await User.findById(rider._id)
    .populate("deliveryOfficeId", "officeCode name state lga address contactPhone")
    .lean();
  const emptyMap = new Map();
  return formatRiderSummary(
    populated,
    emptyMap,
    emptyMap,
    { daily: emptyMap, weekly: emptyMap, monthly: emptyMap, yearly: emptyMap },
    "monthly"
  );
}

async function getRiderById(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid rider ID.", 400);
  const rider = await User.findOne({ _id: id, role: "DELIVERY_RIDER" })
    .select(
      "_id riderId fullName name email phone profilePhotoUrl state lga riderState riderLga riderAddress riderOperationalLocation vehicleType plateNumber riderEmergencyContactName riderEmergencyContactPhone ninNumberMasked ninVerificationStatus branchId deliveryOfficeId status availabilityStatus isAvailable isOnline currentLocation riderCurrentLocation riderLastOnlineAt riderVerificationStatus riderVerificationNote riderVerifiedAt riderProfile riderOfficeHistory riderWalletBalance totalRiderEarnings pendingRiderSettlement settledRiderEarnings createdAt updatedAt"
    )
    .populate("branchId", "name state code")
    .populate("deliveryOfficeId", "officeCode name state lga address contactPhone status")
    .lean();
  if (!rider) throw fail("Rider not found.", 404);
  assertRiderInOfficeScope(req, rider);

  const emptyMap = new Map();
  return formatRiderSummary(
    rider,
    emptyMap,
    emptyMap,
    { daily: emptyMap, weekly: emptyMap, monthly: emptyMap, yearly: emptyMap },
    "monthly"
  );
}

module.exports = {
  ALLOWED_VEHICLE_TYPES,
  ALLOWED_DOC_TYPES,
  buildRiderScopeFilter,
  assertRiderInOfficeScope,
  listRiders,
  getRiderById,
  createRider,
  linkExistingAccountAsRider,
  updateRiderProfile,
  submitRiderDocuments,
  transferRiderBetweenOffices,
};
