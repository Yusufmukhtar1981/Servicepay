"use strict";
/**
 * Operator-run only (never imported by startup, routes or workers). Production
 * disables automatic collection and index creation, so SDDE storage must be
 * created here. Additive: never drops, syncs, renames or rewrites anything.
 *
 *   node scripts/provisionSddeStorage.js            # report only
 *   node scripts/provisionSddeStorage.js --apply    # create what is missing
 */
const mongoose = require("mongoose");
const exported = require("../models/sdde.models");

const sddeModels = () => Object.values(exported).filter((m) => m?.schema && m?.collection);

async function provision(connection = mongoose.connection, { apply = false } = {}) {
  const db = connection.db;
  const names = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const report = { collections: [], indexes: [] };
  for (const Model of sddeModels()) {
    const name = Model.collection.name;
    const exists = names.has(name);
    if (!exists) {
      report.collections.push(name);
      if (apply) await db.createCollection(name);
    }
    const current = exists ? await db.collection(name).indexes() : [];
    for (const [key, options] of Model.schema.indexes()) {
      if (current.some((i) => JSON.stringify(i.key) === JSON.stringify(key))) continue;
      report.indexes.push(`${name}:${Object.keys(key).join("+")}${options.unique ? " (unique)" : ""}`);
      if (apply) {
        const { background, ...rest } = options;
        await db.collection(name).createIndex(key, rest);
      }
    }
  }
  return report;
}

if (require.main === module) {
  (async () => {
    if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI must be configured securely.");
    const apply = process.argv.includes("--apply");
    await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
    try {
      console.log(JSON.stringify({ mode: apply ? "applied" : "report-only", ...(await provision(mongoose.connection, { apply })) }, null, 2));
    } finally {
      await mongoose.disconnect();
    }
  })().catch((error) => {
    console.error("SDDE provisioning did not complete:", error.codeName || error.name);
    process.exitCode = 1;
  });
}

module.exports = { provision };
