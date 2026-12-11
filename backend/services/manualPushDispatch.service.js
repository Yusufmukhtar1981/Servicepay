const crypto = require("node:crypto");
const Request = require("../models/manualPushRequest.model");
const Device = require("../models/customerPushDevice.model");
const User = require("../models/user.model");
const RiderDevice = require("../models/riderDeviceToken.model");
const { decryptToken } = require("./customerPushCredentials.service");

const INVALID = new Set(["messaging/registration-token-not-registered", "messaging/invalid-registration-token"]);
const TRANSIENT = new Set(["messaging/server-unavailable", "messaging/internal-error", "messaging/quota-exceeded",
  "messaging/message-rate-exceeded", "messaging/device-message-rate-exceeded"]);
const enabled = () => process.env.MANUAL_CUSTOMER_PUSH_ENABLED === "true" &&
  process.env.MANUAL_CUSTOMER_PUSH_SECURITY_APPROVED === "true";

function statistics(targets) {
  const count = state => targets.filter(t => t.state === state).length;
  return {
    acceptedCount: count("ACCEPTED"), failedCount: count("FAILED"), skippedCount: count("SKIPPED"),
    unknownCount: targets.filter(t => t.state === "UNKNOWN" || !t.state).length,
    deliveredCount: targets.filter(t => t.deliveredAt).length,
    openedCount: targets.filter(t => t.openedAt).length,
    retryableCount: targets.filter(t => t.state === "FAILED" && t.retryable && t.attempts < 3).length,
  };
}
function finalStatus(targets) {
  if (targets.some(t => ["PENDING", "CLAIMED"].includes(t.state))) return "QUEUED";
  const s = statistics(targets);
  return s.unknownCount ? "UNKNOWN" : s.acceptedCount ? (s.failedCount || s.skippedCount ? "PARTIAL" : "ACCEPTED") : "FAILED";
}
async function eligibleSession(device, user) {
  if (Number(device.authTokenVersion) !== Number(user.authTokenVersion || 0)) return false;
  if (!device.sessionId) return true;
  const session = (user.customerRefreshSessions || []).find(s =>
    String(s._id) === device.sessionId && new Date(s.expiresAt).getTime() > Date.now());
  if (!session) return false;
  if (!session.biometricDeviceId) return true;
  const verify = require("./customerRefreshSession.service").trustedDeviceActive;
  return typeof verify === "function" && await verify(user, session.biometricDeviceId);
}
function createProcessor({ messaging = () => require("./riderDeliveryAlert.service").firebaseMessaging(),
  decrypt = decryptToken, isEnabled = enabled } = {}) {
  async function process(id) {
    if (!isEnabled()) return;
    const leaseId = crypto.randomUUID();
    const request = await Request.findOneAndUpdate({ _id: id, status: "QUEUED" },
      { $set: { status: "SENDING", leaseId, claimedAt: new Date() } }, { returnDocument: "after" })
      .select("+targets +actorTokenVersion").lean();
    if (!request) return;
    const owned = { _id: id, status: "SENDING", leaseId };
    try {
      const actor = await User.findById(request.dispatchActorId || request.createdBy).select("role status +authTokenVersion").lean();
      const actorActive = actor?.role === "HEAD_OFFICE" && actor.status === "ACTIVE" &&
        Number(actor.authTokenVersion || 0) === Number(request.actorTokenVersion || 0);
      const pending = request.targets.filter(t => t.state === "PENDING");
      for (let offset = 0; offset < pending.length; offset += 500) {
        if (!isEnabled()) {
          for (const rem of pending.slice(offset)) {
            await Request.updateOne({ ...owned, "targets.deviceId": rem.deviceId }, { $set: { "targets.$.state": "SKIPPED" } });
          }
          break;
        }
        const batch = pending.slice(offset, offset + 500);
        const devices = actorActive ? await Device.find({ _id: { $in: batch.map(t => t.deviceId) }, active: true,
          lastSeenAt: { $gte: new Date(Date.now() - 60 * 86400000) } })
          .select("+tokenCiphertext +authTokenVersion +sessionId").lean() : [];
        const users = await User.find({ _id: { $in: batch.map(t => t.userId) }, role: "CUSTOMER", status: "ACTIVE" })
          .select("+authTokenVersion +customerRefreshSessions +customerLoginLockedUntil").lean();
        const userMap = new Map(users.map(u => [String(u._id), u]));
        const deviceMap = new Map(devices.map(d => [String(d._id), d]));
        const usable = [];
        for (const target of batch) {
          const device = deviceMap.get(String(target.deviceId)), user = userMap.get(String(target.userId));
          target.state = "SKIPPED";
          if (!device || !user || String(device.userId) !== String(target.userId) ||
              Number(device.authTokenVersion) !== target.authTokenVersion ||
              new Date(user.customerLoginLockedUntil || 0).getTime() > Date.now() ||
              !await eligibleSession(device, user)) continue;
          try { usable.push({ target, device, token: decrypt(device.tokenCiphertext) }); }
          catch (_) { target.errorCode = "TOKEN_DECRYPTION_FAILED"; }
        }
        const riders = new Set((await RiderDevice.find({ active: true, token: { $in: usable.map(t => t.token) } })
          .select("token").lean()).map(d => d.token));
        const ready = usable.filter(t => !riders.has(t.token));
        for (const row of ready) {
          row.target.state = "CLAIMED";
          row.target.attempts = (row.target.attempts || 0) + 1;
          row.target.retryable = false;
        }
        // Persist the exact claimed devices before sending. Unknown outcomes are never replayed.
        const claimed = await Request.updateOne(owned, { $set: { claimedAt: new Date() } });
        if (!claimed.matchedCount) return;
        for (const target of batch) {
          const saved = await Request.updateOne({ ...owned, "targets.deviceId": target.deviceId }, { $set: {
            "targets.$.state": target.state, "targets.$.attempts": target.attempts || 0,
            "targets.$.retryable": false } });
          if (!saved.matchedCount) return;
        }
        if (ready.length) {
          let attempted = false;
          try {
            const client = messaging();
            if (!client) throw Object.assign(Error("Firebase unavailable"), { preDispatch: true });
            attempted = true;
            const response = await client.sendEachForMulticast({
              tokens: ready.map(r => r.token),
              notification: { title: request.title, body: request.message },
              data: { type: "SERVICEPAY_MANUAL_NOTIFICATION", action: "OPEN_APP", requestId: String(request._id) },
              android: { priority: "high", ttl: 86400000,
                notification: {
                  channelId: "servicepay_announcements",
                  sound: "default",
                  tag: String(request._id),
                } },
            });
            if (!Array.isArray(response.responses) || response.responses.length !== ready.length)
              throw Error("Uncertain response count");
            for (let i = 0; i < ready.length; i++) {
              const row = ready[i], result = response.responses[i], code = result.error?.code;
              row.target.state = result.success === true ? "ACCEPTED" : "FAILED";
              row.target.errorCode = result.success ? undefined : (TRANSIENT.has(code) || INVALID.has(code) ? code : "FCM_REJECTED");
              row.target.retryable = result.success !== true && TRANSIENT.has(code);
              if (INVALID.has(code)) await Device.updateOne({ _id: row.device._id,
                tokenCiphertext: row.device.tokenCiphertext }, { $set: { active: false } });
            }
          } catch (_) {
            for (const row of ready) {
              row.target.state = attempted ? "UNKNOWN" : "FAILED";
              row.target.errorCode = attempted ? "PROVIDER_OUTCOME_UNCERTAIN_NO_RETRY" : "FIREBASE_UNAVAILABLE";
              row.target.retryable = !attempted;
            }
          }
        }
        // Acknowledgements can arrive during dispatch; never overwrite receipt fields from a stale snapshot.
        for (const target of batch) {
          const fields = Object.fromEntries(["state", "attempts", "retryable", "errorCode"]
            .filter(k => target[k] !== undefined).map(k => [`targets.$.${k}`, target[k]]));
          await Request.updateOne({ ...owned, "targets.deviceId": target.deviceId }, { $set: fields });
        }
      }
      const fresh = await Request.findOne(owned).select("+targets").lean();
      if (!fresh) return;
      await Request.updateOne(owned, { $set: { ...statistics(fresh.targets), status: finalStatus(fresh.targets),
        completedAt: new Date() }, $unset: { leaseId: "", claimedAt: "" } });
    } catch (_) {
      // Recovery only resumes never-attempted targets; persisted CLAIMED devices become UNKNOWN.
      console.warn("[MANUAL_PUSH] Dispatch interrupted; request retained for safe recovery.");
    }
  }
  return { process };
}
let timer, busy = false;
function start() {
  if (timer || !enabled()) return timer;
  const processor = createProcessor();
  const tick = async () => {
    if (busy || !enabled()) return;
    busy = true;
    try {
      const stale = await Request.find({ status: "SENDING",
        claimedAt: { $lt: new Date(Date.now() - 10 * 60000) } }).select("_id").limit(10).lean();
      for (const row of stale) {
        await Request.updateOne({ _id: row._id, status: "SENDING",
          claimedAt: { $lt: new Date(Date.now() - 10 * 60000) } },
        { $set: { status: "QUEUED", "targets.$[claimed].state": "UNKNOWN",
          "targets.$[claimed].retryable": false }, $unset: { leaseId: "", claimedAt: "" } },
        { arrayFilters: [{ "claimed.state": "CLAIMED" }] });
      }
      const rows = await Request.find({ status: "QUEUED" }).sort({ createdAt: 1 }).select("_id").limit(5).lean();
      for (const row of rows) await processor.process(row._id);
    } catch (_) { console.warn("[MANUAL_PUSH] Queue unavailable; no automatic provider retry."); }
    finally { busy = false; }
  };
  timer = setInterval(tick, 5000); timer.unref?.(); void tick();
  return timer;
}
module.exports = { createProcessor, statistics, finalStatus, start, TRANSIENT, INVALID };
