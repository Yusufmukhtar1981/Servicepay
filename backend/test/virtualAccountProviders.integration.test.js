"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const User = require("../models/user.model");
const KycProfile = require("../models/kycProfile.model");
const Transaction = require("../models/transaction.model");
const LedgerEntry = require("../models/ledgerEntry.model");
const AdminAuditLog = require("../models/adminAuditLog.model");
const AppSettings = require("../models/appSettings.model");
const VirtualAccountWebhookEvent = require("../models/virtualAccountWebhookEvent.model");

const securewaveService = require("../services/securewave.service");
const securewaveController = require("../controllers/securewave.controller");
const webhookRoutes = require("../routes/virtualAccountWebhooks.routes");
const adminVaController = require("../controllers/virtualAccountProvidersAdmin.controller");
const vaConfig = require("../services/virtualAccountProviders/config.service");
const providersModule = require("../services/virtualAccountProviders");

const TEST_FINCRA_WEBHOOK_SECRET = "test_fincra_webhook_secret_only";
const TEST_PAYSTACK_SECRET = "sk_test_paystack_mock_secret_only";

function signHmac512(rawBody, secret) {
  return crypto.createHmac("sha512", secret).update(rawBody).digest("hex");
}

function makeMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

async function createCustomer({
  email,
  phone,
  kycVerified = true,
  virtualAccount = undefined,
  walletBalance = 1000,
}) {
  const user = await User.create({
    fullName: "Amina Musa",
    email,
    phone,
    password: "HashedPassword123!",
    role: "CUSTOMER",
    status: "ACTIVE",
    kycVerified,
    walletBalance,
    ...(virtualAccount ? { virtualAccount } : {}),
  });
  if (kycVerified) {
    await KycProfile.create({
      user: user._id,
      status: "VERIFIED",
      bvnVerified: true,
      bvnLast4: "4321",
    });
  }
  return user;
}

let mongo;
let mockProviderServer;
let mockProviderBaseUrl;
let mockHandlers = {};
let webhookServer;
let webhookBaseUrl;
let originalSecurewaveGenerate;
let originalSecurewaveBanks;

test.before(async () => {
  assert.ok(
    !["MONGODB_URI", "MONGO_URI", "MONGO_URL", "DATABASE_URL"].some((k) => process.env[k]),
    "Never use ambient database credentials for this test."
  );
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ["--nounixsocket"] }],
  });
  await mongoose.connect(mongo.getUri());

  originalSecurewaveGenerate = securewaveService.generateVirtualAccount;
  originalSecurewaveBanks = securewaveService.getBanks;

  // Local mock HTTP server simulating Fincra & Paystack APIs (no live credentials or external calls!)
  mockProviderServer = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", async () => {
      const urlObj = new URL(req.url, "http://127.0.0.1");
      const key = `${req.method} ${urlObj.pathname}`;
      const handler = mockHandlers[key] || mockHandlers[req.method + " *"];
      if (!handler) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: false, message: `No mock handler for ${key}` }));
        return;
      }
      try {
        const body = raw ? JSON.parse(raw) : {};
        const result = await handler({ req, urlObj, body, headers: req.headers });
        if (result === "HANG_FOREVER") {
          // Intentionally do not respond until socket closes (simulates timeout)
          return;
        }
        res.writeHead(result.status || 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body ?? {}));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: err.message }));
      }
    });
  });

  await new Promise((resolve) => mockProviderServer.listen(0, "127.0.0.1", resolve));
  const mockAddr = mockProviderServer.address();
  mockProviderBaseUrl = `http://127.0.0.1:${mockAddr.port}`;

  // Express app with exact rawBody capture like index.js for webhook signature tests
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        if (buf && buf.length) req.rawBody = Buffer.from(buf);
      },
    })
  );
  app.use("/api/virtual-accounts/webhook", webhookRoutes);
  webhookServer = http.createServer(app);
  await new Promise((resolve) => webhookServer.listen(0, "127.0.0.1", resolve));
  webhookBaseUrl = `http://127.0.0.1:${webhookServer.address().port}`;

  process.env.FINCRA_BASE_URL = mockProviderBaseUrl;
  process.env.FINCRA_API_KEY = "test_fincra_api_key_only";
  process.env.FINCRA_WEBHOOK_SECRET = TEST_FINCRA_WEBHOOK_SECRET;
  process.env.FINCRA_VA_CHANNEL = "wema";
  process.env.FINCRA_VA_APPROVED = "true";

  process.env.PAYSTACK_BASE_URL = mockProviderBaseUrl;
  process.env.PAYSTACK_SECRET_KEY = TEST_PAYSTACK_SECRET;
  process.env.PAYSTACK_PREFERRED_BANK = "wema-bank";
  process.env.PAYSTACK_DVA_APPROVED = "true";
});

test.after(async () => {
  securewaveService.generateVirtualAccount = originalSecurewaveGenerate;
  securewaveService.getBanks = originalSecurewaveBanks;
  if (mockProviderServer) await new Promise((r) => mockProviderServer.close(r));
  if (webhookServer) await new Promise((r) => webhookServer.close(r));
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

test.beforeEach(async () => {
  mockHandlers = {};
  vaConfig.resetRuntimeHealth();
  await Promise.all([
    User.deleteMany({}),
    KycProfile.deleteMany({}),
    Transaction.deleteMany({}),
    mongoose.connection.db.collection("ledgerentries").deleteMany({}),
    mongoose.connection.db.collection("adminauditlogs").deleteMany({}),
    VirtualAccountWebhookEvent.deleteMany({}),
    AppSettings.deleteMany({}),
  ]);
});

test("1. Preserves existing SecureWaveNG virtual accounts without calling any provider", async () => {
  let swCalls = 0;
  securewaveService.generateVirtualAccount = async () => {
    swCalls++;
    throw new Error("Should not be called");
  };

  const customer = await createCustomer({
    email: "existing.sw@example.com",
    phone: "08011112222",
    virtualAccount: {
      provider: "SECUREWAVENG",
      accountNumber: "9012345678",
      accountName: "Amina Musa",
      bankName: "9PSB",
      bankCode: "120001",
      customerReference: "SW_EXISTING_001",
      status: "ACTIVE",
    },
  });

  const res = makeMockRes();
  await securewaveController.generateVirtualAccount({ user: { _id: customer._id }, body: {} }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.provider, "SECUREWAVENG");
  assert.equal(res.body.data.accountNumber, "9012345678");
  assert.equal(res.body.data.accountReference, "SW_EXISTING_001");
  assert.equal(swCalls, 0);
});

test("2. Primary SecureWaveNG virtual account creation succeeds and stores all required fields", async () => {
  securewaveService.generateVirtualAccount = async () => ({
    success: true,
    data: {
      account_number: "9012345679",
      account_name: "Amina Musa",
      bank_name: "9PSB",
      bank_code: "120001",
      customer_reference: "SW_REF_100",
      customer_id: "SW_CUST_100",
    },
  });

  const customer = await createCustomer({
    email: "primary.sw@example.com",
    phone: "08011112223",
  });

  const res = makeMockRes();
  await securewaveController.generateVirtualAccount({ user: { _id: customer._id }, body: {} }, res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.provider, "SECUREWAVENG");
  assert.equal(res.body.data.accountNumber, "9012345679");
  assert.equal(res.body.data.bankName, "9PSB");
  assert.equal(res.body.data.accountReference, "SW_REF_100");
  assert.equal(res.body.data.status, "ACTIVE");

  const saved = await User.findById(customer._id).lean();
  assert.equal(saved.virtualAccount.provider, "SECUREWAVENG");
  assert.equal(saved.virtualAccount.accountReference, "SW_REF_100");
});

test("3. Safe fallback: SecureWaveNG IP_NOT_WHITELISTED (404) falls back to Fincra (Backup 1)", async () => {
  const admin = await User.create({
    fullName: "Head Office Admin",
    email: "ho.admin@example.com",
    phone: "08099990001",
    password: "HashedPassword123!",
    role: "HEAD_OFFICE",
    status: "ACTIVE",
  });

  await vaConfig.updateVirtualAccountProviderConfig({
    actor: admin,
    providers: {
      SECUREWAVENG: { enabled: true },
      FINCRA: { enabled: true },
      PAYSTACK: { enabled: true },
    },
    priorityOrder: ["SECUREWAVENG", "FINCRA", "PAYSTACK"],
  });

  securewaveService.generateVirtualAccount = async () => {
    const err = new Error("This IP address 74.220.48.181 is not whitelisted.");
    err.statusCode = 404;
    err.providerResponse = { status: false, message: err.message };
    throw err;
  };

  let fincraReceivedBvn = null;
  mockHandlers["POST /profile/virtual-accounts/requests"] = ({ body, headers }) => {
    assert.equal(headers["api-key"], "test_fincra_api_key_only");
    fincraReceivedBvn = body.KYCInformation?.bvn;
    return {
      status: 201,
      body: {
        success: true,
        data: {
          _id: "fc_va_001",
          merchantReference: body.merchantReference,
          accountInformation: {
            accountNumber: "8012345670",
            accountName: "Amina Musa",
            bankName: "Wema Bank",
            bankCode: "035",
          },
        },
      },
    };
  };

  const customer = await createCustomer({
    email: "fallback.fincra@example.com",
    phone: "08011112224",
    kycVerified: true,
  });

  const res = makeMockRes();
  await securewaveController.generateVirtualAccount(
    { user: { _id: customer._id }, body: { bvn: "22123456789" } },
    res
  );

  assert.equal(res.statusCode, 201);
  assert.equal(fincraReceivedBvn, "22123456789");
  assert.equal(res.body.data.provider, "FINCRA");
  assert.equal(res.body.data.accountNumber, "8012345670");
  assert.equal(res.body.data.bankName, "Wema Bank");
  assert.ok(res.body.data.accountReference.startsWith("SPVA_"));
});

test("4. Safe fallback to Paystack (Backup 2) when SecureWaveNG and Fincra reject before creation, respecting consent & validation", async () => {
  const admin = await User.create({
    fullName: "Head Office Admin",
    email: "ho.admin2@example.com",
    phone: "08099990002",
    password: "HashedPassword123!",
    role: "HEAD_OFFICE",
    status: "ACTIVE",
  });

  await vaConfig.updateVirtualAccountProviderConfig({
    actor: admin,
    providers: {
      SECUREWAVENG: { enabled: true },
      FINCRA: { enabled: true },
      PAYSTACK: { enabled: true },
    },
    priorityOrder: ["SECUREWAVENG", "FINCRA", "PAYSTACK"],
  });

  securewaveService.generateVirtualAccount = async () => {
    const err = new Error("This IP address 74.220.48.181 is not whitelisted.");
    err.statusCode = 404;
    err.providerResponse = { status: false, message: err.message };
    throw err;
  };

  // Fincra will reject because no BVN was provided (compliance guard!)
  // Paystack will succeed because customer is KYC verified, consentAccepted=true, and Paystack identified=true
  mockHandlers["GET /customer/fallback.paystack%40example.com"] = ({ headers }) => {
    assert.equal(headers.authorization, `Bearer ${TEST_PAYSTACK_SECRET}`);
    return {
      status: 200,
      body: {
        status: true,
        data: {
          id: 9001,
          customer_code: "CUS_ps_validated_01",
          email: "fallback.paystack@example.com",
          identified: true,
          dedicated_account: null,
        },
      },
    };
  };

  mockHandlers["POST /dedicated_account"] = ({ body }) => {
    assert.equal(body.customer, "CUS_ps_validated_01");
    return {
      status: 200,
      body: {
        status: true,
        data: {
          id: 551122,
          account_number: "7012345671",
          account_name: "AMINA MUSA",
          bank: { name: "Wema Bank", slug: "wema-bank", id: 20 },
          customer: { customer_code: "CUS_ps_validated_01" },
        },
      },
    };
  };

  const customer = await createCustomer({
    email: "fallback.paystack@example.com",
    phone: "08011112225",
    kycVerified: true,
  });

  // First without consent: Paystack compliance guard must reject (no KYC/consent bypass!)
  const noConsentRes = makeMockRes();
  await securewaveController.generateVirtualAccount(
    { user: { _id: customer._id }, body: { consentAccepted: false } },
    noConsentRes
  );
  assert.equal(noConsentRes.statusCode, 503);

  // Now with explicit customer consent: falls through SecureWaveNG -> Fincra (missing BVN) -> Paystack (succeeds!)
  const res = makeMockRes();
  await securewaveController.generateVirtualAccount(
    { user: { _id: customer._id }, body: { consentAccepted: true } },
    res
  );

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.provider, "PAYSTACK");
  assert.equal(res.body.data.accountNumber, "7012345671");
  assert.equal(res.body.data.bankName, "Wema Bank");
  assert.equal(res.body.data.accountReference, "paystack_dva_551122");
});

test("5. Timeout protection: SecureWaveNG timeout does NOT fall back blindly to Fincra/Paystack", async () => {
  const admin = await User.create({
    fullName: "Head Office Admin",
    email: "ho.admin3@example.com",
    phone: "08099990003",
    password: "HashedPassword123!",
    role: "HEAD_OFFICE",
    status: "ACTIVE",
  });

  await vaConfig.updateVirtualAccountProviderConfig({
    actor: admin,
    providers: {
      SECUREWAVENG: { enabled: true },
      FINCRA: { enabled: true },
      PAYSTACK: { enabled: true },
    },
    priorityOrder: ["SECUREWAVENG", "FINCRA", "PAYSTACK"],
  });

  securewaveService.generateVirtualAccount = async () => {
    const err = new Error("SecureWaveNG request timed out.");
    err.statusCode = 504;
    err.code = "ECONNABORTED";
    throw err;
  };

  let fincraCalled = false;
  mockHandlers["POST /profile/virtual-accounts/requests"] = () => {
    fincraCalled = true;
    return { status: 201, body: {} };
  };

  const customer = await createCustomer({
    email: "timeout.sw@example.com",
    phone: "08011112226",
    kycVerified: true,
  });

  const res = makeMockRes();
  await securewaveController.generateVirtualAccount(
    { user: { _id: customer._id }, body: { bvn: "22123456789", consentAccepted: true } },
    res
  );

  assert.equal(res.statusCode, 503);
  assert.equal(fincraCalled, false, "Backup provider must NEVER be called after unverified primary timeout");
  const saved = await User.findById(customer._id).lean();
  assert.equal(saved.virtualAccount.status, "PENDING");
  assert.equal(saved.virtualAccount.failureReason, "PROVIDER_OUTCOME_UNCONFIRMED");
});

test("6. Timeout status check on Fincra recovers existing account without duplicating on Paystack", async () => {
  const admin = await User.create({
    fullName: "Head Office Admin",
    email: "ho.admin4@example.com",
    phone: "08099990004",
    password: "HashedPassword123!",
    role: "HEAD_OFFICE",
    status: "ACTIVE",
  });

  await vaConfig.updateVirtualAccountProviderConfig({
    actor: admin,
    providers: {
      SECUREWAVENG: { enabled: false },
      FINCRA: { enabled: true },
      PAYSTACK: { enabled: true },
    },
    priorityOrder: ["FINCRA", "PAYSTACK", "SECUREWAVENG"],
  });

  let createdRef = null;
  let paystackCalled = false;

  // Simulate Fincra returning 504 timeout on POST, while the account actually got created
  mockHandlers["POST /profile/virtual-accounts/requests"] = ({ body }) => {
    createdRef = body.merchantReference;
    return { status: 504, body: { message: "Gateway timed out" } };
  };

  // Status check confirms the account exists on Fincra!
  mockHandlers["GET /profile/virtual-accounts"] = ({ urlObj }) => {
    const ref = urlObj.searchParams.get("merchantReference");
    assert.equal(ref, createdRef);
    return {
      status: 200,
      body: {
        success: true,
        data: {
          results: [
            {
              _id: "fc_va_recovered",
              merchantReference: ref,
              status: "approved",
              accountInformation: {
                accountNumber: "8099887766",
                accountName: "Amina Musa",
                bankName: "Wema Bank",
                bankCode: "035",
              },
            },
          ],
        },
      },
    };
  };

  mockHandlers["POST /dedicated_account"] = () => {
    paystackCalled = true;
    return { status: 200, body: {} };
  };

  const customer = await createCustomer({
    email: "timeout.fincra@example.com",
    phone: "08011112227",
    kycVerified: true,
  });

  const res = makeMockRes();
  await securewaveController.generateVirtualAccount(
    { user: { _id: customer._id }, body: { bvn: "22123456789", consentAccepted: true } },
    res
  );

  assert.equal(res.statusCode, 201);
  assert.equal(paystackCalled, false, "Paystack must not be called when Fincra status lookup finds the account");
  assert.equal(res.body.data.provider, "FINCRA");
  assert.equal(res.body.data.accountNumber, "8099887766");
});

test("7. Fincra webhook: signature check, verification API gate, accurate credit, duplicate webhook & duplicate reference idempotency", async () => {
  const customer = await createCustomer({
    email: "fincra.deposit@example.com",
    phone: "08011112228",
    walletBalance: 1500.25,
    virtualAccount: {
      provider: "FINCRA",
      accountNumber: "8022334455",
      accountName: "Amina Musa",
      bankName: "Wema Bank",
      providerAccountId: "fc_va_dep_01",
      accountReference: "SPVA_DEP_01",
      status: "ACTIVE",
    },
  });

  const webhookPayload = {
    event: "collection.successful",
    data: {
      reference: "FC_COL_REF_9001",
      sessionId: "sess_001",
      status: "successful",
      destinationCurrency: "NGN",
      amountReceived: 5250.5,
      virtualAccount: "fc_va_dep_01",
    },
  };
  const rawBody = JSON.stringify(webhookPayload);

  // 7a. Invalid signature -> 401
  const badSigResp = await fetch(`${webhookBaseUrl}/api/virtual-accounts/webhook/fincra`, {
    method: "POST",
    headers: { "Content-Type": "application/json", signature: "deadbeef" },
    body: rawBody,
  });
  assert.equal(badSigResp.status, 401);

  // 7b. Valid signature, but Fincra Verification API says status=pending -> MUST NOT CREDIT!
  mockHandlers["GET /collections/reference/FC_COL_REF_9001"] = () => ({
    status: 200,
    body: {
      success: true,
      data: {
        reference: "FC_COL_REF_9001",
        status: "pending",
        destinationCurrency: "NGN",
        amountReceived: 5250.5,
        virtualAccount: { _id: "fc_va_dep_01", accountNumber: "8022334455" },
      },
    },
  });

  const validSig = signHmac512(rawBody, TEST_FINCRA_WEBHOOK_SECRET);
  const unverifiedResp = await fetch(`${webhookBaseUrl}/api/virtual-accounts/webhook/fincra`, {
    method: "POST",
    headers: { "Content-Type": "application/json", signature: validSig },
    body: rawBody,
  });
  assert.equal(unverifiedResp.status, 422);
  let reloaded = await User.findById(customer._id).lean();
  assert.equal(reloaded.walletBalance, 1500.25, "Wallet must NEVER be credited when provider verification API does not confirm");

  // 7c. Verification API confirms successful -> credits wallet accurately!
  mockHandlers["GET /collections/reference/FC_COL_REF_9001"] = () => ({
    status: 200,
    body: {
      success: true,
      data: {
        reference: "FC_COL_REF_9001",
        status: "successful",
        destinationCurrency: "NGN",
        amountReceived: 5250.5,
        fee: 50,
        virtualAccount: { _id: "fc_va_dep_01", accountNumber: "8022334455" },
      },
    },
  });

  const okResp = await fetch(`${webhookBaseUrl}/api/virtual-accounts/webhook/fincra`, {
    method: "POST",
    headers: { "Content-Type": "application/json", signature: validSig },
    body: rawBody,
  });
  assert.equal(okResp.status, 200);
  const okJson = await okResp.json();
  assert.equal(okJson.credited, true);

  reloaded = await User.findById(customer._id).lean();
  assert.equal(reloaded.walletBalance, 6750.75);

  // 7d. Duplicate webhook delivery (exact same payload) -> idempotent, NO double credit!
  const dupResp = await fetch(`${webhookBaseUrl}/api/virtual-accounts/webhook/fincra`, {
    method: "POST",
    headers: { "Content-Type": "application/json", signature: validSig },
    body: rawBody,
  });
  assert.equal(dupResp.status, 200);
  const dupJson = await dupResp.json();
  assert.equal(dupJson.credited, false);

  // 7e. Duplicate payment reference with DIFFERENT sessionId/eventKey -> idempotent, NO double credit!
  const dupRefPayload = JSON.stringify({
    ...webhookPayload,
    data: { ...webhookPayload.data, sessionId: "sess_002_different_event" },
  });
  const dupRefResp = await fetch(`${webhookBaseUrl}/api/virtual-accounts/webhook/fincra`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      signature: signHmac512(dupRefPayload, TEST_FINCRA_WEBHOOK_SECRET),
    },
    body: dupRefPayload,
  });
  assert.equal(dupRefResp.status, 200);
  const dupRefJson = await dupRefResp.json();
  assert.equal(dupRefJson.credited, false);

  reloaded = await User.findById(customer._id).lean();
  assert.equal(reloaded.walletBalance, 6750.75);
  assert.equal(await Transaction.countDocuments({ customerId: customer._id }), 1);
  assert.equal(await LedgerEntry.countDocuments({ user: customer._id }), 1);
});

test("8. Paystack webhook: signature check, Verify API gate, kobo->NGN accuracy, duplicate idempotency", async () => {
  const customer = await createCustomer({
    email: "paystack.deposit@example.com",
    phone: "08011112229",
    walletBalance: 500,
    virtualAccount: {
      provider: "PAYSTACK",
      accountNumber: "7022334455",
      accountName: "AMINA MUSA",
      bankName: "Wema Bank",
      providerAccountId: "778899",
      providerCustomerId: "CUS_ps_02",
      accountReference: "paystack_dva_778899",
      status: "ACTIVE",
    },
  });

  const payload = {
    event: "charge.success",
    data: {
      id: 445566,
      reference: "PS_DVA_REF_8001",
      channel: "dedicated_nuban",
      amount: 250050, // 2500.50 NGN in kobo
      currency: "NGN",
    },
  };
  const rawBody = JSON.stringify(payload);
  const validSig = signHmac512(rawBody, TEST_PAYSTACK_SECRET);

  // 8a. Invalid signature -> 401
  const badSig = await fetch(`${webhookBaseUrl}/api/virtual-accounts/webhook/paystack`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-paystack-signature": "bad" },
    body: rawBody,
  });
  assert.equal(badSig.status, 401);

  // 8b. Verify Transaction API confirms success -> credits 2500.50 NGN accurately
  mockHandlers["GET /transaction/verify/PS_DVA_REF_8001"] = () => ({
    status: 200,
    body: {
      status: true,
      data: {
        reference: "PS_DVA_REF_8001",
        status: "success",
        currency: "NGN",
        channel: "dedicated_nuban",
        amount: 250050,
        fees: 3750,
        authorization: { receiver_bank_account_number: "7022334455" },
        customer: { customer_code: "CUS_ps_02" },
      },
    },
  });

  const okResp = await fetch(`${webhookBaseUrl}/api/virtual-accounts/webhook/paystack`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-paystack-signature": validSig },
    body: rawBody,
  });
  assert.equal(okResp.status, 200);
  const okJson = await okResp.json();
  assert.equal(okJson.credited, true);

  // 8c. Replay same payment reference with different event id -> no double credit
  const replayBody = JSON.stringify({
    ...payload,
    data: { ...payload.data, id: 999999 },
  });
  const replayResp = await fetch(`${webhookBaseUrl}/api/virtual-accounts/webhook/paystack`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-paystack-signature": signHmac512(replayBody, TEST_PAYSTACK_SECRET),
    },
    body: replayBody,
  });
  assert.equal(replayResp.status, 200);
  assert.equal((await replayResp.json()).credited, false);

  const reloaded = await User.findById(customer._id).lean();
  assert.equal(reloaded.walletBalance, 3000.5);
  assert.equal(await Transaction.countDocuments({ customerId: customer._id }), 1);
  assert.equal(await LedgerEntry.countDocuments({ user: customer._id }), 1);
});

test("9. Admin Dashboard controls: list, enable/disable, reorder priority, audit log, and health check", async () => {
  const admin = await User.create({
    fullName: "Head Office Director",
    email: "ho.director@example.com",
    phone: "08099990009",
    password: "HashedPassword123!",
    role: "HEAD_OFFICE",
    status: "ACTIVE",
  });

  // 9a. Default overview (Priority 1: SecureWaveNG, Priority 2: Paystack, Priority 3: Fincra postponed)
  const getRes = makeMockRes();
  await adminVaController.getVirtualAccountProviders({ user: admin }, getRes);
  assert.equal(getRes.statusCode, 200);
  assert.deepEqual(getRes.body.data.priorityOrder, ["SECUREWAVENG", "PAYSTACK", "FINCRA"]);
  assert.equal(getRes.body.data.providers[0].enabled, true);
  assert.equal(getRes.body.data.providers[1].enabled, false);
  assert.equal(getRes.body.data.providers[2].enabled, false);
  assert.equal(getRes.body.data.providers[2].postponed, true);
  assert.equal(getRes.body.data.providers[2].customerVisible, false);

  // 9b. Patch: enable Fincra & Paystack and reorder priority
  const patchRes = makeMockRes();
  await adminVaController.patchVirtualAccountProviders(
    {
      user: admin,
      body: {
        providers: { FINCRA: { enabled: true }, PAYSTACK: { enabled: true } },
        priorityOrder: ["FINCRA", "SECUREWAVENG", "PAYSTACK"],
        reason: "Enable Fincra backup during SecureWave IP whitelist maintenance",
      },
    },
    patchRes
  );
  assert.equal(patchRes.statusCode, 200);
  assert.deepEqual(patchRes.body.data.priorityOrder, ["FINCRA", "SECUREWAVENG", "PAYSTACK"]);
  assert.equal(patchRes.body.data.providers[0].provider, "FINCRA");
  assert.equal(patchRes.body.data.providers[0].enabled, true);

  const audit = await AdminAuditLog.findOne({
    "metadata.operation": "VIRTUAL_ACCOUNT_PROVIDER_CONFIG_UPDATED",
  }).lean();
  assert.ok(audit, "AdminAuditLog entry must be recorded for provider configuration updates");

  // 9c. Health check runs read-only probes for all providers without exposing secrets
  securewaveService.getBanks = async () => ({ success: true, data: [] });
  mockHandlers["GET /profile/virtual-accounts"] = () => ({ status: 200, body: { data: [] } });
  mockHandlers["GET /dedicated_account/available_providers"] = () => ({
    status: 200,
    body: { status: true, data: [] },
  });

  const healthRes = makeMockRes();
  await adminVaController.checkVirtualAccountProvidersHealth({ user: admin, body: {} }, healthRes);
  assert.equal(healthRes.statusCode, 200);
  const serialized = JSON.stringify(healthRes.body);
  assert.equal(serialized.includes(TEST_PAYSTACK_SECRET), false, "Secrets must never appear in health output");
  assert.equal(serialized.includes("test_fincra_api_key_only"), false, "Secrets must never appear in health output");
  assert.equal(healthRes.body.data.providers.find((p) => p.provider === "FINCRA").health.status, "HEALTHY");
  assert.equal(healthRes.body.data.providers.find((p) => p.provider === "PAYSTACK").health.status, "HEALTHY");
});

test("10. Audit hardening: Paystack identification preserves existing SecureWaveNG IDs, reference conflicts reject 409, and missing rawBody rejects 401", async () => {
  // 10a. Paystack customeridentification.success must NOT overwrite an existing SecureWaveNG providerCustomerId
  const swCustomer = await createCustomer({
    email: "sw.protected@example.com",
    phone: "08077778888",
    walletBalance: 100.005, // legacy sub-kobo remainder
    virtualAccount: {
      provider: "SECUREWAVENG",
      accountNumber: "9099887766",
      accountName: "EXISTING SW USER",
      bankName: "SafeHaven MFB",
      providerCustomerId: "SW_ORIGINAL_CUST_99",
      customerReference: "SW_ORIG_REF_99",
      status: "ACTIVE",
    },
  });

  const identPayload = JSON.stringify({
    event: "customeridentification.success",
    data: {
      email: "sw.protected@example.com",
      customer_code: "CUS_paystack_should_not_overwrite",
    },
  });
  const identResp = await fetch(`${webhookBaseUrl}/api/virtual-accounts/webhook/paystack`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-paystack-signature": signHmac512(identPayload, TEST_PAYSTACK_SECRET),
    },
    body: identPayload,
  });
  assert.equal(identResp.status, 200);

  const swReloaded = await User.findById(swCustomer._id).lean();
  assert.equal(swReloaded.virtualAccount.provider, "SECUREWAVENG");
  assert.equal(swReloaded.virtualAccount.accountNumber, "9099887766");
  assert.equal(
    swReloaded.virtualAccount.providerCustomerId,
    "SW_ORIGINAL_CUST_99",
    "SecureWaveNG providerCustomerId must remain untouched"
  );

  // 10b. Reference conflict (same reference, mismatched amount) must reject with 409 and never credit
  const psCustomer = await createCustomer({
    email: "conflict.guard@example.com",
    phone: "08066665555",
    walletBalance: 100.005,
    virtualAccount: {
      provider: "PAYSTACK",
      accountNumber: "7055667788",
      accountName: "CONFLICT GUARD",
      bankName: "Wema Bank",
      providerAccountId: "556677",
      providerCustomerId: "CUS_conflict_01",
      accountReference: "paystack_dva_556677",
      status: "ACTIVE",
    },
  });

  await Transaction.create({
    reference: "PAYSTACK_CONFLICT_REF_01",
    customerId: psCustomer._id,
    serviceType: "WALLET_FUNDING",
    provider: "PAYSTACK",
    phone: psCustomer.phone,
    amount: 500,
    status: "SUCCESSFUL",
    providerReference: "CONFLICT_REF_01",
  });

  const conflictPayload = JSON.stringify({
    event: "charge.success",
    data: {
      id: 777111,
      reference: "CONFLICT_REF_01",
      channel: "dedicated_nuban",
      amount: 99900, // 999 NGN conflicts with existing 500 NGN tx
      currency: "NGN",
    },
  });
  mockHandlers["GET /transaction/verify/CONFLICT_REF_01"] = () => ({
    status: 200,
    body: {
      status: true,
      data: {
        reference: "CONFLICT_REF_01",
        status: "success",
        currency: "NGN",
        channel: "dedicated_nuban",
        amount: 99900,
        fees: 0,
        authorization: { receiver_bank_account_number: "7055667788" },
      },
    },
  });

  const conflictResp = await fetch(`${webhookBaseUrl}/api/virtual-accounts/webhook/paystack`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-paystack-signature": signHmac512(conflictPayload, TEST_PAYSTACK_SECRET),
    },
    body: conflictPayload,
  });
  assert.equal(conflictResp.status, 409);

  const psReloaded = await User.findById(psCustomer._id).lean();
  assert.equal(psReloaded.walletBalance, 100.005, "Wallet balance must remain untouched on conflict");

  // 10c. Missing rawBody must fail closed with 401
  const webhookController = require("../controllers/virtualAccountWebhooks.controller");
  const mockRes = makeMockRes();
  await webhookController.handleFincraWebhook(
    { headers: { signature: "abcdef" }, body: { event: "collection.successful" } },
    mockRes
  );
  assert.equal(mockRes.statusCode, 401);
});

test("11. Customer provider selection: Paystack hidden until approved+configured+enabled+healthy, Fincra always hidden, existing SecureWaveNG preserved", async () => {
  const admin = await User.create({
    fullName: "HO Policy Admin",
    email: "ho.policy@example.com",
    phone: "08099990011",
    password: "HashedPassword123!",
    role: "HEAD_OFFICE",
    status: "ACTIVE",
  });

  const customer = await createCustomer({
    email: "dual.provider@example.com",
    phone: "08044445555",
    walletBalance: 1000,
    kycVerified: true,
    virtualAccount: {
      provider: "SECUREWAVENG",
      accountNumber: "8811223344",
      accountName: "DUAL PROVIDER USER",
      bankName: "SafeHaven MFB",
      providerCustomerId: "SW_CUST_DUAL",
      customerReference: "SW_REF_DUAL",
      consentRecordedAt: new Date(),
      paystackValidationStatus: "VERIFIED",
      status: "ACTIVE",
    },
  });

  // 11a. Default state: Paystack unapproved/disabled, Fincra postponed -> ONLY SecureWaveNG visible
  delete process.env.PAYSTACK_DVA_APPROVED;
  delete process.env.PAYSTACK_PREFERRED_BANK;
  await providersModule.updateVirtualAccountProviderConfig({
    actor: admin,
    providers: {
      SECUREWAVENG: { enabled: true },
      PAYSTACK: { enabled: false },
      FINCRA: { enabled: true }, // Even if toggled in config, Fincra is strictly hidden from customers
    },
    priorityOrder: ["SECUREWAVENG", "PAYSTACK", "FINCRA"],
  });

  const getRes1 = makeMockRes();
  await securewaveController.getMyVirtualAccount({ user: { _id: customer._id } }, getRes1);
  assert.equal(getRes1.statusCode, 200);
  assert.deepEqual(
    getRes1.body.data.availableProviders.map((p) => p.provider),
    ["SECUREWAVENG"],
    "Only SecureWaveNG may appear when Paystack is unapproved/disabled and Fincra is postponed"
  );

  // Direct POST for Paystack while unapproved must fail closed with 503
  const blockedPost = makeMockRes();
  await securewaveController.generateVirtualAccount(
    { user: { _id: customer._id }, body: { provider: "PAYSTACK", consentAccepted: true } },
    blockedPost
  );
  assert.equal(blockedPost.statusCode, 503);

  // 11b. Enable & approve Paystack with preferred bank + passing health check -> Paystack becomes visible
  process.env.PAYSTACK_DVA_APPROVED = "true";
  process.env.PAYSTACK_PREFERRED_BANK = "wema-bank";
  await providersModule.updateVirtualAccountProviderConfig({
    actor: admin,
    providers: { PAYSTACK: { enabled: true } },
  });
  mockHandlers["GET /dedicated_account/available_providers"] = () => ({
    status: 200,
    body: { status: true, data: [] },
  });
  await providersModule.runProviderHealthChecks({ providers: ["PAYSTACK"] });

  const getRes2 = makeMockRes();
  await securewaveController.getMyVirtualAccount({ user: { _id: customer._id } }, getRes2);
  assert.equal(getRes2.statusCode, 200);
  assert.deepEqual(
    getRes2.body.data.availableProviders.map((p) => p.provider),
    ["SECUREWAVENG", "PAYSTACK"],
    "Both SecureWaveNG and Paystack appear once Paystack is approved, configured, enabled, and healthy (Fincra stays hidden)"
  );

  // 11c. Customer independently creates a Paystack DVA -> existing SecureWaveNG virtualAccount stays untouched!
  mockHandlers["GET /customer/dual.provider%40example.com"] = () => ({
    status: 200,
    body: { status: true, data: { id: 901, customer_code: "CUS_dual_01", identified: true } },
  });
  mockHandlers["POST /dedicated_account"] = () => ({
    status: 200,
    body: {
      status: true,
      data: {
        id: 889900,
        account_number: "7099887766",
        account_name: "DUAL PROVIDER USER",
        bank: { name: "Wema Bank", slug: "wema-bank" },
        customer: { customer_code: "CUS_dual_01" },
      },
    },
  });

  const psCreateRes = makeMockRes();
  await securewaveController.generateVirtualAccount(
    { user: { _id: customer._id }, body: { provider: "PAYSTACK", consentAccepted: true } },
    psCreateRes
  );
  assert.equal(psCreateRes.statusCode, 201);
  assert.equal(psCreateRes.body.data.provider, "PAYSTACK");
  assert.equal(psCreateRes.body.data.accountNumber, "7099887766");

  const reloaded = await User.findById(customer._id).lean();
  assert.equal(reloaded.virtualAccount.provider, "SECUREWAVENG");
  assert.equal(
    reloaded.virtualAccount.accountNumber,
    "8811223344",
    "Existing SecureWaveNG account must NEVER be replaced or modified"
  );
  assert.equal(reloaded.virtualAccountsByProvider.PAYSTACK.accountNumber, "7099887766");

  // 11d. Verified Paystack deposit into virtualAccountsByProvider.PAYSTACK credits wallet accurately
  const depositPayload = JSON.stringify({
    event: "charge.success",
    data: {
      id: 554433,
      reference: "PS_DUAL_DEP_01",
      channel: "dedicated_nuban",
      amount: 150000, // 1500 NGN
      currency: "NGN",
    },
  });
  mockHandlers["GET /transaction/verify/PS_DUAL_DEP_01"] = () => ({
    status: 200,
    body: {
      status: true,
      data: {
        reference: "PS_DUAL_DEP_01",
        status: "success",
        currency: "NGN",
        channel: "dedicated_nuban",
        amount: 150000,
        fees: 0,
        authorization: { receiver_bank_account_number: "7099887766" },
      },
    },
  });
  const whResp = await fetch(`${webhookBaseUrl}/api/virtual-accounts/webhook/paystack`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-paystack-signature": signHmac512(depositPayload, TEST_PAYSTACK_SECRET),
    },
    body: depositPayload,
  });
  assert.equal(whResp.status, 200);
  const afterDeposit = await User.findById(customer._id).lean();
  assert.equal(afterDeposit.walletBalance, 2500);

  // Admin overview includes webhook status & recent funding transactions
  const overview = await providersModule.getProviderManagementOverview();
  assert.ok(overview.webhookStatus.PAYSTACK.processedCount >= 1);
  assert.ok(
    overview.recentFundingTransactions.some(
      (tx) => tx.provider === "PAYSTACK" && tx.providerReference === "PS_DUAL_DEP_01"
    )
  );
});

test("12. customerResponsePrivacy preserves customer funding provider selection & cold-start auto-probing keeps Paystack visible", async () => {
  const { customerResponse } = require("../middleware/customerResponsePrivacy.middleware");

  // 12a. Privacy middleware must keep availableProviders, accountsByProvider, and virtualAccount.provider
  // while still stripping internal upstream fields and Fincra.
  const projected = customerResponse({
    success: true,
    data: {
      hasVirtualAccount: true,
      virtualAccount: {
        provider: "SECUREWAVENG",
        accountNumber: "9900112233",
        bankName: "KOLOMONI MFB",
        status: "ACTIVE",
        providerAccountId: "secret-internal-id",
        providerCustomerId: "CUS_secret",
      },
      availableProviders: [
        { provider: "SECUREWAVENG", displayName: "SecureWaveNG", isPrimary: true, priority: 1, available: true },
        { provider: "PAYSTACK", displayName: "Paystack", isPrimary: false, priority: 2, available: true },
        { provider: "FINCRA", displayName: "Fincra", isPrimary: false, priority: 3, available: false },
      ],
      accountsByProvider: {
        SECUREWAVENG: {
          provider: "SECUREWAVENG",
          accountNumber: "9900112233",
          bankName: "KOLOMONI MFB",
          status: "ACTIVE",
          providerAccountId: "strip-me",
        },
        PAYSTACK: {
          provider: "PAYSTACK",
          accountNumber: "7099887766",
          bankName: "Wema Bank",
          status: "ACTIVE",
          providerCustomerId: "strip-me-too",
        },
        FINCRA: {
          provider: "FINCRA",
          accountNumber: "1111111111",
          status: "ACTIVE",
        },
      },
      providerCost: 42,
      rawResponse: { secret: true },
    },
  });

  assert.deepEqual(
    projected.data.availableProviders.map((p) => p.provider),
    ["SECUREWAVENG", "PAYSTACK"]
  );
  assert.equal(projected.data.virtualAccount.provider, "SECUREWAVENG");
  assert.equal(projected.data.virtualAccount.providerAccountId, undefined);
  assert.equal(projected.data.virtualAccount.providerCustomerId, undefined);
  assert.equal(projected.data.accountsByProvider.PAYSTACK.provider, "PAYSTACK");
  assert.equal(projected.data.accountsByProvider.PAYSTACK.accountNumber, "7099887766");
  assert.equal(projected.data.accountsByProvider.PAYSTACK.providerCustomerId, undefined);
  assert.equal(projected.data.accountsByProvider.FINCRA, undefined);
  assert.equal(projected.data.providerCost, undefined);
  assert.equal(projected.data.rawResponse, undefined);

  // 12b. Cold-start auto-probe: after runtime health resets (like a Render restart),
  // an enabled + approved Paystack automatically probes health and stays visible if healthy.
  const admin = await User.create({
    fullName: "Cold Start Admin",
    email: "cold.start.admin@example.com",
    phone: "08099887766",
    password: "hashed-password",
    role: "HEAD_OFFICE",
    status: "ACTIVE",
  });
  process.env.PAYSTACK_DVA_APPROVED = "true";
  process.env.PAYSTACK_PREFERRED_BANK = "wema-bank";
  await providersModule.updateVirtualAccountProviderConfig({
    actor: admin,
    providers: { PAYSTACK: { enabled: true } },
  });
  vaConfig.resetRuntimeHealth();
  mockHandlers["GET /dedicated_account/available_providers"] = () => ({
    status: 200,
    body: { status: true, data: [] },
  });
  const afterRestart = await providersModule.getCustomerAvailableFundingProviders();
  assert.deepEqual(
    afterRestart.map((p) => p.provider),
    ["SECUREWAVENG", "PAYSTACK"],
    "Enabled Paystack must auto-verify health on cold start and remain visible to customers"
  );
});

test("13. Paystack DVA direct creation succeeds for non-KYC/unidentified customers, backfills missing customer fields, prevents duplicates, and returns clear errors", async () => {
  const admin = await User.create({
    fullName: "DVA Direct Admin",
    email: "dva.direct.admin@example.com",
    phone: "08099887700",
    password: "hashed-password",
    role: "HEAD_OFFICE",
    status: "ACTIVE",
  });
  process.env.PAYSTACK_DVA_APPROVED = "true";
  process.env.PAYSTACK_PREFERRED_BANK = "wema-bank";
  await providersModule.updateVirtualAccountProviderConfig({
    actor: admin,
    providers: { PAYSTACK: { enabled: true }, SECUREWAVENG: { enabled: true } },
  });
  mockHandlers["GET /dedicated_account/available_providers"] = () => ({
    status: 200,
    body: { status: true, data: [{ provider_slug: "wema-bank", bank_name: "Wema Bank" }] },
  });
  await providersModule.runProviderHealthChecks({ providers: ["PAYSTACK"] });

  // 13a. Customer with kycVerified=false and Paystack identified=false + missing phone on existing Paystack customer
  const customer = await createCustomer({
    fullName: "Musa Abdullahi",
    email: "musa.paystack@example.com",
    phone: "08033334444",
    kycVerified: false,
  });

  let updatedCustomerPayload = null;
  let dvaCreateCalls = 0;
  mockHandlers["GET /customer/musa.paystack%40example.com"] = () => ({
    status: 200,
    body: {
      status: true,
      data: {
        id: 7001,
        customer_code: "CUS_musa_01",
        email: "musa.paystack@example.com",
        first_name: null,
        last_name: null,
        phone: null,
        identified: false,
      },
    },
  });
  mockHandlers["PUT /customer/CUS_musa_01"] = ({ body }) => {
    updatedCustomerPayload = body;
    return {
      status: 200,
      body: { status: true, data: { id: 7001, customer_code: "CUS_musa_01", ...body } },
    };
  };
  mockHandlers["GET /dedicated_account"] = () => ({
    status: 200,
    body: { status: true, data: [] },
  });
  mockHandlers["POST /dedicated_account"] = ({ body }) => {
    dvaCreateCalls += 1;
    assert.equal(body.customer, "CUS_musa_01");
    assert.equal(body.preferred_bank, "wema-bank");
    return {
      status: 200,
      body: {
        status: true,
        data: {
          id: 991122,
          account_number: "9011223344",
          account_name: "SERVICEPAY/MUSA ABDULLAHI",
          bank: { name: "Wema Bank", slug: "wema-bank" },
          customer: { customer_code: "CUS_musa_01" },
        },
      },
    };
  };

  // Concurrent requests must create only ONE Paystack DVA
  const [r1, r2] = await Promise.all([
    (async () => {
      const res = makeMockRes();
      await securewaveController.generateVirtualAccount(
        { user: { _id: customer._id }, body: { provider: "PAYSTACK", consentAccepted: true } },
        res
      );
      return res;
    })(),
    (async () => {
      const res = makeMockRes();
      await securewaveController.generateVirtualAccount(
        { user: { _id: customer._id }, body: { provider: "PAYSTACK", consentAccepted: true } },
        res
      );
      return res;
    })(),
  ]);

  assert.equal(dvaCreateCalls, 1, "Concurrent Paystack requests must call POST /dedicated_account only once");
  assert.ok(updatedCustomerPayload?.first_name, "Missing first_name must be backfilled via PUT /customer");
  assert.ok(updatedCustomerPayload?.last_name, "Missing last_name must be backfilled via PUT /customer");
  assert.equal(updatedCustomerPayload?.phone, "08033334444");
  const createdResp = [r1, r2].find((r) => r.statusCode === 201);
  assert.ok(createdResp, "One concurrent request must succeed with 201");
  assert.equal(createdResp.body.data.accountNumber, "9011223344");
  assert.equal(createdResp.body.data.bankName, "Wema Bank");
  assert.equal(createdResp.body.data.provider, "PAYSTACK");

  // 13b. Paystack validation-required 400 error returns clear 400 message (NOT generic 503) and allows retry
  const customer2 = await createCustomer({
    fullName: "Aisha Bello",
    email: "aisha.paystack@example.com",
    phone: "08055556666",
    kycVerified: false,
  });
  mockHandlers["GET /customer/aisha.paystack%40example.com"] = () => ({
    status: 404,
    body: { status: false, message: "Customer not found" },
  });
  mockHandlers["POST /customer"] = () => ({
    status: 200,
    body: { status: true, data: { id: 7002, customer_code: "CUS_aisha_01", identified: false } },
  });
  mockHandlers["POST /dedicated_account"] = () => ({
    status: 400,
    body: { status: false, message: "Customer must be validated before assigning a dedicated account" },
  });

  const errRes = makeMockRes();
  await securewaveController.generateVirtualAccount(
    { user: { _id: customer2._id }, body: { provider: "PAYSTACK", consentAccepted: true } },
    errRes
  );
  assert.equal(errRes.statusCode, 400);
  assert.equal(errRes.body.code, "PAYSTACK_VALIDATION_REQUIRED");
  assert.match(errRes.body.message, /identity verification/i);
  assert.doesNotMatch(errRes.body.message, /temporarily unavailable/i);
});
