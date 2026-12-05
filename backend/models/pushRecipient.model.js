const mongoose = require("mongoose");
const schema = new mongoose.Schema({
  campaignId: { type: mongoose.Schema.Types.ObjectId, required: true },
  userId: { type: mongoose.Schema.Types.ObjectId, required: true },
  notificationId: { type: mongoose.Schema.Types.ObjectId },
  state: { type: String, enum: ["PENDING", "QUEUED", "SKIPPED"], default: "PENDING" },
}, { timestamps: true });
schema.index({ campaignId: 1, userId: 1 }, { unique: true });
schema.index({ state: 1, createdAt: 1 });
schema.index({ campaignId: 1, _id: 1 });
module.exports = mongoose.model("PushRecipient", schema);
