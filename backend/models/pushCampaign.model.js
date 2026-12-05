const mongoose = require("mongoose");
const schema = new mongoose.Schema({
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  senderName: { type: String, required: true },
  idempotencyKey: { type: String, required: true, select: false },
  requestHash: { type: String, required: true, select: false },
  title: { type: String, required: true, maxlength: 160 },
  message: { type: String, required: true, maxlength: 2000 },
  audience: { kind: { type: String, enum: ["ALL_CUSTOMERS", "ACTIVE_CUSTOMERS", "SELECTED_CUSTOMERS"], required: true } },
  status: { type: String, enum: ["QUEUED", "COMPLETED"], default: "QUEUED" },
  recipientCount: { type: Number, required: true },
  completedAt: Date,
}, { timestamps: true });
schema.index({ createdBy: 1, idempotencyKey: 1 }, { unique: true });
schema.index({ createdAt: -1, _id: -1 });
schema.index({ status: 1, createdAt: 1 });
module.exports = mongoose.model("PushCampaign", schema);
