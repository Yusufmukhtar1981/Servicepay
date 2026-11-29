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
const Audit = require("../models/adminAuditLog.model");
const adminDeposits = require("../controllers/adminSecurewaveDeposits.controller");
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
  await Promise.all([User.init(), Transaction.init(), Event.init(), Ledger.init(), Notification.init(), Audit.init()]);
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

test("official sender-first payload credits only its receiver and retains authenticated replay evidence", async () => {
  await User.updateOne({ _id: customer._id }, { $set: {
    "virtualAccount.providerCustomerId": "provider-fixture-customer",
  } });
  const result = await invoke({
    transaction_id: "official-fixture", provider_reference: "bank-fixture",
    notification_status: "payment_successful", transaction_status: "success",
    transaction_type: "transfer", amount: 500, fees: 10, settlement_amount: 490, currency: "NGN",
    sender: { account_number: "9876543210" },
    receiver: { account_number: customer.virtualAccount.accountNumber },
    customer: { customer_id: "sender-not-the-wallet-owner" },
  });
  assert.equal(result.code, 200);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  const event = await Event.findOne({ transactionId: "official-fixture" }).select("+receipt");
  assert.equal(event.accountNumber, customer.virtualAccount.accountNumber);
  assert.equal(event.providerReference, "bank-fixture");
  assert.equal(event.walletCreditedAmount, 500);
  assert.ok(event.receipt.verifiedAt);
  assert.equal((await Event.findById(event._id).lean()).receipt, undefined);
});
test("a processed reference with conflicting amount is never silently acknowledged as a valid duplicate", async () => {
  assert.equal((await invoke(payload())).code, 200);
  assert.equal((await invoke(payload({ amount: 600 }))).code, 409);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  assert.equal(await Ledger.countDocuments(), 1);
  assert.equal((await Event.findOne()).status, "PROCESSED");
});
test("the authenticated raw payload rather than a changed parsed body controls crediting", async () => {
  assert.equal((await invoke(payload({ amount: 90000 }), { signedBody: payload() })).code, 200);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
});

async function adminRequest(method, id, patch = {}) {
  let admin = await User.findOne({ email: "deposit-admin@example.invalid" });
  if (!admin) admin = await User.create({
    fullName: "Isolated Deposit Administrator", email: "deposit-admin@example.invalid",
    phone: "08060009997", password: "SandboxOnly123!", role: "HEAD_OFFICE", status: "ACTIVE",
  });
  const res = { code: 200, status(value) { this.code = value; return this; },
    json(value) { this.body = value; return this; } };
  await adminDeposits[method]({
    user: admin, params: { id: String(id || "") }, query: {},
    staffRole: { permissions: ["finance.reconcile"] },
    body: { confirm: true, reason: "Isolated provider receipt recovery test" }, ...patch,
  }, res);
  return res;
}
test("Head Office recovery re-verifies retained signed bytes and atomically credits and audits once", async () => {
  const create = Ledger.create;
  Ledger.create = async () => { throw new Error("isolated transient ledger failure"); };
  try { assert.equal((await invoke(payload())).code, 500); } finally { Ledger.create = create; }
  const event = await Event.findOne();
  assert.equal(event.status, "FAILED");
  await adminRequest("list");
  const attempts = await Promise.all(Array.from({ length: 4 }, () => adminRequest("reconcile", event._id)));
  assert.ok(attempts.some(value => value.code === 200));
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  assert.equal(await Transaction.countDocuments(), 1);
  assert.equal(await Ledger.countDocuments(), 1);
  assert.equal(await Audit.countDocuments({ "metadata.webhookId": event._id }), 1);
  assert.equal((await adminRequest("reconcile", event._id)).code, 200);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
});
test("legacy unsigned failed events cannot be used to fabricate provider-confirmed recovery", async () => {
  const event = await Event.create({
    transactionId: "legacy-failed-fixture", payload: payload(), status: "FAILED", amount: 500,
  });
  const result = await adminRequest("reconcile", event._id);
  assert.equal(result.code, 409);
  assert.match(result.body.message, /redeliver/);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Ledger.countDocuments(), 0);
});
test("recovery denies customer roles and missing explicit finance permission", async () => {
  const event = await Event.create({ transactionId: "permissions-fixture", payload: payload(), status: "FAILED" });
  assert.equal((await adminRequest("reconcile", event._id, { user: customer })).code, 403);
  assert.equal((await adminRequest("reconcile", event._id, { staffRole: { permissions: ["*"] } })).code, 403);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
});
test("recovery fails closed when receipt signature or receipt bytes are changed", async () => {
  await invoke(payload({ account_number: "9876543210" }));
  const event = await Event.findOne().select("+receipt");
  await Event.updateOne({ _id: event._id }, { $set: { "receipt.signature": "invalid-signature" } });
  assert.equal((await adminRequest("reconcile", event._id)).code, 401);
  await Event.updateOne({ _id: event._id }, { $set: { "receipt.rawPayload": "{}" } });
  assert.equal((await adminRequest("reconcile", event._id)).code, 409);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
});
test("Admin deposit list contains details and pagination without private raw payloads or signatures", async () => {
  await invoke(payload());
  const result = await adminRequest("list");
  assert.equal(result.code, 200);
  assert.equal(result.body.deposits.length, 1);
  assert.equal(result.body.pagination.total, 1);
  assert.equal(result.body.deposits[0].customerName, customer.fullName);
  assert.equal(result.body.deposits[0].virtualAccountNumber, customer.virtualAccount.accountNumber);
  for (const key of ["payload", "receipt", "signature", "rawPayload", "password", "token"]) {
    assert.equal(JSON.stringify(result.body).includes(`"${key}"`), false);
  }
});
test("distinct concurrent deposits preserve every credit and immutable entry", async () => {
  const results = await Promise.all(Array.from({ length: 5 }, (_, index) =>
    invoke(payload({ transaction_id: `distinct-fixture-${index}`, amount: 100 }))));
  assert.ok(results.every(value => value.code === 200));
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  assert.equal(await Transaction.countDocuments(), 5);
  assert.equal(await Ledger.countDocuments(), 5);
});
test("non-deposit events and contradictory recipient accounts cannot credit a wallet", async () => {
  await invoke(payload({ transaction_type: "withdrawal" }));
  assert.equal((await invoke(payload({ receiver: { account_number: "9876543210" } }))).code, 400);
  assert.equal((await User.findById(customer._id)).walletBalance, 1000);
  assert.equal(await Ledger.countDocuments(), 0);
});
test("bank reference aliases cannot credit the same underlying deposit twice", async () => {
  await Promise.all([
    invoke(payload({ transaction_id: "alias-one", provider_reference: "same-bank-deposit" })),
    invoke(payload({ transaction_id: "alias-two", provider_reference: "same-bank-deposit" })),
  ]);
  assert.equal((await invoke(payload({ transaction_id: "alias-two",
    provider_reference: "same-bank-deposit" }))).code, 200);
  assert.equal((await User.findById(customer._id)).walletBalance, 1500);
  assert.equal(await Ledger.countDocuments(), 1);
  assert.equal(await Transaction.countDocuments(), 1);
});
