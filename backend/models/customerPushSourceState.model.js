const mongoose = require("mongoose");
const schema = new mongoose.Schema({
  _id: { type: String },
  kind: { type: String, enum: ["CURSOR", "EVENT"], default: "CURSOR" },
  startedAt: { type: Date, required() { return this.kind !== "EVENT"; } },
  startAtOperationTime: { type: mongoose.Schema.Types.Mixed,
    required() { return this.kind !== "EVENT"; }, select: false },
  resumeToken: { type: mongoose.Schema.Types.Mixed, select: false },
}, { timestamps: true });
module.exports = mongoose.model("CustomerPushSourceState", schema);
