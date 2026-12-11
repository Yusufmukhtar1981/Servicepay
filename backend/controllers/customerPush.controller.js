const Device = require("../models/customerPushDevice.model");
const User = require("../models/user.model");
const RiderDevice = require("../models/riderDeviceToken.model");
const { tokenHash, encryptToken } = require("../services/customerPushCredentials.service");
const { verifyManualPushStorage } = require("../services/manualPushStorage.service");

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
