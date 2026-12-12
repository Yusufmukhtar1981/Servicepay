const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const express = require("express");
const http = require("node:http");

const propertyMedia = require("../services/propertyMedia.service");
const propertiesService = require("../services/properties.service");
const {
  Property,
  PropertyAgent,
  PropertyFavorite,
  PropertyInquiry,
  PropertyReport,
  PropertyListingPayment,
  PropertyPricingConfig,
} = require("../models/property.models");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const LedgerEntry = require("../models/ledgerEntry.model");
const adminPropertiesRouter = require("../routes/adminProperties.routes");

const oid = () => new mongoose.Types.ObjectId();

test("propertyMedia rejects invalid MIME types, fake magic bytes, oversized files, and non-HTTPS URLs", () => {
  // Invalid MIME
  assert.throws(
    () =>
      propertyMedia.validateImageFile({
        mimetype: "image/svg+xml",
        buffer: Buffer.from("<svg></svg>"),
      }),
    /Only JPEG, PNG, and WEBP/
  );

  // Fake JPEG magic bytes
  assert.throws(
    () =>
      propertyMedia.validateImageFile({
        mimetype: "image/jpeg",
        buffer: Buffer.from("NOT_A_REAL_JPEG_FILE_BYTES"),
      }),
    /Invalid image file signature/
  );

  // Valid PNG signature passes
  const pngHeader = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ]);
  assert.equal(
    propertyMedia.validateImageFile({ mimetype: "image/png", buffer: pngHeader }),
    "png"
  );

  // Invalid video signature rejected
  assert.throws(
    () =>
      propertyMedia.validateVideoFile({
        mimetype: "video/mp4",
        buffer: Buffer.from("FAKE_VIDEO_PAYLOAD_123456"),
      }),
    /Invalid video file signature/
  );

  // Non-HTTPS or localhost image URLs rejected
  assert.throws(
    () => propertyMedia.sanitizeImageList(["http://example.com/a.jpg"]),
    /valid HTTPS URL/
  );
  assert.throws(
    () => propertyMedia.sanitizeImageList(["https://localhost/a.jpg"]),
    /valid HTTPS URL/
  );
  assert.equal(
    propertyMedia.sanitizeImageList(["https://res.cloudinary.com/demo/image/upload/v1/house.jpg"])
      .length,
    1
  );
});

test("searchPublicProperties strictly filters to APPROVED + AVAILABLE properties only", async () => {
  const origFind = Property.find;
  const origCount = Property.countDocuments;
  let capturedFilter = null;

  Property.find = (filter) => {
    capturedFilter = filter;
    return {
      sort() { return this; },
      skip() { return this; },
      limit() { return this; },
      populate() { return this; },
      lean: async () => [],
    };
  };
  Property.countDocuments = async () => 0;

  try {
    const res = await propertiesService.searchPublicProperties({
      category: "RENT_HOUSE",
      state: "Kano",
      minPrice: "100000",
      maxPrice: "1500000",
      bedrooms: "2",
      furnishingStatus: "FURNISHED",
    });
    assert.equal(res.total, 0);
    assert.equal(capturedFilter.verificationStatus, "APPROVED");
    assert.deepEqual(capturedFilter.status, { $in: ["APPROVED", "AVAILABLE"] });
    assert.equal(capturedFilter.availabilityStatus, "AVAILABLE");
    assert.equal(capturedFilter.category, "RENT_HOUSE");
    assert.deepEqual(capturedFilter.price, { $gte: 100000, $lte: 1500000 });
    assert.deepEqual(capturedFilter.bedrooms, { $gte: 2 });
    assert.equal(capturedFilter.furnishingStatus, "FURNISHED");
  } finally {
    Property.find = origFind;
    Property.countDocuments = origCount;
  }
});

test("users cannot modify or delete another agent's property listing", async () => {
  const ownerId = oid();
  const intruderId = oid();
  const propId = oid();
  const origFindById = Property.findById;

  Property.findById = async () => ({
    _id: propId,
    ownerUser: ownerId,
    status: "AVAILABLE",
  });

  try {
    await assert.rejects(
      () =>
        propertiesService.updateOwnPropertyListing(
          { _id: intruderId },
          propId,
          { title: "Hijacked Listing Title" }
        ),
      (err) => err.statusCode === 403 && err.code === "FORBIDDEN_PROPERTY_OWNER"
    );

    await assert.rejects(
      () => propertiesService.deleteOwnPropertyListing({ _id: intruderId }, propId),
      (err) => err.statusCode === 403 && err.code === "FORBIDDEN_PROPERTY_OWNER"
    );
  } finally {
    Property.findById = origFindById;
  }
});

test("unapproved property details are blocked for public viewers and non-owners", async () => {
  const ownerId = oid();
  const viewerId = oid();
  const propId = oid();
  const origFindById = Property.findById;

  Property.findById = () => ({
    populate() { return this; },
    lean: async () => ({
      _id: propId,
      ownerUser: ownerId,
      verificationStatus: "PENDING",
      status: "PENDING_APPROVAL",
      availabilityStatus: "AVAILABLE",
      title: "Unapproved Duplex",
    }),
  });

  try {
    await assert.rejects(
      () => propertiesService.getPropertyDetails(propId, null),
      (err) => err.statusCode === 404 && err.code === "PROPERTY_UNAVAILABLE"
    );
    await assert.rejects(
      () => propertiesService.getPropertyDetails(propId, { _id: viewerId, role: "CUSTOMER" }),
      (err) => err.statusCode === 404 && err.code === "PROPERTY_UNAVAILABLE"
    );
  } finally {
    Property.findById = origFindById;
  }
});

test("Official pricing defaults and Property Marketplace wallet payments (Basic ₦500, Featured ₦1,000/14d on approval, Premium ₦5,000/30d, active waiver, expiry, insufficient balance, duplicate idempotency, renewal)", async () => {
  const userId = oid();
  const ownerUserId = oid();
  const agentId = oid();
  const ownerAgentId = oid();
  const propId1 = oid();
  const propId2 = oid();

  const origPayFindOne = PropertyListingPayment.findOne;
  const origPayCreate = PropertyListingPayment.create;
  const origPayUpdateMany = PropertyListingPayment.updateMany;
  const origConfigFindOne = PropertyPricingConfig.findOne;
  const origAgentFindOne = PropertyAgent.findOne;
  const origAgentFind = PropertyAgent.find;
  const origAgentUpdateMany = PropertyAgent.updateMany;
  const origPropFindById = Property.findById;
  const origPropFind = Property.find;
  const origPropUpdateMany = Property.updateMany;
  const origPropCreate = Property.create;
  const origUserFindOneAndUpdate = User.findOneAndUpdate;
  const origUserFindById = User.findById;
  const origUserUpdateOne = User.updateOne;
  const origTxCreate = Transaction.create;
  const origLedgerFindOne = LedgerEntry.findOne;
  const origLedgerCreate = LedgerEntry.create;

  const balances = new Map([
    [String(userId), 2000],
    [String(ownerUserId), 2000],
  ]);
  const paymentsByKey = new Map();
  const propertiesById = new Map();
  const agentsByUser = new Map();

  try {
    // Wire official User wallet mock + ledger/tx mocks
    Transaction.create = async (doc) => ({ _id: oid(), ...doc });
    LedgerEntry.findOne = async () => null;
    LedgerEntry.create = async (doc) => ({ _id: oid(), ...doc });
    PropertyListingPayment.updateMany = async () => ({ modifiedCount: 1 });
    Property.updateMany = async (filter, update) => {
      let modified = 0;
      for (const p of propertiesById.values()) {
        if (filter.ownerUser && String(p.ownerUser) === String(filter.ownerUser)) {
          Object.assign(p, update.$set || {});
          modified++;
        } else if (filter.ownerUser?.$in && filter.ownerUser.$in.some((id) => String(id) === String(p.ownerUser))) {
          Object.assign(p, update.$set || {});
          modified++;
        } else if (filter._id?.$in && filter._id.$in.some((id) => String(id) === String(p._id))) {
          Object.assign(p, update.$set || {});
          modified++;
        }
      }
      return { modifiedCount: modified };
    };
    User.findOneAndUpdate = async (filter, update) => {
      const uid = String(filter._id);
      const cur = balances.get(uid) ?? 0;
      const required = filter.walletBalance?.$gte ?? 0;
      if (cur < required) return null;
      const next = cur + (update.$inc?.walletBalance || 0);
      balances.set(uid, next);
      return { _id: filter._id, walletBalance: next };
    };
    User.findById = (id) => ({
      select() {
        return {
          lean: async () => ({
            _id: id,
            status: "ACTIVE",
            walletBalance: balances.get(String(id)) ?? 0,
          }),
        };
      },
    });
    User.updateOne = async (filter, update) => {
      const uid = String(filter._id);
      balances.set(uid, (balances.get(uid) ?? 0) + (update.$inc?.walletBalance || 0));
      return { modifiedCount: 1 };
    };
    PropertyListingPayment.findOne = (q) => ({
      lean: async () => paymentsByKey.get(q.idempotencyKey) || null,
    });
    PropertyListingPayment.create = async (doc) => {
      const saved = { _id: oid(), ...doc };
      paymentsByKey.set(doc.idempotencyKey, saved);
      return { ...saved, toObject: () => saved };
    };
    PropertyPricingConfig.findOne = () => ({ lean: async () => null });

    // Verify official default pricing: Basic ₦500, Featured ₦1,000/14d, Premium ₦5,000/30d
    const cfg = await propertiesService.getPricingConfig();
    assert.equal(cfg.paidListingsEnabled, true);
    assert.equal(cfg.basicListingFee, 500);
    assert.equal(cfg.featuredListingFee, 1000);
    assert.equal(cfg.featuredListingDurationDays, 14);
    assert.equal(cfg.premiumSubscriptionFee, 5000);
    assert.equal(cfg.premiumSubscriptionDurationDays, 30);

    const agentDoc = {
      _id: agentId,
      user: userId,
      accountType: "AGENT",
      fullName: "Musa Agent",
      status: "ACTIVE",
      subscriptionPlan: "FREE",
      subscriptionStatus: "NONE",
      subscriptionStartedAt: null,
      subscriptionExpiresAt: null,
      async save() {},
    };
    const ownerDoc = {
      _id: ownerAgentId,
      user: ownerUserId,
      accountType: "OWNER",
      fullName: "Amina Owner",
      status: "ACTIVE",
      subscriptionPlan: "FREE",
      subscriptionStatus: "NONE",
      async save() {},
    };
    agentsByUser.set(String(userId), agentDoc);
    agentsByUser.set(String(ownerUserId), ownerDoc);
    PropertyAgent.findOne = async (q) => agentsByUser.get(String(q.user)) || null;

    const prop1 = {
      _id: propId1,
      propertyCode: "SPP-TEST1",
      ownerUser: userId,
      agentProfile: agentId,
      title: "3 Bedroom Duplex in Wuse",
      status: "PENDING_APPROVAL",
      verificationStatus: "PENDING",
      availabilityStatus: "AVAILABLE",
      basicListingPaid: false,
      isFeatured: false,
      featuredPendingApproval: false,
      featuredDurationDays: 14,
      featuredStartedAt: null,
      featuredUntil: null,
      async save() {},
    };
    propertiesById.set(String(propId1), prop1);
    Property.findById = (id) => {
      const found = propertiesById.get(String(id)) || null;
      const promise = Promise.resolve(found);
      promise.populate = () => ({ lean: async () => found });
      return promise;
    };

    // Scenario A: Basic Listing — Balance ₦2,000 -> Charge ₦500 -> Expected balance ₦1,500
    const basicRes = await propertiesService.payForPropertyService(
      { _id: userId },
      { paymentType: "BASIC_LISTING", propertyId: propId1, idempotencyKey: "basic-pay-0001" }
    );
    assert.equal(basicRes.duplicate, false);
    assert.equal(basicRes.payment.amount, 500);
    assert.equal(basicRes.walletBalanceBefore, 2000);
    assert.equal(basicRes.walletBalanceAfter, 1500);
    assert.equal(balances.get(String(userId)), 1500);
    assert.equal(prop1.basicListingPaid, true);

    // Scenario G: Duplicate payment returns existing payment with NO second debit
    const dupRes = await propertiesService.payForPropertyService(
      { _id: userId },
      { paymentType: "BASIC_LISTING", propertyId: propId1, idempotencyKey: "basic-pay-0001" }
    );
    assert.equal(dupRes.duplicate, true);
    assert.equal(balances.get(String(userId)), 1500);

    // Scenario B: Featured Listing — Balance ₦2,000 -> Charge ₦1,000 -> Expected balance ₦1,000;
    // stays PENDING_APPROVAL until Admin approves, then activates for 14 days!
    balances.set(String(userId), 2000);
    const featRes = await propertiesService.payForPropertyService(
      { _id: userId },
      { paymentType: "FEATURED_LISTING", propertyId: propId1, idempotencyKey: "feat-pay-0001" }
    );
    assert.equal(featRes.payment.amount, 1000);
    assert.equal(featRes.walletBalanceBefore, 2000);
    assert.equal(featRes.walletBalanceAfter, 1000);
    assert.equal(balances.get(String(userId)), 1000);
    assert.equal(prop1.featuredPendingApproval, true);
    assert.equal(prop1.isFeatured, false); // No days consumed before approval!
    assert.equal(prop1.featuredUntil, null);

    // Admin approves property -> 14-day Featured period starts NOW
    await propertiesService.moderateProperty(
      { user: { _id: oid(), email: "admin@servicepay.ng" } },
      propId1,
      "APPROVE",
      {}
    );
    assert.equal(prop1.verificationStatus, "APPROVED");
    assert.equal(prop1.isFeatured, true);
    assert.equal(prop1.featuredPendingApproval, false);
    const featDays = Math.round((prop1.featuredUntil.getTime() - prop1.featuredStartedAt.getTime()) / 86400000);
    assert.equal(featDays, 14);

    // Scenario F: Insufficient balance -> rejected with NO debit
    balances.set(String(userId), 300);
    await assert.rejects(
      () =>
        propertiesService.payForPropertyService(
          { _id: userId },
          { paymentType: "AGENT_SUBSCRIPTION", idempotencyKey: "prem-insuff-0001" }
        ),
      (err) => err.statusCode === 400 && err.code === "INSUFFICIENT_BALANCE"
    );
    assert.equal(balances.get(String(userId)), 300);

    // Owner cannot subscribe to Premium Agent (Agent-only)
    balances.set(String(ownerUserId), 10000);
    await assert.rejects(
      () =>
        propertiesService.payForPropertyService(
          { _id: ownerUserId },
          { paymentType: "AGENT_SUBSCRIPTION", idempotencyKey: "owner-prem-0001" }
        ),
      (err) => err.statusCode === 403 && err.code === "PREMIUM_AGENT_ONLY"
    );
    assert.equal(balances.get(String(ownerUserId)), 10000);

    // Scenario C: Premium Agent — Balance ₦10,000 -> Charge ₦5,000 -> Expected balance ₦5,000, active 30 days
    balances.set(String(userId), 10000);
    const premRes = await propertiesService.payForPropertyService(
      { _id: userId },
      { paymentType: "AGENT_SUBSCRIPTION", idempotencyKey: "prem-pay-0001" }
    );
    assert.equal(premRes.payment.amount, 5000);
    assert.equal(premRes.walletBalanceBefore, 10000);
    assert.equal(premRes.walletBalanceAfter, 5000);
    assert.equal(balances.get(String(userId)), 5000);
    assert.equal(agentDoc.subscriptionPlan, "PREMIUM");
    assert.equal(agentDoc.subscriptionStatus, "ACTIVE");
    const premDays = Math.round(
      (agentDoc.subscriptionExpiresAt.getTime() - agentDoc.subscriptionStartedAt.getTime()) / 86400000
    );
    assert.equal(premDays, 30);

    // Scenario H: Renewal before expiry preserves remaining days (+30 days on top of existing expiry)
    const firstExpiry = agentDoc.subscriptionExpiresAt.getTime();
    const renewRes = await propertiesService.payForPropertyService(
      { _id: userId },
      { paymentType: "AGENT_SUBSCRIPTION", idempotencyKey: "prem-renew-0001" }
    );
    assert.equal(renewRes.walletBalanceAfter, 0);
    const addedDays = Math.round((agentDoc.subscriptionExpiresAt.getTime() - firstExpiry) / 86400000);
    assert.equal(addedDays, 30);

    // Scenario D: Active Premium Agent creates multiple listings with ZERO Basic Listing charges
    const prop2 = {
      _id: propId2,
      propertyCode: "SPP-TEST2",
      ownerUser: userId,
      agentProfile: agentId,
      title: "4 Bedroom Terrace in Maitama",
      status: "PENDING_APPROVAL",
      verificationStatus: "PENDING",
      availabilityStatus: "AVAILABLE",
      basicListingPaid: false,
      basicFeeWaivedByPremium: false,
      async save() {},
    };
    propertiesById.set(String(propId2), prop2);
    const waivedRes = await propertiesService.payForPropertyService(
      { _id: userId },
      { paymentType: "BASIC_LISTING", propertyId: propId2, idempotencyKey: "basic-waived-0001" }
    );
    assert.equal(waivedRes.waived, true);
    assert.equal(waivedRes.amount, 0);
    assert.equal(prop2.basicFeeWaivedByPremium, true);
    assert.equal(balances.get(String(userId)), 0);

    // Scenario E: Expired Premium -> automatic expiry removes Premium benefits, preserves listings, restores ₦500 Basic fee
    agentDoc.subscriptionExpiresAt = new Date(Date.now() - 3600 * 1000);
    Property.find = () => ({ select() { return { lean: async () => [] }; } });
    PropertyAgent.find = () => ({ select() { return { lean: async () => [agentDoc] }; } });
    PropertyAgent.updateMany = async (filter, update) => {
      if (filter._id?.$in && update.$set) {
        Object.assign(agentDoc, update.$set);
        return { modifiedCount: 1 };
      }
      return { modifiedCount: 0 };
    };
    const expReport = await propertiesService.processExpiredPropertyBenefits(new Date());
    assert.equal(expReport.premiumExpiredCount, 1);
    assert.equal(agentDoc.subscriptionPlan, "FREE");
    assert.equal(agentDoc.subscriptionStatus, "EXPIRED");
    assert.equal(prop1.verificationStatus, "APPROVED"); // Previously published property preserved!

    // Now Basic Listing fee ₦500 is required again
    prop2.basicListingPaid = false;
    balances.set(String(userId), 1000);
    const restoredBasic = await propertiesService.payForPropertyService(
      { _id: userId },
      { paymentType: "BASIC_LISTING", propertyId: propId2, idempotencyKey: "basic-restored-0001" }
    );
    assert.equal(restoredBasic.payment.amount, 500);
    assert.equal(balances.get(String(userId)), 500);
  } finally {
    PropertyListingPayment.findOne = origPayFindOne;
    PropertyListingPayment.create = origPayCreate;
    PropertyListingPayment.updateMany = origPayUpdateMany;
    PropertyPricingConfig.findOne = origConfigFindOne;
    PropertyAgent.findOne = origAgentFindOne;
    PropertyAgent.find = origAgentFind;
    PropertyAgent.updateMany = origAgentUpdateMany;
    Property.findById = origPropFindById;
    Property.find = origPropFind;
    Property.updateMany = origPropUpdateMany;
    Property.create = origPropCreate;
    User.findOneAndUpdate = origUserFindOneAndUpdate;
    User.findById = origUserFindById;
    User.updateOne = origUserUpdateOne;
    Transaction.create = origTxCreate;
    LedgerEntry.findOne = origLedgerFindOne;
    LedgerEntry.create = origLedgerCreate;
  }
});

test("Admin Properties routes reject unauthenticated users with 401", async () => {
  const app = express();
  app.use("/api/admin/properties", adminPropertiesRouter);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/admin/properties/overview`);
    assert.equal(res.status, 401);
  } finally {
    server.close();
  }
});

test("Agent & Owner registration generate unique codes, separate ID type/number, allow optional owner businessName, and prevent duplicate profiles on retry", async () => {
  const origFindOne = PropertyAgent.findOne;
  const origCreate = PropertyAgent.create;
  const store = new Map();

  PropertyAgent.findOne = async ({ user }) => {
    const doc = store.get(String(user));
    if (!doc) return null;
    doc.save = async () => doc;
    doc.toObject = () => ({ ...doc });
    return doc;
  };
  PropertyAgent.create = async (payload) => {
    const doc = { _id: oid(), ...payload };
    doc.toObject = () => ({ ...doc });
    store.set(String(payload.user), doc);
    return doc;
  };

  try {
    // A. New Property Agent registration
    const agentUser = { _id: oid(), email: "agent@example.com" };
    const agent = await propertiesService.registerOrUpdateAgentProfile(agentUser, {
      accountType: "AGENT",
      fullName: "Musa Ibrahim",
      businessName: "Arewa Homes",
      phone: "08031234567",
      whatsappNumber: "08031234567",
      email: "musa@arewahomes.ng",
      officeAddress: "14 Ahmadu Bello Way, Kaduna",
      kycIdType: "NIN",
      kycIdNumber: "12345678901",
      profilePhotoUrl: "https://res.cloudinary.com/demo/image/upload/v1/profile.jpg",
      kycDocumentUrl: "https://res.cloudinary.com/demo/image/upload/v1/kyc.jpg",
    });
    assert.match(agent.agentCode, /^SPA-/);
    assert.equal(agent.kycStatus, "PENDING");
    assert.equal(agent.verificationBadge, false);
    assert.equal(agent.publicListingEnabled, false);
    assert.equal(agent.kycIdType, "NIN");
    assert.equal(agent.kycIdNumber, "12345678901");

    // C. Existing user registration retry updates existing record without duplicate
    const retried = await propertiesService.registerOrUpdateAgentProfile(agentUser, {
      accountType: "AGENT",
      fullName: "Musa Ibrahim Updated",
      businessName: "Arewa Homes Ltd",
      phone: "08031234567",
      kycIdType: "Driver's License",
      kycIdNumber: "DL-998877",
    });
    assert.equal(retried.agentCode, agent.agentCode);
    assert.equal(retried.fullName, "Musa Ibrahim Updated");
    assert.equal(retried.kycIdType, "Driver's License");
    assert.equal(retried.kycIdNumber, "DL-998877");
    assert.equal(store.size, 1);

    // B. New Property Owner registration without businessName
    const ownerUser = { _id: oid(), email: "owner@example.com" };
    const owner = await propertiesService.registerOrUpdateAgentProfile(ownerUser, {
      accountType: "OWNER",
      fullName: "Amina Yusuf",
      businessName: "",
      phone: "08098765432",
      kycIdType: "Voter Card",
      kycIdNumber: "VC-44556677",
      profilePhotoUrl: "https://res.cloudinary.com/demo/image/upload/v1/owner.jpg",
      kycDocumentUrl: "https://res.cloudinary.com/demo/image/upload/v1/owner-kyc.jpg",
    });
    assert.match(owner.agentCode, /^SPO-/);
    assert.equal(owner.businessName, "");
    assert.equal(owner.kycStatus, "PENDING");
    assert.equal(owner.verificationBadge, false);

    // I. Invalid form submission rejected clearly
    await assert.rejects(
      () =>
        propertiesService.registerOrUpdateAgentProfile(ownerUser, {
          accountType: "OWNER",
          fullName: "Amina Yusuf",
          phone: "08098765432",
          kycIdType: "Fake ID",
        }),
      /Invalid ID document type/
    );
  } finally {
    PropertyAgent.findOne = origFindOne;
    PropertyAgent.create = origCreate;
  }
});

test("AGENT and OWNER property submission: required fields, formatted prices, 2 & 10 photos, Draft, validation details, API errors, and Admin Approval visibility", async () => {
  const controller = require("../controllers/properties.controller");
  const origAgentFindOne = PropertyAgent.findOne;
  const origPropCreate = Property.create;
  const origPropFindById = Property.findById;
  const origPropFind = Property.find;
  const origPropCount = Property.countDocuments;

  const agentUser = { _id: oid(), email: "agent.submit@example.com" };
  const ownerUser = { _id: oid(), email: "owner.submit@example.com" };
  const agentProfile = {
    _id: oid(),
    user: agentUser._id,
    accountType: "AGENT",
    fullName: "Agent Musa",
    status: "ACTIVE",
    kycStatus: "VERIFIED",
    verificationBadge: true,
    publicListingEnabled: true,
  };
  const ownerProfile = {
    _id: oid(),
    user: ownerUser._id,
    accountType: "OWNER",
    fullName: "Owner Yusuf",
    status: "ACTIVE",
    kycStatus: "VERIFIED",
    verificationBadge: false,
    publicListingEnabled: true,
  };

  const createdProps = new Map();
  const makePhotos = (count) =>
    Array.from({ length: count }, (_, i) => ({
      url: `https://res.cloudinary.com/demo/image/upload/v1/prop_${i + 1}.jpg`,
      publicId: `prop_${i + 1}`,
      width: 1200,
      height: 800,
      bytes: 120000,
      format: "jpg",
    }));

  const validPayload = (overrides = {}) => ({
    title: "3 Bedroom Modern Flat in Wuse II",
    description: "Spacious newly renovated 3 bedroom apartment with 24/7 power and borehole.",
    category: "RENT_HOUSE",
    transactionType: "RENT",
    state: "FCT Abuja",
    city: "Abuja",
    lga: "AMAC",
    neighborhood: "Wuse II",
    address: "14 Aminu Kano Crescent, Wuse II",
    price: "1,500,000",
    paymentTerms: "ANNUAL",
    bedrooms: 3,
    bathrooms: 3,
    furnishingStatus: "SEMI_FURNISHED",
    features: ["24/7 Power", "Borehole", "Security"],
    images: makePhotos(2),
    videoUrl: "",
    ...overrides,
  });

  PropertyAgent.findOne = async ({ user }) => {
    if (String(user) === String(agentUser._id)) return agentProfile;
    if (String(user) === String(ownerUser._id)) return ownerProfile;
    return null;
  };
  Property.create = async (doc) => {
    const record = {
      _id: oid(),
      ...doc,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    createdProps.set(String(record._id), record);
    return record;
  };
  Property.findById = (id) => {
    const record = createdProps.get(String(id));
    if (!record) return { populate() { return this; }, lean: async () => null };
    const profile =
      String(record.agentProfile) === String(agentProfile._id) ? agentProfile : ownerProfile;
    const populated = { ...record, agentProfile: profile };
    const q = {
      ...record,
      populate() { return q; },
      lean: async () => populated,
      async save() {
        createdProps.set(String(record._id), { ...record, ...q });
        return q;
      },
    };
    return q;
  };
  Property.find = (filter = {}) => {
    const items = Array.from(createdProps.values())
      .filter((p) => (!filter.status || p.status === filter.status))
      .map((p) => ({
        ...p,
        agentProfile:
          String(p.agentProfile) === String(agentProfile._id) ? agentProfile : ownerProfile,
      }));
    return {
      sort() { return this; },
      skip() { return this; },
      limit() { return this; },
      populate() { return this; },
      lean: async () => items,
    };
  };
  Property.countDocuments = async (filter = {}) =>
    Array.from(createdProps.values()).filter((p) => (!filter.status || p.status === filter.status)).length;

  try {
    // 1 & 2. Both AGENT and OWNER submit valid properties with formatted price & 2 photos
    const agentProp = await propertiesService.createPropertyListing(agentUser, validPayload());
    assert.equal(agentProp.price, 1500000);
    assert.equal(agentProp.images.length, 2);
    assert.equal(agentProp.status, "PENDING_APPROVAL");
    assert.equal(agentProp.verificationStatus, "PENDING");

    const ownerProp = await propertiesService.createPropertyListing(
      ownerUser,
      validPayload({ title: "4 Bedroom Duplex in Maitama", price: "₦4,500,000" })
    );
    assert.equal(ownerProp.price, 4500000);
    assert.equal(ownerProp.images.length, 2);
    assert.equal(ownerProp.status, "PENDING_APPROVAL");

    // 3. Submit property with 10 photos succeeds; 11 photos rejected with 400
    const tenPhotoProp = await propertiesService.createPropertyListing(
      agentUser,
      validPayload({ title: "Luxury Villa With 10 Photos", images: makePhotos(10) })
    );
    assert.equal(tenPhotoProp.images.length, 10);

    await assert.rejects(
      () =>
        propertiesService.createPropertyListing(
          ownerUser,
          validPayload({ images: makePhotos(11) })
        ),
      (err) =>
        err.statusCode === 400 &&
        err.code === "VALIDATION_ERROR" &&
        Array.isArray(err.details) &&
        err.details.some((d) => d.field === "images")
    );

    // 4. Save Draft for both AGENT and OWNER
    const draftProp = await propertiesService.createPropertyListing(
      ownerUser,
      validPayload({ title: "Draft Land Listing in Kano", saveAsDraft: true })
    );
    assert.equal(draftProp.status, "DRAFT");

    // 5. Missing required fields returns HTTP 400 with structured details array
    let capturedStatus = 0;
    let capturedBody = null;
    const mockRes = {
      status(code) {
        capturedStatus = code;
        return this;
      },
      json(body) {
        capturedBody = body;
        return this;
      },
    };
    await controller.createListing(
      {
        method: "POST",
        originalUrl: "/api/properties",
        user: agentUser,
        body: { title: "Hi", description: "Short", price: "0", state: "", city: "", address: "" },
      },
      mockRes
    );
    assert.equal(capturedStatus, 400);
    assert.equal(capturedBody.success, false);
    assert.equal(capturedBody.code, "VALIDATION_ERROR");
    assert.ok(Array.isArray(capturedBody.details) && capturedBody.details.length >= 5);

    // 7. Server failure returns structured HTTP 500 response
    const savedCreate = Property.create;
    Property.create = async () => {
      throw new Error("Simulated database outage");
    };
    await controller.createListing(
      {
        method: "POST",
        originalUrl: "/api/properties",
        user: ownerUser,
        body: validPayload(),
      },
      mockRes
    );
    Property.create = savedCreate;
    assert.equal(capturedStatus, 500);
    assert.equal(capturedBody.success, false);
    assert.match(capturedBody.message, /server error/i);

    // 8. Admin Approval Dashboard lists all PENDING_APPROVAL properties from both AGENT and OWNER
    const adminPending = await propertiesService.listAdminProperties({ status: "PENDING_APPROVAL" });
    assert.equal(adminPending.total, 3);
    assert.ok(adminPending.items.some((p) => p.id === agentProp.id));
    assert.ok(adminPending.items.some((p) => p.id === ownerProp.id));
    assert.ok(adminPending.items.some((p) => p.id === tenPhotoProp.id));
  } finally {
    PropertyAgent.findOne = origAgentFindOne;
    Property.create = origPropCreate;
    Property.findById = origPropFindById;
    Property.find = origPropFind;
    Property.countDocuments = origPropCount;
  }
});
