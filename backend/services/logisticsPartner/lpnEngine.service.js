const crypto = require("crypto");
const {
  validateProhibitedItemsDeclaration,
} = require("../prohibitedItemsCompliance.service");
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

function generateStrongTempPassword() {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "@#$%&*!";
  const all = upper + lower + digits + symbols;
  const pick = (set) => set[crypto.randomInt(0, set.length)];
  const raw = [
    pick(upper),
    pick(upper),
    pick(lower),
    pick(lower),
    pick(digits),
    pick(digits),
    pick(symbols),
    ...Array.from({ length: 5 }, () => pick(all)),
  ];
  for (let i = raw.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [raw[i], raw[j]] = [raw[j], raw[i]];
  }
  return `Sp@${raw.join("")}`;
}

function validateStrongPassword(password, label = "Temporary password") {
  const pwd = String(password || "");
  if (pwd.length < 8) {
    throw httpErr(400, `${label} must be at least 8 characters long.`, "WEAK_PASSWORD");
  }
  const hasUpper = /[A-Z]/.test(pwd);
  const hasLower = /[a-z]/.test(pwd);
  const hasDigit = /\d/.test(pwd);
  const hasSymbol = /[^A-Za-z0-9]/.test(pwd);
  if (!hasUpper || !hasLower || !hasDigit || !hasSymbol) {
    throw httpErr(
      400,
      `${label} must include at least one uppercase letter, lowercase letter, number, and symbol.`,
      "WEAK_PASSWORD"
    );
  }
  return pwd;
}

function sanitizeDocumentEntry(doc = {}) {
  const rawUrl = String(doc.url || "").trim();
  let mimeType = String(doc.mimeType || "").trim();
  let dataBase64 = String(doc.dataBase64 || "").trim();
  let storedUrl = rawUrl;

  // If caller uploaded a data: URI in url or dataBase64, store it privately in dataBase64 (never public URL)
  const dataUriMatch = /^data:([^;]+);base64,(.+)$/i.exec(rawUrl || dataBase64);
  if (dataUriMatch) {
    mimeType = mimeType || dataUriMatch[1];
    dataBase64 = dataUriMatch[2];
    storedUrl = "";
  }
  return {
    docType: String(doc.docType || "BUSINESS_DOC").trim().toUpperCase(),
    fileName: String(doc.fileName || "document").trim(),
    mimeType: mimeType || "application/octet-stream",
    url: storedUrl,
    dataBase64,
    uploadedAt: doc.uploadedAt ? new Date(doc.uploadedAt) : new Date(),
    verified: Boolean(doc.verified),
  };
}

function stripPrivateDocPayload(docs = [], partnerId = "") {
  return (Array.isArray(docs) ? docs : []).map((d, index) => ({
    index,
    docType: d.docType || "BUSINESS_DOC",
    fileName: d.fileName || `document-${index + 1}`,
    mimeType: d.mimeType || "application/octet-stream",
    uploadedAt: d.uploadedAt || null,
    verified: Boolean(d.verified),
    hasPrivateContent: Boolean(d.dataBase64 || d.url),
    secureDownloadPath: `/api/logistics-partners/admin/partners/${partnerId}/documents/${index}`,
  }));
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

  // Duplicate partner application detection (email or CAC registration number)
  const dupOr = [{ email }];
  const cac = String(body.cacRegistrationNumber || "").trim();
  if (cac) dupOr.push({ cacRegistrationNumber: cac });
  const existingPartner = await LogisticsPartner.findOne({
    $or: dupOr,
    status: { $in: ["PENDING_REVIEW", "APPROVED", "ACTIVE", "SUSPENDED"] },
  }).lean();
  if (existingPartner) {
    throw httpErr(
      409,
      "A logistics partner account or pending application already exists with this email or CAC registration number.",
      "DUPLICATE_PARTNER_APPLICATION"
    );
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
    companyDescription: String(body.companyDescription || "").trim(),
    cacRegistrationNumber: String(body.cacRegistrationNumber || "").trim(),
    courierLicenceDetails: String(body.courierLicenceDetails || "").trim(),
    ownerIdentificationInfo: String(body.ownerIdentificationInfo || "").trim(),
    registrationDocuments: Array.isArray(body.registrationDocuments)
      ? body.registrationDocuments.map(sanitizeDocumentEntry)
      : [],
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

  // Create Owner Membership with mandatory first-login temporary password workflow
  const rawTempPass = String(body.temporaryPassword || body.ownerPassword || "").trim();
  const temporaryPassword = rawTempPass
    ? validateStrongPassword(rawTempPass, "Temporary password")
    : generateStrongTempPassword();
  const tempExpiryHours = Math.max(1, Math.min(336, Number(body.tempPasswordExpiryHours || 24)));
  const loginIdentifier = String(body.loginIdentifier || email).trim().toLowerCase();
  const activationToken = generateSecureToken(18);
  const ownerMember = await PartnerMembership.create({
    partnerId,
    branchId: hqBranch._id,
    fullName: ownerFullName,
    loginIdentifier,
    email,
    phone: ownerPhone,
    passwordHash: await hashPassword(temporaryPassword),
    mustChangePassword: true,
    tempPasswordExpiresAt: isHoCreated ? new Date(Date.now() + tempExpiryHours * 3600000) : null,
    role: "LOGISTICS_PARTNER_OWNER",
    permissions: resolvePermissions("LOGISTICS_PARTNER_OWNER"),
    status: isHoCreated ? "ACTIVE" : "PENDING_ACTIVATION",
    activationTokenHash: hashToken(activationToken),
    activationTokenExpiresAt: new Date(Date.now() + 7 * 86400000),
  });

  hqBranch.managerMemberId = ownerMember._id;
  await hqBranch.save();

  if (!isHoCreated) {
    // Internal Head Office notification for every new public partner application
    await notifyPartner({
      partnerId: "HEAD_OFFICE",
      eventType: "NEW_PARTNER_APPLICATION",
      title: "New Logistics Partner Application Pending Approval",
      message: `${companyName} (${partnerId}) in ${state} / ${lga} submitted by ${ownerFullName} (${email}).`,
      metadata: { partnerId, companyName, state, lga, email },
    });
  }

  await writeAudit({
    partnerId,
    actor: actor || { fullName: ownerFullName, role: "PUBLIC_APPLICANT" },
    action: isHoCreated ? "PARTNER_CREATED_BY_HEAD_OFFICE" : "PARTNER_APPLICATION_SUBMITTED",
    entityType: "LogisticsPartner",
    entityId: partner._id,
    summary: `${companyName} (${partnerId}) registered via ${source} (mustChangePassword=true)`,
  });

  return {
    partner: partner.toObject(),
    hqBranch: hqBranch.toObject(),
    ownerEmail: email,
    loginIdentifier,
    ...(isHoCreated ? { temporaryPassword, tempPasswordExpiresAt: ownerMember.tempPasswordExpiresAt, activationToken } : {}),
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
  partner.statusReason = String(body.reason || body.approvalNotes || "").trim();
  if (body.approvalNotes !== undefined) {
    partner.approvalNotes = String(body.approvalNotes || "").trim();
  }

  let activationToken = null;
  let temporaryPassword = null;
  let tempPasswordExpiresAt = null;
  if (["APPROVED", "ACTIVE"].includes(nextStatus)) {
    partner.additionalInfoRequested = false;
    if (!partner.approvedAt) {
      partner.approvedAt = new Date();
      partner.approvedBy = user?._id || null;
    }

    // Update billing & free trial if supplied during approval
    const billingPatch = {};
    if (body.platformFeeNgn !== undefined && body.platformFeeNgn !== null && `${body.platformFeeNgn}`.trim() !== "") {
      billingPatch.platformFeeNgn = Math.max(0, Number(body.platformFeeNgn));
    }
    if (body.freeTrialDays !== undefined && body.freeTrialDays !== null && `${body.freeTrialDays}`.trim() !== "") {
      billingPatch.freeTrialDays = Math.max(0, Number(body.freeTrialDays));
    }
    let billing = await PartnerBillingConfiguration.findOne({ partnerId: partner.partnerId }).lean();
    if (Object.keys(billingPatch).length > 0) {
      billingPatch.updatedBy = user?._id || null;
      billing = await PartnerBillingConfiguration.findOneAndUpdate(
        { partnerId: partner.partnerId },
        { $set: billingPatch },
        { upsert: true, returnDocument: "after" }
      ).lean();
    }

    const effectiveTrialDays = Number(
      body.freeTrialDays !== undefined && body.freeTrialDays !== null && `${body.freeTrialDays}`.trim() !== ""
        ? body.freeTrialDays
        : (billing?.freeTrialDays ?? 30)
    );
    if ((!partner.trialStartsAt || prev === "PENDING_REVIEW") && effectiveTrialDays > 0) {
      partner.trialStartsAt = new Date();
      partner.trialEndsAt = new Date(Date.now() + effectiveTrialDays * 86400000);
    } else if (body.freeTrialDays !== undefined && effectiveTrialDays === 0) {
      partner.trialEndsAt = null;
    }

    activationToken = generateSecureToken(18);
    const setPatch = {
      status: "ACTIVE",
      activationTokenHash: hashToken(activationToken),
      activationTokenExpiresAt: new Date(Date.now() + 7 * 86400000),
    };
    const incPatch = {};
    if (body.temporaryPassword || body.generateTemporaryPassword) {
      const rawTp = String(body.temporaryPassword || "").trim()
        ? validateStrongPassword(body.temporaryPassword, "Temporary password")
        : generateStrongTempPassword();
      temporaryPassword = rawTp;
      const expiryHrs = Math.max(1, Math.min(336, Number(body.tempPasswordExpiryHours || 24)));
      tempPasswordExpiresAt = new Date(Date.now() + expiryHrs * 3600000);
      setPatch.passwordHash = await hashPassword(rawTp);
      setPatch.mustChangePassword = true;
      setPatch.tempPasswordExpiresAt = tempPasswordExpiresAt;
      incPatch.tokenVersion = 1;
    }
    const updateDoc = Object.keys(incPatch).length ? { $set: setPatch, $inc: incPatch } : { $set: setPatch };
    await PartnerMembership.updateMany(
      { partnerId: partner.partnerId, role: "LOGISTICS_PARTNER_OWNER" },
      updateDoc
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
      eventType: `PARTNER_${nextStatus}`,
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
    summary: `Partner ${partner.partnerId} status changed ${prev} -> ${nextStatus}${partner.statusReason ? ` (Reason: ${partner.statusReason})` : ""}`,
  });

  return {
    partner: partner.toObject(),
    ...(activationToken ? { activationToken } : {}),
    ...(temporaryPassword ? { temporaryPassword, tempPasswordExpiresAt } : {}),
  };
}

async function headOfficeResetPartnerPassword({ params, body = {}, user }) {
  const partnerId = String(params.partnerId || "").toUpperCase();
  const partner = await LogisticsPartner.findOne({ partnerId }).lean();
  if (!partner) throw httpErr(404, "Logistics partner not found.");

  const rawTp = String(body.temporaryPassword || "").trim()
    ? validateStrongPassword(body.temporaryPassword, "Temporary password")
    : generateStrongTempPassword();
  const expiryHrs = Math.max(1, Math.min(336, Number(body.tempPasswordExpiryHours || 24)));
  const expiresAt = new Date(Date.now() + expiryHrs * 3600000);
  const reason = String(body.reason || "Temporary password reset by Head Office").trim();

  const memberFilter = body.email
    ? { partnerId, email: String(body.email).trim().toLowerCase() }
    : { partnerId, role: "LOGISTICS_PARTNER_OWNER" };
  const member = await PartnerMembership.findOne(memberFilter);
  if (!member) throw httpErr(404, "Partner account member not found.");

  member.passwordHash = await hashPassword(rawTp);
  member.mustChangePassword = true;
  member.tempPasswordExpiresAt = expiresAt;
  member.tokenVersion = (member.tokenVersion || 1) + 1; // Revoke all previous sessions!
  await member.save();

  await notifyPartner({
    partnerId,
    recipientMemberId: member._id,
    eventType: "PASSWORD_RESET_BY_HEAD_OFFICE",
    title: "Temporary Password Issued by Head Office",
    message: `ServicePay Head Office reset your partner portal password. All previous sessions have been signed out. You must set a new password upon login. Expires: ${expiresAt.toISOString()}.`,
  });

  await writeAudit({
    partnerId,
    actor: user,
    action: "PARTNER_PASSWORD_RESET_BY_HEAD_OFFICE",
    entityType: "PartnerMembership",
    entityId: member._id,
    summary: `Head Office reset temporary password for ${member.email} (expiry=${expiryHrs}h, sessions revoked, mustChangePassword=true; Reason: ${reason})`,
  });

  return {
    partnerId,
    email: member.email,
    loginIdentifier: member.loginIdentifier || member.email,
    temporaryPassword: rawTp,
    tempPasswordExpiresAt: expiresAt,
    expiryHours: expiryHrs,
    mustChangePassword: true,
    sessionsRevoked: true,
  };
}

async function headOfficeForcePasswordChange({ params, body = {}, user }) {
  const partnerId = String(params.partnerId || "").toUpperCase();
  const partner = await LogisticsPartner.findOne({ partnerId }).lean();
  if (!partner) throw httpErr(404, "Logistics partner not found.");
  const reason = String(body.reason || "Mandatory password change enforced by Head Office").trim();
  const memberFilter = body.email
    ? { partnerId, email: String(body.email).trim().toLowerCase() }
    : { partnerId, role: "LOGISTICS_PARTNER_OWNER" };
  const member = await PartnerMembership.findOne(memberFilter);
  if (!member) throw httpErr(404, "Partner account member not found.");

  member.mustChangePassword = true;
  member.tokenVersion = (member.tokenVersion || 1) + 1;
  await member.save();

  await notifyPartner({
    partnerId,
    recipientMemberId: member._id,
    eventType: "FORCE_PASSWORD_CHANGE",
    title: "Password Change Required",
    message: `ServicePay Head Office requires you to update your Partner Portal password on your next login. Reason: ${reason}`,
  });

  await writeAudit({
    partnerId,
    actor: user,
    action: "PARTNER_FORCE_PASSWORD_CHANGE",
    entityType: "PartnerMembership",
    entityId: member._id,
    summary: `Forced password change & revoked sessions for ${member.email} (Reason: ${reason})`,
  });
  return { partnerId, email: member.email, mustChangePassword: true, sessionsRevoked: true };
}

async function headOfficeRevokePartnerSessions({ params, body = {}, user }) {
  const partnerId = String(params.partnerId || "").toUpperCase();
  const partner = await LogisticsPartner.findOne({ partnerId }).lean();
  if (!partner) throw httpErr(404, "Logistics partner not found.");
  const reason = String(body.reason || "Active sessions revoked by Head Office").trim();
  const res = await PartnerMembership.updateMany(
    { partnerId },
    { $inc: { tokenVersion: 1 } }
  );
  await notifyPartner({
    partnerId,
    eventType: "SESSIONS_REVOKED",
    title: "All Active Sessions Signed Out",
    message: `ServicePay Head Office signed out all active Partner Portal sessions. Reason: ${reason}`,
  });
  await writeAudit({
    partnerId,
    actor: user,
    action: "PARTNER_SESSIONS_REVOKED",
    entityType: "LogisticsPartner",
    entityId: partner._id,
    summary: `Revoked active sessions for ${res.modifiedCount || 0} member(s) in ${partnerId} (Reason: ${reason})`,
  });
  return { partnerId, sessionsRevoked: true, affectedMembers: res.modifiedCount || 0 };
}

async function headOfficeRequestAdditionalInfo({ params, body = {}, user }) {
  const partnerId = String(params.partnerId || "").toUpperCase();
  const partner = await LogisticsPartner.findOne({ partnerId });
  if (!partner) throw httpErr(404, "Logistics partner not found.");
  const note = String(body.note || body.reason || "").trim();
  if (!note) throw httpErr(400, "Please specify what additional information or documents are required.");

  partner.additionalInfoRequested = true;
  partner.additionalInfoRequestNote = note;
  partner.additionalInfoRequestedAt = new Date();
  await partner.save();

  await notifyPartner({
    partnerId,
    eventType: "ADDITIONAL_INFO_REQUESTED",
    title: "Additional Information Requested by Head Office",
    message: note,
  });
  await writeAudit({
    partnerId,
    actor: user,
    action: "PARTNER_ADDITIONAL_INFO_REQUESTED",
    entityType: "LogisticsPartner",
    entityId: partner._id,
    summary: `Head Office requested additional info from ${partnerId}: ${note}`,
  });
  return { partner: partner.toObject(), additionalInfoRequested: true, note };
}

async function headOfficeEditPartnerDetails({ params, body = {}, user }) {
  const partnerId = String(params.partnerId || "").toUpperCase();
  const partner = await LogisticsPartner.findOne({ partnerId });
  if (!partner) throw httpErr(404, "Logistics partner not found.");

  const editable = [
    "companyName",
    "companyLogoUrl",
    "companyDescription",
    "cacRegistrationNumber",
    "courierLicenceDetails",
    "ownerFullName",
    "ownerPhone",
    "ownerIdentificationInfo",
    "supportPhone",
    "officeAddress",
    "state",
    "lga",
    "maxBranchesAllowed",
    "interstateOptIn",
    "approvalNotes",
  ];
  const before = {};
  const after = {};
  for (const field of editable) {
    if (body[field] !== undefined) {
      before[field] = partner[field];
      partner[field] = typeof body[field] === "string" ? body[field].trim() : body[field];
      after[field] = partner[field];
    }
  }
  if (body.coverageAreas !== undefined) {
    before.coverageAreas = partner.coverageAreas;
    partner.coverageAreas = Array.isArray(body.coverageAreas)
      ? body.coverageAreas
      : String(body.coverageAreas || "").split(",").map((s) => s.trim()).filter(Boolean);
    after.coverageAreas = partner.coverageAreas;
  }
  if (body.freeTrialDays !== undefined) {
    const days = Math.max(0, Number(body.freeTrialDays || 0));
    before.trialEndsAt = partner.trialEndsAt;
    if (days > 0) {
      partner.trialStartsAt = partner.trialStartsAt || new Date();
      partner.trialEndsAt = new Date(Date.now() + days * 86400000);
    } else {
      partner.trialEndsAt = null;
    }
    after.trialEndsAt = partner.trialEndsAt;
    await PartnerBillingConfiguration.findOneAndUpdate(
      { partnerId },
      { $set: { freeTrialDays: days, updatedBy: user?._id || null } },
      { upsert: true }
    );
  }
  await partner.save();

  const reason = String(body.reason || "Partner details updated by Head Office").trim();
  await writeAudit({
    partnerId,
    actor: user,
    action: "PARTNER_DETAILS_UPDATED",
    entityType: "LogisticsPartner",
    entityId: partner._id,
    summary: `Updated details for ${partner.companyName} (${partnerId}) — ${reason}`,
    before,
    after,
  });
  return partner.toObject();
}

async function headOfficeSendPartnerNotification({ params, body = {}, user }) {
  const partnerId = String(params.partnerId || "").toUpperCase();
  const partner = await LogisticsPartner.findOne({ partnerId }).lean();
  if (!partner) throw httpErr(404, "Logistics partner not found.");
  const title = String(body.title || "").trim();
  const message = String(body.message || "").trim();
  if (!title || !message) throw httpErr(400, "Notification title and message are required.");

  await notifyPartner({
    partnerId,
    eventType: "HEAD_OFFICE_MESSAGE",
    title,
    message,
    metadata: { sentBy: user?.email || user?.fullName || "Head Office" },
  });
  await writeAudit({
    partnerId,
    actor: user,
    action: "HEAD_OFFICE_NOTIFICATION_SENT",
    entityType: "LogisticsPartner",
    entityId: partner._id,
    summary: `Sent notification "${title}" to ${partnerId}`,
  });
  return { sent: true, partnerId, title };
}

async function partnerLogin({ body = {} }) {
  const identifier = String(body.loginIdentifier || body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  const partnerIdFilter = String(body.partnerId || "").trim().toUpperCase();
  if (!identifier || !password) throw httpErr(400, "Email/login identifier and password are required.");

  const query = { $or: [{ email: identifier }, { loginIdentifier: identifier }] };
  if (partnerIdFilter) query.partnerId = partnerIdFilter;
  const member = await PartnerMembership.findOne(query);
  if (!member) throw httpErr(401, "Invalid login credentials.");

  const ok = await verifyPassword(password, member.passwordHash);
  if (!ok) throw httpErr(401, "Invalid login credentials.");
  if (member.status !== "ACTIVE") throw httpErr(403, `Account status is ${member.status}. Please activate or contact your administrator.`);

  if (member.mustChangePassword && member.tempPasswordExpiresAt && new Date(member.tempPasswordExpiresAt) < new Date()) {
    throw httpErr(401, "Your temporary password has expired. Please request a new temporary password from ServicePay Head Office.", "TEMP_PASSWORD_EXPIRED");
  }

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
    mustChangePassword: Boolean(member.mustChangePassword),
    member: {
      _id: member._id,
      fullName: member.fullName,
      loginIdentifier: member.loginIdentifier || member.email,
      email: member.email,
      phone: member.phone,
      role: member.role,
      permissions: member.permissions,
      mustChangePassword: Boolean(member.mustChangePassword),
      branchId: member.branchId,
      branchName: branch?.branchName || "",
      branchAddress: branch?.address || "",
    },
    partner,
  };
}

async function changePartnerPassword({ partnerMember, body = {} }) {
  const currentPassword = String(body.currentPassword || "");
  const newPassword = String(body.newPassword || "");
  if (!currentPassword || newPassword.length < 8) {
    throw httpErr(400, "Current password and a new password of at least 8 characters are required.");
  }
  if (currentPassword === newPassword) {
    throw httpErr(400, "New password must be different from your temporary or current password.", "SAME_PASSWORD_REJECTED");
  }

  const member = await PartnerMembership.findById(partnerMember._id);
  if (!member) throw httpErr(404, "Partner account not found.");
  const ok = await verifyPassword(currentPassword, member.passwordHash);
  if (!ok) throw httpErr(401, "Current password is incorrect.");

  member.passwordHash = await hashPassword(newPassword);
  member.mustChangePassword = false;
  member.tempPasswordExpiresAt = null;
  member.passwordChangedAt = new Date();
  member.tokenVersion = (member.tokenVersion || 1) + 1; // Issue fresh session token, revoke old sessions
  await member.save();

  await writeAudit({
    partnerId: member.partnerId,
    actor: member,
    action: "PARTNER_PASSWORD_CHANGED",
    entityType: "PartnerMembership",
    entityId: member._id,
    summary: `Partner user ${member.email} changed password successfully`,
  });

  const newToken = signPartnerJwt(member);
  return { changed: true, mustChangePassword: false, token: newToken };
}

async function requestPartnerPasswordReset({ body = {} }) {
  const identifier = String(body.loginIdentifier || body.email || "").trim().toLowerCase();
  if (!identifier) throw httpErr(400, "Email or login identifier is required.");
  const member = await PartnerMembership.findOne({ $or: [{ email: identifier }, { loginIdentifier: identifier }] });
  if (!member) {
    return { requested: true, message: "If an account exists for that email, a password reset instruction has been generated." };
  }
  const resetToken = generateSecureToken(20);
  member.resetTokenHash = hashToken(resetToken);
  member.resetTokenExpiresAt = new Date(Date.now() + 3600000);
  await member.save();
  await writeAudit({
    partnerId: member.partnerId,
    actor: member,
    action: "PARTNER_FORGOT_PASSWORD_REQUESTED",
    entityType: "PartnerMembership",
    entityId: member._id,
    summary: `Password reset requested for ${member.email}`,
  });
  return {
    requested: true,
    message: "Password reset initiated. Contact ServicePay Head Office if you need an immediate temporary password.",
  };
}

async function completePartnerPasswordReset({ body = {} }) {
  const token = String(body.resetToken || "").trim();
  const newPassword = String(body.newPassword || "");
  if (!token || newPassword.length < 8) throw httpErr(400, "Valid reset token and a new password (min 8 chars) are required.");
  const member = await PartnerMembership.findOne({
    resetTokenHash: hashToken(token),
    resetTokenExpiresAt: { $gt: new Date() },
  });
  if (!member) throw httpErr(400, "Invalid or expired password reset token.");
  member.passwordHash = await hashPassword(newPassword);
  member.mustChangePassword = false;
  member.tempPasswordExpiresAt = null;
  member.resetTokenHash = "";
  member.resetTokenExpiresAt = null;
  member.passwordChangedAt = new Date();
  member.tokenVersion = (member.tokenVersion || 1) + 1;
  await member.save();
  await writeAudit({
    partnerId: member.partnerId,
    actor: member,
    action: "PARTNER_PASSWORD_RESET_COMPLETED",
    entityType: "PartnerMembership",
    entityId: member._id,
    summary: `Password reset completed for ${member.email}`,
  });
  return { reset: true };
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

function assertPartnerRiderAcceptsWork(rider) {
  if (["OFFLINE", "SUSPENDED", "INACTIVE"].includes(rider.status)) {
    throw httpErr(409, "This rider is offline. Bring the rider online, or choose another rider.", "RIDER_OFFLINE");
  }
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

  const prohibitedItemsDeclaration = validateProhibitedItemsDeclaration(body, {
    channel: orderSourceOverride || "LOGISTICS_PARTNER_DASHBOARD",
    customerId: null,
    staffId: partnerMember?._id || null,
    recordedByRole: partnerMember?.role || "LOGISTICS_PARTNER",
  });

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
    assertPartnerRiderAcceptsWork(assignedRider);
  }

  const initialStatus = assignedRider ? "RIDER_ASSIGNED" : "ORDER_CREATED";
  const order = await PartnerDeliveryOrder.create({
    partnerId: tenantPartnerId,
    prohibitedItemsDeclaration: {
      ...prohibitedItemsDeclaration,
      customerId: customer?._id ? String(customer._id) : null,
    },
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
    if (String(order.assignedRiderId || "") !== String(rider._id)) assertPartnerRiderAcceptsWork(rider);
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

const COMPANY_WIDE_PARTNER_ROLES = new Set(["LOGISTICS_PARTNER_OWNER", "LOGISTICS_PARTNER_ADMIN"]);

function resolveBranchScope(partnerMember, requestedBranchId) {
  if (!partnerMember) return requestedBranchId || null;
  if (COMPANY_WIDE_PARTNER_ROLES.has(partnerMember.role)) {
    return requestedBranchId || null;
  }
  if (partnerMember.role === "LOGISTICS_PARTNER_MANAGER" && !partnerMember.branchId) {
    return requestedBranchId || null;
  }
  // Branch-assigned employees are strictly scoped to their assigned branch server-side
  return partnerMember.branchId ? String(partnerMember.branchId) : (requestedBranchId || null);
}

function buildTimeBuckets(start, end) {
  const diffDays = Math.max(1, Math.ceil((end - start) / (24 * 60 * 60 * 1000)));
  const useMonths = diffDays > 62;
  const buckets = [];
  const map = new Map();
  if (useMonths) {
    const cur = new Date(start.getFullYear(), start.getMonth(), 1);
    const limit = new Date(end.getFullYear(), end.getMonth(), 1);
    while (cur <= limit && buckets.length < 24) {
      const key = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, "0")}`;
      const label = cur.toLocaleString("en-US", { month: "short", year: "2-digit" });
      const b = { key, label, totalOrders: 0, completedOrders: 0, failedOrders: 0, revenue: 0, collected: 0, outstanding: 0, expenses: 0, platformFees: 0 };
      buckets.push(b);
      map.set(key, b);
      cur.setMonth(cur.getMonth() + 1);
    }
  } else {
    const cur = new Date(start);
    cur.setHours(0, 0, 0, 0);
    const limit = new Date(end);
    limit.setHours(0, 0, 0, 0);
    while (cur <= limit && buckets.length < 65) {
      const key = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, "0")}-${String(cur.getDate()).padStart(2, "0")}`;
      const label = cur.toLocaleString("en-US", { month: "short", day: "numeric" });
      const b = { key, label, totalOrders: 0, completedOrders: 0, failedOrders: 0, revenue: 0, collected: 0, outstanding: 0, expenses: 0, platformFees: 0 };
      buckets.push(b);
      map.set(key, b);
      cur.setDate(cur.getDate() + 1);
    }
  }
  const keyFor = (dt) => {
    const d = new Date(dt);
    return useMonths
      ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`
      : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  return { buckets, map, keyFor };
}

async function getPartnerDashboard({ tenantPartnerId, partner, partnerMember = null, query = {} }) {
  const { start, end } = resolveDateRange(query.range || "month", query.from, query.to);
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const todayEnd = new Date();
  todayEnd.setHours(23, 59, 59, 999);

  const scopedBranchId = resolveBranchScope(partnerMember, query.branchId);
  const orderScope = { partnerId: tenantPartnerId };
  const expenseScope = { partnerId: tenantPartnerId };
  const riderScope = { partnerId: tenantPartnerId };
  const branchScope = { partnerId: tenantPartnerId };
  const staffScope = { partnerId: tenantPartnerId, status: "ACTIVE" };
  const feeScope = { partnerId: tenantPartnerId };

  if (scopedBranchId) {
    orderScope.branchId = scopedBranchId;
    expenseScope.branchId = scopedBranchId;
    riderScope.branchId = scopedBranchId;
    branchScope._id = scopedBranchId;
    staffScope.branchId = scopedBranchId;
  }

  if (partnerMember?.role === "LOGISTICS_PARTNER_RIDER") {
    const riderDoc = await PartnerRider.findOne({ partnerId: tenantPartnerId, membershipId: partnerMember._id }).lean();
    orderScope.assignedRiderId = riderDoc?._id || null;
  }

  const [orders, todayOrdersAll, expenses, riders, branches, staffCount, customerCount, fees, unreadNotifications] = await Promise.all([
    PartnerDeliveryOrder.find({ ...orderScope, createdAt: { $gte: start, $lte: end } }).lean(),
    PartnerDeliveryOrder.find({ ...orderScope, createdAt: { $gte: todayStart, $lte: todayEnd } }).lean(),
    PartnerExpense.find({ ...expenseScope, expenseDate: { $gte: start, $lte: end } }).lean(),
    PartnerRider.find(riderScope).lean(),
    PartnerBranch.find(branchScope).lean(),
    PartnerMembership.countDocuments(staffScope),
    PartnerCustomer.countDocuments({ partnerId: tenantPartnerId }),
    PartnerPlatformFee.find({ ...feeScope, createdAt: { $gte: start, $lte: end } }).lean(),
    PartnerNotification.countDocuments({ partnerId: tenantPartnerId, readAt: null }),
  ]);

  const countBy = (st) => orders.filter((o) => o.status === st).length;

  const totalRevenue = orders.filter((o) => o.status !== "CANCELLED").reduce((s, o) => s + Number(o.totalAmount || 0), 0);
  const todayRevenue = todayOrdersAll.filter((o) => o.status !== "CANCELLED").reduce((s, o) => s + Number(o.totalAmount || 0), 0);
  const totalCollected = orders.reduce((s, o) => s + Number(o.amountCollected || 0), 0);
  const outstandingPayments = orders.reduce((s, o) => s + Number(o.outstandingAmount || 0), 0);
  const codCollections = orders.filter((o) => o.codAmount > 0 && o.codCollected).reduce((s, o) => s + Number(o.codAmount || 0), 0);
  const totalExpenses = expenses.reduce((s, e) => s + Number(e.amountNgn || 0), 0);
  const totalPlatformFees = fees.filter((f) => f.status !== "REVERSED").reduce((s, f) => s + Number(f.feeAmountNgn || 0), 0);
  const estimatedBusinessProfit = Number((totalCollected - totalExpenses - totalPlatformFees).toFixed(2));

  // Build real time-series chart buckets
  const { buckets, map, keyFor } = buildTimeBuckets(start, end);
  for (const o of orders) {
    const b = map.get(keyFor(o.createdAt));
    if (!b) continue;
    b.totalOrders += 1;
    if (o.status === "DELIVERED") b.completedOrders += 1;
    if (o.status === "FAILED_DELIVERY" || o.status === "RETURNED") b.failedOrders += 1;
    if (o.status !== "CANCELLED") b.revenue = Number((b.revenue + Number(o.totalAmount || 0)).toFixed(2));
    b.collected = Number((b.collected + Number(o.amountCollected || 0)).toFixed(2));
    b.outstanding = Number((b.outstanding + Number(o.outstandingAmount || 0)).toFixed(2));
  }
  for (const e of expenses) {
    const b = map.get(keyFor(e.expenseDate || e.createdAt));
    if (b) b.expenses = Number((b.expenses + Number(e.amountNgn || 0)).toFixed(2));
  }
  for (const f of fees) {
    if (f.status === "REVERSED") continue;
    const b = map.get(keyFor(f.createdAt));
    if (b) b.platformFees = Number((b.platformFees + Number(f.feeAmountNgn || 0)).toFixed(2));
  }

  const riderStats = riders.map((r) => {
    const rOrders = orders.filter((o) => String(o.assignedRiderId || "") === String(r._id));
    return {
      riderId: String(r._id),
      riderName: r.fullName,
      status: r.status,
      totalOrders: rOrders.length,
      completed: rOrders.filter((o) => o.status === "DELIVERED").length,
      failed: rOrders.filter((o) => o.status === "FAILED_DELIVERY").length,
      revenue: Number(rOrders.filter((o) => o.status !== "CANCELLED").reduce((s, o) => s + Number(o.totalAmount || 0), 0).toFixed(2)),
    };
  }).sort((a, b) => b.completed - a.completed || b.totalOrders - a.totalOrders);

  const branchStats = branches.map((b) => {
    const bOrders = orders.filter((o) => String(o.branchId || "") === String(b._id));
    return {
      branchId: String(b._id),
      branchName: b.branchName,
      orders: bOrders.length,
      completed: bOrders.filter((o) => o.status === "DELIVERED").length,
      revenue: Number(bOrders.filter((o) => o.status !== "CANCELLED").reduce((s, o) => s + Number(o.totalAmount || 0), 0).toFixed(2)),
    };
  }).sort((a, b) => b.revenue - a.revenue || b.orders - a.orders);

  const interstateOrders = orders.filter(
    (o) => o.deliveryType === "INTERSTATE_DELIVERY" || (o.pickupState && o.destinationState && String(o.pickupState).trim().toLowerCase() !== String(o.destinationState).trim().toLowerCase())
  );
  const localOrders = orders.filter((o) => !interstateOrders.includes(o));

  const statusDistribution = {
    pending: countBy("ORDER_CREATED") + countBy("AWAITING_PICKUP"),
    assigned: countBy("RIDER_ASSIGNED"),
    pickedUp: countBy("PACKAGE_PICKED_UP"),
    inTransit: countBy("IN_TRANSIT") + countBy("ARRIVED_AT_DESTINATION_OFFICE") + countBy("OUT_FOR_DELIVERY"),
    delivered: countBy("DELIVERED"),
    failed: countBy("FAILED_DELIVERY"),
    returned: countBy("RETURNED"),
    cancelled: countBy("CANCELLED"),
  };

  return {
    range: { start, end, preset: String(query.range || "month").toLowerCase() },
    scopedBranchId,
    unreadNotifications,
    kpis: {
      totalOrders: orders.length,
      completedDeliveries: statusDistribution.delivered,
      todayTotalOrders: todayOrdersAll.length,
      todayCompletedDeliveries: todayOrdersAll.filter((o) => o.status === "DELIVERED").length,
      pendingDeliveries: statusDistribution.pending,
      assignedDeliveries: statusDistribution.assigned,
      pickedUpPackages: statusDistribution.pickedUp,
      inTransitDeliveries: statusDistribution.inTransit,
      failedDeliveries: statusDistribution.failed,
      cancelledDeliveries: statusDistribution.cancelled,
      returnedPackages: statusDistribution.returned,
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
      deliveryPerformance: buckets.map((b) => ({ label: b.label, totalOrders: b.totalOrders, completedOrders: b.completedOrders, failedOrders: b.failedOrders })),
      revenueTrends: buckets.map((b) => ({ label: b.label, revenue: b.revenue, collected: b.collected, outstanding: b.outstanding })),
      statusDistribution,
      incomeVsExpenses: buckets.map((b) => ({ label: b.label, income: b.collected, expenses: b.expenses, platformFees: b.platformFees, netProfit: Number((b.collected - b.expenses - b.platformFees).toFixed(2)) })),
      successVsFailed: { delivered: statusDistribution.delivered, failed: statusDistribution.failed, cancelled: statusDistribution.cancelled, returned: statusDistribution.returned },
      riderPerformance: riderStats,
      branchPerformance: branchStats,
      localVsInterstate: {
        localCount: localOrders.length,
        interstateCount: interstateOrders.length,
        localRevenue: Number(localOrders.filter((o) => o.status !== "CANCELLED").reduce((s, o) => s + Number(o.totalAmount || 0), 0).toFixed(2)),
        interstateRevenue: Number(interstateOrders.filter((o) => o.status !== "CANCELLED").reduce((s, o) => s + Number(o.totalAmount || 0), 0).toFixed(2)),
      },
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

async function getHeadOfficePendingCount() {
  const pendingApplications = await LogisticsPartner.countDocuments({ status: "PENDING_REVIEW" });
  return { pendingApplications };
}

async function getHeadOfficeOverview({ query = {} } = {}) {
  const [settings, allPartners, totalBranches, totalRiders, totalEmployees, totalCustomers, orders, fees, credits, hoNotifications] = await Promise.all([
    getOrInitPlatformSettings(),
    LogisticsPartner.find().sort({ createdAt: -1 }).lean(),
    PartnerBranch.countDocuments(),
    PartnerRider.countDocuments(),
    PartnerMembership.countDocuments({ status: "ACTIVE" }),
    PartnerCustomer.countDocuments(),
    PartnerDeliveryOrder.find().select("status deliveryType partnerId createdAt deliveredAt").lean(),
    PartnerPlatformFee.find().lean(),
    PartnerServiceCreditLedger.find({ entryType: "CREDIT_PURCHASE" }).lean(),
    PartnerNotification.find({ partnerId: "HEAD_OFFICE" }).sort({ createdAt: -1 }).limit(30).lean(),
  ]);

  const now = new Date();
  const totalPlatformRevenue = fees.filter((f) => f.status === "DEDUCTED").reduce((s, f) => s + Number(f.feeAmountNgn || 0), 0);
  const outstandingPlatformFees = allPartners.reduce((s, p) => s + Number(p.outstandingPlatformFees || 0), 0);
  const serviceCreditPurchases = credits.reduce((s, c) => s + Number(c.amountNgn || 0), 0);

  // Build filter options from actual production partners
  const availableStates = [...new Set(allPartners.map((p) => String(p.state || "").trim()).filter(Boolean))].sort();
  const availableLgas = [...new Set(allPartners.map((p) => String(p.lga || "").trim()).filter(Boolean))].sort();

  // Apply search & filters without changing global KPIs
  const q = String(query.q || "").trim().toLowerCase();
  const statusFilter = String(query.status || "").trim().toUpperCase();
  const stateFilter = String(query.state || "").trim().toLowerCase();
  const lgaFilter = String(query.lga || "").trim().toLowerCase();
  const fromDate = query.from ? new Date(query.from) : null;
  const toDate = query.to ? new Date(query.to) : null;
  if (toDate && !Number.isNaN(toDate.getTime())) toDate.setHours(23, 59, 59, 999);

  const filteredPartners = allPartners
    .filter((p) => {
      if (statusFilter && statusFilter !== "ALL") {
        if (statusFilter === "APPROVED_OR_ACTIVE") {
          if (!["APPROVED", "ACTIVE"].includes(p.status)) return false;
        } else if (p.status !== statusFilter) {
          return false;
        }
      }
      if (stateFilter && String(p.state || "").trim().toLowerCase() !== stateFilter) return false;
      if (lgaFilter && String(p.lga || "").trim().toLowerCase() !== lgaFilter) return false;
      if (fromDate && !Number.isNaN(fromDate.getTime()) && new Date(p.createdAt) < fromDate) return false;
      if (toDate && !Number.isNaN(toDate.getTime()) && new Date(p.createdAt) > toDate) return false;
      if (q) {
        const hay = [
          p.companyName,
          p.ownerFullName,
          p.email,
          p.ownerPhone,
          p.supportPhone,
          p.partnerId,
          p.cacRegistrationNumber,
        ]
          .map((v) => String(v || "").toLowerCase())
          .join(" ");
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .map((p) => ({
      ...p,
      registrationDocuments: stripPrivateDocPayload(p.registrationDocuments, p.partnerId),
    }));

  return {
    settings: settings.toObject(),
    kpis: {
      totalRegisteredPartners: allPartners.length,
      pendingApplications: allPartners.filter((p) => p.status === "PENDING_REVIEW").length,
      approvedPartners: allPartners.filter((p) => ["APPROVED", "ACTIVE"].includes(p.status)).length,
      activePartners: allPartners.filter((p) => p.status === "ACTIVE").length,
      suspendedPartners: allPartners.filter((p) => p.status === "SUSPENDED").length,
      rejectedApplications: allPartners.filter((p) => p.status === "REJECTED").length,
      partnersOnFreeTrial: allPartners.filter((p) => p.trialEndsAt && new Date(p.trialEndsAt) > now).length,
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
    availableStates,
    availableLgas,
    headOfficeNotifications: hoNotifications,
    partners: filteredPartners,
  };
}

async function getHeadOfficePartnerFullDetails({ params, query = {} }) {
  const partnerId = String(params.partnerId || "").toUpperCase();
  const partnerDoc = await LogisticsPartner.findOne({ partnerId }).lean();
  if (!partnerDoc) throw httpErr(404, "Logistics partner not found.");

  const period = String(query.period || "all").toLowerCase();
  const hasDateFilter = ["daily", "today", "weekly", "week", "monthly", "month", "yearly", "year", "custom"].includes(period);
  let rangeStart = null;
  let rangeEnd = null;
  if (hasDateFilter) {
    const mapped = period === "daily" ? "today" : period === "weekly" ? "week" : period === "monthly" ? "month" : period === "yearly" ? "year" : period;
    const r = resolveDateRange(mapped, query.from, query.to);
    rangeStart = r.start;
    rangeEnd = r.end;
  }
  const dateFilter = rangeStart && rangeEnd ? { createdAt: { $gte: rangeStart, $lte: rangeEnd } } : {};

  const [
    branches,
    staff,
    riders,
    customers,
    orders,
    interstate,
    billing,
    ledger,
    platformFees,
    expenses,
    payments,
    complaints,
    notifications,
    auditLogs,
  ] = await Promise.all([
    PartnerBranch.find({ partnerId }).sort({ isHeadquarters: -1, createdAt: 1 }).lean(),
    PartnerMembership.find({ partnerId }).select("-passwordHash -activationTokenHash -resetTokenHash").sort({ createdAt: 1 }).lean(),
    PartnerRider.find({ partnerId }).sort({ createdAt: -1 }).lean(),
    PartnerCustomer.find({ partnerId }).sort({ createdAt: -1 }).limit(100).lean(),
    PartnerDeliveryOrder.find({ partnerId, ...dateFilter }).sort({ createdAt: -1 }).limit(200).lean(),
    PartnerCollaboration.find({
      $or: [{ originPartnerId: partnerId }, { destinationPartnerId: partnerId }],
      ...dateFilter,
    }).sort({ createdAt: -1 }).limit(100).lean(),
    PartnerBillingConfiguration.findOne({ partnerId }).lean(),
    PartnerServiceCreditLedger.find({ partnerId, ...dateFilter }).sort({ createdAt: -1 }).limit(100).lean(),
    PartnerPlatformFee.find({ partnerId, ...dateFilter }).sort({ createdAt: -1 }).limit(200).lean(),
    PartnerExpense.find({ partnerId, ...dateFilter }).sort({ createdAt: -1 }).limit(100).lean(),
    PartnerPaymentRecord.find({ partnerId, ...dateFilter }).sort({ createdAt: -1 }).limit(100).lean(),
    PartnerComplaint.find({ partnerId }).sort({ createdAt: -1 }).limit(100).lean(),
    PartnerNotification.find({ partnerId }).sort({ createdAt: -1 }).limit(100).lean(),
    PartnerAuditLog.find({ partnerId }).sort({ createdAt: -1 }).limit(150).lean(),
  ]);

  const ownerAccount = staff.find((m) => m.role === "LOGISTICS_PARTNER_OWNER") || staff[0] || null;
  const managers = staff.filter((m) => ["LOGISTICS_PARTNER_OWNER", "LOGISTICS_PARTNER_ADMIN", "LOGISTICS_PARTNER_MANAGER", "LOGISTICS_PARTNER_BRANCH_MANAGER"].includes(m.role));
  const completedDeliveries = orders.filter((o) => o.status === "DELIVERED").length;
  const failedDeliveries = orders.filter((o) => o.status === "FAILED_DELIVERY").length;
  const cancelledDeliveries = orders.filter((o) => ["CANCELLED", "RETURNED"].includes(o.status)).length;
  const pendingDeliveries = orders.filter((o) => !["DELIVERED", "FAILED_DELIVERY", "CANCELLED", "RETURNED"].includes(o.status)).length;

  // Clearly distinguish Partner Delivery Revenue vs ServicePay Platform Fees
  const partnerDeliveryRevenue = orders.reduce((s, o) => s + Number(o.amountCollected || 0), 0);
  const partnerBilledOrderValue = orders.reduce((s, o) => s + Number(o.totalAmount || 0), 0);
  const partnerExpenses = expenses.reduce((s, e) => s + Number(e.amountNgn || 0), 0);
  const servicePayPlatformFeesDeducted = platformFees.filter((f) => f.status === "DEDUCTED").reduce((s, f) => s + Number(f.feeAmountNgn || 0), 0);
  const servicePayPlatformFeesWaived = platformFees.filter((f) => f.status === "TRIAL_WAIVED").reduce((s, f) => s + Number(f.feeAmountNgn || 0), 0);

  const now = new Date();
  const inFreeTrial = Boolean(partnerDoc.trialEndsAt && new Date(partnerDoc.trialEndsAt) > now);
  const trialDaysRemaining = inFreeTrial
    ? Math.max(0, Math.ceil((new Date(partnerDoc.trialEndsAt) - now) / 86400000))
    : 0;

  return {
    period,
    dateRange: rangeStart && rangeEnd ? { start: rangeStart, end: rangeEnd } : null,
    partner: {
      ...partnerDoc,
      registrationDocuments: stripPrivateDocPayload(partnerDoc.registrationDocuments, partnerId),
    },
    ownerAccount,
    billing: billing || null,
    freeTrialStatus: {
      active: inFreeTrial,
      startsAt: partnerDoc.trialStartsAt || null,
      endsAt: partnerDoc.trialEndsAt || null,
      daysRemaining: trialDaysRemaining,
    },
    operational: {
      branchCount: branches.length,
      managerCount: managers.length,
      employeeCount: staff.length,
      riderCount: riders.length,
      customerCount: customers.length,
      totalDeliveryOrders: orders.length,
      interstateCollaborationCount: interstate.length,
      completedDeliveries,
      pendingDeliveries,
      failedDeliveries,
      cancelledDeliveries,
      branches,
      managers,
      employees: staff,
      riders,
      customers,
      orders,
      interstateCollaborations: interstate,
    },
    financial: {
      partnerDeliveryRevenue: Number(partnerDeliveryRevenue.toFixed(2)),
      partnerBilledOrderValue: Number(partnerBilledOrderValue.toFixed(2)),
      partnerExpenses: Number(partnerExpenses.toFixed(2)),
      servicePayPlatformFees: Number(servicePayPlatformFeesDeducted.toFixed(2)),
      servicePayTrialWaivedFees: Number(servicePayPlatformFeesWaived.toFixed(2)),
      serviceCreditBalance: Number(partnerDoc.serviceCreditBalance || 0),
      outstandingPlatformFees: Number(partnerDoc.outstandingPlatformFees || 0),
      expenses,
      platformFeeRecords: platformFees,
      paymentHistory: payments,
      creditLedger: ledger,
    },
    additional: {
      complaints,
      notifications,
      partnershipAgreement: {
        accepted: Boolean(partnerDoc.partnershipAgreementAccepted),
        acceptedAt: partnerDoc.partnershipAgreementAcceptedAt || null,
        version: partnerDoc.partnershipAgreementVersion || "Not Provided",
        privacyConsentAccepted: Boolean(partnerDoc.privacyConsentAccepted),
      },
      auditLogs,
    },
    // Backwards-compatible top-level aliases
    branches,
    staff,
    riders,
    orders,
    ledger,
    complaints,
  };
}

async function getHeadOfficePartnerDocument({ params, user }) {
  const partnerId = String(params.partnerId || "").toUpperCase();
  const idx = Number(params.docIndex);
  if (!Number.isInteger(idx) || idx < 0) throw httpErr(400, "Invalid document index.");
  const partner = await LogisticsPartner.findOne({ partnerId }).lean();
  if (!partner) throw httpErr(404, "Logistics partner not found.");
  const docs = Array.isArray(partner.registrationDocuments) ? partner.registrationDocuments : [];
  const doc = docs[idx];
  if (!doc) throw httpErr(404, "Document not found.");

  await writeAudit({
    partnerId,
    actor: user,
    action: "PARTNER_DOCUMENT_ACCESSED",
    entityType: "LogisticsPartner",
    entityId: partner._id,
    summary: `Authorized Head Office accessed private document #${idx} (${doc.docType || "DOC"}: ${doc.fileName || "file"})`,
  });

  if (doc.dataBase64) {
    return {
      fileName: doc.fileName || `partner-${partnerId}-doc-${idx}`,
      mimeType: doc.mimeType || "application/octet-stream",
      buffer: Buffer.from(doc.dataBase64, "base64"),
    };
  }
  const dataUriMatch = /^data:([^;]+);base64,(.+)$/i.exec(String(doc.url || ""));
  if (dataUriMatch) {
    return {
      fileName: doc.fileName || `partner-${partnerId}-doc-${idx}`,
      mimeType: dataUriMatch[1],
      buffer: Buffer.from(dataUriMatch[2], "base64"),
    };
  }
  throw httpErr(404, "Document binary content is not stored privately for this entry.");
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

// ============================================================================
// INTERSTATE LOGISTICS PARTNER NETWORK (SINGLE TRACKING REF, NO DOUBLE FEES)
// ============================================================================

async function ensureInterstateEnabled() {
  const s = await getOrInitPlatformSettings();
  if (!s.interstateNetworkEnabled) {
    throw httpErr(403, "Interstate Partner Network is currently disabled by ServicePay Head Office.", "INTERSTATE_NETWORK_DISABLED");
  }
}

async function discoverInterstatePartners({ tenantPartnerId, query = {} }) {
  await ensureInterstateEnabled();
  const filter = {
    partnerId: { $ne: tenantPartnerId },
    status: { $in: ["APPROVED", "ACTIVE"] },
  };
  if (query.state) filter.state = new RegExp(String(query.state).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  if (query.lga) filter.lga = new RegExp(String(query.lga).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");

  // Only expose authorized public business contact info (never private financial or customer data!)
  const list = await LogisticsPartner.find(filter)
    .select("partnerId companyName companyLogoUrl officeAddress state lga coverageAreas supportPhone interstateOptIn")
    .sort({ companyName: 1 })
    .lean();
  return list;
}

async function createInterstateCollaboration({ tenantPartnerId, partnerMember, body = {} }) {
  await ensureInterstateEnabled();
  const destinationPartnerId = String(body.destinationPartnerId || "").trim().toUpperCase();
  if (!destinationPartnerId || destinationPartnerId === tenantPartnerId) {
    throw httpErr(400, "A valid destination logistics partner is required.");
  }
  const destPartner = await LogisticsPartner.findOne({ partnerId: destinationPartnerId, status: { $in: ["APPROVED", "ACTIVE"] } }).lean();
  if (!destPartner) throw httpErr(404, "Destination logistics partner not found or inactive.");

  const order = await PartnerDeliveryOrder.findOne({ _id: body.orderId, partnerId: tenantPartnerId });
  if (!order) throw httpErr(404, "Order not found in your organization.");

  const collab = await PartnerCollaboration.create({
    collaborationRef: makeCode("INT"),
    originPartnerId: tenantPartnerId,
    destinationPartnerId,
    orderId: order._id,
    trackingNumber: order.trackingNumber,
    originState: order.pickupState,
    destinationState: order.destinationState,
    originBranchId: body.originBranchId || order.branchId || null,
    agreedServiceChargeNgn: Math.max(0, Number(body.agreedServiceChargeNgn || 0)),
    status: "REQUESTED",
    chainOfCustody: [
      {
        stage: "COLLABORATION_REQUESTED",
        partnerId: tenantPartnerId,
        actorName: partnerMember.fullName,
        note: `Requested interstate collaboration with ${destPartner.companyName} (Agreed charge: NGN ${Number(body.agreedServiceChargeNgn || 0)})`,
      },
    ],
  });

  await notifyPartner({
    partnerId: destinationPartnerId,
    eventType: "INTERSTATE_REQUEST",
    title: "New Interstate Delivery Collaboration Request",
    message: `Tracking ${order.trackingNumber} (${order.pickupState} -> ${order.destinationState}), agreed charge NGN ${collab.agreedServiceChargeNgn}.`,
    metadata: { collaborationId: collab._id, trackingNumber: order.trackingNumber },
  });

  return collab.toObject();
}

async function respondInterstateCollaboration({ tenantPartnerId, partnerMember, params, body = {} }) {
  await ensureInterstateEnabled();
  const collab = await PartnerCollaboration.findOne({ _id: params.id, destinationPartnerId: tenantPartnerId });
  if (!collab) throw httpErr(404, "Interstate collaboration request not found.");
  if (collab.status !== "REQUESTED") throw httpErr(400, `Cannot respond to collaboration in status ${collab.status}.`);

  const decision = String(body.decision || "").toUpperCase();
  if (!["ACCEPTED", "REJECTED"].includes(decision)) throw httpErr(400, "Decision must be ACCEPTED or REJECTED.");
  collab.status = decision;
  if (body.destinationBranchId) collab.destinationBranchId = body.destinationBranchId;
  if (body.agreedServiceChargeNgn !== undefined) collab.agreedServiceChargeNgn = Math.max(0, Number(body.agreedServiceChargeNgn));
  collab.chainOfCustody.push({
    stage: decision,
    partnerId: tenantPartnerId,
    actorName: partnerMember.fullName,
    note: String(body.note || `Destination partner ${decision.toLowerCase()} request`),
  });
  await collab.save();

  await notifyPartner({
    partnerId: collab.originPartnerId,
    eventType: `INTERSTATE_${decision}`,
    title: `Interstate Request ${decision}`,
    message: `Collaboration ${collab.collaborationRef} (${collab.trackingNumber}) was ${decision.toLowerCase()}.`,
  });
  return collab.toObject();
}

async function recordInterstateHandover({ tenantPartnerId, partnerMember, params, body = {} }) {
  await ensureInterstateEnabled();
  const collab = await PartnerCollaboration.findOne({ _id: params.id, originPartnerId: tenantPartnerId });
  if (!collab) throw httpErr(404, "Interstate collaboration not found.");
  if (collab.status !== "ACCEPTED") throw httpErr(400, "Collaboration must be ACCEPTED before recording handover.");

  collab.status = "HANDED_OVER";
  collab.handoverPhotoUrls = Array.isArray(body.handoverPhotoUrls) ? body.handoverPhotoUrls : [];
  collab.handoverNotes = String(body.notes || "Package handed over for interstate transit").trim();
  collab.chainOfCustody.push({
    stage: "HANDED_OVER",
    partnerId: tenantPartnerId,
    actorName: partnerMember.fullName,
    note: collab.handoverNotes,
  });
  await collab.save();

  await PartnerDeliveryOrder.updateOne({ _id: collab.orderId }, { $set: { status: "IN_TRANSIT" } });
  await PartnerDeliveryStatusHistory.create({
    partnerId: collab.originPartnerId,
    orderId: collab.orderId,
    trackingNumber: collab.trackingNumber,
    fromStatus: "PACKAGE_PICKED_UP",
    toStatus: "IN_TRANSIT",
    actorMemberId: partnerMember._id,
    actorName: partnerMember.fullName,
    actorRole: partnerMember.role,
    notes: `Interstate handover (${collab.collaborationRef}): ${collab.handoverNotes}`,
  });

  return collab.toObject();
}

async function recordInterstateArrival({ tenantPartnerId, partnerMember, params, body = {} }) {
  await ensureInterstateEnabled();
  const collab = await PartnerCollaboration.findOne({ _id: params.id, destinationPartnerId: tenantPartnerId });
  if (!collab) throw httpErr(404, "Interstate collaboration not found.");
  if (!["HANDED_OVER", "ACCEPTED"].includes(collab.status)) throw httpErr(400, "Package must be handed over first.");

  collab.status = "ARRIVED";
  collab.arrivedAt = new Date();
  if (body.destinationRiderId) {
    const rider = await PartnerRider.findOne({ _id: body.destinationRiderId, partnerId: tenantPartnerId }).lean();
    if (!rider) throw httpErr(404, "Destination rider not found in your organization.");
    collab.destinationRiderId = rider._id;
    collab.destinationRiderName = rider.fullName;
  }
  collab.chainOfCustody.push({
    stage: "ARRIVED_AT_DESTINATION_OFFICE",
    partnerId: tenantPartnerId,
    actorName: partnerMember.fullName,
    note: collab.destinationRiderName
      ? `Arrived at destination office & assigned to rider ${collab.destinationRiderName}`
      : "Arrived at destination partner office",
  });
  await collab.save();

  const nextOrderStatus = collab.destinationRiderId ? "OUT_FOR_DELIVERY" : "ARRIVED_AT_DESTINATION_OFFICE";
  await PartnerDeliveryOrder.updateOne({ _id: collab.orderId }, { $set: { status: nextOrderStatus } });
  await PartnerDeliveryStatusHistory.create({
    partnerId: collab.originPartnerId,
    orderId: collab.orderId,
    trackingNumber: collab.trackingNumber,
    fromStatus: "IN_TRANSIT",
    toStatus: nextOrderStatus,
    actorMemberId: partnerMember._id,
    actorName: partnerMember.fullName,
    actorRole: partnerMember.role,
    notes: `Destination partner confirmed arrival (${collab.collaborationRef})`,
  });

  return collab.toObject();
}

async function completeInterstateDelivery({ tenantPartnerId, partnerMember, params, body = {} }) {
  await ensureInterstateEnabled();
  const collab = await PartnerCollaboration.findOne({ _id: params.id, destinationPartnerId: tenantPartnerId });
  if (!collab) throw httpErr(404, "Interstate collaboration not found.");
  if (!["ARRIVED", "HANDED_OVER"].includes(collab.status)) throw httpErr(400, "Collaboration must be ARRIVED or HANDED_OVER before completion.");

  const order = await PartnerDeliveryOrder.findById(collab.orderId);
  if (!order) throw httpErr(404, "Underlying delivery order not found.");
  const originPartner = await LogisticsPartner.findOne({ partnerId: collab.originPartnerId }).lean();

  const pod = body.proofOfDelivery || {};
  const receiverName = String(pod.receiverName || body.receiverName || "").trim();
  if (!receiverName) throw httpErr(400, "receiverName is required in proofOfDelivery.");

  const podDoc = await PartnerProofOfDelivery.create({
    partnerId: collab.originPartnerId,
    orderId: order._id,
    trackingNumber: order.trackingNumber,
    receiverName,
    verificationMethod: pod.otp && hashToken(pod.otp) === order.deliveryOtpHash ? "OTP" : "RECEIVER_CONFIRMATION",
    otpVerified: Boolean(pod.otp && hashToken(pod.otp) === order.deliveryOtpHash),
    notes: `Interstate final delivery by destination partner ${tenantPartnerId} (${collab.collaborationRef})`,
    recordedByName: partnerMember.fullName,
    deliveredAt: new Date(),
  });

  order.status = "DELIVERED";
  order.deliveredAt = new Date();
  await order.save();

  // Single idempotent platform fee deduction on the originating order — NEVER double-charges!
  const billingResult = await chargePlatformFeeOnce({ partner: originPartner, order });

  collab.status = "COMPLETED";
  collab.completedAt = new Date();
  collab.chainOfCustody.push({
    stage: "DELIVERED",
    partnerId: tenantPartnerId,
    actorName: partnerMember.fullName,
    note: `Delivered to ${receiverName}`,
  });
  await collab.save();

  await PartnerDeliveryStatusHistory.create({
    partnerId: collab.originPartnerId,
    orderId: order._id,
    trackingNumber: order.trackingNumber,
    fromStatus: "OUT_FOR_DELIVERY",
    toStatus: "DELIVERED",
    actorMemberId: partnerMember._id,
    actorName: partnerMember.fullName,
    actorRole: partnerMember.role,
    notes: `Interstate delivery completed to ${receiverName} (${collab.collaborationRef})`,
  });

  return { collaboration: collab.toObject(), order: order.toObject(), proofOfDelivery: podDoc.toObject(), billing: billingResult };
}

async function reportInterstateDispute({ tenantPartnerId, partnerMember, params, body = {} }) {
  await ensureInterstateEnabled();
  const collab = await PartnerCollaboration.findOne({
    _id: params.id,
    $or: [{ originPartnerId: tenantPartnerId }, { destinationPartnerId: tenantPartnerId }],
  });
  if (!collab) throw httpErr(404, "Interstate collaboration not found.");
  collab.status = "DISPUTED";
  collab.disputeReason = String(body.reason || "Dispute reported").trim();
  collab.chainOfCustody.push({
    stage: "DISPUTED",
    partnerId: tenantPartnerId,
    actorName: partnerMember.fullName,
    note: collab.disputeReason,
  });
  await collab.save();
  return collab.toObject();
}

module.exports = {
  ALLOWED_TRANSITIONS,
  getOrInitPlatformSettings,
  updatePlatformSettings,
  submitPublicPartnerApplication,
  headOfficeCreatePartner,
  headOfficeUpdatePartnerStatus,
  headOfficeResetPartnerPassword,
  headOfficeForcePasswordChange,
  headOfficeRevokePartnerSessions,
  headOfficeRequestAdditionalInfo,
  headOfficeEditPartnerDetails,
  headOfficeSendPartnerNotification,
  getHeadOfficePendingCount,
  getHeadOfficePartnerFullDetails,
  getHeadOfficePartnerDocument,
  partnerLogin,
  activatePartnerAccount,
  changePartnerPassword,
  requestPartnerPasswordReset,
  completePartnerPasswordReset,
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
  discoverInterstatePartners,
  createInterstateCollaboration,
  respondInterstateCollaboration,
  recordInterstateHandover,
  recordInterstateArrival,
  completeInterstateDelivery,
  reportInterstateDispute,
};
