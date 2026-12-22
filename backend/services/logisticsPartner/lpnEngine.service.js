const crypto = require("crypto");
const {
  LogisticsPartnerPlatformSettings,
  LogisticsPartner,
  PartnerBranch,
  PartnerMembership,
  PartnerRider,
  PartnerCustomer,
  PartnerDeliveryOrder,
  PartnerDeliveryStatusHistory,
  PartnerReceipt,
  PartnerPricing,
  PartnerBillingConfiguration,
  PartnerServiceCreditLedger,
  PartnerPlatformFee,
  PartnerPaymentRecord,
  PartnerExpense,
  PartnerProofOfDelivery,
  PartnerComplaint,
  PartnerCollaboration,
  PartnerNotification,
  PartnerAuditLog,
} = require("../../models/logisticsPartner.models");
const {
  hashPassword,
  verifyPassword,
  signPartnerJwt,
  hashToken,
  generateSecureToken,
  sanitizeRoleAssignment,
  resolvePermissions,
  writeAudit,
} = require("./lpnAuth.service");

const ALLOWED_TRANSITIONS = {
  ORDER_CREATED: ["AWAITING_PICKUP", "RIDER_ASSIGNED", "PACKAGE_PICKED_UP", "CANCELLED"],
  AWAITING_PICKUP: ["RIDER_ASSIGNED", "PACKAGE_PICKED_UP", "CANCELLED"],
  RIDER_ASSIGNED: ["PACKAGE_PICKED_UP", "AWAITING_PICKUP", "CANCELLED"],
  PACKAGE_PICKED_UP: ["IN_TRANSIT", "ARRIVED_AT_DESTINATION_OFFICE", "OUT_FOR_DELIVERY", "FAILED_DELIVERY", "RETURNED"],
  IN_TRANSIT: ["ARRIVED_AT_DESTINATION_OFFICE", "OUT_FOR_DELIVERY", "DELIVERED", "FAILED_DELIVERY", "RETURNED"],
  ARRIVED_AT_DESTINATION_OFFICE: ["OUT_FOR_DELIVERY", "DELIVERED", "FAILED_DELIVERY", "RETURNED"],
  OUT_FOR_DELIVERY: ["DELIVERED", "FAILED_DELIVERY", "RETURNED"],
  FAILED_DELIVERY: ["OUT_FOR_DELIVERY", "RIDER_ASSIGNED", "RETURNED", "CANCELLED"],
  DELIVERED: [],
  RETURNED: [],
  CANCELLED: [],
};

function httpErr(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function slugify(name) {
  return String(name || "partner")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "partner";
}

function makeCode(prefix) {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
}

function maskPhonePublic(phone) {
  const s = String(phone || "").replace(/\s+/g, "");
  if (s.length <= 5) return "***";
  return `${s.slice(0, 4)}****${s.slice(-3)}`;
}

function resolveDateRange(range = "month", from, to) {
  const now = new Date();
  let start = new Date(now);
  let end = new Date(now);
  end.setHours(23, 59, 59, 999);
  const r = String(range || "month").toLowerCase();
  if (r === "today") {
    start.setHours(0, 0, 0, 0);
  } else if (r === "yesterday") {
    start.setDate(start.getDate() - 1);
    start.setHours(0, 0, 0, 0);
    end = new Date(start);
    end.setHours(23, 59, 59, 999);
  } else if (r === "week") {
    start.setDate(start.getDate() - 7);
    start.setHours(0, 0, 0, 0);
  } else if (r === "year") {
    start = new Date(now.getFullYear(), 0, 1);
  } else if (r === "custom" && from) {
    start = new Date(from);
    if (to) end = new Date(to);
  } else {
    start = new Date(now.getFullYear(), now.getMonth(), 1);
  }
  return { start, end };
}

async function getOrInitPlatformSettings() {
  let doc = await LogisticsPartnerPlatformSettings.findOne({ key: "DEFAULT" });
  if (!doc) doc = await LogisticsPartnerPlatformSettings.create({ key: "DEFAULT" });
  return doc;
}

async function updatePlatformSettings({ body = {}, user }) {
  const doc = await getOrInitPlatformSettings();
  const fields = [
    "publicOnboardingEnabled",
    "interstateNetworkEnabled",
    "defaultBillingModel",
    "defaultPlatformFeeNgn",
    "defaultPercentageFee",
    "defaultMonthlySubscriptionNgn",
    "defaultFreeTrialDays",
    "restrictNewOrdersWhenCreditsLow",
    "lowCreditAlertThresholdNgn",
    "partnershipAgreementTemplate",
    "privacyNoticeTemplate",
    "requiredComplianceDocuments",
  ];
  for (const f of fields) {
    if (body[f] !== undefined) doc[f] = body[f];
  }
  doc.updatedBy = user?._id || null;
  await doc.save();
  await writeAudit({
    partnerId: "HEAD_OFFICE",
    actor: user,
    action: "PLATFORM_SETTINGS_UPDATED",
    entityType: "LogisticsPartnerPlatformSettings",
    entityId: doc._id,
    summary: `Updated LPN settings (publicOnboarding=${doc.publicOnboardingEnabled}, interstate=${doc.interstateNetworkEnabled})`,
  });
  return doc.toObject();
}

async function notifyPartner({ partnerId, eventType, title, message, recipientMemberId = null, metadata = {} }) {
  try {
    await PartnerNotification.create({
      partnerId,
      recipientMemberId,
      eventType,
      title,
      message,
      channel: "IN_APP",
      deliveryStatus: "RECORDED",
      metadata,
    });
  } catch (_) {}
}

// ============================================================================
// ONBOARDING, REGISTRATION & AUTHENTICATION
// ============================================================================

async function createPartnerInternal({ body, source, actor }) {
  const settings = await getOrInitPlatformSettings();
  const companyName = String(body.companyName || "").trim();
  const ownerFullName = String(body.ownerFullName || "").trim();
  const ownerPhone = String(body.ownerPhone || "").trim();
  const email = String(body.email || "").trim().toLowerCase();
  const officeAddress = String(body.officeAddress || "").trim();
  const state = String(body.state || "").trim();
  const lga = String(body.lga || "").trim();

  if (!companyName || !ownerFullName || !ownerPhone || !email || !officeAddress || !state || !lga) {
    throw httpErr(400, "Company name, owner full name, phone, email, office address, state, and LGA are required.");
  }
  if (source === "PUBLIC_APPLICATION" && body.partnershipAgreementAccepted !== true) {
    throw httpErr(400, "You must accept the ServicePay Logistics Partner Agreement to apply.");
  }

  const partnerId = makeCode("SP-LPN");
  const baseSlug = slugify(companyName);
  const existingSlug = await LogisticsPartner.findOne({ slug: baseSlug }).lean();
  const slug = existingSlug ? `${baseSlug}-${crypto.randomBytes(2).toString("hex")}` : baseSlug;

  const isHoCreated = source === "HEAD_OFFICE_CREATED";
  const trialDays = Number(body.freeTrialDays ?? settings.defaultFreeTrialDays ?? 30);
  const trialStartsAt = isHoCreated ? new Date() : null;
  const trialEndsAt = isHoCreated && trialDays > 0 ? new Date(Date.now() + trialDays * 86400000) : null;

  const partner = await LogisticsPartner.create({
    partnerId,
    slug,
    companyName,
    companyLogoUrl: String(body.companyLogoUrl || "").trim(),
    cacRegistrationNumber: String(body.cacRegistrationNumber || "").trim(),
    courierLicenceDetails: String(body.courierLicenceDetails || "").trim(),
    registrationDocuments: Array.isArray(body.registrationDocuments) ? body.registrationDocuments : [],
    ownerFullName,
    ownerPhone,
    email,
    supportPhone: String(body.supportPhone || ownerPhone).trim(),
    officeAddress,
    state,
    lga,
    coverageAreas: Array.isArray(body.coverageAreas)
      ? body.coverageAreas
      : String(body.coverageAreas || state).split(",").map((s) => s.trim()).filter(Boolean),
    declaredBranchCount: Math.max(1, Number(body.declaredBranchCount || 1)),
    declaredRiderCount: Math.max(0, Number(body.declaredRiderCount || 0)),
    bankAccount: body.bankAccount || {},
    partnershipAgreementAccepted: Boolean(body.partnershipAgreementAccepted || isHoCreated),
    partnershipAgreementAcceptedAt: new Date(),
    partnershipAgreementVersion: settings.partnershipAgreementVersion,
    privacyConsentAccepted: Boolean(body.privacyConsentAccepted || isHoCreated),
    status: isHoCreated ? "ACTIVE" : "PENDING_REVIEW",
    onboardingSource: source,
    approvedBy: isHoCreated ? actor?._id || null : null,
    approvedAt: isHoCreated ? new Date() : null,
    trialStartsAt,
    trialEndsAt,
  });

  // Create default HQ Branch
  const hqBranch = await PartnerBranch.create({
    partnerId,
    branchCode: "HQ-001",
    branchName: `${companyName} Head Office`,
    address: officeAddress,
    state,
    lga,
    managerName: ownerFullName,
    contactPhone: partner.supportPhone,
    deliveryCoverage: partner.coverageAreas,
    isHeadquarters: true,
    status: "ACTIVE",
  });

  // Create default Billing Configuration
  await PartnerBillingConfiguration.create({
    partnerId,
    billingModel: body.billingModel || settings.defaultBillingModel || "PAY_PER_DELIVERY",
    platformFeeNgn: Number(body.platformFeeNgn ?? settings.defaultPlatformFeeNgn ?? 50),
    percentageFee: Number(body.percentageFee ?? settings.defaultPercentageFee ?? 0),
    monthlySubscriptionNgn: Number(body.monthlySubscriptionNgn ?? settings.defaultMonthlySubscriptionNgn ?? 0),
    freeTrialDays: trialDays,
    restrictNewOrdersWhenCreditsLow: settings.restrictNewOrdersWhenCreditsLow !== false,
  });

  // Create Owner Membership
  const temporaryPassword = String(body.ownerPassword || "").trim() || `Sp@${crypto.randomBytes(4).toString("hex")}9`;
  const activationToken = generateSecureToken(18);
  const ownerMember = await PartnerMembership.create({
    partnerId,
    branchId: hqBranch._id,
    fullName: ownerFullName,
    email,
    phone: ownerPhone,
    passwordHash: await hashPassword(temporaryPassword),
    role: "LOGISTICS_PARTNER_OWNER",
    permissions: resolvePermissions("LOGISTICS_PARTNER_OWNER"),
    status: isHoCreated ? "ACTIVE" : "PENDING_ACTIVATION",
    activationTokenHash: hashToken(activationToken),
    activationTokenExpiresAt: new Date(Date.now() + 7 * 86400000),
  });

  hqBranch.managerMemberId = ownerMember._id;
  await hqBranch.save();

  await writeAudit({
    partnerId,
    actor: actor || { fullName: ownerFullName, role: "PUBLIC_APPLICANT" },
    action: isHoCreated ? "PARTNER_CREATED_BY_HEAD_OFFICE" : "PARTNER_APPLICATION_SUBMITTED",
    entityType: "LogisticsPartner",
    entityId: partner._id,
    summary: `${companyName} (${partnerId}) registered via ${source}`,
  });

  return {
    partner: partner.toObject(),
    hqBranch: hqBranch.toObject(),
    ownerEmail: email,
    ...(isHoCreated ? { temporaryPassword, activationToken } : {}),
  };
}

async function submitPublicPartnerApplication({ body = {} }) {
  const settings = await getOrInitPlatformSettings();
  if (!settings.publicOnboardingEnabled) {
    throw httpErr(403, "Public logistics partner onboarding is currently closed. Please contact ServicePay Head Office.", "PUBLIC_ONBOARDING_DISABLED");
  }
  return createPartnerInternal({ body, source: "PUBLIC_APPLICATION", actor: null });
}

async function headOfficeCreatePartner({ body = {}, user }) {
  return createPartnerInternal({ body, source: "HEAD_OFFICE_CREATED", actor: user });
}

async function headOfficeUpdatePartnerStatus({ params, body = {}, user }) {
  const partner = await LogisticsPartner.findOne({ partnerId: String(params.partnerId || "").toUpperCase() });
  if (!partner) throw httpErr(404, "Logistics partner not found.");
  const nextStatus = String(body.status || "").trim().toUpperCase();
  const valid = ["PENDING_REVIEW", "APPROVED", "ACTIVE", "SUSPENDED", "REJECTED", "DEACTIVATED"];
  if (!valid.includes(nextStatus)) throw httpErr(400, "Invalid partner status.");

  const prev = partner.status;
  partner.status = nextStatus;
  partner.statusReason = String(body.reason || "").trim();

  let activationToken = null;
  if (["APPROVED", "ACTIVE"].includes(nextStatus)) {
    if (!partner.approvedAt) {
      partner.approvedAt = new Date();
      partner.approvedBy = user?._id || null;
    }
    const billing = await PartnerBillingConfiguration.findOne({ partnerId: partner.partnerId }).lean();
    if (!partner.trialStartsAt && (billing?.freeTrialDays ?? 30) > 0) {
      partner.trialStartsAt = new Date();
      partner.trialEndsAt = new Date(Date.now() + (billing?.freeTrialDays ?? 30) * 86400000);
    }
    activationToken = generateSecureToken(18);
    await PartnerMembership.updateMany(
      { partnerId: partner.partnerId, role: "LOGISTICS_PARTNER_OWNER" },
      {
        $set: {
          status: "ACTIVE",
          activationTokenHash: hashToken(activationToken),
          activationTokenExpiresAt: new Date(Date.now() + 7 * 86400000),
        },
      }
    );
    await notifyPartner({
      partnerId: partner.partnerId,
      eventType: "PARTNER_APPROVED",
      title: "Partner Account Approved",
      message: `${partner.companyName} is now ${nextStatus} on ServicePay Logistics Partner Network.`,
    });
  } else if (["SUSPENDED", "DEACTIVATED", "REJECTED"].includes(nextStatus)) {
    // Revoke all active partner sessions immediately!
    await PartnerMembership.updateMany(
      { partnerId: partner.partnerId },
      { $inc: { tokenVersion: 1 } }
    );
    await notifyPartner({
      partnerId: partner.partnerId,
      eventType: "PARTNER_SUSPENDED",
      title: `Partner Account ${nextStatus}`,
      message: partner.statusReason || `Account status updated to ${nextStatus} by Head Office.`,
    });
  }

  await partner.save();
  await writeAudit({
    partnerId: partner.partnerId,
    actor: user,
    action: "PARTNER_STATUS_UPDATED",
    entityType: "LogisticsPartner",
    entityId: partner._id,
    summary: `Partner ${partner.partnerId} status changed ${prev} -> ${nextStatus}`,
  });

  return { partner: partner.toObject(), ...(activationToken ? { activationToken } : {}) };
}

async function partnerLogin({ body = {} }) {
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  const partnerIdFilter = String(body.partnerId || "").trim().toUpperCase();
  if (!email || !password) throw httpErr(400, "Email and password are required.");

  const query = { email };
  if (partnerIdFilter) query.partnerId = partnerIdFilter;
  const member = await PartnerMembership.findOne(query);
  if (!member) throw httpErr(401, "Invalid email or password.");

  const ok = await verifyPassword(password, member.passwordHash);
  if (!ok) throw httpErr(401, "Invalid email or password.");
  if (member.status !== "ACTIVE") throw httpErr(403, `Account status is ${member.status}. Please activate or contact your administrator.`);

  const partner = await LogisticsPartner.findOne({ partnerId: member.partnerId }).lean();
  if (!partner || !["APPROVED", "ACTIVE"].includes(partner.status)) {
    throw httpErr(403, `Partner company account is ${partner?.status || "INACTIVE"}.`);
  }

  member.lastLoginAt = new Date();
  await member.save();

  const branch = member.branchId ? await PartnerBranch.findById(member.branchId).lean() : null;
  const token = signPartnerJwt(member);

  return {
    token,
    member: {
      _id: member._id,
      fullName: member.fullName,
      email: member.email,
      phone: member.phone,
      role: member.role,
      permissions: member.permissions,
      branchId: member.branchId,
      branchName: branch?.branchName || "",
      branchAddress: branch?.address || "",
    },
    partner,
  };
}

async function activatePartnerAccount({ body = {} }) {
  const token = String(body.activationToken || "").trim();
  const newPassword = String(body.newPassword || "");
  if (!token || newPassword.length < 8) throw httpErr(400, "Activation token and a password of at least 8 characters are required.");
  const member = await PartnerMembership.findOne({
    activationTokenHash: hashToken(token),
    activationTokenExpiresAt: { $gt: new Date() },
  });
  if (!member) throw httpErr(400, "Invalid or expired activation link.");
  member.passwordHash = await hashPassword(newPassword);
  member.status = "ACTIVE";
  member.activationTokenHash = "";
  member.activationTokenExpiresAt = null;
  await member.save();
  return { activated: true, email: member.email, partnerId: member.partnerId };
}

// ============================================================================
// BRANCH, STAFF, RIDER, CUSTOMER & PRICING MANAGEMENT (TENANT-ISOLATED)
// ============================================================================

async function createBranch({ tenantPartnerId, partner, partnerMember, body = {} }) {
  if (partner.maxBranchesAllowed > 0) {
    const count = await PartnerBranch.countDocuments({ partnerId: tenantPartnerId });
    if (count >= partner.maxBranchesAllowed) {
      throw httpErr(403, `Branch limit (${partner.maxBranchesAllowed}) reached. Contact ServicePay Head Office to increase.`);
    }
  }
  const branchName = String(body.branchName || "").trim();
  const address = String(body.address || "").trim();
  const state = String(body.state || "").trim();
  const lga = String(body.lga || "").trim();
  if (!branchName || !address || !state || !lga) throw httpErr(400, "Branch name, address, state, and LGA are required.");

  const branchCode = String(body.branchCode || makeCode("BR")).toUpperCase();
  const branch = await PartnerBranch.create({
    partnerId: tenantPartnerId,
    branchCode,
    branchName,
    address,
    state,
    lga,
    managerName: String(body.managerName || partnerMember.fullName).trim(),
    contactPhone: String(body.contactPhone || partner.supportPhone || "").trim(),
    operatingHours: String(body.operatingHours || "Mon–Sat, 8:00 AM – 6:00 PM").trim(),
    deliveryCoverage: Array.isArray(body.deliveryCoverage) ? body.deliveryCoverage : [lga, state],
    status: "ACTIVE",
  });
  await writeAudit({
    partnerId: tenantPartnerId,
    actor: partnerMember,
    action: "BRANCH_CREATED",
    entityType: "PartnerBranch",
    entityId: branch._id,
    summary: `Created branch ${branch.branchName} (${branch.branchCode})`,
  });
  return branch.toObject();
}

async function createStaffMember({ tenantPartnerId, partnerMember, body = {} }) {
  const role = sanitizeRoleAssignment(body.role); // Blocks privilege escalation & internal ServicePay roles!
  const fullName = String(body.fullName || "").trim();
  const email = String(body.email || "").trim().toLowerCase();
  const phone = String(body.phone || "").trim();
  const password = String(body.password || "").trim() || `Sp@${crypto.randomBytes(4).toString("hex")}9`;
  if (!fullName || !email || !phone) throw httpErr(400, "Full name, email, and phone are required.");

  let branchId = body.branchId || partnerMember.branchId || null;
  if (branchId) {
    const b = await PartnerBranch.findOne({ _id: branchId, partnerId: tenantPartnerId }).lean();
    if (!b) throw httpErr(404, "Branch not found in your organization.");
  }

  const member = await PartnerMembership.create({
    partnerId: tenantPartnerId,
    branchId,
    fullName,
    email,
    phone,
    passwordHash: await hashPassword(password),
    role,
    permissions: resolvePermissions(role, body.permissions),
    status: "ACTIVE",
    createdByMemberId: partnerMember._id,
  });

  await writeAudit({
    partnerId: tenantPartnerId,
    actor: partnerMember,
    action: "STAFF_CREATED",
    entityType: "PartnerMembership",
    entityId: member._id,
    summary: `Created staff ${fullName} (${role})`,
  });

  const out = member.toObject();
  delete out.passwordHash;
  return { member: out, temporaryPassword: body.password ? undefined : password };
}

async function createRider({ tenantPartnerId, partnerMember, body = {} }) {
  const fullName = String(body.fullName || "").trim();
  const phone = String(body.phone || "").trim();
  if (!fullName || !phone) throw httpErr(400, "Rider full name and phone are required.");
  const branchId = body.branchId || partnerMember.branchId || null;
  if (branchId) {
    const b = await PartnerBranch.findOne({ _id: branchId, partnerId: tenantPartnerId }).lean();
    if (!b) throw httpErr(404, "Assigned branch not found in your organization.");
  }

  const rider = await PartnerRider.create({
    partnerId: tenantPartnerId,
    branchId,
    riderCode: makeCode("RDR"),
    fullName,
    phone,
    email: String(body.email || "").trim().toLowerCase(),
    photoUrl: String(body.photoUrl || "").trim(),
    idType: String(body.idType || "NIN").trim(),
    idNumberMasked: body.idNumber ? `****${String(body.idNumber).slice(-4)}` : "",
    emergencyContactName: String(body.emergencyContactName || "").trim(),
    emergencyContactPhone: String(body.emergencyContactPhone || "").trim(),
    vehicleType: String(body.vehicleType || "MOTORCYCLE").trim(),
    vehicleRegistrationNumber: String(body.vehicleRegistrationNumber || "").trim(),
    operatingArea: String(body.operatingArea || "").trim(),
    employmentStatus: body.employmentStatus || "FULL_TIME",
    status: "AVAILABLE",
    compensationModel: body.compensationModel || "PER_DELIVERY",
    compensationRateNgn: Number(body.compensationRateNgn || 0),
  });

  await writeAudit({
    partnerId: tenantPartnerId,
    actor: partnerMember,
    action: "RIDER_CREATED",
    entityType: "PartnerRider",
    entityId: rider._id,
    summary: `Created rider ${rider.fullName} (${rider.riderCode})`,
  });
  return rider.toObject();
}

async function calculateQuote({ tenantPartnerId, body = {} }) {
  const deliveryType = String(body.deliveryType || "STANDARD_DELIVERY").toUpperCase();
  const originState = String(body.pickupState || body.originState || "").trim();
  const destinationState = String(body.destinationState || "").trim();
  const weightKg = Number(body.packageWeightKg || 1);
  const distanceKm = Number(body.distanceKm || 0);

  const rules = await PartnerPricing.find({ partnerId: tenantPartnerId, active: true }).lean();
  const matched =
    rules.find((r) => r.originState.toLowerCase() === originState.toLowerCase() && r.destinationState.toLowerCase() === destinationState.toLowerCase() && r.deliveryType === deliveryType) ||
    rules.find((r) => r.deliveryType === deliveryType) ||
    rules[0];

  if (!matched) {
    return { matchedRule: null, estimatedPriceNgn: Number(body.deliveryPrice || 0) };
  }
  const price =
    Number(matched.basePriceNgn || 0) +
    Number(matched.perKmRateNgn || 0) * distanceKm +
    Number(matched.perKgRateNgn || 0) * Math.max(0, weightKg - 1) +
    (deliveryType === "EXPRESS_DELIVERY" ? Number(matched.expressSurchargeNgn || 0) : 0);

  return { matchedRule: matched.ruleName, estimatedPriceNgn: Number(price.toFixed(2)) };
}

// ============================================================================
// DELIVERY ORDER MANAGEMENT, LIFECYCLE, POD & IDEMPOTENT PLATFORM BILLING
// ============================================================================

async function checkCreditAllowanceForNewOrder(partner) {
  const billing = await PartnerBillingConfiguration.findOne({ partnerId: partner.partnerId }).lean();
  const inTrial = partner.trialEndsAt && new Date(partner.trialEndsAt) > new Date();
  if (inTrial || !billing || !billing.restrictNewOrdersWhenCreditsLow) return;
  const requiredFee = billing.billingModel === "PAY_PER_DELIVERY" ? Number(billing.platformFeeNgn || 0) : 0;
  if (requiredFee > 0 && Number(partner.serviceCreditBalance || 0) < requiredFee) {
    throw httpErr(
      402,
      `Insufficient ServicePay platform service credits (Available: NGN ${partner.serviceCreditBalance}, Required: NGN ${requiredFee}). Existing in-flight deliveries can still be completed safely.`,
      "INSUFFICIENT_SERVICE_CREDITS"
    );
  }
}

async function createPartnerOrder({ tenantPartnerId, partner, partnerMember, body = {}, orderSourceOverride = null }) {
  const idempotencyKey = String(body.idempotencyKey || body.clientDraftId || `ord-${crypto.randomBytes(10).toString("hex")}`).trim();
  const existing = await PartnerDeliveryOrder.findOne({ partnerId: tenantPartnerId, idempotencyKey }).lean();
  if (existing) {
    const receipt = await PartnerReceipt.findOne({ partnerId: tenantPartnerId, orderId: existing._id }).lean();
    return { deduplicated: true, order: existing, receipt };
  }

  await checkCreditAllowanceForNewOrder(partner);

  const required = ["senderName", "senderPhone", "senderAddress", "receiverName", "receiverPhone", "receiverAddress", "pickupState", "destinationState", "packageDescription"];
  for (const k of required) {
    if (!String(body[k] || "").trim()) throw httpErr(400, `Field ${k} is required.`);
  }

  let branch = null;
  const branchId = body.branchId || partnerMember?.branchId || null;
  if (branchId) {
    branch = await PartnerBranch.findOne({ _id: branchId, partnerId: tenantPartnerId }).lean();
  }
  if (!branch) {
    branch = await PartnerBranch.findOne({ partnerId: tenantPartnerId, isHeadquarters: true }).lean();
  }

  // Upsert partner-specific customer (isolated per partnerId)
  const customer = await PartnerCustomer.findOneAndUpdate(
    { partnerId: tenantPartnerId, phone: String(body.senderPhone).trim() },
    {
      $setOnInsert: {
        partnerId: tenantPartnerId,
        phone: String(body.senderPhone).trim(),
      },
      $set: {
        fullName: String(body.senderName).trim(),
        address: String(body.senderAddress).trim(),
        state: String(body.pickupState).trim(),
        lga: String(body.pickupLga || "").trim(),
      },
      $inc: { totalOrders: 1 },
    },
    { upsert: true, returnDocument: "after" }
  );

  const deliveryPrice = Math.max(0, Number(body.deliveryPrice || 0));
  const discount = Math.max(0, Number(body.discount || 0));
  const additionalCharges = Math.max(0, Number(body.additionalCharges || 0));
  const totalAmount = Math.max(0, Number((deliveryPrice - discount + additionalCharges).toFixed(2)));
  const paymentStatus = String(body.paymentStatus || "UNPAID").toUpperCase();
  const amountCollected =
    paymentStatus === "PAID" || paymentStatus === "COD_COLLECTED"
      ? totalAmount
      : Math.min(totalAmount, Math.max(0, Number(body.amountCollected || 0)));
  const outstandingAmount = Math.max(0, Number((totalAmount - amountCollected).toFixed(2)));

  // Generate 6-digit delivery OTP (stored hashed, returned hint for sender/receiver communication)
  const plainOtp = String(Math.floor(100000 + Math.random() * 900000));
  const trackingNumber = makeCode("SPL");

  let assignedRider = null;
  if (body.assignedRiderId) {
    assignedRider = await PartnerRider.findOne({ _id: body.assignedRiderId, partnerId: tenantPartnerId }).lean();
    if (!assignedRider) throw httpErr(404, "Assigned rider not found in your organization.");
  }

  const initialStatus = assignedRider ? "RIDER_ASSIGNED" : "ORDER_CREATED";
  const order = await PartnerDeliveryOrder.create({
    partnerId: tenantPartnerId,
    branchId: branch?._id || null,
    trackingNumber,
    publicTrackingToken: generateSecureToken(12),
    idempotencyKey,
    clientDraftId: String(body.clientDraftId || ""),
    orderSource: orderSourceOverride || body.orderSource || "WALK_IN",
    deliveryType: body.deliveryType || "STANDARD_DELIVERY",
    customerId: customer._id,
    senderName: String(body.senderName).trim(),
    senderPhone: String(body.senderPhone).trim(),
    senderAddress: String(body.senderAddress).trim(),
    receiverName: String(body.receiverName).trim(),
    receiverPhone: String(body.receiverPhone).trim(),
    receiverAddress: String(body.receiverAddress).trim(),
    pickupState: String(body.pickupState).trim(),
    pickupLga: String(body.pickupLga || "").trim(),
    destinationState: String(body.destinationState).trim(),
    destinationLga: String(body.destinationLga || "").trim(),
    packageDescription: String(body.packageDescription).trim(),
    packageCategory: String(body.packageCategory || "GENERAL").trim(),
    packageWeightKg: Number(body.packageWeightKg || 1),
    packageQuantity: Math.max(1, Number(body.packageQuantity || 1)),
    declaredValueNgn: Math.max(0, Number(body.declaredValueNgn || 0)),
    packagePhotoUrls: Array.isArray(body.packagePhotoUrls) ? body.packagePhotoUrls : [],
    deliveryInstructions: String(body.deliveryInstructions || "").trim(),
    deliveryPrice,
    discount,
    additionalCharges,
    totalAmount,
    amountCollected,
    outstandingAmount,
    paymentMethod: body.paymentMethod || "CASH",
    paymentStatus,
    codAmount: Math.max(0, Number(body.codAmount || 0)),
    assignedRiderId: assignedRider?._id || null,
    assignedRiderName: assignedRider?.fullName || "",
    status: initialStatus,
    deliveryOtpHash: hashToken(plainOtp),
    deliveryOtpHint: `****${plainOtp.slice(-2)}`,
    branchSnapshot: {
      branchName: branch?.branchName || partner.companyName,
      branchAddress: branch?.address || partner.officeAddress,
      branchManagerName: branch?.managerName || partner.ownerFullName,
    },
    createdByMemberId: partnerMember?._id || null,
    createdByName: partnerMember?.fullName || "Online Booking",
  });

  if (outstandingAmount > 0) {
    await PartnerCustomer.updateOne({ _id: customer._id }, { $inc: { outstandingBalance: outstandingAmount } });
  }

  await PartnerDeliveryStatusHistory.create({
    partnerId: tenantPartnerId,
    orderId: order._id,
    trackingNumber: order.trackingNumber,
    fromStatus: "",
    toStatus: initialStatus,
    branchId: branch?._id || null,
    riderId: assignedRider?._id || null,
    actorMemberId: partnerMember?._id || null,
    actorName: partnerMember?.fullName || "Online Booking",
    actorRole: partnerMember?.role || "PUBLIC_BOOKING",
    notes: orderSourceOverride === "ONLINE" ? "Created via Partner Online Booking Page" : "Order created",
  });

  const receipt = await PartnerReceipt.create({
    partnerId: tenantPartnerId,
    orderId: order._id,
    receiptNumber: makeCode("RCP"),
    documentKind: ["PAID", "COD_COLLECTED"].includes(paymentStatus) ? "RECEIPT" : "ORDER_CONFIRMATION_INVOICE",
    trackingNumber: order.trackingNumber,
  });

  if (amountCollected > 0) {
    await PartnerPaymentRecord.create({
      partnerId: tenantPartnerId,
      branchId: branch?._id || null,
      orderId: order._id,
      trackingNumber: order.trackingNumber,
      amountNgn: amountCollected,
      paymentMethod: order.paymentMethod,
      status: "CONFIRMED",
      confirmedByMemberId: partnerMember?._id || null,
      confirmedByName: partnerMember?.fullName || "Order Desk",
      confirmedAt: new Date(),
    });
  }

  await notifyPartner({
    partnerId: tenantPartnerId,
    eventType: orderSourceOverride === "ONLINE" ? "NEW_ONLINE_BOOKING" : "NEW_DELIVERY_ORDER",
    title: orderSourceOverride === "ONLINE" ? "New Online Delivery Booking" : "New Delivery Order Created",
    message: `Order ${order.trackingNumber} (${order.senderName} -> ${order.receiverName}, ${order.destinationState})`,
    metadata: { orderId: order._id, trackingNumber: order.trackingNumber },
  });

  return { deduplicated: false, order: order.toObject(), receipt: receipt.toObject(), deliveryOtp: plainOtp };
}

async function chargePlatformFeeOnce({ partner, order }) {
  // Idempotent: PartnerPlatformFee has a unique index on orderId!
  const existingFee = await PartnerPlatformFee.findOne({ orderId: order._id }).lean();
  if (existingFee) return { alreadyCharged: true, fee: existingFee };

  const billing =
    (await PartnerBillingConfiguration.findOne({ partnerId: partner.partnerId }).lean()) || {
      billingModel: "PAY_PER_DELIVERY",
      platformFeeNgn: 50,
      percentageFee: 0,
      freeTrialDays: 30,
    };

  const inTrial = partner.trialEndsAt && new Date(partner.trialEndsAt) > new Date();
  let feeAmount = 0;
  if (billing.billingModel === "PAY_PER_DELIVERY") feeAmount = Number(billing.platformFeeNgn || 50);
  else if (billing.billingModel === "PERCENTAGE_FEE") feeAmount = Number(((order.totalAmount * Number(billing.percentageFee || 0)) / 100).toFixed(2));
  else if (billing.billingModel === "FREE_TRIAL") feeAmount = 0;

  if (inTrial || feeAmount <= 0) {
    const waived = await PartnerPlatformFee.create({
      partnerId: partner.partnerId,
      orderId: order._id,
      billingReference: makeCode("FEE"),
      billingModel: billing.billingModel,
      feeAmountNgn: 0,
      waivedReason: inTrial ? "FREE_TRIAL_ACTIVE" : "ZERO_FEE_PLAN",
      status: "WAIVED_TRIAL",
    });
    await PartnerDeliveryOrder.updateOne({ _id: order._id }, { $set: { platformFeeCharged: true, platformFeeAmount: 0, platformFeeId: waived._id } });
    return { alreadyCharged: false, fee: waived.toObject() };
  }

  // Atomic service credit deduction: if insufficient credits, STILL allow delivery completion and record as OUTSTANDING!
  const updatedPartner = await LogisticsPartner.findOneAndUpdate(
    { partnerId: partner.partnerId, serviceCreditBalance: { $gte: feeAmount } },
    { $inc: { serviceCreditBalance: -feeAmount } },
    { returnDocument: "after" }
  );

  const feeRef = makeCode("FEE");
  let feeStatus = "DEDUCTED";
  if (updatedPartner) {
    await PartnerServiceCreditLedger.create({
      partnerId: partner.partnerId,
      reference: feeRef,
      entryType: "PLATFORM_FEE_DEDUCTION",
      amountNgn: -feeAmount,
      balanceAfterNgn: updatedPartner.serviceCreditBalance,
      orderId: order._id,
      notes: `Platform fee for completed delivery ${order.trackingNumber}`,
      actorName: "ServicePay Billing Engine",
    });
  } else {
    feeStatus = "OUTSTANDING";
    await LogisticsPartner.updateOne({ partnerId: partner.partnerId }, { $inc: { outstandingPlatformFees: feeAmount } });
    await notifyPartner({
      partnerId: partner.partnerId,
      eventType: "LOW_SERVICE_CREDIT",
      title: "Low Service Credit Balance",
      message: `Delivery ${order.trackingNumber} completed safely, and NGN ${feeAmount} was added to outstanding platform fees. Please top up service credits.`,
    });
  }

  const fee = await PartnerPlatformFee.create({
    partnerId: partner.partnerId,
    orderId: order._id,
    billingReference: feeRef,
    billingModel: billing.billingModel,
    feeAmountNgn: feeAmount,
    status: feeStatus,
  });

  await PartnerDeliveryOrder.updateOne(
    { _id: order._id },
    { $set: { platformFeeCharged: true, platformFeeAmount: feeAmount, platformFeeId: fee._id } }
  );

  return { alreadyCharged: false, fee: fee.toObject() };
}

async function transitionOrderStatus({ tenantPartnerId, partner, partnerMember, params, body = {} }) {
  const order = await PartnerDeliveryOrder.findOne({ _id: params.id, partnerId: tenantPartnerId });
  if (!order) throw httpErr(404, "Delivery order not found in your organization.");

  const nextStatus = String(body.status || "").trim().toUpperCase();
  const allowed = ALLOWED_TRANSITIONS[order.status] || [];
  if (!allowed.includes(nextStatus)) {
    throw httpErr(400, `Invalid delivery status transition from ${order.status} to ${nextStatus}.`, "INVALID_STATUS_TRANSITION");
  }

  if (["FAILED_DELIVERY", "CANCELLED", "RETURNED"].includes(nextStatus) && !String(body.reason || "").trim()) {
    throw httpErr(400, `A reason is required when marking an order as ${nextStatus}.`);
  }

  if (nextStatus === "RIDER_ASSIGNED" && body.riderId) {
    const rider = await PartnerRider.findOne({ _id: body.riderId, partnerId: tenantPartnerId }).lean();
    if (!rider) throw httpErr(404, "Rider not found in your organization.");
    order.assignedRiderId = rider._id;
    order.assignedRiderName = rider.fullName;
    await notifyPartner({
      partnerId: tenantPartnerId,
      eventType: "RIDER_ASSIGNED",
      title: "Delivery Assigned to Rider",
      message: `Order ${order.trackingNumber} assigned to ${rider.fullName}.`,
    });
  }

  let podDoc = null;
  let billingResult = null;
  if (nextStatus === "DELIVERED") {
    const pod = body.proofOfDelivery || {};
    const receiverName = String(pod.receiverName || body.receiverName || "").trim();
    if (!receiverName) throw httpErr(400, "Delivery confirmation requires receiverName in proofOfDelivery.");

    const otpProvided = String(pod.otp || "").trim();
    const otpVerified = Boolean(otpProvided && hashToken(otpProvided) === order.deliveryOtpHash);
    const hasOverride = Boolean(pod.overrideReason && ["LOGISTICS_PARTNER_OWNER", "LOGISTICS_PARTNER_ADMIN", "LOGISTICS_PARTNER_MANAGER", "LOGISTICS_PARTNER_BRANCH_MANAGER"].includes(partnerMember.role));

    if (partner.podConfig?.requireOtp && !otpVerified && !hasOverride) {
      throw httpErr(400, "Valid receiver confirmation OTP or authorized manager override is required to complete delivery.");
    }

    const verificationMethod = otpVerified
      ? "OTP"
      : pod.signatureDataUrl
      ? "SIGNATURE"
      : pod.photoUrl
      ? "PHOTO"
      : hasOverride
      ? "AUTHORIZED_OVERRIDE"
      : "RECEIVER_CONFIRMATION";

    podDoc = await PartnerProofOfDelivery.create({
      partnerId: tenantPartnerId,
      orderId: order._id,
      trackingNumber: order.trackingNumber,
      receiverName,
      verificationMethod,
      otpVerified,
      signatureDataUrl: String(pod.signatureDataUrl || ""),
      photoUrl: String(pod.photoUrl || ""),
      gpsLocation: pod.gpsLocation || {},
      overrideAuthorizedBy: hasOverride ? partnerMember.fullName : "",
      overrideReason: hasOverride ? String(pod.overrideReason) : "",
      notes: String(pod.notes || body.notes || ""),
      recordedByName: partnerMember.fullName,
      deliveredAt: new Date(),
    });

    order.deliveredAt = new Date();
    if (order.customerId) {
      await PartnerCustomer.updateOne({ _id: order.customerId }, { $inc: { completedOrders: 1 } });
    }
    billingResult = await chargePlatformFeeOnce({ partner, order });
  }

  const prevStatus = order.status;
  order.status = nextStatus;
  order.statusReason = String(body.reason || "").trim();
  await order.save();

  await PartnerDeliveryStatusHistory.create({
    partnerId: tenantPartnerId,
    orderId: order._id,
    trackingNumber: order.trackingNumber,
    fromStatus: prevStatus,
    toStatus: nextStatus,
    branchId: order.branchId,
    riderId: order.assignedRiderId,
    actorMemberId: partnerMember._id,
    actorName: partnerMember.fullName,
    actorRole: partnerMember.role,
    reason: order.statusReason,
    notes: String(body.notes || "").trim(),
  });

  await writeAudit({
    partnerId: tenantPartnerId,
    actor: partnerMember,
    action: "ORDER_STATUS_UPDATED",
    entityType: "PartnerDeliveryOrder",
    entityId: order._id,
    summary: `Order ${order.trackingNumber}: ${prevStatus} -> ${nextStatus}`,
  });

  return { order: order.toObject(), proofOfDelivery: podDoc?.toObject() || null, billing: billingResult };
}

// ============================================================================
// SERVICE CREDITS, PAYMENTS, EXPENSES & REAL-DB FINANCIAL DASHBOARD
// ============================================================================

async function creditPartnerServiceCredits({ partnerId, amountNgn, entryType = "CREDIT_PURCHASE", paymentChannel = "HEAD_OFFICE_RECORDED", externalPaymentRef = "", notes = "", actor }) {
  const amt = Number(amountNgn || 0);
  if (!Number.isFinite(amt) || amt <= 0) throw httpErr(400, "Credit amount must be a positive number.");
  const partner = await LogisticsPartner.findOneAndUpdate(
    { partnerId: String(partnerId || "").toUpperCase() },
    { $inc: { serviceCreditBalance: amt } },
    { returnDocument: "after" }
  );
  if (!partner) throw httpErr(404, "Logistics partner not found.");

  const ledger = await PartnerServiceCreditLedger.create({
    partnerId: partner.partnerId,
    reference: makeCode("CRD"),
    entryType,
    amountNgn: amt,
    balanceAfterNgn: partner.serviceCreditBalance,
    paymentChannel,
    externalPaymentRef,
    notes,
    actorName: actor?.fullName || actor?.email || "Head Office",
  });

  await writeAudit({
    partnerId: partner.partnerId,
    actor,
    action: "SERVICE_CREDITS_ADDED",
    entityType: "PartnerServiceCreditLedger",
    entityId: ledger._id,
    summary: `Credited NGN ${amt} (${entryType}) to ${partner.partnerId}`,
  });

  return { partnerBalance: partner.serviceCreditBalance, ledger: ledger.toObject() };
}

async function getPartnerDashboard({ tenantPartnerId, partner, query = {} }) {
  const { start, end } = resolveDateRange(query.range || "month", query.from, query.to);
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  const [orders, expenses, riders, branches, staffCount, customerCount, fees] = await Promise.all([
    PartnerDeliveryOrder.find({ partnerId: tenantPartnerId, createdAt: { $gte: start, $lte: end } }).lean(),
    PartnerExpense.find({ partnerId: tenantPartnerId, expenseDate: { $gte: start, $lte: end } }).lean(),
    PartnerRider.find({ partnerId: tenantPartnerId }).lean(),
    PartnerBranch.find({ partnerId: tenantPartnerId }).lean(),
    PartnerMembership.countDocuments({ partnerId: tenantPartnerId, status: "ACTIVE" }),
    PartnerCustomer.countDocuments({ partnerId: tenantPartnerId }),
    PartnerPlatformFee.find({ partnerId: tenantPartnerId, createdAt: { $gte: start, $lte: end } }).lean(),
  ]);

  const todayOrders = orders.filter((o) => new Date(o.createdAt) >= todayStart);
  const countBy = (st) => orders.filter((o) => o.status === st).length;

  const totalRevenue = orders.filter((o) => o.status !== "CANCELLED").reduce((s, o) => s + Number(o.totalAmount || 0), 0);
  const todayRevenue = todayOrders.filter((o) => o.status !== "CANCELLED").reduce((s, o) => s + Number(o.totalAmount || 0), 0);
  const totalCollected = orders.reduce((s, o) => s + Number(o.amountCollected || 0), 0);
  const outstandingPayments = orders.reduce((s, o) => s + Number(o.outstandingAmount || 0), 0);
  const codCollections = orders.filter((o) => o.codAmount > 0 && o.codCollected).reduce((s, o) => s + Number(o.codAmount || 0), 0);
  const totalExpenses = expenses.reduce((s, e) => s + Number(e.amountNgn || 0), 0);
  const totalPlatformFees = fees.filter((f) => f.status !== "REVERSED").reduce((s, f) => s + Number(f.feeAmountNgn || 0), 0);
  const estimatedBusinessProfit = Number((totalCollected - totalExpenses - totalPlatformFees).toFixed(2));

  const riderStats = riders.map((r) => {
    const rOrders = orders.filter((o) => String(o.assignedRiderId || "") === String(r._id));
    return {
      riderName: r.fullName,
      status: r.status,
      completed: rOrders.filter((o) => o.status === "DELIVERED").length,
      failed: rOrders.filter((o) => o.status === "FAILED_DELIVERY").length,
    };
  });

  const branchStats = branches.map((b) => {
    const bOrders = orders.filter((o) => String(o.branchId || "") === String(b._id));
    return {
      branchName: b.branchName,
      orders: bOrders.length,
      revenue: Number(bOrders.reduce((s, o) => s + Number(o.totalAmount || 0), 0).toFixed(2)),
    };
  });

  return {
    range: { start, end },
    kpis: {
      todayTotalOrders: todayOrders.length,
      todayCompletedDeliveries: todayOrders.filter((o) => o.status === "DELIVERED").length,
      pendingDeliveries: countBy("ORDER_CREATED") + countBy("AWAITING_PICKUP"),
      assignedDeliveries: countBy("RIDER_ASSIGNED"),
      pickedUpPackages: countBy("PACKAGE_PICKED_UP"),
      inTransitDeliveries: countBy("IN_TRANSIT") + countBy("ARRIVED_AT_DESTINATION_OFFICE") + countBy("OUT_FOR_DELIVERY"),
      failedDeliveries: countBy("FAILED_DELIVERY"),
      cancelledDeliveries: countBy("CANCELLED"),
      returnedPackages: countBy("RETURNED"),
      totalCustomers: customerCount,
      activeRiders: riders.filter((r) => ["AVAILABLE", "BUSY"].includes(r.status)).length,
      availableRiders: riders.filter((r) => r.status === "AVAILABLE").length,
      offlineRiders: riders.filter((r) => r.status === "OFFLINE").length,
      totalBranches: branches.length,
      activeEmployees: staffCount,
      todayDeliveryRevenue: Number(todayRevenue.toFixed(2)),
      totalDeliveryRevenue: Number(totalRevenue.toFixed(2)),
      totalCollectedPayments: Number(totalCollected.toFixed(2)),
      outstandingCustomerPayments: Number(outstandingPayments.toFixed(2)),
      cashOnDeliveryCollections: Number(codCollections.toFixed(2)),
      operatingExpenses: Number(totalExpenses.toFixed(2)),
      servicePayPlatformFees: Number(totalPlatformFees.toFixed(2)),
      estimatedBusinessProfit,
      availableServiceCreditBalance: Number(partner.serviceCreditBalance || 0),
      outstandingPlatformFees: Number(partner.outstandingPlatformFees || 0),
      trialEndsAt: partner.trialEndsAt,
    },
    charts: {
      successVsFailed: { delivered: countBy("DELIVERED"), failed: countBy("FAILED_DELIVERY"), cancelled: countBy("CANCELLED"), returned: countBy("RETURNED") },
      riderPerformance: riderStats,
      branchPerformance: branchStats,
    },
  };
}

// ============================================================================
// PUBLIC PRIVACY-SAFE TRACKING & PARTNER ONLINE BOOKING
// ============================================================================

async function getPublicTracking({ trackingNumber }) {
  const code = String(trackingNumber || "").trim().toUpperCase();
  if (!code) throw httpErr(400, "Tracking number is required.");
  const order = await PartnerDeliveryOrder.findOne({ trackingNumber: code }).lean();
  if (!order) throw httpErr(404, "No shipment found with that tracking number.");

  const [partner, history, pod] = await Promise.all([
    LogisticsPartner.findOne({ partnerId: order.partnerId }).lean(),
    PartnerDeliveryStatusHistory.find({ orderId: order._id }).sort({ createdAt: 1 }).lean(),
    PartnerProofOfDelivery.findOne({ orderId: order._id }).lean(),
  ]);

  // Privacy-safe response: NEVER expose full addresses, private phones, or financial amounts publicly!
  return {
    trackingNumber: order.trackingNumber,
    partnerCompanyName: partner?.companyName || "ServicePay Logistics Partner",
    partnerSupportPhone: partner?.supportPhone || "",
    partnerLogoUrl: partner?.companyLogoUrl || "",
    deliveryType: order.deliveryType,
    originState: order.pickupState,
    destinationState: order.destinationState,
    currentStatus: order.status,
    estimatedDeliveryDate: order.estimatedDeliveryDate,
    deliveredAt: order.deliveredAt,
    proofOfDeliveryStatus: pod ? `CONFIRMED (${pod.verificationMethod})` : "PENDING",
    senderHint: `${order.senderName.split(" ")[0]} (${maskPhonePublic(order.senderPhone)})`,
    timeline: history.map((h) => ({
      status: h.toStatus,
      timestamp: h.createdAt,
      note: h.notes || h.reason || "",
    })),
    poweredBy: "Powered by ServicePay Technology",
  };
}

async function getPublicPartnerBookingPage({ slug }) {
  const partner = await LogisticsPartner.findOne({ slug: String(slug || "").toLowerCase(), status: { $in: ["APPROVED", "ACTIVE"] } }).lean();
  if (!partner) throw httpErr(404, "Logistics partner booking page not found or inactive.");
  const pricing = await PartnerPricing.find({ partnerId: partner.partnerId, active: true })
    .select("ruleName pricingType deliveryType originState destinationState basePriceNgn")
    .lean();
  return {
    partnerId: partner.partnerId,
    slug: partner.slug,
    companyName: partner.companyName,
    companyLogoUrl: partner.companyLogoUrl,
    supportPhone: partner.supportPhone,
    officeAddress: partner.officeAddress,
    state: partner.state,
    lga: partner.lga,
    coverageAreas: partner.coverageAreas,
    pricing,
  };
}

async function submitPublicPartnerBooking({ slug, body = {} }) {
  const partner = await LogisticsPartner.findOne({ slug: String(slug || "").toLowerCase(), status: { $in: ["APPROVED", "ACTIVE"] } }).lean();
  if (!partner) throw httpErr(404, "Logistics partner not found or inactive.");
  return createPartnerOrder({
    tenantPartnerId: partner.partnerId,
    partner,
    partnerMember: null,
    body: { ...body, paymentStatus: "UNPAID" },
    orderSourceOverride: "ONLINE",
  });
}

// ============================================================================
// HEAD OFFICE CONTROL CENTER & PERFORMANCE RANKINGS
// ============================================================================

async function getHeadOfficeOverview() {
  const [settings, partners, totalBranches, totalRiders, totalEmployees, totalCustomers, orders, fees, credits] = await Promise.all([
    getOrInitPlatformSettings(),
    LogisticsPartner.find().sort({ createdAt: -1 }).lean(),
    PartnerBranch.countDocuments(),
    PartnerRider.countDocuments(),
    PartnerMembership.countDocuments({ status: "ACTIVE" }),
    PartnerCustomer.countDocuments(),
    PartnerDeliveryOrder.find().select("status deliveryType partnerId createdAt deliveredAt").lean(),
    PartnerPlatformFee.find().lean(),
    PartnerServiceCreditLedger.find({ entryType: "CREDIT_PURCHASE" }).lean(),
  ]);

  const now = new Date();
  const totalPlatformRevenue = fees.filter((f) => f.status === "DEDUCTED").reduce((s, f) => s + Number(f.feeAmountNgn || 0), 0);
  const outstandingPlatformFees = partners.reduce((s, p) => s + Number(p.outstandingPlatformFees || 0), 0);
  const serviceCreditPurchases = credits.reduce((s, c) => s + Number(c.amountNgn || 0), 0);

  return {
    settings: settings.toObject(),
    kpis: {
      totalRegisteredPartners: partners.length,
      activePartners: partners.filter((p) => ["ACTIVE", "APPROVED"].includes(p.status)).length,
      pendingApplications: partners.filter((p) => p.status === "PENDING_REVIEW").length,
      suspendedPartners: partners.filter((p) => p.status === "SUSPENDED").length,
      partnersOnFreeTrial: partners.filter((p) => p.trialEndsAt && new Date(p.trialEndsAt) > now).length,
      totalPartnerBranches: totalBranches,
      totalPartnerRiders: totalRiders,
      totalPartnerEmployees: totalEmployees,
      totalPartnerCustomers: totalCustomers,
      totalDeliveryOrders: orders.length,
      completedDeliveries: orders.filter((o) => o.status === "DELIVERED").length,
      failedDeliveries: orders.filter((o) => o.status === "FAILED_DELIVERY").length,
      interstateDeliveries: orders.filter((o) => o.deliveryType === "INTERSTATE_DELIVERY").length,
      totalPlatformRevenue: Number(totalPlatformRevenue.toFixed(2)),
      serviceCreditPurchases: Number(serviceCreditPurchases.toFixed(2)),
      outstandingPlatformFees: Number(outstandingPlatformFees.toFixed(2)),
    },
    partners,
  };
}

async function getPartnerPerformanceRankings({ query = {} }) {
  const { start, end } = resolveDateRange(query.period || "monthly");
  const partnerQuery = {};
  if (query.state) partnerQuery.state = new RegExp(`^${String(query.state).trim()}$`, "i");
  const partners = await LogisticsPartner.find(partnerQuery).lean();
  const [orders, complaints, riders, fees] = await Promise.all([
    PartnerDeliveryOrder.find({ createdAt: { $gte: start, $lte: end } }).lean(),
    PartnerComplaint.find({ createdAt: { $gte: start, $lte: end } }).lean(),
    PartnerRider.find({ status: { $in: ["AVAILABLE", "BUSY"] } }).lean(),
    PartnerPlatformFee.find({ status: "DEDUCTED", createdAt: { $gte: start, $lte: end } }).lean(),
  ]);

  const rows = partners.map((p) => {
    const pOrders = orders.filter((o) => o.partnerId === p.partnerId);
    const completed = pOrders.filter((o) => o.status === "DELIVERED");
    const failed = pOrders.filter((o) => o.status === "FAILED_DELIVERY");
    const successRate = pOrders.length ? Number(((completed.length / pOrders.length) * 100).toFixed(1)) : 0;
    const failedRate = pOrders.length ? Number(((failed.length / pOrders.length) * 100).toFixed(1)) : 0;
    const avgCompletionMins = completed.length
      ? Math.round(
          completed.reduce((s, o) => s + Math.max(0, (new Date(o.deliveredAt || o.updatedAt) - new Date(o.createdAt)) / 60000), 0) /
            completed.length
        )
      : 0;
    const rev = fees.filter((f) => f.partnerId === p.partnerId).reduce((s, f) => s + Number(f.feeAmountNgn || 0), 0);

    return {
      partnerId: p.partnerId,
      companyName: p.companyName,
      state: p.state,
      lga: p.lga,
      completedDeliveries: completed.length,
      deliverySuccessRate: successRate,
      failedDeliveryRate: failedRate,
      averageCompletionMinutes: avgCompletionMins,
      customerComplaints: complaints.filter((c) => c.partnerId === p.partnerId).length,
      activeRiders: riders.filter((r) => r.partnerId === p.partnerId).length,
      platformRevenueContribution: Number(rev.toFixed(2)),
    };
  });

  rows.sort((a, b) => b.completedDeliveries - a.completedDeliveries || b.deliverySuccessRate - a.deliverySuccessRate);
  return { period: query.period || "monthly", rankings: rows };
}

module.exports = {
  ALLOWED_TRANSITIONS,
  getOrInitPlatformSettings,
  updatePlatformSettings,
  submitPublicPartnerApplication,
  headOfficeCreatePartner,
  headOfficeUpdatePartnerStatus,
  partnerLogin,
  activatePartnerAccount,
  createBranch,
  createStaffMember,
  createRider,
  calculateQuote,
  createPartnerOrder,
  transitionOrderStatus,
  chargePlatformFeeOnce,
  creditPartnerServiceCredits,
  getPartnerDashboard,
  getPublicTracking,
  getPublicPartnerBookingPage,
  submitPublicPartnerBooking,
  getHeadOfficeOverview,
  getPartnerPerformanceRankings,
};
