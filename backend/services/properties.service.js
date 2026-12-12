const crypto = require("node:crypto");
const mongoose = require("mongoose");

const {
  PROPERTY_CATEGORIES,
  PROPERTY_TRANSACTION_TYPES,
  PROPERTY_STATUSES,
  AVAILABILITY_STATUSES,
  FURNISHING_STATUSES,
  PAYMENT_TERMS,
  KYC_ID_TYPES,
  PropertyAgent,
  Property,
  PropertyInquiry,
  PropertyFavorite,
  PropertyReport,
  PropertyListingPayment,
  PropertyPricingConfig,
} = require("../models/property.models");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const AdminAuditLog = require("../models/adminAuditLog.model");
const { postDebit } = require("./ledger.service");
const { createInAppNotification } = require("./inAppNotification.service");
const { sanitizeImageList, isSafeHttpsUrl } = require("./propertyMedia.service");

const LAGOS_TZ = "Africa/Lagos";
const OFFICIAL_PRICING_VERSION = 2;
const EXPIRING_SOON_DAYS = 5;
const OFFICIAL_PRICING_DEFAULTS = Object.freeze({
  pricingVersion: OFFICIAL_PRICING_VERSION,
  paidListingsEnabled: true,
  basicListingFee: 500,
  basicListingDurationDays: 30,
  featuredListingFee: 1000,
  featuredListingDurationDays: 14,
  premiumSubscriptionFee: 5000,
  premiumSubscriptionDurationDays: 30,
  promotionalListingFee: 0,
  promotionalListingDurationDays: 14,
});

const serviceError = (message, statusCode = 400, code = "PROPERTY_ERROR", details = null) => {
  const err = Object.assign(new Error(message), { statusCode, code });
  if (Array.isArray(details) && details.length > 0) {
    err.details = details;
  }
  return err;
};

function parseNumericPrice(raw) {
  if (typeof raw === "number") return raw;
  const cleaned = String(raw ?? "")
    .replace(/[₦,\s]/g, "")
    .replace(/^NGN/i, "")
    .trim();
  if (!cleaned) return NaN;
  return Number(cleaned);
}

const clean = (v, max = 300) => String(v ?? "").trim().slice(0, max);

const escapeRegex = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const toObjectId = (id, label = "ID") => {
  if (!mongoose.Types.ObjectId.isValid(String(id || ""))) {
    throw serviceError(`Invalid ${label}.`, 400, "INVALID_ID");
  }
  return new mongoose.Types.ObjectId(String(id));
};

const roundNgn = (n) => Math.round((Number(n) || 0) * 100) / 100;

function generatePropertyCode() {
  const rand = crypto.randomBytes(3).toString("hex").toUpperCase();
  const y = new Date(Date.now() + 3600 * 1000).getUTCFullYear().toString().slice(-2);
  return `SPP-${y}${rand}`;
}

function generateAgentCode(accountType = "AGENT") {
  const prefix = String(accountType).toUpperCase() === "OWNER" ? "SPO" : "SPA";
  const rand = crypto.randomBytes(3).toString("hex").toUpperCase();
  const y = new Date(Date.now() + 3600 * 1000).getUTCFullYear().toString().slice(-2);
  return `${prefix}-${y}${rand}`;
}

function normalizeKycIdType(raw) {
  const value = clean(raw, 60);
  if (!value) return "";
  const key = value.toLowerCase().replace(/[^a-z]/g, "");
  if (key === "nin" || key === "ninslip" || key === "nationalid" || key === "nationalidentitynumber") {
    return "NIN";
  }
  if (key === "cac" || key === "caccertificate") return "CAC";
  if (key === "votercard" || key === "voterscard" || key === "pvc") return "Voter Card";
  if (key === "driverslicense" || key === "driverlicense" || key === "drivinglicense") {
    return "Driver's License";
  }
  if (key === "internationalpassport" || key === "passport") {
    return "International Passport";
  }
  const exact = KYC_ID_TYPES.find((t) => t.toLowerCase() === value.toLowerCase());
  if (exact) return exact;
  throw serviceError(
    `Invalid ID document type. Choose one of: ${KYC_ID_TYPES.join(", ")}.`,
    400,
    "INVALID_KYC_ID_TYPE"
  );
}

async function notifySafe(payload) {
  try {
    if (!payload?.userId) return null;
    return await createInAppNotification(payload);
  } catch (err) {
    console.warn("Property notification skipped:", err.message);
    return null;
  }
}

async function recordAdminAudit({ req, action, targetId, summary, metadata = {} }) {
  try {
    if (!req?.user?._id) return;
    await AdminAuditLog.create({
      adminId: req.user._id,
      adminEmail: req.user.email || "",
      action: String(action || "PROPERTY_ADMIN_ACTION"),
      targetType: "PROPERTY",
      targetId: targetId ? String(targetId) : "",
      summary: clean(summary, 300),
      metadata,
    });
  } catch (_) {
    // Non-blocking fallback if schema differs in a stripped test environment
  }
}

function computeSubscriptionLifecycle(agent, now = new Date()) {
  if (!agent) {
    return {
      plan: "FREE",
      status: "NONE",
      isActive: false,
      startedAt: null,
      expiresAt: null,
      remainingDays: 0,
    };
  }
  const expiresAt = agent.subscriptionExpiresAt ? new Date(agent.subscriptionExpiresAt) : null;
  const startedAt = agent.subscriptionStartedAt ? new Date(agent.subscriptionStartedAt) : null;

  if (agent.subscriptionStatus === "CANCELLED") {
    return {
      plan: "FREE",
      status: "CANCELLED",
      isActive: false,
      startedAt,
      expiresAt,
      remainingDays: 0,
    };
  }

  if (agent.subscriptionPlan === "PREMIUM" && expiresAt) {
    const msLeft = expiresAt.getTime() - now.getTime();
    if (msLeft <= 0) {
      return {
        plan: "FREE",
        status: "EXPIRED",
        isActive: false,
        startedAt,
        expiresAt,
        remainingDays: 0,
      };
    }
    const remainingDays = Math.max(1, Math.ceil(msLeft / (24 * 60 * 60 * 1000)));
    return {
      plan: "PREMIUM",
      status: remainingDays <= EXPIRING_SOON_DAYS ? "EXPIRING_SOON" : "ACTIVE",
      isActive: true,
      startedAt,
      expiresAt,
      remainingDays,
    };
  }

  if (agent.subscriptionStatus === "EXPIRED" || (expiresAt && expiresAt.getTime() <= now.getTime())) {
    return {
      plan: "FREE",
      status: "EXPIRED",
      isActive: false,
      startedAt,
      expiresAt,
      remainingDays: 0,
    };
  }

  return {
    plan: "FREE",
    status: "NONE",
    isActive: false,
    startedAt: null,
    expiresAt: null,
    remainingDays: 0,
  };
}

function isAgentPremiumActive(agent, now = new Date()) {
  if (!agent || agent.accountType !== "AGENT") return false;
  return computeSubscriptionLifecycle(agent, now).isActive;
}

function projectPublicAgent(agent) {
  if (!agent) return null;
  const approved = agent.publicContactApproved !== false;
  const sub = computeSubscriptionLifecycle(agent);
  const isPremium = agent.accountType === "AGENT" && sub.isActive;
  return {
    id: String(agent._id),
    agentCode: agent.agentCode || "",
    accountType: agent.accountType || "AGENT",
    fullName: agent.fullName || "",
    businessName: agent.businessName || "",
    phone: approved ? agent.phone || "" : "",
    whatsappNumber: approved ? agent.whatsappNumber || agent.phone || "" : "",
    officeAddress: approved ? agent.officeAddress || "" : "",
    profilePhotoUrl: agent.profilePhotoUrl || "",
    verificationBadge:
      agent.accountType === "AGENT" &&
      agent.verificationBadge === true &&
      agent.kycStatus === "VERIFIED",
    isPremiumAgent: isPremium,
    subscriptionPlan: isPremium ? "PREMIUM" : "FREE",
    subscriptionStatus: sub.status,
    subscriptionStartedAt: sub.startedAt,
    subscriptionExpiresAt: sub.expiresAt,
    remainingDays: sub.remainingDays,
    kycStatus: agent.kycStatus || "PENDING",
    publicListingEnabled: Boolean(agent.publicListingEnabled),
  };
}

function projectPropertyCard(doc, { isFavorite = false, includePrivate = false } = {}) {
  const agent =
    doc.agentProfile && typeof doc.agentProfile === "object"
      ? projectPublicAgent(doc.agentProfile)
      : null;
  const now = new Date();
  const isFeaturedLive =
    doc.isFeatured === true && (!doc.featuredUntil || new Date(doc.featuredUntil) > now);
  const isPremiumListing =
    Boolean(agent?.isPremiumAgent) || Boolean(doc.isPremiumAgentListing && !agent);
  const base = {
    id: String(doc._id),
    propertyCode: doc.propertyCode || "",
    ownerUserId: String(doc.ownerUser?._id || doc.ownerUser || ""),
    title: doc.title || "",
    description: doc.description || "",
    category: doc.category,
    transactionType: doc.transactionType,
    state: doc.state || "",
    city: doc.city || "",
    lga: doc.lga || "",
    neighborhood: doc.neighborhood || "",
    address: doc.address || "",
    gps:
      doc.gps && typeof doc.gps.lat === "number" && typeof doc.gps.lng === "number"
        ? { lat: doc.gps.lat, lng: doc.gps.lng }
        : null,
    price: Number(doc.price || 0),
    paymentTerms: doc.paymentTerms || "ANNUAL",
    bedrooms: Number(doc.bedrooms || 0),
    bathrooms: Number(doc.bathrooms || 0),
    furnishingStatus: doc.furnishingStatus || "UNFURNISHED",
    features: Array.isArray(doc.features) ? doc.features : [],
    images: Array.isArray(doc.images) ? doc.images : [],
    videoUrl: doc.videoUrl || "",
    status: doc.status,
    availabilityStatus: doc.availabilityStatus,
    verificationStatus: doc.verificationStatus,
    basicListingPaid: Boolean(doc.basicListingPaid),
    basicFeeWaivedByPremium: Boolean(doc.basicFeeWaivedByPremium),
    isFeatured: isFeaturedLive,
    featuredPendingApproval: Boolean(doc.featuredPendingApproval),
    featuredDurationDays: Number(doc.featuredDurationDays || 14),
    featuredStartedAt: doc.featuredStartedAt || null,
    featuredUntil: isFeaturedLive ? doc.featuredUntil || null : null,
    isPremiumAgentListing: isPremiumListing,
    isPromotional:
      doc.isPromotional === true && (!doc.promotionalUntil || new Date(doc.promotionalUntil) > now),
    promotionalUntil: doc.promotionalUntil || null,
    listingExpiresAt: doc.listingExpiresAt || null,
    viewsCount: Number(doc.viewsCount || 0),
    inquiriesCount: Number(doc.inquiriesCount || 0),
    favoritesCount: Number(doc.favoritesCount || 0),
    isFavorite: Boolean(isFavorite),
    agent,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
  if (includePrivate) {
    base.rejectionReason = doc.rejectionReason || "";
    base.suspensionReason = doc.suspensionReason || "";
    base.reportsCount = Number(doc.reportsCount || 0);
  }
  return base;
}

// ---------- Pricing Config ----------

async function getPricingConfig() {
  const existing = await PropertyPricingConfig.findOne({ configKey: "DEFAULT" }).lean();
  if (existing && Number(existing.pricingVersion || 0) >= OFFICIAL_PRICING_VERSION) {
    return {
      pricingVersion: Number(existing.pricingVersion || OFFICIAL_PRICING_VERSION),
      paidListingsEnabled: Boolean(existing.paidListingsEnabled),
      basicListingFee: Number(existing.basicListingFee ?? OFFICIAL_PRICING_DEFAULTS.basicListingFee),
      basicListingDurationDays: Number(existing.basicListingDurationDays || 30),
      featuredListingFee: Number(
        existing.featuredListingFee ?? OFFICIAL_PRICING_DEFAULTS.featuredListingFee
      ),
      featuredListingDurationDays: Number(existing.featuredListingDurationDays || 14),
      premiumSubscriptionFee: Number(
        existing.premiumSubscriptionFee ?? OFFICIAL_PRICING_DEFAULTS.premiumSubscriptionFee
      ),
      premiumSubscriptionDurationDays: Number(existing.premiumSubscriptionDurationDays || 30),
      promotionalListingFee: Number(existing.promotionalListingFee || 0),
      promotionalListingDurationDays: Number(existing.promotionalListingDurationDays || 14),
      updatedAt: existing.updatedAt || null,
      updatedByEmail: existing.updatedByEmail || "",
    };
  }
  return {
    ...OFFICIAL_PRICING_DEFAULTS,
    updatedAt: existing?.updatedAt || null,
    updatedByEmail: existing?.updatedByEmail || "",
  };
}

async function updatePricingConfig(body, req) {
  const numNonNeg = (v, fallback) => {
    if (v === undefined || v === null || v === "") return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw serviceError("Prices must be 0 or greater.");
    return roundNgn(n);
  };
  const intDays = (v, fallback) => {
    if (v === undefined || v === null || v === "") return fallback;
    const n = parseInt(v, 10);
    if (!Number.isFinite(n) || n < 1 || n > 365) {
      throw serviceError("Duration days must be between 1 and 365.");
    }
    return n;
  };

  const current = await getPricingConfig();
  const next = {
    pricingVersion: OFFICIAL_PRICING_VERSION,
    paidListingsEnabled:
      body.paidListingsEnabled !== undefined
        ? Boolean(body.paidListingsEnabled)
        : current.paidListingsEnabled,
    basicListingFee: numNonNeg(body.basicListingFee, current.basicListingFee),
    basicListingDurationDays: intDays(body.basicListingDurationDays, current.basicListingDurationDays),
    featuredListingFee: numNonNeg(body.featuredListingFee, current.featuredListingFee),
    featuredListingDurationDays: intDays(
      body.featuredListingDurationDays,
      current.featuredListingDurationDays
    ),
    premiumSubscriptionFee: numNonNeg(body.premiumSubscriptionFee, current.premiumSubscriptionFee),
    premiumSubscriptionDurationDays: intDays(
      body.premiumSubscriptionDurationDays,
      current.premiumSubscriptionDurationDays
    ),
    promotionalListingFee: numNonNeg(body.promotionalListingFee, current.promotionalListingFee),
    promotionalListingDurationDays: intDays(
      body.promotionalListingDurationDays,
      current.promotionalListingDurationDays
    ),
    updatedBy: req?.user?._id || null,
    updatedByEmail: req?.user?.email || "",
  };

  const saved = await PropertyPricingConfig.findOneAndUpdate(
    { configKey: "DEFAULT" },
    { $set: next },
    { upsert: true, new: true }
  ).lean();

  await recordAdminAudit({
    req,
    action: "PROPERTY_PRICING_UPDATED",
    targetId: "DEFAULT",
    summary: `Updated Properties pricing: Basic ₦${saved.basicListingFee}, Featured ₦${saved.featuredListingFee}/${saved.featuredListingDurationDays}d, Premium ₦${saved.premiumSubscriptionFee}/${saved.premiumSubscriptionDurationDays}d`,
    metadata: {
      previous: {
        paidListingsEnabled: current.paidListingsEnabled,
        basicListingFee: current.basicListingFee,
        featuredListingFee: current.featuredListingFee,
        featuredListingDurationDays: current.featuredListingDurationDays,
        premiumSubscriptionFee: current.premiumSubscriptionFee,
        premiumSubscriptionDurationDays: current.premiumSubscriptionDurationDays,
      },
      next,
      updatedById: req?.user?._id ? String(req.user._id) : "",
      updatedByEmail: req?.user?.email || "",
      updatedAt: new Date().toISOString(),
    },
  });

  return getPricingConfig();
}

// ---------- Public Marketplace Search & Details ----------

async function searchPublicProperties(query = {}, viewerUserId = null) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(query.limit, 10) || 20));
  const skip = (page - 1) * limit;

  const filter = {
    verificationStatus: "APPROVED",
    status: { $in: ["APPROVED", "AVAILABLE"] },
    availabilityStatus: "AVAILABLE",
  };

  if (query.category && query.category !== "ALL") {
    const cat = clean(query.category, 40).toUpperCase();
    if (!PROPERTY_CATEGORIES.includes(cat)) {
      throw serviceError("Invalid property category.");
    }
    filter.category = cat;
  }

  if (query.transactionType && query.transactionType !== "ALL") {
    const tt = clean(query.transactionType, 20).toUpperCase();
    if (!PROPERTY_TRANSACTION_TYPES.includes(tt)) {
      throw serviceError("Invalid transaction type.");
    }
    filter.transactionType = tt;
  }

  const regexFields = [
    ["state", "state"],
    ["city", "city"],
    ["lga", "lga"],
    ["neighborhood", "neighborhood"],
  ];
  for (const [qKey, docKey] of regexFields) {
    const val = clean(query[qKey], 80);
    if (val && val.toUpperCase() !== "ALL") {
      filter[docKey] = { $regex: escapeRegex(val), $options: "i" };
    }
  }

  if (query.furnishingStatus && query.furnishingStatus !== "ALL") {
    const fs = clean(query.furnishingStatus, 30).toUpperCase();
    if (!FURNISHING_STATUSES.includes(fs)) {
      throw serviceError("Invalid furnishing status.");
    }
    filter.furnishingStatus = fs;
  }

  const minPrice = query.minPrice !== undefined && query.minPrice !== "" ? Number(query.minPrice) : null;
  const maxPrice = query.maxPrice !== undefined && query.maxPrice !== "" ? Number(query.maxPrice) : null;
  if (minPrice !== null && (!Number.isFinite(minPrice) || minPrice < 0)) {
    throw serviceError("Invalid minimum price.");
  }
  if (maxPrice !== null && (!Number.isFinite(maxPrice) || maxPrice < 0)) {
    throw serviceError("Invalid maximum price.");
  }
  if (minPrice !== null || maxPrice !== null) {
    filter.price = {};
    if (minPrice !== null) filter.price.$gte = minPrice;
    if (maxPrice !== null) filter.price.$lte = maxPrice;
  }

  if (query.bedrooms !== undefined && query.bedrooms !== "" && query.bedrooms !== "ALL") {
    const b = parseInt(query.bedrooms, 10);
    if (!Number.isFinite(b) || b < 0) throw serviceError("Invalid bedrooms filter.");
    filter.bedrooms = { $gte: b };
  }

  if (query.bathrooms !== undefined && query.bathrooms !== "" && query.bathrooms !== "ALL") {
    const b = parseInt(query.bathrooms, 10);
    if (!Number.isFinite(b) || b < 0) throw serviceError("Invalid bathrooms filter.");
    filter.bathrooms = { $gte: b };
  }

  const search = clean(query.search, 120);
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: "i" };
    filter.$or = [
      { title: rx },
      { description: rx },
      { neighborhood: rx },
      { city: rx },
      { lga: rx },
      { state: rx },
      { propertyCode: rx },
    ];
  }

  const sortMap = {
    featured: { isFeatured: -1, isPremiumAgentListing: -1, isPromotional: -1, createdAt: -1 },
    newest: { createdAt: -1 },
    price_asc: { price: 1, createdAt: -1 },
    price_desc: { price: -1, createdAt: -1 },
    most_viewed: { viewsCount: -1, createdAt: -1 },
  };
  const sort = sortMap[clean(query.sortBy, 30).toLowerCase()] || sortMap.featured;

  const [docs, total] = await Promise.all([
    Property.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .populate("agentProfile")
      .lean(),
    Property.countDocuments(filter),
  ]);

  let favSet = new Set();
  if (viewerUserId && docs.length > 0) {
    const favs = await PropertyFavorite.find({
      user: toObjectId(viewerUserId, "userId"),
      property: { $in: docs.map((d) => d._id) },
    })
      .select("property")
      .lean();
    favSet = new Set(favs.map((f) => String(f.property)));
  }

  return {
    items: docs.map((d) => projectPropertyCard(d, { isFavorite: favSet.has(String(d._id)) })),
    page,
    limit,
    total,
    pages: Math.max(1, Math.ceil(total / limit)),
  };
}

async function getPropertyDetails(propertyId, viewerUser = null) {
  const oid = toObjectId(propertyId, "propertyId");
  const doc = await Property.findById(oid).populate("agentProfile").lean();
  if (!doc) throw serviceError("Property not found.", 404, "PROPERTY_NOT_FOUND");

  const isPubliclyVisible =
    doc.verificationStatus === "APPROVED" &&
    ["APPROVED", "AVAILABLE"].includes(doc.status) &&
    doc.availabilityStatus === "AVAILABLE";

  const viewerId = viewerUser?._id ? String(viewerUser._id) : null;
  const isOwner = viewerId && String(doc.ownerUser) === viewerId;
  const isAdmin =
    viewerUser &&
    ["HEAD_OFFICE", "SUPER_ADMIN", "ADMIN"].includes(String(viewerUser.role || "").toUpperCase());

  if (!isPubliclyVisible && !isOwner && !isAdmin) {
    throw serviceError("This property is not publicly available.", 404, "PROPERTY_UNAVAILABLE");
  }

  if (isPubliclyVisible && !isOwner) {
    await Property.updateOne({ _id: oid }, { $inc: { viewsCount: 1 } });
    doc.viewsCount = Number(doc.viewsCount || 0) + 1;
  }

  let isFavorite = false;
  if (viewerId) {
    const fav = await PropertyFavorite.exists({ user: viewerId, property: oid });
    isFavorite = Boolean(fav);
  }

  return projectPropertyCard(doc, {
    isFavorite,
    includePrivate: Boolean(isOwner || isAdmin),
  });
}

// ---------- Agent / Property Owner Registration & Dashboard ----------

async function registerOrUpdateAgentProfile(user, body = {}) {
  const accountType = clean(body.accountType || "AGENT", 20).toUpperCase();
  if (!["AGENT", "OWNER"].includes(accountType)) {
    throw serviceError("Account type must be AGENT or OWNER.", 400, "INVALID_ACCOUNT_TYPE");
  }
  const fullName = clean(body.fullName || user.fullName || user.name || "", 140);
  const phone = clean(body.phone || user.phone || "", 30);
  if (!fullName || fullName.length < 2) {
    throw serviceError("Full name is required (at least 2 characters).", 400, "INVALID_FULL_NAME");
  }
  if (!phone || phone.length < 7) {
    throw serviceError("A valid public phone number is required.", 400, "INVALID_PHONE");
  }
  const email = clean(body.email || user.email || "", 160).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw serviceError("Enter a valid business email address.", 400, "INVALID_EMAIL");
  }
  const kycIdType = normalizeKycIdType(body.kycIdType);
  const kycIdNumber = clean(body.kycIdNumber, 80);

  const profilePhotoUrl = clean(body.profilePhotoUrl, 600);
  if (profilePhotoUrl && !isSafeHttpsUrl(profilePhotoUrl)) {
    throw serviceError("Profile photo URL must be a valid HTTPS link.", 400, "INVALID_PHOTO_URL");
  }
  const kycDocumentUrl = clean(body.kycDocumentUrl, 600);
  if (kycDocumentUrl && !isSafeHttpsUrl(kycDocumentUrl)) {
    throw serviceError("KYC document URL must be a valid HTTPS link.", 400, "INVALID_KYC_URL");
  }

  const existing = await PropertyAgent.findOne({ user: user._id });
  if (existing) {
    if (existing.status === "SUSPENDED") {
      throw serviceError(
        "Your Properties account is suspended. Contact ServicePay Head Office.",
        403,
        "AGENT_SUSPENDED"
      );
    }
    if (!existing.agentCode) {
      existing.agentCode = generateAgentCode(accountType);
    }
    existing.accountType = accountType;
    existing.fullName = fullName;
    // Business/Agency name is optional for individual Property Owners
    existing.businessName = clean(body.businessName ?? existing.businessName, 160);
    existing.phone = phone;
    existing.whatsappNumber = clean(body.whatsappNumber ?? existing.whatsappNumber ?? phone, 30);
    existing.email = email || existing.email || "";
    existing.officeAddress = clean(body.officeAddress ?? existing.officeAddress, 260);
    if (profilePhotoUrl) existing.profilePhotoUrl = profilePhotoUrl;
    if (body.kycIdType !== undefined) existing.kycIdType = kycIdType;
    if (body.kycIdNumber !== undefined) existing.kycIdNumber = kycIdNumber;
    if (kycDocumentUrl) {
      existing.kycDocumentUrl = kycDocumentUrl;
      if (existing.kycStatus === "REJECTED" || existing.kycStatus === "UNVERIFIED") {
        existing.kycStatus = "PENDING";
        existing.verificationBadge = false;
        existing.rejectionReason = "";
      }
    }
    if (body.publicContactApproved !== undefined) {
      existing.publicContactApproved = Boolean(body.publicContactApproved);
    }
    await existing.save();
    return existing.toObject();
  }

  // New registrations NEVER start with verificationBadge=true; Admin must approve.
  // Public listing permission is disabled for Agents until Head Office approval.
  const created = await PropertyAgent.create({
    agentCode: generateAgentCode(accountType),
    user: user._id,
    accountType,
    fullName,
    businessName: clean(body.businessName, 160),
    phone,
    whatsappNumber: clean(body.whatsappNumber || phone, 30),
    email,
    officeAddress: clean(body.officeAddress, 260),
    profilePhotoUrl,
    publicContactApproved: body.publicContactApproved !== false,
    publicListingEnabled: false,
    kycStatus: "PENDING",
    kycIdType,
    kycIdNumber,
    kycDocumentUrl,
    verificationBadge: false,
    status: "ACTIVE",
  });
  return created.toObject();
}

async function getAgentDashboard(userId) {
  const uid = toObjectId(userId, "userId");
  const [agent, userDoc] = await Promise.all([
    PropertyAgent.findOne({ user: uid }).lean(),
    User.findById(uid).select("_id walletBalance").lean(),
  ]);
  const walletBalance = roundNgn(userDoc?.walletBalance || 0);
  if (!agent) {
    return {
      registered: false,
      agent: null,
      walletBalance,
      subscription: {
        plan: "FREE",
        status: "NONE",
        isActive: false,
        startedAt: null,
        expiresAt: null,
        remainingDays: 0,
        canUpgradeToPremium: false,
      },
      stats: null,
      listings: [],
      inquiries: [],
      payments: [],
      pricing: await getPricingConfig(),
    };
  }

  const [listings, inquiries, payments, pricing] = await Promise.all([
    Property.find({ ownerUser: uid }).sort({ createdAt: -1 }).limit(100).lean(),
    PropertyInquiry.find({ agentUser: uid })
      .sort({ createdAt: -1 })
      .limit(50)
      .populate("property", "title propertyCode city state price")
      .lean(),
    PropertyListingPayment.find({ user: uid }).sort({ createdAt: -1 }).limit(50).lean(),
    getPricingConfig(),
  ]);

  const sub = computeSubscriptionLifecycle(agent);
  const subscription = {
    ...sub,
    canUpgradeToPremium: agent.accountType === "AGENT",
  };
  const enrichedAgent = {
    ...agent,
    isPremiumAgent: agent.accountType === "AGENT" && sub.isActive,
    subscriptionPlan: agent.accountType === "AGENT" && sub.isActive ? "PREMIUM" : "FREE",
    subscriptionStatus: sub.status,
    remainingDays: sub.remainingDays,
  };

  const stats = listings.reduce(
    (acc, p) => {
      acc.totalListings += 1;
      if (p.status === "AVAILABLE" || p.status === "APPROVED") acc.activeListings += 1;
      if (p.status === "PENDING_APPROVAL") acc.pendingListings += 1;
      if (p.status === "SOLD" || p.availabilityStatus === "SOLD") acc.soldListings += 1;
      if (p.status === "RENTED" || p.availabilityStatus === "RENTED") acc.rentedListings += 1;
      acc.totalViews += Number(p.viewsCount || 0);
      acc.totalInquiries += Number(p.inquiriesCount || 0);
      acc.totalFavorites += Number(p.favoritesCount || 0);
      return acc;
    },
    {
      totalListings: 0,
      activeListings: 0,
      pendingListings: 0,
      soldListings: 0,
      rentedListings: 0,
      totalViews: 0,
      totalInquiries: 0,
      totalFavorites: 0,
    }
  );

  return {
    registered: true,
    agent: enrichedAgent,
    walletBalance,
    subscription,
    stats,
    listings: listings.map((l) =>
      projectPropertyCard({ ...l, agentProfile: enrichedAgent }, { includePrivate: true })
    ),
    inquiries,
    payments,
    pricing,
  };
}

function validatePropertyPayload(body, { isUpdate = false } = {}) {
  const out = {};
  const details = [];
  const addError = (field, message) => details.push({ field, message });

  if (!isUpdate || body.title !== undefined) {
    const title = clean(body.title, 180);
    if (title.length < 5) {
      addError("title", "Property title must be at least 5 characters.");
    } else {
      out.title = title;
    }
  }
  if (!isUpdate || body.description !== undefined) {
    const desc = clean(body.description, 5000);
    if (desc.length < 15) {
      addError("description", "Property description must be at least 15 characters.");
    } else {
      out.description = desc;
    }
  }
  if (!isUpdate || body.category !== undefined) {
    const cat = clean(body.category, 40).toUpperCase();
    if (!PROPERTY_CATEGORIES.includes(cat)) {
      addError("category", `Category must be one of: ${PROPERTY_CATEGORIES.join(", ")}.`);
    } else {
      out.category = cat;
    }
  }
  if (!isUpdate || body.transactionType !== undefined) {
    const tt = clean(body.transactionType, 20).toUpperCase();
    if (!PROPERTY_TRANSACTION_TYPES.includes(tt)) {
      addError("transactionType", "Transaction type must be RENT or SALE.");
    } else {
      out.transactionType = tt;
    }
  }
  if (!isUpdate || body.state !== undefined) {
    const st = clean(body.state, 80);
    if (!st) {
      addError("state", "State is required.");
    } else {
      out.state = st;
    }
  }
  if (!isUpdate || body.city !== undefined) {
    const city = clean(body.city, 100);
    if (!city) {
      addError("city", "City is required.");
    } else {
      out.city = city;
    }
  }
  if (body.lga !== undefined) out.lga = clean(body.lga, 100);
  if (body.neighborhood !== undefined) out.neighborhood = clean(body.neighborhood, 120);
  if (!isUpdate || body.address !== undefined) {
    const address = clean(body.address, 260);
    if (address.length < 4) {
      addError("address", "Property address must be at least 4 characters.");
    } else {
      out.address = address;
    }
  }
  if (body.gps !== undefined && body.gps !== null) {
    const lat = Number(body.gps.lat);
    const lng = Number(body.gps.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      out.gps = { lat, lng };
    } else if (body.gps.lat === null || body.gps.lat === "" || body.gps.lng === null || body.gps.lng === "") {
      out.gps = { lat: null, lng: null };
    } else {
      addError("gps", "Invalid GPS coordinates.");
    }
  }
  if (!isUpdate || body.price !== undefined) {
    const price = parseNumericPrice(body.price);
    if (!Number.isFinite(price) || price <= 0) {
      addError("price", "Enter a valid property price greater than 0.");
    } else {
      out.price = roundNgn(price);
    }
  }
  if (body.paymentTerms !== undefined) {
    const pt = clean(body.paymentTerms, 30).toUpperCase();
    if (!PAYMENT_TERMS.includes(pt)) {
      addError("paymentTerms", "Invalid payment terms.");
    } else {
      out.paymentTerms = pt;
    }
  }
  if (body.bedrooms !== undefined) {
    const b = parseInt(body.bedrooms, 10);
    if (!Number.isFinite(b) || b < 0 || b > 50) {
      addError("bedrooms", "Bedrooms must be between 0 and 50.");
    } else {
      out.bedrooms = b;
    }
  }
  if (body.bathrooms !== undefined) {
    const b = parseInt(body.bathrooms, 10);
    if (!Number.isFinite(b) || b < 0 || b > 50) {
      addError("bathrooms", "Bathrooms must be between 0 and 50.");
    } else {
      out.bathrooms = b;
    }
  }
  if (body.furnishingStatus !== undefined) {
    const fs = clean(body.furnishingStatus, 30).toUpperCase();
    if (!FURNISHING_STATUSES.includes(fs)) {
      addError("furnishingStatus", "Invalid furnishing status.");
    } else {
      out.furnishingStatus = fs;
    }
  }
  if (body.features !== undefined) {
    if (!Array.isArray(body.features)) {
      addError("features", "Features must be a list.");
    } else {
      out.features = body.features
        .map((f) => clean(f, 80))
        .filter(Boolean)
        .slice(0, 30);
    }
  }
  if (body.images !== undefined) {
    try {
      out.images = sanitizeImageList(body.images);
    } catch (imgErr) {
      addError("images", imgErr.message || "Invalid property images.");
    }
  }
  if (body.videoUrl !== undefined) {
    const v = clean(body.videoUrl, 600);
    if (v && !isSafeHttpsUrl(v)) {
      addError("videoUrl", "Property video URL must be a valid HTTPS link.");
    } else {
      out.videoUrl = v;
    }
  }
  if (body.videoPublicId !== undefined) {
    out.videoPublicId = clean(body.videoPublicId, 260);
  }

  if (details.length > 0) {
    const primary = details[0].message;
    const summary =
      details.length === 1
        ? primary
        : `${primary} (${details.length - 1} more field${details.length - 1 === 1 ? "" : "s"} need attention)`;
    throw serviceError(summary, 400, "VALIDATION_ERROR", details);
  }

  return out;
}

async function createPropertyListing(user, body = {}) {
  const agent = await PropertyAgent.findOne({ user: user._id });
  if (!agent) {
    throw serviceError(
      "Register your Agent or Property Owner profile before creating a listing.",
      403,
      "AGENT_PROFILE_REQUIRED"
    );
  }
  if (agent.status === "SUSPENDED") {
    throw serviceError(
      "Your Properties account is suspended and cannot create listings.",
      403,
      "AGENT_SUSPENDED"
    );
  }

  const fields = validatePropertyPayload(body, { isUpdate: false });
  const saveAsDraft = Boolean(body.saveAsDraft || clean(body.status, 20).toUpperCase() === "DRAFT");
  const premiumActive = isAgentPremiumActive(agent, new Date());

  const doc = await Property.create({
    propertyCode: generatePropertyCode(),
    ownerUser: user._id,
    agentProfile: agent._id,
    ...fields,
    // Active Premium Agents enjoy unlimited listings with zero Basic Listing fee
    basicListingPaid: premiumActive,
    basicFeeWaivedByPremium: premiumActive,
    isPremiumAgentListing: premiumActive,
    // Never auto-approve on creation: always DRAFT or PENDING_APPROVAL until Admin approves
    status: saveAsDraft ? "DRAFT" : "PENDING_APPROVAL",
    availabilityStatus: "AVAILABLE",
    verificationStatus: "PENDING",
  });

  const populated = await Property.findById(doc._id).populate("agentProfile").lean();
  const card = projectPropertyCard(populated, { includePrivate: true });
  return {
    ...card,
    basicFeeWaived: premiumActive,
  };
}

async function updateOwnPropertyListing(user, propertyId, body = {}) {
  const oid = toObjectId(propertyId, "propertyId");
  const prop = await Property.findById(oid);
  if (!prop) throw serviceError("Property not found.", 404, "PROPERTY_NOT_FOUND");
  if (String(prop.ownerUser) !== String(user._id)) {
    throw serviceError(
      "You are not authorized to modify another agent's property.",
      403,
      "FORBIDDEN_PROPERTY_OWNER"
    );
  }
  if (prop.status === "SUSPENDED") {
    throw serviceError(
      "This listing was suspended by Admin and cannot be edited.",
      403,
      "PROPERTY_SUSPENDED"
    );
  }

  const fields = validatePropertyPayload(body, { isUpdate: true });
  Object.assign(prop, fields);

  // Owners can mark their own approved property as AVAILABLE / RENTED / SOLD, or submit a draft for approval
  if (body.availabilityStatus !== undefined) {
    const nextAvail = clean(body.availabilityStatus, 20).toUpperCase();
    if (!["AVAILABLE", "RENTED", "SOLD"].includes(nextAvail)) {
      throw serviceError("Availability must be AVAILABLE, RENTED, or SOLD.");
    }
    prop.availabilityStatus = nextAvail;
    if (nextAvail === "RENTED") prop.status = "RENTED";
    else if (nextAvail === "SOLD") prop.status = "SOLD";
    else if (prop.verificationStatus === "APPROVED") prop.status = "AVAILABLE";
  }

  if (body.submitForApproval === true && ["DRAFT", "REJECTED"].includes(prop.status)) {
    prop.status = "PENDING_APPROVAL";
    prop.verificationStatus = "PENDING";
    prop.rejectionReason = "";
  }

  await prop.save();
  const populated = await Property.findById(prop._id).populate("agentProfile").lean();
  return projectPropertyCard(populated, { includePrivate: true });
}

async function deleteOwnPropertyListing(user, propertyId) {
  const oid = toObjectId(propertyId, "propertyId");
  const prop = await Property.findById(oid);
  if (!prop) throw serviceError("Property not found.", 404, "PROPERTY_NOT_FOUND");
  if (String(prop.ownerUser) !== String(user._id)) {
    throw serviceError(
      "You are not authorized to delete another agent's property.",
      403,
      "FORBIDDEN_PROPERTY_OWNER"
    );
  }

  await Promise.all([
    Property.deleteOne({ _id: oid }),
    PropertyFavorite.deleteMany({ property: oid }),
  ]);
  return { deleted: true, propertyId: String(oid) };
}

// ---------- Customer Interactions: Favorites, Inquiries, Reports ----------

async function toggleFavorite(userId, propertyId) {
  const uid = toObjectId(userId, "userId");
  const pid = toObjectId(propertyId, "propertyId");
  const prop = await Property.findById(pid).select("_id verificationStatus status availabilityStatus").lean();
  if (!prop) throw serviceError("Property not found.", 404, "PROPERTY_NOT_FOUND");

  const existing = await PropertyFavorite.findOneAndDelete({ user: uid, property: pid });
  if (existing) {
    await Property.updateOne({ _id: pid, favoritesCount: { $gt: 0 } }, { $inc: { favoritesCount: -1 } });
    return { isFavorite: false };
  }
  await PropertyFavorite.create({ user: uid, property: pid });
  await Property.updateOne({ _id: pid }, { $inc: { favoritesCount: 1 } });
  return { isFavorite: true };
}

async function listUserFavorites(userId) {
  const uid = toObjectId(userId, "userId");
  const favs = await PropertyFavorite.find({ user: uid })
    .sort({ createdAt: -1 })
    .populate({ path: "property", populate: { path: "agentProfile" } })
    .lean();

  return favs
    .filter(
      (f) =>
        f.property &&
        f.property.verificationStatus === "APPROVED" &&
        ["APPROVED", "AVAILABLE"].includes(f.property.status)
    )
    .map((f) => projectPropertyCard(f.property, { isFavorite: true }));
}

async function submitPropertyInquiry(user, propertyId, body = {}) {
  const pid = toObjectId(propertyId, "propertyId");
  const prop = await Property.findById(pid).lean();
  if (!prop || prop.verificationStatus !== "APPROVED" || !["APPROVED", "AVAILABLE"].includes(prop.status)) {
    throw serviceError("Property is not available for inquiries.", 404, "PROPERTY_UNAVAILABLE");
  }

  const message = clean(body.message, 1500);
  if (message.length < 5) {
    throw serviceError("Please enter a short inquiry message (at least 5 characters).");
  }
  const channel = clean(body.channel || "IN_APP", 20).toUpperCase();
  if (!["IN_APP", "WHATSAPP", "CALL"].includes(channel)) {
    throw serviceError("Invalid inquiry channel.");
  }

  // Only expose sender's display name and optional contact phone they provide; never account secrets/email
  const senderDisplayName = clean(
    body.senderDisplayName || user.fullName || user.name || "ServicePay Customer",
    120
  );
  const senderContactPhone = clean(body.senderContactPhone || "", 30);

  const inquiry = await PropertyInquiry.create({
    property: pid,
    agentUser: prop.ownerUser,
    senderUser: user._id,
    senderDisplayName,
    senderContactPhone,
    message,
    channel,
    status: "NEW",
  });

  await Property.updateOne({ _id: pid }, { $inc: { inquiriesCount: 1 } });

  await notifySafe({
    userId: prop.ownerUser,
    title: "New Property Inquiry",
    message: `${senderDisplayName} sent an inquiry about "${prop.title}".`,
    type: "MARKETPLACE",
    category: "OTHER",
    reference: String(inquiry._id),
    referenceType: "PROPERTY_INQUIRY",
    dedupeKey: `property-inquiry:${inquiry._id}`,
  });

  return inquiry.toObject();
}

async function replyToInquiry(user, inquiryId, body = {}) {
  const iid = toObjectId(inquiryId, "inquiryId");
  const inquiry = await PropertyInquiry.findById(iid).populate("property", "title");
  if (!inquiry) throw serviceError("Inquiry not found.", 404, "INQUIRY_NOT_FOUND");
  if (String(inquiry.agentUser) !== String(user._id)) {
    throw serviceError("You can only reply to inquiries on your own listings.", 403);
  }
  const reply = clean(body.reply, 1500);
  if (reply.length < 2) throw serviceError("Enter a reply message.");

  inquiry.agentReply = reply;
  inquiry.status = "REPLIED";
  inquiry.repliedAt = new Date();
  await inquiry.save();

  await notifySafe({
    userId: inquiry.senderUser,
    title: "Reply to Your Property Inquiry",
    message: `Agent replied regarding "${inquiry.property?.title || "a property"}": ${reply.slice(0, 120)}`,
    type: "MARKETPLACE",
    category: "OTHER",
    reference: String(inquiry._id),
    referenceType: "PROPERTY_INQUIRY_REPLY",
    dedupeKey: `property-inquiry-reply:${inquiry._id}:${inquiry.repliedAt.getTime()}`,
  });

  return inquiry.toObject();
}

async function reportPropertyListing(user, propertyId, body = {}) {
  const pid = toObjectId(propertyId, "propertyId");
  const prop = await Property.findById(pid).select("_id title").lean();
  if (!prop) throw serviceError("Property not found.", 404, "PROPERTY_NOT_FOUND");

  const reason = clean(body.reason, 40).toUpperCase();
  const allowedReasons = [
    "FRAUD_SCAM",
    "FAKE_PHOTOS",
    "WRONG_PRICE",
    "UNAVAILABLE",
    "DUPLICATE",
    "ABUSE",
    "OTHER",
  ];
  if (!allowedReasons.includes(reason)) {
    throw serviceError("Select a valid report reason.");
  }

  const report = await PropertyReport.create({
    property: pid,
    reporterUser: user._id,
    reason,
    details: clean(body.details, 1500),
    status: "OPEN",
  });

  await Property.updateOne({ _id: pid }, { $inc: { reportsCount: 1 } });
  return report.toObject();
}

// ---------- Server-Side Verified Monetization (Official ServicePay Wallet + Transaction PIN + Idempotency) ----------

async function payForPropertyService(user, body = {}) {
  const paymentType = clean(body.paymentType, 40).toUpperCase();
  const allowedTypes = [
    "BASIC_LISTING",
    "FEATURED_LISTING",
    "AGENT_SUBSCRIPTION",
    "PROMOTIONAL_AD",
  ];
  if (!allowedTypes.includes(paymentType)) {
    throw serviceError("Invalid payment type.");
  }

  const idempotencyKey = clean(body.idempotencyKey, 120);
  if (idempotencyKey.length < 8) {
    throw serviceError("A unique idempotencyKey is required to prevent duplicate charges.");
  }

  // Prevent duplicate charges by returning the verified record if the exact key was already processed
  const existingPayment = await PropertyListingPayment.findOne({ idempotencyKey }).lean();
  if (existingPayment) {
    if (String(existingPayment.user) !== String(user._id)) {
      throw serviceError("Duplicate payment key conflict.", 409, "DUPLICATE_PAYMENT");
    }
    const freshUser = await User.findById(user._id).select("walletBalance").lean();
    return {
      duplicate: true,
      payment: existingPayment,
      walletBalance: roundNgn(freshUser?.walletBalance ?? existingPayment.walletBalanceAfter ?? 0),
    };
  }

  const pricing = await getPricingConfig();
  if (!pricing.paidListingsEnabled) {
    throw serviceError(
      "Paid property listings and boosts are currently disabled by Head Office.",
      400,
      "PAID_LISTINGS_DISABLED"
    );
  }

  const feeMap = {
    BASIC_LISTING: { amount: pricing.basicListingFee, days: pricing.basicListingDurationDays },
    FEATURED_LISTING: { amount: pricing.featuredListingFee, days: pricing.featuredListingDurationDays },
    AGENT_SUBSCRIPTION: {
      amount: pricing.premiumSubscriptionFee,
      days: pricing.premiumSubscriptionDurationDays,
    },
    PROMOTIONAL_AD: {
      amount: pricing.promotionalListingFee,
      days: pricing.promotionalListingDurationDays,
    },
  };
  const { amount, days } = feeMap[paymentType];
  if (!Number.isFinite(amount) || amount <= 0) {
    throw serviceError(
      "This paid option has no configured fee yet. Contact Head Office.",
      400,
      "FEE_NOT_CONFIGURED"
    );
  }

  const agent = await PropertyAgent.findOne({ user: user._id });
  if (!agent) {
    throw serviceError("Register your Agent or Owner profile first.", 403, "AGENT_PROFILE_REQUIRED");
  }
  if (agent.status === "SUSPENDED") {
    throw serviceError(
      "Your Properties account is suspended and cannot make payments.",
      403,
      "AGENT_SUSPENDED"
    );
  }

  const now = new Date();
  const premiumActive = isAgentPremiumActive(agent, now);

  // Premium subscription is for Agent accounts only; Owners retain Basic & Featured options
  if (paymentType === "AGENT_SUBSCRIPTION" && agent.accountType !== "AGENT") {
    throw serviceError(
      "Premium Agent subscription is only available for Agent accounts. Property Owners can use Basic Listing and Featured Listing.",
      403,
      "PREMIUM_AGENT_ONLY"
    );
  }

  let property = null;
  if (paymentType !== "AGENT_SUBSCRIPTION") {
    property = await Property.findById(toObjectId(body.propertyId, "propertyId"));
    if (!property) throw serviceError("Property not found.", 404, "PROPERTY_NOT_FOUND");
    if (String(property.ownerUser) !== String(user._id)) {
      throw serviceError("You can only pay for your own property listings.", 403);
    }
  }

  // Active Premium Agents do NOT pay the ₦500 Basic Listing fee
  if (paymentType === "BASIC_LISTING" && premiumActive) {
    property.basicListingPaid = true;
    property.basicFeeWaivedByPremium = true;
    property.isPremiumAgentListing = true;
    await property.save();
    const freshUser = await User.findById(user._id).select("walletBalance").lean();
    return {
      duplicate: false,
      waived: true,
      amount: 0,
      payment: null,
      walletBalance: roundNgn(freshUser?.walletBalance || 0),
      message: "Basic Listing fee is waived under your active Premium Agent subscription.",
    };
  }

  if (paymentType === "BASIC_LISTING" && property.basicListingPaid) {
    throw serviceError("Basic Listing fee has already been paid for this property.", 409, "ALREADY_PAID");
  }

  // Featured Listing: allow repurchase after expiration, block double-buy while active or pending approval
  if (paymentType === "FEATURED_LISTING") {
    const stillFeatured =
      property.isFeatured === true &&
      property.featuredUntil &&
      new Date(property.featuredUntil).getTime() > now.getTime();
    if (stillFeatured) {
      throw serviceError(
        "This property is already Featured. You can repurchase Featured after it expires.",
        409,
        "ALREADY_FEATURED"
      );
    }
    if (property.featuredPendingApproval === true) {
      throw serviceError(
        "Featured placement is already paid for this property and will activate for 14 days once Admin approves it.",
        409,
        "FEATURED_PENDING_APPROVAL"
      );
    }
  }

  // Atomic conditional debit against the OFFICIAL ServicePay User wallet (never stale/cached, never unused Wallet model)
  const updatedUser = await User.findOneAndUpdate(
    {
      _id: user._id,
      status: { $ne: "SUSPENDED" },
      walletBalance: { $gte: amount },
    },
    { $inc: { walletBalance: -amount } },
    { new: true }
  );
  if (!updatedUser) {
    const currentUser = await User.findById(user._id).select("_id status walletBalance").lean();
    if (!currentUser) {
      throw serviceError("Authenticated ServicePay user account not found.", 404, "USER_NOT_FOUND");
    }
    if (currentUser.status === "SUSPENDED") {
      throw serviceError("Your ServicePay wallet is currently suspended.", 403, "WALLET_SUSPENDED");
    }
    const available = roundNgn(currentUser.walletBalance || 0);
    throw serviceError(
      `Insufficient wallet balance. Available: ₦${available.toLocaleString("en-NG")}, Required: ₦${amount.toLocaleString("en-NG")}.`,
      400,
      "INSUFFICIENT_BALANCE"
    );
  }

  const balanceAfter = roundNgn(updatedUser.walletBalance);
  const balanceBefore = roundNgn(balanceAfter + amount);
  const reference = `SPPROP-${Date.now()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;

  // Compute UTC lifecycle timestamps before persisting
  let startsAt = now;
  let expiresAt = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  let paymentSubStatus = "ONE_TIME";

  if (paymentType === "AGENT_SUBSCRIPTION") {
    const existingExpiry =
      agent.subscriptionPlan === "PREMIUM" &&
      agent.subscriptionExpiresAt &&
      new Date(agent.subscriptionExpiresAt).getTime() > now.getTime()
        ? new Date(agent.subscriptionExpiresAt)
        : null;
    // Renewing before expiry adds 30 days to existing expiry, never removing remaining paid days
    startsAt = existingExpiry ? agent.subscriptionStartedAt || now : now;
    const baseTime = existingExpiry ? existingExpiry.getTime() : now.getTime();
    expiresAt = new Date(baseTime + days * 24 * 60 * 60 * 1000);
    paymentSubStatus = "ACTIVE";
  } else if (paymentType === "FEATURED_LISTING") {
    const isAlreadyPublished =
      property.verificationStatus === "APPROVED" &&
      ["APPROVED", "AVAILABLE"].includes(property.status);
    if (isAlreadyPublished) {
      startsAt = now;
      expiresAt = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
      paymentSubStatus = "ACTIVE";
    } else {
      // Do NOT consume Featured days while awaiting Admin approval
      startsAt = null;
      expiresAt = null;
      paymentSubStatus = "PENDING_APPROVAL";
    }
  } else if (paymentType === "BASIC_LISTING") {
    startsAt = now;
    expiresAt = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
    paymentSubStatus = "ONE_TIME";
  }

  let payment;
  try {
    payment = await PropertyListingPayment.create({
      reference,
      idempotencyKey,
      user: user._id,
      agentProfile: agent._id,
      accountType: agent.accountType || "AGENT",
      property: property ? property._id : null,
      paymentType,
      planType: paymentType,
      amount,
      currency: "NGN",
      paymentMethod: "WALLET",
      status: "SUCCESSFUL",
      subscriptionStatus: paymentSubStatus,
      durationDays: days,
      startsAt,
      expiresAt,
      verifiedServerSide: true,
      walletId: String(user._id),
      walletBalanceBefore: balanceBefore,
      walletBalanceAfter: balanceAfter,
      walletTransactionRef: reference,
    });
  } catch (err) {
    // Roll back wallet debit if payment persistence failed (e.g., concurrent duplicate idempotencyKey)
    await User.updateOne({ _id: user._id }, { $inc: { walletBalance: amount } });
    if (err?.code === 11000) {
      const replay = await PropertyListingPayment.findOne({ idempotencyKey }).lean();
      if (replay && String(replay.user) === String(user._id)) {
        const freshUser = await User.findById(user._id).select("walletBalance").lean();
        return {
          duplicate: true,
          payment: replay,
          walletBalance: roundNgn(freshUser?.walletBalance ?? replay.walletBalanceAfter ?? 0),
        };
      }
      throw serviceError("Duplicate payment prevented.", 409, "DUPLICATE_PAYMENT");
    }
    throw err;
  }

  // Record in official ServicePay Transaction history & Wallet Ledger (best-effort safe if stripped test DB)
  let coreTxId = null;
  try {
    const coreTx = await Transaction.create({
      reference,
      customerId: user._id,
      serviceType: "MARKETPLACE",
      amount,
      status: "SUCCESS",
      balanceBefore,
      balanceAfter,
      idempotencyKey: `prop-tx-${idempotencyKey}`,
      metadata: {
        module: "PROPERTY_MARKETPLACE",
        paymentType,
        propertyId: property ? String(property._id) : null,
        propertyCode: property?.propertyCode || null,
        durationDays: days,
      },
    });
    coreTxId = coreTx?._id || null;
  } catch (txErr) {
    console.warn("Property core transaction mirror skipped:", txErr.message);
  }

  try {
    await postDebit({
      userId: user._id,
      amount,
      openingBalance: balanceBefore,
      closingBalance: balanceAfter,
      service: "PROPERTY_MARKETPLACE",
      reference,
      idempotencyKey: `prop-ledger-${idempotencyKey}`,
      transactionId: coreTxId,
      narration: `Property Marketplace: ${paymentType.replace(/_/g, " ")}`,
      metadata: {
        paymentId: String(payment._id),
        paymentType,
        propertyId: property ? String(property._id) : null,
      },
    });
  } catch (ledgerErr) {
    console.warn("Property wallet ledger mirror skipped:", ledgerErr.message);
  }

  // Activate service ONLY after successful debit & payment record
  if (paymentType === "AGENT_SUBSCRIPTION") {
    agent.subscriptionPlan = "PREMIUM";
    agent.subscriptionStatus = "ACTIVE";
    agent.subscriptionStartedAt = startsAt;
    agent.subscriptionExpiresAt = expiresAt;
    agent.subscriptionCancelledAt = null;
    await agent.save();
    await Property.updateMany(
      { ownerUser: user._id },
      { $set: { isPremiumAgentListing: true } }
    );
  } else if (property) {
    if (paymentType === "FEATURED_LISTING") {
      if (paymentSubStatus === "ACTIVE") {
        property.isFeatured = true;
        property.featuredPendingApproval = false;
        property.featuredDurationDays = days;
        property.featuredStartedAt = startsAt;
        property.featuredUntil = expiresAt;
      } else {
        property.isFeatured = false;
        property.featuredPendingApproval = true;
        property.featuredDurationDays = days;
        property.featuredStartedAt = null;
        property.featuredUntil = null;
      }
    } else if (paymentType === "PROMOTIONAL_AD") {
      property.isPromotional = true;
      property.promotionalUntil = expiresAt;
    } else if (paymentType === "BASIC_LISTING") {
      property.basicListingPaid = true;
      property.basicListingPaymentId = payment._id;
      property.listingExpiresAt = expiresAt;
    }
    await property.save();
  }

  const labelMap = {
    BASIC_LISTING: "Basic Listing",
    FEATURED_LISTING: "Featured Listing (14 days)",
    AGENT_SUBSCRIPTION: "Premium Agent Subscription (30 days)",
    PROMOTIONAL_AD: "Promotional Ad",
  };
  await notifySafe({
    userId: user._id,
    title: "Property Payment Confirmed",
    message:
      paymentType === "FEATURED_LISTING" && paymentSubStatus === "PENDING_APPROVAL"
        ? `Paid ₦${amount.toLocaleString("en-NG")} for Featured Listing (Ref: ${reference}). Your 14-day Featured period will begin as soon as Admin approves your property.`
        : `Paid ₦${amount.toLocaleString("en-NG")} for ${labelMap[paymentType] || paymentType} (Ref: ${reference}).`,
    type: "PAYMENT",
    category: "TRANSACTION",
    reference,
    referenceType: "PROPERTY_PAYMENT",
    dedupeKey: `property-payment:${reference}`,
  });

  return {
    duplicate: false,
    payment: payment.toObject(),
    startsAt,
    expiresAt,
    subscriptionStatus: paymentSubStatus,
    walletBalanceBefore: balanceBefore,
    walletBalanceAfter: balanceAfter,
    walletBalance: balanceAfter,
  };
}

// ---------- Admin Management, Analytics & Fraud Prevention ----------

async function getAdminOverviewAndAnalytics() {
  const [
    statusCounts,
    agentCounts,
    viewStats,
    mostViewed,
    mostActiveAgents,
    totalInquiries,
    openReports,
    revenueSummary,
    dailyRevenue,
    monthlyRevenue,
    pricing,
  ] = await Promise.all([
    Property.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          available: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$verificationStatus", "APPROVED"] },
                    { $in: ["$status", ["APPROVED", "AVAILABLE"]] },
                    { $eq: ["$availabilityStatus", "AVAILABLE"] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          pendingApproval: { $sum: { $cond: [{ $eq: ["$status", "PENDING_APPROVAL"] }, 1, 0] } },
          rejected: { $sum: { $cond: [{ $eq: ["$status", "REJECTED"] }, 1, 0] } },
          rented: {
            $sum: {
              $cond: [
                { $or: [{ $eq: ["$status", "RENTED"] }, { $eq: ["$availabilityStatus", "RENTED"] }] },
                1,
                0,
              ],
            },
          },
          sold: {
            $sum: {
              $cond: [
                { $or: [{ $eq: ["$status", "SOLD"] }, { $eq: ["$availabilityStatus", "SOLD"] }] },
                1,
                0,
              ],
            },
          },
          suspended: { $sum: { $cond: [{ $eq: ["$status", "SUSPENDED"] }, 1, 0] } },
          totalViews: { $sum: "$viewsCount" },
        },
      },
    ]),
    PropertyAgent.aggregate([
      {
        $group: {
          _id: null,
          totalAgents: { $sum: 1 },
          verifiedAgents: { $sum: { $cond: [{ $eq: ["$verificationBadge", true] }, 1, 0] } },
          pendingAgents: { $sum: { $cond: [{ $eq: ["$kycStatus", "PENDING"] }, 1, 0] } },
          suspendedAgents: { $sum: { $cond: [{ $eq: ["$status", "SUSPENDED"] }, 1, 0] } },
        },
      },
    ]),
    Property.aggregate([
      { $group: { _id: "$category", count: { $sum: 1 }, views: { $sum: "$viewsCount" } } },
    ]),
    Property.find({})
      .sort({ viewsCount: -1, createdAt: -1 })
      .limit(10)
      .select("propertyCode title city state price viewsCount inquiriesCount status")
      .lean(),
    Property.aggregate([
      {
        $group: {
          _id: "$agentProfile",
          listingsCount: { $sum: 1 },
          totalViews: { $sum: "$viewsCount" },
          totalInquiries: { $sum: "$inquiriesCount" },
        },
      },
      { $sort: { listingsCount: -1, totalViews: -1 } },
      { $limit: 10 },
      {
        $lookup: {
          from: "property_agents",
          localField: "_id",
          foreignField: "_id",
          as: "agent",
        },
      },
      { $unwind: { path: "$agent", preserveNullAndEmptyArrays: true } },
      {
        $project: {
          agentId: "$_id",
          fullName: "$agent.fullName",
          businessName: "$agent.businessName",
          verificationBadge: "$agent.verificationBadge",
          listingsCount: 1,
          totalViews: 1,
          totalInquiries: 1,
        },
      },
    ]),
    PropertyInquiry.countDocuments({}),
    PropertyReport.countDocuments({ status: { $in: ["OPEN", "UNDER_REVIEW"] } }),
    PropertyListingPayment.aggregate([
      { $match: { status: "SUCCESSFUL" } },
      {
        $group: {
          _id: null,
          totalRevenue: { $sum: "$amount" },
          totalPayments: { $sum: 1 },
        },
      },
    ]),
    PropertyListingPayment.aggregate([
      { $match: { status: "SUCCESSFUL" } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: LAGOS_TZ } },
          revenue: { $sum: "$amount" },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: -1 } },
      { $limit: 30 },
    ]),
    PropertyListingPayment.aggregate([
      { $match: { status: "SUCCESSFUL" } },
      {
        $group: {
          _id: { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: LAGOS_TZ } },
          revenue: { $sum: "$amount" },
          count: { $sum: 1 },
        },
      },
      { $sort: { _id: -1 } },
      { $limit: 12 },
    ]),
    getPricingConfig(),
  ]);

  const sc = statusCounts[0] || {};
  const ac = agentCounts[0] || {};
  const rv = revenueSummary[0] || {};
  const currentMonthKey = new Date(Date.now() + 3600 * 1000).toISOString().slice(0, 7);
  const thisMonthRev = (monthlyRevenue.find((m) => m._id === currentMonthKey) || {}).revenue || 0;

  return {
    overview: {
      totalProperties: sc.total || 0,
      availableProperties: sc.available || 0,
      pendingApproval: sc.pendingApproval || 0,
      rejectedProperties: sc.rejected || 0,
      rentedProperties: sc.rented || 0,
      soldProperties: sc.sold || 0,
      suspendedProperties: sc.suspended || 0,
      totalAgents: ac.totalAgents || 0,
      verifiedAgents: ac.verifiedAgents || 0,
      pendingAgents: ac.pendingAgents || 0,
      suspendedAgents: ac.suspendedAgents || 0,
      openReports,
    },
    analytics: {
      totalPropertyViews: sc.totalViews || 0,
      totalCustomerInquiries: totalInquiries || 0,
      listingRevenue: roundNgn(rv.totalRevenue || 0),
      totalPayments: rv.totalPayments || 0,
      monthlyRevenue: roundNgn(thisMonthRev),
      categoryBreakdown: viewStats,
      mostViewedProperties: mostViewed,
      mostActiveAgents,
      dailyReport: dailyRevenue.reverse(),
      monthlyReport: monthlyRevenue.reverse(),
    },
    pricing,
  };
}

async function listAdminProperties(query = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 25));
  const skip = (page - 1) * limit;

  const filter = {};
  if (query.status && query.status !== "ALL") {
    const st = clean(query.status, 30).toUpperCase();
    if (PROPERTY_STATUSES.includes(st)) filter.status = st;
  }
  if (query.category && query.category !== "ALL") {
    const cat = clean(query.category, 30).toUpperCase();
    if (PROPERTY_CATEGORIES.includes(cat)) filter.category = cat;
  }
  if (query.agentId && mongoose.Types.ObjectId.isValid(query.agentId)) {
    filter.agentProfile = new mongoose.Types.ObjectId(query.agentId);
  }
  const search = clean(query.search, 100);
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: "i" };
    filter.$or = [{ title: rx }, { propertyCode: rx }, { city: rx }, { state: rx }];
  }

  const [docs, total] = await Promise.all([
    Property.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate("agentProfile")
      .lean(),
    Property.countDocuments(filter),
  ]);

  return {
    items: docs.map((d) => projectPropertyCard(d, { includePrivate: true })),
    page,
    limit,
    total,
    pages: Math.max(1, Math.ceil(total / limit)),
  };
}

async function moderateProperty(req, propertyId, action, body = {}) {
  const oid = toObjectId(propertyId, "propertyId");
  const prop = await Property.findById(oid);
  if (!prop) throw serviceError("Property not found.", 404, "PROPERTY_NOT_FOUND");

  const act = clean(action, 30).toUpperCase();
  const reason = clean(body.reason, 400);

  if (act === "APPROVE") {
    const now = new Date();
    prop.verificationStatus = "APPROVED";
    prop.status = "AVAILABLE";
    prop.availabilityStatus = "AVAILABLE";
    prop.rejectionReason = "";
    prop.suspensionReason = "";
    prop.approvedAt = now;
    prop.approvedBy = req.user._id;
    // Start the 14-day Featured period ONLY when the property is approved and published
    if (prop.featuredPendingApproval === true) {
      const days = Math.max(1, Number(prop.featuredDurationDays || 14));
      const featuredUntil = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
      prop.isFeatured = true;
      prop.featuredPendingApproval = false;
      prop.featuredStartedAt = now;
      prop.featuredUntil = featuredUntil;
      await PropertyListingPayment.updateMany(
        {
          property: prop._id,
          paymentType: "FEATURED_LISTING",
          subscriptionStatus: "PENDING_APPROVAL",
        },
        {
          $set: {
            subscriptionStatus: "ACTIVE",
            startsAt: now,
            expiresAt: featuredUntil,
          },
        }
      );
    }
  } else if (act === "REJECT") {
    if (!reason) throw serviceError("Provide a reason when rejecting a property.");
    prop.verificationStatus = "REJECTED";
    prop.status = "REJECTED";
    prop.rejectionReason = reason;
  } else if (act === "SUSPEND") {
    prop.status = "SUSPENDED";
    prop.availabilityStatus = "UNAVAILABLE";
    prop.suspensionReason = reason || "Suspended by Head Office moderation";
  } else if (act === "MARK_SOLD") {
    prop.status = "SOLD";
    prop.availabilityStatus = "SOLD";
  } else if (act === "MARK_RENTED") {
    prop.status = "RENTED";
    prop.availabilityStatus = "RENTED";
  } else if (act === "EDIT") {
    const fields = validatePropertyPayload(body, { isUpdate: true });
    Object.assign(prop, fields);
  } else {
    throw serviceError("Unsupported moderation action.");
  }

  await prop.save();

  await recordAdminAudit({
    req,
    action: `PROPERTY_${act}`,
    targetId: prop._id,
    summary: `Admin ${act} on property ${prop.propertyCode} (${prop.title})`,
    metadata: { reason, status: prop.status },
  });

  if (act === "APPROVE" || act === "REJECT" || act === "SUSPEND") {
    await notifySafe({
      userId: prop.ownerUser,
      title:
        act === "APPROVE"
          ? "Property Listing Approved"
          : act === "REJECT"
          ? "Property Listing Rejected"
          : "Property Listing Suspended",
      message:
        act === "APPROVE"
          ? `Your property "${prop.title}" is now approved and live on ServicePay Properties.`
          : `Your property "${prop.title}" was ${act.toLowerCase()}. ${reason}`,
      type: "MARKETPLACE",
      category: "ACCOUNT",
      reference: String(prop._id),
      referenceType: `PROPERTY_${act}`,
      dedupeKey: `property-mod:${prop._id}:${act}:${Date.now()}`,
    });
  }

  const populated = await Property.findById(prop._id).populate("agentProfile").lean();
  return projectPropertyCard(populated, { includePrivate: true });
}

async function adminDeleteProperty(req, propertyId, reason = "") {
  const oid = toObjectId(propertyId, "propertyId");
  const prop = await Property.findById(oid).lean();
  if (!prop) throw serviceError("Property not found.", 404, "PROPERTY_NOT_FOUND");

  await Promise.all([
    Property.deleteOne({ _id: oid }),
    PropertyFavorite.deleteMany({ property: oid }),
  ]);

  await recordAdminAudit({
    req,
    action: "PROPERTY_DELETED",
    targetId: oid,
    summary: `Deleted property ${prop.propertyCode} (${prop.title})`,
    metadata: { reason: clean(reason, 400) },
  });

  return { deleted: true, propertyId: String(oid) };
}

async function listAdminAgents(query = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 25));
  const skip = (page - 1) * limit;

  const filter = {};
  if (query.kycStatus && query.kycStatus !== "ALL") {
    filter.kycStatus = clean(query.kycStatus, 20).toUpperCase();
  }
  if (query.status && query.status !== "ALL") {
    filter.status = clean(query.status, 20).toUpperCase();
  }
  const search = clean(query.search, 100);
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: "i" };
    filter.$or = [{ fullName: rx }, { businessName: rx }, { phone: rx }, { email: rx }];
  }

  const [agents, total] = await Promise.all([
    PropertyAgent.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    PropertyAgent.countDocuments(filter),
  ]);

  const ids = agents.map((a) => a._id);
  const perf = ids.length
    ? await Property.aggregate([
        { $match: { agentProfile: { $in: ids } } },
        {
          $group: {
            _id: "$agentProfile",
            listingsCount: { $sum: 1 },
            viewsCount: { $sum: "$viewsCount" },
            inquiriesCount: { $sum: "$inquiriesCount" },
          },
        },
      ])
    : [];
  const perfMap = new Map(perf.map((p) => [String(p._id), p]));

  return {
    items: agents.map((a) => {
      const p = perfMap.get(String(a._id)) || {};
      return {
        ...a,
        id: String(a._id),
        listingsCount: p.listingsCount || 0,
        viewsCount: p.viewsCount || 0,
        inquiriesCount: p.inquiriesCount || 0,
      };
    }),
    page,
    limit,
    total,
    pages: Math.max(1, Math.ceil(total / limit)),
  };
}

async function moderateAgent(req, agentId, action, body = {}) {
  const oid = toObjectId(agentId, "agentId");
  const agent = await PropertyAgent.findById(oid);
  if (!agent) throw serviceError("Agent profile not found.", 404, "AGENT_NOT_FOUND");

  const act = clean(action, 30).toUpperCase();
  const reason = clean(body.reason, 400);

  if (act === "VERIFY") {
    agent.kycStatus = "VERIFIED";
    // Only approved Agents receive the Verified Agent badge; Owners are verified without an Agent badge.
    agent.verificationBadge = agent.accountType === "AGENT";
    agent.publicListingEnabled = true;
    agent.status = "ACTIVE";
    agent.rejectionReason = "";
    agent.suspensionReason = "";
    agent.verifiedAt = new Date();
    agent.verifiedBy = req.user._id;
  } else if (act === "REJECT") {
    if (!reason) throw serviceError("Provide a reason when rejecting verification.");
    agent.kycStatus = "REJECTED";
    agent.verificationBadge = false;
    agent.publicListingEnabled = false;
    agent.rejectionReason = reason;
  } else if (act === "SUSPEND") {
    agent.status = "SUSPENDED";
    agent.verificationBadge = false;
    agent.publicListingEnabled = false;
    agent.suspensionReason = reason || "Suspended by Head Office";
  } else if (act === "REACTIVATE") {
    agent.status = "ACTIVE";
    agent.suspensionReason = "";
  } else {
    throw serviceError("Unsupported agent moderation action.");
  }

  await agent.save();

  await recordAdminAudit({
    req,
    action: `PROPERTY_AGENT_${act}`,
    targetId: agent._id,
    summary: `Admin ${act} on property agent ${agent.fullName}`,
    metadata: { reason, kycStatus: agent.kycStatus, status: agent.status },
  });

  await notifySafe({
    userId: agent.user,
    title:
      act === "VERIFY"
        ? "Verified Property Agent Badge Approved"
        : act === "REJECT"
        ? "Agent Verification Rejected"
        : `Property Agent Account ${act === "SUSPEND" ? "Suspended" : "Reactivated"}`,
    message:
      act === "VERIFY"
        ? "Congratulations! Your ServicePay Properties agent profile is now verified."
        : reason || `Your ServicePay Properties account status was updated (${act}).`,
    type: "KYC",
    category: "ACCOUNT",
    reference: String(agent._id),
    referenceType: `PROPERTY_AGENT_${act}`,
    dedupeKey: `property-agent:${agent._id}:${act}:${Date.now()}`,
  });

  return agent.toObject();
}

async function listAdminReports(query = {}) {
  const filter = {};
  if (query.status && query.status !== "ALL") {
    filter.status = clean(query.status, 20).toUpperCase();
  }
  const items = await PropertyReport.find(filter)
    .sort({ createdAt: -1 })
    .limit(100)
    .populate("property", "propertyCode title city state status ownerUser")
    .lean();
  return { items };
}

async function reviewAdminReport(req, reportId, body = {}) {
  const oid = toObjectId(reportId, "reportId");
  const report = await PropertyReport.findById(oid);
  if (!report) throw serviceError("Report not found.", 404, "REPORT_NOT_FOUND");

  const status = clean(body.status || "RESOLVED", 20).toUpperCase();
  if (!["UNDER_REVIEW", "RESOLVED", "DISMISSED"].includes(status)) {
    throw serviceError("Invalid report review status.");
  }

  report.status = status;
  report.adminNotes = clean(body.adminNotes, 1000);
  report.reviewedBy = req.user._id;
  report.reviewedAt = new Date();
  await report.save();

  if (body.suspendListing === true && report.property) {
    await moderateProperty(req, report.property, "SUSPEND", {
      reason: report.adminNotes || `Suspended after fraud report (${report.reason})`,
    });
  }

  await recordAdminAudit({
    req,
    action: "PROPERTY_REPORT_REVIEWED",
    targetId: report._id,
    summary: `Reviewed property report (${status})`,
    metadata: { status, suspendListing: Boolean(body.suspendListing) },
  });

  return report.toObject();
}

async function sendAdminPropertiesAnnouncement(req, body = {}) {
  const title = clean(body.title, 120);
  const message = clean(body.message, 500);
  if (title.length < 3 || message.length < 5) {
    throw serviceError("Title and message are required for announcements.");
  }
  const agents = await PropertyAgent.find({ status: "ACTIVE" }).select("user").lean();
  let sent = 0;
  for (const a of agents) {
    const res = await notifySafe({
      userId: a.user,
      title,
      message,
      type: "GENERAL",
      category: "ACCOUNT",
      reference: `prop-announce-${Date.now()}`,
      referenceType: "PROPERTY_ANNOUNCEMENT",
      dedupeKey: `property-announce:${a.user}:${Date.now()}`,
    });
    if (res) sent += 1;
  }
  await recordAdminAudit({
    req,
    action: "PROPERTY_ANNOUNCEMENT_SENT",
    targetId: "AGENTS",
    summary: `Sent Properties announcement "${title}" to ${sent} active agents`,
  });
  return { targetedAgents: agents.length, delivered: sent };
}

// ---------- Automatic Expiry Processing (Featured 14d & Premium Agent 30d) ----------

async function processExpiredPropertyBenefits(now = new Date()) {
  const soonCutoff = new Date(now.getTime() + EXPIRING_SOON_DAYS * 24 * 60 * 60 * 1000);

  // 1. Expire Featured listings whose 14-day window has ended
  const expiredFeatured = await Property.find({
    isFeatured: true,
    featuredUntil: { $ne: null, $lte: now },
  })
    .select("_id ownerUser title")
    .lean();

  let featuredExpiredCount = 0;
  if (expiredFeatured.length > 0) {
    const ids = expiredFeatured.map((p) => p._id);
    const res = await Property.updateMany(
      { _id: { $in: ids }, isFeatured: true, featuredUntil: { $lte: now } },
      { $set: { isFeatured: false } }
    );
    featuredExpiredCount = res.modifiedCount || ids.length;
    await PropertyListingPayment.updateMany(
      {
        property: { $in: ids },
        paymentType: "FEATURED_LISTING",
        subscriptionStatus: "ACTIVE",
        expiresAt: { $lte: now },
      },
      { $set: { subscriptionStatus: "EXPIRED" } }
    );
  }

  // 2. Expire Premium Agent subscriptions whose 30-day window has ended (preserve all published properties)
  const expiredAgents = await PropertyAgent.find({
    subscriptionPlan: "PREMIUM",
    subscriptionExpiresAt: { $ne: null, $lte: now },
  })
    .select("_id user fullName")
    .lean();

  let premiumExpiredCount = 0;
  if (expiredAgents.length > 0) {
    const agentIds = expiredAgents.map((a) => a._id);
    const userIds = expiredAgents.map((a) => a.user);
    const res = await PropertyAgent.updateMany(
      { _id: { $in: agentIds } },
      { $set: { subscriptionPlan: "FREE", subscriptionStatus: "EXPIRED" } }
    );
    premiumExpiredCount = res.modifiedCount || agentIds.length;
    await Property.updateMany(
      { ownerUser: { $in: userIds } },
      { $set: { isPremiumAgentListing: false } }
    );
    await PropertyListingPayment.updateMany(
      {
        user: { $in: userIds },
        paymentType: "AGENT_SUBSCRIPTION",
        subscriptionStatus: { $in: ["ACTIVE", "EXPIRING_SOON"] },
        expiresAt: { $lte: now },
      },
      { $set: { subscriptionStatus: "EXPIRED" } }
    );
    for (const a of expiredAgents) {
      await notifySafe({
        userId: a.user,
        title: "Premium Agent Subscription Expired",
        message:
          "Your 30-day Premium Agent subscription has expired. Previously published listings remain live; renew with your Transaction PIN to restore unlimited listings and priority placement.",
        type: "MARKETPLACE",
        category: "ACCOUNT",
        reference: String(a._id),
        referenceType: "PROPERTY_SUBSCRIPTION_EXPIRED",
        dedupeKey: `property-sub-expired:${a._id}:${now.toISOString().slice(0, 10)}`,
      });
    }
  }

  // 3. Flag active Premium Agent subscriptions expiring within 5 days as EXPIRING_SOON
  const soonRes = await PropertyAgent.updateMany(
    {
      subscriptionPlan: "PREMIUM",
      subscriptionStatus: "ACTIVE",
      subscriptionExpiresAt: { $gt: now, $lte: soonCutoff },
    },
    { $set: { subscriptionStatus: "EXPIRING_SOON" } }
  );

  return {
    processedAt: now.toISOString(),
    featuredExpiredCount,
    premiumExpiredCount,
    expiringSoonFlagged: soonRes?.modifiedCount || 0,
  };
}

let _propertyExpiryTimer = null;
function startPropertyExpiryWorker(intervalMs = 10 * 60 * 1000) {
  if (_propertyExpiryTimer) return _propertyExpiryTimer;
  processExpiredPropertyBenefits().catch((err) => {
    console.warn("[PropertyExpiryWorker] initial sweep skipped:", err.message);
  });
  _propertyExpiryTimer = setInterval(() => {
    processExpiredPropertyBenefits().catch((err) => {
      console.warn("[PropertyExpiryWorker] sweep error:", err.message);
    });
  }, intervalMs);
  _propertyExpiryTimer.unref?.();
  return _propertyExpiryTimer;
}

// ---------- Admin Plans, Subscriptions & Payment History ----------

async function getAdminPlansAndPayments(query = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 30));
  const skip = (page - 1) * limit;

  const paymentFilter = {};
  if (query.paymentType && query.paymentType !== "ALL") {
    const pt = clean(query.paymentType, 40).toUpperCase();
    if (["BASIC_LISTING", "FEATURED_LISTING", "AGENT_SUBSCRIPTION", "PROMOTIONAL_AD"].includes(pt)) {
      paymentFilter.paymentType = pt;
    }
  }
  if (query.startDate || query.endDate) {
    paymentFilter.createdAt = {};
    if (query.startDate) {
      const sd = new Date(query.startDate);
      if (!Number.isNaN(sd.getTime())) paymentFilter.createdAt.$gte = sd;
    }
    if (query.endDate) {
      const ed = new Date(query.endDate);
      if (!Number.isNaN(ed.getTime())) {
        if (String(query.endDate).length <= 10) ed.setUTCHours(23, 59, 59, 999);
        paymentFilter.createdAt.$lte = ed;
      }
    }
    if (Object.keys(paymentFilter.createdAt).length === 0) delete paymentFilter.createdAt;
  }

  const search = clean(query.search, 100);
  if (search) {
    const rx = { $regex: escapeRegex(search), $options: "i" };
    const matchedAgents = await PropertyAgent.find({
      $or: [{ fullName: rx }, { businessName: rx }, { email: rx }, { phone: rx }],
    })
      .select("_id")
      .lean();
    const matchedProps = await Property.find({
      $or: [{ title: rx }, { propertyCode: rx }],
    })
      .select("_id")
      .lean();
    paymentFilter.$or = [
      { reference: rx },
      { walletTransactionRef: rx },
      ...(matchedAgents.length ? [{ agentProfile: { $in: matchedAgents.map((a) => a._id) } }] : []),
      ...(matchedProps.length ? [{ property: { $in: matchedProps.map((p) => p._id) } }] : []),
    ];
  }

  const [payments, totalPayments, breakdownAgg, allAgents, pricing, pricingAuditLogs] =
    await Promise.all([
      PropertyListingPayment.find(paymentFilter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate("agentProfile", "fullName businessName email phone accountType agentCode")
        .populate("property", "propertyCode title city state")
        .lean(),
      PropertyListingPayment.countDocuments(paymentFilter),
      PropertyListingPayment.aggregate([
        { $match: { status: "SUCCESSFUL" } },
        {
          $group: {
            _id: "$paymentType",
            revenue: { $sum: "$amount" },
            count: { $sum: 1 },
          },
        },
      ]),
      PropertyAgent.find({
        $or: [
          { subscriptionPlan: "PREMIUM" },
          { subscriptionStatus: { $in: ["ACTIVE", "EXPIRING_SOON", "EXPIRED", "CANCELLED"] } },
          { subscriptionExpiresAt: { $ne: null } },
        ],
      })
        .sort({ subscriptionExpiresAt: -1, updatedAt: -1 })
        .limit(200)
        .lean(),
      getPricingConfig(),
      AdminAuditLog.find({ action: "PROPERTY_PRICING_UPDATED" })
        .sort({ createdAt: -1 })
        .limit(15)
        .lean()
        .catch(() => []),
    ]);

  const now = new Date();
  const byType = new Map(breakdownAgg.map((b) => [b._id, b]));
  const totalRevenue = roundNgn(
    breakdownAgg.reduce((acc, b) => acc + Number(b.revenue || 0), 0)
  );

  let subscriptions = allAgents.map((a) => {
    const sub = computeSubscriptionLifecycle(a, now);
    return {
      agentId: String(a._id),
      userId: String(a.user),
      agentCode: a.agentCode || "",
      accountType: a.accountType || "AGENT",
      fullName: a.fullName || "",
      businessName: a.businessName || "",
      email: a.email || "",
      phone: a.phone || "",
      plan: sub.plan,
      status: sub.status,
      isActive: sub.isActive,
      startedAt: sub.startedAt,
      expiresAt: sub.expiresAt,
      remainingDays: sub.remainingDays,
    };
  });

  const activeCount = subscriptions.filter((s) => s.status === "ACTIVE").length;
  const expiringSoonCount = subscriptions.filter((s) => s.status === "EXPIRING_SOON").length;
  const expiredCount = subscriptions.filter((s) => s.status === "EXPIRED").length;
  const cancelledCount = subscriptions.filter((s) => s.status === "CANCELLED").length;

  const subFilter = clean(query.subscriptionStatus, 30).toUpperCase();
  if (subFilter && subFilter !== "ALL") {
    subscriptions = subscriptions.filter((s) => s.status === subFilter);
  }
  if (search) {
    const q = search.toLowerCase();
    subscriptions = subscriptions.filter(
      (s) =>
        s.fullName.toLowerCase().includes(q) ||
        s.businessName.toLowerCase().includes(q) ||
        s.email.toLowerCase().includes(q) ||
        s.phone.toLowerCase().includes(q) ||
        s.agentCode.toLowerCase().includes(q)
    );
  }

  return {
    summary: {
      totalRevenue,
      basicListingRevenue: roundNgn(byType.get("BASIC_LISTING")?.revenue || 0),
      basicListingCount: byType.get("BASIC_LISTING")?.count || 0,
      featuredListingRevenue: roundNgn(byType.get("FEATURED_LISTING")?.revenue || 0),
      featuredListingCount: byType.get("FEATURED_LISTING")?.count || 0,
      premiumSubscriptionRevenue: roundNgn(byType.get("AGENT_SUBSCRIPTION")?.revenue || 0),
      premiumSubscriptionCount: byType.get("AGENT_SUBSCRIPTION")?.count || 0,
      activeSubscriptionsCount: activeCount,
      expiringSoonSubscriptionsCount: expiringSoonCount,
      expiredSubscriptionsCount: expiredCount,
      cancelledSubscriptionsCount: cancelledCount,
    },
    payments: payments.map((p) => ({
      id: String(p._id),
      reference: p.reference,
      paymentType: p.paymentType,
      planType: p.planType || p.paymentType,
      accountType: p.accountType || p.agentProfile?.accountType || "AGENT",
      amount: Number(p.amount || 0),
      currency: p.currency || "NGN",
      status: p.status,
      subscriptionStatus: p.subscriptionStatus || "ONE_TIME",
      durationDays: Number(p.durationDays || 0),
      startsAt: p.startsAt || null,
      expiresAt: p.expiresAt || null,
      walletBalanceBefore: p.walletBalanceBefore,
      walletBalanceAfter: p.walletBalanceAfter,
      createdAt: p.createdAt,
      agent: p.agentProfile
        ? {
            id: String(p.agentProfile._id),
            fullName: p.agentProfile.fullName || "",
            businessName: p.agentProfile.businessName || "",
            email: p.agentProfile.email || "",
            phone: p.agentProfile.phone || "",
            accountType: p.agentProfile.accountType || "AGENT",
          }
        : null,
      property: p.property
        ? {
            id: String(p.property._id),
            propertyCode: p.property.propertyCode || "",
            title: p.property.title || "",
            city: p.property.city || "",
            state: p.property.state || "",
          }
        : null,
    })),
    pagination: {
      page,
      limit,
      total: totalPayments,
      pages: Math.max(1, Math.ceil(totalPayments / limit)),
    },
    subscriptions,
    pricing,
    pricingAuditLogs: pricingAuditLogs.map((log) => ({
      id: String(log._id),
      adminEmail: log.adminEmail || "",
      summary: log.summary || "",
      createdAt: log.createdAt,
    })),
  };
}

module.exports = {
  OFFICIAL_PRICING_DEFAULTS,
  computeSubscriptionLifecycle,
  isAgentPremiumActive,
  getPricingConfig,
  updatePricingConfig,
  searchPublicProperties,
  getPropertyDetails,
  registerOrUpdateAgentProfile,
  getAgentDashboard,
  createPropertyListing,
  updateOwnPropertyListing,
  deleteOwnPropertyListing,
  toggleFavorite,
  listUserFavorites,
  submitPropertyInquiry,
  replyToInquiry,
  reportPropertyListing,
  payForPropertyService,
  processExpiredPropertyBenefits,
  startPropertyExpiryWorker,
  getAdminOverviewAndAnalytics,
  getAdminPlansAndPayments,
  listAdminProperties,
  moderateProperty,
  adminDeleteProperty,
  listAdminAgents,
  moderateAgent,
  listAdminReports,
  reviewAdminReport,
  sendAdminPropertiesAnnouncement,
};
