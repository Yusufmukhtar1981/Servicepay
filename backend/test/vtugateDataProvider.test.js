/**
 * Mandatory 16-Scenario Verification Suite — ServicePay VTUGATE Data Provider
 *
 * Uses VTUGATE_TEST_API_KEY ONLY for live sandbox calls and an isolated
 * MongoMemoryReplSet for wallet/ledger/refund tests. NEVER touches production
 * customer wallets or production database records.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const {
  createVtugateClient,
  sanitizeClientReference,
} = require("../services/vtugate.service");
const {
  PRIORITY,
  VtugateRateLimiter,
} = require("../services/vtugateRateLimiter.service");
const {
  syncVtugateDataPlans,
  matchPlanToVtugate,
  evaluateRouteProfitability,
} = require("../services/vtugateDataCatalog.service");
const {
  DEFAULT_DATA_PROVIDER_CONFIG,
  isVtugateLiveRoutingAllowed,
  selectDataProviderRoute,
  canFailoverAfterProviderOutcome,
} = require("../services/dataProviderRouter.service");
const {
  createVtugateDataSettlementService,
  computeFinancialBreakdown,
} = require("../services/vtugateDataSettlement.service");

const HAS_SANDBOX_KEY = Boolean(String(process.env.VTUGATE_TEST_API_KEY || "").trim());
const sandboxClient = createVtugateClient();

let syncedSandboxSnapshot = null;
let firstSandboxBuyRef = null;
let firstSandboxTxId = null;

test("1. Live VTUGATE Sandbox Connectivity & Automatic Plan Sync across MTN, Airtel, Glo, 9mobile", { skip: !HAS_SANDBOX_KEY }, async () => {
  const acct = await sandboxClient.getAccountDetails({ mode: "SANDBOX", bypassCache: true });
  assert.equal(acct.connected, true);
  assert.equal(acct.mode, "SANDBOX");
  assert.ok(acct.businessName.length > 0, "Expected business_name from accountdetails");

  // Discover services and sync plans (without persisting to production DB)
  syncedSandboxSnapshot = await syncVtugateDataPlans({
    mode: "SANDBOX",
    client: sandboxClient,
    settingsModel: null,
    persist: false,
  });

  assert.ok(syncedSandboxSnapshot.discoveredServicesCount >= 4, "Expected at least 4 Nigerian data services");
  assert.ok(syncedSandboxSnapshot.totalPlans > 0, "Expected imported VTUGATE sandbox plans");
  assert.ok(syncedSandboxSnapshot.countsByNetwork.MTN > 0, "Expected MTN plans");
  assert.ok(syncedSandboxSnapshot.countsByNetwork.Airtel > 0, "Expected Airtel plans");
  assert.ok(syncedSandboxSnapshot.countsByNetwork.Glo > 0, "Expected Glo plans");
  assert.ok(syncedSandboxSnapshot.countsByNetwork["9mobile"] > 0, "Expected 9mobile plans");

  for (const plan of syncedSandboxSnapshot.plans.slice(0, 10)) {
    assert.equal(plan.provider, "VTUGATE");
    assert.ok(plan.serviceId, "Plan must retain its own row service_id");
    assert.ok(plan.planCode, "Plan must retain its own row code");
    assert.ok(plan.costPrice > 0, "Plan costPrice must be positive");
    assert.ok(plan.sizeMb > 0, "Plan sizeMb must be positive");
    assert.ok(plan.validityDays > 0, "Plan validityDays must be positive");
    assert.ok(plan.lastSyncedAt, "Plan must record lastSyncedAt");
  }
});

test("2. Live VTUGATE Sandbox Successful Data Purchase (no resale_price for standard merchant)", { skip: !HAS_SANDBOX_KEY }, async () => {
  assert.ok(syncedSandboxSnapshot && syncedSandboxSnapshot.plans.length > 0, "Sync must run first");
  const mtnPlan = syncedSandboxSnapshot.plans.find((p) => p.networkCode === "01") || syncedSandboxSnapshot.plans[0];
  firstSandboxBuyRef = sanitizeClientReference(`SPV-SBX-OK-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);

  const res = await sandboxClient.buyData({
    mode: "SANDBOX",
    serviceId: mtnPlan.serviceId,
    phoneNumber: "08012345678",
    amount: mtnPlan.costPrice,
    planCode: mtnPlan.planCode,
    clientReference: firstSandboxBuyRef,
    merchantMode: "standard",
  });

  assert.equal(res.outcome, "SUCCESS", `Expected SUCCESS, got ${JSON.stringify(res)}`);
  assert.equal(res.mode, "SANDBOX");
  assert.equal(res.clientReference.toLowerCase(), firstSandboxBuyRef.toLowerCase());
  assert.ok(res.transactionId, "Expected transaction_id from sandbox buy");
  firstSandboxTxId = res.transactionId;
});

test("3. Live VTUGATE Sandbox Duplicate client_reference prevents double delivery", { skip: !HAS_SANDBOX_KEY }, async () => {
  assert.ok(firstSandboxBuyRef && firstSandboxTxId, "Prior sandbox purchase required");
  const mtnPlan = syncedSandboxSnapshot.plans.find((p) => p.networkCode === "01") || syncedSandboxSnapshot.plans[0];

  const dup = await sandboxClient.buyData({
    mode: "SANDBOX",
    serviceId: mtnPlan.serviceId,
    phoneNumber: "08012345678",
    amount: mtnPlan.costPrice,
    planCode: mtnPlan.planCode,
    clientReference: firstSandboxBuyRef,
    merchantMode: "standard",
  });

  assert.equal(dup.duplicate, true, `Expected duplicate=true, got ${JSON.stringify(dup)}`);
  assert.equal(String(dup.transactionId), String(firstSandboxTxId));
  assert.equal(dup.outcome, "SUCCESS");
});

test("4. Live VTUGATE Sandbox Failed Purchase simulation (phone ending in 1111)", { skip: !HAS_SANDBOX_KEY }, async () => {
  const mtnPlan = syncedSandboxSnapshot.plans.find((p) => p.networkCode === "01") || syncedSandboxSnapshot.plans[0];
  const ref = sanitizeClientReference(`SPV-SBX-FAIL-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);

  const res = await sandboxClient.buyData({
    mode: "SANDBOX",
    serviceId: mtnPlan.serviceId,
    phoneNumber: "08012341111",
    amount: mtnPlan.costPrice,
    planCode: mtnPlan.planCode,
    clientReference: ref,
    merchantMode: "standard",
  });

  assert.ok(
    ["FAILED", "PROVISIONAL_FAILED"].includes(res.outcome),
    `Expected FAILED or PROVISIONAL_FAILED for 1111, got ${JSON.stringify(res)}`,
  );
});

test("5. Insufficient Balance handling (verified standard-merchant 3333 behavior + explicit Insufficient balance! rejection)", { skip: !HAS_SANDBOX_KEY }, async () => {
  // 5a. Live sandbox probe with 3333 (per VTUGATE docs, 3333 simulates insufficient balance only on managed_customers accounts)
  const mtnPlan = syncedSandboxSnapshot.plans.find((p) => p.networkCode === "01") || syncedSandboxSnapshot.plans[0];
  const ref = sanitizeClientReference(`SPV-SBX-BAL-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`);
  const liveProbe = await sandboxClient.buyData({
    mode: "SANDBOX",
    serviceId: mtnPlan.serviceId,
    phoneNumber: "08012343333",
    amount: mtnPlan.costPrice,
    planCode: mtnPlan.planCode,
    clientReference: ref,
    merchantMode: "standard",
  });
  assert.ok(["SUCCESS", "FAILED", "PROVISIONAL_FAILED"].includes(liveProbe.outcome));

  // 5b. Explicit VTUGATE "Insufficient balance!" error response (no transaction_id created -> definitive FAILED, not provisional)
  const mockClient = createVtugateClient({
    keyResolver: () => ({ mode: "SANDBOX", key: "test-key", configured: true }),
    fetchImpl: async () => ({
      status: 400,
      ok: false,
      headers: new Map(),
      text: async () => JSON.stringify({ status: false, message: "Insufficient balance!" }),
    }),
  });
  const balErr = await mockClient.buyData({
    mode: "SANDBOX",
    serviceId: "87",
    phoneNumber: "08012343333",
    amount: 350,
    planCode: "1",
    clientReference: "SPV-INSUFF-BAL-1",
  });
  assert.equal(balErr.outcome, "FAILED");
  assert.equal(balErr.insufficientProviderBalance, true);
  assert.equal(balErr.provisionalFailure, false);
});

test("6. Live VTUGATE Sandbox Transaction Requery by transaction_id and client_reference (requery=true & false)", { skip: !HAS_SANDBOX_KEY }, async () => {
  assert.ok(firstSandboxTxId && firstSandboxBuyRef);

  const byTxIdLive = await sandboxClient.getTransactionStatus({
    mode: "SANDBOX",
    transactionId: firstSandboxTxId,
    requery: true,
  });
  assert.equal(byTxIdLive.found, true);
  assert.equal(byTxIdLive.outcome, "SUCCESS");

  const byClientRefDb = await sandboxClient.getTransactionStatus({
    mode: "SANDBOX",
    clientReference: firstSandboxBuyRef,
    requery: false,
  });
  assert.equal(byClientRefDb.found, true);
  assert.equal(byClientRefDb.outcome, "SUCCESS");
});

test("7. HTTP 409 is treated as IN_PROGRESS duplicate (never definitive failure)", async () => {
  const mockClient = createVtugateClient({
    keyResolver: () => ({ mode: "SANDBOX", key: "test-key", configured: true }),
    fetchImpl: async () => ({
      status: 409,
      ok: false,
      headers: new Map(),
      text: async () => JSON.stringify({
        status: false,
        message: "A request with this client_reference is currently being processed.",
        data: { client_reference: "SPV-409-TEST" },
      }),
    }),
  });

  const res = await mockClient.buyData({
    mode: "SANDBOX",
    serviceId: "87",
    phoneNumber: "08012345678",
    amount: 350,
    planCode: "1",
    clientReference: "SPV-409-TEST",
  });

  assert.equal(res.httpStatus, 409);
  assert.equal(res.outcome, "IN_PROGRESS");
  assert.equal(res.inProgress, true);
  assert.equal(res.provisionalFailure, false);
});

test("8. Network Timeout returns UNKNOWN with original client_reference and never assumes failure", async () => {
  const mockClient = createVtugateClient({
    timeoutMs: 30,
    keyResolver: () => ({ mode: "SANDBOX", key: "test-key", configured: true }),
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => {
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      });
    }),
  });

  const res = await mockClient.buyData({
    mode: "SANDBOX",
    serviceId: "87",
    phoneNumber: "08012345678",
    amount: 350,
    planCode: "1",
    clientReference: "SPV-TIMEOUT-REF-1",
  });

  assert.equal(res.timeout, true);
  assert.equal(res.outcome, "UNKNOWN");
  assert.equal(res.clientReference, "SPV-TIMEOUT-REF-1");
});

test("9. HTTP 200 with contradictory/missing provider_status is NEVER assumed successful", async () => {
  const mockClient = createVtugateClient({
    keyResolver: () => ({ mode: "SANDBOX", key: "test-key", configured: true }),
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      headers: new Map(),
      text: async () => JSON.stringify({
        status: true,
        message: "Accepted",
        data: { provider_status: false, transaction_id: 999 },
      }),
    }),
  });

  const res = await mockClient.buyData({
    mode: "SANDBOX",
    serviceId: "87",
    phoneNumber: "08012345678",
    amount: 350,
    planCode: "1",
    clientReference: "SPV-HTTP200-CONTRADICT",
  });

  assert.equal(res.outcome, "UNKNOWN");
});

test("10. Smart Provider Routing: Abode default primary, VTUGATE disabled by default, backup triggers & pending failover ban", () => {
  // Default config must keep VTUGATE live routing disabled
  assert.equal(DEFAULT_DATA_PROVIDER_CONFIG.primaryProvider, "TELECOM_ABODE");
  assert.equal(DEFAULT_DATA_PROVIDER_CONFIG.vtugateEnabled, false);
  assert.equal(DEFAULT_DATA_PROVIDER_CONFIG.autoFailoverEnabled, false);
  assert.equal(isVtugateLiveRoutingAllowed(DEFAULT_DATA_PROVIDER_CONFIG), false);

  const vtugatePlans = [
    {
      provider: "VTUGATE",
      networkCode: "01",
      network: "MTN",
      dataCategory: "sme",
      planCode: "vtu-1gb",
      serviceId: "87",
      sizeMb: 1000,
      validityDays: 30,
      costPrice: 350,
      faceValue: 400,
      deliveryRate: 98.5,
      available: true,
    },
  ];

  const activeConfig = {
    ...DEFAULT_DATA_PROVIDER_CONFIG,
    vtugateEnabled: true,
    autoFailoverEnabled: true,
  };

  // Normal case -> stays on Telecom Abode
  const normal = selectDataProviderRoute({
    config: activeConfig,
    planCode: "DATA-MTN-1GB",
    targetPlan: { networkCode: "01", name: "MTN 1GB SME (30 Days)" },
    customerSellingPrice: 400,
    abodePlanAvailable: true,
    abodeBalanceSufficient: true,
    vtugatePlans,
    allowSandboxRouting: true,
  });
  assert.equal(normal.allowed, true);
  assert.equal(normal.selectedProvider, "TELECOM_ABODE");
  assert.equal(normal.failoverUsed, false);

  // Abode plan unavailable -> automatic backup routing to VTUGATE
  const unavail = selectDataProviderRoute({
    config: activeConfig,
    planCode: "DATA-MTN-1GB",
    targetPlan: { networkCode: "01", name: "MTN 1GB SME (30 Days)" },
    customerSellingPrice: 400,
    abodePlanAvailable: false,
    abodeBalanceSufficient: true,
    vtugatePlans,
    allowSandboxRouting: true,
  });
  assert.equal(unavail.allowed, true);
  assert.equal(unavail.selectedProvider, "VTUGATE");
  assert.equal(unavail.failoverUsed, true);
  assert.equal(unavail.vtugatePlan.serviceId, "87");
  assert.equal(unavail.vtugatePlan.planCode, "vtu-1gb");

  // Both providers unavailable -> safely rejected without charging customer
  const bothDown = selectDataProviderRoute({
    config: activeConfig,
    planCode: "DATA-MTN-1GB",
    targetPlan: { networkCode: "01", name: "MTN 1GB SME (30 Days)" },
    customerSellingPrice: 400,
    abodePlanAvailable: false,
    vtugatePlans: [],
    allowSandboxRouting: true,
  });
  assert.equal(bothDown.allowed, false);
  assert.equal(bothDown.selectedProvider, null);

  // Post-submission failover guard: NEVER fail over PENDING / UNKNOWN / IN_PROGRESS / non-definitive failure
  assert.equal(
    canFailoverAfterProviderOutcome({
      config: activeConfig,
      failedProvider: "TELECOM_ABODE",
      outcome: "PENDING",
      definitiveNonReversibleFailure: false,
    }).allowed,
    false,
  );
  assert.equal(
    canFailoverAfterProviderOutcome({
      config: activeConfig,
      failedProvider: "TELECOM_ABODE",
      outcome: "UNKNOWN",
      definitiveNonReversibleFailure: false,
    }).allowed,
    false,
  );
  assert.equal(
    canFailoverAfterProviderOutcome({
      config: activeConfig,
      failedProvider: "TELECOM_ABODE",
      outcome: "FAILED",
      definitiveNonReversibleFailure: false,
    }).allowed,
    false,
  );
  assert.equal(
    canFailoverAfterProviderOutcome({
      config: activeConfig,
      failedProvider: "TELECOM_ABODE",
      outcome: "FAILED",
      definitiveNonReversibleFailure: true,
    }).allowed,
    true,
  );
});

test("11. Incorrect Plan Mapping Protection: never substitutes smaller bundle or shorter validity", () => {
  const candidates = [
    {
      networkCode: "01",
      dataCategory: "sme",
      planCode: "too-small",
      serviceId: "87",
      sizeMb: 500, // smaller than 1000MB
      validityDays: 30,
      costPrice: 180,
      available: true,
    },
    {
      networkCode: "01",
      dataCategory: "sme",
      planCode: "too-short",
      serviceId: "87",
      sizeMb: 1000,
      validityDays: 7, // shorter than 30 days
      costPrice: 300,
      available: true,
    },
    {
      networkCode: "04", // wrong network (Airtel vs MTN)
      dataCategory: "sme",
      planCode: "wrong-net",
      serviceId: "159",
      sizeMb: 1000,
      validityDays: 30,
      costPrice: 320,
      available: true,
    },
  ];

  const match = matchPlanToVtugate(
    { networkCode: "01", name: "MTN 1GB SME (30 Days)" },
    candidates,
  );
  assert.equal(match.matched, false);
  assert.equal(match.candidate, null);
});

test("12. Provider Price Changes & Profitability Guard: never auto-increases customer price, blocks unprofitable routes", () => {
  const blocked = evaluateRouteProfitability({
    customerSellingPrice: 350,
    providerCostPrice: 380,
    allowUnprofitableException: false,
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.profitable, false);
  assert.equal(blocked.profit, -30);
  assert.equal(blocked.reason, "UNPROFITABLE_ROUTE_BLOCKED");

  // Explicit Head Office approved exception allows route while recording negative profit accurately
  const approved = evaluateRouteProfitability({
    customerSellingPrice: 350,
    providerCostPrice: 380,
    allowUnprofitableException: true,
  });
  assert.equal(approved.allowed, true);
  assert.equal(approved.exceptionApplied, true);
  assert.equal(approved.profit, -30);

  // Separate financial breakdown
  const breakdown = computeFinancialBreakdown({
    customerSellingPrice: 400,
    providerCost: 350,
    providerCommission: 7,
  });
  assert.equal(breakdown.customerSellingPrice, 400);
  assert.equal(breakdown.providerCost, 350);
  assert.equal(breakdown.providerCommission, 7);
  assert.equal(breakdown.realizedProfit, 57);
});

test("13. Standard Merchant never sends resale_price; customer-managed validates cost <= resale <= face_value", async () => {
  let capturedBody = "";
  const mockClient = createVtugateClient({
    keyResolver: () => ({ mode: "SANDBOX", key: "test-key", configured: true }),
    fetchImpl: async (_url, opts) => {
      capturedBody = String(opts.body || "");
      return {
        status: 200,
        ok: true,
        headers: new Map(),
        text: async () => JSON.stringify({
          status: true,
          data: { provider_status: true, transaction_id: 101, amount: 350 },
        }),
      };
    },
  });

  await mockClient.buyData({
    mode: "SANDBOX",
    serviceId: "87",
    phoneNumber: "08012345678",
    amount: 350,
    planCode: "1",
    clientReference: "SPV-STD-1",
    merchantMode: "standard",
    resalePrice: 390, // Must be ignored for standard merchant!
    faceValue: 400,
  });
  assert.equal(capturedBody.includes("resale_price"), false, "Standard merchant must NEVER send resale_price");

  // Customer-managed merchant exceeding face_value must be rejected before dispatch
  await assert.rejects(
    () => mockClient.buyData({
      mode: "SANDBOX",
      serviceId: "87",
      phoneNumber: "08012345678",
      amount: 350,
      planCode: "1",
      clientReference: "SPV-CM-BAD",
      merchantMode: "managed_customers",
      resalePrice: 450,
      faceValue: 400,
      costPrice: 350,
    }),
    /face_value/,
  );
});

test("14. Rate Limiter enforces 60 req/min cap, prioritizes PURCHASE over PLAN_SYNC, and backs off on 429", async () => {
  let fakeNow = 1_000_000;
  const sleeps = [];
  const limiter = new VtugateRateLimiter({
    maxPerMinute: 2,
    windowMs: 60_000,
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
  });

  const order = [];
  // Fill window with 2 immediate tasks, then enqueue PLAN_SYNC followed by PURCHASE
  const p1 = limiter.schedule("VTUGATE:SANDBOX", PRIORITY.BALANCE, async () => { order.push("B1"); }, { maxWaitMs: 120_000 });
  const p2 = limiter.schedule("VTUGATE:SANDBOX", PRIORITY.BALANCE, async () => { order.push("B2"); }, { maxWaitMs: 120_000 });
  const p3 = limiter.schedule("VTUGATE:SANDBOX", PRIORITY.PLAN_SYNC, async () => { order.push("SYNC"); }, { maxWaitMs: 120_000 });
  const p4 = limiter.schedule("VTUGATE:SANDBOX", PRIORITY.PURCHASE, async () => { order.push("BUY"); }, { maxWaitMs: 120_000 });

  await Promise.all([p1, p2, p3, p4]);
  assert.ok(sleeps.length > 0, "Expected rate-limit wait when window is full");
  assert.ok(order.indexOf("BUY") < order.indexOf("SYNC"), `PURCHASE must preempt PLAN_SYNC: ${JSON.stringify(order)}`);

  limiter.notifyRateLimited("VTUGATE:SANDBOX", 5000);
  const stats = limiter.getWindowStats("VTUGATE:SANDBOX");
  assert.equal(stats.backoffActive, true);
  assert.equal(stats.metrics.rateLimited429, 1);
});

test("15 & 16. Isolated MongoDB: 2-Hour Reconciliation Hold, Conflict Detection, Concurrent Wallet & Duplicate-Refund Prevention", async () => {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const conn = await mongoose.createConnection(replSet.getUri()).asPromise();
  try {
    const UserModel = conn.model(
      "TestUser",
      new mongoose.Schema({ walletBalance: { type: Number, default: 0 } }),
    );
    const LedgerModel = conn.model(
      "TestLedger",
      new mongoose.Schema({
        user: mongoose.Schema.Types.ObjectId,
        amount: Number,
        direction: String,
        reversalOf: { type: mongoose.Schema.Types.ObjectId, default: null },
        reason: String,
      }),
    );
    const TxModel = conn.model(
      "TestTx",
      new mongoose.Schema({
        customerId: mongoose.Schema.Types.ObjectId,
        reference: String,
        serviceType: String,
        provider: String,
        providerRequestId: String,
        providerReference: String,
        status: String,
        dispatchStatus: String,
        providerStatus: String,
        amount: Number,
        debitLedgerEntryId: mongoose.Schema.Types.ObjectId,
        reversalLedgerEntryId: { type: mongoose.Schema.Types.ObjectId, default: null },
        providerResponse: mongoose.Schema.Types.Mixed,
      }),
    );

    let fakeNow = Date.now();
    const settlement = createVtugateDataSettlementService({
      transactionModel: TxModel,
      userModel: UserModel,
      ledgerModel: LedgerModel,
      startSession: () => conn.startSession(),
      nowFn: () => fakeNow,
      reverseEntry: async ({ debitEntryId, reason, session }) => {
        const debit = await LedgerModel.findById(debitEntryId).session(session);
        const [rev] = await LedgerModel.create(
          [{ user: debit.user, amount: debit.amount, direction: "CREDIT", reversalOf: debit._id, reason }],
          { session },
        );
        return rev;
      },
    });

    // Customer starts with 1000, debited 400 -> wallet = 600
    const user = await UserModel.create({ walletBalance: 600 });
    const debit = await LedgerModel.create({ user: user._id, amount: 400, direction: "DEBIT" });
    const tx = await TxModel.create({
      customerId: user._id,
      reference: "SP-VTU-TEST-1",
      serviceType: "DATA",
      provider: "VTUGATE",
      providerRequestId: "SPV-CLIENT-1",
      status: "PENDING",
      dispatchStatus: "SENDING",
      amount: 400,
      debitLedgerEntryId: debit._id,
      reversalLedgerEntryId: null,
      providerResponse: { mode: "SANDBOX" },
    });

    // A. Provisional failure with transaction_id within 2-hour window MUST be held (NOT refunded yet)
    const holdRes = await settlement.applyVtugateOutcome({
      transactionId: tx._id,
      outcomeResult: {
        mode: "SANDBOX",
        outcome: "PROVISIONAL_FAILED",
        transactionId: "55123",
        clientReference: "SPV-CLIENT-1",
        reconcilableUntil: new Date(fakeNow + 2 * 60 * 60 * 1000).toISOString(),
        providerMessage: "Provisional failure",
      },
      source: "BUY_RESPONSE",
    });
    assert.equal(holdRes.status, "HELD_FOR_RECONCILIATION_WINDOW");
    assert.equal((await UserModel.findById(user._id)).walletBalance, 600, "Must not refund during 2h window");

    // B. Advance past 2-hour window and fire 5 concurrent refund settlements -> MUST refund strictly ONCE!
    fakeNow += 2 * 60 * 60 * 1000 + 5000;
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () =>
        settlement.applyVtugateOutcome({
          transactionId: tx._id,
          outcomeResult: {
            mode: "SANDBOX",
            outcome: "FAILED",
            transactionId: "55123",
            clientReference: "SPV-CLIENT-1",
            providerMessage: "Confirmed failed after reconciliation window",
          },
          source: "REQUERY_LIVE",
        }),
      ),
    );

    const refundedCalls = concurrent.filter((r) => r.status === "SETTLED_FAILED_REFUNDED");
    assert.equal(refundedCalls.length, 1, `Must refund strictly ONCE across 5 concurrent calls, got ${refundedCalls.length}`);
    assert.equal((await UserModel.findById(user._id)).walletBalance, 1000, "Wallet must be restored to exact 1000");
    assert.equal(await LedgerModel.countDocuments({ reversalOf: debit._id }), 1, "Exactly one reversal ledger entry");

    // C. Late VTUGATE SUCCESS after refund -> flagged as conflict for Head Office manual review!
    const conflict = await settlement.applyVtugateOutcome({
      transactionId: tx._id,
      outcomeResult: {
        mode: "SANDBOX",
        outcome: "SUCCESS",
        transactionId: "55123",
        clientReference: "SPV-CLIENT-1",
      },
      source: "REQUERY_LIVE",
    });
    assert.equal(conflict.status, "CONFLICT_FLAGGED_FOR_REVIEW");
    const flaggedTx = await TxModel.findById(tx._id).lean();
    assert.equal(flaggedTx.providerResponse.reconciliationConflict, true);
    assert.equal(flaggedTx.providerResponse.manualReviewRequired, true);
  } finally {
    await conn.close();
    await replSet.stop();
  }
});
