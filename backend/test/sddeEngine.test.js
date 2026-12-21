const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const {
  SddeSettings,
  SddeInventory,
  SddePricingRule,
  SddeTransaction,
  SddeAuditLog,
} = require("../models/sdde.models");
const sdde = require("../services/sdde/sddeEngine.service");
const { signWebhookPayload, encryptSecret, decryptSecret, maskPhone } = require("../services/sdde/sddeCrypto");

test("SDDE crypto encrypts/decrypts credentials, masks SIM phones, and verifies HMAC webhook signatures", () => {
  const cipher = encryptSecret({ apiKey: "secret-123" });
  assert.ok(cipher.startsWith("v1:"));
  assert.equal(JSON.parse(decryptSecret(cipher)).apiKey, "secret-123");
  assert.equal(maskPhone("08031234567"), "0803****567");
});

test("SDDE core protections: idempotency, concurrent atomic inventory, timeout no-fallback, definitive fallback, late webhook, refund protection, kill switch", async (t) => {
  const settingsDoc = {
    _id: new mongoose.Types.ObjectId(),
    key: "DEFAULT",
    mode: "SANDBOX",
    productionEnabled: false,
    liveRoutingEnabled: false,
    emergencyKillSwitch: false,
    emergencyKillSwitchReason: "",
    resellerProductionEnabled: false,
    simHostingExecutionEnabled: false,
    defaultTimeoutMs: 5000,
    providers: {
      SERVICEPAY_DIRECT_DATA: { enabled: false, sandboxEnabled: true, productionVerified: false },
      TELECOM_ABODE: { enabled: true, sandboxEnabled: true, productionVerified: true },
      VTUGATE: { enabled: true, sandboxEnabled: true, productionVerified: true },
      SIM_HOSTING: { enabled: false, sandboxEnabled: false, productionVerified: false },
      DIRECT_TELCO_API: { enabled: false, sandboxEnabled: false, productionVerified: false },
      WHOLESALE_SUPPLIER: { enabled: false, sandboxEnabled: false, productionVerified: false },
    },
    networkRouting: {
      MTN: {
        primaryProvider: "SERVICEPAY_DIRECT_DATA",
        secondaryProvider: "TELECOM_ABODE",
        strategy: "PRIMARY_SECONDARY",
        autoFallbackOnDefinitiveFailure: true,
        enabled: true,
      },
    },
    async save() { return this; },
    toObject() { return { ...this }; },
  };

  const invStore = [
    {
      _id: new mongoose.Types.ObjectId(),
      mode: "SANDBOX",
      network: "MTN",
      category: "SME",
      supplierName: "Sandbox Wholesale",
      unit: "GB",
      totalQuantity: 1,
      availableQuantity: 1,
      reservedQuantity: 0,
      consumedQuantity: 0,
      lowStockThreshold: 0.5,
      expiresAt: null,
      status: "ACTIVE",
    },
  ];
  const txStore = [];

  const orig = {
    settingsFindOne: SddeSettings.findOne,
    invFindOneAndUpdate: SddeInventory.findOneAndUpdate,
    invUpdateOne: SddeInventory.updateOne,
    pricingFindOne: SddePricingRule.findOne,
    txFindOne: SddeTransaction.findOne,
    txFindById: SddeTransaction.findById,
    txFindOneAndUpdate: SddeTransaction.findOneAndUpdate,
    txCreate: SddeTransaction.create,
    auditCreate: SddeAuditLog.create,
  };
  t.after(() => {
    SddeSettings.findOne = orig.settingsFindOne;
    SddeInventory.findOneAndUpdate = orig.invFindOneAndUpdate;
    SddeInventory.updateOne = orig.invUpdateOne;
    SddePricingRule.findOne = orig.pricingFindOne;
    SddeTransaction.findOne = orig.txFindOne;
    SddeTransaction.findById = orig.txFindById;
    SddeTransaction.findOneAndUpdate = orig.txFindOneAndUpdate;
    SddeTransaction.create = orig.txCreate;
    SddeAuditLog.create = orig.auditCreate;
  });

  const makeQ = (val) => ({
    async lean() { return val; },
    then(r, j) { return Promise.resolve(val).then(r, j); },
  });

  SddeSettings.findOne = () => makeQ(settingsDoc);
  SddePricingRule.findOne = () => makeQ(null);
  SddeAuditLog.create = async (e) => e;

  // Atomic inventory mock
  SddeInventory.findOneAndUpdate = async (q, update) => {
    const item = invStore.find((i) => {
      if (q._id && String(i._id) !== String(q._id)) return false;
      if (q.network && i.network !== q.network) return false;
      if (q.availableQuantity?.$gte !== undefined && i.availableQuantity < q.availableQuantity.$gte) return false;
      if (q.reservedQuantity?.$gte !== undefined && i.reservedQuantity < q.reservedQuantity.$gte) return false;
      return true;
    });
    if (!item) return null;
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) item[k] = Number(((item[k] || 0) + v).toFixed(4));
    }
    return { ...item };
  };
  SddeInventory.updateOne = async (q, u) => {
    const item = invStore.find((i) => String(i._id) === String(q._id));
    if (item && u.$set) Object.assign(item, u.$set);
  };

  const attachTxMethods = (doc) => {
    doc.save = async function () { return this; };
    doc.toObject = function () { return { ...this }; };
    return doc;
  };
  SddeTransaction.findOne = (q) => {
    const found = txStore.find((x) => (q.idempotencyKey && x.idempotencyKey === q.idempotencyKey) || (q.reference && x.reference === q.reference));
    return makeQ(found || null);
  };
  SddeTransaction.findById = (id) => makeQ(txStore.find((x) => String(x._id) === String(id)) || null);
  SddeTransaction.findOneAndUpdate = async (q, u) => {
    const found = txStore.find((x) => String(x._id) === String(q._id));
    if (!found) return null;
    if (q.refundReference === "" && found.refundReference) return null;
    if (q.status?.$nin?.includes(found.status)) return null;
    Object.assign(found, u.$set);
    return attachTxMethods(found);
  };
  SddeTransaction.create = async (doc) => {
    const saved = attachTxMethods({ _id: new mongoose.Types.ObjectId(), webhookEventsProcessed: [], refundReference: "", ...doc });
    txStore.push(saved);
    return saved;
  };

  const hoUser = { _id: new mongoose.Types.ObjectId(), role: "HEAD_OFFICE", fullName: "Head Office" };

  // 1. Production mode blocked by default
  await assert.rejects(
    () => sdde.executeDataTransaction({ user: hoUser, body: { mode: "PRODUCTION", network: "MTN", recipientPhone: "08030001111" } }),
    (err) => err.status === 503 && err.code === "SDDE_PRODUCTION_DISABLED"
  );

  // 2. Concurrent atomic inventory reservation: 1 GB available, two 1 GB requests -> ONLY ONE succeeds!
  const [r1, r2] = await Promise.allSettled([
    sdde.executeDataTransaction({
      user: hoUser,
      body: { network: "MTN", volumeMb: 1024, recipientPhone: "08030001111", idempotencyKey: "key-1", simulatedOutcome: "SUCCESS" },
    }),
    sdde.executeDataTransaction({
      user: hoUser,
      body: { network: "MTN", volumeMb: 1024, recipientPhone: "08030002222", idempotencyKey: "key-2", simulatedOutcome: "SUCCESS" },
    }),
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
  const rejected = [r1, r2].filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "INSUFFICIENT_INVENTORY");
  assert.equal(invStore[0].availableQuantity, 0);
  assert.equal(invStore[0].consumedQuantity, 1);

  // 3. Duplicate transaction prevention via idempotency key
  const dup = await sdde.executeDataTransaction({
    user: hoUser,
    body: { network: "MTN", volumeMb: 1024, recipientPhone: "08030001111", idempotencyKey: "key-1" },
  });
  assert.equal(dup.deduplicated, true);

  // Replenish sandbox inventory for routing & webhook tests
  invStore[0].availableQuantity = 5;
  invStore[0].status = "ACTIVE";

  // 4. Provider TIMEOUT -> NO automatic fallback, sets reconciliationRequired=true, inventory stays reserved
  const tmo = await sdde.executeDataTransaction({
    user: hoUser,
    body: {
      network: "MTN",
      volumeMb: 1024,
      recipientPhone: "08030003333",
      idempotencyKey: "key-tmo",
      simulatedProviderOutcomes: ["TIMEOUT", "SUCCESS"],
    },
  });
  assert.equal(tmo.transaction.status, "AMBIGUOUS_TIMEOUT");
  assert.deepEqual(tmo.transaction.attemptedProviders, ["SERVICEPAY_DIRECT_DATA"]); // Did NOT fallback!
  assert.equal(tmo.transaction.reconciliationRequired, true);

  // 5. Definitive failure -> safe automatic fallback to secondary provider (TELECOM_ABODE)
  const fb = await sdde.executeDataTransaction({
    user: hoUser,
    body: {
      network: "MTN",
      volumeMb: 1024,
      recipientPhone: "08030004444",
      idempotencyKey: "key-fb",
      simulatedProviderOutcomes: ["DEFINITIVE_FAILURE", "SUCCESS"],
    },
  });
  assert.equal(fb.transaction.status, "SUCCESS");
  assert.deepEqual(fb.transaction.attemptedProviders, ["SERVICEPAY_DIRECT_DATA", "TELECOM_ABODE"]);
  assert.equal(fb.transaction.providerUsed, "TELECOM_ABODE");

  // 6. Manual refund idempotency & unresolved reconciliation flag on timed-out transaction
  const ref1 = await sdde.manualRefundTransaction({ params: { id: String(tmo.transaction._id) }, body: { reason: "Customer escalated timeout" }, user: hoUser });
  assert.equal(ref1.alreadyRefunded, false);
  assert.equal(ref1.transaction.status, "REFUNDED");
  assert.equal(ref1.transaction.reconciliationRequired, true);
  const ref2 = await sdde.manualRefundTransaction({ params: { id: String(tmo.transaction._id) }, body: { reason: "Duplicate click" }, user: hoUser });
  assert.equal(ref2.alreadyRefunded, true);

  // 7. Late provider SUCCESS webhook after refund + duplicate webhook replay protection
  const secret = "test-webhook-secret";
  const rawBody = JSON.stringify({ eventId: "evt-late-1", reference: tmo.transaction.reference, status: "SUCCESS" });
  const { signature } = signWebhookPayload(rawBody, secret);
  const wh1 = await sdde.processProviderWebhook({ rawBody, signatureHeader: signature, secret, providerName: "SERVICEPAY_DIRECT_DATA" });
  assert.equal(wh1.duplicateEvent, false);
  assert.equal(wh1.transaction.status, "REFUNDED"); // Must NOT silently overwrite REFUNDED!
  assert.equal(wh1.transaction.lateFulfillmentFlag, true);
  assert.equal(wh1.transaction.reconciliationRequired, true);

  const wh2 = await sdde.processProviderWebhook({ rawBody, signatureHeader: signature, secret, providerName: "SERVICEPAY_DIRECT_DATA" });
  assert.equal(wh2.duplicateEvent, true);

  // Invalid webhook signature rejected with 401
  await assert.rejects(
    () => sdde.processProviderWebhook({ rawBody, signatureHeader: "t=1,v1=bad", secret, providerName: "SERVICEPAY_DIRECT_DATA" }),
    (err) => err.status === 401
  );

  // 8. Emergency Kill Switch blocks all execution immediately
  settingsDoc.emergencyKillSwitch = true;
  settingsDoc.emergencyKillSwitchReason = "Emergency maintenance";
  await assert.rejects(
    () => sdde.executeDataTransaction({ user: hoUser, body: { network: "MTN", recipientPhone: "08030005555" } }),
    (err) => err.status === 503 && err.code === "SDDE_KILL_SWITCH_ACTIVE"
  );
});
