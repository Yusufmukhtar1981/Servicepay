const mongoose = require("mongoose");
const { CashGift, CashGiftConfig, CashGiftAuditLog } = require("../models/cashGift.model");

async function ensureCollection(db, name) {
  const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
  if (!exists) {
    await db.createCollection(name);
    console.log(`[PROVISION] Created collection: ${name}`);
  } else {
    console.log(`[PROVISION] Collection already exists: ${name}`);
  }
}

async function run() {
  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is required.");
  }
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;

  for (const model of [CashGift, CashGiftConfig, CashGiftAuditLog]) {
    await ensureCollection(db, model.collection.name);
    await model.createIndexes();
    console.log(`[PROVISION] Verified indexes for: ${model.collection.name}`);
  }

  await mongoose.disconnect();
  console.log("[PROVISION] Cash Gift storage provisioning complete.");
}

run().catch((err) => {
  console.error("[PROVISION] Failed:", err);
  process.exit(1);
});
