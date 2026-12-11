const Device = require("../models/customerPushDevice.model");
const Request = require("../models/manualPushRequest.model");
const verified = new WeakMap();
async function verifyManualPushStorage({ devicesOnly = false, force = false } = {}) {
  const db = Device.db.db, key = devicesOnly ? "device" : "manual";
  if (!db) throw Object.assign(Error("Notification storage is unavailable."), { status: 503 });
  const cache = verified.get(db) || {};
  if (!force && Date.now() - (cache[key] || 0) < 60000) return;
  if (force) delete cache[key];
  for (const model of devicesOnly ? [Device] : [Device, Request]) {
    if (!await db.listCollections({ name: model.collection.name }, { nameOnly: true }).hasNext())
      throw Object.assign(Error("Manual notification storage has not been provisioned."), { status: 503 });
    const indexes = await db.collection(model.collection.name).indexes();
    for (const [fields, options] of model.schema.indexes()) {
      if (!indexes.some(index => JSON.stringify(index.key) === JSON.stringify(fields) &&
          Boolean(index.unique) === Boolean(options.unique) &&
          JSON.stringify(index.partialFilterExpression || null) === JSON.stringify(options.partialFilterExpression || null)))
        throw Object.assign(Error("Required manual notification indexes are missing. Sending is blocked."), { status: 503 });
    }
  }
  cache[key] = Date.now(); verified.set(db, cache);
}
module.exports = { verifyManualPushStorage };
