const mongoose = require("mongoose");

// Deliberately not provisioned by normal application startup. Production storage
// must be approved and created separately before the policy can be changed.
const override = new mongoose.Schema({
  merchantId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  category: String,
  rateBps: { type: Number, required: true, min: 0, max: 10000 },
}, { _id: false });
const schema = new mongoose.Schema({
  _id: { type: String },
  version: { type: Number, required: true },
  enabled: { type: Boolean, required: true },
  defaultRateBps: { type: Number, default: null, min: 0, max: 10000 },
  merchantOverrides: { type: [override], default: [] },
  categoryOverrides: { type: [override], default: [] },
  deliveryEnabled: { type: Boolean, required: true },
  deliveryFee: { type: Number, default: null, min: 0 },
  deliveryFeeRecipient: { type: String, enum: ["MERCHANT", null], default: null },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
}, { timestamps: true, autoCreate: false, autoIndex: false });

module.exports = mongoose.model("MarketplacePolicy", schema);
