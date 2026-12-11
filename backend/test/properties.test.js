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
const Wallet = require("../models/wallet.model");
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

test("payForPropertyService blocks disabled pricing, prevents duplicate charges, and debits atomically", async () => {
  const userId = oid();
  const agentId = oid();
  const propId = oid();

  const origPayFindOne = PropertyListingPayment.findOne;
  const origPayCreate = PropertyListingPayment.create;
  const origConfigFindOne = PropertyPricingConfig.findOne;
  const origAgentFindOne = PropertyAgent.findOne;
  const origPropFindById = Property.findById;
  const origWalletUpdate = Wallet.findOneAndUpdate;

  try {
    // 1. Paid listings disabled by default -> rejected
    PropertyListingPayment.findOne = () => ({ lean: async () => null });
    PropertyPricingConfig.findOne = () => ({ lean: async () => null });
    await assert.rejects(
      () =>
        propertiesService.payForPropertyService(
          { _id: userId },
          { paymentType: "FEATURED_LISTING", propertyId: propId, idempotencyKey: "key-12345678" }
        ),
      (err) => err.statusCode === 400 && err.code === "PAID_LISTINGS_DISABLED"
    );

    // 2. Duplicate idempotencyKey returns existing payment without touching Wallet
    let walletCalled = false;
    Wallet.findOneAndUpdate = async () => {
      walletCalled = true;
      return null;
    };
    PropertyListingPayment.findOne = () => ({
      lean: async () => ({
        _id: oid(),
        user: userId,
        reference: "SPPROP-EXISTING",
        idempotencyKey: "key-duplicate-01",
        amount: 5000,
        status: "SUCCESSFUL",
      }),
    });
    const dup = await propertiesService.payForPropertyService(
      { _id: userId },
      { paymentType: "FEATURED_LISTING", propertyId: propId, idempotencyKey: "key-duplicate-01" }
    );
    assert.equal(dup.duplicate, true);
    assert.equal(dup.payment.reference, "SPPROP-EXISTING");
    assert.equal(walletCalled, false);

    // 3. Enabled pricing + sufficient wallet balance succeeds and marks property featured
    let propSaved = false;
    PropertyListingPayment.findOne = () => ({ lean: async () => null });
    PropertyPricingConfig.findOne = () => ({
      lean: async () => ({
        paidListingsEnabled: true,
        featuredListingFee: 5000,
        featuredListingDurationDays: 14,
      }),
    });
    PropertyAgent.findOne = async () => ({ _id: agentId, user: userId });
    Property.findById = async () => ({
      _id: propId,
      ownerUser: userId,
      isFeatured: false,
      featuredUntil: null,
      async save() {
        propSaved = true;
      },
    });
    Wallet.findOneAndUpdate = async () => ({ _id: oid(), user: userId, balance: 15000 });
    PropertyListingPayment.create = async (doc) => ({ toObject: () => doc });

    const ok = await propertiesService.payForPropertyService(
      { _id: userId },
      { paymentType: "FEATURED_LISTING", propertyId: propId, idempotencyKey: "key-fresh-0001" }
    );
    assert.equal(ok.duplicate, false);
    assert.equal(ok.payment.amount, 5000);
    assert.equal(ok.payment.verifiedServerSide, true);
    assert.equal(propSaved, true);
  } finally {
    PropertyListingPayment.findOne = origPayFindOne;
    PropertyListingPayment.create = origPayCreate;
    PropertyPricingConfig.findOne = origConfigFindOne;
    PropertyAgent.findOne = origAgentFindOne;
    Property.findById = origPropFindById;
    Wallet.findOneAndUpdate = origWalletUpdate;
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
