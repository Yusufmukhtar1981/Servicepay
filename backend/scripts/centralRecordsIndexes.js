"use strict";
// Default is an offline plan. Applying requires a separately provided target
// and explicit approval; never consumes ambient production MONGODB_URI.
const mongoose = require("mongoose");
const fs = require("node:fs");
const Requests = require("../models/officialRecordsRequest.model");
const Audit = require("../models/adminAuditLog.model");
const history = require("../services/adminTransactionHistory.service");
function plan() {
  const items = Requests.schema.indexes().map(([key, options]) =>
    ({ collection: Requests.collection.name, key, options }));
  items.push({ collection: Audit.collection.name,
    key: { "metadata.module": 1, "metadata.requestId": 1, createdAt: -1 },
    options: { name: "central_records_request_audit" } });
  for (const source of history.sources) {
    if (source.key === "audit") continue;
    for (const owner of [source.owner, source.other].filter(Boolean)) items.push({
      collection: source.model.collection.name, key: { [owner]: 1, createdAt: -1, _id: -1 },
      options: { name: "central_records_" + source.key.replaceAll("-", "_") + "_" + owner },
    });
  }
  return items;
}
async function apply(db, checkpoint = async () => {}) {
  const created = [];
  const names = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map(c => c.name));
  // No financial collection is provisioned or rewritten by this migration.
  if (!names.has(Requests.collection.name)) await db.createCollection(Requests.collection.name);
  for (const item of plan()) {
    if (!names.has(item.collection) && item.collection !== Requests.collection.name) continue;
    const collection = db.collection(item.collection);
    const existing = await collection.listIndexes().toArray();
    if (existing.some(i => JSON.stringify(i.key) === JSON.stringify(item.key) &&
        Boolean(i.unique) === Boolean(item.options.unique))) continue;
    if (existing.length >= 60) throw Error("Index capacity needs manual review: " + item.collection);
    await collection.createIndex(item.key, item.options);
    created.push({ collection: item.collection, name: item.options.name });
    await checkpoint({ created, financialRecordsChanged: 0 });
  }
  return { created, financialRecordsChanged: 0,
    rollback: "Drop only the exact indexes listed in created after review; do not drop collections or records." };
}
if (require.main === module) (async () => {
  if (!process.argv.includes("--apply")) {
    console.log(JSON.stringify({ mode: "OFFLINE_PLAN", indexes: plan() }, null, 2)); return;
  }
  if (!process.argv.includes("--approved") || !process.env.CENTRAL_RECORDS_MONGODB_URI ||
      !process.env.CENTRAL_RECORDS_MIGRATION_MANIFEST) {
    throw Error("Approved target and migration manifest path are required.");
  }
  const path = process.env.CENTRAL_RECORDS_MIGRATION_MANIFEST;
  if (fs.existsSync(path)) throw Error("Never overwrite an existing migration manifest.");
  await mongoose.connect(process.env.CENTRAL_RECORDS_MONGODB_URI, { autoIndex: false, autoCreate: false });
  try {
    fs.writeFileSync(path, JSON.stringify({ created: [], state: "STARTED" }), { mode: 0o600, flag: "wx" });
    const result = await apply(mongoose.connection.db, progress =>
      fs.writeFileSync(path, JSON.stringify(progress, null, 2), { mode: 0o600 }));
    fs.writeFileSync(path, JSON.stringify(result, null, 2), { mode: 0o600 });
    console.log("Index preparation finished; financial records were not modified.");
  } finally { await mongoose.disconnect(); }
})().catch(() => { console.error("Index preparation stopped; inspect the approved target and plan without exposing credentials."); process.exitCode = 1; });
module.exports = { plan, apply };
