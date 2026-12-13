const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");

const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const LedgerEntry = require("../models/ledgerEntry.model");
const Notification = require("../models/notification.model");
const { CashGift, CashGiftConfig, CashGiftAuditLog } = require("../models/cashGift.model");
const cashGiftService = require("../services/cashGift.service");
const giftLinkService = require("../services/giftLink.service");
const { renderGiftHtml } = require("../routes/giftLinkPublic.routes");

let mongod;

async function createCustomer({
  fullName,
  phone,
  email,
  walletBalance = 20000,
  status = "ACTIVE",
  pin = "1234",
}) {
  return User.create({
    fullName,
    phone,
    email,
    password: "Password123!",
    role: "CUSTOMER",
    status,
    walletBalance,
    transactionPin: pin,
  });
}

function extractRawTokenFromUrl(giftUrl) {
  const idx = String(giftUrl || "").lastIndexOf("/gift/");
  assert.ok(idx !== -1, `Expected /gift/<token> in ${giftUrl}`);
  return decodeURIComponent(giftUrl.slice(idx + "/gift/".length));
}

async function assertWalletMatchesLedger(userId, startingBalance) {
  const [user, entries] = await Promise.all([
    User.findById(userId).lean(),
    LedgerEntry.find({ user: userId }).lean(),
  ]);
  const delta = entries.reduce(
    (acc, e) => acc + (e.direction === "CREDIT" ? Number(e.amount) : -Number(e.amount)),
    0
  );
  const expected = Math.round((startingBalance + delta + Number.EPSILON) * 100) / 100;
  const actual = Math.round((Number(user.walletBalance) + Number.EPSILON) * 100) / 100;
  assert.equal(actual, expected, `Wallet/ledger mismatch for user ${user.fullName}: actual=${actual} expected=${expected}`);
}

describe("ServicePay Gift Link — Comprehensive Security, Claim, Expiry & Reconciliation Suite", () => {
  before(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongod) await mongod.stop();
  });

  beforeEach(async () => {
    await Promise.all([
      User.collection.deleteMany({}),
      Transaction.collection.deleteMany({}),
      LedgerEntry.collection.deleteMany({}),
      Notification.collection.deleteMany({}),
      CashGift.collection.deleteMany({}),
      CashGiftConfig.collection.deleteMany({}),
      CashGiftAuditLog.collection.deleteMany({}),
    ]);
  });

  it("1. New recipient registers, previews branded Gift Link, verifies phone OTP, and claims atomically", async () => {
    const sender = await createCustomer({
      fullName: "Amina Yusuf",
      phone: "08011112222",
      email: "amina.gl1@example.com",
      walletBalance: 30000,
    });

    const created = await giftLinkService.createGiftLink({
      senderId: sender._id,
      amount: 7500,
      occasion: "Birthday",
      message: "Celebrate big today!",
      expiryDays: 7,
      pin: "1234",
      idempotencyKey: "gl-create-001",
    });

    assert.equal(created.duplicate, false);
    assert.equal(created.gift.deliveryMode, "LINK");
    assert.equal(created.gift.giftStatus, "PENDING");
    assert.equal(created.senderWalletBalance, 22500);
    assert.ok(created.giftUrl.includes("/gift/"));
    assert.ok(created.shareText.includes("₦7,500"));

    // Duplicate create with same idempotencyKey must NOT debit again
    const dupCreate = await giftLinkService.createGiftLink({
      senderId: sender._id,
      amount: 7500,
      occasion: "Birthday",
      message: "Celebrate big today!",
      expiryDays: 7,
      pin: "1234",
      idempotencyKey: "gl-create-001",
    });
    assert.equal(dupCreate.duplicate, true);
    assert.equal(dupCreate.senderWalletBalance, 22500);

    const rawToken = extractRawTokenFromUrl(created.giftUrl);

    // Public preview works without an account
    const preview = await giftLinkService.getPublicGiftLinkPreview(rawToken);
    assert.equal(preview.senderName, "Amina Yusuf");
    assert.equal(preview.amount, 7500);
    assert.equal(preview.occasion, "Birthday");
    assert.equal(preview.message, "Celebrate big today!");
    assert.equal(preview.giftStatus, "PENDING");
    assert.equal(preview.claimable, true);
    assert.equal(preview.senderPhone, undefined);

    // Branded HTML preview page renders safely, displays Recipient Name, escapes XSS, and is 100% CSP-compliant
    const { CLAIM_CLIENT_JS } = require("../routes/giftLinkPublic.routes");
    assert.doesNotThrow(() => new Function(CLAIM_CLIENT_JS), "External /gift/claim.js must be valid JavaScript");
    const html = renderGiftHtml({
      gift: {
        ...preview,
        intendedRecipientName: "Zainab NewUser",
        message: '<script>alert("xss")</script>',
      },
      token: rawToken,
    });
    assert.ok(html.includes("SERVICEPAY GIFT LINK"));
    assert.ok(html.includes("For Zainab NewUser"));
    assert.ok(html.includes("₦7,500"));
    assert.ok(html.includes("New to ServicePay"));
    assert.ok(html.includes('<script src="/gift/claim.js" defer></script>'));
    assert.ok(!html.includes('<script>alert("xss")</script>'));
    assert.ok(!/\sonclick=|\sonsubmit=/i.test(html), "Must not use inline onclick/onsubmit blocked by Helmet CSP");
    assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), "Must not use inline <script> blocked by Helmet CSP");

    // New user registers (starting balance 0)
    const newRecipient = await createCustomer({
      fullName: "Zainab NewUser",
      phone: "08099990001",
      email: "zainab.new@example.com",
      walletBalance: 0,
    });

    // Request phone-ownership OTP
    const otpReq = await giftLinkService.requestClaimOtp({
      token: rawToken,
      recipientId: newRecipient._id,
      exposeTestCode: true,
    });
    assert.match(otpReq.verificationCode, /^\d{6}$/);

    // Wrong OTP is rejected and does not credit wallet
    await assert.rejects(
      () =>
        giftLinkService.claimGiftLink({
          token: rawToken,
          recipientId: newRecipient._id,
          otpCode: "000000",
          claimIdempotencyKey: "claim-key-wrong",
        }),
      (err) => err.code === "INVALID_CLAIM_OTP"
    );

    // Correct OTP claims atomically
    const claimed = await giftLinkService.claimGiftLink({
      token: rawToken,
      recipientId: newRecipient._id,
      otpCode: otpReq.verificationCode,
      claimIdempotencyKey: "claim-key-001",
    });
    assert.equal(claimed.duplicate, false);
    assert.equal(claimed.gift.giftStatus, "CLAIMED");
    assert.equal(claimed.gift.status, "SUCCESS");
    assert.equal(claimed.recipientWalletBalance, 7500);

    // Notifications sent to BOTH sender and recipient
    const [senderNotifs, recipientNotifs] = await Promise.all([
      Notification.find({ userId: sender._id, title: "Gift Link Claimed" }).lean(),
      Notification.find({ userId: newRecipient._id, title: "Cash Gift Claimed!" }).lean(),
    ]);
    assert.equal(senderNotifs.length, 1);
    assert.equal(recipientNotifs.length, 1);

    // Wallet & ledger reconciliation
    await assertWalletMatchesLedger(sender._id, 30000);
    await assertWalletMatchesLedger(newRecipient._id, 0);
  });

  it("2. Existing user claims intended-phone Gift Link; wrong phone and self-claim are blocked", async () => {
    const sender = await createCustomer({
      fullName: "Musa Sender",
      phone: "08022221111",
      email: "musa.s@example.com",
      walletBalance: 15000,
    });
    const intended = await createCustomer({
      fullName: "Fatima Intended",
      phone: "08044445555",
      email: "fatima.i@example.com",
      walletBalance: 2000,
    });
    const wrongUser = await createCustomer({
      fullName: "Wrong Person",
      phone: "08077778888",
      email: "wrong.p@example.com",
      walletBalance: 1000,
    });

    const created = await giftLinkService.createGiftLink({
      senderId: sender._id,
      amount: 3000,
      occasion: "Thank You",
      message: "Thanks for your help",
      intendedRecipientPhone: "08044445555",
      intendedRecipientName: "Fatima",
      pin: "1234",
      idempotencyKey: "gl-create-002",
    });
    const rawToken = extractRawTokenFromUrl(created.giftUrl);

    // Self-claim blocked
    await assert.rejects(
      () =>
        giftLinkService.requestClaimOtp({
          token: rawToken,
          recipientId: sender._id,
          exposeTestCode: true,
        }),
      (err) => err.code === "SELF_CLAIM_NOT_ALLOWED"
    );

    // Wrong phone blocked
    await assert.rejects(
      () =>
        giftLinkService.requestClaimOtp({
          token: rawToken,
          recipientId: wrongUser._id,
          exposeTestCode: true,
        }),
      (err) => err.code === "RECIPIENT_PHONE_MISMATCH"
    );

    // Intended existing user succeeds
    const otpReq = await giftLinkService.requestClaimOtp({
      token: rawToken,
      recipientId: intended._id,
      exposeTestCode: true,
    });
    const claimed = await giftLinkService.claimGiftLink({
      token: rawToken,
      recipientId: intended._id,
      otpCode: otpReq.verificationCode,
      claimIdempotencyKey: "claim-key-002",
    });
    assert.equal(claimed.recipientWalletBalance, 5000);

    // Duplicate claim with same key returns idempotent duplicate:true (no double credit!)
    const dupClaim = await giftLinkService.claimGiftLink({
      token: rawToken,
      recipientId: intended._id,
      otpCode: otpReq.verificationCode,
      claimIdempotencyKey: "claim-key-002",
    });
    assert.equal(dupClaim.duplicate, true);
    assert.equal(dupClaim.recipientWalletBalance, 5000);

    // Second user cannot claim already-claimed link
    await assert.rejects(
      () =>
        giftLinkService.claimGiftLink({
          token: rawToken,
          recipientId: wrongUser._id,
          otpCode: "123456",
          claimIdempotencyKey: "claim-key-002-b",
        }),
      (err) => err.code === "GIFT_ALREADY_CLAIMED"
    );

    await assertWalletMatchesLedger(sender._id, 15000);
    await assertWalletMatchesLedger(intended._id, 2000);
    await assertWalletMatchesLedger(wrongUser._id, 1000);
  });

  it("3. Concurrent claim race: exactly ONE claim succeeds and wallet is credited only once", async () => {
    const sender = await createCustomer({
      fullName: "Race Sender",
      phone: "08010000001",
      email: "race.s@example.com",
      walletBalance: 50000,
    });
    const recipient = await createCustomer({
      fullName: "Race Recipient",
      phone: "08010000002",
      email: "race.r@example.com",
      walletBalance: 1000,
    });

    const created = await giftLinkService.createGiftLink({
      senderId: sender._id,
      amount: 10000,
      occasion: "Congratulations",
      pin: "1234",
      idempotencyKey: "gl-race-001",
    });
    const rawToken = extractRawTokenFromUrl(created.giftUrl);
    const otpReq = await giftLinkService.requestClaimOtp({
      token: rawToken,
      recipientId: recipient._id,
      exposeTestCode: true,
    });

    // Fire 5 simultaneous claim requests with distinct keys
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, idx) =>
        giftLinkService.claimGiftLink({
          token: rawToken,
          recipientId: recipient._id,
          otpCode: otpReq.verificationCode,
          claimIdempotencyKey: `race-claim-${idx}`,
        })
      )
    );

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1, "Exactly one concurrent claim must succeed");
    assert.equal(rejected.length, 4, "Remaining 4 concurrent claims must be rejected");

    const recAfter = await User.findById(recipient._id).lean();
    assert.equal(recAfter.walletBalance, 11000, "Recipient must be credited exactly once");

    await assertWalletMatchesLedger(sender._id, 50000);
    await assertWalletMatchesLedger(recipient._id, 1000);
  });

  it("4. Sender cancellation refunds atomically; claimed gifts can NEVER be cancelled or refunded", async () => {
    const sender = await createCustomer({
      fullName: "Cancel Sender",
      phone: "08020000001",
      email: "cancel.s@example.com",
      walletBalance: 25000,
    });
    const recipient = await createCustomer({
      fullName: "Cancel Recipient",
      phone: "08020000002",
      email: "cancel.r@example.com",
      walletBalance: 500,
    });

    // Gift A: cancel while pending -> refunded cleanly
    const giftA = await giftLinkService.createGiftLink({
      senderId: sender._id,
      amount: 4000,
      occasion: "Just Because",
      pin: "1234",
      idempotencyKey: "gl-cancel-a",
    });
    assert.equal(giftA.senderWalletBalance, 21000);

    const cancelled = await giftLinkService.cancelGiftLink({
      senderId: sender._id,
      giftIdOrReference: giftA.gift.reference,
    });
    assert.equal(cancelled.duplicate, false);
    assert.equal(cancelled.gift.giftStatus, "CANCELLED");
    assert.equal(cancelled.senderWalletBalance, 25000);

    // Duplicate cancel does NOT refund twice!
    const dupCancel = await giftLinkService.cancelGiftLink({
      senderId: sender._id,
      giftIdOrReference: giftA.gift.reference,
    });
    assert.equal(dupCancel.duplicate, true);
    assert.equal(dupCancel.senderWalletBalance, 25000);

    // Cancelled link cannot be claimed
    const tokenA = extractRawTokenFromUrl(giftA.giftUrl);
    await assert.rejects(
      () =>
        giftLinkService.requestClaimOtp({
          token: tokenA,
          recipientId: recipient._id,
          exposeTestCode: true,
        }),
      (err) => err.code === "GIFT_CANCELLED"
    );

    // Gift B: claimed -> cancel MUST fail with 409 GIFT_ALREADY_CLAIMED
    const giftB = await giftLinkService.createGiftLink({
      senderId: sender._id,
      amount: 6000,
      occasion: "Wedding",
      pin: "1234",
      idempotencyKey: "gl-cancel-b",
    });
    const tokenB = extractRawTokenFromUrl(giftB.giftUrl);
    const otpB = await giftLinkService.requestClaimOtp({
      token: tokenB,
      recipientId: recipient._id,
      exposeTestCode: true,
    });
    await giftLinkService.claimGiftLink({
      token: tokenB,
      recipientId: recipient._id,
      otpCode: otpB.verificationCode,
      claimIdempotencyKey: "claim-b-001",
    });

    await assert.rejects(
      () =>
        giftLinkService.cancelGiftLink({
          senderId: sender._id,
          giftIdOrReference: giftB.gift.reference,
        }),
      (err) => err.code === "GIFT_ALREADY_CLAIMED"
    );

    await assertWalletMatchesLedger(sender._id, 25000);
    await assertWalletMatchesLedger(recipient._id, 500);
  });

  it("5. Expired Gift Links cannot be claimed and refund safely via lazy check or batch sweep", async () => {
    const sender = await createCustomer({
      fullName: "Expiry Sender",
      phone: "08030000001",
      email: "expiry.s@example.com",
      walletBalance: 20000,
    });
    const recipient = await createCustomer({
      fullName: "Expiry Recipient",
      phone: "08030000002",
      email: "expiry.r@example.com",
      walletBalance: 0,
    });

    const pastDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    const created = await giftLinkService.createGiftLink({
      senderId: sender._id,
      amount: 5000,
      occasion: "Eid Mubarak",
      expiryDays: 1,
      pin: "1234",
      idempotencyKey: "gl-expire-001",
      now: pastDate,
    });
    const rawToken = extractRawTokenFromUrl(created.giftUrl);

    // Attempting to claim after expiry rejects and refunds atomically
    await assert.rejects(
      () =>
        giftLinkService.requestClaimOtp({
          token: rawToken,
          recipientId: recipient._id,
          exposeTestCode: true,
        }),
      (err) => err.code === "GIFT_EXPIRED"
    );

    const senderAfter = await User.findById(sender._id).lean();
    assert.equal(senderAfter.walletBalance, 20000);

    // Running batch sweep afterward does NOT double refund
    const sweep = await giftLinkService.sweepExpiredGiftLinks();
    assert.equal(sweep.refundedCount, 0);
    const senderAfterSweep = await User.findById(sender._id).lean();
    assert.equal(senderAfterSweep.walletBalance, 20000);

    // Preview shows REFUNDED and claimable: false
    const preview = await giftLinkService.getPublicGiftLinkPreview(rawToken);
    assert.equal(preview.giftStatus, "REFUNDED");
    assert.equal(preview.claimable, false);

    await assertWalletMatchesLedger(sender._id, 20000);
  });

  it("6. Invalid links, insufficient balance, wrong PIN, and Admin Gift Link analytics/filters", async () => {
    const sender = await createCustomer({
      fullName: "Admin Analytics Sender",
      phone: "08040000001",
      email: "analytics.s@example.com",
      walletBalance: 10000,
    });

    // Invalid link -> 404
    await assert.rejects(
      () => giftLinkService.getPublicGiftLinkPreview("short"),
      (err) => err.statusCode === 404
    );
    await assert.rejects(
      () => giftLinkService.getPublicGiftLinkPreview("nonexistent-token-1234567890abcdef"),
      (err) => err.statusCode === 404
    );

    // Wrong PIN -> rejected, balance unchanged
    await assert.rejects(
      () =>
        giftLinkService.createGiftLink({
          senderId: sender._id,
          amount: 2000,
          occasion: "Birthday",
          pin: "9999",
          idempotencyKey: "gl-bad-pin",
        }),
      (err) => err.statusCode === 400 || err.statusCode === 401
    );

    // Insufficient balance -> rejected, balance unchanged
    await assert.rejects(
      () =>
        giftLinkService.createGiftLink({
          senderId: sender._id,
          amount: 50000,
          occasion: "Birthday",
          pin: "1234",
          idempotencyKey: "gl-low-bal",
        }),
      (err) => err.code === "INSUFFICIENT_BALANCE"
    );

    // Create 1 active link for Admin analytics verification
    await giftLinkService.createGiftLink({
      senderId: sender._id,
      amount: 2500,
      occasion: "Birthday",
      pin: "1234",
      idempotencyKey: "gl-admin-001",
    });

    const overview = await cashGiftService.getAdminOverview();
    assert.equal(overview.giftLinks.totalLinks, 1);
    assert.equal(overview.giftLinks.pendingCount, 1);
    assert.equal(overview.giftLinks.pendingReservedVolume, 2500);

    const listLinks = await cashGiftService.listAdminGifts({
      deliveryMode: "LINK",
      giftStatus: "PENDING",
    });
    assert.equal(listLinks.gifts.length, 1);
    assert.equal(listLinks.gifts[0].deliveryMode, "LINK");
    assert.equal(listLinks.gifts[0].giftStatus, "PENDING");

    await assertWalletMatchesLedger(sender._id, 10000);
  });
});
