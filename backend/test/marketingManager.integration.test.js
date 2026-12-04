"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const User = require("../models/user.model");
const Role = require("../models/role.model");
const { Record } = require("../services/marketing.service");
const manager = require("../services/marketingManager.service");
const provider = require("../services/aiProvider.service");
const originalGetProviderReply = provider.getProviderReply;
const router = require("../routes/marketing.routes");
let mongo, server, url, admin, reviewer, editor, customer, staff, role;
let calls = 0, seq = 0;
let mode = "success", releaseAI, aiStarted;
const keys = () => "native_manager_fixture_" + String(++seq).padStart(8, "0");
async function fixture(name, role = "HEAD_OFFICE", extra = {}) {
  return User.create({ fullName: name, role, status: "ACTIVE",
    phone: "080" + String(++seq).padStart(8, "0"), email: `native-${seq}@example.test`,
    password: "LocalFixtureOnly9!", ...extra });
}
function token(user, version = user.authTokenVersion || 0) {
  return jwt.sign({ id: String(user._id), authTokenVersion: version }, process.env.JWT_SECRET, { expiresIn: "10m" });
}
async function api(path, { actor = admin, method = "GET", body, key, bearer } = {}) {
  const response = await fetch(url + path, { method, headers: {
    ...(actor ? { Authorization: "Bearer " + (bearer || token(actor)) } : {}),
    ...(body ? { "Content-Type": "application/json" } : {}),
    ...(method === "POST" ? { "Idempotency-Key": key || keys() } : {}),
  }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, cache: response.headers.get("cache-control"), ...await response.json() };
}
const create = (kind, body, actor = admin, key) => api("/manager/records/" + kind, { method: "POST", body, actor, key });
const change = (kind, row, status, actor = reviewer) => api(`/manager/records/${kind}/${row._id}/action`,
  { actor, method: "POST", body: { revision: row.revision, status, reason: "Reviewed original fixture content." } });
async function settings(limit = 5) {
  const ws = await api("/manager/workspace");
  return api("/manager/settings", { method: "PATCH", body: {
    revision: ws.data.settings.revision, approvedFacts: "ServicePay offers services only where enabled. Never promise guaranteed earnings.", dailyLimit: limit,
  } });
}
test.before(async () => {
  assert.equal(process.env.NODE_ENV, "test");
  assert.equal(Boolean(process.env.MONGODB_URI), false, "Ambient database credentials must be masked.");
  // Only the mock knows the fake key. No live AI request is possible.
  assert.equal(Boolean(process.env.OPENAI_API_KEY), false, "Ambient provider credentials must be masked.");
  process.env.OPENAI_API_KEY = "mock-only-not-a-live-key";
  process.env.AI_PROVIDER = "openai";
  provider.getProviderReply = async () => {
    calls++;
    if (mode === "fail") throw Object.assign(new Error("DO-NOT-EXPOSE-PRIVATE-PROVIDER-ERROR"), {
      code: "ERR_BAD_REQUEST",
      response: { status: 401, data: { error: {
        code: "invalid_api_key", message: "DO-NOT-EXPOSE-PRIVATE-PROVIDER-ERROR",
      } } },
    });
    if (mode === "slow") { aiStarted?.(); await new Promise(resolve => { releaseAI = resolve; }); }
    return "ServicePay draft for authorized human review. No publication has occurred.";
  };
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger",
    args: ["--nounixsocket"] } });
  await mongoose.connect(mongo.getUri(), { dbName: "native-marketing-test-only" });
  await Promise.all([User.init(), Role.init()]);
  await Record.createCollection(); await Record.createIndexes();
  admin = await fixture("Native Admin"); reviewer = await fixture("Independent Reviewer");
  editor = await fixture("Material Editor"); customer = await fixture("Customer", "CUSTOMER");
  role = await Role.create({ name: "NATIVE_MARKETING_FIXTURE", displayName: "Existing Marketing Staff",
    department: "MARKETING", status: "ACTIVE", hierarchyLevel: 20,
    permissions: ["marketing.view", "marketing.content.manage", "marketing.audit"] });
  staff = await fixture("Marketing Staff", "STAFF", { department: "MARKETING", isStaff: true, staffRoleId: role._id });
  const app = express(); app.use(express.json()); app.use("/marketing", router);
  server = app.listen(0, "127.0.0.1"); await new Promise(r => server.once("listening", r));
  url = `http://127.0.0.1:${server.address().port}/marketing`;
});
test.after(async () => {
  if (server) await new Promise(r => server.close(r));
  await mongoose.disconnect(); if (mongo) await mongo.stop();
});
test("existing JWT authentication denies anonymous, customers, marketing staff, stale and suspended accounts", async () => {
  assert.equal((await api("/manager/workspace", { actor: null })).status, 401);
  for (const actor of [customer, staff]) {
    for (const path of ["/manager/workspace", "/manager/records/lead", "/manager/records/referral"]) {
      assert.equal((await api(path, { actor })).status, 403);
    }
    for (const path of ["/manager/generate", "/manager/records/content", "/manager/records/lead"]) {
      assert.equal((await api(path, { actor, method: "POST", body: {} })).status, 403);
    }
    assert.equal((await api("/manager/settings", { actor, method: "PATCH", body: {} })).status, 403);
  }
  assert.equal((await api("/manager/workspace", { bearer: token(admin, 99) })).status, 401);
  const suspended = await fixture("Suspended Admin");
  await User.updateOne({ _id: suspended._id }, { $set: { status: "SUSPENDED" } });
  assert.equal((await api("/manager/workspace", { actor: suspended })).status, 403);
  assert.equal((await api("/schema", { actor: staff })).status, 200, "Original staff Marketing remains available.");
});
test("workspace is private, read-only, native and has all modules with disabled integrations", async () => {
  const before = await Record.countDocuments();
  const r = await api("/manager/workspace"); assert.equal(r.status, 200);
  assert.equal(r.cache, "private, no-store");
  assert.equal(r.data.modules.length, 13); assert.equal(r.data.ai.enabled, false);
  assert(r.data.integrations.every(i => i.status === "NOT_CONNECTED"));
  assert(!JSON.stringify(r.data).includes("mock-only-not-a-live-key"));
  assert.equal(await Record.countDocuments(), before);
});
test("settings validate revision, approved facts, quota and reject arbitrary provider config", async () => {
  assert.equal((await api("/manager/settings", { method: "PATCH", body: { revision: 0, dailyLimit: 10, approvedFacts: "" } })).status, 400);
  assert.equal((await api("/manager/settings", { method: "PATCH", body: { revision: 0, dailyLimit: 101, approvedFacts: "facts" } })).status, 400);
  assert.equal((await api("/manager/settings", { method: "PATCH", body: { revision: 0, dailyLimit: 1, approvedFacts: "facts", apiKey: "no" } })).status, 400);
  assert.equal((await settings()).status, 200);
  assert.equal((await api("/manager/settings", { method: "PATCH", body: { revision: 0, dailyLimit: 5, approvedFacts: "stale" } })).status, 409);
});
test("lead consent is explicit, auditable, revision-bound and cannot leak through old record endpoints", async () => {
  assert.equal((await create("lead", { title: "No consent evidence", data: { contact: "+2348000000000", consent: true } })).status, 400);
  assert.equal((await create("lead", { title: "String consent", data: { contact: "+2348000000000", consent: "true" } })).status, 400);
  const body = { title: "Opted-in fixture", data: { contact: "+2348000000000", consent: true, consentNote: "Written fixture permission for this specific contact." } };
  const k = keys(); const r = await create("lead", body, admin, k);
  assert.equal(r.status, 201); assert.equal(r.data.status, "CONSENTED");
  assert.equal((await create("lead", body, admin, k)).data._id, r.data._id);
  assert.equal((await create("lead", { ...body, title: "conflict" }, admin, k)).status, 409);
  const revoked = await api("/manager/records/lead/" + r.data._id, { method: "PATCH",
    body: { revision: r.data.revision, data: { consent: false } } });
  assert.equal(revoked.data.status, "REVOKED"); assert.equal(revoked.data.data.consent, false);
  assert.equal((await api("/manager/records/lead/" + r.data._id, { method: "PATCH", body: { revision: 0, title: "stale" } })).status, 409);
  assert.equal((await api("/records/nativeLead", { actor: staff })).status, 404);
  const audit = await api("/records/activity", { actor: staff });
  assert(!JSON.stringify(audit.data).includes("+2348000000000"), "Shared audit excludes lead contact details.");
  const updated = await api("/manager/records/lead/" + r.data._id, { method: "PATCH",
    body: { revision: revoked.data.revision, data: { contact: "+2348000000001" } } });
  assert.equal(updated.data.data.consent, false, "Changing contact cannot transfer consent.");
});
test("poster designs persist exact layout options, reject invalid assets and enter canonical review safely", async () => {
  const data = { category: "poster", language: "Hausa", headline: "ServicePay",
    cta: "Duba yanzu", posterContact: "Contact the campaign team",
    posterTemplate: "split", posterSize: "story", posterBackground: "deep",
    logoPlacement: "right", posterImagePosition: "background" };
  const payload = { title: "Poster Designer fixture", description: "Bincika sabis da ake da su.", data };
  const requestKey = keys();
  const created = await create("content", payload, admin, requestKey);
  assert.equal(created.status, 201);
  assert.equal(created.data.status, "DRAFT");
  for (const [key, value] of Object.entries(data)) assert.equal(created.data.data[key], value);
  assert.equal((await create("content", payload, admin, requestKey)).data._id, created.data._id);
  const list = await api("/manager/records/content?category=poster");
  assert(list.data.items.some(row => row._id === created.data._id));
  const updated = await api(`/manager/records/content/${created.data._id}`, { method: "PATCH",
    body: { revision: 0, data: { ...data, posterSize: "square", posterTemplate: "editorial" } } });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.data.posterSize, "square");
  assert.equal((await api(`/manager/records/content/${created.data._id}`, { method: "PATCH",
    body: { revision: 0, title: "Stale edit" } })).status, 409);
  for (const field of ["posterTemplate", "posterSize", "posterBackground", "logoPlacement", "posterImagePosition"]) {
    assert.equal((await create("content", { ...payload, data: { ...data, [field]: "untrusted-choice" } })).status, 400);
  }
  assert.equal((await create("content", { ...payload, data: { ...data, posterContact: "x".repeat(241) } })).status, 400);
  assert.equal((await create("content", { ...payload, data: { ...data, category: "content" } })).status, 400);
  const [pdf, image] = await Record.create(["application/pdf", "image/png"].map(mime => ({
    kind: "asset", title: "Isolated asset fixture", status: "STORED",
    createdBy: admin._id, updatedBy: admin._id, requestKey: keys(), data: { mime },
  })));
  assert.equal((await create("content", { ...payload, data: { ...data, assetId: String(pdf._id) } })).status, 400);
  const withImage = await create("content", { ...payload, data: { ...data, assetId: String(image._id) } });
  assert.equal(withImage.status, 201);
  const submitted = await change("content", updated.data, "SUBMITTED", admin);
  assert.equal(submitted.status, 200);
  assert.equal((await api(`/manager/records/content/${created.data._id}`, { method: "PATCH",
    body: { revision: submitted.data.revision, data: { ...data, posterBackground: "bright" } } })).status, 409);
  assert.equal((await change("content", submitted.data, "APPROVED", admin)).status, 403);
  const approved = await change("content", submitted.data, "APPROVED", reviewer);
  assert.equal(approved.status, 200);
  assert.equal(approved.data.status, "APPROVED");
  assert.equal(approved.data.data.posterSize, "square");
  assert(!approved.data.data.publishedAt);
  assert(!approved.data.data.publishedUrl);
  assert.equal((await change("content", approved.data, "PUBLISHED", reviewer)).status, 400);
});
test("native content reuses canonical records, categories, idempotency and contributor-aware approval", async () => {
  const created = await create("content", { title: "Poster brief", description: "Original draft",
    data: { category: "poster", headline: "Use ServicePay", cta: "Learn more", language: "English" } });
  assert.equal(created.status, 201);
  const existing = await api("/records/content"); assert(existing.data.items.some(r => r._id === created.data._id));
  const edited = await api("/manager/records/content/" + created.data._id, { actor: editor, method: "PATCH",
    body: { revision: 0, description: "Material editor contribution" } });
  assert.equal(edited.status, 200);
  const submitted = await change("content", edited.data, "SUBMITTED", admin); assert.equal(submitted.status, 200);
  assert.equal((await change("content", submitted.data, "APPROVED", admin)).status, 403);
  assert.equal((await change("content", submitted.data, "APPROVED", editor)).status, 403);
  // The legacy endpoint must not bypass native contributor safeguards either.
  assert.equal((await api(`/records/content/${created.data._id}/transition`, { actor: editor, method: "POST",
    body: { revision: submitted.data.revision, status: "APPROVED", reason: "Attempted self review." } })).status, 403);
  const approved = await change("content", submitted.data, "APPROVED"); assert.equal(approved.status, 200);
  assert.equal((await change("content", approved.data, "PUBLISHED")).status, 400, "No invented publication evidence.");
  assert.equal((await api("/manager/records/content/" + created.data._id, { method: "PATCH",
    body: { revision: approved.data.revision, description: "Cannot change approved copy" } })).status, 409);
  const posters = await api("/manager/records/content?category=poster");
  assert(posters.data.items.some(row => row._id === created.data._id));
  assert(posters.data.items.every(row => row.data.category === "poster"));
  assert.equal((await api("/manager/records/content?page=0")).status, 400);
  assert.equal((await api("/manager/records/content?category=unknown")).status, 400);
});
test("referral plans have no financial effects and require an independent reviewer", async () => {
  let r = await create("referral", { title: "Referral communication plan", data: { channel: "OFFLINE", objective: "Explain current published terms only." } });
  assert.equal(r.status, 201);
  r = await change("referral", r.data, "SUBMITTED", admin); assert.equal(r.status, 200);
  assert.equal((await change("referral", r.data, "APPROVED", admin)).status, 403);
  const reviewed = await change("referral", r.data, "APPROVED"); assert.equal(reviewed.status, 200);
  assert.equal((await api("/manager/records/referral/" + r.data._id, { method: "PATCH",
    body: { revision: reviewed.data.revision, title: "Alter approved terms" } })).status, 409);
});
test("AI reserves once, persists draft, replays result without another paid call and rejects conflicting keys", async () => {
  const body = { prompt: "Draft a safe service introduction.", category: "video", language: "Hausa" }, k = keys();
  const r = await api("/manager/generate", { method: "POST", body, key: k }); assert.equal(r.status, 201, JSON.stringify(r));
  assert.equal(r.data.status, "DRAFT"); assert.equal(r.data.data.category, "video");
  const before = calls;
  const same = await api("/manager/generate", { method: "POST", body, key: k });
  assert.equal(same.data._id, r.data._id); assert.equal(calls, before);
  assert.equal((await api("/manager/generate", { method: "POST", body: { ...body, prompt: "Different" }, key: k })).status, 409);
  const restored = await Record.findById(r.data._id).lean(); assert.equal(restored.description, r.data.description);
});
test("failed AI calls remain reserved, redact provider details, never auto retry or create success", async (t) => {
  const lines = [];
  t.mock.method(console, "error", line => lines.push(line));
  mode = "fail"; const k = keys(), body = { prompt: "Controlled failure" };
  const before = calls;
  const quotaBefore = (await api("/manager/workspace")).data.ai.usedToday;
  const contentBefore = await Record.countDocuments({ kind: "content" });
  const r = await api("/manager/generate", { method: "POST", body, key: k });
  assert.equal(r.status, 502); assert(!JSON.stringify(r).includes("DO-NOT-EXPOSE"));
  const failed = await Record.findOne({ kind: "nativeRequest", requestKey: k }).lean();
  assert.equal(failed.status, "FAILED");
  assert.equal(lines.length, 1);
  const diagnostic = JSON.parse(lines[0]);
  assert.equal(diagnostic.event, "MARKETING_AI_PROVIDER_FAILURE");
  assert.equal(diagnostic.requestId, String(failed._id));
  assert.equal(diagnostic.kind, "HTTP_ERROR");
  assert.equal(diagnostic.upstreamStatus, 401);
  assert.equal(diagnostic.transportCode, "ERR_BAD_REQUEST");
  assert.equal(diagnostic.providerCode, "invalid_api_key");
  assert(!lines[0].includes("DO-NOT-EXPOSE"));
  assert(!JSON.stringify(r).includes("invalid_api_key"), "Upstream diagnostics stay server-side.");
  assert.equal((await api("/manager/workspace")).data.ai.usedToday, quotaBefore + 1);
  assert.equal(await Record.countDocuments({ kind: "content" }), contentBefore);
  assert.equal((await api("/manager/generate", { method: "POST", body, key: k })).status, 409);
  assert.equal(lines.length, 1, "Duplicate status retry must not emit another provider failure.");
  assert.equal(calls, before + 1); mode = "success";
});
for (const scenario of [
  { name: "timeout", code: "ECONNABORTED", kind: "TRANSPORT_ERROR" },
  { name: "authentication failure", status: 401, providerCode: "invalid_api_key" },
  { name: "rate limit", status: 429, providerCode: "rate_limit_exceeded" },
  { name: "provider quota", status: 429, providerCode: "insufficient_quota" },
  { name: "upstream 5xx", status: 503 },
]) {
  test(`real provider adapter with mocked ${scenario.name} preserves failure and duplicate protection`, async t => {
    const lines = [], sentinel = "PRIVATE-MOCK-RESPONSE-NOT-FOR-LOGS";
    t.mock.method(console, "error", line => lines.push(line));
    const ws = await api("/manager/workspace");
    await settings(ws.data.ai.usedToday + 1);
    t.mock.method(provider, "getProviderReply", input => originalGetProviderReply({
      ...input, budgetAuthorized: true, requester: { post: async (url, body, config) => {
        calls++;
        assert.equal(url, "https://api.openai.com/v1/chat/completions");
        assert.equal(body.model, "gpt-4o-mini");
        assert.equal(body.messages[0].role, "system");
        assert.equal(body.messages.at(-1).role, "user");
        assert.equal(config.timeout, 15000);
        assert.equal(config.headers.Authorization, "Bearer mock-only-not-a-live-key");
        throw Object.assign(new Error(sentinel), {
          code: scenario.code || "ERR_BAD_RESPONSE",
          config: { headers: { Authorization: sentinel }, data: sentinel },
          ...(scenario.status ? { response: { status: scenario.status,
            data: { error: { code: scenario.providerCode || sentinel, message: sentinel } } } } : {}),
        });
      } },
    }));
    const before = calls, quotaBefore = (await api("/manager/workspace")).data.ai.usedToday;
    const contentBefore = await Record.countDocuments({ kind: "content" });
    const k = keys(), body = { prompt: "Synthetic adapter failure fixture." };
    const result = await api("/manager/generate", { method: "POST", body, key: k });
    assert.equal(result.status, 502);
    const row = await Record.findOne({ kind: "nativeRequest", requestKey: k }).lean();
    assert.equal(row.status, "FAILED");
    assert.equal(row.revision, 1);
    assert.equal(lines.length, 1);
    const diagnostic = JSON.parse(lines[0]);
    assert.equal(diagnostic.requestId, String(row._id));
    assert.equal(diagnostic.kind, scenario.kind || "HTTP_ERROR");
    assert.equal(diagnostic.upstreamStatus, scenario.status || null);
    assert.equal(diagnostic.providerCode, scenario.providerCode || null);
    assert.equal(diagnostic.transportCode, scenario.code || "ERR_BAD_RESPONSE");
    for (const serialized of [lines[0], JSON.stringify(result)]) {
      assert(!serialized.includes(sentinel));
      assert(!serialized.includes("mock-only-not-a-live-key"));
    }
    assert.equal((await api("/manager/workspace")).data.ai.usedToday, quotaBefore + 1);
    assert.equal(await Record.countDocuments({ kind: "content" }), contentBefore);
    assert.equal((await api("/manager/generate", { method: "POST", body, key: k })).status, 409);
    assert.equal((await api("/manager/generate", { method: "POST", body })).status, 429);
    assert.equal(calls, before + 1);
    assert.equal(lines.length, 1);
  });
}
test("real provider adapter with mock success creates only an unapproved draft and respects disabled AI", async t => {
  const ws = await api("/manager/workspace"); await settings(ws.data.ai.usedToday + 1);
  t.mock.method(provider, "getProviderReply", input => originalGetProviderReply({
    ...input, budgetAuthorized: true, requester: { post: async () => {
      calls++; return { data: { choices: [{ message: { content: "Synthetic review-only draft." } }] } };
    } },
  }));
  const before = calls, k = keys(), body = { prompt: "Synthetic successful adapter fixture." };
  const result = await api("/manager/generate", { method: "POST", body, key: k });
  assert.equal(result.status, 201); assert.equal(result.data.status, "DRAFT");
  assert.equal(result.data.description, "Synthetic review-only draft.");
  const replay = await api("/manager/generate", { method: "POST", body, key: k });
  assert.equal(replay.data._id, result.data._id);
  assert.equal(calls, before + 1);
  await settings(0);
  const disabled = await api("/manager/workspace");
  assert.equal(disabled.data.ai.enabled, false);
  assert.equal(disabled.data.ai.dailyLimit, 0);
  assert.equal((await api("/manager/generate", { method: "POST", body })).status, 409);
  assert.equal(calls, before + 1);
});
test("concurrent quota reservation allows one remaining call and releases DB lock while AI waits", async () => {
  const ws = await api("/manager/workspace"); await settings(ws.data.ai.usedToday + 1);
  mode = "slow";
  const started = new Promise(resolve => { aiStarted = resolve; });
  const first = api("/manager/generate", { method: "POST", body: { prompt: "Slow mock request" } });
  await started;
  const second = await api("/manager/generate", { method: "POST", body: { prompt: "Concurrent mock request" } });
  assert.equal(second.status, 429, JSON.stringify(second));
  const pending = await api("/manager/workspace"); assert.equal(pending.status, 200, "Workspace reads are not blocked by provider latency.");
  releaseAI(); const result = await first; assert.equal(result.status, 201); mode = "success";
});
test("simultaneous same-key AI requests dispatch only once", async () => {
  const ws = await api("/manager/workspace"); await settings(ws.data.ai.usedToday + 2);
  mode = "slow"; const k = keys(), body = { prompt: "Concurrent same key fixture" };
  const before = calls, started = new Promise(resolve => { aiStarted = resolve; });
  const first = api("/manager/generate", { method: "POST", body, key: k });
  await started;
  const duplicate = await api("/manager/generate", { method: "POST", body, key: k });
  assert.equal(duplicate.status, 409);
  assert.equal(calls, before + 1);
  releaseAI(); const result = await first; assert.equal(result.status, 201);
  const restored = await api("/manager/generate", { method: "POST", body, key: k });
  assert.equal(restored.data._id, result.data._id); assert.equal(calls, before + 1);
  mode = "success";
});
test("legacy content material-edit audit prevents approval without stored contributor arrays", async () => {
  const created = await create("content", { title: "Legacy lineage fixture", description: "Original" });
  const rowId = idForTest(created.data._id);
  await Record.updateOne({ _id: rowId }, { $set: { status: "SUBMITTED" }, $unset: { "data.contributors": "" } });
  await Record.create({ kind: "activity", title: "MARKETING_UPDATED", status: "RECORDED",
    createdBy: editor._id, updatedBy: editor._id, requestKey: keys(),
    data: { recordId: String(rowId), recordKind: "content", revision: 0 } });
  const row = await Record.findById(rowId).lean();
  assert.equal((await change("content", row, "APPROVED", editor)).status, 403);
  assert.equal((await change("content", row, "APPROVED", reviewer)).status, 200);
});
function idForTest(value) { return new mongoose.Types.ObjectId(value); }
test("session revocation applies to native APIs; no customer or financial records changed", async () => {
  const before = (await User.findById(customer._id).lean());
  assert.equal((await create("lead", { title: "Forbidden financial field", walletBalance: 5, data: { contact: "fixture" } })).status, 400);
  const old = token(admin);
  await User.updateOne({ _id: admin._id }, { $inc: { authTokenVersion: 1 } });
  assert.equal((await api("/manager/workspace", { bearer: old })).status, 401);
  const after = await User.findById(customer._id).lean(); assert.deepEqual(after, before);
  assert.equal(await mongoose.connection.db.collection("transactions").countDocuments(), 0,
    "Native manager creates no financial transaction records; importing legacy auth may initialize its model indexes.");
});

test("secure owner override uses explicit existing authorization records and preserves ordinary review", async t => {
  const ownerRole = await Role.create({
    name: "DISPOSABLE_OWNER_OVERRIDE", displayName: "Disposable owner authorization",
    department: "ADMINISTRATION", status: "ACTIVE", scopeType: "GLOBAL",
    permissions: ["marketing.owner_override.approve"],
  });
  const owner = await fixture("Disposable authorized owner", "HEAD_OFFICE", { staffRoleId: ownerRole._id });
  const branch = await fixture("Disposable branch", "BRANCH_MANAGER");
  const ownerPath = row => `/manager/records/content/${row._id}/owner-override`;
  const bodyFor = row => ({
    revision: row.revision, reason: "Sole available administrator; reviewed this exact content.",
    confirmed: true, noIndependentReviewer: true,
  });
  async function submitted(actor = owner) {
    const created = await create("content", { title: "Disposable own content", description: "Local-only safe draft." }, actor);
    assert.equal(created.status, 201);
    const sent = await change("content", created.data, "SUBMITTED", actor);
    assert.equal(sent.status, 200);
    return sent.data;
  }
  const send = (row, actor = owner, body = bodyFor(row)) =>
    api(ownerPath(row), { method: "POST", actor, body });
  const workspace = await api("/manager/workspace", { actor: owner });
  assert.equal(workspace.data.capabilities.ownerOverrideApproval, true);
  const zero = await api("/manager/settings", { method: "PATCH", actor: owner,
    body: { ...workspace.data.settings, dailyLimit: 0 } });
  assert.equal(zero.status, 200);
  const settingsBefore = zero.data;
  const customerBefore = await User.findById(customer._id).lean();
  const providerCallsBefore = calls;

  await t.test("owner approval records authenticated identity, exact revisions, reason and immutable audit without publishing", async () => {
    const row = await submitted();
    assert.equal((await change("content", row, "APPROVED", owner)).status, 403, "Normal self-approval must remain forbidden.");
    const result = await send(row);
    assert.equal(result.status, 200);
    assert.equal(result.data.status, "APPROVED");
    assert.equal(result.data.revision, row.revision + 1);
    const proof = result.data.data.ownerOverride;
    assert.equal(proof.actorId, String(owner._id));
    assert.equal(proof.authorizationRoleId, String(ownerRole._id));
    assert.equal(proof.contentId, row._id);
    assert.equal(proof.submittedRevision, row.revision);
    assert.equal(proof.approvedRevision, row.revision + 1);
    assert.equal(proof.action, "OWNER_OVERRIDE_APPROVED");
    assert.equal(proof.reason, bodyFor(row).reason);
    assert(Number.isFinite(Date.parse(proof.timestamp)));
    assert.equal(result.data.data.publishedAt, undefined);
    const activity = await Record.findOne({
      title: "MARKETING_OWNER_OVERRIDE_APPROVED", "data.recordId": row._id,
    }).lean();
    assert.equal(String(activity.createdBy), String(owner._id));
    assert.equal(activity.data.before.status, "SUBMITTED");
    assert.equal(activity.data.after.status, "APPROVED");
    assert.equal(activity.data.after.data.ownerOverride.reason, bodyFor(row).reason);
    const tamper = await api(`/records/activity/${activity._id}`, { actor: owner, method: "PATCH",
      body: { revision: activity.revision, description: "Attempted audit tamper" } });
    assert(tamper.status >= 400);
    assert.deepEqual(await Record.findById(activity._id).lean(), activity);
  });
  await t.test("mandatory reason, confirmation and independent-reviewer unavailability cannot be omitted or forged", async () => {
    const row = await submitted();
    for (const patch of [
      { reason: "" }, { reason: "  " }, { reason: "x".repeat(1001) },
      { confirmed: false }, { confirmed: "true" },
      { noIndependentReviewer: false }, { revision: -1 },
      { actorId: String(owner._id) }, { status: "PUBLISHED" },
    ]) {
      assert.equal((await send(row, owner, { ...bodyFor(row), ...patch })).status, 400);
    }
    assert.equal((await Record.findById(row._id)).status, "SUBMITTED");
    assert.equal(await Record.countDocuments({ title: "MARKETING_OWNER_OVERRIDE_APPROVED", "data.recordId": row._id }), 0);
  });
  await t.test("anonymous, customer, branch, staff and ordinary Head Office cannot override", async () => {
    const row = await submitted();
    for (const actor of [null, customer, branch, staff, reviewer]) {
      assert.equal((await send(row, actor)).status, actor ? 403 : 401);
    }
    assert.equal((await api("/manager/workspace", { actor: reviewer })).data.capabilities.ownerOverrideApproval, false,
      "Head Office wildcard is not explicit owner authority.");
  });
  await t.test("shared or inactive roles and revoked explicit grants fail closed immediately", async () => {
    const row = await submitted();
    const other = await fixture("Other role holder", "HEAD_OFFICE", { staffRoleId: ownerRole._id });
    assert.equal((await send(row)).status, 403);
    await User.updateOne({ _id: other._id }, { $unset: { staffRoleId: "" } });
    await Role.updateOne({ _id: ownerRole._id }, { $set: { status: "INACTIVE" } });
    assert.equal((await send(row)).status, 403);
    await Role.updateOne({ _id: ownerRole._id }, { $set: { status: "ACTIVE", permissions: [] } });
    assert.equal((await send(row)).status, 403);
    await Role.updateOne({ _id: ownerRole._id }, { $set: { permissions: ["marketing.owner_override.approve"] } });
    assert.equal((await send(row)).status, 200);
  });
  await t.test("other authors, non-content records and unsubmitted content are ineligible", async () => {
    const other = await submitted(reviewer);
    assert.equal((await send(other)).status, 403);
    const draft = await create("content", { title: "Unsubmitted disposable" }, owner);
    assert.equal((await send(draft.data)).status, 409);
    const referral = await create("referral", { title: "Disposable referral" }, owner);
    assert.equal((await api(`/manager/records/referral/${referral.data._id}/owner-override`,
      { method: "POST", actor: owner, body: bodyFor(referral.data) })).status, 400);
  });
  await t.test("stale revisions and duplicate approvals are rejected", async () => {
    const row = await submitted();
    assert.equal((await send(row, owner, { ...bodyFor(row), revision: row.revision - 1 })).status, 409);
    assert.equal((await send(row)).status, 200);
    assert.equal((await send(row)).status, 409);
    assert.equal(await Record.countDocuments({ title: "MARKETING_OWNER_OVERRIDE_APPROVED", "data.recordId": row._id }), 1);
  });
  await t.test("concurrent approvals commit exactly one decision and one audit event", async () => {
    const row = await submitted();
    const results = await Promise.all([send(row), send(row)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.equal(await Record.countDocuments({ title: "MARKETING_OWNER_OVERRIDE_APPROVED", "data.recordId": row._id }), 1);
  });
  await t.test("normal independent approval still works without using the override", async () => {
    const row = await submitted();
    const result = await change("content", row, "APPROVED", reviewer);
    assert.equal(result.status, 200);
    assert.equal(result.data.status, "APPROVED");
    assert.equal(result.data.data.ownerOverride, undefined);
  });
  await t.test("AI remains disabled at zero; provider, customer and transaction state are unchanged", async () => {
    const after = await api("/manager/workspace", { actor: owner });
    assert.deepEqual(after.data.settings, settingsBefore);
    assert.equal(after.data.ai.enabled, false);
    assert.equal(calls, providerCallsBefore);
    assert(after.data.integrations.every(i => i.status === "NOT_CONNECTED"));
    assert.deepEqual(await User.findById(customer._id).lean(), customerBefore);
    assert.equal(await mongoose.connection.db.collection("transactions").countDocuments(), 0);
  });
});
