"use strict";
const mongoose = require("mongoose");

// An Aggregator's invitation. No customer credential is ever stored here: the
// account only exists once the customer proves the phone and sets their own.
// Provision with scripts/provisionCustomerOnboarding.js (never at startup).
const schema = new mongoose.Schema({
  aggregatorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  firstName: { type: String, required: true, maxlength: 60 },
  lastName: { type: String, required: true, maxlength: 60 },
  phone: { type: String, required: true },
  // Present only while PENDING; its unique index prevents a second claim.
  openPhone: { type: String },
  email: { type: String },
  state: { type: String, required: true, maxlength: 60 },
  lga: { type: String, required: true, maxlength: 80 },
  status: { type: String, enum: ["PENDING", "ACTIVATED", "CANCELLED", "EXPIRED"], default: "PENDING" },
  expiresAt: { type: Date, required: true },
  activatedAt: Date,
  customerId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  otp: { type: mongoose.Schema.Types.Mixed, select: false },
}, { timestamps: true });
schema.index({ openPhone: 1 }, { unique: true, partialFilterExpression: { openPhone: { $type: "string" } } });
schema.index({ aggregatorId: 1, createdAt: -1 });

module.exports = mongoose.models.CustomerOnboarding || mongoose.model("CustomerOnboarding", schema);
