"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const express = require("express");
const jwt = require("jsonwebtoken");
mongoose.set("autoCreate", false); mongoose.set("autoIndex", false);
process.env.JWT_SECRET = randomBytes(32).toString("hex");
const S = require("../services/businessNetwork.service");
const { M, P, User, Transaction } = S;
const { provision } = require("../scripts/provisionBusinessNetwork");
const { createRouter } = require("../routes/businessNetwork.routes");
let repl, server, origin, users, baseline, api;
const finiteId = () => new mongoose.Types.ObjectId();
const detail = { businessName: "Sandbox Enterprise", businessCategory: "Retail", ownerName: "Sandbox Owner",
  phone: "08070000001", email: "network@example.invalid", state: "Kano", lga: "Nassarawa", address: "Sandbox business address",
  description: "Local test only", preferredServices: ["DATA", "AIRTIME"] };
const token = user => jwt.sign({ id: user._id, authTokenVersion: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
async function call(method, path, body, actor = users.customer) {
  const r = await fetch(origin + path, { method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token(actor)}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = r.headers.get("content-type")?.includes("json") ? await r.json() : await r.text();
  return { status: r.status, data: data?.data, body: data };
}
async function approved(kind = "AGENT", owner = users.customer) {
  let r = await call("PUT", "/applications/" + kind, detail, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const draft = r.data.profile;
  r = await call("POST", `/applications/${kind}/submit`, { revision: draft.revision }, owner);
  assert.equal(r.status, 200);
  r = await call("POST", `/admin/profiles/${draft._id}/review`, { status: "APPROVED", reason: "Verified local sandbox KYC",
    services: ["DATA", "AIRTIME"], group: "STANDARD", revision: r.data.profile.revision }, users.admin);
  assert.equal(r.status, 200, JSON.stringify(r.body)); return r.data.profile;
}
async function source(owner = users.customer, patch = {}) {
  const tx = await Transaction.create({ reference: "TEST-" + randomUUID(), customerId: owner._id, serviceType: "DATA",
    amount: 1000, servicepayProfit: 100, status: "SUCCESSFUL", provider: "TELECOM_ABODE",
    providerStatus: "SUCCESS", dispatchStatus: "SUCCEEDED", debitLedgerEntryId: finiteId(), ...patch });
  return tx;
}
async function rule(patch = {}) {
  return M.Rule.create({ service: "DATA", group: "STANDARD", mode: "FIXED", value: 500, minAmountKobo: 0,
    enabled: true, createdBy: users.admin._id, ...patch });
}
async function link(tx, kind = "AGENT", owner = users.customer) {
  return call("POST", "/transactions/" + kind, { transactionId: String(tx._id), consentAcknowledged: true }, owner);
}
test.before(async () => {
  repl = await MongoMemoryReplSet.create({ binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY },
    replSet: { count: 1, storageEngine: "wiredTiger" } });
  const uri = repl.getUri("network_sandbox");
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  await mongoose.connect(uri, { autoCreate: false, autoIndex: false });
  await User.createCollection(); await Transaction.createCollection();
  await require("../models/dataPriceOverride.model").createCollection();
  await require("../models/notification.model").createCollection();
  await provision({ apply: true });
  const app = express(); app.use(express.json());
  app.use("/network", createRouter({ loadRole(req, _res, next) {
    const ho = req.user.role === "HEAD_OFFICE";
    req.staffAccess = { isHeadOffice: ho, permissions: req.user.role === "STAFF" ? ["business_network.view"] : [] };
    req.staffRole = { permissions: String(req.user._id) === String(users.finance._id) ? ["finance.approve"] : [] }; next();
  } }));
  server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  origin = `http://127.0.0.1:${server.address().port}/network`; api = app;
});
test.beforeEach(async () => {
  for (const Model of Object.values(M)) await Model.collection.deleteMany({});
  await User.deleteMany({}); await Transaction.deleteMany({});
  await require("../models/dataPriceOverride.model").deleteMany({});
  await require("../models/notification.model").deleteMany({});
  users = {};
  for (const [i, name, roleName] of [[1, "customer", "CUSTOMER"], [2, "other", "CUSTOMER"], [3, "admin", "HEAD_OFFICE"], [4, "finance", "HEAD_OFFICE"], [5, "staff", "STAFF"]]) {
    users[name] = await User.create({ fullName: `Sandbox ${name}`, phone: "0807000000" + i, email: `${name}@network.example.invalid`,
      password: "OnlyLocalSandbox123!", role: roleName, status: "ACTIVE", kycVerified: true, walletBalance: 4321.12 });
  }
  baseline = (await User.find().select("_id walletBalance role authTokenVersion").sort("_id").lean());
});
test.afterEach(async () => {
  assert.deepEqual(await User.find().select("_id walletBalance role authTokenVersion").sort("_id").lean(), baseline,
    "Network operations must not mutate wallets, authentication or user roles");
});
test.after(async () => { await new Promise(resolve => server?.close(resolve)); await mongoose.disconnect(); await repl?.stop(); });
test("unauthenticated access is rejected by existing JWT middleware", async () => {
  const r = await fetch(origin + "/me"); assert.equal(r.status, 401);
});
test("customer service status hides integration diagnostics while Admin retains them", async () => {
  const controls = require("../services/businessNetwork.controls");
  assert.ok(controls.matrix(null).some(row => row.reason.includes("integration")));
  const r = await call("GET", "/me");
  assert.equal(r.status, 200);
  assert.ok(r.data.featureAccess.length > 0);
  assert.ok(r.data.featureAccess.every(row => !Object.hasOwn(row, "reason")));
  const unsupported = r.data.featureAccess.filter(row => !row.ready);
  assert.ok(unsupported.length > 0);
  assert.ok(unsupported.every(row => Object.values(row.categories).every(state => state !== "ENABLED")));
  const catalogue = await call("GET", "/catalogue");
  assert.equal(catalogue.status, 200);
  assert.equal(catalogue.data.capabilityReasons, undefined);
  assert.equal(catalogue.data.voucherContract, undefined);
});
test("customer voucher response preserves disabled state and keeps contracts Admin-only", async () => {
  await approved();
  const r = await call("GET", "/vouchers/AGENT");
  assert.equal(r.status, 200);
  assert.equal(r.data.enabled, false);
  assert.equal(r.data.status, "COMING_SOON");
  assert.equal(r.data.contract, undefined);
  assert.equal(r.data.capabilityReasons, undefined);
  const admin = await call("GET", "/admin/vouchers", undefined, users.admin);
  assert.equal(admin.status, 200);
  assert.ok(admin.data.contract);
});
test("separate Agent and Merchant applications preserve the Customer identity", async () => {
  await approved("AGENT"); await approved("MERCHANT");
  const r = await call("GET", "/me");
  assert.equal(r.data.applications.length, 2); assert.deepEqual(r.data.features, P.features);
  assert.notEqual(r.data.applications[0].networkId, r.data.applications[1].networkId);
});
test("Merchant owner approval has one canonical profile across applications, Admin and dashboard without a staff membership", async () => {
  const agent = await call("PUT", "/applications/AGENT", detail);
  let r = await call("PUT", "/applications/MERCHANT", detail);
  const id = r.data.profile._id;
  r = await call("POST", "/applications/MERCHANT/submit", { revision: r.data.profile.revision });
  assert.equal(r.status, 200);
  assert.equal((await call("GET", "/dashboard/MERCHANT")).status, 403);
  const decision = { status: "APPROVED", revision: r.data.profile.revision };
  r = await call("POST", `/admin/profiles/${id}/review`, decision, users.admin);
  assert.equal(r.status, 200);
  assert.equal((await call("POST", `/admin/profiles/${id}/review`, decision, users.admin)).status, 200);
  const me = (await call("GET", "/me")).data;
  assert.deepEqual(me.memberships, []);
  assert.equal(me.applications.find(p => p.kind === "MERCHANT").status, "APPROVED");
  assert.equal(me.applications.find(p => p.kind === "AGENT").status, agent.data.profile.status);
  const dashboard = await call("GET", "/dashboard/MERCHANT");
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.data.profile._id, id);
  assert.equal(dashboard.data.profile.status, "APPROVED");
  const admin = await call("GET", "/admin/profiles?kind=MERCHANT", null, users.admin);
  assert.equal(admin.status, 200);
  assert.equal(admin.data.items.find(p => p._id === id).status, "APPROVED");
  assert.equal(await M.Profile.countDocuments({ owner: users.customer._id, kind: "MERCHANT" }), 1);
  assert.equal(await M.Staff.countDocuments({ user: users.customer._id }), 0);
  assert.equal((await call("GET", `/dashboard/MERCHANT?profileId=${id}`, null, users.other)).status, 403);
  assert.equal((await call("GET", "/me", null, users.other)).data.applications.length, 0);
  for (const feature of ["merchantQr", "payByLink", "automaticPayouts"])
    assert.equal(dashboard.data.features[feature], false);
});
test("application cannot self-approve or mass-assign privilege fields", async () => {
  assert.equal((await call("PUT", "/applications/AGENT", { ...detail, status: "APPROVED" })).status, 400);
  const p = await approved();
  assert.equal((await call("POST", `/admin/profiles/${p._id}/review`, { status: "SUSPENDED", reason: "Not authorized", revision: p.revision })).status, 403);
});
test("submission checks required fields and optimistic revision", async () => {
  const r = await call("PUT", "/applications/AGENT", { businessName: "Incomplete" });
  assert.equal((await call("POST", "/applications/AGENT/submit", { revision: r.data.profile.revision })).status, 400);
  assert.equal((await call("PUT", "/applications/AGENT", { ...detail, revision: 999 })).status, 409);
});
test("approval requires existing verified KYC, without triggering identity verification", async () => {
  await User.updateOne({ _id: users.customer._id }, { $set: { kycVerified: false } });
  let r = await call("PUT", "/applications/AGENT", detail);
  r = await call("POST", "/applications/AGENT/submit", { revision: r.data.profile.revision });
  r = await call("POST", `/admin/profiles/${r.data.profile._id}/review`, { status: "APPROVED", revision: r.data.profile.revision, reason: "Review only", services: ["DATA"] }, users.admin);
  assert.equal(r.status, 409); assert.equal(r.body.code, "NETWORK_KYC_REQUIRED");
});
test("one-click approval activates requested allowed services without invented pricing and is idempotent", async () => {
  for (const kind of ["AGENT", "MERCHANT"]) {
    let r = await call("PUT", "/applications/" + kind, detail);
    const id = r.data.profile._id;
    r = await call("POST", "/applications/" + kind + "/submit", { revision: r.data.profile.revision });
    const decision = { status: "APPROVED", revision: r.data.profile.revision };
    const results = await Promise.all([call("POST", `/admin/profiles/${id}/review`, decision, users.admin),
      call("POST", `/admin/profiles/${id}/review`, decision, users.admin)]);
    assert.deepEqual(results.map(x => x.status), [200, 200]);
    assert.equal(results.filter(x => x.data.replay).length, 1);
    const profile = await M.Profile.findById(id).lean();
    assert.equal(profile.status, "APPROVED"); assert.equal(profile.group, "STANDARD");
    assert.deepEqual([...profile.services].sort(), ["AIRTIME", "DATA"]); assert.equal(profile.approvalWindows.length, 1);
    assert.equal(await M.Audit.countDocuments({ profile: id, action: "APPLICATION_APPROVED" }), 1);
    assert.equal(await require("../models/notification.model").countDocuments({ referenceId: id, relatedStatus: "APPROVED" }), 1);
    assert.equal((await call("GET", "/dashboard/" + kind)).status, 200);
    assert.equal((await call("POST", `/admin/profiles/${id}/review`, { ...decision, services: ["DATA"] }, users.admin)).status, 409);
  }
});
test("Review and Reject accept optional feedback; retries do not create extra audit events", async () => {
  let r = await call("PUT", "/applications/AGENT", detail);
  const id = r.data.profile._id;
  r = await call("POST", "/applications/AGENT/submit", { revision: r.data.profile.revision });
  for (const status of ["UNDER_REVIEW", "REJECTED"]) {
    const decision = { status, revision: r.data.profile.revision };
    r = await call("POST", `/admin/profiles/${id}/review`, decision, users.admin);
    assert.equal(r.status, 200); assert.equal(r.data.profile.status, status);
    const again = await call("POST", `/admin/profiles/${id}/review`, decision, users.admin);
    assert.equal(again.status, 200); assert.equal(again.data.replay, true);
    assert.equal(await M.Audit.countDocuments({ profile: id, action: "APPLICATION_" + status }), 1);
  }
  assert.equal((await call("GET", "/dashboard/AGENT")).status, 403);
});
test("Head Office can explicitly configure approved business access without rewriting historical authority", async () => {
  const profile = await approved("MERCHANT");
  const previousPurchase = await source(users.customer, { serviceType: "AIRTIME" });
  const change = { status: "APPROVED", configurationOnly: true, revision: profile.revision,
    services: ["DATA"], group: "STANDARD", reason: "Explicit sandbox service restriction" };
  const path = `/admin/profiles/${profile._id}/review`;
  assert.equal((await call("POST", path, change, users.other)).status, 403);
  assert.equal((await call("POST", path, { ...change, reason: "" }, users.admin)).status, 400);
  assert.equal((await call("POST", path, { ...change, services: ["EXAM_PIN"] }, users.admin)).status, 400);
  const result = await call("POST", path, change, users.admin);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.data.configurationChanged, true);
  assert.equal(result.data.profile.status, "APPROVED");
  assert.deepEqual(result.data.profile.services, ["DATA"]);
  assert.equal(result.data.profile.approvalWindows.length, 2);
  assert.ok(result.data.profile.approvalWindows[0].end);
  assert.equal(P.approvalCovers(result.data.profile, previousPurchase.createdAt, "AIRTIME"), true);
  assert.equal(P.approvalCovers(result.data.profile, new Date(), "AIRTIME"), false);
  const pricing = require("../services/businessNetwork.pricing");
  await assert.rejects(pricing.context(users.customer, "MERCHANT", "airtime"),
    { code: "NETWORK_SERVICE_NOT_APPROVED" });
  assert.equal((await pricing.context(users.customer, "MERCHANT", "data")).category, "MERCHANT");
  assert.equal((await call("POST", path, change, users.admin)).status, 409);
  assert.equal(await M.Audit.countDocuments({ action: "BUSINESS_ACCESS_CONFIGURED" }), 1);
  assert.equal(await Transaction.countDocuments(), 1);
});
test("feature controls are scoped, revisioned and cannot activate unavailable payment or direct infrastructure", async () => {
  let r = await call("GET", "/admin/controls", null, users.admin);
  assert.equal(r.status, 200);
  assert.equal(r.data.features.find(row => row.key === "airtime").categories.CUSTOMER, "ENABLED");
  assert.equal((await call("PUT", "/admin/controls", { revision: 0, reason: "Unauthorized", features: {} })).status, 403);
  for (const key of ["directAirtime", "directData", "rechargePrinting", "bluetooth", "merchantQr"]) {
    r = await call("PUT", "/admin/controls", { revision: 0, reason: "No false activation", features: { MERCHANT: { [key]: "ENABLED" } } }, users.admin);
    assert.equal(r.status, 409); assert.equal(await M.Settings.countDocuments(), 0);
  }
  r = await call("PUT", "/admin/controls", { revision: 0, reason: "Scoped maintenance", features: { AGENT: { customerDirectory: "MAINTENANCE" } } }, users.admin);
  assert.equal(r.status, 200);
  assert.equal(r.data.features.find(row => row.key === "customerDirectory").categories.MERCHANT, "ENABLED");
  assert.equal((await call("PUT", "/admin/controls", { revision: 0, reason: "Stale", features: {} }, users.admin)).status, 409);
  assert.equal(await M.Audit.countDocuments({ action: "FEATURE_ACCESS_CHANGED" }), 1);
});
test("disabled benefits reject direct business requests without hiding existing records or disabling the other category", async () => {
  await approved("AGENT"); const merchant = await approved("MERCHANT");
  const r = await call("PUT", "/admin/controls", { revision: 0, reason: "Pause new directory activity", features: { AGENT: { customerDirectory: "DISABLED" } } }, users.admin);
  assert.equal(r.status, 200);
  const contact = { name: "Consenting sandbox customer", phone: "08071111111", consentAcknowledged: true };
  assert.equal((await call("POST", "/directory/AGENT", contact)).status, 403);
  assert.equal((await call("GET", "/directory/AGENT")).status, 200);
  assert.equal((await call("POST", "/directory/MERCHANT", contact)).status, 201);
  const branch = await call("POST", `/profiles/${merchant._id}/branches`, { name: "Sandbox branch", address: "Sandbox address" });
  assert.equal(branch.status, 201);
  const invitation = await call("POST", `/profiles/${merchant._id}/staff`, {
    userId: String(users.other._id), branchId: branch.data.branch._id, permissions: ["reports"],
  });
  assert.equal(invitation.status, 201);
  assert.equal((await call("PUT", "/admin/controls", { revision: 1, reason: "Pause new staff access",
    features: { MERCHANT: { merchantStaff: "DISABLED" } } }, users.admin)).status, 200);
  assert.equal((await call("POST", `/staff/${invitation.data.staff._id}/accept`, {}, users.other)).status, 403);
  assert.equal((await call("POST", `/profiles/${merchant._id}/branches`, { name: "Another", address: "Not admitted" })).status, 403);
  assert.equal((await call("PATCH", `/staff/${invitation.data.staff._id}`, { status: "SUSPENDED" })).status, 200);
});
test("Data category pricing uses Head Office network management, atomic updates and no Customer price changes", async () => {
  const C = require("../services/telecomAbodeDataCatalog.service"), Pricing = require("../services/businessNetwork.pricing");
  const original = C.getCatalog;
  C.getCatalog = async () => [{ code: "TEST-DATA-ID", pricingCode: "canonical-plan", name: "Sandbox 1GB", price: 80 }];
  try {
    const row = await Pricing.Prices.create({ networkCode: "01", planCode: "canonical-plan", providerPrice: 80, sellingPrice: 100, active: true });
    assert.equal(Pricing.dataPrice(row, "AGENT", 80), null, "Agent must not inherit Customer pricing");
    assert.equal(Pricing.dataPrice(row, "MERCHANT", 80), null, "Merchant must not inherit Customer pricing");
    assert.equal(Pricing.dataPrice(row, "CUSTOMER", 80), 100);
    const request = { network: "01", reason: "Explicit sandbox category prices", changes: [
      { code: "TEST-DATA-ID", category: "AGENT", revision: 0, rule: { enabled: true, sellingPrice: 90, maximumProviderCost: 85 } },
      { code: "TEST-DATA-ID", category: "MERCHANT", revision: 0, rule: { enabled: true, sellingPrice: 95, maximumProviderCost: 90 } },
    ] };
    assert.equal((await call("PUT", "/admin/pricing", request, users.other)).status, 403);
    assert.equal((await call("PUT", "/admin/pricing", {}, users.admin)).status, 400);
    assert.equal((await call("PUT", "/admin/pricing", request, users.finance)).status, 200);
    const saved = await Pricing.Prices.findById(row._id).lean();
    assert.equal(saved.sellingPrice, 100); assert.equal(Pricing.dataPrice(saved, "CUSTOMER", 80), 100);
    assert.equal(Pricing.dataPrice(saved, "AGENT", 80), 90);
    assert.equal(Pricing.dataPrice(saved, "MERCHANT", 80), 95);
    assert.equal(Pricing.dataPrice(saved, "AGENT", 86), null, "cost increases must fail closed");
    assert.equal((await call("PUT", "/admin/pricing", request, users.finance)).status, 409);
    const page = await call("GET", "/admin/pricing?network=01", null, users.admin);
    assert.equal(page.data.items[0].categories.AGENT.effectivePrice, 90);
    assert.equal(await M.Audit.countDocuments({ action: "BUSINESS_DATA_PRICE_CHANGED" }), 1);
    request.changes[0].revision = 1; request.changes[0].rule.sellingPrice = 79;
    assert.equal((await call("PUT", "/admin/pricing", request, users.finance)).status, 400);
    assert.equal((await Pricing.Prices.findById(row._id)).businessPrices.AGENT.sellingPrice, 90);
  } finally { C.getCatalog = original; }
});
test("business price context requires the authenticated owner's active approved and KYC-verified profile", async () => {
  const Pricing = require("../services/businessNetwork.pricing");
  assert.equal((await Pricing.category(users.customer)).category, "CUSTOMER");
  await assert.rejects(Pricing.category(users.customer, "AGENT"), { code: "NETWORK_NOT_FOUND" });
  const profile = await approved("AGENT");
  assert.equal((await Pricing.category(users.customer, "AGENT")).category, "AGENT");
  assert.equal((await Pricing.context(users.customer, "AGENT", "data")).category, "AGENT");
  await M.Profile.updateOne({ _id: profile._id }, { $set: { services: [] } });
  await assert.rejects(Pricing.context(users.customer, "AGENT", "data"), { code: "NETWORK_SERVICE_NOT_APPROVED" });
  await assert.rejects(Pricing.context(users.customer, "AGENT", "airtime"), { code: "NETWORK_SERVICE_NOT_APPROVED" });
  assert.equal((await Pricing.context(users.customer, undefined, "data")).category, "CUSTOMER");
  await assert.rejects(Pricing.category(users.other, "AGENT"), { code: "NETWORK_NOT_FOUND" });
  await call("POST", `/admin/profiles/${profile._id}/review`, { status: "SUSPENDED", revision: profile.revision }, users.admin);
  await assert.rejects(Pricing.category(users.customer, "AGENT"), { code: "NETWORK_APPROVAL_REQUIRED" });
});
test("Merchant funding uses general wallet funding rules without a ₦50,000 restriction", async () => {
  const funding = require("../services/businessNetwork.funding");
  const initial = await call("GET", "/funding-policy");
  assert.equal(initial.status, 200);
  assert.equal(initial.data.minimumKobo, 10000);
  await approved("AGENT");
  assert.equal((await call("GET", "/funding-policy")).data.minimumKobo, 10000);
  const merchant = await approved("MERCHANT");
  // Even if a legacy settings document contains merchantMinimumFundingKobo: 5000000, it must not block Merchants.
  await M.Settings.findByIdAndUpdate("network", { $set: { "premium.merchantMinimumFundingKobo": 5000000 } }, { upsert: true });
  const policy = await call("GET", "/funding-policy");
  assert.equal(policy.data.category, "MERCHANT");
  assert.equal(policy.data.minimumKobo, 10000);
  assert.equal(funding.validateAmount(100, policy.data.minimumKobo), 10000);
  assert.equal(funding.validateAmount(5000, policy.data.minimumKobo), 500000);
  assert.equal(funding.validateAmount(49999.99, policy.data.minimumKobo), 4999999);
  assert.throws(() => funding.validateAmount(99.99, policy.data.minimumKobo),
    { code: "NETWORK_FUNDING_BELOW_MINIMUM" });
  const axios = require("axios"), originalPost = axios.post;
  const originalKey = process.env.PAYSTACK_SECRET_KEY;
  process.env.PAYSTACK_SECRET_KEY = "sk_test_sandbox_only";
  let capturedPaystackBody = null;
  axios.post = async (_url, body) => {
    capturedPaystackBody = body;
    return {
      data: {
        status: true,
        data: {
          authorization_url: "https://checkout.paystack.test/auth",
          access_code: "access_sandbox",
          reference: "ref_sandbox_merchant",
        },
      },
    };
  };
  try {
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; } };
    await require("../controllers/paystack.controller").initializePayment({
      user: users.customer, body: { amount: 5000 },
    }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.success, true);
    assert.equal(capturedPaystackBody.amount, 500000);
  } finally {
    axios.post = originalPost;
    if (originalKey === undefined) delete process.env.PAYSTACK_SECRET_KEY;
    else process.env.PAYSTACK_SECRET_KEY = originalKey;
  }
  for (const amount of [NaN, Infinity, -1, 100.001, "100"])
    assert.throws(() => funding.validateAmount(amount, policy.data.minimumKobo));
  const settings = await call("GET", "/admin/settings", null, users.admin);
  assert.equal(settings.data.merchantMinimumFundingKobo, 10000);
  assert.equal((await call("PUT", "/admin/settings", {
    merchantMinimumFundingKobo: 5000000, revision: settings.data.revision, reason: "Removed policy",
  }, users.admin)).status, 400);
  await call("POST", `/admin/profiles/${merchant._id}/review`,
    { status: "SUSPENDED", revision: merchant.revision, reason: "Sandbox suspension" }, users.admin);
  assert.equal((await call("GET", "/funding-policy")).data.minimumKobo, 10000);
});
test("branch and staff controls are independent without bypassing the legacy master disable", async () => {
  const profile = await approved("MERCHANT");
  const base = `/profiles/${profile._id}`;
  const created = await call("POST", `${base}/branches`, { name: "Sandbox", address: "Local test only" });
  assert.equal(created.status, 201);
  const branchId = created.data.branch._id;
  let revision = 0;
  const configure = async features => {
    const result = await call("PUT", "/admin/controls", { revision, reason: "Isolated permission test",
      features: { MERCHANT: features } }, users.admin);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    revision = result.data.revision;
    return result;
  };
  await configure({ branchManagement: "DISABLED", staffManagement: "ENABLED" });
  assert.equal((await call("POST", `${base}/branches`, { name: "Blocked", address: "Local test only" })).status, 403);
  const invitation = await call("POST", `${base}/staff`, {
    userId: String(users.other._id), branchId, permissions: ["reports"],
  });
  assert.equal(invitation.status, 201, JSON.stringify(invitation.body));
  assert.equal((await call("PATCH", `${base}/branches/${branchId}`, { status: "SUSPENDED" })).status, 200);
  assert.equal((await call("PATCH", `${base}/branches/${branchId}`, { status: "ACTIVE" })).status, 403);
  await configure({ branchManagement: "ENABLED", staffManagement: "DISABLED" });
  assert.equal((await call("PATCH", `${base}/branches/${branchId}`, { status: "ACTIVE" })).status, 200);
  assert.equal((await call("POST", `${base}/staff`, {
    userId: String(users.staff._id), branchId, permissions: ["reports"],
  })).status, 403);
  assert.equal((await call("POST", `/staff/${invitation.data.staff._id}/accept`, {}, users.other)).status, 403);
  const legacy = await configure({ merchantStaff: "DISABLED", branchManagement: "ENABLED", staffManagement: "ENABLED" });
  for (const key of ["branchManagement", "staffManagement"])
    assert.equal(legacy.data.features.find(row => row.key === key).categories.MERCHANT, "DISABLED");
  assert.equal((await call("POST", `${base}/branches`, { name: "Still blocked", address: "Local test only" })).status, 403);
});
test("Airtime pricing requires Head Office network management and preserves Customer pricing and provider routing", async () => {
  const provider = require("../services/telecomAbodeBillsProvider.service"), manager = require("../services/providerManagement.service");
  const oldProvider = provider.createTelecomAbodeBillsProvider, oldConfig = manager.getServiceConfig;
  provider.createTelecomAbodeBillsProvider = () => ({ getAirtimeNetworks: async () => [{ providerId: 7, displayName: "Sandbox MTN" }] });
  manager.getServiceConfig = async () => ({ airtimeMarkupBps: 300, primaryProvider: "TELECOM_ABODE" });
  try {
    const body = { revision: 0, reason: "Sandbox category rates", changes: [
      { network: "7", category: "AGENT", enabled: true, markupBps: 400 },
      { network: "7", category: "MERCHANT", enabled: true, markupBps: 500 },
    ] };
    assert.equal((await call("PUT", "/admin/airtime-pricing", body, users.other)).status, 403);
    assert.equal((await call("PUT", "/admin/airtime-pricing", {}, users.admin)).status, 400);
    const unconfigured = (await call("GET", "/admin/airtime-pricing", null, users.admin)).data.items[0].categories;
    const pricing = require("../services/businessNetwork.pricing");
    assert.throws(() => pricing.airtimePrice(null, "AGENT", "7", 100, 300),
      { code: "NETWORK_PRICE_NOT_CONFIGURED" });
    assert.throws(() => pricing.airtimePrice(null, "MERCHANT", "7", 100, 300),
      { code: "NETWORK_PRICE_NOT_CONFIGURED" });
    assert.equal(pricing.airtimePrice(null, "CUSTOMER", "7", 100, 300).price, 103);
    for (const category of ["AGENT", "MERCHANT"]) {
      assert.equal(unconfigured[category].configured, false);
      assert.equal(unconfigured[category].inherited, false);
      assert.equal(unconfigured[category].requiresConfiguration, true);
      assert.equal(unconfigured[category].enabled, false);
      assert.equal(unconfigured[category].markupBps, null);
    }
    assert.equal((await call("PUT", "/admin/airtime-pricing", { ...body, changes: [{ ...body.changes[0], markupBps: -1 }] }, users.finance)).status, 400);
    assert.equal((await call("PUT", "/admin/airtime-pricing", { ...body, changes: [{ ...body.changes[0], markupBps: 100 }] }, users.finance)).status, 400);
    assert.equal((await call("PUT", "/admin/airtime-pricing", { ...body, changes: [{ ...body.changes[0], category: "CUSTOMER" }] }, users.finance)).status, 400);
    assert.equal((await call("PUT", "/admin/airtime-pricing", body, users.finance)).status, 200);
    const page = await call("GET", "/admin/airtime-pricing", null, users.admin);
    assert.equal(page.data.customerMarkupBps, 300); assert.equal(page.data.providerCost, null);
    assert.equal(page.data.items[0].categories.AGENT.markupBps, 400);
    assert.equal(page.data.items[0].categories.MERCHANT.markupBps, 500);
    assert.equal(page.data.items[0].categories.AGENT.configured, true);
    assert.equal(page.data.items[0].categories.AGENT.inherited, false);
    assert.equal(page.data.items[0].categories.AGENT.enabled, true);
    assert.equal((await call("PUT", "/admin/airtime-pricing", body, users.finance)).status, 409);
    assert.equal(await M.Audit.countDocuments({ action: "BUSINESS_AIRTIME_PRICE_CHANGED" }), 1);
  } finally { provider.createTelecomAbodeBillsProvider = oldProvider; manager.getServiceConfig = oldConfig; }
});
test("suspension blocks access; reactivation does not authorize purchases in the suspension gap", async () => {
  const p = await approved();
  let r = await call("POST", `/admin/profiles/${p._id}/review`, { status: "SUSPENDED", revision: p.revision, reason: "Sandbox suspension" }, users.admin);
  assert.equal(r.status, 200); assert.equal((await call("GET", "/dashboard/AGENT")).status, 403);
  const tx = await source();
  r = await call("POST", `/admin/profiles/${p._id}/review`, { status: "APPROVED", revision: r.data.profile.revision, reason: "Sandbox restoration", services: ["DATA"] }, users.admin);
  assert.equal(r.status, 200); assert.equal((await link(tx)).status, 403);
});
test("other customers cannot inspect or attribute another owner's purchases", async () => {
  const p = await approved(); await approved("AGENT", users.other);
  assert.equal((await call("GET", `/dashboard/AGENT?profileId=${p._id}`, null, users.other)).status, 403);
  assert.equal((await link(await source(users.other))).status, 403);
});
test("non-Head Office explicit read permission never provides global scope or review authority", async () => {
  const p = await approved();
  const list = await call("GET", "/admin/profiles", null, users.staff);
  assert.equal(list.status, 200); assert.equal(list.data.total, 0);
  assert.equal((await call("GET", `/admin/profiles/${p._id}`, null, users.staff)).status, 404);
  assert.equal((await call("POST", `/admin/profiles/${p._id}/review`, { status: "SUSPENDED", revision: p.revision, reason: "Unauthorized" }, users.staff)).status, 403);
});
test("own-wallet attribution requires consent and is idempotent without new payment records", async () => {
  await approved(); const tx = await source();
  assert.equal((await call("POST", "/transactions/AGENT", { transactionId: String(tx._id) })).status, 400);
  assert.equal((await link(tx)).status, 201); assert.equal((await link(tx)).status, 200);
  assert.equal(await M.Activity.countDocuments(), 1); assert.equal(await Transaction.countDocuments(), 1);
});
test("confirmed provider success accrues one margin-bounded commission", async () => {
  await approved(); await rule(); const tx = await source();
  const r = await link(tx); assert.equal(r.status, 201, JSON.stringify(r.body));
  await S.reconcileActivity(r.data.activity._id); await S.reconcileActivity(r.data.activity._id);
  const rows = await M.Ledger.find().lean(); assert.equal(rows.length, 1); assert.equal(rows[0].amountKobo, 500);
  assert.equal((await call("GET", "/commissions/AGENT")).data.totals.pendingKobo, 500);
});
test("pending, failed, timeout and unknown outcomes never accrue or alter the source outcome", async () => {
  await approved(); await rule();
  for (const status of ["PENDING", "FAILED", "SUCCESSFUL"]) {
    const tx = await source(users.customer, { status, providerStatus: "UNKNOWN", dispatchStatus: "UNKNOWN" });
    assert.equal((await link(tx)).status, 201);
    assert.equal((await Transaction.findById(tx._id)).status, status);
  }
  assert.equal(await M.Ledger.countDocuments(), 0);
});
test("a later authenticated-success fixture is reconciled without replaying a purchase", async () => {
  await approved(); await rule(); const tx = await source(users.customer, { status: "PENDING", providerStatus: "UNKNOWN", dispatchStatus: "UNKNOWN" });
  const r = await link(tx); assert.equal(await M.Ledger.countDocuments(), 0);
  await Transaction.updateOne({ _id: tx._id }, { $set: { status: "SUCCESSFUL", providerStatus: "SUCCESS", dispatchStatus: "SUCCEEDED" } });
  await S.reconcileActivity(r.data.activity._id);
  assert.equal(await M.Ledger.countDocuments({ event: "ACCRUAL" }), 1); assert.equal(await Transaction.countDocuments(), 1);
});
test("refund creates one compensating commission row without deleting history", async () => {
  await approved(); await rule(); const tx = await source(); const r = await link(tx);
  await Transaction.updateOne({ _id: tx._id }, { $set: { status: "REFUNDED", reversalLedgerEntryId: finiteId() } });
  await S.reconcileActivity(r.data.activity._id); await S.reconcileActivity(r.data.activity._id);
  assert.equal(await M.Ledger.countDocuments(), 2);
  const totals = (await call("GET", "/commissions/AGENT")).data.totals;
  assert.equal(totals.earnedKobo, 500); assert.equal(totals.reversedKobo, 500); assert.equal(totals.pendingKobo, 0);
});
test("manual settlement requires explicit finance permission, is idempotent and never sends money", async () => {
  const p = await approved(); await rule(); const tx = await source(); await link(tx);
  const entry = await M.Ledger.findOne({ event: "ACCRUAL" });
  const body = { profileId: p._id, commissionIds: [String(entry._id)], reference: "SANDBOX-MANUAL-REFERENCE",
    paidAt: new Date().toISOString(), reason: "Recorded sandbox transfer evidence", confirmation: true };
  assert.equal((await call("POST", "/admin/commissions/settle", body, users.admin)).status, 403);
  let r = await call("POST", "/admin/commissions/settle", body, users.finance);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.data.moneySent, false); assert.equal(r.data.providerVerified, false);
  r = await call("POST", "/admin/commissions/settle", body, users.finance);
  assert.equal(r.status, 200); assert.equal(await M.Ledger.countDocuments({ event: "SETTLEMENT" }), 1);
});
test("paid commission reversal remains a recovery liability, not a wallet deduction", async () => {
  const p = await approved(); await rule(); const tx = await source(); const result = await link(tx);
  const entry = await M.Ledger.findOne({ event: "ACCRUAL" });
  assert.equal((await call("POST", "/admin/commissions/settle", { profileId: p._id, commissionIds: [String(entry._id)],
    reference: "SANDBOX-PAID", paidAt: new Date().toISOString(), reason: "Sandbox proof", confirmation: true }, users.finance)).status, 200);
  await Transaction.updateOne({ _id: tx._id }, { $set: { status: "REFUNDED" } });
  await S.reconcileActivity(result.data.activity._id);
  assert.equal((await call("GET", "/commissions/AGENT")).data.totals.recoveryKobo, 500);
});
test("a future commission rule cannot rewrite old purchases", async () => {
  await approved(); const tx = await source(); await new Promise(resolve => setTimeout(resolve, 5)); await rule();
  assert.equal((await link(tx)).status, 201); assert.equal(await M.Ledger.countDocuments(), 0);
});
test("disabling a rule preserves eligibility for purchases during its effective period", async () => {
  await approved(); const configured = await rule(); const tx = await source(users.customer, { status: "PENDING", providerStatus: "UNKNOWN", dispatchStatus: "UNKNOWN" });
  const r = await link(tx);
  assert.equal((await call("PATCH", `/admin/rules/${configured._id}`, { enabled: false }, users.finance)).status, 200);
  await Transaction.updateOne({ _id: tx._id }, { $set: { status: "SUCCESSFUL", providerStatus: "SUCCESS", dispatchStatus: "SUCCEEDED" } });
  await S.reconcileActivity(r.data.activity._id); assert.equal(await M.Ledger.countDocuments({ event: "ACCRUAL" }), 1);
});
test("Merchant staff must accept invitations and remain isolated to the assigned branch", async () => {
  const p = await approved("MERCHANT");
  const branch = (await call("POST", `/profiles/${p._id}/branches`, { name: "Test branch", address: "Sandbox address" })).data.branch;
  const staff = (await call("POST", `/profiles/${p._id}/staff`, { userId: String(users.other._id), branchId: branch._id, permissions: ["reports"] })).data.staff;
  assert.equal((await call("GET", `/dashboard/MERCHANT?profileId=${p._id}`, null, users.other)).status, 403);
  assert.equal((await call("POST", `/staff/${staff._id}/accept`, {}, users.other)).status, 200);
  assert.equal((await call("GET", `/dashboard/MERCHANT?profileId=${p._id}`, null, users.other)).status, 200);
  assert.equal((await call("GET", `/commissions/MERCHANT?profileId=${p._id}`, null, users.other)).status, 403);
  assert.equal((await call("GET", `/profiles/${p._id}/branches`, null, users.other)).status, 404);
  assert.equal((await call("PATCH", `/staff/${staff._id}`, { status: "SUSPENDED" })).status, 200);
  assert.equal((await call("GET", `/dashboard/MERCHANT?profileId=${p._id}`, null, users.other)).status, 403);
});
test("search, filtering, real CSV export and complete-period totals use only attributed records", async () => {
  await approved(); await link(await source());
  const list = await call("GET", "/admin/profiles?kind=AGENT&state=Kano&search=Sandbox", null, users.admin);
  assert.equal(list.data.total, 1);
  const summary = await call("GET", "/dashboard/AGENT?period=day");
  assert.equal(summary.data.summary.successful, 1); assert.equal(summary.data.summary.volumeKobo, 100000);
  const csv = await call("GET", "/reports/AGENT?format=csv");
  assert.equal(csv.status, 200); assert.match(csv.body, /amount_kobo/); assert.match(csv.body, /SUCCESSFUL/);
});
test("unsupported QR, Pay-by-Link and payouts cannot be enabled through settings", async () => {
  assert.equal((await call("PUT", "/admin/settings", { merchantQr: true }, users.admin)).status, 400);
  assert.equal((await call("PUT", "/admin/settings", { categories: ["Retail", "Services"] }, users.admin)).status, 200);
  assert.deepEqual((await call("GET", "/admin/settings", null, users.admin)).data.features, P.features);
});
test("policy uses integer basis points, bounds margin, and does not treat a timeout as failure", () => {
  const tx = { serviceType: "DATA", amount: 1000, servicepayProfit: 10, status: "SUCCESSFUL", dispatchStatus: "SUCCEEDED", providerStatus: "SUCCESS", debitLedgerEntryId: "fixture" };
  assert.equal(P.commission(tx, { mode: "PERCENT", value: 500, enabled: true, minAmountKobo: 0 }), 1000);
  assert.equal(P.commission({ ...tx, providerStatus: "UNKNOWN" }, { mode: "FIXED", value: 500, enabled: true }), 0);
  assert.throws(() => P.integer(1.5, "money"));
  assert.match(P.csv([{ reference: "=EVIL()", serviceType: "DATA", status: "PENDING", amountKobo: 100, createdAt: new Date() }]), /'=EVIL/);
});
test("concurrent commission reconciliation creates a single durable accrual", async () => {
  await approved(); await rule(); const tx = await source(); const result = await link(tx);
  await Promise.all([S.reconcileActivity(result.data.activity._id), S.reconcileActivity(result.data.activity._id)]);
  assert.equal(await M.Ledger.countDocuments({ event: "ACCRUAL" }), 1);
});
test("unique profile and activity indexes prevent independent duplicate claims", async () => {
  const p = await approved(); const tx = await source(); await link(tx);
  await assert.rejects(M.Profile.create({ owner: users.customer._id, kind: "AGENT" }), e => e.code === 11000);
  await assert.rejects(M.Activity.create({ profile: p._id, actor: users.customer._id, transaction: tx._id,
    consent: { acknowledged: true, acknowledgedAt: new Date() } }), e => e.code === 11000);
});
test("schema readiness verification never creates missing namespaces", async () => {
  const before = (await mongoose.connection.db.listCollections({}, { nameOnly: true }).toArray()).map(x => x.name).sort();
  await S.ensureReady({ fresh: true });
  const after = (await mongoose.connection.db.listCollections({}, { nameOnly: true }).toArray()).map(x => x.name).sort();
  assert.deepEqual(after, before);
});
test("business complaints reuse existing customer support tickets and request idempotency", async () => {
  const body = { kind: "AGENT", subject: "Sandbox network assistance", message: "This is an isolated local support test.", idempotencyKey: randomUUID() };
  const result = await call("POST", "/support", body);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  const duplicate = await call("POST", "/support", body);
  assert.equal(duplicate.status, 200);
  assert.equal(result.data.caseReference, duplicate.data.caseReference);
});
test("a manual bank reference cannot be reused for a different settlement", async () => {
  const p = await approved(); await rule(); await link(await source()); await link(await source());
  const rows = await M.Ledger.find({ event: "ACCRUAL" });
  const body = { profileId: p._id, commissionIds: [String(rows[0]._id)], reference: "UNIQUE-SANDBOX-BANK-REF",
    paidAt: new Date().toISOString(), reason: "Manual sandbox evidence", confirmation: true };
  assert.equal((await call("POST", "/admin/commissions/settle", body, users.finance)).status, 200);
  assert.equal((await call("POST", "/admin/commissions/settle", { ...body, commissionIds: [String(rows[1]._id)] }, users.finance)).status, 409);
  assert.equal(await M.Settlement.countDocuments(), 1);
});
test("network accounting, settlement evidence and audit history are append-only", async () => {
  await approved(); await rule(); await link(await source());
  await assert.rejects(M.Ledger.updateMany({}, { $set: { amountKobo: 123 } }), /append-only/);
  await assert.rejects(M.Audit.deleteMany({}), /append-only/);
  await assert.rejects(M.Settlement.updateMany({}, { $set: { amountKobo: 123 } }), /append-only/);
});
test("branch suspension and changed staff permissions require fresh consent", async () => {
  const p = await approved("MERCHANT");
  const branch = (await call("POST", `/profiles/${p._id}/branches`, { name: "Restricted branch", address: "Sandbox address" })).data.branch;
  const staff = (await call("POST", `/profiles/${p._id}/staff`, { userId: String(users.other._id), branchId: branch._id, permissions: ["reports"] })).data.staff;
  await call("POST", `/staff/${staff._id}/accept`, {}, users.other);
  assert.equal((await call("PATCH", `/profiles/${p._id}/branches/${branch._id}`, { status: "SUSPENDED" })).status, 200);
  assert.equal((await call("GET", `/dashboard/MERCHANT?profileId=${p._id}`, null, users.other)).status, 403);
  await call("PATCH", `/profiles/${p._id}/branches/${branch._id}`, { status: "ACTIVE" });
  assert.equal((await call("GET", `/dashboard/MERCHANT?profileId=${p._id}`, null, users.other)).status, 403);
  assert.equal((await call("PATCH", `/staff/${staff._id}`, { status: "INVITED", branchId: branch._id, permissions: ["payments"] })).status, 200);
  assert.equal((await call("GET", `/dashboard/MERCHANT?profileId=${p._id}`, null, users.other)).status, 403);
  assert.equal((await call("POST", `/staff/${staff._id}/accept`, {}, users.other)).status, 200);
  assert.equal((await call("GET", `/dashboard/MERCHANT?profileId=${p._id}`, null, users.other)).status, 403);
  assert.equal((await call("GET", `/eligible-transactions/MERCHANT?profileId=${p._id}`, null, users.other)).status, 200);
});
test("missing storage prerequisites fail closed without creating a namespace", async () => {
  const db = mongoose.connection.db, original = db.listCollections;
  const missing = M.Settings.collection.name;
  db.listCollections = function (filter, options) {
    if (filter?.name === missing) return { hasNext: async () => false };
    return original.call(this, filter, options);
  };
  try { await assert.rejects(S.ensureReady({ fresh: true }), error => error.code === "NETWORK_NOT_READY" && error.status === 503); }
  finally { db.listCollections = original; }
  assert.equal(await db.listCollections({ name: missing }).hasNext(), true);
  await S.ensureReady({ fresh: true });
});
test("KYC withdrawal blocks new business authority without hiding the owner's history", async () => {
  await approved(); await link(await source());
  await User.updateOne({ _id: users.customer._id }, { $set: { kycVerified: false } });
  assert.equal((await call("GET", "/dashboard/AGENT")).status, 403);
  assert.equal((await call("GET", "/transactions/AGENT")).status, 200);
  assert.equal((await call("GET", "/commissions/AGENT")).status, 200);
});
test("pagination and summaries cover all scoped transactions rather than the displayed page", async () => {
  const p = await approved();
  const txs = await Transaction.insertMany(Array.from({ length: 55 }, () => ({
    reference: "PAGING-" + randomUUID(), customerId: users.customer._id, serviceType: "DATA", amount: 1, status: "PENDING",
  })));
  await M.Activity.insertMany(txs.map(tx => ({ profile: p._id, transaction: tx._id, actor: users.customer._id,
    consent: { acknowledged: true, acknowledgedAt: new Date() } })));
  const first = await call("GET", "/transactions/AGENT?page=1"), second = await call("GET", "/transactions/AGENT?page=2");
  assert.equal(first.data.total, 55); assert.equal(first.data.items.length, 50); assert.equal(second.data.items.length, 5);
  assert.equal((await call("GET", "/dashboard/AGENT")).data.summary.pending, 55);
});
test("paginated commission statements retain complete totals and public transaction references", async () => {
  await approved(); await rule(); await link(await source()); await link(await source());
  const all = await M.Ledger.find({}).lean();
  const first = await call("GET", "/commissions/AGENT?limit=1"), next = await call("GET", "/commissions/AGENT?limit=1&page=2");
  assert.equal(first.data.total, 2); assert.equal(first.data.items.length, 1); assert.equal(next.data.items.length, 1);
  assert.notEqual(first.data.items[0]._id, next.data.items[0]._id);
  assert.ok(first.data.items[0].reference); assert.equal(first.data.items[0].serviceType, "DATA");
  assert.deepEqual(first.data.totals, P.totals(all));
});
test("lowercase deployed Agent and Merchant URLs canonicalize without bypassing kind validation", async () => {
  for (const kind of ["agent", "merchant"]) {
    let r = await call("PUT", "/applications/" + kind, { businessName: "Partial draft" });
    assert.equal(r.status, 200); assert.equal(r.data.profile.kind, kind.toUpperCase());
    r = await call("PUT", "/applications/" + kind, { ...detail, revision: r.data.profile.revision });
    assert.equal(r.status, 200);
    assert.equal((await call("POST", `/applications/${kind}/submit`, { revision: r.data.profile.revision })).status, 200);
    assert.equal((await call("PUT", "/applications/" + kind, { ...detail, revision: r.data.profile.revision })).status, 409);
  }
  assert.equal((await call("PUT", "/applications/nonsense", detail)).status, 400);
});
test("catalogue derives global controls, business-type availability and explicit non-payment interests", async () => {
  const C = require("../services/businessNetwork.catalogue");
  const rows = C.build({ fintechControl: { featureRegistry: { data: { enabled: false } } } },
    { premium: { businessServices: { AGENT: ["AIRTIME", "DELIVERY"] } } });
  assert.equal(rows.AGENT.find(x => x.code === "DATA").preferencesEnabled, false);
  assert.equal(rows.AGENT.find(x => x.code === "ELECTRICITY").preferencesEnabled, false);
  assert.equal(rows.AGENT.find(x => x.code === "AIRTIME").processable, true);
  assert.equal(rows.AGENT.find(x => x.code === "CABLE").processable, false);
  assert.equal(rows.AGENT.find(x => x.code === "CABLE").businessPricingReady, false);
  assert.equal(rows.AGENT.find(x => x.code === "DELIVERY").processable, false);
  assert.match(rows.AGENT.find(x => x.code === "DELIVERY").reason, /interest only/);
  assert.equal(rows.MERCHANT.find(x => x.code === "FLIGHT").available, false);
  assert(rows.MERCHANT.some(x => x.code === "SOLAR")); assert(rows.AGENT.some(x => x.code === "NIN"));
  assert(!rows.AGENT.some(x => /WALLET|TRANSFER/.test(x.code)));
});
test("full preferred catalogue persists without pretending business interests are bill-payment capabilities", async () => {
  let r = await call("PUT", "/applications/AGENT", { ...detail, preferredServices: ["DATA", "DELIVERY", "SOLAR", "NIN"] });
  assert.equal(r.status, 200);
  r = await call("POST", "/applications/agent/submit", { revision: r.data.profile.revision });
  assert.equal(r.status, 200);
  assert.equal((await call("POST", `/admin/profiles/${r.data.profile._id}/review`,
    { revision: r.data.profile.revision, status: "APPROVED", services: ["DELIVERY"], reason: "Unsupported delegation" }, users.admin)).status, 400);
  assert.equal((await call("PUT", "/applications/MERCHANT", { ...detail, preferredServices: ["MADE_UP_PROVIDER"] })).status, 400);
});
test("a saved draft retains services disabled later but cannot submit or activate them", async () => {
  let r = await call("PUT", "/applications/AGENT", detail);
  await M.Settings.create({ _id: "network", premium: { businessServices: { AGENT: ["AIRTIME"] } } });
  assert.equal((await call("GET", "/me")).data.applications[0].details.preferredServices.includes("DATA"), true);
  assert.equal((await call("POST", "/applications/AGENT/submit", { revision: r.data.profile.revision })).status, 400);
});
test("private directory requires consent, isolates businesses and never exposes source user records", async () => {
  await approved();
  assert.equal((await call("POST", "/directory/agent", { name: "Private contact", phone: "08011112222" })).status, 400);
  let r = await call("POST", "/directory/agent", { name: "Private contact", phone: "08011112222", consentAcknowledged: true });
  assert.equal(r.status, 201);
  const contact = r.data.items[0];
  assert.equal((await call("GET", "/directory/agent", null, users.other)).status, 404);
  assert.equal((await call("POST", "/directory/agent", { name: "Duplicate", phone: "08011112222", consentAcknowledged: true })).status, 409);
  assert.equal((await call("DELETE", `/directory/agent/${contact._id}`)).status, 200);
  assert.equal((await call("GET", "/directory/agent")).data.items.length, 0);
  assert.equal((await User.findById(users.customer._id)).walletBalance, 4321.12);
});
test("manual expense retries are idempotent under concurrency and never debit wallets", async () => {
  const p = await approved(), payload = { amountKobo: 1200, description: "Bookkeeping only", reference: "paper-1", idempotencyKey: randomUUID() };
  const results = await Promise.all(Array.from({ length: 4 }, () => call("POST", "/expenses/agent", payload)));
  assert(results.every(r => r.status === 200), JSON.stringify(results));
  assert.equal(await M.Audit.countDocuments({ profile: p._id, action: "BUSINESS_EXPENSE_RECORDED" }), 1);
  assert.equal((await call("POST", "/expenses/agent", { ...payload, amountKobo: 5000 })).status, 409);
  const tools = await call("GET", "/tools/agent?period=day");
  assert.equal(tools.data.expenses.amountKobo, 1200); assert.equal(tools.data.stats.transactions, 0);
  assert.equal((await call("GET", "/expenses/agent")).data.walletDebit, false);
});
test("business profiles are opt-in, escaped and contain no contact, wallet or KYC details", async () => {
  const p = await approved();
  assert.equal((await call("GET", "/public/" + p.networkId)).status, 404);
  assert.equal((await call("POST", "/public-profile/agent", { enabled: true })).status, 400);
  await M.Profile.updateOne({ _id: p._id }, { $set: { "details.businessName": "<script>alert(1)</script>" } });
  assert.equal((await call("POST", "/public-profile/agent", { enabled: true, consentAcknowledged: true })).status, 200);
  const r = await fetch(origin + "/public/" + p.networkId), html = await r.text();
  assert.equal(r.status, 200); assert(html.includes("&lt;script&gt;"));
  assert(!html.includes("<script>")); assert(!html.includes(detail.phone)); assert(!html.includes(detail.email)); assert(!html.includes(String(users.customer._id)));
  assert.equal((await call("POST", "/public-profile/agent", { enabled: false, consentAcknowledged: true })).status, 200);
  assert.equal((await fetch(origin + "/public/" + p.networkId)).status, 404);
});
test("unsupported vouchers, special-price admissions and bulk purchases fail closed", async () => {
  for (const capability of ["rechargeVouchers", "dataVouchers", "bulkPurchases", "specialPurchasePricing"]) {
    const r = await call("POST", "/capabilities/" + capability, {});
    assert.equal(r.status, 409); assert.equal(r.body.code, "NETWORK_CAPABILITY_DISABLED");
  }
  assert.equal(await Transaction.countDocuments({}), 0);
});
test("premium controls preserve all existing categories and reject unauthorized financial configuration", async () => {
  assert.equal((await call("PUT", "/admin/premium", { revision: 0, reason: "Not authorized", configuration: { loyalty: {} } }, users.admin)).status, 403);
  let r = await call("PUT", "/admin/premium", { revision: 0, reason: "Local catalogue scope", configuration: { businessServices: { AGENT: ["DATA"] } } }, users.admin);
  assert.equal(r.status, 200);
  assert((await M.Settings.findById("network")).categories.includes("Retail"));
  assert.equal((await call("PUT", "/admin/premium", { revision: 0, reason: "Stale", configuration: { campaigns: [] } }, users.admin)).status, 409);
  assert.equal((await call("PUT", "/admin/premium", { revision: 1, reason: "Unsafe", configuration: { automaticPayouts: true } }, users.finance)).status, 400);
});
test("loyalty earns once on a verified new purchase, respects lifetime caps and reverses without wallet changes", async () => {
  const p = await approved();
  const r = await call("PUT", "/admin/premium", { revision: 0, reason: "Sandbox non-cash point policy",
    configuration: { loyalty: { enabled: true, pointsPerTransaction: 7, maxPointsPerCustomer: 10, expiryDays: 1, eligibleServices: ["DATA"] } } }, users.finance);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const first = await source(), second = await source();
  await link(first); await link(second);
  const activities = await M.Activity.find({});
  await Promise.all(Array.from({ length: 4 }, () => S.reconcileActivity(activities[0]._id)));
  let tools = (await call("GET", "/tools/agent")).data;
  assert.equal(tools.loyalty.earned, 10); assert.equal(tools.loyalty.available, 10);
  assert.equal(tools.loyalty.cashValueKobo, 0); assert.equal(tools.loyalty.redemptionEnabled, false);
  await Transaction.updateOne({ _id: first._id }, { $set: { status: "REFUNDED", reversalLedgerEntryId: finiteId() } });
  await S.reconcileActivity(activities.find(a => String(a.transaction) === String(first._id))._id);
  tools = (await call("GET", "/tools/agent")).data;
  assert.equal(tools.loyalty.available, 3); assert.equal(tools.loyalty.reversed, 7);
  assert.equal(await M.Audit.countDocuments({ profile: p._id, action: "LOYALTY_EARNED" }), 2);
  assert.equal(tools.stats.transactions, 1); assert.equal(tools.stats.volumeKobo, 100000);
});
test("failed, pending, reversed, unconfirmed and pre-policy purchases never create usable loyalty rewards", async () => {
  await approved();
  const old = await source();
  await call("PUT", "/admin/premium", { revision: 0, reason: "Local point policy", configuration: { loyalty: {
    enabled: true, pointsPerTransaction: 5, maxPointsPerCustomer: 30, expiryDays: 1, eligibleServices: ["DATA"] } } }, users.finance);
  for (const patch of [{ status: "FAILED" }, { status: "PENDING" }, { reversalLedgerEntryId: finiteId() }, { providerStatus: "UNKNOWN" }])
    await link(await source(users.customer, patch));
  await link(old);
  assert.equal((await call("GET", "/tools/agent")).data.loyalty.available, 0);
  const B = require("../services/businessNetwork.premium");
  const config = B.defaults();
  assert.throws(() => B.configure({ loyalty: { enabled: true, pointsPerTransaction: 5, maxPointsPerCustomer: 1, expiryDays: 0, eligibleServices: ["DATA"] } }, config));
});
test("Agent level assignment requires explicit finance permission and verified qualification", async () => {
  const p = await approved(), B = require("../services/businessNetwork.premium");
  const levels = B.defaults().levels;
  Object.assign(levels[0], { enabled: true, minTransactions: 1, commissionGroup: "STARTER" });
  let r = await call("PUT", "/admin/premium", { revision: 0, reason: "Sandbox levels", configuration: { levels } }, users.finance);
  assert.equal(r.status, 200);
  assert.equal((await call("POST", `/admin/profiles/${p._id}/level`, { level: "STARTER", revision: p.revision, reason: "Unqualified" }, users.finance)).status, 409);
  await link(await source());
  const refreshed = await M.Profile.findById(p._id);
  assert.equal((await call("POST", `/admin/profiles/${p._id}/level`, { level: "STARTER", revision: refreshed.revision, reason: "No finance" }, users.admin)).status, 403);
  r = await call("POST", `/admin/profiles/${p._id}/level`, { level: "STARTER", revision: refreshed.revision, reason: "Verified sandbox threshold" }, users.finance);
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.data.profile.level, "STARTER");
  assert.equal(r.data.profile.group, "STARTER");
  assert.equal(r.data.profile.approvalWindows.length, 2);
  const ranks = await call("GET", "/admin/performance?kind=AGENT", null, users.admin);
  assert.equal(ranks.data.items[0].transactions, 1);
});
test("staff cannot see private owner tools, contact lists, loyalty or owner bookkeeping", async () => {
  const p = await approved("MERCHANT");
  const branch = (await call("POST", `/profiles/${p._id}/branches`, { name: "Sandbox branch", address: "Sandbox" })).data.branch;
  const staff = (await call("POST", `/profiles/${p._id}/staff`, { userId: String(users.other._id), branchId: branch._id, permissions: ["reports"] })).data.staff;
  await call("POST", `/staff/${staff._id}/accept`, {}, users.other);
  await call("POST", "/directory/MERCHANT", { name: "Private", phone: "08011112222", consentAcknowledged: true });
  for (const endpoint of ["tools", "directory", "expenses"])
    assert.equal((await call("GET", `/${endpoint}/MERCHANT?profileId=${p._id}`, null, users.other)).status, 403);
  const dashboard = await call("GET", `/dashboard/MERCHANT?profileId=${p._id}`, null, users.other);
  assert.equal(dashboard.status, 200); assert.equal(dashboard.data.profile.directory, undefined);
});
test("premium reports distinguish commission income from purchase volume and never invent live voucher stock", async () => {
  await approved(); await rule(); await link(await source());
  const r = await call("GET", "/tools/agent?period=day");
  assert.equal(r.status, 200); assert.equal(r.data.stats.volumeKobo, 100000);
  assert.equal(r.data.commissionIncomeKobo, 500); assert.equal(r.data.netCommissionAfterExpensesKobo, 500);
  assert.equal(r.data.salesRevenueKobo, null);
  assert.equal(r.data.bestSellingServices[0].service, "DATA");
  assert.equal(r.data.transactionSummary.successful, 1);
  assert.equal(r.data.voucherContract, undefined, "Customer tools must not expose the provider contract");
  const stock = await call("GET", "/vouchers/agent");
  assert.equal(stock.status, 200); assert.equal(stock.data.inventoryVerified, false); assert.equal(stock.data.items.length, 0);
  assert.equal((await call("POST", "/vouchers/agent/purchase", { quantity: 1, type: "data" })).status, 409);
  assert.equal((await call("GET", "/admin/vouchers", null, users.admin)).data.enabled, false);
  const loyalty = await call("GET", "/admin/loyalty", null, users.admin);
  assert.equal(loyalty.status, 200); assert.equal(loyalty.data.items.length, 1); assert.equal(loyalty.data.cashValueKobo, 0);
});
test("goals and campaigns use configured periods, verified counts and authoritative dates", async () => {
  await approved();
  const r = await call("PUT", "/admin/premium", { revision: 0, reason: "Local non-financial targets", configuration: {
    goals: [{ title: "Local target", kind: "AGENT", period: "day", targetTransactions: 1, targetVolumeKobo: 100000 }],
    campaigns: [{ title: "Local announcement", kind: "AGENT", description: "Synthetic sandbox announcement",
      startsAt: new Date(Date.now() - 10000).toISOString(), endsAt: new Date(Date.now() + 60000).toISOString(), enabled: true }],
  } }, users.admin);
  assert.equal(r.status, 200);
  await link(await source(users.customer, { status: "PENDING" }));
  assert.equal((await call("GET", "/tools/agent")).data.goals[0].completed, false);
  await link(await source());
  const tools = (await call("GET", "/tools/agent")).data;
  assert.equal(tools.goals[0].completed, true); assert.equal(tools.campaigns.length, 1);
  const B = require("../services/businessNetwork.premium");
  assert.throws(() => B.configure({ goals: [{ title: "Invalid", kind: "AGENT", period: "all", targetTransactions: 0, targetVolumeKobo: 0 }] }, B.defaults()));
  assert.throws(() => B.configure({ campaigns: [{ title: "Invalid", kind: "AGENT", description: "Invalid dates",
    startsAt: new Date().toISOString(), endsAt: new Date(0).toISOString(), enabled: true }] }, B.defaults()));
});
test("the customer loyalty cap is global across Agent and Merchant profiles under concurrent reconciliation", async () => {
  const agent = await approved(), merchant = await approved("MERCHANT");
  await call("PUT", "/admin/premium", { revision: 0, reason: "Global sandbox customer cap", configuration: {
    loyalty: { enabled: true, pointsPerTransaction: 7, maxPointsPerCustomer: 10, expiryDays: 1, eligibleServices: ["DATA"] },
  } }, users.finance);
  const first = await source(), second = await source();
  await M.Activity.insertMany([{ profile: agent._id, transaction: first._id, actor: users.customer._id, consent: { acknowledged: true, acknowledgedAt: new Date() } },
    { profile: merchant._id, transaction: second._id, actor: users.customer._id, consent: { acknowledged: true, acknowledgedAt: new Date() } }]);
  await Promise.all((await M.Activity.find({})).map(row => S.reconcileActivity(row._id)));
  const rewards = await M.Audit.find({ action: "LOYALTY_EARNED" }).lean();
  assert.equal(rewards.reduce((sum, row) => sum + row.metadata.points, 0), 10);
  const config = await M.Settings.findById("network");
  assert.equal(config.revision, 1); assert.equal(config.loyaltyFence, 2);
});
test("expired loyalty is unavailable without deleting or rewriting its immutable journal", async () => {
  const p = await approved(), B = require("../services/businessNetwork.premium");
  await call("PUT", "/admin/premium", { revision: 0, reason: "Expiry sandbox", configuration: {
    loyalty: { enabled: true, pointsPerTransaction: 7, maxPointsPerCustomer: 10, expiryDays: 1, eligibleServices: ["DATA"] },
  } }, users.finance);
  await link(await source());
  const statement = await B.loyaltyStatement(new mongoose.Types.ObjectId(p._id), Date.now() + 2 * 86400000);
  assert.equal(statement.earned, 7); assert.equal(statement.available, 0); assert.equal(statement.expired, 7);
  assert.equal(await M.Audit.countDocuments({ profile: p._id, action: "LOYALTY_EARNED" }), 1);
});
test("a product-only Merchant can be approved without receiving bill-payment or commission authority", async () => {
  let r = await call("PUT", "/applications/merchant", { ...detail, preferredServices: ["DELIVERY", "SOLAR"] });
  r = await call("POST", "/applications/merchant/submit", { revision: r.data.profile.revision });
  r = await call("POST", `/admin/profiles/${r.data.profile._id}/review`, { status: "APPROVED", services: [],
    revision: r.data.profile.revision, reason: "Business tools only; no bill-payment delegation" }, users.admin);
  assert.equal(r.status, 200); assert.deepEqual(r.data.profile.services, []);
  assert.equal((await call("GET", "/tools/merchant")).status, 200);
  assert.equal((await link(await source(), "MERCHANT")).status, 403);
});
test("business support cannot attach another customer's transaction reference", async () => {
  const tx = await source(users.other);
  const r = await call("POST", "/support", { kind: "agent", subject: "Local ticket", message: "Sandbox",
    idempotencyKey: randomUUID(), transactionReference: tx.reference });
  assert.equal(r.status, 404);
});
test("the explicit Flutter payload kind must agree with the canonical route and legacy clients remain supported", async () => {
  let r = await call("PUT", "/applications/agent", { ...detail, kind: "AGENT" });
  assert.equal(r.status, 200); assert.equal(r.data.profile.kind, "AGENT");
  assert.equal((await call("PUT", "/applications/merchant", { ...detail, kind: "AGENT" })).status, 400);
  assert.equal((await call("PUT", "/applications/merchant", { ...detail, kind: { value: "MERCHANT" } })).status, 400);
  r = await call("PUT", "/applications/merchant", detail);
  assert.equal(r.status, 200); assert.equal(r.data.profile.kind, "MERCHANT");
});
