const mongoose = require("mongoose");
const target = new mongoose.Schema({
  deviceId: { type: mongoose.Schema.Types.ObjectId, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  authTokenVersion: { type: Number, required: true },
  state: { type: String, enum: ["PENDING", "CLAIMED", "ACCEPTED", "FAILED", "SKIPPED", "UNKNOWN"], default: "PENDING" },
  retryable: { type: Boolean, default: false },
  attempts: { type: Number, default: 0 },
  errorCode: String,
  deliveredAt: Date,
  openedAt: Date,
}, { _id: false });
const schema = new mongoose.Schema({
  createdBy: { type: mongoose.Schema.Types.ObjectId, required: true },
  requestKey: { type: String, required: true, select: false },
  requestHash: { type: String, required: true, select: false },
  title: { type: String, required: true, maxlength: 160 },
  message: { type: String, required: true, maxlength: 2000 },
  audience: { type: String, enum: ["ALL_CUSTOMERS", "ACTIVE_CUSTOMERS", "SELECTED_CUSTOMERS"], required: true },
  status: { type: String, enum: ["QUEUED", "SENDING", "ACCEPTED", "PARTIAL", "FAILED", "UNKNOWN", "NO_DEVICES"], required: true },
  actorTokenVersion: Number,
  dispatchActorId: mongoose.Schema.Types.ObjectId,
  retryKeys: { type: [String], select: false },
  claimedAt: Date,
  leaseId: String,
  targets: { type: [target], select: false },
  totalDevices: { type: Number, required: true },
  acceptedCount: { type: Number, default: 0 },
  failedCount: { type: Number, default: 0 },
  skippedCount: { type: Number, default: 0 },
  unknownCount: { type: Number, default: 0 },
  deliveredCount: { type: Number, default: 0 },
  openedCount: { type: Number, default: 0 },
  retryableCount: { type: Number, default: 0 },
  claimedOffset: Number,
  completedAt: Date,
}, { timestamps: true });
schema.index({ createdBy: 1, requestKey: 1 }, { unique: true });
module.exports = mongoose.model("ManualPushRequest", schema);
