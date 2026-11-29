const test = require("node:test");
const assert = require("node:assert/strict");
const { Writable } = require("node:stream");
const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const { v2: cloudinary } = require("cloudinary");
const Product = require("../models/marketplace.model");
const Merchant = require("../models/marketplaceMerchant.model");
const User = require("../models/user.model");
const Audit = require("../models/adminAuditLog.model");
const Transaction = require("../models/transaction.model");
const Ledger = require("../models/ledgerEntry.model");
const images = require("../services/marketplaceImage.service");
const routes = require("../routes/marketplace.routes");
const adminRoutes = require("../routes/admin.routes");
const admin = require("../controllers/adminMarketplace.controller");

// This entire suite has a local replica, fake provider and fake JWT key. It
// never imports server startup or uses an ambient Atlas/provider credential.
process.env.JWT_SECRET = "isolated-marketplace-image-review-test-secret";
process.env.CLOUDINARY_CLOUD_NAME = "marketplace-fixtures";
process.env.CLOUDINARY_API_KEY = "fixture-key";
process.env.CLOUDINARY_API_SECRET = "fixture-secret";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=", "base64");
let mongo, server, origin, merchant, other, head, next = 0, lookupCount = 0;
const assets = new Map();
const savedUpload = cloudinary.uploader.upload_stream, savedResource = cloudinary.api.resource;
const models = [Product, Merchant, User, Audit, Transaction, Ledger];
const sign = (user) => jwt.sign({ id: String(user._id), authTokenVersion: user.authTokenVersion || 0 },
  process.env.JWT_SECRET, { expiresIn: "10m" });
async function request(path, { user = merchant, token, method = "GET", body, form } = {}) {
  const r = await fetch(origin + path, { method, headers: {
    ...(user || token ? { Authorization: "Bearer " + (token || sign(user)) } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
  }, body: form || (body ? JSON.stringify(body) : undefined) });
  return { status: r.status, body: await r.json() };
}
async function user(role = "CUSTOMER") {
  next++;
  return User.create({ fullName: `Image review fixture ${next}`, email: `image-${next}@example.test`,
    phone: `0808${String(next).padStart(7, "0")}`, password: "FixturePass123!", role,
    status: "ACTIVE", walletBalance: 1250, transactionPin: "1234" });
}
async function photo(owner = merchant, options = {}) {
  const form = new FormData();
  form.append("image", new Blob([options.bytes || PNG], { type: options.mime || "image/png" }),
    options.name || "fixture.png");
  return request("/marketplace/products/image", { user: owner, method: "POST", form });
}
const body = (uploads, extra = {}) => ({ title: "Test lamp", description: "Fixture-only product",
  category: "Lighting", price: 1500, stock: 4,
  imageUrls: uploads.map((p) => p.imageUrl), imageUploads: uploads.map((p) => ({
    imageUrl: p.imageUrl, uploadToken: p.uploadToken,
  })), ...extra });
async function product(extra = {}) {
  const uploaded = await photo();
  assert.equal(uploaded.status, 201);
  const created = await request("/marketplace/products", { method: "POST", body: body([uploaded.body], extra) });
  assert.equal(created.status, 201);
  return created.body.product;
}
async function moderate(p, decision, extra = {}) {
  return request("/admin/marketplace/products/" + p._id + "/status", { user: head, method: "PATCH",
    body: { decision, expectedStatus: p.status, expectedRevision: p.reviewRevision,
      reason: "Please use a clearer front-view image.", ...extra } });
}

test.before(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  assert.match(mongo.getUri(), /^mongodb:\/\/127\.0\.0\.1:/);
  await mongoose.connect(mongo.getUri(), { dbName: "marketplace-image-review-isolated" });
  await Promise.all(models.map((m) => m.init()));
  cloudinary.uploader.upload_stream = (options, callback) => {
    const chunks = [];
    return new Writable({
      write(chunk, encoding, done) { chunks.push(chunk); done(); },
      final(done) {
        const bytes = Buffer.concat(chunks);
        assert.ok(bytes.equals(PNG), "Only the real fixture PNG may reach the fake provider");
        const publicId = options.folder + "/fixture_" + (++next);
        const resource = { secure_url: `https://res.cloudinary.com/marketplace-fixtures/image/upload/v1/${publicId}.png`,
          public_id: publicId, width: 1, height: 1, bytes: bytes.length, format: "png",
          resource_type: "image", type: "upload" };
        assets.set(publicId, resource); callback(null, resource); done();
      },
    });
  };
  cloudinary.api.resource = async (publicId) => {
    lookupCount++;
    if (!assets.has(publicId)) throw { http_code: 404 };
    return assets.get(publicId);
  };
  const app = express(); app.use(express.json());
  app.use("/marketplace", routes); app.use("/admin", adminRoutes);
  server = app.listen(0, "127.0.0.1"); await new Promise((resolve) => server.once("listening", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
});
test.beforeEach(async () => {
  await Promise.all(models.map((m) => m.collection.deleteMany({})));
  assets.clear(); lookupCount = 0;
  merchant = await user(); other = await user(); head = await user("HEAD_OFFICE");
  await Merchant.create([{ user: merchant._id, storeName: "Fixture store", businessName: "Fixture Business",
    description: "Test business only", phone: "08000000000", status: "ACTIVE" },
  { user: other._id, storeName: "Other fixture store", status: "ACTIVE" }]);
});
test.afterEach(async () => {
  assert.equal(await Transaction.countDocuments(), 0);
  assert.equal(await Ledger.countDocuments(), 0);
  for (const u of [merchant, other, head]) assert.equal((await User.findById(u._id)).walletBalance, 1250);
});
test.after(async () => {
  cloudinary.uploader.upload_stream = savedUpload; cloudinary.api.resource = savedResource;
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect(); if (mongo) await mongo.stop();
});

test("real upload route validates authentication, signatures, size and declared format", async () => {
  assert.equal((await photo(null)).status, 401);
  assert.equal((await photo(merchant, { bytes: Buffer.alloc(5 * 1024 * 1024 + 1) })).status, 413);
  assert.equal((await photo(merchant, { bytes: Buffer.from("not a PNG despite the extension") })).status, 400);
  assert.equal((await photo(merchant, { mime: "application/pdf", name: "photo.pdf" })).status, 400);
  assert.equal(assets.size, 0);
  const uploaded = await photo(); assert.equal(uploaded.status, 201);
  assert.equal(uploaded.body.width, 1); assert.equal(uploaded.body.height, 1);
  assert.ok(uploaded.body.uploadToken); assert.equal(assets.size, 1);
  assert.equal((await request("/marketplace/products/mine", {
    token: uploaded.body.uploadToken, user: null,
  })).status, 401, "An image receipt must never authenticate a session");
});

test("multiple uploads persist, survive a fresh auth session, and never auto-approve", async () => {
  const uploads = [];
  for (let i = 0; i < 3; i++) uploads.push((await photo()).body);
  const created = await request("/marketplace/products", { method: "POST", body: body(uploads) });
  assert.equal(created.status, 201); const p = created.body.product;
  assert.equal(p.status, "PENDING"); assert.equal(p.reviewRevision, 0);
  assert.equal(p.imageUrls.length, 3); assert.equal(p.imageDetails.length, 3); assert.equal(lookupCount, 0);
  assert.equal(JSON.stringify(await Product.findById(p._id).lean()).includes("uploadToken"), false);
  const refreshed = await request("/marketplace/products/mine", { token: sign(merchant) });
  assert.deepEqual(refreshed.body.products[0].imageUrls, p.imageUrls);
  assert.equal((await request("/marketplace/" + p._id, { user: null })).status, 404);
  assert.equal((await request("/marketplace", { user: null })).body.products.length, 0);
});

test("legacy installed clients verify owned URLs with Cloudinary without needing a receipt", async () => {
  const uploaded = (await photo()).body;
  const created = await request("/marketplace/products", { method: "POST",
    body: { title: "Legacy client", price: 10, stock: 1, imageUrl: uploaded.imageUrl } });
  assert.equal(created.status, 201); assert.equal(lookupCount, 1);
  assert.equal(created.body.product.imageDetails[0].width, 1);
  assets.clear();
  assert.equal((await request("/marketplace/products", { method: "POST",
    body: { title: "Missing photo", price: 10, stock: 1, imageUrl: uploaded.imageUrl } })).status, 400);
});

test("cross-owner, forged, unsafe and guessed image references cannot be persisted", async () => {
  const own = (await photo()).body, foreign = (await photo(other)).body;
  const guessed = own.imageUrl.replace(/fixture_\d+/, "guessed");
  for (const payload of [
    body([foreign]), body([own], { imageUploads: [{ imageUrl: own.imageUrl, uploadToken: "forged" }] }),
    body([own], { imageUrls: [guessed], imageUploads: [] }),
    body([own], { imageUrls: ["https://127.0.0.1/private"] }),
    body([own], { imageUrls: ["https://user:password@example.test/a.png"] }),
    body([own], { imageUrls: ["https://untrusted.example.test/a.png"] }),
    body([own], { imageUrls: "not-an-array" }),
    body([own], { status: "ACTIVE" }), body([own], { reviewRevision: 100 }),
    body([own], { imageUrls: Array(7).fill(own.imageUrl) }),
  ]) assert.equal((await request("/marketplace/products", { method: "POST", body: payload })).status, 400);
  assert.equal(await Product.countDocuments(), 0);
});

test("valid legacy single-image documents remain unchanged on read and can be corrected safely", async () => {
  const id = new mongoose.Types.ObjectId();
  await Product.collection.insertOne({ _id: id, merchant: merchant._id, merchantName: "Legacy",
    title: "Legacy", price: 100, stock: 2, imageUrl: "https://legacy.example.test/lamp.png",
    status: "ACTIVE", createdAt: new Date() });
  const read = (await request("/marketplace/products/mine")).body.products[0];
  assert.equal(read.reviewRevision, 0); assert.deepEqual(read.imageUrls, [read.imageUrl]);
  assert.equal(Object.hasOwn(await Product.collection.findOne({ _id: id }), "reviewRevision"), false);
  const edited = await request("/marketplace/products/" + id, { method: "PATCH",
    body: { title: "Corrected legacy lamp", expectedRevision: 0, resubmit: true } });
  assert.equal(edited.status, 200); assert.equal(edited.body.product.status, "PENDING");
  assert.equal(edited.body.product.reviewRevision, 1); assert.equal(lookupCount, 0);
  assert.equal(edited.body.product.imageUrl, read.imageUrl);
  assert.equal((await request("/marketplace/" + id, { user: null })).status, 404);
});

test("product detail provides real business metadata and all four review actions persist auditable feedback", async () => {
  let p = await product();
  const detail = await request("/admin/marketplace/products/" + p._id, { user: head });
  assert.equal(detail.status, 200); assert.equal(detail.body.product.business.businessName, "Fixture Business");
  assert.equal(detail.body.product.imageDetails[0].width, 1);
  for (const decision of ["REQUEST_BETTER_IMAGE", "REQUEST_PRODUCT_INFORMATION", "REJECT_PRODUCT", "APPROVE_PRODUCT"]) {
    const r = await moderate(p, decision); assert.equal(r.status, 200); p = r.body.product;
    assert.equal(p.review.decision, decision); assert.equal(p.review.reviewerId, String(head._id));
    assert.ok(p.review.reviewedAt); assert.equal(p.review.reviewedRevision, p.reviewRevision);
    const owner = (await request("/marketplace/products/mine")).body.products[0];
    assert.equal(owner.review.reason, "Please use a clearer front-view image.");
    const visible = await request("/marketplace/" + p._id, { user: null });
    assert.equal(visible.status, decision === "APPROVE_PRODUCT" ? 200 : 404);
    if (visible.status === 200) assert.equal(Object.hasOwn(visible.body.product, "review"), false);
  }
  assert.equal(await Audit.countDocuments({ "metadata.productId": String(p._id) }), 4);
  const audit = await Audit.findOne({ "metadata.productId": String(p._id) }).lean();
  assert.match(audit.metadata.contentDigest, /^[a-f\d]{64}$/);
});

test("reject and both change requests require reasons; missing revisions and unauthorized reviewers fail closed", async () => {
  const p = await product();
  for (const decision of ["REJECT_PRODUCT", "REQUEST_BETTER_IMAGE", "REQUEST_PRODUCT_INFORMATION"])
    assert.equal((await moderate(p, decision, { reason: "" })).status, 400);
  assert.equal((await moderate(p, "APPROVE_PRODUCT", { expectedRevision: undefined })).status, 409);
  assert.equal((await request("/admin/marketplace/products/" + p._id + "/approve", {
    user: merchant, method: "PATCH", body: { expectedRevision: 0, expectedStatus: "PENDING" },
  })).status, 403);
  assert.equal((await request("/admin/marketplace/products/" + p._id, { user: merchant })).status, 403);
  assert.equal((await Product.findById(p._id)).status, "PENDING"); assert.equal(await Audit.countDocuments(), 0);
});

test("stale approvals cannot approve changed content or overwrite another pending review decision", async () => {
  const p = await product();
  const changed = await request("/marketplace/products/" + p._id, { method: "PATCH",
    body: { description: "A genuinely different description", expectedRevision: p.reviewRevision, resubmit: true } });
  assert.equal(changed.status, 200);
  assert.equal((await moderate(p, "APPROVE_PRODUCT")).status, 409);
  const current = changed.body.product;
  const results = await Promise.all(["REQUEST_BETTER_IMAGE", "REQUEST_PRODUCT_INFORMATION"].map((d) => moderate(current, d)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(await Audit.countDocuments({ "metadata.productId": String(p._id) }), 1);
  assert.equal((await Product.findById(p._id)).status, "PENDING");
});

test("owner isolation, correction resubmission, suspension and public/shop visibility stay enforced", async () => {
  let p = await product();
  const wrongOwner = await request("/marketplace/products/" + p._id, { user: other, method: "PATCH",
    body: { title: "Hijacked", expectedRevision: p.reviewRevision } });
  assert.equal(wrongOwner.status, 404);
  p = (await moderate(p, "APPROVE_PRODUCT")).body.product;
  const store = await Merchant.findOne({ user: merchant._id });
  assert.equal((await request("/marketplace/shops/" + store._id, { user: null })).body.products.length, 1);
  const correction = await request("/marketplace/products/" + p._id, { method: "PATCH",
    body: { description: "Corrected description", expectedRevision: p.reviewRevision, resubmit: true } });
  assert.equal(correction.status, 200); p = correction.body.product; assert.equal(p.status, "PENDING");
  assert.equal(p.review.decision, "APPROVE_PRODUCT"); assert.ok(p.review.reviewedRevision < p.reviewRevision);
  assert.equal((await request("/marketplace/shops/" + store._id, { user: null })).body.products.length, 0);
  assert.equal((await moderate(p, "REJECT_PRODUCT")).status, 200);
  p = (await request("/marketplace/products/mine")).body.products[0];
  assert.equal((await request("/marketplace/products/" + p._id, { method: "PATCH",
    body: { title: "Replacement information", expectedRevision: p.reviewRevision, resubmit: true } })).body.product.status, "PENDING");
  p = (await request("/marketplace/products/mine")).body.products[0];
  p = (await moderate(p, "SUSPEND_PRODUCT")).body.product;
  const suspended = await request("/marketplace/products/" + p._id, { method: "PATCH",
    body: { title: "Cannot self-unsuspend", expectedRevision: p.reviewRevision, resubmit: true } });
  assert.equal(suspended.status, 200); assert.equal(suspended.body.product.status, "SUSPENDED");
});

test("branch-scoped product details cannot expose another branch's business or images", async () => {
  const p = await product(), result = {};
  await admin.getMarketplaceProduct({ params: { id: p._id },
    user: { branchId: new mongoose.Types.ObjectId() }, staffAccess: { roleName: "BRANCH_MANAGER" } }, {
    status(status) { result.status = status; return this; },
    json(body) { result.body = body; return this; },
  });
  assert.equal(result.status, 404); assert.equal(result.body.product, undefined);
  assert.equal(images.isSafeImageUrl("https://[::1]/private"), false);
});
