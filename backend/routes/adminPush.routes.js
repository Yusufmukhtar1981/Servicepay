const express = require("express");
const mongoose = require("mongoose");
const { protect } = require("../middleware/auth.middleware");
const { loadStaffRole, requirePermission, hasPermission } = require("../middleware/staffPermission.middleware");
const service = require("../services/pushCampaign.service");
const Campaign = require("../models/pushCampaign.model");
const Recipient = require("../models/pushRecipient.model");
const Notification = require("../models/notification.model");
const User = require("../models/user.model");
const manual = require("../services/manualPush.service");
const { verifyManualPushStorage } = require("../services/manualPushStorage.service");
const router = express.Router();
router.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
router.use(protect, loadStaffRole);
// Customer-wide campaigns require global authority, not a branch-scoped grant.
router.use((req, res, next) => req.staffAccess?.scope?.type === "GLOBAL" ? next() :
  res.status(403).json({ success: false, message: "Global notification authority is required." }));
const wrap = fn => async (req, res) => {
  try { await fn(req, res); }
  catch (error) { res.status(error.status || 503).json({ success: false,
    message: error.status ? error.message : "Notification management is temporarily unavailable." }); }
};
const page = query => {
  const page = Math.min(100000, Math.max(1, parseInt(query.page, 10) || 1));
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || 20));
  return { page, limit, skip: (page - 1) * limit };
};
const view = campaign => ({ id: campaign._id, title: campaign.title, message: campaign.message,
  audience: campaign.audience, status: campaign.status, recipientCount: campaign.recipientCount,
  senderName: campaign.senderName, createdAt: campaign.createdAt, completedAt: campaign.completedAt });
const literal = value => new RegExp(String(value).slice(0,100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
const Device = require("../models/customerPushDevice.model");
const { firebaseMessaging } = require("../services/riderDeliveryAlert.service");
router.get("/capabilities", wrap(async (req, res) => {
  let storageReady = false;
  try { await verifyManualPushStorage(); storageReady = true; }
  catch (_) { /* No automatic provisioning or index bypass. */ }
  const firebaseReady = Boolean(firebaseMessaging());
  const registeredDeviceCount = storageReady
    ? await Device.countDocuments({ active: true }).catch(() => 0)
    : 0;
  const headOffice = req.user.role === "HEAD_OFFICE";
  const manualSendingEnabled = manual.enabled() && storageReady && firebaseReady && headOffice;
  res.json({ success: true, manualOnly: true, deliveryEnabled: manualSendingEnabled,
    firebaseReady, registeredDeviceCount,
    manualSendingEnabled,
    manualBlockReason: !manual.enabled() ? "Manual sending is blocked until credential security and release checks are approved."
      : !firebaseReady ? "Firebase Admin SDK credentials are not valid or configured."
      : !storageReady ? "Required manual notification storage or indexes are missing." : null, storageReady,
    canSend: headOffice && hasPermission(req.staffAccess, "notifications.send"),
    canView: hasPermission(req.staffAccess, "notifications.view"), scheduling: false });
}));
router.use(require("./adminManualPush.routes").createManualRouter());
router.get("/customers", requirePermission("notifications.send"), wrap(async (req, res) => {
  const paging = page(req.query), filter = { role: "CUSTOMER" };
  if (req.query.search) filter.$or = ["fullName","email","phone"].map(key => ({ [key]: literal(req.query.search) }));
  const [users, total] = await Promise.all([User.find(filter).select("_id fullName email phone status")
    .sort({ fullName: 1, _id: 1 }).skip(paging.skip).limit(paging.limit).lean(), User.countDocuments(filter)]);
  res.json({ success: true, page: paging.page, limit: paging.limit, total,
    customers: users.map(user => ({ id: user._id, fullName: user.fullName, email: user.email, phone: user.phone, status: user.status })) });
}));
router.get("/diagnostics", requirePermission("notifications.view"), wrap(async (req, res) => {
  let storageReady = false;
  try { await verifyManualPushStorage(); storageReady = true; } catch (_) {}
  const firebaseReady = Boolean(firebaseMessaging());
  const cutoff = new Date(Date.now() - 60 * 86400000);
  const [totalCustomers, activeCustomers, totalRegisteredDevices, activeDevices, inactiveDevices, latestDevice] = await Promise.all([
    User.countDocuments({ role: "CUSTOMER" }),
    User.countDocuments({ role: "CUSTOMER", status: "ACTIVE" }),
    storageReady ? Device.countDocuments({}) : 0,
    storageReady ? Device.find({ active: true }).select("userId +authTokenVersion lastSeenAt").limit(50000).lean() : [],
    storageReady ? Device.countDocuments({ active: false }) : 0,
    storageReady ? Device.findOne({ active: true }).sort({ lastSeenAt: -1 }).select("lastSeenAt platform").lean() : null,
  ]);
  const userIds = [...new Set(activeDevices.map(d => String(d.userId)))];
  const users = userIds.length
    ? await User.find({ _id: { $in: userIds }, role: "CUSTOMER" }).select("_id status +authTokenVersion").lean()
    : [];
  const userMap = new Map(users.map(u => [String(u._id), u]));
  let eligibleDevices = 0, staleDevices = 0, tokenVersionMismatchDevices = 0, inactiveAccountDevices = 0;
  const reachableUsers = new Set();
  for (const d of activeDevices) {
    const u = userMap.get(String(d.userId));
    if (!u || u.status !== "ACTIVE") { inactiveAccountDevices++; continue; }
    if (!d.lastSeenAt || new Date(d.lastSeenAt) < cutoff) { staleDevices++; continue; }
    if (Number(d.authTokenVersion || 0) !== Number(u.authTokenVersion || 0)) { tokenVersionMismatchDevices++; continue; }
    eligibleDevices++;
    reachableUsers.add(String(u._id));
  }
  res.json({
    success: true,
    diagnostics: {
      firebaseReady,
      storageReady,
      manualSendingEnabled: manual.enabled() && storageReady && firebaseReady && req.user.role === "HEAD_OFFICE",
      totalCustomers,
      activeCustomers,
      totalRegisteredDevices,
      activeRegisteredDevices: activeDevices.length,
      eligibleDevices,
      uniqueCustomersWithEligibleDevice: reachableUsers.size,
      staleDevices,
      tokenVersionMismatchDevices,
      inactiveAccountDevices,
      inactiveOrRevokedDevices: inactiveDevices,
      lastDeviceRegisteredAt: latestDevice?.lastSeenAt || null,
    },
  });
}));
router.post("/preview", requirePermission("notifications.send"), wrap(async (req, res) => {
  const result = await manual.preview(req.body.audience);
  res.json({ success: true, count: result.count, eligibleDevices: result.eligibleDevices, reachableCustomers: result.reachableCustomers });
}));
router.post("/campaigns", requirePermission("notifications.send"), wrap(async (req, res) => {
  const result = await service.create(req.body, req.user, req);
  res.status(202).json({ success: true, duplicate: result.duplicate, campaign: view(result.campaign) });
}));
router.get("/campaigns", requirePermission("notifications.view"), wrap(async (req, res) => {
  const paging = page(req.query), filter = {};
  if (req.query.search) filter.$or = [{ title: literal(req.query.search) }, { message: literal(req.query.search) }];
  const [campaigns, total] = await Promise.all([Campaign.find(filter).sort({ createdAt: -1, _id: -1 })
    .skip(paging.skip).limit(paging.limit).lean(), Campaign.countDocuments(filter)]);
  res.json({ success: true, page: paging.page, limit: paging.limit, total, campaigns: campaigns.map(view) });
}));
router.get("/campaigns/:id", requirePermission("notifications.view"), wrap(async (req, res) => {
  if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(400).json({ success: false, message: "Invalid campaign." });
  const id = new mongoose.Types.ObjectId(req.params.id), campaign = await Campaign.findById(id).lean();
  if (!campaign) return res.status(404).json({ success: false, message: "Campaign not found." });
  const [notifications, provider, recipients] = await Promise.all([
    Recipient.aggregate([{ $match: { campaignId: id } }, { $group: { _id: "$state", count: { $sum: 1 } } }]),
    Notification.aggregate([{ $match: { referenceId: id, referenceType: "PUSH_CAMPAIGN" } },
      { $group: { _id: "$customerPush.state", count: { $sum: 1 } } }]),
    Recipient.find({ campaignId: id }).select("userId notificationId state -_id").sort({ _id: 1 }).limit(100).lean(),
  ]);
  res.json({ success: true, campaign: view(campaign), recipients, recipientSampleLimit: 100,
    statistics: { notifications: notifications.map(x => ({ state: x._id, count: x.count })),
      provider: provider.map(x => ({ state: x._id || "UNAVAILABLE", count: x.count })) } });
}));
module.exports = router;
