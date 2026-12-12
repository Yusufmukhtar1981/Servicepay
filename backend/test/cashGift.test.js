const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const { MongoMemoryServer } = require("mongodb-memory-server");

const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const LedgerEntry = require("../models/ledgerEntry.model");
const Notification = require("../models/notification.model");
const { CashGift, CashGiftConfig, CashGiftAuditLog } = require("../models/cashGift.model");
const cashGiftService = require("../services/cashGift.service");
const { messageFor } = require("../services/customerPush.service");

let mongod;

async function createCustomer({ fullName, phone, email, walletBalance = 20000, status = "ACTIVE", pin = "1234" }) {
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

describe("ServicePay Cash Gift — Complete 11-Scenario Suite", () => {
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

  it("1 & 11. Successful Cash Gift debits sender once, credits recipient once, and records accurate transaction history", async () => {
    const sender = await createCustomer({
      fullName: "Amina Yusuf",
      phone: "08011112222",
      email: "amina@example.com",
      walletBalance: 25000,
    });
    const recipient = await createCustomer({
      fullName: "Ibrahim Musa",
      phone: "08033334444",
      email: "ibrahim@example.com",
      walletBalance: 5000,
    });
    const bystander = await createCustomer({
      fullName: "Other User",
      phone: "08055556666",
      email: "other@example.com",
      walletBalance: 1000,
    });

    const lookup = await cashGiftService.lookupRecipient({
      senderId: sender._id,
      phone: "08033334444",
    });
    assert.equal(lookup.fullName, "Ibrahim Musa");

    const res = await cashGiftService.sendCashGift({
      senderId: sender._id,
      recipientPhone: "08033334444",
      amount: 5000,
      occasion: "Birthday",
      message: "Happy Birthday Ibrahim!",
      pin: "1234",
      idempotencyKey: "gift-test-key-001",
    });

    assert.equal(res.duplicate, false);
    assert.equal(res.gift.status, "SUCCESS");
    assert.equal(res.gift.amount, 5000);
    assert.equal(res.gift.occasion, "Birthday");
    assert.equal(res.gift.message, "Happy Birthday Ibrahim!");
    assert.equal(res.senderWalletBalance, 20000);

    const [senderAfter, recipientAfter] = await Promise.all([
      User.findById(sender._id).lean(),
      User.findById(recipient._id).lean(),
    ]);
    assert.equal(senderAfter.walletBalance, 20000);
    assert.equal(recipientAfter.walletBalance, 10000);

    // Transaction history accuracy
    const txs = await Transaction.find({ serviceType: "CASH_GIFT" }).lean();
    assert.equal(txs.length, 2);
    const senderTx = txs.find((t) => String(t.customerId) === String(sender._id));
    const recipientTx = txs.find((t) => String(t.customerId) === String(recipient._id));
    assert.equal(senderTx.amount, 5000);
    assert.equal(senderTx.providerResponse.direction, "SENT");
    assert.equal(recipientTx.amount, 5000);
    assert.equal(recipientTx.providerResponse.direction, "RECEIVED");

    // Sent / Received / History & ownership isolation
    const sent = await cashGiftService.listCustomerGifts({ userId: sender._id, scope: "sent" });
    const received = await cashGiftService.listCustomerGifts({ userId: recipient._id, scope: "received" });
    const history = await cashGiftService.listCustomerGifts({ userId: recipient._id, scope: "all" });
    assert.equal(sent.gifts.length, 1);
    assert.equal(received.gifts.length, 1);
    assert.equal(history.gifts[0].direction, "RECEIVED");

    await assert.rejects(
      () => cashGiftService.getCustomerGiftByIdOrReference({
        userId: bystander._id,
        idOrReference: res.gift.id,
      }),
      (err) => err.statusCode === 403 && err.code === "FORBIDDEN"
    );
  });

  it("2. Insufficient wallet balance rejects cleanly with zero debit/credit", async () => {
    const sender = await createCustomer({
      fullName: "Low Balance User",
      phone: "08010000001",
      email: "low@example.com",
      walletBalance: 1500,
    });
    const recipient = await createCustomer({
      fullName: "Recipient User",
      phone: "08010000002",
      email: "rec2@example.com",
      walletBalance: 0,
    });

    await assert.rejects(
      () => cashGiftService.sendCashGift({
        senderId: sender._id,
        recipientPhone: recipient.phone,
        amount: 5000,
        occasion: "Congratulations",
        pin: "1234",
        idempotencyKey: "gift-insuff-001",
      }),
      (err) => err.statusCode === 400 && err.code === "INSUFFICIENT_BALANCE"
    );

    const [s, r] = await Promise.all([
      User.findById(sender._id).lean(),
      User.findById(recipient._id).lean(),
    ]);
    assert.equal(s.walletBalance, 1500);
    assert.equal(r.walletBalance, 0);
  });

  it("3. Invalid or inactive recipient rejects cleanly", async () => {
    const sender = await createCustomer({
      fullName: "Sender",
      phone: "08020000001",
      email: "s3@example.com",
      walletBalance: 10000,
    });
    await createCustomer({
      fullName: "Suspended User",
      phone: "08020000002",
      email: "susp@example.com",
      status: "SUSPENDED",
    });

    await assert.rejects(
      () => cashGiftService.lookupRecipient({ senderId: sender._id, phone: "08099999999" }),
      (err) => err.statusCode === 404 && err.code === "RECIPIENT_NOT_FOUND"
    );

    await assert.rejects(
      () => cashGiftService.sendCashGift({
        senderId: sender._id,
        recipientPhone: "08020000002",
        amount: 1000,
        occasion: "Wedding",
        pin: "1234",
        idempotencyKey: "gift-inelig-001",
      }),
      (err) => err.statusCode === 403 && err.code === "RECIPIENT_INELIGIBLE"
    );
  });

  it("4. Sending to own account is blocked", async () => {
    const sender = await createCustomer({
      fullName: "Self User",
      phone: "08030000001",
      email: "self@example.com",
      walletBalance: 10000,
    });

    await assert.rejects(
      () => cashGiftService.sendCashGift({
        senderId: sender._id,
        recipientPhone: sender.phone,
        amount: 1000,
        occasion: "Just Because",
        pin: "1234",
        idempotencyKey: "gift-self-001",
      }),
      (err) => err.statusCode === 400 && err.code === "SELF_GIFT_NOT_ALLOWED"
    );
  });

  it("5. Incorrect transaction PIN is rejected with zero debit", async () => {
    const sender = await createCustomer({
      fullName: "Pin Sender",
      phone: "08040000001",
      email: "pin@example.com",
      walletBalance: 10000,
      pin: "4321",
    });
    const recipient = await createCustomer({
      fullName: "Pin Rec",
      phone: "08040000002",
      email: "pinrec@example.com",
      walletBalance: 0,
    });

    await assert.rejects(
      () => cashGiftService.sendCashGift({
        senderId: sender._id,
        recipientPhone: recipient.phone,
        amount: 2000,
        occasion: "Thank You",
        pin: "9999",
        idempotencyKey: "gift-wrongpin-001",
      }),
      (err) => err.statusCode === 400 || err.statusCode === 401
    );

    const s = await User.findById(sender._id).lean();
    assert.equal(s.walletBalance, 10000);
  });

  it("6 & 7. Duplicate request and simulated network timeout retry never double-debit or double-credit", async () => {
    const sender = await createCustomer({
      fullName: "Idem Sender",
      phone: "08050000001",
      email: "idem1@example.com",
      walletBalance: 15000,
    });
    const recipient = await createCustomer({
      fullName: "Idem Rec",
      phone: "08050000002",
      email: "idem2@example.com",
      walletBalance: 2000,
    });

    const first = await cashGiftService.sendCashGift({
      senderId: sender._id,
      recipientPhone: recipient.phone,
      amount: 3000,
      occasion: "Eid Mubarak",
      message: "Eid Mubarak!",
      pin: "1234",
      idempotencyKey: "gift-idem-key-123",
    });

    // Duplicate retry (e.g. client timed out waiting for HTTP response and retried same key)
    const retry = await cashGiftService.sendCashGift({
      senderId: sender._id,
      recipientPhone: recipient.phone,
      amount: 3000,
      occasion: "Eid Mubarak",
      message: "Eid Mubarak!",
      pin: "1234",
      idempotencyKey: "gift-idem-key-123",
    });

    assert.equal(retry.duplicate, true);
    assert.equal(retry.gift.reference, first.gift.reference);

    const [s, r] = await Promise.all([
      User.findById(sender._id).lean(),
      User.findById(recipient._id).lean(),
    ]);
    // Sender decreased EXACTLY ONCE, recipient increased EXACTLY ONCE
    assert.equal(s.walletBalance, 12000);
    assert.equal(r.walletBalance, 5000);

    // Simulated in-flight PENDING timeout lock prevents concurrent duplicate debit
    await CashGift.create({
      reference: "SPG-PENDING-SIM-001",
      idempotencyKey: "gift-pending-timeout-key",
      senderId: sender._id,
      senderName: sender.fullName,
      senderPhone: sender.phone,
      recipientId: recipient._id,
      recipientName: recipient.fullName,
      recipientPhone: recipient.phone,
      amount: 1000,
      occasion: "Birthday",
      status: "PENDING",
    });

    await assert.rejects(
      () => cashGiftService.sendCashGift({
        senderId: sender._id,
        recipientPhone: recipient.phone,
        amount: 1000,
        occasion: "Birthday",
        pin: "1234",
        idempotencyKey: "gift-pending-timeout-key",
      }),
      (err) => err.statusCode === 409 && err.code === "GIFT_IN_PROGRESS"
    );
  });

  it("8. Failed transfer after debit reverses sender balance automatically and marks gift REVERSED", async () => {
    const sender = await createCustomer({
      fullName: "Rev Sender",
      phone: "08060000001",
      email: "rev1@example.com",
      walletBalance: 10000,
    });
    const recipient = await createCustomer({
      fullName: "Rev Rec",
      phone: "08060000002",
      email: "rev2@example.com",
      walletBalance: 4000,
    });

    await assert.rejects(
      () => cashGiftService.sendCashGift({
        senderId: sender._id,
        recipientPhone: recipient.phone,
        amount: 2500,
        occasion: "Wedding",
        pin: "1234",
        idempotencyKey: "gift-fail-rev-001",
        hooks: {
          beforeRecipientCredit: async () => {
            throw new cashGiftService.CashGiftError(
              "Simulated credit failure",
              500,
              "SIMULATED_TRANSFER_FAILURE"
            );
          },
        },
      }),
      (err) => err.code === "SIMULATED_TRANSFER_FAILURE"
    );

    const [s, r, gift] = await Promise.all([
      User.findById(sender._id).lean(),
      User.findById(recipient._id).lean(),
      CashGift.findOne({ idempotencyKey: "gift-fail-rev-001" }).lean(),
    ]);
    assert.equal(s.walletBalance, 10000);
    assert.equal(r.walletBalance, 4000);
    assert.equal(gift.status, "REVERSED");
    assert.ok(gift.reversedAt);
  });

  it("9. Notification delivery creates exact recipient and sender notifications with CASH_GIFT action", async () => {
    const sender = await createCustomer({
      fullName: "Notif Sender",
      phone: "08070000001",
      email: "n1@example.com",
      walletBalance: 10000,
    });
    const recipient = await createCustomer({
      fullName: "Notif Rec",
      phone: "08070000002",
      email: "n2@example.com",
      walletBalance: 0,
    });

    const res = await cashGiftService.sendCashGift({
      senderId: sender._id,
      recipientPhone: recipient.phone,
      amount: 1000,
      occasion: "Thank You",
      pin: "1234",
      idempotencyKey: "gift-notif-001",
    });

    const [recNotif, sendNotif] = await Promise.all([
      Notification.findOne({ userId: recipient._id, referenceType: "CASH_GIFT" }).lean(),
      Notification.findOne({ userId: sender._id, referenceType: "CASH_GIFT" }).lean(),
    ]);

    assert.ok(recNotif);
    assert.equal(recNotif.message, "You received a Cash Gift on ServicePay! Open the app to view your gift.");
    assert.equal(recNotif.action, "CASH_GIFT");
    assert.equal(String(recNotif.referenceId), res.gift.id);

    assert.ok(sendNotif);
    assert.equal(sendNotif.message, "Your Cash Gift has been successfully delivered.");
    assert.equal(sendNotif.action, "CASH_GIFT");
    assert.equal(String(sendNotif.referenceId), res.gift.id);

    const pushRec = messageFor(recNotif, ["tok-1"], true);
    assert.equal(pushRec.notification.body, "You received a Cash Gift on ServicePay! Open the app to view your gift.");
    assert.equal(pushRec.data.action, "CASH_GIFT");

    const pushSend = messageFor(sendNotif, ["tok-2"], false);
    assert.equal(pushSend.notification.body, "Your Cash Gift has been successfully delivered.");
  });

  it("10. Admin reporting, search/date/status filters, and enable/disable toggle with audit logs", async () => {
    const admin = await createCustomer({
      fullName: "Head Office Admin",
      phone: "08080000000",
      email: "admin@example.com",
      walletBalance: 0,
    });
    const sender = await createCustomer({
      fullName: "AdminTest Sender",
      phone: "08080000001",
      email: "as1@example.com",
      walletBalance: 30000,
    });
    const recipient = await createCustomer({
      fullName: "AdminTest Rec",
      phone: "08080000002",
      email: "ar2@example.com",
      walletBalance: 0,
    });

    const okGift = await cashGiftService.sendCashGift({
      senderId: sender._id,
      recipientPhone: recipient.phone,
      amount: 7500,
      occasion: "Birthday",
      pin: "1234",
      idempotencyKey: "gift-admin-ok-1",
    });

    // Also create a reversed gift for reporting verification
    await assert.rejects(() =>
      cashGiftService.sendCashGift({
        senderId: sender._id,
        recipientPhone: recipient.phone,
        amount: 2000,
        occasion: "Wedding",
        pin: "1234",
        idempotencyKey: "gift-admin-rev-1",
        hooks: {
          beforeRecipientCredit: async () => {
            throw new cashGiftService.CashGiftError("Simulated", 500, "SIMULATED_TRANSFER_FAILURE");
          },
        },
      })
    );

    const overview = await cashGiftService.getAdminOverview();
    assert.equal(overview.summary.totalGiftVolume, 7500);
    assert.equal(overview.summary.successfulCount, 1);
    assert.equal(overview.summary.reversedCount, 1);
    assert.equal(overview.analytics.byOccasion[0].occasion, "Birthday");

    const byRef = await cashGiftService.listAdminGifts({ search: okGift.gift.reference });
    assert.equal(byRef.gifts.length, 1);
    const byPhone = await cashGiftService.listAdminGifts({ search: "08080000002", status: "SUCCESS" });
    assert.equal(byPhone.gifts.length, 1);

    // Disable Cash Gift via Admin config
    const updated = await cashGiftService.updateAdminConfig({
      actorId: admin._id,
      actorRole: "HEAD_OFFICE",
      enabled: false,
    });
    assert.equal(updated.enabled, false);

    await assert.rejects(
      () => cashGiftService.sendCashGift({
        senderId: sender._id,
        recipientPhone: recipient.phone,
        amount: 1000,
        occasion: "Just Because",
        pin: "1234",
        idempotencyKey: "gift-disabled-001",
      }),
      (err) => err.statusCode === 503 && err.code === "CASH_GIFT_DISABLED"
    );

    const logs = await cashGiftService.listAdminAuditLogs();
    assert.ok(logs.some((l) => l.action === "CONFIG_UPDATED"));
  });
});
