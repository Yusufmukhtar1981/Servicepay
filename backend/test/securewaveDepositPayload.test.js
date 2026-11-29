const test = require("node:test");
const assert = require("node:assert/strict");
const { extractWebhookData: parse } = require("../services/securewaveDepositPayload.service");
const payment = () => ({
  notification_status: "payment_successful", transaction_id: "fixture-provider-deposit",
  provider_reference: "fixture-bank-reference", amount: 10000, fees: 100,
  settlement_amount: 9900, currency: "NGN", transaction_type: "transfer",
  transaction_status: "success",
  sender: { name: "Fixture Sender", account_number: "1111111111" },
  receiver: { name: "Fixture Receiver", account_number: "0123456789" },
  customer: { customer_id: 123 },
});
test("official SecureWave payload selects receiver, never sender", () => {
  const result = parse(payment());
  assert.equal(result.accountNumber, "0123456789");
  assert.equal(result.amount, 10000);
  assert.equal(result.settlementAmount, 9900);
  assert.equal(result.providerCustomerId, "");
  assert.equal(result.notificationCustomerId, "123");
  assert.equal(result.providerReference, "fixture-bank-reference");
});
test("explicit supported envelopes preserve payment identity and status", () => {
  for (const payload of [{ data: payment() }, { transaction: payment() },
    { data: { transaction: payment() } }]) {
    assert.equal(parse(payload).transactionId, "fixture-provider-deposit");
    assert.equal(parse(payload).accountNumber, "0123456789");
  }
});
test("sender identity, arbitrary nested IDs, amounts and statuses are never searched", () => {
  const result = parse({ ...payment(), transaction_id: undefined, receiver: undefined,
    customer: { id: "unrelated-id", status: "active", amount: 2000000 } });
  assert.equal(result.transactionId, "");
  assert.equal(result.accountNumber, "");
  assert.equal(result.amount, 10000);
});
test("conflicting or malformed receiver numbers are rejected rather than guessed", () => {
  for (const patch of [{ account_number: "2222222222" },
    { receiver: { account_number: "account 0123456789" } },
    { receiver: { account_number: "123" } }]) {
    assert.throws(() => parse({ ...payment(), ...patch }), /destination/);
  }
});
test("amounts never accept rounding, coercion, exponent notation or partial currency", () => {
  for (const amount of [null, "", -1, "1.001", "1e3", true, "1,000", {}, "Infinity"]) {
    assert.throws(() => parse({ ...payment(), amount }), /amount/);
  }
  assert.equal(parse({ ...payment(), amount: "10.01", settlement_amount: 0 }).settlementAmount, 0);
  assert.equal(parse({ ...payment(), currency: undefined }).currency, "");
});
test("a transaction's explicit pending status is not replaced by envelope success", () => {
  assert.equal(parse({ event: "payment_successful",
    data: { ...payment(), transaction_status: "pending" } }).transactionStatus, "pending");
});
