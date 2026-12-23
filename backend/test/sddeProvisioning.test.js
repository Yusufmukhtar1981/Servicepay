"use strict";
// Runs with the production startup guard installed, which refuses writes to
// collections that do not exist.
const startupReadiness = require("../services/startupReadiness.service");
startupReadiness.configure();

const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

const models = require("../models/sdde.models");
const lab = require("../services/sdde/sddeRealLab.service");
const engine = require("../services/sdde/sddeEngine.service");
const { provision } = require("../scripts/provisionSddeStorage");
const { hashToken } = require("../services/sdde/sddeCrypto");

test("SDDE storage must be provisioned, and provisioning makes real test records persist", { timeout: 120000 }, async (t) => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(mongo.getUri(), { dbName: "sdde-provisioning-test" });
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });
  const db = mongoose.connection.db;
  for (const spec of startupReadiness.manifest) {
    await db.createCollection(spec.collection).catch(() => {});
    await db.collection(spec.collection).createIndex(spec.key, {
      unique: true,
      ...(spec.partial ? { partialFilterExpression: spec.partial } : {}),
      ...(spec.sparse ? { sparse: true } : {}),
      name: spec.id,
    });
  }
  // Mirror production before the fix: earlier SDDE collections exist, the new ones do not.
  for (const m of ["SddeSettings", "SddeSimDevice", "SddeAuditLog"]) await db.createCollection(models[m].collection.name);
  await startupReadiness.verify(mongoose.connection);

  const device = await models.SddeSimDevice.create({
    deviceCode: "DEV-P", label: "P", network: "MTN", simPhoneMasked: "x", deviceType: "ANDROID_CONTROLLER",
    authTokenHash: hashToken("t"), deviceUid: "u", enabled: true, lastHeartbeatAt: new Date(),
  });
  const admin = { _id: new mongoose.Types.ObjectId(), role: "HEAD_OFFICE" };
  const req = (body = {}, params = {}) => ({ user: admin, body, params, query: {}, headers: {} });
  const input = {
    deviceId: String(device._id), network: "MTN", simPhone: "08030002222", companyOwnedConfirmed: true,
    balanceCheckedNow: true, originalBundleMb: 10240, verifiedBalanceMb: 3000, purchaseCost: 2900,
    expiresAt: new Date(Date.now() + 864000000).toISOString(), minRemainingMb: 500,
    minTransferMb: 100, maxTransferMb: 1024, dailyMaxTransfers: 5, dailyMaxMb: 2048,
  };
  await assert.rejects(models.SddeRealInventory.create({ network: "MTN" }));
  await assert.rejects(lab.saveInventory(req(input)), { code: "SDDE_STORAGE_NOT_PROVISIONED" });

  const planned = await provision(mongoose.connection);
  assert.ok(planned.collections.includes("sdderealinventories"));
  assert.ok(!(await db.listCollections({ name: "sdderealinventories" }).hasNext()), "report mode writes nothing");
  await provision(mongoose.connection, { apply: true });
  assert.deepEqual(await provision(mongoose.connection, { apply: true }), { collections: [], indexes: [] });

  const saved = await lab.saveInventory(req(input));
  await lab.saveInventory(req({ ...input, simPhone: "", verifiedBalanceMb: 2900 }));
  await lab.addRecipient(req({ phone: "08030001111", label: "Test" }));
  const { transfer } = await lab.createTransfer(req({
    idempotencyKey: "provisioning-key", deviceId: String(device._id), network: "MTN",
    recipientPhone: "08030001111", quantityMb: 100, confirmRealData: true,
  }));
  await lab.cancelTransfer(req({}, { id: String(transfer._id) }));
  await engine.logDeviceActivity({ deviceId: device._id, deviceCode: "DEV-P", eventType: "HEARTBEAT", message: "ok" });

  const view = await lab.getLab();
  assert.equal(String(view.inventory[0]._id), String(saved._id));
  assert.equal(view.inventory[0].verifiedBalanceMb, 2900);
  assert.deepEqual(view.transfers[0].history.map((h) => h.status), ["CREATED", "QUEUED", "CANCELLED"]);
  assert.equal(await models.SddeDeviceActivityLog.countDocuments(), 1);
});
