const mongoose = require("mongoose");
const crypto = require("node:crypto");
const User = require("../models/user.model");
const Campaign = require("../models/pushCampaign.model");
const Recipient = require("../models/pushRecipient.model");
const Notification = require("../models/notification.model");
const Audit = require("../models/adminAuditLog.model");
const { verifyPushStorage } = require("./pushStorage.service");
const enabled = () => process.env.CUSTOMER_PUSH_DELIVERY_ENABLED === "true";
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const MAX_AUDIENCE = 10000;
function normalizeAudience(input) {
  if (!input || !["ALL_CUSTOMERS", "ACTIVE_CUSTOMERS", "SELECTED_CUSTOMERS"].includes(input.kind)) throw fail("Choose a supported customer audience.");
  const result = { kind: input.kind };
  if (input.kind === "SELECTED_CUSTOMERS") {
    if (!Array.isArray(input.userIds) || !input.userIds.length || input.userIds.length > 500 ||
        input.userIds.some(id => typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id))) throw fail("Select between 1 and 500 valid customers.");
    result.userIds = [...new Set(input.userIds.map(id => id.toLowerCase()))].sort();
  }
  return result;
}
function audienceFilter(audience) {
  return { role: "CUSTOMER", ...(audience.kind === "ACTIVE_CUSTOMERS" ? { status: "ACTIVE" } : {}),
    ...(audience.userIds ? { _id: { $in: audience.userIds } } : {}) };
}
async function preview(audience) {
  const normalized = normalizeAudience(audience);
  const count = await User.countDocuments(audienceFilter(normalized));
  if (normalized.userIds && count !== normalized.userIds.length) throw fail("Every selected recipient must be an existing customer.");
  return count;
}
function validated(body) {
  if (typeof body.title !== "string" || !body.title.trim() || body.title.trim().length > 160 ||
      typeof body.message !== "string" || !body.message.trim() || body.message.trim().length > 2000 ||
      typeof body.idempotencyKey !== "string" || !/^[a-zA-Z0-9_-]{16,100}$/.test(body.idempotencyKey) ||
      body.confirmation !== true) throw fail("Title, message, explicit confirmation and a valid request key are required.");
  return { title: body.title.trim(), message: body.message.trim(), audience: normalizeAudience(body.audience) };
}
async function create(body, actor, request = {}) {
  const value = validated(body);
  const hash = crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const identity = { createdBy: actor._id, idempotencyKey: body.idempotencyKey };
  const previous = await Campaign.findOne(identity).select("+requestHash").lean();
  if (previous) {
    if (previous.requestHash !== hash) throw fail("This request key belongs to different content. Do not resubmit changed content with it.", 409);
    delete previous.requestHash;
    return { campaign: previous, duplicate: true };
  }
  if (!enabled()) throw fail("Customer push sending is disabled pending security and release approval.", 503);
  await verifyPushStorage();
  // Bounded, immutable recipient snapshot. Fail closed, never partially broadcast.
  const users = await User.find(audienceFilter(value.audience)).select("_id").limit(MAX_AUDIENCE + 1).lean();
  if (!users.length) throw fail("No customers match this audience.");
  if (users.length > MAX_AUDIENCE) throw fail("Audience exceeds the safe 10,000-customer campaign limit. No campaign was queued.");
  if (value.audience.userIds && users.length !== value.audience.userIds.length) throw fail("Every selected recipient must be an existing customer.");
  const session = await mongoose.startSession();
  let campaign;
  try {
    await session.withTransaction(async () => {
      [campaign] = await Campaign.create([{ ...identity, requestHash: hash, title: value.title,
        message: value.message, audience: { kind: value.audience.kind },
        senderName: actor.fullName || "Administrator", recipientCount: users.length }], { session });
      for (let offset = 0; offset < users.length; offset += 500) {
        await Recipient.insertMany(users.slice(offset, offset + 500).map(user => ({
          campaignId: campaign._id, userId: user._id, state: "PENDING",
        })), { session });
      }
      await Audit.create([{
        actorId: actor._id, actorRole: actor.role, actorName: actor.fullName || "Administrator",
        action: "PUSH_CAMPAIGN_QUEUED", reason: "Explicitly confirmed customer notification campaign",
        metadata: { campaignId: String(campaign._id), audience: value.audience.kind, recipientCount: users.length },
        requestMethod: request.method || "POST", requestPath: request.originalUrl || "",
        status: "SUCCESSFUL",
      }], { session });
    });
  } catch (error) {
    if (error.code === 11000) {
      const duplicate = await Campaign.findOne(identity).select("+requestHash").lean();
      if (duplicate && duplicate.requestHash === hash) { delete duplicate.requestHash; return { campaign: duplicate, duplicate: true }; }
      if (duplicate) throw fail("This request key belongs to different content.", 409);
    }
    throw error;
  } finally { await session.endSession(); }
  return { campaign: campaign.toObject(), duplicate: false };
}
async function processBatch() {
  if (!enabled()) return 0;
  await verifyPushStorage();
  const pending = await Recipient.find({ state: "PENDING" }).sort({ createdAt: 1 }).limit(50).lean();
  for (const row of pending) {
    if (!enabled()) break;
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const owned = await Recipient.findOne({ _id: row._id, state: "PENDING" }).session(session);
        if (!owned) return;
        const campaign = await Campaign.findById(row.campaignId).session(session);
        if (!campaign) return;
        const user = await User.findOne({ _id: row.userId, role: "CUSTOMER", status: "ACTIVE" }).select("_id").session(session);
        if (!user) {
          await Recipient.updateOne({ _id: row._id, state: "PENDING" }, { $set: { state: "SKIPPED" } }, { session });
          return;
        }
        const [notification] = await Notification.create([{
          userId: user._id, title: campaign.title, message: campaign.message, type: "GENERAL",
          referenceId: campaign._id, referenceType: "PUSH_CAMPAIGN",
          dedupeKey: `push:${campaign._id}:${user._id}`, action: "",
        }], { session });
        await Recipient.updateOne({ _id: row._id, state: "PENDING" },
          { $set: { state: "QUEUED", notificationId: notification._id } }, { session });
      });
    } finally { await session.endSession(); }
  }
  // A recipient receipt survives notification deletion; never recreate it.
  for (const id of [...new Set(pending.map(row => String(row.campaignId)))]) {
    if (!await Recipient.exists({ campaignId: id, state: "PENDING" })) {
      await Campaign.updateOne({ _id: id, status: "QUEUED" }, { $set: { status: "COMPLETED", completedAt: new Date() } });
    }
  }
  return pending.length;
}
let timer, busy = false;
function start() {
  if (timer || !enabled()) return timer;
  const run = async () => { if (busy) return; busy = true; try { await processBatch(); }
    catch (_) { console.warn("[PUSH] Campaign queue temporarily unavailable."); } finally { busy = false; } };
  timer = setInterval(run, 5000); timer.unref?.(); void run(); return timer;
}
module.exports = { enabled, normalizeAudience, audienceFilter, preview, create, processBatch, start };
