const Notification = require("../models/notification.model");
const Device = require("../models/customerPushDevice.model");
const User = require("../models/user.model");
const RiderDevice = require("../models/riderDeviceToken.model");
const { decryptToken } = require("./customerPushCredentials.service");

const CHANNEL = "servicepay_notifications";
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const INVALID_CODES = new Set(["messaging/registration-token-not-registered", "messaging/invalid-registration-token"]);
const allowedActions = new Set(["TRANSACTION", "KYC", "SECURITY", "DELIVERY", "MARKETPLACE", "SOLAR", "PHONE", "SUPPORT", "CASH_GIFT"]);

function messageFor(notification, tokens, soundEnabled = false) {
  // No amounts, personal information, OTPs or user-entered text on a lock screen.
  const isCashGift = notification.action === "CASH_GIFT" || notification.type === "CASH_GIFT";
  const isReceivedGift = isCashGift && String(notification.title || "").toLowerCase().includes("received");
  const title = isCashGift ? "ServicePay Cash Gift" : "ServicePay update";
  const body = isCashGift
    ? (isReceivedGift
        ? "You received a Cash Gift on ServicePay! Open the app to view your gift."
        : "Your Cash Gift has been successfully delivered.")
    : "Open ServicePay to view your new notification.";
  return {
    tokens,
    notification: { title, body },
    data: {
      type: "CUSTOMER_NOTIFICATION",
      notificationId: String(notification._id),
      userId: String(notification.userId),
      action: allowedActions.has(notification.action) ? notification.action : "NOTIFICATIONS",
      soundEnabled: soundEnabled ? "true" : "false",
    },
    android: {
      priority: "high", ttl: MAX_AGE_MS, collapseKey: String(notification._id),
      notification: { channelId: soundEnabled ? `${CHANNEL}_audible` : CHANNEL,
        ...(soundEnabled ? { sound: "default" } : {}), tag: String(notification._id) },
    },
  };
}
function deviceSessionActive(device, user, now = Date.now()) {
  if (Number(device.authTokenVersion) !== Number(user.authTokenVersion || 0)) return false;
  if (!device.sessionId) return true;
  return (user.customerRefreshSessions || []).some(session =>
    String(session._id) === device.sessionId && new Date(session.expiresAt).getTime() > now);
}

// Dependency injection permits isolated tests with no database or Firebase.
function createDispatcher({ notifications = Notification, devices = Device, users = User,
  enabled = () => process.env.CUSTOMER_PUSH_DELIVERY_ENABLED === "true",
  riderDevices = RiderDevice,
  messaging = () => require("./riderDeliveryAlert.service").firebaseMessaging(),
  trustedDeviceActive = (...args) =>
    require("./customerRefreshSession.service").trustedDeviceActive(...args),
  decrypt = decryptToken, now = () => new Date() } = {}) {
  let busy = false;
  async function finish(id, state, outcome, extra = {}) {
    await notifications.updateOne({ _id: id, "customerPush.state": "CLAIMED" }, {
      $set: { "customerPush.state": state, "customerPush.outcome": outcome,
        "customerPush.completedAt": now(), ...extra },
    });
  }
  async function dispatch(notification) {
    if (!enabled()) return;
    let attempted = false;
    try {
      const user = await users.findById(notification.userId)
        .select("role status customerDashboardSettings +authTokenVersion +customerRefreshSessions +customerLoginLockedUntil").lean();
      if (!user || user.role !== "CUSTOMER" || user.status !== "ACTIVE" ||
          new Date(user.customerLoginLockedUntil || 0) > now()) {
        return finish(notification._id, "SKIPPED", "INELIGIBLE_ACCOUNT");
      }
      const all = await devices.find({ userId: user._id, active: true,
        lastSeenAt: { $gte: new Date(now().getTime() - 60 * MAX_AGE_MS) } })
        .select("+tokenCiphertext +authTokenVersion +sessionId")
        .sort({ lastSeenAt: -1 }).limit(100).lean();
      const eligible = [];
      for (const device of all) {
        if (!deviceSessionActive(device, user, now().getTime())) continue;
        const session = (user.customerRefreshSessions || [])
          .find(row => String(row._id) === device.sessionId);
        if (session?.biometricDeviceId &&
            !await trustedDeviceActive(user, session.biometricDeviceId)) continue;
        eligible.push(device);
      }
      if (!eligible.length) return finish(notification._id, "SKIPPED", "NO_ACTIVE_DEVICE");
      const client = messaging();
      if (!client) return finish(notification._id, "FAILED", "FIREBASE_UNAVAILABLE");
      const candidates = eligible.map(device => ({ device, token: decrypt(device.tokenCiphertext) }));
      const reserved = new Set((await riderDevices.find({ active: true,
        token: { $in: candidates.map(row => row.token) } }).select("token").lean()).map(row => row.token));
      const sendable = candidates.filter(row => !reserved.has(row.token));
      if (!sendable.length) return finish(notification._id, "SKIPPED", "RIDER_OWNED_DEVICE");
      const tokens = sendable.map(row => row.token);
      // Exactly one provider call per claim, no timeout/error resubmission.
      attempted = true;
      const response = await client.sendEachForMulticast(messageFor(notification, tokens,
        user.customerDashboardSettings?.soundNotifications === true));
      const invalid = response.responses.flatMap((entry, i) =>
        INVALID_CODES.has(entry.error?.code) ? [sendable[i].device._id] : []);
      if (invalid.length) await devices.updateMany({ _id: { $in: invalid } }, { $set: { active: false } });
      return finish(notification._id, response.successCount ? "ACCEPTED" : "FAILED",
        response.successCount ? "FCM_ACCEPTED_NOT_DELIVERED" : "FCM_REJECTED", {
          "customerPush.acceptedCount": response.successCount,
          "customerPush.failedCount": response.failureCount,
        });
    } catch (_) {
      // A crash or transport error cannot prove that Firebase did not accept it.
      await finish(notification._id, attempted ? "UNKNOWN" : "FAILED",
        attempted ? "PROVIDER_OUTCOME_UNCERTAIN_NO_RETRY" : "PRE_DISPATCH_FAILURE").catch(() => {});
    }
  }
  async function tick() {
    if (busy || !enabled()) return;
    busy = true;
    try {
      await notifications.updateMany({ "customerPush.state": "CLAIMED",
        "customerPush.claimedAt": { $lt: new Date(now().getTime() - 5 * 60 * 1000) } },
      { $set: { "customerPush.state": "UNKNOWN", "customerPush.outcome": "STALE_CLAIM_NO_RETRY" } });
      await notifications.updateMany({ "customerPush.state": "PENDING",
        "customerPush.queuedAt": { $lt: new Date(now().getTime() - MAX_AGE_MS) } },
      { $set: { "customerPush.state": "SKIPPED", "customerPush.outcome": "EXPIRED" } });
      for (let i = 0; i < 10; i++) {
        const notification = await notifications.findOneAndUpdate({
          "customerPush.state": "PENDING",
          "customerPush.queuedAt": { $gte: new Date(now().getTime() - MAX_AGE_MS) },
          walletCreditAlertDeletedAt: { $exists: false },
        }, { $set: { "customerPush.state": "CLAIMED", "customerPush.claimedAt": now() } },
        { returnDocument: "after", sort: { "customerPush.queuedAt": 1 } })
          .select("+customerPush").lean();
        if (!notification) break;
        await dispatch(notification);
      }
    } finally { busy = false; }
  }
  return { tick, dispatch };
}
let timer;
function startCustomerPushWorker() {
  if (process.env.CUSTOMER_PUSH_DELIVERY_ENABLED !== "true") return null;
  if (timer) return timer;
  const dispatcher = createDispatcher();
  const run = async () => {
    try {
      await require("./pushStorage.service").verifyPushStorage();
      await dispatcher.tick();
    } catch (_) { console.warn("[PUSH] Customer dispatch unavailable."); }
  };
  timer = setInterval(run, 5000);
  timer.unref?.();
  void run();
  return timer;
}
module.exports = { CHANNEL, messageFor, deviceSessionActive, createDispatcher, startCustomerPushWorker };
