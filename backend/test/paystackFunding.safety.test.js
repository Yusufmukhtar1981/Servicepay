"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const mongoose = require("mongoose"), axios = require("axios");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const User = require("../models/user.model"), Transaction = require("../models/transaction.model");
const Ledger = require("../models/ledgerEntry.model"), Notification = require("../models/notification.model");
const { createCustomerExperience } = require("../services/customerExperience.service");
const controller = require("../controllers/paystack.controller");
let mongo, customer, payment, calls, get;
async function invoke(user = customer, reference = "isolated-paystack-funding") {
  const response = { code: null, body: null,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; } };
  await controller.verifyPayment({ user: { _id: user._id }, body: { reference }, query: {} }, response);
  return response;
}
test.before(async () => {
  assert(!["MONGODB_URI", "MONGO_URI", "DATABASE_URL", "MONGO_URL"].some(key => process.env[key]),
    "Production database credentials must be absent");
  process.env.PAYSTACK_SECRET_KEY = "sk_test_isolated_fixture_not_a_real_key";
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri());
  await Promise.all([User.init(), Transaction.init(), Ledger.init(), Notification.init()]);
  get = axios.get;
  axios.get = async () => { calls++; return { data: { data: payment } }; };
});
test.after(async () => {
  axios.get = get; await mongoose.disconnect(); await mongo?.stop();
});
test.beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Transaction.deleteMany({}),
    Ledger.collection.deleteMany({}), Notification.deleteMany({})]);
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
