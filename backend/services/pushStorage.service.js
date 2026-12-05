const mongoose = require("mongoose");
const models = [
  require("../models/customerPushDevice.model"),
  require("../models/customerPushSourceState.model"),
  require("../models/pushCampaign.model"),
  require("../models/pushRecipient.model"),
];
const Notification = require("../models/notification.model");
const checked = new WeakMap();
async function verifyPushStorage({ force = false } = {}) {
  const db = mongoose.connection.db;
  if (!db) throw Object.assign(Error("Notification storage is unavailable."), { status: 503 });
  if (force) checked.delete(db);
  if (!force && Date.now() - (checked.get(db) || 0) < 60000) return;
  const names = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map(row => row.name));
  for (const model of [...models, Notification]) {
    if (!names.has(model.collection.name)) throw Object.assign(Error("Notification storage must be provisioned before sending."), { status: 503 });
    const actual = await db.collection(model.collection.name).indexes();
    const required = model === Notification
      ? model.schema.indexes().filter(([key]) => "dedupeKey" in key || "customerPush.state" in key)
      : model.schema.indexes();
    for (const [key, options] of required) {
      if (!actual.some(index => JSON.stringify(index.key) === JSON.stringify(key) &&
        Boolean(index.unique) === Boolean(options.unique) &&
        Boolean(index.sparse) === Boolean(options.sparse) &&
        JSON.stringify(index.partialFilterExpression || null) === JSON.stringify(options.partialFilterExpression || null))) {
        throw Object.assign(Error("Required notification indexes are not verified. Sending remains blocked."), { status: 503 });
      }
    }
  }
  checked.set(db, Date.now());
}
module.exports = { verifyPushStorage };
