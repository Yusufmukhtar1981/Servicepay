// Payment identities must come from the payment/receiver, never recursive
// searches through sender details or unrelated nested objects.
const text = value => value == null ? "" : String(value).trim();
const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const first = (source, keys) => keys.map(key => source[key]).find(value => text(value) !== "");
const fail = message => Object.assign(new Error(message), { statusCode: 400 });
function money(value, label, optional = false) {
  if (optional && (value == null || value === "")) return null;
  const source = text(value);
  if (!/^\d+(?:\.\d{1,2})?$/.test(source)) throw fail(`Invalid deposit ${label}.`);
  const amount = Number(source);
  if (!Number.isSafeInteger(Math.round(amount * 100))) throw fail(`Invalid deposit ${label}.`);
  return amount;
}
function extractWebhookData(payload) {
  const root = object(payload);
  const referenceKeys = ["transaction_id", "transactionId", "bank_transaction_id", "reference"];
  const candidates = [root, object(root.data), object(root.transaction), object(object(root.data).transaction)];
  const payment = candidates.find(value => text(first(value, referenceKeys))) || root;
  const transactionId = text(first(payment, referenceKeys));
  if (transactionId.length > 200) throw fail("Invalid deposit reference.");
  const providerReference = text(first(payment, ["provider_reference", "providerReference"]));
  if (providerReference.length > 200) throw fail("Invalid bank reference.");
  const receiver = object(payment.receiver);
  const virtual = object(payment.virtual_account || payment.virtualAccount);
  const accounts = [
    first(receiver, ["account_number", "accountNumber"]),
    first(virtual, ["account_number", "accountNumber"]),
    first(payment, ["virtual_account_number", "virtualAccountNumber",
      "destination_account_number", "destinationAccountNumber",
      "beneficiary_account_number", "beneficiaryAccountNumber",
      "recipient_account_number", "recipientAccountNumber", "account_number", "accountNumber"]),
  ].filter(value => text(value) !== "").map(value => text(value));
  if (accounts.some(value => !/^\d{10}$/.test(value))) throw fail("Invalid deposit destination account.");
  if (new Set(accounts).size > 1) throw fail("Conflicting deposit destination accounts.");
  const customer = object(payment.customer);
  // In the official example customer.name is the sender, not the receiver.
  // Never compare that party's customer ID with the virtual-account owner.
  const providerCustomerId = text(first(payment, ["provider_customer_id", "providerCustomerId"]));
  const amount = money(first(payment, ["amount", "paid_amount", "paidAmount",
    "transaction_amount", "transactionAmount"]), "amount");
  const fees = money(first(payment, ["fees", "fee"]), "fees", true);
  const settlement = money(first(payment, ["settlement_amount", "settlementAmount"]), "settlement", true);
  return {
    transactionId, providerReference,
    notificationCustomerId: text(first(customer, ["customer_id", "customerId"])),
    accountNumber: accounts[0] || "", providerCustomerId,
    amount, fees: fees ?? 0, settlementAmount: settlement ?? amount,
    notificationStatus: text(first(payment, ["notification_status", "notificationStatus", "event"]) ??
      first(root, ["notification_status", "notificationStatus", "event"])).toLowerCase(),
    transactionStatus: text(first(payment, ["transaction_status", "transactionStatus",
      "payment_status", "paymentStatus", "status"])).toLowerCase(),
    transactionType: text(first(payment, ["transaction_type", "transactionType", "type", "channel"])).toLowerCase(),
    currency: text(payment.currency).toUpperCase(),
  };
}
module.exports = { extractWebhookData };
