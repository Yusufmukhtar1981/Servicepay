const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const Verification = require("../models/idVerification.model");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const Ledger = require("../models/ledgerEntry.model");
const { createBvnHandler, createBvnHistoryHandler } = require("../services/bvnVerification.service");
const bvn = "12345678901"; // Synthetic fixture only; never sent to a network.
let replica;
before(async () => {
  replica = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replica.getUri();
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:/);
  await mongoose.connect(uri, { dbName: "bvn_disposable" });
  await Promise.all([Verification.init(), Transaction.init(), Ledger.init()]);
});
after(async () => { await mongoose.disconnect(); if (replica) await replica.stop(); });
const response = () => ({ status(code) { this.code = code; return this; },
  json(body) { this.body = body; return this; } });
const success = (number = bvn) => ({ status: 200, data: { status: true, response_code: "00",
  data: { bvn: number, firstName: "Fixture", lastName: "Customer",
    dateOfBirth: "1999-01-01", residentialAddress: "do-not-persist", phoneNumber1: "08000000000" } } });
const balance = async id => (await User.findById(id).lean()).walletBalance;
async function fixture(post = async () => success(), amount = 1000, config = {}) {
  const id = new mongoose.Types.ObjectId();
  await User.collection.insertOne({ _id: id, fullName: "Fixture Customer",
    phone: `fixture-${id}`, role: "CUSTOMER", status: "ACTIVE", walletBalance: amount });
  const handler = createBvnHandler({ getConfig: () => ({
    baseUrl: "https://api.prembly.com", key: "mock-only", ...config }), post });
  return { id, async run(body = {}) {
    const res = response();
    await handler({ user: { id }, body: { bvnNumber: bvn, consentAccepted: true, ...body } }, res);
    return res;
  } };
}
test("confirmed matching provider response: official endpoint, masked result, one atomic debit", async () => {
  const f = await fixture(async (url, body, options) => {
    assert.equal(url, "https://api.prembly.com/api/v1/verification/api/bvn/");
    assert.deepEqual(body, { number: bvn });
    assert.equal(options.headers["X-API-Key"], "mock-only");
    assert.equal(options.maxRedirects, 0);
    return success();
  });
  const res = await f.run();
  assert.equal(res.code, 200);
  assert.equal(res.body.verification.bvn, "*******8901");
  assert.equal(res.body.verification.amountCharged, 200);
  assert.equal(await balance(f.id), 800);
  assert.equal(await Transaction.countDocuments({ customerId: f.id }), 1);
  assert.equal(await Ledger.countDocuments({ user: f.id }), 1);
  const saved = await Verification.findOne({ userId: f.id }).lean();
  for (const sensitive of [bvn, "1999-01-01", "do-not-persist", "08000000000"]) {
    assert.ok(!JSON.stringify(res.body).includes(sensitive));
    assert.ok(!JSON.stringify(saved).includes(sensitive));
  }
});
test("concurrent duplicates dispatch and debit once; later retries reuse paid result", async () => {
  let calls = 0;
  const f = await fixture(async () => {
    calls++; await new Promise(resolve => setTimeout(resolve, 40)); return success();
  });
  await Promise.all(Array.from({ length: 8 }, () => f.run()));
  assert.equal((await f.run()).code, 200);
  assert.equal(calls, 1);
  assert.equal(await balance(f.id), 800);
  assert.equal(await Verification.countDocuments({ userId: f.id }), 1);
  assert.equal(await Transaction.countDocuments({ customerId: f.id }), 1);
  assert.equal(await Ledger.countDocuments({ user: f.id }), 1);
});
test("invalid BVN and non-boolean consent are rejected before dispatch or storage", async () => {
  let calls = 0;
  const f = await fixture(async () => { calls++; return success(); });
  for (const body of [{ bvnNumber: "123" }, { bvnNumber: 12345678901 },
    { bvnNumber: "1234567890x" }, { consentAccepted: "true" }, { consentAccepted: false }]) {
    assert.equal((await f.run(body)).code, 400);
  }
  assert.equal(calls, 0);
  assert.equal(await Verification.countDocuments({ userId: f.id }), 0);
});
test("provider rejection and repeated failed requests never debit or manufacture refunds", async () => {
  for (const code of ["01", "07"]) {
    let calls = 0;
    const f = await fixture(async () => {
      calls++; return { status: 200, data: { status: false, response_code: code, message: bvn } };
    });
    for (let i = 0; i < 3; i++) assert.equal((await f.run()).code, 400);
    assert.equal(calls, 1);
    assert.equal(await balance(f.id), 1000);
    assert.equal(await Transaction.countDocuments({ customerId: f.id }), 0);
    assert.equal(await Ledger.countDocuments({ user: f.id }), 0);
  }
});
test("timeout is durably pending, uncharged, and cannot resubmit a purchase", async () => {
  let calls = 0;
  const f = await fixture(async () => { calls++; throw Error(`private-key:${bvn}`); });
  for (let i = 0; i < 3; i++) {
    const res = await f.run();
    assert.equal(res.code, 202);
    assert.equal(res.body.status, "PENDING");
    assert.ok(!JSON.stringify(res.body).includes(bvn));
  }
  assert.equal(calls, 1);
  assert.equal(await balance(f.id), 1000);
  assert.equal(await Ledger.countDocuments({ user: f.id }), 0);
});
test("unavailable, permission-denied, pending, unmatched and contradictory results never succeed", async () => {
  for (const output of [
    { status: 200, data: { status: false, response_code: "02" } },
    { status: 200, data: { status: false, response_code: "03" } },
    { status: 403, data: { status: false } },
    { status: 202, data: success().data },
    { status: 200, data: { ...success().data, verification: { status: "PENDING" } } },
    { status: 200, data: { ...success().data, status: false } },
    success("99999999999"),
    { status: 200, data: { ...success().data, data: { ...success().data.data, watchListed: true } } },
  ]) {
    let calls = 0;
    const f = await fixture(async () => { calls++; return output; });
    assert.equal((await f.run()).code, 202);
    assert.equal((await f.run()).code, 202);
    assert.equal(calls, 1);
    assert.equal(await balance(f.id), 1000);
  }
});
test("ledger failure rolls back payment; concurrent retry settles saved confirmation without redispatch", async () => {
  let calls = 0;
  const f = await fixture(async () => { calls++; return success(); });
  const original = Ledger.create;
  try {
    Ledger.create = async () => { throw Error("injected ledger failure"); };
    assert.equal((await f.run()).code, 503);
  } finally { Ledger.create = original; }
  assert.equal(await balance(f.id), 1000);
  assert.equal(await Transaction.countDocuments({ customerId: f.id }), 0);
  assert.equal(await Ledger.countDocuments({ user: f.id }), 0);
  await Promise.all(Array.from({ length: 5 }, () => f.run()));
  assert.equal(await balance(f.id), 800);
  assert.equal(calls, 1);
  assert.equal(await Transaction.countDocuments({ customerId: f.id }), 1);
});
test("distinct concurrent BVNs cannot overdraw a shared wallet", async () => {
  let calls = 0;
  const f = await fixture(async (_url, body) => {
    calls++; await new Promise(resolve => setTimeout(resolve, 40)); return success(body.number);
  }, 200);
  await Promise.all([f.run(), f.run({ bvnNumber: "99999999999" })]);
  assert.equal(calls, 2);
  assert.equal(await balance(f.id), 0);
  assert.equal(await Transaction.countDocuments({ customerId: f.id }), 1);
  assert.equal(await Verification.countDocuments({ userId: f.id, status: "PENDING",
    providerOutcome: "SUCCESSFUL", amountCharged: 0 }), 1);
});
test("missing unique constraint prevents provider dispatch", async () => {
  let calls = 0;
  const f = await fixture(async () => { calls++; return success(); });
  const original = Verification.collection.indexes;
  try {
    Verification.collection.indexes = async () => [];
    assert.equal((await f.run()).code, 503);
  } finally { Verification.collection.indexes = original; }
  assert.equal(calls, 0);
});
test("unsafe provider host or missing key prevents dispatch", async () => {
  for (const config of [{ key: "" }, { baseUrl: "http://api.prembly.com" },
    { baseUrl: "https://untrusted.example" }, { baseUrl: "https://api.prembly.com/path" }]) {
    let calls = 0;
    const f = await fixture(async () => { calls++; return success(); }, 1000, config);
    assert.equal((await f.run()).code, 503);
    assert.equal(calls, 0);
  }
});
test("history and details are owner-scoped, mask legacy identity, and exclude provider payloads", async () => {
  const f = await fixture();
  const other = await fixture();
  const record = await Verification.create({ userId: f.id, idType: "BVN", searchType: "BVN_NUMBER",
    reference: `BVN-legacy-${f.id}`, status: "SUCCESSFUL", amountCharged: 200,
    bvnNumberMasked: "*******8901", verificationData: { bvn, dateOfBirth: "1999-01-01",
      firstName: "Fixture", fullName: "Fixture Customer", address: "private-address" },
    rawResponse: { private: bvn } });
  const list = response();
  await createBvnHistoryHandler()({ user: { id: f.id } }, list);
  assert.equal(list.body.data.length, 1);
  assert.ok(!JSON.stringify(list.body).includes(bvn));
  assert.ok(!JSON.stringify(list.body).includes("private-address"));
  assert.ok(!JSON.stringify(list.body).includes("rawResponse"));
  const detail = response();
  await createBvnHistoryHandler(true)({ user: { id: other.id }, params: { id: String(record._id) } }, detail);
  assert.equal(detail.code, 404);
  const unauth = response();
  await createBvnHistoryHandler()({}, unauth);
  assert.equal(unauth.code, 401);
});
test("legacy pending verification is not replayed or charged", async () => {
  let calls = 0;
  const f = await fixture(async () => { calls++; return success(); });
  await Verification.create({ userId: f.id, idType: "BVN", reference: `BVN-old-${f.id}`,
    status: "PENDING", bvnNumberMasked: "*******8901", amountCharged: 200 });
  assert.equal((await f.run()).code, 409);
  assert.equal(calls, 0);
  assert.equal(await balance(f.id), 1000);
});
