const crypto = require("crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const User = require("../models/user.model");
const { passwordLoginIdentifier } = require("../services/passwordLoginIdentifier.service");
const { createCustomerRefreshSession, classifyDevice } = require("../services/customerRefreshSession.service");
const AppSettings = require("../models/appSettings.model");
const AccountRestriction = require("../models/accountRestriction.model");
const FintechWatchlist = require("../models/fintechWatchlist.model");
const LoginSecurityEvent = require("../models/loginSecurityEvent.model");
const EduPaySchoolUser = require("../models/edupaySchoolUser.model");
const {
  createInAppNotification,
} = require("../services/inAppNotification.service");
const {
  ensureBusinessPartnerViewAccess,
} = require("../services/businessPartnerAccess.service");

const { v2: cloudinary } = require("cloudinary");


const axios = require("axios");

// ============================================================
// SERVICEPAY_NIN_REGISTRATION_HELPER
// Mandatory identity verification for NEW customer registration.
// This does NOT debit the customer's ServicePay wallet.
// ============================================================

const SERVICEPAY_ONBOARDING_PREMBLY_BASE_URL =
  process.env.PREMBLY_BASE_URL || "https://api.prembly.com";

const SERVICEPAY_ONBOARDING_PREMBLY_SECRET_KEY = process.env.PREMBLY_SECRET_KEY || "";

const servicePayOnboardingPremblyHeaders = () => {
  return {
    "Content-Type": "application/json",
    "x-api-key": SERVICEPAY_ONBOARDING_PREMBLY_SECRET_KEY,
  };
};

const servicePayMaskNin = (value) => {
  const digits = String(value || "").replace(/\D/g, "");

  if (digits.length !== 11) {
    return "";
  }

  return `${digits.slice(0, 3)}*****${digits.slice(-3)}`;
};

const servicePayExtractOnboardingNinData = (payload) => {
  const possibleSources = [
    payload?.data,
    payload?.nin_data,
    payload?.data?.nin_data,
    payload?.response?.data,
    payload?.response?.nin_data,
    payload?.verificationData,
    payload,
  ];

  for (const source of possibleSources) {
    if (!source || typeof source !== "object") continue;

    const firstName =
      source.firstName ||
      source.firstname ||
      source.first_name ||
      source.first ||
      "";

    const middleName =
      source.middleName ||
      source.middlename ||
      source.middle_name ||
      "";

    const lastName =
      source.lastName ||
      source.lastname ||
      source.surname ||
      source.last_name ||
      "";

    const composedName =
      [firstName, middleName, lastName]
        .map((v) => String(v || "").trim())
        .filter(Boolean)
        .join(" ")
        .trim();

    const fullName =
      source.fullName ||
      source.full_name ||
      source.name ||
      composedName;

    if (String(fullName || "").trim()) {
      return {
        fullName: String(fullName).trim(),

        reference:
          source.reference ||
          source.ref ||
          source.transaction_reference ||
          source.verification_reference ||
          payload?.reference ||
          payload?.data?.reference ||
          "",
      };
    }
  }

  return {
    fullName: "",
    reference:
      payload?.reference ||
      payload?.data?.reference ||
      "",
  };
};

const servicePayVerifyRegistrationNin = async (nin) => {
  const cleanNin = String(nin || "").replace(/\D/g, "");

  if (!/^\d{11}$/.test(cleanNin)) {
    const error = new Error(
      "Please enter a valid 11-digit NIN."
    );
    error.code = "INVALID_NIN";
    throw error;
  }

  if (!SERVICEPAY_ONBOARDING_PREMBLY_SECRET_KEY) {
    const error = new Error(
      "NIN verification service is not configured."
    );
    error.code = "NIN_SERVICE_NOT_CONFIGURED";
    throw error;
  }

  let response;
  try {
    response = await axios.post(
      `${SERVICEPAY_ONBOARDING_PREMBLY_BASE_URL}/verification/vnin`,
      {
        number_nin: cleanNin,
      },
      {
        headers: servicePayOnboardingPremblyHeaders(),
        timeout: 45000,
      }
    );
  } catch (error) {
    const providerMessage =
      error?.response?.data?.message ||
      error?.response?.data?.detail ||
      error?.message ||
      "NIN verification request failed.";

    const verificationError = new Error(providerMessage);
    verificationError.code = "NIN_VERIFICATION_FAILED";
    throw verificationError;
  }

  const responseData = response?.data || {};

  const ninData =
    servicePayExtractOnboardingNinData(responseData);

  if (!ninData.fullName) {
    const error = new Error(
      responseData?.message ||
      responseData?.detail ||
      "No valid NIN data returned from provider."
    );

    error.code = "NIN_NOT_VERIFIED";
    throw error;
  }

  return {
    verified: true,
    maskedNin: servicePayMaskNin(cleanNin),
    reference:
      ninData.reference ||
      `NIN-ONBOARD-${Date.now()}`,
  };
};

// ============================================================
// END SERVICEPAY_NIN_REGISTRATION_HELPER
// ============================================================

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const emailService = require("../services/email.service");
const { requestPhoneActivation, verifyPhoneActivation } = require("../services/businessPartnerActivation.service");

const { validateStrongPassword, validateCustomerPasscode, validateCustomerPassword, validateTransactionPin } = require('../utils/passwordPolicy');
const {
  REFERRAL_REWARD_POLICY,
  getReferralProgress,
} = require("../services/referralReward.service");

const generateToken = (userId, authTokenVersion = 0) => {
  if (!process.env.JWT_SECRET) {
    throw new Error(
      "JWT_SECRET is missing from environment variables."
    );
  }

  return jwt.sign(
    {
      id: userId,
      authTokenVersion: Number(authTokenVersion || 0),
      amr: ["pwd"],
      auth_time: Math.floor(Date.now() / 1000),
    },
    process.env.JWT_SECRET,
    {
      expiresIn: "7d",
    }
  );
};

/*
 * Referral codes are public identifiers. Keep their accepted shape narrow so
 * query strings cannot be used to smuggle arbitrary values into lookups.
 * Codes generated by older releases are still accepted when they already
 * follow the same simple, case-insensitive format.
 */
const normalizeReferralCode = (value) => {
  if (typeof value !== "string") {
    return "";
  }

  const normalized = value
    .normalize("NFKC")
    .trim()
    .toUpperCase();

  if (
    !normalized ||
    normalized.length > 64 ||
    !/^[A-Z0-9][A-Z0-9_-]*$/.test(normalized)
  ) {
    return "";
  }

  return normalized;
};

const firstNameFromFullName = (fullName) => {
  const firstName = String(fullName || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean)[0];

  return firstName || "";
};

const buildReferralCode = (fullName) => {
  const rawName = String(fullName || "USER")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase();
  const prefix = rawName.substring(0, 4).padEnd(4, "X");
  const random = crypto.randomBytes(5).toString("hex").toUpperCase();

  return `SP-${prefix}-${random}`;
};

const findEligibleReferrer = async (value) => {
  const referralCode = normalizeReferralCode(value);

  if (!referralCode) {
    return null;
  }

  const settings = await AppSettings.findOne({
    key: "GLOBAL_SETTINGS",
  })
    .select("registration.allowReferralCode")
    .lean();

  if (settings?.registration?.allowReferralCode === false) {
    return null;
  }

  return User.findOne({
    referralCode,
    role: "CUSTOMER",
    status: "ACTIVE",
    isDeleted: { $ne: true },
    activationPending: { $ne: true },
  })
    .select("_id fullName referralCode")
    .lean();
};

const isReferralCodeCollision = (error) => {
  if (error?.code !== 11000) {
    return false;
  }

  if (error?.keyPattern?.referralCode || error?.keyValue?.referralCode) {
    return true;
  }

  return String(error?.message || "")
    .toLowerCase()
    .includes("referralcode");
};

const createCustomerWithUniqueReferralCode = async (
  customerData,
  fullName,
  session = null
) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const referralCode = buildReferralCode(fullName);
    // MongoDB aborts a transaction after a duplicate-key write; never issue
    // a second insert in the same transaction after a referral collision.
    if (session && await User.exists({ referralCode }).session(session)) {
      continue;
    }
    try {
      const created = await User.create([{
        ...customerData,
        referralCode,
      }], session ? { session } : undefined);
      return created[0];
    } catch (error) {
      /*
       * The unique index is the final authority under concurrent
       * registrations. Retry only a referral-code collision; phone/email
       * duplicate errors must retain their normal failure behavior.
       */
      if (isReferralCodeCollision(error)) {
        if (session) {
          const collision = new Error("Unable to reserve a unique referral code in this registration transaction.");
          collision.statusCode = 503;
          throw collision;
        }
        continue;
      }

      throw error;
    }
  }

  throw new Error("Unable to generate a unique referral code.");
};

exports.normalizeReferralCode = normalizeReferralCode;

const recordLoginSecurityEvent = async (req, {
  user = null,
  identifier = "",
  outcome,
}) => {
  try {
    const normalizedIdentifier = String(identifier || "").trim().toLowerCase();
    const failures = outcome === "FAILED" ? await LoginSecurityEvent.countDocuments({
      identifier: normalizedIdentifier, outcome: "FAILED",
      createdAt: { $gte: new Date(Date.now() - 15 * 60 * 1000) },
    }) : 0;
    await LoginSecurityEvent.create({
      user: user?._id || null,
      identifier: normalizedIdentifier,
      outcome,
      eventType: outcome === "FAILED" ? "LOGIN_FAILED" : outcome === "REVOKED" ? "SESSION_REVOKED" : "LOGIN_SUCCESS",
      severity: outcome === "FAILED" && failures >= 4 ? "HIGH" : outcome === "FAILED" ? "MEDIUM" : outcome === "REVOKED" ? "MEDIUM" : "LOW",
      ipAddress: String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim(),
      userAgent: String(req.headers["user-agent"] || "").slice(0, 1000),
      // Successful authentication is informational and needs no investigation.
      // Failed and revoked sessions remain actionable by default.
      workflowStatus: outcome === "SUCCESS" ? "RESOLVED" : "OPEN",
    });
    if (user?.role === "CUSTOMER" && outcome === "FAILED") {
      const elevated = failures >= 4;
      await createInAppNotification({
        userId: user._id, type: "SECURITY", category: "SECURITY", action: "SECURITY",
        title: elevated ? "Repeated sign-in attempts" : "Unsuccessful sign-in attempt",
        message: elevated ? "Several attempts to sign in to your account failed. Review your security activity if this was not you."
          : "A sign-in attempt did not complete. If this was not you, review your security activity.",
        dedupeKey: `security:${user._id}:login:${elevated ? "repeated" : "failed"}:${Math.floor(Date.now() / 900000)}`,
      });
    }
  } catch (error) {
    console.error("LOGIN SECURITY EVENT ERROR:", error.message);
  }
};

const loginIsRestricted = exports.loginIsRestricted = async (user) => {
  if (user.role === "CUSTOMER" && user.customerLoginLockedUntil > new Date()) return true;
  const identifiers = [
    String(user._id || "").toLowerCase(),
    String(user.phone || "").trim().toLowerCase(),
    String(user.email || "").trim().toLowerCase(),
  ].filter(Boolean);
  const active = {
    status: "ACTIVE",
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  };
  const [restriction, blacklist] = await Promise.all([
    AccountRestriction.findOne({
      ...active,
      user: user._id,
      type: { $in: ["FULL_FREEZE", "BLOCK_LOGIN"] },
    }).lean(),
    FintechWatchlist.findOne({
      status: "BLACKLISTED",
      identifierValue: { $in: identifiers },
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
    }).lean(),
  ]);
  return Boolean(restriction || blacklist);
};

const formatUser = exports.formatUser = (user) => {
  return {
    id: user._id,
    _id: user._id,

    fullName: user.fullName,
    phone: user.phone,
    email: user.email,

    role: user.role,
    status: user.status,

    zone: user.zone,
    state: user.state,
    lga: user.lga,
    address: user.address || "",
      dateOfBirth: user.dateOfBirth || null,
      gender: user.gender || "",

    zonalManagerId:
      user.zonalManagerId,

    stateManagerId:
      user.stateManagerId,

    agentId:
      user.agentId,

    walletBalance: Number(
      user.walletBalance || 0
    ),

    commissionBalance: Number(
      user.commissionBalance || 0
    ),

    totalEarnings: Number(
      user.totalEarnings || 0
    ),

    totalTransactions: Number(
      user.totalTransactions || 0
    ),

    kycVerified:
      user.kycVerified === true,

    transactionPinSet:
      user.transactionPinSet === true,

    profilePhotoUrl:
      user.profilePhotoUrl || "",

    virtualAccount:
      user.virtualAccount || null,

    /*
     * Delivery Rider information.
     */
    riderId:
      user.riderId || null,

    riderState:
      user.riderState ||
      user.state ||
      null,

    riderLga:
      user.riderLga ||
      user.lga ||
      null,

    riderAddress:
      user.riderAddress || null,

    vehicleType:
      user.vehicleType || null,

    plateNumber:
      user.plateNumber || null,

    availabilityStatus:
      user.availabilityStatus ||
      "OFFLINE",

    riderVerificationStatus:
      user.riderVerificationStatus ||
      "NOT_SUBMITTED",

    riderVerificationNote:
      user.riderVerificationNote ||
      null,

    riderVerifiedAt:
      user.riderVerifiedAt ||
      null,

    riderJoinedAt:
      user.riderJoinedAt ||
      null,

    riderLastOnlineAt:
      user.riderLastOnlineAt ||
      null,

    riderEmergencyContactName:
      user.riderEmergencyContactName ||
      null,

    riderEmergencyContactPhone:
      user.riderEmergencyContactPhone ||
      null,

    totalRiderEarnings: Number(
      user.totalRiderEarnings || 0
    ),

    pendingRiderSettlement: Number(
      user.pendingRiderSettlement || 0
    ),

    settledRiderEarnings: Number(
      user.settledRiderEarnings || 0
    ),

    totalAssignedDeliveries: Number(
      user.totalAssignedDeliveries || 0
    ),

    totalAcceptedDeliveries: Number(
      user.totalAcceptedDeliveries || 0
    ),

    totalCompletedDeliveries: Number(
      user.totalCompletedDeliveries || 0
    ),

    totalRejectedDeliveries: Number(
      user.totalRejectedDeliveries || 0
    ),

    riderRating: Number(
      user.riderRating || 0
    ),

    riderRatingCount: Number(
      user.riderRatingCount || 0
    ),

    riderCurrentLocation:
      user.riderCurrentLocation ||
      null,

    /*
     * Staff information.
     */
    isStaff:
      user.isStaff === true,

    staffId:
      user.staffId || null,

    department:
      user.department || null,
    branchId: user.branchId || null,
    branch: user.branchId && typeof user.branchId === "object" && user.branchId.status
      ? { id: user.branchId._id || user.branchId.id, code: user.branchId.code, name: user.branchId.name, status: user.branchId.status, assignedModules: user.branchId.assignedModules || [] }
      : null,
    jobTitle: user.jobTitle || "",
    onboardingSource: user.onboardingSource || "",
    createdByStaffId: user.createdByStaffId || null,
    branchManagerPermissions: user.role === "BRANCH_MANAGER"
      ? (user.branchManagerPermissions || [])
      : [],

    mustChangePassword:
      user.mustChangePassword === true,

    lastStaffLoginAt:
      user.lastStaffLoginAt || null,

    staffRole:
      user.staffRoleId &&
      typeof user.staffRoleId ===
        "object" &&
      user.staffRoleId.name
        ? {
            id:
              user.staffRoleId._id ||
              user.staffRoleId.id,

            name:
              user.staffRoleId.name,

            displayName:
              user.staffRoleId
                .displayName,

            department:
              user.staffRoleId
                .department,

            permissions:
              Array.isArray(
                user.staffRoleId
                  .permissions
              )
                ? user.staffRoleId
                    .permissions
                : [],

            status:
              user.staffRoleId.status,
          }
        : null,

    permissions:
      user.staffRoleId &&
      typeof user.staffRoleId ===
        "object" &&
      Array.isArray(
        user.staffRoleId.permissions
      )
        ? user.staffRoleId
            .permissions
        : [],
    executiveId: user.role === "SVP" ? user.executiveId || null : undefined,
    executiveTitle: user.role === "SVP" ? user.executiveTitle || "" : undefined,
    svpPermissions: user.role === "SVP" ? user.svpPermissions || [] : undefined,
    svpScope: user.role === "SVP" ? user.svpScope || null : undefined,

    createdAt:
      user.createdAt,

    updatedAt:
      user.updatedAt,
  };
};

const activeEduPaySchoolMemberships = async (userId) => {
  const memberships = await EduPaySchoolUser.find({
    user: userId,
    status: "ACTIVE",
  })
    .sort({ createdAt: 1 })
    .populate({
      path: "school",
      match: { status: "APPROVED", active: true },
      select: "_id name status active",
    });

  return memberships
    .filter((membership) => membership.school)
    .map((membership) => ({
      schoolId: String(membership.school._id),
      role: membership.role,
      status: membership.status,
      schoolStatus: membership.school.status,
      schoolName: membership.school.name,
    }));
};

exports.registerUser = async (
  req,
  res
) => {
  if (req.body.role && String(req.body.role).toUpperCase() !== "CUSTOMER") {
    return res.status(403).json({
      success: false,
      message: "Privileged accounts require authorized staff administration.",
      code: "PRIVILEGED_REGISTRATION_FORBIDDEN",
    });
  }

  // SERVICEPAY_SECURE_REGISTRATION_POLICY
  // Applied only when creating a NEW account.
  // Existing customers are unaffected.
  {
    const passcodeRegistration = req.body.registrationMode === "PASSCODE_V1" ||
      Object.prototype.hasOwnProperty.call(req.body, "confirmPassword") ||
      validateCustomerPasscode(req.body.password).valid;
    const passwordCheck = passcodeRegistration
      ? validateCustomerPasscode(req.body.password)
      : validateStrongPassword(req.body.password);

    if (!passwordCheck.valid) {
      return res.status(400).json({
        success: false,
        message: passwordCheck.message,
        code: passcodeRegistration ? 'INVALID_PASSCODE' : 'WEAK_PASSWORD',
      });
    }

    if (passcodeRegistration) {
      if (req.body.confirmPassword !== req.body.password) {
        return res.status(400).json({ success: false, code: "PASSCODE_MISMATCH",
          message: "Passcodes do not match." });
      }
      if (["fullName", "phone", "email", "state", "lga"].some(
        key => typeof req.body[key] !== "string" || !req.body[key].trim()
      )) {
        return res.status(400).json({ success: false, code: "REGISTRATION_DETAILS_REQUIRED",
          message: "Full name, phone number, email, state and LGA are required." });
      }
    }

    const registrationPin = req.body.transactionPin ||
      req.body.transactionPIN || req.body.pin;
    const registrationPinConfirmation = req.body.confirmTransactionPin ||
      req.body.confirmPin;

    if (registrationPin !== undefined &&
        registrationPin !== null &&
        String(registrationPin).trim() !== '') {

      const pinCheck = validateTransactionPin(registrationPin);

      if (!pinCheck.valid) {
        return res.status(400).json({
          success: false,
          message: pinCheck.message,
          code: 'INVALID_TRANSACTION_PIN',
        });
      }

      if (registrationPinConfirmation === undefined ||
          String(registrationPinConfirmation).trim() !== String(registrationPin).trim()) {
        return res.status(400).json({
          success: false,
          message: "Transaction PINs do not match.",
          code: "TRANSACTION_PIN_MISMATCH",
        });
      }
    }

    if (req.body.acceptTerms !== true) {
      return res.status(400).json({
        success: false,
        message: 'You must accept the Terms and Privacy Policy.',
        code: 'TERMS_REQUIRED',
      });
    }
  }

  let registrationSession = null;
  let registrationParent = null;
  try {
    const {
      fullName,
      phone,
      email,
      password,
      zone,
      state,
      lga,
      zonalManagerId,
      stateManagerId,
      agentId,
      dateOfBirth,
      gender,
      referralCode,
    } = req.body;

    const cleanFullName = String(
      fullName || ""
    ).trim();

    const cleanPhone = require("../services/nigerianMsisdn.service")
      .normalizeNigerianMsisdn(String(phone || ""));

    const cleanEmail = String(
      email || ""
    )
      .trim()
      .toLowerCase();

    const cleanPassword = String(
      password || ""
    );

    if (
      !cleanFullName ||
      !cleanPhone ||
      !cleanPassword
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Full name, phone number and password are required.",
      });
    }

    if (!cleanPhone) {
      return res.status(400).json({
        success: false,
        message:
          "Enter a valid phone number.",
      });
    }

    if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid email address.",
      });
    }
    if (cleanPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message:
          "Password must contain at least 6 characters.",
      });
    }

    const duplicateConditions = [
      passwordLoginIdentifier(cleanPhone).filter,
    ];

    if (cleanEmail) {
      duplicateConditions.push({
        email: cleanEmail,
      });
    }

    const existingUser =
      await User.findOne({
        $or: duplicateConditions,
      });

    if (existingUser) {
      return res.status(400).json({
        success: false,
        message:
          "An account already exists with this phone number or email.",
      });
    }

    /*
     * Referral attribution is deliberately resolved before User.create but
     * is written only as part of that create. Invalid or ineligible codes are
     * ignored so they can never prevent an otherwise valid registration.
     */
    const eligibleReferrer = await findEligibleReferrer(referralCode);
    const referralAttribution = eligibleReferrer
      ? {
          referredBy: eligibleReferrer._id,
          referralCapturedAt: new Date(),
        }
      : {};

    
    // ========================================================

  // ============================================================
  // NIN/BVN is optional at onboarding and remains unverified if supplied.
  // Persist masked metadata only, never raw identity numbers or fabricated
  // verification results. External verification remains a separate workflow.
  // ============================================================

  let identityMetadata;
  try {
    identityMetadata = require("../services/registrationIdentity").registrationIdentity(req.body);
  } catch (error) {
    return res.status(400).json({
      success: false,
      message: error.message,
      code: error.code,
    });
  }

  
    const servicePayRegistrationPin = String(
      req.body?.transactionPin ||
      req.body?.transactionPIN ||
      req.body?.pin ||
      ""
    ).trim();

    if (servicePayRegistrationPin && !/^\d{4}$/.test(servicePayRegistrationPin)) {
      return res.status(400).json({
        success: false,
        message: "Transaction PIN must be exactly 4 digits.",
      });
    }

  const suppliedHierarchyIds = [zonalManagerId, stateManagerId, agentId]
    .map((value) => String(value || "").trim())
    .filter(Boolean);
  if (suppliedHierarchyIds.length) {
    if (!mongoose.Types.ObjectId.isValid(agentId)) {
      return res.status(400).json({
        success: false,
        message: "A valid active Aggregator is required for hierarchy assignment.",
      });
    }
    registrationSession = await mongoose.startSession();
    await registrationSession.startTransaction();
    registrationParent = await User.findOneAndUpdate(
      { _id: agentId, role: "AGENT", status: "ACTIVE", isDeleted: { $ne: true } },
      { $inc: { hierarchyVersion: 1 } },
      { session: registrationSession, new: true }
    ).lean();
    if (!registrationParent || !registrationParent.zone || !registrationParent.state ||
        !registrationParent.zonalManagerId || !registrationParent.stateManagerId ||
        (zonalManagerId && String(zonalManagerId) !== String(registrationParent.zonalManagerId)) ||
        (stateManagerId && String(stateManagerId) !== String(registrationParent.stateManagerId))) {
      const conflict = new Error("The supplied hierarchy parent is stale or outside its active lineage.");
      conflict.statusCode = 409;
      throw conflict;
    }
  }
  const user = await createCustomerWithUniqueReferralCode({
      
      ...identityMetadata,

fullName: cleanFullName,
      phone: cleanPhone,
      email:
        cleanEmail || undefined,
      password: cleanPassword,

      /*
       * Only CUSTOMER accounts can register
       * through the public ServicePay app.
       */
      
    dateOfBirth:
      dateOfBirth && !Number.isNaN(Date.parse(String(dateOfBirth)))
        ? new Date(String(dateOfBirth))
        : undefined,

    gender:
      ["MALE", "FEMALE", "OTHER"].includes(
        String(gender || "").trim().toUpperCase()
      )
        ? String(gender).trim().toUpperCase()
        : "",
    role: "CUSTOMER",
      status: "ACTIVE",
      walletBalance: 0,
      commissionBalance: 0,
      totalEarnings: 0,
      totalTransactions: 0,
      transactionPin: servicePayRegistrationPin || undefined,

      zone:
        registrationParent?.zone ||
        String(zone || "").trim() ||
        undefined,

      state:
        registrationParent?.state ||
        String(state || "").trim() ||
        undefined,

      lga:
        String(lga || "").trim() ||
        undefined,

      zonalManagerId:
        registrationParent?.zonalManagerId ||
        zonalManagerId || undefined,

      stateManagerId:
        registrationParent?.stateManagerId ||
        stateManagerId || undefined,

      agentId:
        registrationParent?._id ||
        agentId || undefined,
      ...referralAttribution,
    }, cleanFullName, registrationSession);
    if (registrationSession) {
      await registrationSession.commitTransaction();
      await registrationSession.endSession();
      registrationSession = null;
    }

    // Record explicit virtual account consent if customer checked it during registration
    const explicitVaConsent =
      req.body?.virtualAccountConsentAccepted === true ||
      req.body?.acceptVirtualAccountConsent === true;
    if (explicitVaConsent) {
      try {
        const consentNow = new Date();
        await User.updateOne(
          { _id: user._id },
          {
            $set: {
              "virtualAccount.consentRecordedAt": consentNow,
              virtualAccountConsent: {
                accepted: true,
                acceptedAt: consentNow,
                source: "REGISTRATION",
                version: "v1",
              },
            },
          }
        );
      } catch (_) {}
    }

    // Queue asynchronous dual virtual account provisioning (Paystack Wema Bank + SecureWaveNG)
    // without delaying customer registration, login, or dashboard loading.
    try {
      const dualProvisioning = require("../services/dualVirtualAccountProvisioning.service");
      dualProvisioning.queueDualProvisioningForCustomer(user._id, {
        source: "REGISTRATION",
      });
    } catch (_) {
      // Never block customer registration if background queueing fails.
    }

    return res.status(201).json({
      success: true,
      message:
        "Account created successfully.",
      token: generateToken(user._id, user.authTokenVersion),
      user: formatUser(user),
    });
  } catch (error) {
    if (registrationSession) {
      try { await registrationSession.abortTransaction(); } catch (_) {}
      await registrationSession.endSession();
      registrationSession = null;
    }
    console.error(
      "Register error:",
      error
    );

    if (error?.code === 11000) {
      return res.status(400).json({
        success: false,
        message:
          "An account already exists with this phone number or email.",
      });
    }

    if (
      error?.name ===
      "ValidationError"
    ) {
      const validationMessage =
        Object.values(
          error.errors || {}
        )
          .map(
            (item) =>
              item.message
          )
          .join(", ");

      return res.status(400).json({
        success: false,
        message:
          validationMessage ||
          "Invalid registration information.",
      });
    }

    if (error?.statusCode) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }

    return res.status(500).json({
      success: false,
      message:
        "Unable to create account.",
      error: error.message,
    });
  }
};

exports.loginUser = async (
  req,
  res
) => {
  try {
    const {
      phone,
      email,
      identifier,
      password,
    } = req.body || {};

    const loginValue =
      email ||
      phone ||
      identifier;

    if (
      typeof loginValue !== "string" ||
      typeof password !== "string" ||
      !loginValue.trim() ||
      !password
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Email or phone number and password are required.",
      });
    }

    const identity = passwordLoginIdentifier(loginValue);
    const cleanLoginValue = identity?.auditIdentifier || loginValue.trim().slice(0, 254);

    /*
     * Password uses select:false in user.model.js.
     * We must explicitly request it with +password.
     */
    const matches = identity ? await User.find(identity.filter)
      .select("+password +authTokenVersion +customerLoginLockedUntil +customerEmailFactorEnabled")
      .limit(2) : [];
    const user = matches.length === 1 ? matches[0] : null;

    if (!user) {
      await recordLoginSecurityEvent(req, {
        identifier: cleanLoginValue,
        outcome: "FAILED",
      });
      return res.status(401).json({
        success: false,
        message:
          "Incorrect email, phone number or password.",
      });
    }

    const userStatus = String(
      user.status || "ACTIVE"
    )
      .trim()
      .toUpperCase();

    if (user.activationPending === true || userStatus === "PENDING") {
      await recordLoginSecurityEvent(req, {
        user,
        identifier: cleanLoginValue,
        outcome: "FAILED",
      });
      return res.status(403).json({
        success: false,
        code: "ACTIVATION_REQUIRED",
        message: "Account activation is required before login.",
      });
    }

    if (
      userStatus !== "ACTIVE"
    ) {
      await recordLoginSecurityEvent(req, {
        user,
        identifier: cleanLoginValue,
        outcome: "FAILED",
      });
      return res.status(403).json({
        success: false,
        message:
          "This account is not active.",
      });
    }

    const savedPassword =
      typeof user.password ===
      "string"
        ? user.password
        : "";

    if (!savedPassword) {
      return res.status(401).json({
        success: false,
        message:
          "Incorrect email, phone number or password.",
      });
    }

    const passwordIsHashed =
      savedPassword.startsWith(
        "$2a$"
      ) ||
      savedPassword.startsWith(
        "$2b$"
      ) ||
      savedPassword.startsWith(
        "$2y$"
      );

    let passwordIsCorrect = false;

    if (passwordIsHashed) {
      passwordIsCorrect =
        await user.comparePassword(
          String(password)
        );
    } else {
      /*
       * This supports older accounts whose
       * passwords were saved before bcrypt.
       */
      passwordIsCorrect =
        String(password) ===
        savedPassword;

      if (passwordIsCorrect) {
        user.password =
          String(password);
        user.passwordChangedAt = new Date();

        /*
         * user.model.js will hash it
         * automatically before saving.
         */
        
        await user.save();

        console.log(
          `Password migrated to bcrypt for ${
            user.email ||
            user.phone
          }`
        );
      }
    }

    if (!passwordIsCorrect) {
      await recordLoginSecurityEvent(req, {
        user,
        identifier: cleanLoginValue,
        outcome: "FAILED",
      });
      return res.status(401).json({
        success: false,
        message:
          "Incorrect email, phone number or password.",
      });
    }

    if (
      String(user.role || "")
        .trim()
        .toUpperCase()
        .replace(/[\s-]+/g, "_") === "BUSINESS_PARTNER"
    ) {
      const businessPartnerProfile =
        await ensureBusinessPartnerViewAccess(user);
      if (!businessPartnerProfile) {
        await recordLoginSecurityEvent(req, {
          user,
          identifier: cleanLoginValue,
          outcome: "FAILED",
        });
        return res.status(403).json({
          success: false,
          message:
            "This Business Partner account is unavailable or inactive.",
        });
      }
    }

    /*
     * Load the assigned staff role only for internal staff accounts.
     * Existing customer and network-manager logins remain unchanged.
     */
    if (
      String(user.role || "")
        .trim()
        .toUpperCase() === "STAFF" &&
      user.isStaff === true
    ) {
      await user.populate({
        path: "staffRoleId",
        select:
          "name displayName department permissions status",
      });

      if (
        !user.staffRoleId ||
        user.staffRoleId.status !== "ACTIVE"
      ) {
        return res.status(403).json({
          success: false,
          message:
            "Your assigned staff role is unavailable or inactive.",
        });
      }

      user.lastStaffLoginAt = new Date();

      await user.save({
        validateBeforeSave: false,
      });
    }

    // Protected Head Office controls require an active, explicitly assigned
    // role. Return its permissions at login so the Admin UI matches the
    // server's authorization decision; an inactive role grants nothing.
    if (String(user.role || "").trim().toUpperCase() === "HEAD_OFFICE" &&
        user.staffRoleId) {
      await user.populate({
        path: "staffRoleId",
        match: { status: "ACTIVE" },
        select: "name displayName department permissions status",
      });
    }

    if (await loginIsRestricted(user)) {
      await recordLoginSecurityEvent(req, {
        user,
        identifier: cleanLoginValue,
        outcome: "FAILED",
      });
      return res.status(403).json({
        success: false,
        message: "This account is restricted from signing in. Contact ServicePay support.",
      });
    }

    if (user.role === "CUSTOMER" && user.customerEmailFactorEnabled === true) {
      const factor = require("../services/customerEmailFactor.service");
      const challenge = await factor.start(user._id, "SIGN_IN", {
        restricted: loginIsRestricted, expectedVersion: Number(user.authTokenVersion || 0),
      });
      res.set("Cache-Control", "no-store");
      return res.status(428).json({ success: false, code: "LOGIN_EMAIL_OTP_REQUIRED",
        message: "Enter the code sent to your verified email to sign in. Update ServicePay if no code entry screen appears.",
        ...challenge });
    }

    // Independent reads/writes after all eligibility checks: do not bypass
    // audit persistence or tenant membership validation to shorten login.
    const [, session, schoolMemberships] = await Promise.all([
      recordLoginSecurityEvent(req, {
        user, identifier: cleanLoginValue, outcome: "SUCCESS",
      }),
      createCustomerRefreshSession({ restricted: loginIsRestricted })
        .issuePair(user, { deviceLabel: classifyDevice(req.headers["user-agent"]) }),
      activeEduPaySchoolMemberships(user._id),
    ]);
    const schoolMembership =
      schoolMemberships.length === 1 ? schoolMemberships[0] : null;
    return res.status(200).json({
      success: true,
      message:
        "Login successful.",
      token: session?.token ?? generateToken(user._id, user.authTokenVersion),
      ...(session ? { refreshToken: session.refreshToken } : {}),
      user: formatUser(user),
      schoolMembership,
      schoolMemberships,
    });
  } catch (error) {
    if (String(error.code || "").startsWith("LOGIN_EMAIL_") || error.code === "LOGIN_VERIFIED_EMAIL_REQUIRED") {
      res.set("Cache-Control", "no-store");
      return res.status(error.statusCode || 503).json({ success: false, code: error.code, message: error.message });
    }
    console.error(
      "Login error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to sign in at the moment.",
      error: error.message,
    });
  }
};

exports.verifyCustomerEmailSignIn = async (req, res) => {
  const factor = require("../services/customerEmailFactor.service");
  res.set("Cache-Control", "no-store");
  try {
    const { user } = await factor.verify(req.body?.challenge, req.body?.code, ["SIGN_IN"],
      { restricted: loginIsRestricted });
    const [session, schoolMemberships] = await Promise.all([
      createCustomerRefreshSession({ restricted: loginIsRestricted }).issuePair(user, {
        emailOtp: true, deviceLabel: classifyDevice(req.headers["user-agent"]),
      }),
      activeEduPaySchoolMemberships(user._id),
    ]);
    await recordLoginSecurityEvent(req, { user, identifier: String(user._id), outcome: "SUCCESS" });
    return res.json({ success: true, ...session, user: formatUser(user), schoolMemberships,
      schoolMembership: schoolMemberships.length === 1 ? schoolMemberships[0] : null });
  } catch (error) {
    return res.status(error.statusCode || 503).json({ success: false,
      code: error.code || "LOGIN_EMAIL_UNAVAILABLE",
      message: error.statusCode ? error.message : "Email verification is temporarily unavailable." });
  }
};

exports.refreshCustomerSession = async (req, res) => {
  try {
    const result = await createCustomerRefreshSession({ restricted: loginIsRestricted })
      .refresh(req.body?.refreshToken);
    res.set("Cache-Control", "no-store");
    return res.json({ success: true, ...result });
  } catch (error) {
    return res.status(error.statusCode || 503).json({
      success: false,
      message: error.statusCode ? "Please sign in again." : "Session refresh is temporarily unavailable.",
    });
  }
};

exports.revokeCustomerRefreshSession = async (req, res) => {
  try {
    await createCustomerRefreshSession().revoke(req.body?.refreshToken);
    res.set("Cache-Control", "no-store");
    return res.json({ success: true });
  } catch (error) {
    return res.status(error.statusCode || 503).json({
      success: false, message: "Unable to revoke this session.",
    });
  }
};

exports.getProfile = async (
  req,
  res
) => {
  try {
    const userId =
      req.user?._id ||
      req.user?.id ||
      req.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message:
          "Authentication is required.",
      });
    }

    // Customer protect middleware already loaded and validated this exact
    // document (status and token version). Reuse it, never a client profile.
    const user =
      typeof User === "function" && req.user instanceof User &&
      req.user.role === "CUSTOMER" && String(req.user._id) === String(userId)
        ? req.user
        : await User.findById(userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message:
          "User account not found.",
      });
    }

    if (String(user.role || "").trim().toUpperCase() === "HEAD_OFFICE" &&
        user.staffRoleId) {
      await user.populate({
        path: "staffRoleId",
        match: { status: "ACTIVE" },
        select: "name displayName department permissions status",
      });
    }

    const schoolMemberships = await activeEduPaySchoolMemberships(user._id);
    const schoolMembership =
      schoolMemberships.length === 1 ? schoolMemberships[0] : null;
    return res.status(200).json({
      success: true,
      message:
        "Profile fetched successfully.",
      user: formatUser(user),
      schoolMembership,
      schoolMemberships,
      data: {
        user: formatUser(user),
        schoolMembership,
        schoolMemberships,
      },
    });
  } catch (error) {
    console.error(
      "Get profile error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to fetch your profile.",
    });
  }
};

exports.updateProfile = async (
  req,
  res
) => {
  if (req.user?.role === "CUSTOMER") {
    return require("./customerProfile.controller").updateSelf(req, res);
  }
  try {
    const userId =
      req.user?._id ||
      req.user?.id ||
      req.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message:
          "Authentication is required.",
      });
    }

    const {
      fullName,
      phone,
      email,
      state,
      lga,
      zone,
    } = req.body;

    const user =
      await User.findById(userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message:
          "User account not found.",
      });
    }

    const cleanFullName =
      fullName === undefined
        ? user.fullName
        : String(
            fullName
          ).trim();

    const cleanPhone =
      phone === undefined
        ? user.phone
        : String(phone).trim();

    const cleanEmail =
      email === undefined
        ? String(
            user.email || ""
          )
        : String(email)
            .trim()
            .toLowerCase();

    if (!cleanFullName) {
      return res.status(400).json({
        success: false,
        message:
          "Full name is required.",
      });
    }

    if (
      !cleanPhone ||
      cleanPhone.length < 10
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Enter a valid phone number.",
      });
    }

    const duplicateConditions = [
      {
        phone: cleanPhone,
        _id: {
          $ne: userId,
        },
      },
    ];

    if (cleanEmail) {
      duplicateConditions.push({
        email: cleanEmail,
        _id: {
          $ne: userId,
        },
      });
    }

    const existingUser =
      await User.findOne({
        $or: duplicateConditions,
      });

    if (existingUser) {
      return res.status(400).json({
        success: false,
        message:
          "Another account already uses this phone number or email.",
      });
    }

    user.fullName =
      cleanFullName;

    user.phone =
      cleanPhone;

    user.email =
      cleanEmail || undefined;

    if (state !== undefined) {
      user.state =
        String(
          state || ""
        ).trim() || undefined;
    }

    if (lga !== undefined) {
      user.lga =
        String(
          lga || ""
        ).trim() || undefined;
    }

    if (zone !== undefined) {
      user.zone =
        String(
          zone || ""
        ).trim() || undefined;
    }

    await user.save();

    return res.status(200).json({
      success: true,
      message:
        "Profile updated successfully.",
      user: formatUser(user),
      data: {
        user: formatUser(user),
      },
    });
  } catch (error) {
    console.error(
      "Update profile error:",
      error
    );

    if (error?.code === 11000) {
      return res.status(400).json({
        success: false,
        message:
          "Another account already uses this phone number or email.",
      });
    }

    if (
      error?.name ===
      "ValidationError"
    ) {
      const message =
        Object.values(
          error.errors || {}
        )
          .map(
            (item) =>
              item.message
          )
          .join(", ");

      return res.status(400).json({
        success: false,
        message:
          message ||
          "Invalid profile information.",
      });
    }

    return res.status(500).json({
      success: false,
      message:
        "Unable to update your profile.",
    });
  }
};

exports.changePassword = async (
  req,
  res
) => {
  try {
    const userId =
      req.user?._id ||
      req.user?.id ||
      req.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message:
          "Authentication is required.",
      });
    }

    const {
      currentPassword,
      newPassword,
      confirmPassword,
    } = req.body;

    if (
      !currentPassword ||
      !newPassword ||
      !confirmPassword
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Current password, new password and confirmation are required.",
      });
    }

    const passwordCheck = (req.user?.role === "CUSTOMER"
      ? validateCustomerPassword : validateStrongPassword)(newPassword);
    if (!passwordCheck.valid) {
      return res.status(400).json({
        success: false,
        code: "WEAK_PASSWORD",
        message: passwordCheck.message,
      });
    }

    if (
      String(newPassword) !==
      String(confirmPassword)
    ) {
      return res.status(400).json({
        success: false,
        message:
          "New password and confirmation do not match.",
      });
    }

    if (
      String(currentPassword) ===
      String(newPassword)
    ) {
      return res.status(400).json({
        success: false,
        message:
          "New password must be different from the current password.",
      });
    }

    const user =
      await User.findById(
        userId
      ).select("+password +authTokenVersion");

    if (!user) {
      return res.status(404).json({
        success: false,
        message:
          "User account not found.",
      });
    }

    const savedPassword =
      typeof user.password ===
      "string"
        ? user.password
        : "";

    if (!savedPassword) {
      return res.status(401).json({
        success: false,
        message:
          "Current password is incorrect.",
      });
    }

    const passwordIsHashed =
      savedPassword.startsWith(
        "$2a$"
      ) ||
      savedPassword.startsWith(
        "$2b$"
      ) ||
      savedPassword.startsWith(
        "$2y$"
      );

    let passwordIsCorrect = false;

    if (passwordIsHashed) {
      passwordIsCorrect =
        await user.comparePassword(
          String(
            currentPassword
          )
        );
    } else {
      passwordIsCorrect =
        String(
          currentPassword
        ) === savedPassword;
    }

    if (!passwordIsCorrect) {
      return res.status(401).json({
        success: false,
        message:
          "Current password is incorrect.",
      });
    }

    user.password = String(newPassword);
    user.passwordChangedAt = new Date();
    // This flag is used for administrator-issued temporary credentials. Clear
    // it only after the current password has been verified and the new hash is
    // successfully saved.
    user.mustChangePassword = false;
    await user.save();
    const versionedUser = await User.findByIdAndUpdate(
      user._id,
      { $inc: { authTokenVersion: 1 } },
      { new: true }
    ).select("+authTokenVersion +customerEmailFactorEnabled");
    await createInAppNotification({
      userId: user._id,
      title: "Password changed",
      message:
        "Your ServicePay password was changed successfully. If this was not you, contact support immediately.",
      type: "SECURITY",
      category: "SECURITY",
      referenceType: "SECURITY_EVENT",
      reference: "PASSWORD_CHANGED",
      action: "SECURITY",
      dedupeKey: `security:${user._id}:password:${user.passwordChangedAt.toISOString()}`,
    }).catch(() => null);
    if (user.role === "CUSTOMER") {
      await require("../services/customerSecurity.service").recordChange(user._id, "PASSWORD_CHANGED");
    }

    return res.status(200).json({
      success: true,
      message:
        "Password changed successfully.",
      ...(versionedUser.role === "CUSTOMER" && versionedUser.customerEmailFactorEnabled === true
        ? { requiresSignIn: true }
        : { token: generateToken(user._id, versionedUser.authTokenVersion) }),
    });
  } catch (error) {
    console.error(
      "Change password error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to change your password.",
    });
  }
};

/**
 * Request a password reset link.
 * Always returns a generic response so attackers cannot discover
 * whether an email address is registered.
 */
exports.forgotPassword = async (req, res) => {
  const genericMessage =
    "If an eligible account matches, a password reset email has been requested. Check your inbox and spam folder. If it does not arrive, try again later or contact ServicePay Support.";

  try {
    const email = String(req.body?.email || "")
      .trim()
      .toLowerCase();

    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(200).json({
        success: true,
        message: genericMessage,
      });
    }

    // Configuration errors are global responses, never evidence of an account.
    if (!emailService.emailEnabled()) {
      return res.status(503).json({ success: false,
        message: "Email recovery is temporarily unavailable. Please try again later." });
    }
    const frontend = new URL(process.env.FRONTEND_URL || "https://servicepay.ng");
    if (frontend.protocol !== "https:" || frontend.username || frontend.password) {
      console.error(JSON.stringify({ event: "password_reset.email.failed", category: "RESET_URL_CONFIGURATION" }));
      return res.status(503).json({ success: false,
        message: "Email recovery is temporarily unavailable. Please try again later." });
    }

    const user = await User.findOne({
      email,
    }).select(
      "+passwordResetToken +passwordResetExpires +profileRecoveryBlocked"
    ).lean();

    if (!user || user.profileRecoveryBlocked?.email === true) {
      return res.status(200).json({
        success: true,
        message: genericMessage,
      });
    }

    // Partner-provisioned activation links are rate-limited independently of
    // ordinary password recovery. The generic response preserves account
    // enumeration resistance and no second token is issued during the
    // cooldown.
    if (
      user.activationPending === true &&
      user.passwordResetExpires &&
      Number(user.passwordResetExpires) > Date.now() - 60 * 1000
    ) {
      return res.status(200).json({ success: true, message: genericMessage });
    }

    // Infer issuance from the existing 15-minute expiry, avoiding a migration.
    // Persisted cooldown and compare-and-set also protect multiple API instances.
    if (Number(user.passwordResetExpires) > Date.now() + 14 * 60 * 1000) {
      return res.status(200).json({ success: true, message: genericMessage });
    }

    const resetToken = crypto
      .randomBytes(32)
      .toString("hex");

    const hashedToken = crypto
      .createHash("sha256")
      .update(resetToken)
      .digest("hex");

    const claimed = await User.findOneAndUpdate({
      _id: user._id, email,
      "profileRecoveryBlocked.email": { $ne: true },
      passwordResetToken: user.passwordResetToken ?? null,
      passwordResetExpires: user.passwordResetExpires ?? null,
    }, {
      $set: { passwordResetToken: hashedToken,
        passwordResetExpires: new Date(Date.now() + 15 * 60 * 1000) },
    }, { returnDocument: "after", timestamps: false }).select("_id");
    if (!claimed) {
      return res.status(200).json({ success: true, message: genericMessage });
    }

    const resetUrl =
      `${frontend.origin}${frontend.pathname.replace(/\/+$/, "")}/?reset-password=true&token=${resetToken}`;

    const firstName =
      String(user.fullName || "Customer")
        .trim()
        .split(/\s+/)[0] || "Customer";

    const subject =
      "Reset your ServicePay password";
    const safeFirstName = firstName.replace(/[&<>"']/g, char =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));

    const text = [
      `Hello ${firstName},`,
      "",
      "We received a request to reset your ServicePay password.",
      "",
      `Open this link to create a new password: ${resetUrl}`,
      "",
      "This link will expire in 15 minutes.",
      "",
      "If you did not request this change, you can ignore this email.",
      "",
      "ServicePay Support",
    ].join("\n");

    const html = `
      <!doctype html>
      <html>
        <body style="margin:0;padding:0;background:#f4f7f6;font-family:Arial,sans-serif;color:#17211a;">
          <table width="100%" cellpadding="0" cellspacing="0" style="padding:30px 12px;background:#f4f7f6;">
            <tr>
              <td align="center">
                <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:18px;overflow:hidden;">
                  <tr>
                    <td style="padding:24px;background:#149b8f;color:#ffffff;">
                      <div style="font-size:24px;font-weight:800;">ServicePay</div>
                      <div style="font-size:13px;margin-top:4px;">Password Reset</div>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:28px;">
                      <p style="font-size:17px;margin-top:0;">Hello ${safeFirstName},</p>

                      <p style="line-height:1.6;">
                        We received a request to reset your ServicePay password.
                      </p>

                      <p style="line-height:1.6;">
                        Click the button below to create a new password.
                        This link expires in <strong>15 minutes</strong>.
                      </p>

                      <p style="text-align:center;margin:30px 0;">
                        <a
                          href="${resetUrl}"
                          style="display:inline-block;background:#149b8f;color:#ffffff;text-decoration:none;padding:15px 25px;border-radius:10px;font-weight:700;"
                        >
                          Reset Password
                        </a>
                      </p>

                      <p style="font-size:13px;line-height:1.6;color:#64748b;">
                        If the button does not work, copy and paste this link into your browser:
                      </p>

                      <p style="font-size:12px;word-break:break-all;color:#149b8f;">
                        ${resetUrl}
                      </p>

                      <p style="line-height:1.6;margin-bottom:0;">
                        If you did not request this change, you can safely ignore this email.
                      </p>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:18px 28px;background:#f8fafc;color:#64748b;font-size:12px;">
                      © ServicePay. Making everyday services simple.
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </body>
      </html>
    `;

    try {
      const delivery = await emailService.sendEmail({
        to: user.email,
        subject,
        text,
        html,
        sensitive: true,
      });
      if (delivery?.success !== true || !delivery.messageId) {
        throw new Error("EMAIL_NOT_ACCEPTED");
      }
    } catch (emailError) {
      // Never erase a newer request or materialize unrelated legacy defaults.
      await User.updateOne({
        _id: user._id, passwordResetToken: hashedToken,
      }, {
        $unset: { passwordResetToken: 1, passwordResetExpires: 1 },
      }, { timestamps: false });
      console.error(JSON.stringify({
        event: "password_reset.email.failed", category: "EMAIL_NOT_ACCEPTED",
      }));

      return res.status(200).json({
        success: true,
        message: genericMessage,
      });
    }

    return res.status(200).json({
      success: true,
      message: genericMessage,
    });
  } catch (error) {
    console.error(JSON.stringify({
      event: "password_reset.request.failed", category: "REQUEST_FAILED",
    }));

    return res.status(200).json({
      success: true,
      message: genericMessage,
    });
  }
};

exports.requestCustomerActivation = async (req, res) => {
  try {
    if (await authenticatedPartnerAttempt(req)) {
      return res.status(403).json({ success: false, message: "Business Partners cannot activate customer accounts." });
    }
    const result = await requestPhoneActivation({ phone: req.body?.phone, requestSource: req.ip || req.headers?.["x-forwarded-for"] || "unknown" });
    return res.status(200).json({ success: true, message: "If a pending account exists, an activation code has been sent." });
  } catch (error) {
    console.error("Customer activation request error:", error);
    return res.status(200).json({ success: true, message: "If a pending account exists, an activation code has been sent." });
  }
};

exports.verifyCustomerActivation = async (req, res) => {
  try {
    if (await authenticatedPartnerAttempt(req)) {
      return res.status(403).json({ success: false, message: "Business Partners cannot activate customer accounts." });
    }
    const result = await verifyPhoneActivation({
      phone: req.body?.phone, otp: req.body?.otp,
      newPassword: req.body?.newPassword || req.body?.password,
      confirmPassword: req.body?.confirmPassword || req.body?.passwordConfirmation,
    });
    return res.status(200).json({ success: true, activated: result.activated, message: "Customer account activated successfully." });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

async function authenticatedPartnerAttempt(req) {
  const header = String(req.headers?.authorization || "");
  if (!header.startsWith("Bearer ")) return false;
  try {
    const payload = jwt.verify(header.slice(7), process.env.JWT_SECRET);
    const actor = await User.findById(payload.id).select("role");
    return String(actor?.role || "").toUpperCase() === "BUSINESS_PARTNER";
  } catch (_) {
    return false;
  }
}

/**
 * Reset password with a valid one-time token.
 */
exports.resetPassword = async (req, res) => {
  try {
    const token = String(
      req.body?.token ||
        req.params?.token ||
        ""
    ).trim();

    const newPassword = String(
      req.body?.newPassword ||
        req.body?.password ||
        ""
    );

    const confirmPassword = String(
      req.body?.confirmPassword ||
        req.body?.passwordConfirmation ||
        ""
    );

    if (!token) {
      return res.status(400).json({
        success: false,
        message:
          "Password reset token is required.",
      });
    }

    if (!newPassword || !confirmPassword) {
      return res.status(400).json({
        success: false,
        message:
          "New password and confirmation are required.",
      });
    }

    // Determine the account role before accepting a customer-only passcode.
    // The token lookup below remains the authority for reset and expiry.
    const passwordCheck = validateCustomerPassword(newPassword);
    if (!passwordCheck.valid) {
      return res.status(400).json({
        success: false,
        code: "WEAK_PASSWORD",
        message: passwordCheck.message,
      });
    }

    if (newPassword !== confirmPassword) {
      return res.status(400).json({
        success: false,
        message:
          "New password and confirmation do not match.",
      });
    }

    const hashedToken = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

    const user = await User.findOne({
      passwordResetToken: hashedToken,
      "profileRecoveryBlocked.email": { $ne: true },
      passwordResetExpires: {
        $gt: Date.now(),
      },
    }).select(
      "+password +passwordResetToken +passwordResetExpires +authTokenVersion"
    );

    if (!user) {
      return res.status(400).json({
        success: false,
        message:
          "This password reset link is invalid or has expired.",
      });
    }

    if (user.role !== "CUSTOMER" && !validateStrongPassword(newPassword).valid) {
      return res.status(400).json({ success: false, code: "WEAK_PASSWORD",
        message: validateStrongPassword(newPassword).message });
    }

    const savedPassword =
      typeof user.password === "string"
        ? user.password
        : "";

    const passwordIsHashed =
      savedPassword.startsWith("$2a$") ||
      savedPassword.startsWith("$2b$") ||
      savedPassword.startsWith("$2y$");

    let sameAsCurrentPassword = false;

    if (savedPassword) {
      if (passwordIsHashed) {
        sameAsCurrentPassword =
          await bcrypt.compare(
            newPassword,
            savedPassword
          );
      } else {
        sameAsCurrentPassword =
          newPassword === savedPassword;
      }
    }

    if (sameAsCurrentPassword) {
      return res.status(400).json({
        success: false,
        message:
          "New password must be different from the previous password.",
      });
    }

    // Atomically consume the existing single-use token, replace the password
    // and revoke sessions. Two simultaneous reset requests cannot both win.
    // Use the same bcrypt work factor as the User password save hook, without
    // materializing unrelated defaults on legacy customer records.
    const versionedUser = await User.findOneAndUpdate({
      _id: user._id,
      password: savedPassword,
      passwordResetToken: hashedToken,
      passwordResetExpires: { $gt: Date.now() },
      "profileRecoveryBlocked.email": { $ne: true },
    }, {
      $set: {
        password: await bcrypt.hash(newPassword, 12),
        passwordChangedAt: new Date(),
        mustChangePassword: false,
        ...(user.activationPending === true ? { activationPending: false, status: "ACTIVE" } : {}),
      },
      $inc: { authTokenVersion: 1 },
      $unset: { passwordResetToken: 1, passwordResetExpires: 1, customerRefreshSessions: 1,
        accountRecoveryState: 1 },
    }, { returnDocument: "after" }).select("+authTokenVersion +customerEmailFactorEnabled");
    if (!versionedUser) {
      return res.status(400).json({ success: false,
        message: "This password reset link is invalid or has expired." });
    }

    return res.status(200).json({
      success: true,
      message:
        "Password reset successfully. You can now log in with your new password.",
      ...(versionedUser.role === "CUSTOMER" && versionedUser.customerEmailFactorEnabled === true
        ? { requiresSignIn: true }
        : { token: generateToken(user._id, versionedUser.authTokenVersion) }),
    });
  } catch (error) {
    console.error(
      "Reset password error:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to reset your password. Please try again.",
    });
  }
};
/*
|--------------------------------------------------------------------------
| UPDATE RIDER AVAILABILITY
|--------------------------------------------------------------------------
|
| PATCH /api/auth/rider/availability
|
| Body:
| {
|   "availabilityStatus": "ONLINE"
| }
|
*/

exports.updateRiderAvailability =
  async (req, res) => {
    try {
      const userId =
        req.user?._id ||
        req.user?.id ||
        req.userId;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message:
            "Authentication is required.",
        });
      }

      const availabilityStatus =
        String(
          req.body
            ?.availabilityStatus ||
            req.body?.status ||
            ""
        )
          .trim()
          .toUpperCase();

      const allowedStatuses = [
        "ONLINE",
        "OFFLINE",
        "BUSY",
      ];

      if (
        !allowedStatuses.includes(
          availabilityStatus
        )
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Availability status must be ONLINE, OFFLINE or BUSY.",
        });
      }

      const rider =
        await User.findById(userId);

      if (!rider) {
        return res.status(404).json({
          success: false,
          message:
            "Rider account was not found.",
        });
      }

      const riderRole = String(
        rider.role || ""
      )
        .trim()
        .toUpperCase();

      if (
        riderRole !==
        "DELIVERY_RIDER"
      ) {
        return res.status(403).json({
          success: false,
          message:
            "Only Delivery Rider accounts can update availability.",
        });
      }

      if (
        rider.status !== "ACTIVE"
      ) {
        return res.status(403).json({
          success: false,
          message:
            "Your rider account is not active.",
        });
      }

      if (
        rider.riderVerificationStatus !==
          "VERIFIED" &&
        availabilityStatus !==
          "OFFLINE"
      ) {
        return res.status(403).json({
          success: false,
          message:
            "Your rider account must be verified before going online.",
        });
      }

      rider.availabilityStatus =
        availabilityStatus;

      if (
        availabilityStatus ===
        "ONLINE"
      ) {
        rider.riderLastOnlineAt =
          new Date();
      }

      await rider.save();

      return res.status(200).json({
        success: true,
        message:
          availabilityStatus ===
          "ONLINE"
            ? "You are now online and available for delivery jobs."
            : availabilityStatus ===
                "BUSY"
              ? "Your rider status is now busy."
              : "You are now offline.",

        user: formatUser(rider),

        data: {
          user: formatUser(rider),
        },
      });
    } catch (error) {
      console.error(
        "Update rider availability error:",
        error
      );

      return res.status(500).json({
        success: false,
        message:
          "Unable to update rider availability.",
      });
    }
  };


/*
 * ============================================================
 * MY REFERRAL CODE
 * ============================================================
 */
exports.getMyReferral = async (req, res) => {
  try {
    const userId =
      req.user?._id ||
      req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized.",
      });
    }

    let user = await User.findById(userId)
      .select(
        "_id fullName role status referralCode"
      )
      .lean();

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found.",
      });
    }

    if (
      String(user.role || "")
        .trim()
        .toUpperCase() !== "CUSTOMER"
    ) {
      return res.status(403).json({
        success: false,
        message:
          "Referral codes are available to customers only.",
      });
    }

    /*
     * Existing customers created before Referral V1
     * may not yet have a referral code.
     *
     * Use an atomic update instead of user.save()
     * so we do not trigger unrelated User pre-save logic.
     */
    if (!user.referralCode) {
      let referralCode = "";

      let generated = false;

      for (
        let attempt = 0;
        attempt < 30;
        attempt += 1
      ) {
        const candidate = buildReferralCode(user.fullName);

        try {
          const updated =
            await User.findOneAndUpdate(
              {
                _id: userId,
                $or: [
                  {
                    referralCode: {
                      $exists: false,
                    },
                  },
                  {
                    referralCode: null,
                  },
                  {
                    referralCode: "",
                  },
                ],
              },
              {
                $set: {
                  referralCode:
                    candidate,
                },
              },
              {
                new: true,
                runValidators: false,
              }
            )
              .select(
                "_id referralCode"
              )
              .lean();

          /*
           * Another request may already have
           * created the referral code.
           */
          if (!updated) {
            const existing =
              await User.findById(userId)
                .select(
                  "_id referralCode"
                )
                .lean();

            if (
              existing?.referralCode
            ) {
              referralCode =
                existing.referralCode;

              generated = true;
              break;
            }

            continue;
          }

          referralCode =
            updated.referralCode;

          generated = true;
          break;
        } catch (error) {
          if (error?.code === 11000) {
            continue;
          }

          throw error;
        }
      }

      if (!generated) {
        return res.status(500).json({
          success: false,
          message:
            "Unable to generate referral code.",
        });
      }

      user = {
        ...user,
        referralCode,
      };
    }

    if (require("mongoose").connection.readyState === 1) {
      const programmeService = require("../services/referralProgramme.service");
      if ((await programmeService.policy()).activatedAt) {
        return res.status(200).json({
          success: true,
          referralCode: user.referralCode,
          referralLink: `https://servicepay.ng/register?ref=${encodeURIComponent(user.referralCode)}`,
          ...(await programmeService.customerSummary(userId, req.query || {})),
        });
      }
    }
    const referrals = await getReferralProgress(userId);

    const referredCount =
      referrals.length;

    return res.status(200).json({
      success: true,
      referralCode:
        user.referralCode,
      referredCount,
      referrals,
      referralLink: `https://servicepay.ng/register?ref=${encodeURIComponent(
        user.referralCode
      )}`,
      totalReferrals: referredCount,
      qualifiedReferrals: referrals.filter((item) => item.qualificationStatus === "QUALIFIED").length,
      pendingReferrals: referrals.filter((item) => item.rewardStatus !== "AWARDED").length,
      totalReferralRewards: referrals.filter((item) => item.rewardStatus === "AWARDED").length * REFERRAL_REWARD_POLICY.amount,
      rewardProgramStatus: REFERRAL_REWARD_POLICY.status,
      rewardPolicy: {
        status: REFERRAL_REWARD_POLICY.status,
        amount: REFERRAL_REWARD_POLICY.amount,
        threshold: REFERRAL_REWARD_POLICY.threshold,
        categories: REFERRAL_REWARD_POLICY.categories,
      },
    });
  } catch (error) {
    console.error(
      "GET REFERRAL ERROR:",
      error
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to load referral code.",
    });
  }
};

/*
 * Public referral-code validation. This endpoint intentionally discloses no
 * account details beyond a referrer's first name after all eligibility
 * checks pass.
 */
exports.validateReferralCode = async (req, res) => {
  try {
    const referrer = await findEligibleReferrer(req.query?.code);

    if (!referrer) {
      return res.status(200).json({
        success: true,
        valid: false,
      });
    }

    return res.status(200).json({
      success: true,
      valid: true,
      firstName: firstNameFromFullName(referrer.fullName),
    });
  } catch (error) {
    console.error("VALIDATE REFERRAL ERROR:", error);

    /*
     * Referral validation is advisory. A datastore issue must not turn a
     * missing/invalid referral into a registration failure, but the public
     * endpoint still reports its failure explicitly.
     */
    return res.status(500).json({
      success: false,
      valid: false,
      message: "Unable to validate referral code.",
    });
  }
};


/*
 * ============================================================
 * CUSTOMER PROFILE PHOTO
 * ============================================================
 */

exports.updateProfilePhoto = async (req, res) => {
  try {
    const userId =
      req.user?._id ||
      req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized.",
      });
    }

    if (
      !process.env.CLOUDINARY_CLOUD_NAME ||
      !process.env.CLOUDINARY_API_KEY ||
      !process.env.CLOUDINARY_API_SECRET
    ) {
      return res.status(503).json({
        success: false,
        message:
          "Profile photo storage is not configured yet.",
      });
    }

    if (!req.file || !req.file.buffer) {
      return res.status(400).json({
        success: false,
        message: "Please select an image.",
      });
    }

    if (
      !String(req.file.mimetype || "")
        .toLowerCase()
        .startsWith("image/")
    ) {
      return res.status(400).json({
        success: false,
        message: "Only image files are allowed.",
      });
    }

    const uploadResult = await new Promise(
      (resolve, reject) => {
        const stream =
          cloudinary.uploader.upload_stream(
            {
              folder: "servicepay/profile-photos",
              public_id: `user_${userId}`,
              overwrite: true,
              resource_type: "image",
              transformation: [
                {
                  width: 700,
                  height: 700,
                  crop: "fill",
                  gravity: "auto",
                  quality: "auto",
                  fetch_format: "auto",
                },
              ],
            },
            (error, result) => {
              if (error) {
                reject(error);
                return;
              }

              resolve(result);
            },
          );

        stream.end(req.file.buffer);
      },
    );

    const user = await User.findByIdAndUpdate(
      userId,
      {
        $set: {
          profilePhotoUrl:
            uploadResult.secure_url,
          profilePhotoPublicId:
            uploadResult.public_id,
        },
      },
      {
        new: true,
        runValidators: true,
      },
    ).select("-password");

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User account not found.",
      });
    }

    return res.status(200).json({
      success: true,
      message:
        "Profile photo updated successfully.",
      profilePhotoUrl:
        user.profilePhotoUrl || "",
      user,
    });
  } catch (error) {
    console.error(
      "Profile photo upload error:",
      error,
    );

    return res.status(500).json({
      success: false,
      message:
        "Unable to update profile photo right now.",
    });
  }
};

