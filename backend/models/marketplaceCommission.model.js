const mongoose = require("mongoose");

const schema = new mongoose.Schema({
  // Native _id uniqueness is the financial event's idempotency constraint.
  _id: { type: String },
  order: { type: mongoose.Schema.Types.ObjectId, ref: "MarketplaceOrder", required: true },
  merchant: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  event: { type: String, enum: ["RESERVED", "EARNED", "REVERSED"], required: true },
  amountKobo: { type: Number, required: true, min: 0 },
  policyVersion: { type: Number, required: true },
  reference: { type: String, required: true },
  createdAt: { type: Date, default: Date.now, immutable: true },
}, { autoCreate: false, autoIndex: false, versionKey: false });

schema.pre("save", function () {
  if (!this.isNew) throw new Error("Marketplace commission entries are immutable.");
});
for (const operation of [
  "updateOne", "updateMany", "findOneAndUpdate", "replaceOne",
  "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete", "bulkWrite",
]) {
  schema.pre(operation, function () {
    throw new Error("Marketplace commission entries are append-only.");
  });
}
schema.pre("deleteOne", { document: true, query: false }, function () {
  throw new Error("Marketplace commission entries are append-only.");
});
module.exports = mongoose.model("MarketplaceCommission", schema);
