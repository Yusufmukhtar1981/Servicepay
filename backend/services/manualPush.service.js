const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Request = require("../models/manualPushRequest.model");
const Device = require("../models/customerPushDevice.model");
const User = require("../models/user.model");
const Audit = require("../models/adminAuditLog.model");
const { verifyManualPushStorage } = require("./manualPushStorage.service");
const { createProcessor } = require("./manualPushDispatch.service");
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
  const stale = row.status === "SENDING" && Date.now() - new Date(row.claimedAt || row.updatedAt).getTime() > 10 * 60000;
  return { id: String(row._id), status: stale ? "UNKNOWN" : row.status, totalDevices: row.totalDevices,
    acceptedCount: row.acceptedCount, failedCount: row.failedCount, skippedCount: row.skippedCount,
    deliveredCount: row.deliveredCount || 0, openedCount: row.openedCount || 0, retryableCount: row.retryableCount || 0,
    queuedCount: ["QUEUED", "SENDING"].includes(row.status) ? Math.max(0,
      row.totalDevices - row.acceptedCount - row.failedCount - row.skippedCount - (row.unknownCount || 0)) : 0,
    unknownCount: stale ? Math.max(row.unknownCount || 0,
      row.totalDevices - row.acceptedCount - row.failedCount - row.skippedCount) : row.unknownCount,
    providerAcceptanceIsNotDelivery: true, deliveryEvidence: "DEVICE_REPORTED_DISPLAY_OR_OPEN" };
}
async function preview(input) {
  const value = audience(input);
  const filter = userFilter(value);
  const users = await User.find(filter).select("_id status +authTokenVersion").limit(MAX_CUSTOMERS + 1).lean();
  const count = users.length > MAX_CUSTOMERS ? await User.countDocuments(filter) : users.length;
  if (value.userIds && count !== value.userIds.length) throw fail("Every selected recipient must be a customer.");
  const versions = new Map(users.filter(u => u.status === "ACTIVE")
    .map(u => [String(u._id), Number(u.authTokenVersion || 0)]));
  let eligibleDevices = 0;
  let reachableCustomers = 0;
  if (versions.size > 0) {
    const devices = await Device.find({
      userId: { $in: [...versions.keys()] },
      active: true,
      lastSeenAt: { $gte: new Date(Date.now() - 60 * 86400000) },
    }).select("userId +authTokenVersion").limit(MAX_DEVICES).lean();
    const matchedCustomers = new Set();
    for (const d of devices) {
      if (Number(d.authTokenVersion || 0) === versions.get(String(d.userId))) {
        eligibleDevices++;
        matchedCustomers.add(String(d.userId));
      }
    }
    reachableCustomers = matchedCustomers.size;
  }
  return { count, eligibleDevices, reachableCustomers };
}
function createSender({ messaging, decrypt, isEnabled = enabled, inline = true } = {}) {
  const processor = createProcessor({ messaging, decrypt, isEnabled });
  const resultFor = async (id, duplicate = false) => {
    if (inline && !duplicate) await processor.process(id);
    const row = await Request.findById(id).lean();
    return { duplicate, request: view(row) };
  };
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
      return { duplicate: true, request: view(existing) };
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
      .map(device => ({ deviceId: device._id, userId: device.userId, authTokenVersion: device.authTokenVersion,
        state: "PENDING", attempts: 0, retryable: false }));
    const session = await mongoose.startSession(); let request;
    try {
      await session.withTransaction(async () => {
        [request] = await Request.create([{ ...identity, requestHash: hash, title: value.title,
          message: value.message, audience: value.audience.kind, targets, totalDevices: targets.length,
          actorTokenVersion: Number(actor.authTokenVersion || 0), status: targets.length ? "QUEUED" : "NO_DEVICES" }], { session });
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
    return resultFor(request._id);
  }
  async function retry(id, body, actor) {
    if (actor.role !== "HEAD_OFFICE") throw fail("Head Office notification authority is required.", 403);
    if (body.confirmation !== true || typeof body.idempotencyKey !== "string" ||
        !/^[a-zA-Z0-9_-]{16,100}$/.test(body.idempotencyKey))
      throw fail("Explicit confirmation and a valid retry request key are required.");
    if (!isEnabled()) throw fail("Manual sending is disabled.", 503);
    const session = await mongoose.startSession();
    let duplicate = false;
    try {
      await session.withTransaction(async () => {
        const row = await Request.findById(id).select("+targets +retryKeys").session(session).lean();
        if (!row) throw fail("Manual request not found.", 404);
        if ((row.retryKeys || []).includes(body.idempotencyKey)) { duplicate = true; return; }
        if (["SENDING", "QUEUED"].includes(row.status)) throw fail("The original request is still processing.", 409);
        const targets = row.targets.filter(t => t.state === "FAILED" && t.retryable && t.attempts < 3);
        if (!targets.length) throw fail("No confirmed retryable device failures. Accepted and unknown deliveries are never retried.", 409);
        if ((row.retryKeys || []).length >= 10) throw fail("Retry limit reached.", 409);
        await Request.updateOne({ _id: id }, { $set: { status: "QUEUED", retryableCount: 0,
          actorTokenVersion: Number(actor.authTokenVersion || 0), dispatchActorId: actor._id,
          "targets.$[failed].state": "PENDING", "targets.$[failed].retryable": false },
        $push: { retryKeys: body.idempotencyKey } },
        { session, arrayFilters: [{ "failed.state": "FAILED", "failed.retryable": true, "failed.attempts": { $lt: 3 } }] });
        await Audit.create([{ actorId: actor._id, actorRole: actor.role, actorName: actor.fullName || "Administrator",
          action: "MANUAL_PUSH_REQUESTED", reason: "Explicit retry of confirmed transient device failures only",
          metadata: { requestId: String(id), deviceCount: targets.length, retry: true }, status: "SUCCESSFUL" }], { session });
      });
    } finally { await session.endSession(); }
    return resultFor(id, duplicate);
  }
  const safe = fn => async (...args) => {
    try { return await fn(...args); }
    catch (error) { if (!error.status) error.outcomeUnknown = true; throw error; }
  };
  return { send: safe(send), retry: safe(retry) };
}
module.exports = { enabled, audience, preview, view, createSender };
