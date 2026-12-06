"use strict";
const mongoose = require("mongoose");
const schema = new mongoose.Schema({
  reference: { type: String, required: true, immutable: true },
  dedupKey: { type: String, required: true, immutable: true },
  fingerprint: { type: String, required: true, immutable: true },
  informationTypes: { type: [String], immutable: true, default: ["TRANSACTIONS"],
    enum: ["TRANSACTIONS", "PERSONAL", "ACCOUNT", "KYC_SUMMARY"] },
  customer: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
  authority: { type: String, required: true, maxlength: 200, immutable: true },
  authorityReference: { type: String, required: true, maxlength: 200, immutable: true },
  legalBasis: { type: String, required: true, maxlength: 2000, immutable: true },
  start: { type: String, required: true, immutable: true },
  end: { type: String, required: true, immutable: true },
  categories: { type: [String], default: [], immutable: true },
  requestedInformation: { type: String, required: true, maxlength: 2000, immutable: true },
  preservation: { type: Boolean, default: false, immutable: true },
  requestedAt: { type: Date, required: true, immutable: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
  status: { type: String, enum: ["REGISTERED", "APPROVED", "REJECTED", "CLOSED"], default: "REGISTERED", required: true },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  approvedAt: Date,
  version: { type: Number, default: 0, min: 0 },
}, { timestamps: true, autoIndex: false, autoCreate: false });
schema.index({ reference: 1 }, { unique: true, name: "official_records_reference" });
schema.index({ dedupKey: 1 }, { unique: true, name: "official_records_idempotency" });
schema.index({ customer: 1, preservation: 1, status: 1 }, { name: "official_records_preservation" });
schema.index({ createdAt: -1, _id: -1 }, { name: "official_records_directory" });
// No application API is allowed to remove a request or rewrite its scope.
const denyDelete = () => { throw new Error("Official records requests cannot be deleted."); };
for (const op of ["deleteOne", "deleteMany", "findOneAndDelete"]) {
  schema.pre(op, { query: true, document: false }, denyDelete);
}
schema.pre("deleteOne", { document: true, query: false }, denyDelete);
for (const op of ["replaceOne", "findOneAndReplace", "bulkWrite"]) schema.pre(op, denyDelete);
for (const op of ["updateOne", "updateMany", "findOneAndUpdate"]) schema.pre(op, function () {
  const update = this.getUpdate();
  if (this.getOptions().upsert || Array.isArray(update)) throw Error("Official request scope is immutable.");
  const allowed = new Set(["status", "approvedBy", "approvedAt", "version", "updatedAt"]);
  for (const [operator, fields] of Object.entries(update || {})) {
    if (operator === "$setOnInsert" && Object.keys(fields).every(k => k === "createdAt")) continue;
    if (!["$set", "$inc"].includes(operator) || Object.keys(fields).some(k => !allowed.has(k))) {
      throw Error("Official request scope is immutable.");
    }
  }
});
module.exports = mongoose.models.OfficialRecordsRequest ||
  mongoose.model("OfficialRecordsRequest", schema);
