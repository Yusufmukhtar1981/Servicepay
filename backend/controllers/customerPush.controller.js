const Device = require("../models/customerPushDevice.model");
const User = require("../models/user.model");
const RiderDevice = require("../models/riderDeviceToken.model");
const { tokenHash, encryptToken } = require("../services/customerPushCredentials.service");
const { verifyManualPushStorage } = require("../services/manualPushStorage.service");
const ManualRequest = require("../models/manualPushRequest.model");

const validInstallation = value => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
async function requireCustomer(req, res) {
  const user = await User.findById(req.user._id).select("role status +authTokenVersion").lean();
  if (!user || user.role !== "CUSTOMER" || user.status !== "ACTIVE") {
    res.status(403).json({ success: false, message: "Active Customer access is required." });
    return null;
  }
  if (Number(user.authTokenVersion || 0) !== Number(req.user.authTokenVersion || 0)) {
    res.status(401).json({ success: false, message: "Your login session has changed. Please sign in again." });
    return null;
  }
  return user;
}
exports.register = async (req, res) => {
  let session;
  try {
    const user = await requireCustomer(req, res);
    if (!user) return;
    const { token, installationId, platform } = req.body || {};
    if (typeof token !== "string" || !/^[A-Za-z0-9_:\-]{20,4096}$/.test(token) ||
        !validInstallation(installationId) || platform !== "ANDROID") {
      return res.status(400).json({ success: false, message: "A valid Android device registration is required." });
    }
    const hash = tokenHash(token);
    await verifyManualPushStorage({ devicesOnly: true });
    session = await Device.db.startSession();
    await session.withTransaction(async () => {
      await Device.updateMany({ installationId, tokenHash: { $ne: hash }, active: true },
        { $set: { active: false } }, { session });
      await Device.findOneAndUpdate({ tokenHash: hash }, { $set: {
        userId: user._id, tokenCiphertext: encryptToken(token), installationId,
        platform, active: true, authTokenVersion: Number(user.authTokenVersion || 0),
        sessionId: req.customerSessionId || "", lastSeenAt: new Date(),
      } }, { upsert: true, returnDocument: "after", setDefaultsOnInsert: true, session });
      // A device changing from Rider to Customer must not retain Rider alerts.
      await RiderDevice.updateMany({ token, active: true }, { $set: { active: false } }, { session });
    });
    return res.json({ success: true, message: "Device registered." });
  } catch (_) {
    return res.status(503).json({ success: false, message: "Device registration is temporarily unavailable." });
  } finally { if (session) await session.endSession(); }
};
exports.remove = async (req, res) => {
  try {
    if (!await requireCustomer(req, res)) return;
    const { installationId } = req.body || {};
    if (!validInstallation(installationId)) {
      return res.status(400).json({ success: false, message: "A valid installation is required." });
    }
    await verifyManualPushStorage({ devicesOnly: true });
    await Device.updateMany({ userId: req.user._id, installationId, active: true },
      { $set: { active: false } });
    return res.json({ success: true, message: "Device removed." });
  } catch (_) {
    return res.status(503).json({ success: false, message: "Device removal is temporarily unavailable." });
  }
};
exports.manualDetail = async (req, res) => {
  try {
    const user = await requireCustomer(req, res);
    if (!user) return;
    if (!/^[a-f0-9]{24}$/i.test(req.params.id))
      return res.status(400).json({ success: false, message: "Invalid notification." });
    const row = await ManualRequest.findOne({ _id: req.params.id,
      targets: { $elemMatch: { userId: user._id, authTokenVersion: Number(user.authTokenVersion || 0),
        state: { $in: ["CLAIMED", "ACCEPTED", "UNKNOWN"] } } } }).select("title message").lean();
    if (!row) return res.status(404).json({ success: false, message: "Notification not found." });
    return res.json({ success: true, notification: {
      _id: String(row._id), title: row.title, message: row.message, type: "GENERAL", action: "NOTIFICATIONS",
    } });
  } catch (_) { return res.status(503).json({ success: false, message: "Notification temporarily unavailable." }); }
};
exports.manualReceipt = async (req, res) => {
  try {
    const user = await requireCustomer(req, res);
    if (!user) return;
    const { installationId, event } = req.body || {};
    if (!/^[a-f0-9]{24}$/i.test(req.params.id) || !validInstallation(installationId) ||
        !["DISPLAYED", "OPENED"].includes(event))
      return res.status(400).json({ success: false, message: "Invalid notification receipt." });
    const device = await Device.findOne({ userId: user._id, installationId, active: true,
      authTokenVersion: Number(user.authTokenVersion || 0),
      ...(req.customerSessionId ? { sessionId: req.customerSessionId } : {}) }).select("_id").lean();
    if (!device) return res.status(404).json({ success: false, message: "Registered device not found." });
    const target = { deviceId: device._id, userId: user._id,
      authTokenVersion: Number(user.authTokenVersion || 0), state: { $in: ["CLAIMED", "ACCEPTED", "UNKNOWN"] } };
    // Idempotent, authenticated device-reported evidence, never inferred from FCM acceptance.
    await ManualRequest.updateOne({ _id: req.params.id,
      targets: { $elemMatch: { ...target, deliveredAt: { $exists: false } } } },
    { $set: { "targets.$.deliveredAt": new Date() }, $inc: { deliveredCount: 1 } });
    if (event === "OPENED") await ManualRequest.updateOne({ _id: req.params.id,
      targets: { $elemMatch: { ...target, openedAt: { $exists: false } } } },
    { $set: { "targets.$.openedAt": new Date() } });
    return res.json({ success: true });
  } catch (_) { return res.status(503).json({ success: false, message: "Receipt temporarily unavailable." }); }
};
