const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const Event = require("../models/securewaveWebhook.model");
const Ledger = require("../models/ledgerEntry.model");
const Notification = require("../models/notification.model");
const { createCustomerExperience } = require("../services/customerExperience.service");
const { handleVirtualAccountWebhook } = require("../controllers/securewaveWebhook.controller");

let mongo, customer;
const secret = "local-mock-webhook-signature-only";
const payload = (extra = {}) => ({
  transaction_id: "sandbox-funding-event",
  account_number: "0123456789",
  amount: 500,
  transaction_status: "successful",
  currency: "NGN",
  ...extra,
});
async function invoke(body, { valid = true, signedBody = body } = {}) {
  const rawBody = Buffer.from(JSON.stringify(signedBody));
  const res = {
    code: null, body: null,
    status(code) { this.code = code; return this; },
    json(value) { this.body = value; return this; },
  };
  const signature = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  await handleVirtualAccountWebhook({
    body, rawBody,
    headers: { "x-signature": valid ? signature : "invalid-fixture-signature" },
  }, res);
  return res;
}
test.before(async () => {
  assert.ok(!["MONGODB_URI", "MONGO_URI", "DATABASE_URL", "MONGO_URL"]
    .some((key) => process.env[key]), "Never inherit production database credentials");
  process.env.SECUREWAVE_WEBHOOK_SECRET = secret;
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 }, instanceOpts: [{ args: ["--nounixsocket"] }],
  });
  await mongoose.connect(mongo.getUri());
  await Promise.all([User.init(), Transaction.init(), Event.init(), Ledger.init(), Notification.init()]);
});
test.after(async () => { await mongoose.disconnect(); await mongo?.stop(); });
test.beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Transaction.deleteMany({}), Event.deleteMany({}),
    Ledger.collection.deleteMany({}), Notification.deleteMany({})]);
  customer = await User.create({
    fullName: "Sandbox Funding Customer", email: "funding@example.invalid",
    phone: "08060009998", password: "SandboxOnly123!", role: "CUSTOMER",
    status: "ACTIVE", walletBalance: 1000,
    virtualAccount: { provider: "SECUREWAVENG", status: "ACTIVE",
      accountNumber: "0123456789", bankName: "Sandbox Bank", accountName: "Sandbox" },
  });
});
test("authenticated successful funding credits once; duplicate replay creates no extra credit", async () => {
  const first = await invoke(payload());
  assert.equal(first.code, 200);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  const replay = await invoke(payload());
  assert.equal(replay.code, 200);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  assert.equal(await Transaction.countDocuments({ reference: "sandbox-funding-event" }), 1);
  assert.equal(await Event.countDocuments({ status: "PROCESSED" }), 1);
  const ledger = await Ledger.findOne({ user: customer._id }).lean();
  assert.equal(ledger.amount, 500);
  assert.equal(ledger.openingBalance, 1000);
  assert.equal(ledger.closingBalance, 1500);
  assert.equal(ledger.status, "POSTED");
  assert.equal(await Ledger.countDocuments(), 1);
  const { getCustomerHistoryItem } = require("../services/customerHistory.service");
  const history = await getCustomerHistoryItem({
    userId: customer._id, lookupId: `ledger:${ledger._id}`,
  });
  assert.equal(history.balanceBefore, 1000);
  assert.equal(history.balanceAfter, 1500);
});
test("invalid signature never persists an event or changes funds", async () => {
  assert.equal((await invoke(payload(), { valid: false })).code, 401);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Event.countDocuments({}), 0);
  assert.equal(await Transaction.countDocuments({}), 0);
});
test("pending and failed signed notifications do not credit funds", async () => {
  for (const status of ["pending", "failed"]) {
    await invoke(payload({ transaction_id: `sandbox-${status}`, transaction_status: status }));
  }
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Transaction.countDocuments({}), 0);
});
test("signed funding for an unknown account never credits another customer", async () => {
  assert.equal((await invoke(payload({ account_number: "9876543210" }))).code, 404);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Transaction.countDocuments({}), 0);
});
test("non-NGN signed funding does not change a naira wallet", async () => {
  await invoke(payload({ currency: "USD" }));
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Transaction.countDocuments({}), 0);
});
test("verified funding uses the existing credit announcement path exactly once", async () => {
  let now = new Date(Date.now() - 1000);
  const alerts = createCustomerExperience({ clock: () => now, pollMs: 0 });
  assert.equal((await alerts.nextAlert(customer._id)).alert, null);
  assert.equal((await invoke(payload())).code, 200);
  now = new Date(Date.now() + 1000);
  const delivered = await alerts.nextAlert(customer._id);
  assert.equal(delivered.alert.amount, 500);
  assert.equal(delivered.alert.balance, 1500);
  assert.equal(delivered.alert.reference, "sandbox-funding-event");
  await invoke(payload());
  now = new Date(now.getTime() + 1000);
  assert.equal((await alerts.nextAlert(customer._id)).alert, null);
  assert.equal(await Notification.countDocuments({ referenceType: "WALLET_CREDIT_ALERT" }), 1);
});
test("a generic successful event cannot override a pending or failed transaction", async () => {
  for (const status of ["pending", "failed", "reversed"]) {
    await invoke(payload({ transaction_id: `conflict-${status}`,
      notification_status: "paid", transaction_status: status }));
  }
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Ledger.countDocuments(), 0);
});
test("unknown bank account cannot fall back to a matching customer email", async () => {
  assert.equal((await invoke(payload({
    account_number: "9876543210", email: customer.email,
  }))).code, 404);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Ledger.countDocuments(), 0);
});
test("contact-only or conflicting bank identities never choose an arbitrary wallet", async () => {
  assert.equal((await invoke(payload({ account_number: "", email: customer.email }))).code, 404);
  assert.equal((await invoke(payload({ provider_customer_id: "different-owner" }))).code, 404);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
});
test("ledger failure rolls back wallet and transaction posting", async () => {
  const create = Ledger.create;
  Ledger.create = async () => { throw new Error("isolated ledger failure"); };
  try {
    assert.equal((await invoke(payload())).code, 500);
  } finally { Ledger.create = create; }
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Transaction.countDocuments(), 0);
  assert.equal((await invoke(payload())).code, 200);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  assert.equal(await Ledger.countDocuments(), 1);
});
test("concurrent webhook retries cannot duplicate wallet or ledger credits", async () => {
  await Promise.all(Array.from({ length: 6 }, () => invoke(payload())));
  assert.equal((await invoke(payload())).code, 200);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  assert.equal(await Transaction.countDocuments(), 1);
  assert.equal(await Ledger.countDocuments(), 1);
});
test("a reference belonging to another service never becomes a processed funding event", async () => {
  await Transaction.create({
    reference: "sandbox-funding-event", customerId: customer._id,
    serviceType: "DATA", provider: "CLUBKONNECT", amount: 500, status: "SUCCESSFUL",
  });
  assert.equal((await invoke(payload())).code, 409);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Ledger.countDocuments(), 0);
  assert.equal(await Event.countDocuments({ status: "PROCESSED" }), 0);
});
test("an orphaned ledger key cannot silently authorize a second wallet credit", async () => {
  await Ledger.create({
    user: customer._id, direction: "CREDIT", amount: 500,
    openingBalance: 500, closingBalance: 1000, currency: "NGN",
    service: "WALLET_FUNDING", reference: "old-funding",
    idempotencyKey: "securewave:funding:sandbox-funding-event", status: "POSTED",
  });
  assert.equal((await invoke(payload())).code, 409);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Transaction.countDocuments(), 0);
  assert.equal(await Ledger.countDocuments(), 1);
});
test("new funding preserves a genuine legacy sub-kobo wallet remainder", async () => {
  await User.collection.updateOne({ _id: customer._id }, { $set: { walletBalance: 1000.005 } });
  assert.equal((await invoke(payload())).code, 200);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500.005);
  assert.equal(await Ledger.countDocuments(), 1);
});
