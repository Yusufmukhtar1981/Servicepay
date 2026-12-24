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
const { renderGiftHtml, CLAIM_CLIENT_JS } = require("../routes/giftLinkPublic.routes");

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
  assert.equal(
    actual,
    expected,
    `Wallet/ledger mismatch for user ${user.fullName}: actual=${actual} expected=${expected}`
  );
}

describe("ServicePay Cash Gift Upgrade — OTP-Free Claiming, Bulk Campaigns, Concurrency & Refunds", () => {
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

  it("1. Creates a ₦10,000 campaign with ₦1,000 per recipient (10 max) and validates monetary math server-side", async () => {
    const sender = await createCustomer({
      fullName: "Amina Yusuf",
      phone: "08011110001",
      email: "amina.bulk1@example.com",
      walletBalance: 25000,
    });

    // Reject non-divisible budget (₦10,000 / ₦3,000)
    await assert.rejects(
      () =>
        giftLinkService.createGiftLink({
          senderId: sender._id,
          totalBudget: 10000,
          amountPerPerson: 3000,
          occasion: "Eid Mubarak",
          description: "Invalid split test",
          pin: "1234",
          idempotencyKey: "bulk-bad-div-001",
        }),
      (err) => err.code === "BUDGET_NOT_DIVISIBLE"
    );

    // Reject mismatched maxRecipients sent by untrusted client
    await assert.rejects(
      () =>
        giftLinkService.createGiftLink({
          senderId: sender._id,
          totalBudget: 10000,
          amountPerPerson: 1000,
          maxRecipients: 12,
          occasion: "Eid Mubarak",
          pin: "1234",
          idempotencyKey: "bulk-bad-count-001",
        }),
      (err) => err.code === "RECIPIENT_COUNT_MISMATCH"
    );

    // Reject insufficient wallet balance
    await assert.rejects(
      () =>
        giftLinkService.createGiftLink({
          senderId: sender._id,
          totalBudget: 30000,
          amountPerPerson: 1000,
          occasion: "Eid Mubarak",
          pin: "1234",
          idempotencyKey: "bulk-low-bal-001",
        }),
      (err) => err.code === "INSUFFICIENT_BALANCE"
    );

    // Valid ₦10,000 campaign with ₦1,000 per recipient (auto-calculates 10 recipients)
    const created = await giftLinkService.createGiftLink({
      senderId: sender._id,
      totalBudget: 10000,
      amountPerPerson: 1000,
      occasion: "Eid Mubarak",
      description: "Eid Mubarak to the whole team!",
      expiryDays: 7,
      pin: "1234",
      idempotencyKey: "bulk-valid-001",
    });

    assert.equal(created.duplicate, false);
    assert.equal(created.gift.isCampaign, true);
    assert.equal(created.gift.totalBudget, 10000);
    assert.equal(created.gift.amountPerPerson, 1000);
    assert.equal(created.gift.maxRecipients, 10);
    assert.equal(created.gift.remainingRecipients, 10);
    assert.equal(created.gift.remainingBudget, 10000);
    assert.equal(created.gift.amountClaimed, 0);
    assert.equal(created.gift.successfulClaimsCount, 0);
    assert.equal(created.gift.campaignStatus, "ACTIVE");
    assert.equal(created.senderWalletBalance, 15000);
    assert.ok(created.giftUrl.includes("/gift/"));
    assert.ok(created.shareText.includes("₦1,000"));

    // Idempotent duplicate creation must NOT debit again
    const dup = await giftLinkService.createGiftLink({
      senderId: sender._id,
      totalBudget: 10000,
      amountPerPerson: 1000,
      occasion: "Eid Mubarak",
      description: "Eid Mubarak to the whole team!",
      expiryDays: 7,
      pin: "1234",
      idempotencyKey: "bulk-valid-001",
    });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.senderWalletBalance, 15000);

    await assertWalletMatchesLedger(sender._id, 25000);
  });

  it("2. Public Gift Link preview and HTML have ZERO 6-digit OTP UI, working New to ServicePay tab, and zero sensitive leaks", async () => {
    const sender = await createCustomer({
      fullName: "Amina Yusuf",
      phone: "08011110002",
      email: "amina.html@example.com",
      walletBalance: 50000,
    });

    const created = await giftLinkService.createGiftLink({
      senderId: sender._id,
      totalBudget: 10000,
      amountPerPerson: 1000,
      occasion: "Birthday",
      description: "Enjoy a coffee on me!",
      pin: "1234",
      idempotencyKey: "bulk-html-001",
    });

    const rawToken = extractRawTokenFromUrl(created.giftUrl);
    const preview = await giftLinkService.getPublicGiftLinkPreview(rawToken);
    assert.equal(preview.claimable, true);
    assert.equal(preview.otpRequired, false);
    assert.equal(preview.amountPerPerson, 1000);
    assert.equal(preview.maxRecipients, 10);
    assert.equal(preview.remainingRecipients, 10);
    assert.equal(preview.campaignStatus, "ACTIVE");
    // Sensitive fields must never leak in public preview
    assert.equal(preview.senderPhone, undefined);
    assert.equal(preview.walletBalance, undefined);
    assert.equal(preview.claims, undefined);

    const html = renderGiftHtml({ gift: preview, token: rawToken });
    assert.ok(html.includes("10 of 10 gifts remaining"));
    assert.ok(html.includes("New to ServicePay"));
    assert.ok(html.includes('id="tabRegister"'));
    assert.ok(html.includes('id="registerForm"'));
    assert.ok(html.includes('id="confirmClaimSection"'));
    assert.ok(html.includes('<script src="/gift/claim.js?v=3" defer></script>'));
    assert.ok(!html.includes("onclick="), "Must remain CSP-compliant with no inline onclick");
    assert.ok(!html.includes("otpSection"), "6-digit OTP section must be completely removed");
    assert.ok(!html.includes("request-otp"), "HTML must not reference OTP request endpoint");
    assert.ok(!CLAIM_CLIENT_JS.includes("request-otp"), "Client JS must not call OTP endpoint");
    assert.ok(!CLAIM_CLIENT_JS.includes("otpCode"), "Client JS must not send otpCode");
    assert.ok(CLAIM_CLIENT_JS.includes("tabRegister.addEventListener('click'"));
    assert.ok(CLAIM_CLIENT_JS.includes("DOMContentLoaded"));
  });

  it("3. 10 different accounts (existing + newly registered) claim ₦1,000 each without OTP, 11th is blocked, duplicate is blocked", async () => {
    const sender = await createCustomer({
      fullName: "Ibrahim Musa",
      phone: "08022220000",
      email: "ibrahim.10@example.com",
      walletBalance: 50000,
    });

    const created = await giftLinkService.createGiftLink({
      senderId: sender._id,
      totalBudget: 10000,
      amountPerPerson: 1000,
      occasion: "Congratulations",
      description: "First 10 people get ₦1,000!",
      pin: "1234",
      idempotencyKey: "bulk-10-claims-001",
    });

    const rawToken = extractRawTokenFromUrl(created.giftUrl);

    // 5 existing accounts + 5 newly registered accounts (created right before claiming)
    const recipients = [];
    for (let i = 1; i <= 5; i++) {
      recipients.push(
        await createCustomer({
          fullName: `Existing User ${i}`,
          phone: `0803333000${i}`,
          email: `existing${i}@example.com`,
          walletBalance: 500,
        })
      );
    }

    // Existing users 1..5 claim without OTP
    for (let i = 0; i < 5; i++) {
      const rec = recipients[i];
      const res = await giftLinkService.claimGiftLink({
        token: rawToken,
        recipientId: rec._id,
        claimIdempotencyKey: `claim-existing-${i + 1}`,
      });
      assert.equal(res.duplicate, false);
      assert.equal(res.claimedAmount, 1000);
      assert.equal(res.recipientWalletBalance, 1500);
      assert.equal(res.gift.direction, "RECEIVED");
      assert.equal(res.gift.amount, 1000);
      // Recipient cannot see other recipients' claims or sender share URL
      assert.equal(res.gift.giftUrl, null);
      assert.equal(res.gift.claims.length, 1);
      await assertWalletMatchesLedger(rec._id, 500);
    }

    // Same account attempting to claim twice with a new key MUST be blocked
    await assert.rejects(
      () =>
        giftLinkService.claimGiftLink({
          token: rawToken,
          recipientId: recipients[0]._id,
          claimIdempotencyKey: "claim-existing-1-second-attempt",
        }),
      (err) => err.code === "ALREADY_CLAIMED_BY_YOU"
    );

    // Idempotent replay with the EXACT same key returns duplicate: true without double-crediting
    const replay = await giftLinkService.claimGiftLink({
      token: rawToken,
      recipientId: recipients[0]._id,
      claimIdempotencyKey: "claim-existing-1",
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.recipientWalletBalance, 1500);
    await assertWalletMatchesLedger(recipients[0]._id, 500);

    // 5 newly registered accounts claim (6..10)
    for (let i = 6; i <= 10; i++) {
      const newUser = await createCustomer({
        fullName: `New User ${i}`,
        phone: `080333300${String(i).padStart(2, "0")}`,
        email: `newuser${i}@example.com`,
        walletBalance: 0,
      });
      recipients.push(newUser);
      const res = await giftLinkService.claimGiftLink({
        token: rawToken,
        recipientId: newUser._id,
        claimIdempotencyKey: `claim-new-${i}`,
      });
      assert.equal(res.duplicate, false);
      assert.equal(res.claimedAmount, 1000);
      assert.equal(res.recipientWalletBalance, 1000);
      assert.equal(res.campaignCompleted, i === 10);
      await assertWalletMatchesLedger(newUser._id, 0);
    }

    // 11th account MUST be blocked because campaign is COMPLETED
    const eleventh = await createCustomer({
      fullName: "Eleventh Person",
      phone: "08033330011",
      email: "eleventh@example.com",
      walletBalance: 200,
    });
    await assert.rejects(
      () =>
        giftLinkService.claimGiftLink({
          token: rawToken,
          recipientId: eleventh._id,
          claimIdempotencyKey: "claim-11th",
        }),
      (err) => err.code === "GIFT_ALREADY_CLAIMED"
    );
    await assertWalletMatchesLedger(eleventh._id, 200);

    // Verify sender dashboard view shows COMPLETED, 10/10 claims, ₦0 remaining, and all 10 recipients
    const senderDetails = await cashGiftService.getCustomerGiftByIdOrReference({
      userId: sender._id,
      idOrReference: created.gift.reference,
    });
    assert.equal(senderDetails.campaignStatus, "COMPLETED");
    assert.equal(senderDetails.successfulClaimsCount, 10);
    assert.equal(senderDetails.remainingRecipients, 0);
    assert.equal(senderDetails.amountClaimed, 10000);
    assert.equal(senderDetails.remainingBudget, 0);
    assert.equal(senderDetails.canCancel, false);
    assert.equal(senderDetails.claims.length, 10);

    // Verify recipient's Received Gifts list includes the bulk campaign
    const rec6List = await cashGiftService.listCustomerGifts({
      userId: recipients[5]._id,
      scope: "received",
    });
    assert.equal(rec6List.gifts.length, 1);
    assert.equal(rec6List.gifts[0].amount, 1000);
    assert.equal(rec6List.gifts[0].direction, "RECEIVED");

    // Verify notifications: 10 claim notifications + 1 completion notification for sender
    const senderNotifs = await Notification.find({ userId: sender._id }).lean();
    assert.equal(senderNotifs.length, 11);
    assert.ok(senderNotifs.some((n) => n.title === "Cash Gift Campaign Completed!"));
    const recNotifs = await Notification.find({ userId: recipients[9]._id }).lean();
    assert.equal(recNotifs.length, 1);

    await assertWalletMatchesLedger(sender._id, 50000);
  });

  it("4. Simultaneous concurrent claims never overspend, never exceed maxRecipients, and never double-credit", async () => {
    const sender = await createCustomer({
      fullName: "Concurrent Sender",
      phone: "08044440000",
      email: "conc.sender@example.com",
      walletBalance: 50000,
    });

    const created = await giftLinkService.createGiftLink({
      senderId: sender._id,
      totalBudget: 10000,
      amountPerPerson: 1000,
      occasion: "Just Because",
      pin: "1234",
      idempotencyKey: "bulk-conc-001",
    });
    const rawToken = extractRawTokenFromUrl(created.giftUrl);

    // Create 15 distinct recipients and fire all 15 claims simultaneously
    const racers = [];
    for (let i = 1; i <= 15; i++) {
      racers.push(
        await createCustomer({
          fullName: `Racer ${i}`,
          phone: `080444400${String(i).padStart(2, "0")}`,
          email: `racer${i}@example.com`,
          walletBalance: 0,
        })
      );
    }

    // Also include 3 duplicate concurrent attempts by Racer 1
    const allPromises = [
      ...racers.map((u, idx) =>
        giftLinkService.claimGiftLink({
          token: rawToken,
          recipientId: u._id,
          claimIdempotencyKey: `race-key-${idx}`,
        })
      ),
      giftLinkService.claimGiftLink({
        token: rawToken,
        recipientId: racers[0]._id,
        claimIdempotencyKey: "race-dup-a",
      }),
      giftLinkService.claimGiftLink({
        token: rawToken,
        recipientId: racers[0]._id,
        claimIdempotencyKey: "race-dup-b",
      }),
    ];

    const settled = await Promise.allSettled(allPromises);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");

    assert.equal(fulfilled.length, 10, `Expected exactly 10 winners, got ${fulfilled.length}`);
    assert.equal(rejected.length, 7, `Expected exactly 7 rejections, got ${rejected.length}`);

    const updatedDoc = await CashGift.findById(created.gift.id).lean();
    assert.equal(updatedDoc.successfulClaimsCount, 10);
    assert.equal(updatedDoc.remainingRecipients, 0);
    assert.equal(updatedDoc.amountClaimed, 10000);
    assert.equal(updatedDoc.remainingBudget, 0);
    assert.equal(updatedDoc.campaignStatus, "COMPLETED");
    assert.equal(updatedDoc.claims.length, 10);

    // Sum of all racer wallet balances MUST equal exactly ₦10,000
    const racerUsers = await User.find({ _id: { $in: racers.map((r) => r._id) } }).lean();
    const totalDistributed = racerUsers.reduce((sum, u) => sum + Number(u.walletBalance), 0);
    assert.equal(totalDistributed, 10000);
    for (const u of racerUsers) {
      assert.ok(u.walletBalance === 0 || u.walletBalance === 1000);
      await assertWalletMatchesLedger(u._id, 0);
    }
    await assertWalletMatchesLedger(sender._id, 50000);
  });

  it("5. Cancellation after partial claims refunds ONLY unused reserved balance idempotently", async () => {
    const sender = await createCustomer({
      fullName: "Cancel Sender",
      phone: "08055550000",
      email: "cancel.sender@example.com",
      walletBalance: 20000,
    });

    const created = await giftLinkService.createGiftLink({
      senderId: sender._id,
      totalBudget: 10000,
      amountPerPerson: 1000,
      occasion: "Thank You",
      pin: "1234",
      idempotencyKey: "bulk-cancel-001",
    });
    const rawToken = extractRawTokenFromUrl(created.giftUrl);

    // 3 recipients claim ₦3,000 total
    for (let i = 1; i <= 3; i++) {
      const rec = await createCustomer({
        fullName: `Partial Rec ${i}`,
        phone: `0805555000${i}`,
        email: `partial${i}@example.com`,
        walletBalance: 0,
      });
      await giftLinkService.claimGiftLink({
        token: rawToken,
        recipientId: rec._id,
        claimIdempotencyKey: `partial-claim-${i}`,
      });
      await assertWalletMatchesLedger(rec._id, 0);
    }

    // Sender cancels — unused ₦7,000 must be refunded, ₦3,000 stays with recipients
    const cancelled = await giftLinkService.cancelGiftLink({
      senderId: sender._id,
      giftIdOrReference: created.gift.reference,
    });
    assert.equal(cancelled.duplicate, false);
    assert.equal(cancelled.refundedAmount, 7000);
    assert.equal(cancelled.senderWalletBalance, 17000);
    assert.equal(cancelled.gift.campaignStatus, "CANCELLED");
    assert.equal(cancelled.gift.remainingBudget, 0);
    assert.equal(cancelled.gift.remainingRecipients, 0);
    assert.equal(cancelled.gift.amountClaimed, 3000);
    assert.equal(cancelled.gift.successfulClaimsCount, 3);
    assert.equal(cancelled.gift.canCancel, false);

    // Repeat cancel is strictly idempotent (no double refund)
    const repeatCancel = await giftLinkService.cancelGiftLink({
      senderId: sender._id,
      giftIdOrReference: created.gift.reference,
    });
    assert.equal(repeatCancel.duplicate, true);
    assert.equal(repeatCancel.senderWalletBalance, 17000);

    // 4th recipient cannot claim after cancellation
    const fourth = await createCustomer({
      fullName: "Late Rec 4",
      phone: "08055550004",
      email: "late4@example.com",
      walletBalance: 0,
    });
    await assert.rejects(
      () =>
        giftLinkService.claimGiftLink({
          token: rawToken,
          recipientId: fourth._id,
          claimIdempotencyKey: "late-4",
        }),
      (err) => err.code === "GIFT_CANCELLED"
    );

    await assertWalletMatchesLedger(sender._id, 20000);
  });

  it("6. Campaign expiry refunds ONLY remaining unused balance idempotently", async () => {
    const sender = await createCustomer({
      fullName: "Expiry Sender",
      phone: "08066660000",
      email: "expiry.sender@example.com",
      walletBalance: 20000,
    });

    const created = await giftLinkService.createGiftLink({
      senderId: sender._id,
      totalBudget: 10000,
      amountPerPerson: 1000,
      occasion: "Wedding",
      expiryDays: 2,
      pin: "1234",
      idempotencyKey: "bulk-expiry-001",
    });
    const rawToken = extractRawTokenFromUrl(created.giftUrl);

    // 2 recipients claim ₦2,000 before expiry
    for (let i = 1; i <= 2; i++) {
      const rec = await createCustomer({
        fullName: `Early Rec ${i}`,
        phone: `0806666000${i}`,
        email: `early${i}@example.com`,
        walletBalance: 0,
      });
      await giftLinkService.claimGiftLink({
        token: rawToken,
        recipientId: rec._id,
        claimIdempotencyKey: `early-claim-${i}`,
      });
    }

    // Fast-forward expiry into the past and sweep
    const past = new Date(Date.now() - 60_000);
    await CashGift.updateOne({ _id: created.gift.id }, { $set: { expiresAt: past } });

    const sweep1 = await giftLinkService.sweepExpiredGiftLinks();
    assert.equal(sweep1.refundedCount, 1);

    // Second sweep must be a safe no-op
    const sweep2 = await giftLinkService.sweepExpiredGiftLinks();
    assert.equal(sweep2.refundedCount, 0);

    const senderNow = await User.findById(sender._id).lean();
    assert.equal(senderNow.walletBalance, 18000); // 20000 - 10000 + 8000 unused refund

    const giftDoc = await CashGift.findById(created.gift.id).lean();
    assert.equal(giftDoc.campaignStatus, "EXPIRED");
    assert.equal(giftDoc.refundedAmount, 8000);
    assert.equal(giftDoc.amountClaimed, 2000);
    assert.equal(giftDoc.remainingBudget, 0);

    await assertWalletMatchesLedger(sender._id, 20000);
  });

  it("7. Preserves legacy single-recipient Gift Links and optional no-expiry campaigns", async () => {
    const sender = await createCustomer({
      fullName: "Legacy Sender",
      phone: "08077770000",
      email: "legacy.sender@example.com",
      walletBalance: 30000,
    });
    const recipient = await createCustomer({
      fullName: "Legacy Recipient",
      phone: "08077770001",
      email: "legacy.rec@example.com",
      walletBalance: 1000,
    });

    // Legacy single-recipient call (passes only `amount`, no `totalBudget`/`maxRecipients`)
    const single = await giftLinkService.createGiftLink({
      senderId: sender._id,
      amount: 2500,
      occasion: "Birthday",
      message: "Happy Birthday!",
      intendedRecipientPhone: "08077770001",
      noExpiry: true,
      pin: "1234",
      idempotencyKey: "legacy-single-001",
    });
    assert.equal(single.gift.isCampaign, false);
    assert.equal(single.gift.maxRecipients, 1);
    assert.equal(single.gift.expiresAt, null);

    // Simulate pre-upgrade legacy DB document missing campaignStatus/remainingRecipients
    await CashGift.updateOne(
      { _id: single.gift.id },
      { $unset: { campaignStatus: "", remainingRecipients: "", remainingBudget: "" } }
    );

    const rawToken = extractRawTokenFromUrl(single.giftUrl);

    // Wrong phone is still rejected
    const wrongUser = await createCustomer({
      fullName: "Wrong Phone",
      phone: "08077779999",
      email: "wrong.phone@example.com",
      walletBalance: 0,
    });
    await assert.rejects(
      () =>
        giftLinkService.claimGiftLink({
          token: rawToken,
          recipientId: wrongUser._id,
          claimIdempotencyKey: "wrong-phone-claim",
        }),
      (err) => err.code === "RECIPIENT_PHONE_MISMATCH"
    );

    // Intended recipient claims seamlessly without OTP
    const claimed = await giftLinkService.claimGiftLink({
      token: rawToken,
      recipientId: recipient._id,
      claimIdempotencyKey: "legacy-single-claim-001",
    });
    assert.equal(claimed.claimedAmount, 2500);
    assert.equal(claimed.recipientWalletBalance, 3500);
    assert.equal(claimed.campaignCompleted, true);

    await assertWalletMatchesLedger(sender._id, 30000);
    await assertWalletMatchesLedger(recipient._id, 1000);
  });
});
