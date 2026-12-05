const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  tokenHash: { type: String, required: true, unique: true, select: false },
  tokenCiphertext: { type: String, required: true, select: false },
  installationId: { type: String, required: true, select: false },
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
  platform: { type: String, enum: ["ANDROID"], required: true },
  active: { type: Boolean, default: true },
  authTokenVersion: { type: Number, required: true, select: false },
  sessionId: { type: String, default: "", select: false },
  lastSeenAt: { type: Date, default: Date.now },
}, { timestamps: true });
schema.index({ userId: 1, active: 1, lastSeenAt: -1 });
schema.index({ installationId: 1 }, { unique: true, partialFilterExpression: { active: true } });
module.exports = mongoose.model("CustomerPushDevice", schema);
