const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { Writable } = require("node:stream");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const { v2: cloudinary } = require("cloudinary");

const User = require("../models/user.model");
const MarketplaceMerchant = require("../models/marketplaceMerchant.model");
const MarketplaceProduct = require("../models/marketplace.model");
const MarketplaceOrder = require("../models/marketplaceOrder.model");
const Transaction = require("../models/transaction.model");
const LedgerEntry = require("../models/ledgerEntry.model");
const marketplace = require("../controllers/marketplace.controller");
const marketplaceRoutes = require("../routes/marketplace.routes");
const Policy = require("../models/marketplacePolicy.model");
const Commission = require("../models/marketplaceCommission.model");
const Notification = require("../models/notification.model");
const Audit = require("../models/adminAuditLog.model");
const management = require("../controllers/marketplaceManagement.controller");
const policyService = require("../services/marketplacePolicy.service");

let mongo;
let sequence = 0;

const models = [
  User,
  MarketplaceMerchant,
  MarketplaceProduct,
  MarketplaceOrder,
  Transaction,
  LedgerEntry,
  Policy, Commission, Notification, Audit,
];

const makeRequest = ({
  user = null,
  body = {},
  params = {},
  query = {},
  headers = {},
  file = null,
  staffAccess,
  staffRole,
} = {}) => ({
  user,
  body,
  params,
  query,
  file,
  staffAccess,
  staffRole,
  get(name) {
    return headers[String(name).toLowerCase()];
  },
});

const call = async (handler, options) => {
  const result = {};
  const res = {
    status(code) {
      result.status = code;
      return this;
    },
    json(payload) {
      result.status ??= 200;
      result.body = payload;
      return this;
    },
  };

  await handler(makeRequest(options), res);
  return result;
};

const createUser = async ({ walletBalance = 0, role = "CUSTOMER" } = {}) => {
  sequence += 1;
  return User.create({
    fullName: `Marketplace Test ${sequence}`,
    phone: `080700${String(sequence).padStart(5, "0")}`,
    email: `marketplace-${sequence}@example.test`,
    password: "Password123!",
    role,
    status: "ACTIVE",
    walletBalance,
    transactionPin: "1234",
  });
};

const createStoreWithProduct = async ({
  price = 1200,
  stock = 4,
} = {}) => {
  const seller = await createUser();
  await MarketplaceMerchant.create({
    user: seller._id,
    storeName: `Store ${sequence}`,
    status: "ACTIVE",
  });
  const product = await MarketplaceProduct.create({
    merchant: seller._id,
    merchantName: `Store ${sequence}`,
    title: `Product ${sequence}`,
    description: "A verified Marketplace test product.",
    category: "Test",
    price,
    stock,
    imageUrl: "https://images.example.test/product.png",
    imageUrls: ["https://images.example.test/product.png"],
    status: "ACTIVE",
  });

  return { seller, product };
};

const checkoutBody = (product, quantity = 1) => ({
  items: [{ productId: String(product._id), quantity }],
  customerName: "Checkout Customer",
  customerPhone: "08030000000",
  deliveryAddress: "1 ServicePay Street",
  state: "Kano",
  lga: "Nassarawa",
  paymentMethod: "WALLET",
  transactionPin: "1234",
});

test.before(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: "wiredTiger",
    },
  });
  await mongoose.connect(mongo.getUri(), {
    dbName: "marketplace-controller-tests",
  });
  assert.match(mongo.getUri(), /^mongodb:\/\/127\.0\.0\.1:/);
  // Explicit isolated test provisioning only; normal application startup must
  // never auto-create the new financial collections.
  await Policy.createCollection();
  await Commission.createCollection();
  await Promise.all(models.map((model) => model.init()));
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongo) {
    await mongo.stop();
  }
});

test.beforeEach(async () => {
  await Promise.all(
    models.map((model) => model.collection.deleteMany({}))
  );
});

const configurePolicy = async (extra = {}) => Policy.create({
  _id: "marketplace", version: 1, enabled: true, defaultRateBps: 300,
  deliveryEnabled: false, deliveryFee: null,
  deliveryFeeRecipient: "MERCHANT",
  merchantOverrides: [], categoryOverrides: [],
  updatedBy: new mongoose.Types.ObjectId(), ...extra,
});
const pickupBody = (product, extra = {}) => ({
  ...checkoutBody(product), fulfillmentMethod: "PICKUP",
  deliveryAddress: "", state: "", lga: "", expectedTotalAmount: product.price,
  ...extra,
});

test("approved default is configurable 3%, inactive until explicit policy activation", () => {
  assert.equal(policyService.absentPolicy().defaultRateBps, 300);
  assert.equal(policyService.absentPolicy().enabled, false);
  const policy = policyService.validatePolicy({
    enabled: true, defaultRateBps: 300, merchantOverrides: [], categoryOverrides: [],
    deliveryEnabled: false, deliveryFee: null,
  });
  assert.equal(policy.defaultRateBps, 300);
  assert.throws(() => policyService.validatePolicy({ ...policy, defaultRateBps: null }), /explicit default/);
  assert.throws(() => policyService.validatePolicy({ ...policy, defaultRateBps: 300.5 }), /basis points/);
  assert.throws(() => policyService.validatePolicy({ ...policy, enabled: "true" }), /booleans/);
  assert.throws(() => policyService.validatePolicy({ ...policy, deliveryEnabled: true }), /delivery fee/);
  assert.throws(() => policyService.validatePolicy({
    ...policy, deliveryEnabled: true, deliveryFee: 250,
  }), /select merchant-managed/);
});

test("merchant overrides precede category overrides; commission uses integer kobo and excludes delivery", () => {
  const merchant = new mongoose.Types.ObjectId();
  const item = { product: new mongoose.Types.ObjectId(), merchant, category: "Books", lineTotal: 123.45 };
  const policy = {
    enabled: true, version: 7, defaultRateBps: 300,
    merchantOverrides: [{ merchantId: merchant, rateBps: 400 }],
    categoryOverrides: [{ category: "books", rateBps: 500 }],
  };
  assert.equal(policyService.commissionSnapshot(policy, [item]).amountKobo, 494);
  assert.equal(policyService.commissionSnapshot({ ...policy, merchantOverrides: [] }, [item]).amountKobo, 617);
  assert.equal(policyService.commissionSnapshot({ ...policy, merchantOverrides: [], categoryOverrides: [] }, [item]).amountKobo, 370);
  assert.equal(policyService.commissionSnapshot({ ...policy, enabled: false }, [item]), null);
  assert.throws(() => policyService.moneyKobo(1.001), /two decimal/);
  assert.throws(() => policyService.moneyKobo(Infinity), /Invalid/);
});

test("pickup payment snapshots 3% without crediting seller and confirms collection exactly once", async () => {
  await configurePolicy();
  const { seller, product } = await createStoreWithProduct({ price: 1000 });
  const buyer = await createUser({ walletBalance: 3000 });
  const placed = await call(marketplace.createOrder, {
    user: buyer, body: pickupBody(product), headers: { "idempotency-key": "pickup-commission" },
  });
  assert.equal(placed.status, 201);
  const orderId = placed.body.order._id;
  assert.equal(placed.body.order.commissionAmount, 30);
  assert.equal(placed.body.order.merchantNetAmount, 970);
  assert.equal(placed.body.order.totalAmount, 1000);
  assert.equal((await User.findById(seller._id)).walletBalance, 0);
  assert.equal(await Commission.countDocuments({ order: orderId, event: "RESERVED" }), 1);
  assert.equal(await Notification.countDocuments({ userId: seller._id, type: "MARKETPLACE" }), 1);
  for (const status of ["ACCEPTED", "PROCESSING", "READY"]) {
    assert.equal((await call(marketplace.updateSellerOrderStatus, { user: seller, params: { orderId }, body: { status } })).status, 200);
  }
  assert.equal((await call(marketplace.updateSellerOrderStatus, { user: seller, params: { orderId }, body: { status: "SHIPPED" } })).status, 409);
  // Changing future prices cannot reprice an already admitted order.
  await Policy.updateOne({ _id: "marketplace" }, { $set: { defaultRateBps: 900, version: 2 } });
  const results = await Promise.all([1, 2].map(() => call(marketplace.confirmOrderDelivery, {
    user: buyer, params: { orderId },
  })));
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.equal((await User.findById(seller._id)).walletBalance, 970);
  assert.equal(await Commission.countDocuments({ order: orderId, event: "EARNED" }), 1);
  assert.equal(await LedgerEntry.countDocuments({ service: "MARKETPLACE_SETTLEMENT", user: seller._id }), 1);
  assert.equal((await User.findById(buyer._id)).walletBalance, 2000);
});

test("delivery fee is server-controlled, commission-exempt and released to the explicitly configured merchant", async () => {
  await configurePolicy({ deliveryEnabled: true, deliveryFee: 250 });
  const { seller, product } = await createStoreWithProduct({ price: 1000 });
  const buyer = await createUser({ walletBalance: 3000 });
  const body = { ...checkoutBody(product), fulfillmentMethod: "DELIVERY", expectedTotalAmount: 1250, deliveryFee: 1, commissionAmount: 0 };
  const result = await call(marketplace.createOrder, {
    user: buyer, body, headers: { "idempotency-key": "delivery-commission" },
  });
  assert.equal(result.status, 201);
  const order = result.body.order;
  assert.equal(order.totalAmount, 1250);
  assert.equal(order.deliveryFee, 250);
  assert.equal(order.commissionAmount, 30);
  assert.equal((await User.findById(buyer._id)).walletBalance, 1750);
  for (const status of ["ACCEPTED", "PROCESSING", "READY", "SHIPPED"]) {
    assert.equal((await call(marketplace.updateSellerOrderStatus, { user: seller, params: { orderId: order._id }, body: { status } })).status, 200);
  }
  const settled = await call(marketplace.confirmOrderDelivery, { user: buyer, params: { orderId: order._id } });
  assert.equal(settled.status, 200);
  assert.equal(settled.body.order.deliveryFundsStatus, "SETTLED");
  assert.equal((await User.findById(seller._id)).walletBalance, 1220);
  assert.equal(await LedgerEntry.countDocuments({ user: seller._id, service: "MARKETPLACE_DELIVERY_SETTLEMENT", amount: 250 }), 1);
  const report = await call(marketplace.sellerReports, { user: seller });
  assert.equal(report.body.summary.settledEarnings, 970);
  assert.equal(report.body.summary.deliveryEarnings, 250);
});

test("stale checkout prices, unconfigured delivery and invalid selection never debit wallet", async () => {
  await configurePolicy();
  const { product } = await createStoreWithProduct({ price: 1000 });
  const buyer = await createUser({ walletBalance: 3000 });
  for (const [key, body, expected] of [
    ["stale", pickupBody(product, { expectedTotalAmount: 1 }), 409],
    ["no-total", pickupBody(product, { expectedTotalAmount: undefined }), 400],
    ["disabled-delivery", { ...checkoutBody(product), fulfillmentMethod: "DELIVERY", expectedTotalAmount: 1000 }, 409],
    ["bad-method", pickupBody(product, { fulfillmentMethod: "FREE" }), 400],
  ]) {
    const result = await call(marketplace.createOrder, { user: buyer, body, headers: { "idempotency-key": key } });
    assert.equal(result.status, expected, key);
  }
  assert.equal((await User.findById(buyer._id)).walletBalance, 3000);
  assert.equal(await OrderCount(), 0);
  assert.equal((await MarketplaceProduct.findById(product._id)).stock, 4);
});
const OrderCount = () => MarketplaceOrder.countDocuments();

test("seller rejection refunds original buyer and reverses reserved commission exactly once", async () => {
  await configurePolicy({ deliveryEnabled: true, deliveryFee: 200 });
  const { seller, product } = await createStoreWithProduct({ price: 1000 });
  const buyer = await createUser({ walletBalance: 3000 });
  const placed = await call(marketplace.createOrder, {
    user: buyer, body: { ...checkoutBody(product), fulfillmentMethod: "DELIVERY", expectedTotalAmount: 1200 },
    headers: { "idempotency-key": "rejection-refund" },
  });
  assert.equal(placed.status, 201);
  const orderId = placed.body.order._id;
  const stranger = await createUser();
  assert.equal((await call(marketplace.rejectSellerOrder, {
    user: stranger, params: { orderId }, body: { reason: "Not my order" },
  })).status, 404);
  const results = await Promise.all([1, 2].map(() => call(marketplace.rejectSellerOrder, {
    user: seller, params: { orderId }, body: { reason: "Cannot fulfill this item" },
  })));
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.equal((await User.findById(buyer._id)).walletBalance, 3000);
  assert.equal((await User.findById(seller._id)).walletBalance, 0);
  assert.equal(await Commission.countDocuments({ order: orderId, event: "REVERSED" }), 1);
  assert.equal(await LedgerEntry.countDocuments({ service: "MARKETPLACE_REFUND" }), 1);
  assert.equal((await MarketplaceOrder.findById(orderId)).deliveryFundsStatus, "REFUNDED");
  assert.equal((await MarketplaceProduct.findById(product._id)).stock, 4);
  await assert.rejects(Commission.updateOne({ order: orderId }, { $set: { amountKobo: 0 } }), /append-only/);
});

test("only explicitly permitted Head Office can change policy; branch scope fails closed", async () => {
  for (const role of ["CUSTOMER", "OPERATIONS_MANAGER", "HEAD_OFFICE"]) {
    const response = {};
    const req = { user: { _id: new mongoose.Types.ObjectId(), role },
      staffAccess: { roleName: role, isHeadOffice: role === "HEAD_OFFICE", permissions: ["*"] },
      staffRole: { permissions: role === "HEAD_OFFICE" ? ["*"] : ["marketplace.commissions.manage"] },
      body: {}, query: {} };
    await management.updateSettings(req, {
      status(n) { response.status = n; return this; },
      json(body) { response.body = body; return this; },
    });
    assert.equal(response.status, 403, role);
  }
  assert.throws(() => management.scope({ user: {}, staffAccess: {} }), /branch/);
  assert.equal(management.canManagePolicy({
    user: { role: "HEAD_OFFICE" },
    staffAccess: { isHeadOffice: true, roleName: "HEAD_OFFICE" },
    staffRole: { permissions: ["marketplace.commissions.manage"] },
  }), true);
});

const headOfficeRequest = (user, extra = {}) => ({
  user,
  staffAccess: { isHeadOffice: true, roleName: "HEAD_OFFICE", scope: { type: "GLOBAL" } },
  staffRole: { permissions: ["marketplace.commissions.manage"] },
  ...extra,
});

test("policy updates require confirmation, optimistic version and immutable audit; cannot reprice old orders", async () => {
  const admin = await createUser({ role: "HEAD_OFFICE" });
  const body = {
    ...policyService.absentPolicy(), enabled: true, expectedVersion: 0,
    reason: "Approved Marketplace starting rate",
    confirmation: "CONFIRM_MARKETPLACE_POLICY",
  };
  const updated = await call(management.updateSettings, headOfficeRequest(admin, { body }));
  assert.equal(updated.status, 200);
  assert.equal(updated.body.settings.defaultRateBps, 300);
  assert.equal(updated.body.settings.version, 1);
  const repeated = await call(management.updateSettings, headOfficeRequest(admin, { body }));
  assert.equal(repeated.status, 409);
  assert.equal(await Audit.countDocuments({ "metadata.module": "MARKETPLACE_POLICY" }), 1);
  const withoutConfirmation = await call(management.updateSettings, headOfficeRequest(admin, {
    body: { ...body, expectedVersion: 1, confirmation: "" },
  }));
  assert.equal(withoutConfirmation.status, 400);
});

test("aliased administrators cannot bypass exact Head Office commission authority", () => {
  assert.equal(management.canManagePolicy({
    user: { role: "SUPER_ADMIN" },
    staffAccess: { isHeadOffice: true, roleName: "HEAD_OFFICE" },
    staffRole: { permissions: ["marketplace.commissions.manage"] },
  }), false);
});

test("legacy clients cannot silently be charged a newly configured delivery fee", async () => {
  await configurePolicy({ deliveryEnabled: true, deliveryFee: 500 });
  const { product } = await createStoreWithProduct({ price: 1000 });
  const buyer = await createUser({ walletBalance: 3000 });
  const refused = await call(marketplace.createOrder, {
    user: buyer, body: checkoutBody(product), headers: { "idempotency-key": "old-client-new-fee" },
  });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "MARKETPLACE_CHECKOUT_UPDATE_REQUIRED");
  assert.equal((await User.findById(buyer._id)).walletBalance, 3000);
  assert.equal(await MarketplaceOrder.countDocuments(), 0);
});

test("date-only report end dates include the complete final UTC day", () => {
  const { period } = require("../services/marketplaceReporting.service");
  assert.equal(period({ from: "2026-11-01", to: "2026-11-28" }).createdAt.$lte.toISOString(), "2026-11-28T23:59:59.999Z");
});

test("commission events reject document deletion and query mutation", async () => {
  const entry = await Commission.create({
    _id: `${new mongoose.Types.ObjectId()}:RESERVED`,
    order: new mongoose.Types.ObjectId(), merchant: new mongoose.Types.ObjectId(),
    event: "RESERVED", amountKobo: 3000, policyVersion: 1, reference: "IMMUTABLE-LOCAL-TEST",
  });
  await assert.rejects(entry.deleteOne(), /append-only/);
  await assert.rejects(Commission.updateOne({ _id: entry._id }, { $set: { amountKobo: 1 } }), /append-only/);
  entry.amountKobo = 1;
  await assert.rejects(entry.save(), /immutable/);
  assert.equal((await Commission.findById(entry._id)).amountKobo, 3000);
});

test("paid delivery without an explicitly selected recipient cannot debit the buyer", async () => {
  await configurePolicy({ deliveryEnabled: true, deliveryFee: 250, deliveryFeeRecipient: null });
  const { product } = await createStoreWithProduct({ price: 1000 });
  const buyer = await createUser({ walletBalance: 3000 });
  const result = await call(marketplace.createOrder, {
    user: buyer,
    body: { ...checkoutBody(product), fulfillmentMethod: "DELIVERY", expectedTotalAmount: 1250 },
    headers: { "idempotency-key": "no-delivery-recipient" },
  });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, "MARKETPLACE_DELIVERY_ALLOCATION_REQUIRED");
  assert.equal((await User.findById(buyer._id)).walletBalance, 3000);
  assert.equal(await MarketplaceOrder.countDocuments(), 0);
});

test("new merchant registrations require review; scoped moderation cannot change other branches", async () => {
  assert.equal(MarketplaceMerchant.hydrate({ _id: new mongoose.Types.ObjectId() }).status, "ACTIVE");
  const owner = await createUser();
  const registered = await call(marketplace.registerMerchant, {
    user: owner, body: { storeName: "New store", status: "ACTIVE", verified: true },
  });
  assert.equal(registered.status, 200);
  assert.equal(registered.body.merchant.status, "PENDING");
  assert.equal(registered.body.merchant.verified, false);
  const otherBranch = new mongoose.Types.ObjectId();
  const forbidden = await call(management.merchantStatus, {
    user: { _id: new mongoose.Types.ObjectId(), role: "BRANCH_MANAGER", branchId: otherBranch },
    staffAccess: { roleName: "BRANCH_MANAGER" },
    params: { id: registered.body.merchant._id },
    body: { status: "ACTIVE", expectedStatus: "PENDING", reason: "Branch approval attempt" },
  });
  assert.equal(forbidden.status, 409);
  const admin = await createUser();
  const approved = await call(management.merchantStatus, headOfficeRequest(admin, {
    params: { id: registered.body.merchant._id },
    body: { status: "ACTIVE", expectedStatus: "PENDING", reason: "Store eligibility reviewed" },
  }));
  assert.equal(approved.status, 200);
  assert.equal(approved.body.merchant.status, "ACTIVE");
  assert.equal(await Audit.countDocuments({ "metadata.module": "MARKETPLACE_MERCHANT" }), 1);
});

test("public shops hide private contacts and suspended merchants", async () => {
  const { seller } = await createStoreWithProduct();
  const shops = await call(marketplace.listShops, { query: {} });
  assert.equal(shops.status, 200);
  assert.equal(shops.body.shops.length, 1);
  const shop = shops.body.shops[0];
  assert.equal(shop.email, undefined);
  assert.equal(shop.phone, undefined);
  assert.equal(shop.user, undefined);
  await MarketplaceMerchant.updateOne({ user: seller._id }, { $set: { status: "SUSPENDED" } });
  assert.equal((await call(marketplace.getShop, { params: { id: shop._id } })).status, 404);
});

test("concurrent keyed checkout reserves stock, debit, commission and merchant notification once", async () => {
  await configurePolicy();
  const { product, seller } = await createStoreWithProduct({ price: 1000, stock: 4 });
  const buyer = await createUser({ walletBalance: 3000 });
  const results = await Promise.all([1, 2].map(() => call(marketplace.createOrder, {
    user: buyer, body: pickupBody(product), headers: { "idempotency-key": "concurrent-commission-order" },
  })));
  assert.ok(results.every((result) => [200, 201].includes(result.status)));
  assert.equal(await MarketplaceOrder.countDocuments(), 1);
  assert.equal(await Commission.countDocuments({ event: "RESERVED" }), 1);
  assert.equal(await Notification.countDocuments({ userId: seller._id }), 1);
  assert.equal((await User.findById(buyer._id)).walletBalance, 2000);
  assert.equal((await MarketplaceProduct.findById(product._id)).stock, 3);
});

test("missing verified payment evidence blocks refund without credit or commission reversal", async () => {
  await configurePolicy();
  const { product } = await createStoreWithProduct({ price: 1000 });
  const buyer = await createUser({ walletBalance: 3000 });
  const placed = await call(marketplace.createOrder, {
    user: buyer, body: pickupBody(product), headers: { "idempotency-key": "payment-evidence-check" },
  });
  await Transaction.updateOne({ _id: placed.body.order.transaction }, { $set: { status: "PENDING" } });
  const refused = await call(marketplace.cancelMyOrder, { user: buyer, params: { orderId: placed.body.order._id } });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, "MARKETPLACE_PAYMENT_EVIDENCE_REQUIRED");
  assert.equal((await User.findById(buyer._id)).walletBalance, 2000);
  assert.equal(await Commission.countDocuments({ event: "REVERSED" }), 0);
});

test("merchant reporting and admin analytics distinguish held and earned funds and reject financial status overrides", async () => {
  await configurePolicy();
  const { product, seller } = await createStoreWithProduct({ price: 1000 });
  const buyer = await createUser({ walletBalance: 3000 });
  const placed = await call(marketplace.createOrder, {
    user: buyer, body: pickupBody(product), headers: { "idempotency-key": "reporting-commission" },
  });
  const report = await call(marketplace.sellerReports, { user: seller, query: {} });
  assert.equal(report.status, 200);
  assert.equal(report.body.summary.totalSales, 1000);
  assert.equal(report.body.summary.commissionAmount, 30);
  assert.equal(report.body.summary.heldEarnings, 970);
  assert.equal(report.body.summary.settledEarnings, 0);
  const admin = await createUser();
  const merchant = await MarketplaceMerchant.findOne({ user: seller._id });
  const details = await call(management.merchant, headOfficeRequest(admin, { params: { id: merchant._id } }));
  assert.equal(details.status, 200);
  assert.equal(details.body.summary.totalOrders, 1);
  assert.equal(details.body.wallet.balance, 0);
  const analytics = await call(management.analytics, headOfficeRequest(admin, { query: {} }));
  assert.equal(analytics.status, 200);
  assert.equal(analytics.body.analytics.commissionAmount, 0);
  assert.equal(analytics.body.analytics.bestMerchants[0].storeName, merchant.storeName);
  for (const status of ["PAID", "DELIVERED", "REFUNDED", "CANCELLED"]) {
    const result = await call(management.orderStatus, headOfficeRequest(admin, {
      params: { id: placed.body.order._id }, body: { expectedStatus: "PAID", status, reason: "Attempt unsupported financial override" },
    }));
    assert.equal(result.status, 409);
  }
  assert.equal((await User.findById(buyer._id)).walletBalance, 2000);
});

test("seller product creation requires a real product image", async () => {
  const seller = await createUser();
  await MarketplaceMerchant.create({
    user: seller._id,
    storeName: "Image Required Store",
    status: "ACTIVE",
  });

  const result = await call(marketplace.createProduct, {
    user: seller,
    body: {
      title: "No image product",
      price: 500,
      stock: 1,
    },
  });

  assert.equal(result.status, 400);
  assert.match(result.body.message, /image/i);
});

test("Marketplace mounts the authenticated product image upload route", () => {
  const imageRoute = marketplaceRoutes.stack.find(
    (layer) =>
      layer.route?.path === "/products/image" &&
      layer.route.methods?.post
  );

  assert.ok(imageRoute);
  assert.equal(imageRoute.route.stack.length, 3);
});

test("Marketplace mounts the canonical authenticated delivery confirmation route", () => {
  const confirmationRoute = marketplaceRoutes.stack.find(
    (layer) =>
      layer.route?.path === "/orders/:orderId/confirm-delivery" &&
      layer.route.methods?.post
  );

  assert.ok(confirmationRoute);
  assert.equal(confirmationRoute.route.stack.length, 2);
  assert.equal(
    confirmationRoute.route.stack.at(-1).handle,
    marketplace.confirmOrderDelivery
  );
});

test("Marketplace product upload rejects photos larger than 5 MB", async () => {
  const seller = await createUser();
  await MarketplaceMerchant.create({
    user: seller._id,
    storeName: "Image Size Store",
    status: "ACTIVE",
  });

  const result = await call(marketplace.uploadProductImage, {
    user: seller,
    file: {
      mimetype: "image/jpeg",
      originalname: "large-product.jpg",
      buffer: Buffer.alloc(5 * 1024 * 1024 + 1, 0xff),
    },
  });

  assert.equal(result.status, 413);
  assert.equal(result.body.code, "IMAGE_TOO_LARGE");
  assert.match(result.body.message, /5 MB/i);
});

test("Marketplace product upload rejects forged or unsupported image files", async () => {
  const seller = await createUser();
  await MarketplaceMerchant.create({
    user: seller._id,
    storeName: "Secure Image Store",
    status: "ACTIVE",
  });

  const result = await call(marketplace.uploadProductImage, {
    user: seller,
    file: {
      mimetype: "image/png",
      buffer: Buffer.from("this is not a PNG file"),
    },
  });

  assert.equal(result.status, 400);
  assert.equal(result.body.code, "UNSUPPORTED_IMAGE");
});

test("Marketplace product upload returns a verified secure image URL", async () => {
  const seller = await createUser();
  await MarketplaceMerchant.create({
    user: seller._id,
    storeName: "Cloud Image Store",
    status: "ACTIVE",
  });

  const originalUploadStream = cloudinary.uploader.upload_stream;
  const originalCloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const originalApiKey = process.env.CLOUDINARY_API_KEY;
  const originalApiSecret = process.env.CLOUDINARY_API_SECRET;
  const originalJwtSecret = process.env.JWT_SECRET;
  process.env.CLOUDINARY_CLOUD_NAME = "marketplace-test";
  process.env.CLOUDINARY_API_KEY = "marketplace-test-key";
  process.env.CLOUDINARY_API_SECRET = "marketplace-test-secret";
  process.env.JWT_SECRET = "marketplace-isolated-image-confirmation-test-key";
  cloudinary.uploader.upload_stream = (_options, callback) => {
    const stream = new Writable({
      write(_chunk, _encoding, done) {
        done();
      },
    });
    queueMicrotask(() =>
      callback(null, {
        secure_url: `https://res.cloudinary.com/marketplace-test/image/upload/v1/servicepay/marketplace/products/${seller._id}/product.png`,
        public_id: `servicepay/marketplace/products/${seller._id}/product`,
        width: 1, height: 1, bytes: 68, format: "png", resource_type: "image", type: "upload",
      })
    );
    return stream;
  };

  try {
    const result = await call(marketplace.uploadProductImage, {
      user: seller,
      file: {
        mimetype: "image/png",
        buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=", "base64"),
      },
    });

    assert.equal(result.status, 201);
    assert.equal(result.body.success, true);
    assert.match(result.body.imageUrl, /^https:/);
    assert.equal(result.body.width, 1);
    assert.ok(result.body.uploadToken);
  } finally {
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
    cloudinary.uploader.upload_stream = originalUploadStream;
    if (originalCloudName === undefined) {
      delete process.env.CLOUDINARY_CLOUD_NAME;
    } else {
      process.env.CLOUDINARY_CLOUD_NAME = originalCloudName;
    }
    if (originalApiKey === undefined) {
      delete process.env.CLOUDINARY_API_KEY;
    } else {
      process.env.CLOUDINARY_API_KEY = originalApiKey;
    }
    if (originalApiSecret === undefined) {
      delete process.env.CLOUDINARY_API_SECRET;
    } else {
      process.env.CLOUDINARY_API_SECRET = originalApiSecret;
    }
  }
});

test("checkout uses server price, reserves stock, debits wallet and posts ledger atomically", async () => {
  const { product } = await createStoreWithProduct({
    price: 1250,
    stock: 3,
  });
  const buyer = await createUser({ walletBalance: 5000 });

  const result = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product, 2),
    headers: { "idempotency-key": "marketplace-test-checkout-1" },
  });

  assert.equal(result.status, 201);
  assert.equal(result.body.success, true);
  assert.equal(result.body.order.paymentMethod, "WALLET");
  assert.equal(result.body.order.paymentStatus, "PAID");
  assert.equal(result.body.order.orderStatus, "PAID");
  assert.equal(result.body.order.totalAmount, 2500);
  assert.equal(result.body.order.fundsStatus, "HELD");

  const storedProduct = await MarketplaceProduct.findById(product._id);
  const storedBuyer = await User.findById(buyer._id);
  const storedOrder = await MarketplaceOrder.findById(result.body.order._id);
  const ledger = await LedgerEntry.findOne({
    reference: storedOrder.orderReference,
  });
  const transaction = await Transaction.findById(storedOrder.transaction);

  assert.equal(storedProduct.stock, 1);
  assert.equal(storedBuyer.walletBalance, 2500);
  assert.equal(ledger.direction, "DEBIT");
  assert.equal(ledger.amount, 2500);
  assert.equal(ledger.closingBalance, 2500);
  assert.equal(transaction.serviceType, "MARKETPLACE");
});

test("checkout idempotency prevents duplicate wallet debits and orders", async () => {
  const { product } = await createStoreWithProduct({
    price: 700,
    stock: 5,
  });
  const buyer = await createUser({ walletBalance: 3000 });
  const headers = { "idempotency-key": "marketplace-test-checkout-2" };

  const first = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product),
    headers,
  });
  const second = await call(marketplace.createOrder, {
    user: buyer,
    // A completed idempotent request is answered from the preflight lookup;
    // it must not require another transaction PIN admission.
    body: (() => {
      const body = checkoutBody(product);
      delete body.transactionPin;
      return body;
    })(),
    headers,
  });

  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);
  assert.equal(await MarketplaceOrder.countDocuments(), 1);
  assert.equal(await LedgerEntry.countDocuments(), 1);

  const storedBuyer = await User.findById(buyer._id);
  const storedProduct = await MarketplaceProduct.findById(product._id);
  assert.equal(storedBuyer.walletBalance, 2300);
  assert.equal(storedProduct.stock, 4);
});

test("a failed checkout after valid PIN admission leaves PIN state clear for an immediate valid retry", async () => {
  const { product } = await createStoreWithProduct({ price: 700, stock: 1 });
  const buyer = await createUser({ walletBalance: 3000 });
  const headers = { "idempotency-key": "marketplace-valid-pin-retry" };

  const failed = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product, 2),
    headers,
  });
  assert.equal(failed.status, 409);
  const afterFailed = await User.findById(buyer._id);
  assert.equal(afterFailed.transactionPinFailedAttempts || 0, 0);
  assert.equal(afterFailed.transactionPinLockedUntil || null, null);

  await MarketplaceProduct.updateOne({ _id: product._id }, { $set: { stock: 2 } });
  const retried = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product, 1),
    headers,
  });
  assert.equal(retried.status, 201);
  assert.equal((await User.findById(buyer._id)).walletBalance, 2300);
});

test("checkout verifies canonical PIN errors before debiting and upgrades a legacy PIN", async () => {
  const { product } = await createStoreWithProduct({
    price: 700,
    stock: 4,
  });
  const buyer = await createUser({ walletBalance: 3000 });
  const headers = { "idempotency-key": "marketplace-pin-wrong" };

  const wrongPin = await call(marketplace.createOrder, {
    user: buyer,
    body: { ...checkoutBody(product), transactionPin: "9999" },
    headers,
  });
  assert.equal(wrongPin.status, 401);
  assert.equal(wrongPin.body.code, "INCORRECT_TRANSACTION_PIN");
  assert.equal((await User.findById(buyer._id)).walletBalance, 3000);
  assert.equal((await MarketplaceProduct.findById(product._id)).stock, 4);

  const missingPinBody = checkoutBody(product);
  delete missingPinBody.transactionPin;
  const missingPin = await call(marketplace.createOrder, {
    user: buyer,
    body: missingPinBody,
    headers: { "idempotency-key": "marketplace-pin-required" },
  });
  assert.equal(missingPin.status, 400);
  assert.equal(missingPin.body.code, "TRANSACTION_AUTH_REQUIRED");
  assert.equal((await User.findById(buyer._id)).walletBalance, 3000);
  assert.equal((await MarketplaceProduct.findById(product._id)).stock, 4);

  await User.collection.updateOne(
    { _id: buyer._id },
    { $set: { transactionPin: undefined, transactionPinSet: false } },
  );
  const unsetPin = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product),
    headers: { "idempotency-key": "marketplace-pin-unset" },
  });
  assert.equal(unsetPin.status, 400);
  assert.equal(unsetPin.body.code, "TRANSACTION_PIN_NOT_SET");
  assert.equal((await User.findById(buyer._id)).walletBalance, 3000);

  await User.collection.updateOne(
    { _id: buyer._id },
    { $set: { transactionPin: "1234", transactionPinSet: false } },
  );
  const legacyPin = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product),
    headers: { "idempotency-key": "marketplace-pin-legacy" },
  });
  assert.equal(legacyPin.status, 201);
  const upgraded = await User.findById(buyer._id).select("+transactionPin");
  assert.match(upgraded.transactionPin, /^\$2[aby]\$/);
  assert.equal(upgraded.transactionPinSet, true);
  assert.equal(upgraded.walletBalance, 2300);
});

test("insufficient stock and self-purchase leave wallet and stock unchanged", async () => {
  const { seller, product } = await createStoreWithProduct({
    price: 900,
    stock: 1,
  });
  const buyer = await createUser({ walletBalance: 5000 });

  const outOfStock = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product, 2),
    headers: { "idempotency-key": "marketplace-test-checkout-3" },
  });
  assert.equal(outOfStock.status, 409);

  const selfPurchase = await call(marketplace.createOrder, {
    user: seller,
    body: checkoutBody(product),
    headers: { "idempotency-key": "marketplace-test-checkout-4" },
  });
  assert.equal(selfPurchase.status, 400);

  const storedProduct = await MarketplaceProduct.findById(product._id);
  const storedBuyer = await User.findById(buyer._id);
  assert.equal(storedProduct.stock, 1);
  assert.equal(storedBuyer.walletBalance, 5000);
  assert.equal(await MarketplaceOrder.countDocuments(), 0);
  assert.equal(await LedgerEntry.countDocuments(), 0);
});

test("seller status changes are ownership-filtered and follow the fulfillment sequence", async () => {
  const { seller, product } = await createStoreWithProduct();
  const otherSeller = await createUser();
  const buyer = await createUser({ walletBalance: 5000 });
  const order = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product),
    headers: { "idempotency-key": "marketplace-test-checkout-5" },
  });

  const forbidden = await call(marketplace.updateSellerOrderStatus, {
    user: otherSeller,
    params: { orderId: String(order.body.order._id) },
    body: { status: "ACCEPTED" },
  });
  assert.equal(forbidden.status, 403);

  const invalid = await call(marketplace.updateSellerOrderStatus, {
    user: seller,
    params: { orderId: String(order.body.order._id) },
    body: { status: "SHIPPED" },
  });
  assert.equal(invalid.status, 409);

  const accepted = await call(marketplace.updateSellerOrderStatus, {
    user: seller,
    params: { orderId: String(order.body.order._id) },
    body: { status: "ACCEPTED" },
  });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.order.orderStatus, "ACCEPTED");
});

test("buyer-confirmed delivery settles held funds exactly once", async () => {
  const { seller, product } = await createStoreWithProduct({
    price: 1750,
    stock: 2,
  });
  const buyer = await createUser({ walletBalance: 5000 });
  const created = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product),
    headers: { "idempotency-key": "marketplace-settlement-order" },
  });
  const orderId = String(created.body.order._id);

  const nonOwner = await call(marketplace.confirmOrderDelivery, {
    user: seller,
    params: { orderId },
  });
  assert.equal(nonOwner.status, 404);

  const beforeShipping = await call(marketplace.confirmOrderDelivery, {
    user: buyer,
    params: { orderId },
  });
  assert.equal(beforeShipping.status, 409);
  assert.equal(beforeShipping.body.code, "DELIVERY_NOT_READY");

  for (const status of ["ACCEPTED", "PROCESSING", "READY", "SHIPPED"]) {
    const result = await call(marketplace.updateSellerOrderStatus, {
      user: seller,
      params: { orderId },
      body: { status },
    });
    assert.equal(result.status, 200);
  }

  const [firstConfirmation, secondConfirmation] = await Promise.all([
    call(marketplace.confirmOrderDelivery, {
      user: buyer,
      params: { orderId },
    }),
    call(marketplace.confirmOrderDelivery, {
      user: buyer,
      params: { orderId },
    }),
  ]);

  assert.equal(firstConfirmation.status, 200);
  assert.equal(secondConfirmation.status, 200);
  assert.equal(
    [firstConfirmation, secondConfirmation].filter(
      (result) => result.body.duplicate === true
    ).length,
    1
  );

  const storedSeller = await User.findById(seller._id);
  const storedBuyer = await User.findById(buyer._id);
  const storedOrder = await MarketplaceOrder.findById(orderId);
  const settlementEntries = await LedgerEntry.find({
    service: "MARKETPLACE_SETTLEMENT",
    reference: storedOrder.orderReference,
  });

  assert.equal(storedSeller.walletBalance, 1750);
  assert.equal(storedBuyer.walletBalance, 3250);
  assert.equal(settlementEntries.length, 1);
  assert.equal(settlementEntries[0].direction, "CREDIT");
  assert.equal(storedOrder.orderStatus, "DELIVERED");
  assert.equal(storedOrder.fundsStatus, "SETTLED");
  assert.equal(storedOrder.deliveryConfirmedBy.toString(), buyer._id.toString());
  assert.ok(storedOrder.deliveryConfirmedAt instanceof Date);
  assert.ok(storedOrder.deliveredAt instanceof Date);
  assert.ok(storedOrder.settledAt instanceof Date);
  assert.equal(storedOrder.settlementLedgerEntry.toString(), settlementEntries[0]._id.toString());
});

test("buyer cancellation refunds held funds and restores stock exactly once", async () => {
  const { product } = await createStoreWithProduct({
    price: 900,
    stock: 2,
  });
  const buyer = await createUser({ walletBalance: 5000 });
  const created = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product),
    headers: { "idempotency-key": "marketplace-refund-order" },
  });
  const orderId = String(created.body.order._id);

  const refund = await call(marketplace.cancelMyOrder, {
    user: buyer,
    params: { orderId },
  });
  const duplicate = await call(marketplace.cancelMyOrder, {
    user: buyer,
    params: { orderId },
  });

  assert.equal(refund.status, 200);
  assert.equal(refund.body.order.orderStatus, "REFUNDED");
  assert.equal(refund.body.order.paymentStatus, "REFUNDED");
  assert.equal(refund.body.order.fundsStatus, "REFUNDED");
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.body.duplicate, true);

  const storedBuyer = await User.findById(buyer._id);
  const storedProduct = await MarketplaceProduct.findById(product._id);
  const storedOrder = await MarketplaceOrder.findById(orderId);
  const originalTransaction = await Transaction.findById(storedOrder.transaction);
  const refundEntries = await LedgerEntry.find({
    service: "MARKETPLACE_REFUND",
    reference: storedOrder.orderReference,
  });

  assert.equal(storedBuyer.walletBalance, 5000);
  assert.equal(storedProduct.stock, 2);
  assert.equal(refundEntries.length, 1);
  assert.equal(refundEntries[0].direction, "CREDIT");
  assert.equal(originalTransaction.status, "REFUNDED");
});

test("accepted Marketplace orders cannot be self-refunded by the buyer", async () => {
  const { seller, product } = await createStoreWithProduct();
  const buyer = await createUser({ walletBalance: 5000 });
  const created = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product),
    headers: { "idempotency-key": "marketplace-refund-after-acceptance" },
  });
  const orderId = String(created.body.order._id);

  const accepted = await call(marketplace.updateSellerOrderStatus, {
    user: seller,
    params: { orderId },
    body: { status: "ACCEPTED" },
  });
  const refund = await call(marketplace.cancelMyOrder, {
    user: buyer,
    params: { orderId },
  });

  assert.equal(accepted.status, 200);
  assert.equal(refund.status, 409);
  assert.equal((await User.findById(buyer._id)).walletBalance, 3800);
  assert.equal((await MarketplaceProduct.findById(product._id)).stock, 3);
  assert.equal(await LedgerEntry.countDocuments({ service: "MARKETPLACE_REFUND" }), 0);
});

test("concurrent buyer cancellation and seller acceptance cannot create a refunded fulfillment order", async () => {
  const { seller, product } = await createStoreWithProduct({
    price: 1100,
    stock: 2,
  });
  const buyer = await createUser({ walletBalance: 5000 });
  const created = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product),
    headers: { "idempotency-key": "marketplace-cancel-accept-race" },
  });
  const orderId = String(created.body.order._id);

  await Promise.all([
    call(marketplace.cancelMyOrder, {
      user: buyer,
      params: { orderId },
    }),
    call(marketplace.updateSellerOrderStatus, {
      user: seller,
      params: { orderId },
      body: { status: "ACCEPTED" },
    }),
  ]);

  const storedOrder = await MarketplaceOrder.findById(orderId);
  const isRefunded = storedOrder.orderStatus === "REFUNDED";
  const isAcceptedAndHeld =
    storedOrder.orderStatus === "ACCEPTED" &&
    storedOrder.paymentStatus === "PAID" &&
    storedOrder.fundsStatus === "HELD";

  assert.equal(
    isRefunded || isAcceptedAndHeld,
    true,
    "an order may be refunded or accepted, but never both"
  );
  assert.notEqual(
    storedOrder.orderStatus === "ACCEPTED" &&
      storedOrder.fundsStatus === "REFUNDED",
    true
  );
});

test("delivery settlement refuses orders with unallocated delivery fees", async () => {
  const { seller, product } = await createStoreWithProduct({
    price: 1500,
    stock: 2,
  });
  const buyer = await createUser({ walletBalance: 5000 });
  const created = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product),
    headers: { "idempotency-key": "marketplace-delivery-fee-block" },
  });
  const orderId = String(created.body.order._id);

  for (const status of ["ACCEPTED", "PROCESSING", "READY", "SHIPPED"]) {
    const result = await call(marketplace.updateSellerOrderStatus, {
      user: seller,
      params: { orderId },
      body: { status },
    });
    assert.equal(result.status, 200);
  }

  await MarketplaceOrder.updateOne(
    { _id: orderId },
    { $set: { deliveryFee: 200, totalAmount: 1700 } }
  );
  const settlement = await call(marketplace.confirmOrderDelivery, {
    user: buyer,
    params: { orderId },
  });

  assert.equal(settlement.status, 409);
  assert.equal(settlement.body.code, "DELIVERY_FEE_SETTLEMENT_BLOCKED");
  assert.equal((await User.findById(seller._id)).walletBalance, 0);
  assert.equal((await MarketplaceOrder.findById(orderId)).fundsStatus, "HELD");
});

test("suspended sellers cannot edit or sell existing active products", async () => {
  const { seller, product } = await createStoreWithProduct({
    price: 800,
    stock: 2,
  });
  const buyer = await createUser({ walletBalance: 3000 });
  await MarketplaceMerchant.updateOne(
    { user: seller._id },
    { $set: { status: "SUSPENDED" } }
  );

  const mutation = await call(marketplace.updateProduct, {
    user: seller,
    params: { productId: String(product._id) },
    body: { price: 1 },
  });
  const checkout = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product),
    headers: { "idempotency-key": "marketplace-test-checkout-suspended" },
  });

  assert.equal(mutation.status, 403);
  assert.equal(checkout.status, 409);
  assert.equal(await MarketplaceOrder.countDocuments(), 0);
  assert.equal(await LedgerEntry.countDocuments(), 0);
  assert.equal((await MarketplaceProduct.findById(product._id)).stock, 2);
});

test("paid legacy orders can enter the controlled fulfillment workflow", async () => {
  const { seller, product } = await createStoreWithProduct();
  const buyer = await createUser({ walletBalance: 5000 });
  const placed = await call(marketplace.createOrder, {
    user: buyer,
    body: checkoutBody(product),
    headers: { "idempotency-key": "marketplace-test-checkout-legacy" },
  });
  const orderId = String(placed.body.order._id);

  await MarketplaceOrder.updateOne(
    { _id: orderId },
    { $set: { orderStatus: "PLACED", paymentStatus: "PAID" } }
  );
  const accepted = await call(marketplace.updateSellerOrderStatus, {
    user: seller,
    params: { orderId },
    body: { status: "ACCEPTED" },
  });

  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.order.orderStatus, "ACCEPTED");
  assert.match(
    accepted.body.order.statusHistory.at(-1).note,
    /legacy status placed/i
  );

  await MarketplaceOrder.updateOne(
    { _id: orderId },
    { $set: { orderStatus: "CONFIRMED", paymentStatus: "PENDING" } }
  );
  const unpaid = await call(marketplace.updateSellerOrderStatus, {
    user: seller,
    params: { orderId },
    body: { status: "ACCEPTED" },
  });
  assert.equal(unpaid.status, 409);
  assert.match(unpaid.body.message, /confirmed payment/i);
});