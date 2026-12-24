"use strict";
// Operator step, run once before release: creates the invitation collection and
// its indexes. Touches no existing collection or record.
const mongoose = require("mongoose");

(async () => {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required.");
  await mongoose.connect(process.env.MONGODB_URI, { autoCreate: false, autoIndex: false });
  const Model = require("../models/customerOnboarding.model");
  const existing = await mongoose.connection.db.listCollections({ name: Model.collection.name }).hasNext();
  if (!existing) await Model.createCollection();
  await Model.createIndexes();
  console.log((await Model.collection.indexes()).map(index => index.name));
  await mongoose.disconnect();
})().catch(async error => {
  console.error(error.message);
  await mongoose.disconnect();
  process.exitCode = 1;
});
