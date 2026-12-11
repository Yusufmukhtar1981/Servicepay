const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Request = require("../models/manualPushRequest.model");
const Device = require("../models/customerPushDevice.model");
const User = require("../models/user.model");
const RiderDevice = require("../models/riderDeviceToken.model");
const Audit = require("../models/adminAuditLog.model");
const { decryptToken } = require("./customerPushCredentials.service");
const { verifyManualPushStorage } = require("./manualPushStorage.service");
const enabled = () => process.env.MANUAL_CUSTOMER_PUSH_ENABLED === "true" &&
  process.env.MANUAL_CUSTOMER_PUSH_SECURITY_APPROVED === "true";
const fail = (text, status = 400) => Object.assign(Error(text), { status });
const MAX_CUSTOMERS = 10000, MAX_DEVICES = 50000;
function audience(value) {
  if (!value || !["ALL_CUSTOMERS", "ACTIVE_CUSTOMERS", "SELECTED_CUSTOMERS"].includes(value.kind))
    throw fail("Choose All Customers, Active Customers or Selected Customers.");
  const normalized = { kind: value.kind };
  if (value.kind === "SELECTED_CUSTOMERS") {
    if (!Array.isArray(value.userIds) || !value.userIds.length || value.userIds.length > 500 ||
        value.userIds.some(id => typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id)))
      throw fail("Select between 1 and 500 valid customers.");
    normalized.userIds = [...new Set(value.userIds.map(id => id.toLowerCase()))].sort();
  }
  return normalized;
}
function userFilter(value) {
  return { role: "CUSTOMER", ...(value.kind === "ACTIVE_CUSTOMERS" ? { status: "ACTIVE" } : {}),
    ...(value.userIds ? { _id: { $in: value.userIds } } : {}) };
}
function view(row) {
  const stale = row.status === "SENDING" && Date.now() - new Date(row.updatedAt).getTime() > 10 * 60000;
  return { id: String(row._id), status: stale ? "UNKNOWN" : row.status, totalDevices: row.totalDevices,
    acceptedCount: row.acceptedCount, failedCount: row.failedCount, skippedCount: row.skippedCount,
    unknownCount: stale ? Math.max(row.unknownCount || 0,
      row.totalDevices - row.acceptedCount - row.failedCount - row.skippedCount) : row.unknownCount,
    providerAcceptanceIsNotDelivery: true };
}
async function preview(input) {
  const value = audience(input), count = await User.countDocuments(userFilter(value));
  if (value.userIds && count !== value.userIds.length) throw fail("Every selected recipient must be a customer.");
  return count;
}
async function eligibleSession(device, user, now) {
  if (Number(device.authTokenVersion) !== Number(user.authTokenVersion || 0)) return false;
  if (!device.sessionId) return true;
  const session = (user.customerRefreshSessions || []).find(row =>
    String(row._id) === device.sessionId && new Date(row.expiresAt).getTime() > now);
  if (!session) return false;
  if (session.biometricDeviceId) {
    const verifier = require("./customerRefreshSession.service").trustedDeviceActive;
    // Older production session modules do not certify these newer bindings.
    if (typeof verifier !== "function" || !await verifier(user, session.biometricDeviceId)) return false;
  }
  return true;
}
function createSender({ messaging = () => require("./riderDeliveryAlert.service").firebaseMessaging(),
  decrypt = decryptToken, isEnabled = enabled } = {}) {
  async function send(body, actor) {
    if (actor.role !== "HEAD_OFFICE") throw fail("Head Office notification authority is required.", 403);
    if (typeof body.title !== "string" || !body.title.trim() || body.title.trim().length > 160 ||
        typeof body.message !== "string" || !body.message.trim() || body.message.trim().length > 2000 ||
        Buffer.byteLength(body.title + body.message, "utf8") > 3000 ||
        typeof body.idempotencyKey !== "string" || !/^[a-zA-Z0-9_-]{16,100}$/.test(body.idempotencyKey) ||
        body.confirmation !== true) throw fail("A title, message, explicit confirmation and valid request key are required; text must fit 3,000 UTF-8 bytes.");
    const value = { title: body.title.trim(), message: body.message.trim(), audience: audience(body.audience) };
    const hash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const identity = { createdBy: actor._id, requestKey: body.idempotencyKey };
    const existing = await Request.findOne(identity).select("+requestHash").lean();
    if (existing) {
      if (existing.requestHash !== hash) throw fail("This request key belongs to different notification content.", 409);
      return { duplicate: true, request: view(existing) }; // Never resume or replay a provider call.
    }
    if (!isEnabled()) throw fail("Manual sending is blocked until credential security and release checks are approved.", 503);
    await verifyManualPushStorage();
    const users = await User.find(userFilter(value.audience)).select("_id status +authTokenVersion").limit(MAX_CUSTOMERS + 1).lean();
    if (users.length > MAX_CUSTOMERS) throw fail("This manual request exceeds the 10,000-customer safety limit. Nothing was sent.");
    if (value.audience.userIds && users.length !== value.audience.userIds.length) throw fail("Every selected recipient must be a customer.");
    const versions = new Map(users.filter(user => user.status === "ACTIVE")
      .map(user => [String(user._id), Number(user.authTokenVersion || 0)]));
    const devices = await Device.find({ userId: { $in: [...versions.keys()] }, active: true,
      lastSeenAt: { $gte: new Date(Date.now() - 60 * 86400000) } })
      .select("_id userId +authTokenVersion").limit(MAX_DEVICES + 1).lean();
    if (devices.length > MAX_DEVICES) throw fail("This manual request exceeds the device safety limit. Nothing was sent.");
    const targets = devices.filter(device => Number(device.authTokenVersion) === versions.get(String(device.userId)))
      .map(device => ({ deviceId: device._id, userId: device.userId, authTokenVersion: device.authTokenVersion }));
    const session = await mongoose.startSession(); let request;
    try {
      await session.withTransaction(async () => {
        [request] = await Request.create([{ ...identity, requestHash: hash, title: value.title,
          message: value.message, audience: value.audience.kind, targets, totalDevices: targets.length,
          status: targets.length ? "SENDING" : "NO_DEVICES" }], { session });
        await Audit.create([{ actorId: actor._id, actorRole: actor.role, actorName: actor.fullName || "Administrator",
          action: "MANUAL_PUSH_REQUESTED", reason: "Explicitly confirmed manual Customer notification",
          metadata: { requestId: String(request._id), audience: value.audience.kind, deviceCount: targets.length },
          status: "SUCCESSFUL" }], { session });
      });
    } catch (error) {
      if (error.code === 11000) {
        const previous = await Request.findOne(identity).select("+requestHash").lean();
        if (previous?.requestHash === hash) return { duplicate: true, request: view(previous) };
        if (previous) throw fail("This request key belongs to different notification content.", 409);
      }
      throw error;
    } finally { await session.endSession(); }
    if (!targets.length) return { duplicate: false, request: view(request) };
    // Only this manually submitted HTTP operation processes its immutable snapshot.
    // No cron, polling worker, startup replay, purchase trigger or automatic retry.
    let accepted = 0, failed = 0, skipped = 0, unknown = 0;
    for (let offset = 0; offset < targets.length; offset += 500) {
      const batch = targets.slice(offset, offset + 500);
      if (!isEnabled()) { skipped += targets.length - offset; break; }
      const liveDevices = await Device.find({ _id: { $in: batch.map(row => row.deviceId) }, active: true })
        .select("+tokenCiphertext +authTokenVersion +sessionId").lean();
      const liveUsers = await User.find({ _id: { $in: batch.map(row => row.userId) }, role: "CUSTOMER", status: "ACTIVE" })
        .select("+authTokenVersion +customerRefreshSessions +customerLoginLockedUntil").lean();
      const userMap = new Map(liveUsers.map(user => [String(user._id), user]));
      const targetMap = new Map(batch.map(target => [String(target.deviceId), target]));
      const usable = [];
      for (const device of liveDevices) {
        const user = userMap.get(String(device.userId)), target = targetMap.get(String(device._id));
        if (!user || String(device.userId) !== String(target.userId) ||
            Number(device.authTokenVersion) !== Number(target.authTokenVersion) ||
            new Date(user.customerLoginLockedUntil || 0).getTime() > Date.now() ||
            !await eligibleSession(device, user, Date.now())) continue;
        try { usable.push({ device, token: decrypt(device.tokenCiphertext) }); } catch (_) { /* Never expose ciphertext. */ }
      }
      const riderTokens = new Set((await RiderDevice.find({ active: true, token: { $in: usable.map(row => row.token) } })
        .select("token").lean()).map(row => row.token));
      const ready = usable.filter(row => !riderTokens.has(row.token));
      skipped += batch.length - ready.length;
      if (!ready.length) continue;
      // Persist before the only provider attempt. A crash/timeout cannot authorize replay.
      await Request.updateOne({ _id: request._id }, { $set: { claimedOffset: offset,
        acceptedCount: accepted, failedCount: failed, skippedCount: skipped, unknownCount: unknown } });
      let attempted = false;
      try {
        const client = messaging();
        if (!client) { failed += ready.length; continue; }
        if (!isEnabled()) { skipped += ready.length; continue; }
        attempted = true;
        const response = await client.sendEachForMulticast({
          tokens: ready.map(row => row.token),
          notification: { title: value.title, body: value.message },
          data: { type: "SERVICEPAY_MANUAL_NOTIFICATION", action: "OPEN_APP", requestId: String(request._id) },
          android: { priority: "high", ttl: 86400000,
            notification: { channelId: "servicepay_notifications", tag: String(request._id) } },
        });
        if (!Array.isArray(response.responses) || response.responses.length !== ready.length)
          throw Error("Provider response count uncertain.");
        accepted += response.responses.filter(row => row.success === true).length;
        failed += response.responses.filter(row => row.success !== true).length;
        const invalid = response.responses.flatMap((row, i) =>
          ["messaging/registration-token-not-registered", "messaging/invalid-registration-token"].includes(row.error?.code)
            ? [{ _id: ready[i].device._id, tokenCiphertext: ready[i].device.tokenCiphertext, active: true }] : []);
        if (invalid.length) await Device.updateMany({ $or: invalid }, { $set: { active: false } }).catch(() => {});
      } catch (_) { if (attempted) unknown += ready.length; else failed += ready.length; }
      await Request.updateOne({ _id: request._id }, { $set: {
        acceptedCount: accepted, failedCount: failed, skippedCount: skipped, unknownCount: unknown } });
    }
    const status = unknown ? "UNKNOWN" : accepted ? (failed || skipped ? "PARTIAL" : "ACCEPTED") : "FAILED";
    const completed = await Request.findByIdAndUpdate(request._id, { $set: { status,
      acceptedCount: accepted, failedCount: failed, skippedCount: skipped, unknownCount: unknown, completedAt: new Date() } },
    { returnDocument: "after" }).lean();
    return { duplicate: false, request: view(completed) };
  }
  return { send: async (...args) => {
    try { return await send(...args); }
    catch (error) {
      // Operational failure can occur after admission or a provider attempt.
      if (!error.status) error.outcomeUnknown = true;
      throw error;
    }
  } };
}
module.exports = { enabled, audience, preview, view, createSender };
