"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mongoose = require("mongoose"), axios = require("axios");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const User = require("../models/user.model"), Transaction = require("../models/transaction.model");
const Ledger = require("../models/ledgerEntry.model"), Notification = require("../models/notification.model");
const VirtualAccountWebhookEvent = require("../models/virtualAccountWebhookEvent.model");
const { createCustomerExperience } = require("../services/customerExperience.service");
const controller = require("../controllers/paystack.controller");
let mongo, customer, payment, calls, get, origAxios;
const signPaystack = (rawBody, secret = process.env.PAYSTACK_SECRET_KEY) =>
  crypto.createHmac("sha512", secret).update(rawBody).digest("hex");
async function invoke(user = customer, reference = "isolated-paystack-funding") {
  const response = { code: null, body: null,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; } };
  await controller.verifyPayment({ user: { _id: user._id }, body: { reference }, query: {} }, response);
  return response;
}
async function invokeCallback(query = { reference: "isolated-paystack-funding" }) {
  const response = { code: null, body: null,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; } };
  await controller.handleCallback({ query }, response);
  return response;
}
async function invokeWebhook(payload, { signature, omitRawBody = false } = {}) {
  const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
  const sig = signature !== undefined ? signature : signPaystack(rawBody);
  const response = { code: null, body: null,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; } };
  await controller.handleWebhook({
    headers: sig ? { "x-paystack-signature": sig } : {},
    rawBody: omitRawBody ? null : rawBody,
    body: payload,
  }, response);
  return response;
}
test.before(async () => {
  assert(!["MONGODB_URI", "MONGO_URI", "DATABASE_URL", "MONGO_URL"].some(key => process.env[key]),
    "Production database credentials must be absent");
  process.env.PAYSTACK_SECRET_KEY = "sk_test_isolated_fixture_not_a_real_key";
  delete process.env.PAYSTACK_WEBHOOK_SECRET;
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri());
  await Promise.all([
    User.init(), Transaction.init(), Ledger.init(), Notification.init(),
    VirtualAccountWebhookEvent.init(),
  ]);
  get = axios.get;
  axios.get = async () => { calls++; return { data: { data: payment } }; };
});
test.after(async () => {
  axios.get = get; await mongoose.disconnect(); await mongo?.stop();
});
test.beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}), Transaction.deleteMany({}),
    Ledger.collection.deleteMany({}), Notification.deleteMany({}),
    VirtualAccountWebhookEvent.deleteMany({}),
  ]);
  customer = await User.create({ fullName: "Isolated Funding Fixture",
    email: "paystack-fixture@example.invalid", phone: "08060009997",
    password: "IsolatedOnly123!", role: "CUSTOMER", status: "ACTIVE", walletBalance: 1000 });
  payment = { id: 10001, reference: "isolated-paystack-funding", status: "success",
    amount: 50000, currency: "NGN", channel: "card",
    metadata: { userId: String(customer._id), purpose: "WALLET_FUNDING", expectedAmount: 500 } };
  calls = 0;
});
test("verified Paystack funding posts its wallet and ledger credit exactly once", async () => {
  assert.equal((await invoke()).code, 200);
  assert.equal((await invoke()).body.alreadyProcessed, true);
  assert.equal(calls, 1);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  assert.equal(await Transaction.countDocuments(), 1);
  const ledger = await Ledger.findOne({}).lean();
  assert.equal(ledger.amount, 500); assert.equal(ledger.openingBalance, 1000);
  assert.equal(ledger.closingBalance, 1500); assert.equal(ledger.status, "POSTED");
  assert.equal(ledger.idempotencyKey, "paystack:funding:isolated-paystack-funding");
  assert(ledger.transactionId);
});
test("Paystack funding reaches the same prospective voice alert queue only once", async () => {
  let now = new Date(Date.now() - 1000);
  const alerts = createCustomerExperience({ clock: () => now, pollMs: 0 });
  await alerts.nextAlert(customer._id);
  await invoke();
  now = new Date(Date.now() + 1000);
  const first = await alerts.nextAlert(customer._id);
  assert.equal(first.alert.amount, 500);
  assert.equal(first.alert.reference, payment.reference);
  assert.equal((await alerts.nextAlert(customer._id)).alert, null);
});
test("parallel Paystack verifications cannot duplicate customer funds", async () => {
  const results = await Promise.all(Array.from({ length: 4 }, () => invoke()));
  assert(results.every(response => response.code === 200));
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  assert.equal(await Ledger.countDocuments(), 1);
});
test("pending, failed and reversed Paystack outcomes never credit", async () => {
  for (const status of ["pending", "failed", "reversed"]) {
    payment.status = status; assert.equal((await invoke()).code, 400);
  }
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Ledger.countDocuments(), 0);
});
test("Paystack rejects a mismatched reference or account before credit", async () => {
  payment.reference = "different-provider-reference";
  assert.equal((await invoke()).code, 409);
  payment.reference = "isolated-paystack-funding";
  payment.metadata.userId = String(new mongoose.Types.ObjectId());
  assert.equal((await invoke()).code, 403);
  assert.equal(await Transaction.countDocuments(), 0);
});
test("a different customer cannot receive an already-processed success response", async () => {
  await invoke();
  const response = await invoke({ _id: new mongoose.Types.ObjectId() });
  assert.equal(response.code, 409); assert.equal(response.body.amount, undefined);
});
test("ledger posting failure rolls back Paystack money and transaction together", async () => {
  const create = Ledger.create;
  Ledger.create = async () => { throw Error("private fixture details must not reach the response"); };
  let response;
  try { response = await invoke(); } finally { Ledger.create = create; }
  assert.equal(response.code, 500);
  assert(!JSON.stringify(response.body).includes("private fixture"));
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Transaction.countDocuments(), 0);
  assert.equal((await invoke()).code, 200);
});
test("an orphaned Paystack ledger key cannot authorize a second wallet credit", async () => {
  await Ledger.create({ user: customer._id, direction: "CREDIT", amount: 500,
    openingBalance: 500, closingBalance: 1000, currency: "NGN",
    service: "WALLET_FUNDING", reference: "old-payment",
    idempotencyKey: "paystack:funding:isolated-paystack-funding", status: "POSTED" });
  assert.equal((await invoke()).code, 409);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Transaction.countDocuments(), 0);
});

test("POST /api/paystack/webhook verifies signature and Paystack API before crediting wallet atomically", async () => {
  const payload = {
    event: "charge.success",
    data: { id: 10001, reference: "isolated-paystack-funding", channel: "card", amount: 50000, currency: "NGN" },
  };
  const res = await invokeWebhook(payload);
  assert.equal(res.code, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.credited, true);
  assert.equal(res.body.alreadyProcessed, false);
  assert.equal(calls, 1);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  const tx = await Transaction.findOne({ reference: "isolated-paystack-funding" }).lean();
  assert.equal(tx.status, "SUCCESSFUL");
  assert.equal(tx.provider, "PAYSTACK");
  assert.equal(tx.serviceType, "WALLET_FUNDING");
  assert.equal(tx.amount, 500);
  assert.equal(await Ledger.countDocuments({ idempotencyKey: "paystack:funding:isolated-paystack-funding" }), 1);
});

test("POST /api/paystack/webhook rejects invalid signature or missing rawBody with 401 and no credit", async () => {
  const payload = { event: "charge.success", data: { reference: "isolated-paystack-funding", channel: "card" } };
  assert.equal((await invokeWebhook(payload, { signature: "deadbeef" })).code, 401);
  assert.equal((await invokeWebhook(payload, { signature: "" })).code, 401);
  assert.equal((await invokeWebhook(payload, { omitRawBody: true })).code, 401);
  assert.equal(calls, 0);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Transaction.countDocuments(), 0);
});

test("POST /api/paystack/webhook ignores failed/pending payments and never credits", async () => {
  const payload = { event: "charge.success", data: { reference: "isolated-paystack-funding", channel: "card" } };
  for (const status of ["failed", "pending", "abandoned", "reversed"]) {
    payment.status = status;
    const res = await invokeWebhook(payload);
    assert.equal(res.code, 200);
    assert.equal(res.body.credited, false);
  }
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Transaction.countDocuments(), 0);
  assert.equal(await Ledger.countDocuments(), 0);
});

test("delayed webhook after callback/verify and duplicate callbacks never double-credit", async () => {
  const cb1 = await invokeCallback({ reference: "isolated-paystack-funding" });
  assert.equal(cb1.code, 200);
  assert.equal(cb1.body.credited, true);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);

  // Duplicate callback using trxref
  const cb2 = await invokeCallback({ trxref: "isolated-paystack-funding" });
  assert.equal(cb2.code, 200);
  assert.equal(cb2.body.alreadyProcessed, true);
  assert.equal(cb2.body.credited, false);

  // Delayed webhook arriving later
  const wh = await invokeWebhook({
    event: "charge.success",
    data: { id: 10001, reference: "isolated-paystack-funding", channel: "card" },
  });
  assert.equal(wh.code, 200);
  assert.equal(wh.body.alreadyProcessed, true);
  assert.equal(wh.body.credited, false);

  // Authenticated verify arriving later
  const ver = await invoke();
  assert.equal(ver.code, 200);
  assert.equal(ver.body.alreadyProcessed, true);

  assert.equal(calls, 1);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  assert.equal(await Transaction.countDocuments(), 1);
  assert.equal(await Ledger.countDocuments(), 1);
});

test("concurrent webhook, callback, and verify race credits wallet exactly once", async () => {
  const payload = {
    event: "charge.success",
    data: { id: 10001, reference: "isolated-paystack-funding", channel: "card" },
  };
  const results = await Promise.all([
    invokeWebhook(payload),
    invokeWebhook(payload),
    invokeCallback({ reference: "isolated-paystack-funding" }),
    invoke(),
  ]);
  assert(results.every((r) => r.code === 200 && r.body.success === true));
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  assert.equal(await Transaction.countDocuments(), 1);
  assert.equal(await Ledger.countDocuments(), 1);
});

test("POST /api/paystack/webhook routes dedicated_nuban DVA deposits to DVA settlement and credits once", async () => {
  await User.updateOne(
    { _id: customer._id },
    {
      $set: {
        virtualAccount: {
          provider: "PAYSTACK",
          bankName: "Wema Bank",
          accountNumber: "8201234567",
          accountName: "Isolated Funding Fixture",
          status: "ACTIVE",
        },
      },
    }
  );
  const dvaPayload = {
    event: "charge.success",
    data: {
      id: 998877,
      reference: "ps-dva-deposit-001",
      channel: "dedicated_nuban",
      amount: 250000,
      currency: "NGN",
      authorization: { receiver_bank_account_number: "8201234567" },
    },
  };
  // Mock Paystack adapter's verifyTransactionPayment HTTP call via axios interceptor/request
  const origRequest = axios.request;
  const origFn = axios;
  const paystackAdapter = require("../services/virtualAccountProviders/paystack.adapter");
  const origVerify = paystackAdapter.verifyTransactionPayment;
  paystackAdapter.verifyTransactionPayment = async () => ({
    verified: true,
    provider: "PAYSTACK",
    reference: "ps-dva-deposit-001",
    status: "success",
    currency: "NGN",
    channel: "dedicated_nuban",
    amount: 2500,
    fees: 0,
    accountNumber: "8201234567",
    customerCode: "CUS_fixture",
    rawData: dvaPayload.data,
  });
  try {
    const first = await invokeWebhook(dvaPayload);
    assert.equal(first.code, 200);
    assert.equal(first.body.credited, true);
    assert.equal((await User.findById(customer._id)).walletBalance, 3500);

    const replay = await invokeWebhook(dvaPayload);
    assert.equal(replay.code, 200);
    assert.equal(replay.body.credited, false);
    assert.equal((await User.findById(customer._id)).walletBalance, 3500);
  } finally {
    paystackAdapter.verifyTransactionPayment = origVerify;
  }
});

test("DVA settlement succeeds atomically and stays idempotent even if VirtualAccountWebhookEvent hits Atlas collection limit", async () => {
  await User.updateOne(
    { _id: customer._id },
    {
      $set: {
        "virtualAccountsByProvider.PAYSTACK": {
          provider: "PAYSTACK",
          bankName: "Wema Bank",
          accountNumber: "8208876117",
          accountName: "Isolated Funding Fixture",
          status: "ACTIVE",
        },
      },
    }
  );
  const dvaPayload = {
    event: "charge.success",
    data: {
      id: 998888,
      reference: "ps-dva-atlas-limit-001",
      channel: "dedicated_nuban",
      amount: 11000,
      currency: "NGN",
      authorization: { receiver_bank_account_number: "8208876117" },
    },
  };
  const paystackAdapter = require("../services/virtualAccountProviders/paystack.adapter");
  const origVerify = paystackAdapter.verifyTransactionPayment;
  const origCreate = VirtualAccountWebhookEvent.create;
  paystackAdapter.verifyTransactionPayment = async () => ({
    verified: true,
    provider: "PAYSTACK",
    reference: "ps-dva-atlas-limit-001",
    status: "success",
    currency: "NGN",
    channel: "dedicated_nuban",
    amount: 110,
    fees: 0,
    accountNumber: "8208876117",
    customerCode: "CUS_limit",
    rawData: dvaPayload.data,
  });
  VirtualAccountWebhookEvent.create = async () => {
    throw new Error("cannot create a new collection -- you are currently using 500 of 500 collections");
  };
  try {
    const first = await invokeWebhook(dvaPayload);
    assert.equal(first.code, 200);
    assert.equal(first.body.credited, true);
    assert.equal((await User.findById(customer._id)).walletBalance, 1110);

    const replay = await invokeWebhook(dvaPayload);
    assert.equal(replay.code, 200);
    assert.equal(replay.body.credited, false);
    assert.equal((await User.findById(customer._id)).walletBalance, 1110);
    assert.equal(await Transaction.countDocuments({ providerReference: "ps-dva-atlas-limit-001" }), 1);
    assert.equal(await Ledger.countDocuments(), 1);
  } finally {
    paystackAdapter.verifyTransactionPayment = origVerify;
    VirtualAccountWebhookEvent.create = origCreate;
  }
});

test("POST /api/paystack/verify recovers uncredited DVA deposit for owner and rejects other users", async () => {
  await User.updateOne(
    { _id: customer._id },
    {
      $set: {
        "virtualAccountsByProvider.PAYSTACK": {
          provider: "PAYSTACK",
          bankName: "Wema Bank",
          accountNumber: "8208872494",
          accountName: "Isolated Funding Fixture",
          status: "ACTIVE",
        },
      },
    }
  );
  payment = {
    id: 777001,
    reference: "ps-dva-verify-recover-001",
    status: "success",
    amount: 100000,
    currency: "NGN",
    channel: "dedicated_nuban",
    authorization: { receiver_bank_account_number: "8208872494" },
    metadata: { receiver_account_number: "8208872494" },
  };
  const wrongUser = await invoke({ _id: new mongoose.Types.ObjectId() }, "ps-dva-verify-recover-001");
  assert.equal(wrongUser.code, 403);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);

  const ownerRes = await invoke(customer, "ps-dva-verify-recover-001");
  assert.equal(ownerRes.code, 200);
  assert.equal(ownerRes.body.alreadyProcessed, false);
  assert.equal((await User.findById(customer._id)).walletBalance, 2000);

  const repeatRes = await invoke(customer, "ps-dva-verify-recover-001");
  assert.equal(repeatRes.code, 200);
  assert.equal(repeatRes.body.alreadyProcessed, true);
  assert.equal((await User.findById(customer._id)).walletBalance, 2000);
  assert.equal(await Ledger.countDocuments(), 1);
});

test("POST /api/paystack/reconcile enforces admin role and recovers uncredited deposits idempotently", async () => {
  await User.updateOne(
    { _id: customer._id },
    {
      $set: {
        "virtualAccountsByProvider.PAYSTACK": {
          provider: "PAYSTACK",
          bankName: "Wema Bank",
          accountNumber: "8208876117",
          accountName: "Isolated Funding Fixture",
          status: "ACTIVE",
        },
      },
    }
  );
  payment = {
    id: 777002,
    reference: "ps-dva-reconcile-001",
    status: "success",
    amount: 20000,
    currency: "NGN",
    channel: "dedicated_nuban",
    authorization: { receiver_bank_account_number: "8208876117" },
    metadata: { receiver_account_number: "8208876117" },
  };
  const makeRes = () => ({
    code: null, body: null,
    status(c) { this.code = c; return this; },
    json(b) { this.body = b; return this; },
  });

  const nonAdminRes = makeRes();
  await controller.reconcileDeposits(
    { user: { _id: customer._id, role: "CUSTOMER" }, body: { references: ["ps-dva-reconcile-001"] } },
    nonAdminRes
  );
  assert.equal(nonAdminRes.code, 403);

  const adminRes1 = makeRes();
  await controller.reconcileDeposits(
    { user: { _id: customer._id, role: "SUPER_ADMIN" }, body: { references: ["ps-dva-reconcile-001"] } },
    adminRes1
  );
  assert.equal(adminRes1.code, 200);
  assert.equal(adminRes1.body.creditedCount, 1);
  assert.equal((await User.findById(customer._id)).walletBalance, 1200);

  const adminRes2 = makeRes();
  await controller.reconcileDeposits(
    { user: { _id: customer._id, role: "SUPER_ADMIN" }, body: { references: ["ps-dva-reconcile-001"] } },
    adminRes2
  );
  assert.equal(adminRes2.code, 200);
  assert.equal(adminRes2.body.creditedCount, 0);
  assert.equal(adminRes2.body.alreadyProcessedCount, 1);
  assert.equal((await User.findById(customer._id)).walletBalance, 1200);
  assert.equal(await Ledger.countDocuments(), 1);
});
