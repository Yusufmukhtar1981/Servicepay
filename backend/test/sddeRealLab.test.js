"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");

process.env.JWT_SECRET = "public-test-only-secret";
delete process.env.MONGODB_URI;
delete process.env.MONGO_URI;

const models = require("../models/sdde.models");
const lab = require("../services/sdde/sddeRealLab.service");
const adapter = require("../services/sdde/sddeRealAdapter");
const { hashToken } = require("../services/sdde/sddeCrypto");
const { SddeSimDevice, SddeRealInventory, SddeRealTransfer, SddeTransaction, SddeInventory, SddeAuditLog } = models;

test("Real Transfer Lab: controlled operator-assisted workflow", { timeout: 120000 }, async (t) => {
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(mongo.getUri(), { dbName: "sdde-real-lab-test" });
  await Promise.all(Object.values(models).filter((m) => m?.init).map((m) => m.init()));
  const app = express();
  app.use(express.json());
  app.use("/api/sdde", require("../routes/sdde.routes"));
  const server = app.listen(0);
  t.after(async () => {
    server.close();
    await mongoose.disconnect();
    await mongo.stop();
  });
  const base = `http://127.0.0.1:${server.address().port}/api/sdde`;
  const admin = { _id: new mongoose.Types.ObjectId(), role: "HEAD_OFFICE" };
  const req = (body = {}, params = {}) => ({ user: admin, body, params, query: {}, headers: {} });

  const makeDevice = (code) =>
    SddeSimDevice.create({
      deviceCode: code, label: code, network: "MTN", simPhoneMasked: "0803****000",
      deviceType: "ANDROID_CONTROLLER", authTokenHash: hashToken(`token-${code}`), deviceUid: `uid-${code}`,
      enabled: true, lastHeartbeatAt: new Date(),
    });
  const device = await makeDevice("DEV-A");
  const other = await makeDevice("DEV-B");
  const phoneApi = async (path, { code = "DEV-A", uid = `uid-${code}`, body } = {}) => {
    const res = await fetch(`${base}/controller/real-transfers${path}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", "x-device-code": code, "x-device-uid": uid, authorization: `Bearer token-${code}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, ...(await res.json()) };
  };

  // Head Office routes reject anonymous callers.
  for (const [method, path] of [["GET", "/real-lab"], ["POST", "/real-lab/transfers"], ["PUT", "/real-lab/inventory"]]) {
    assert.equal((await fetch(base + path, { method })).status, 401);
  }

  await lab.addRecipient(req({ phone: "+234 803 000 1111", label: "Test line" }));
  const inventoryInput = {
    deviceId: String(device._id), network: "MTN", simPhone: "08030002222", companyOwnedConfirmed: true,
    balanceCheckedNow: true, originalBundleMb: 10240, verifiedBalanceMb: 3000, purchaseCost: 2900,
    expiresAt: new Date(Date.now() + 86400000 * 10).toISOString(), minRemainingMb: 500,
    minTransferMb: 100, maxTransferMb: 1024, dailyMaxTransfers: 10, dailyMaxMb: 5000,
  };
  await assert.rejects(lab.saveInventory(req({ ...inventoryInput, verifiedBalanceMb: "" })), /required/);
  const inventory = await lab.saveInventory(req(inventoryInput));
  assert.equal(inventory.costPerGb, 290);
  assert.equal(inventory.availableMb, 2500);
  assert.equal(inventory.simPhoneEncrypted, undefined);

  let seq = 0;
  const input = (extra = {}) => ({
    idempotencyKey: `request-key-${++seq}`, deviceId: String(device._id), network: "MTN",
    recipientPhone: "08030001111", quantityMb: 100, confirmRealData: true, ...extra,
  });
  const create = (extra) => lab.createTransfer(req(input(extra))).then((r) => r.transfer);
  const age = () => SddeRealTransfer.collection.updateMany({}, { $set: { createdAt: new Date(Date.now() - 120000) } });
  const stock = () => SddeRealInventory.findById(inventory._id).lean();
  const resolve = (id, body) => lab.resolveTransfer(req(body, { id: String(id) }));

  await assert.rejects(create({ recipientPhone: "08099999999" }), { code: "RECIPIENT_NOT_APPROVED" });
  await assert.rejects(create({ deviceId: String(other._id) }), /No enabled real test inventory/);
  await assert.rejects(create({ quantityMb: 2048 }), { code: "TRANSFER_LIMIT" });
  await assert.rejects(create({ network: "GLO" }), { code: "NETWORK_DISABLED" });

  // Concurrent duplicates and a second request: exactly one transfer exists.
  const same = input();
  const race = await Promise.allSettled([lab.createTransfer(req(same)), lab.createTransfer(req(same)), lab.createTransfer(req(input()))]);
  assert.equal(await SddeRealTransfer.countDocuments(), 1);
  assert.ok(race.some((r) => r.status === "fulfilled"));
  assert.equal((await stock()).reservedMb, 100);
  const first = await SddeRealTransfer.findOne();
  assert.equal(first.status, "QUEUED");
  assert.equal(first.estimatedCost, 28.32);
  await age();
  await assert.rejects(create(), { code: "DUPLICATE_UNRESOLVED" });
  await assert.rejects(create({ quantityMb: 200 }), { code: "DEVICE_BUSY" });

  // Delivery, device identity, acceptance.
  assert.equal((await phoneApi("/current", { uid: "stolen" })).status, 401);
  assert.equal((await phoneApi("/current", { code: "DEV-B" })).data.transfer, null);
  const received = (await phoneApi("/current")).data.transfer;
  assert.equal(received.status, "DEVICE_RECEIVED");
  assert.equal(received.recipientPhone, "08030001111");
  assert.equal((await phoneApi(`/${first._id}/accept`, { body: {} })).status, 409);
  assert.equal((await phoneApi(`/${first._id}/displayed`, { body: {} })).data.transfer.status, "AWAITING_OPERATOR");
  assert.equal((await phoneApi(`/${first._id}/accept`, { code: "DEV-B", body: {} })).status, 404);
  assert.equal((await phoneApi(`/${first._id}/accept`, { body: {} })).data.transfer.status, "PROCESSING");
  await assert.rejects(lab.cancelTransfer(req({}, { id: String(first._id) })), /not accepted/);

  // Evidence: accepting alone can never become success.
  await assert.rejects(resolve(first._id, { outcome: "SUCCESS", note: "Trying too early", balanceAfterMb: 2900, recipientConfirmed: true }), /cannot be marked/);
  const result = { outcome: "SENT", networkResponse: "You have gifted 100MB to 08030001111.", evidenceJpegBase64: "/9j/4AAQSkZJRg==" };
  assert.equal((await phoneApi(`/${first._id}/result`, { body: result })).data.transfer.status, "AWAITING_VERIFICATION");
  assert.equal((await phoneApi(`/${first._id}/result`, { body: result })).data.transfer.status, "AWAITING_VERIFICATION");
  await assert.rejects(resolve(first._id, { outcome: "SUCCESS", note: "Balance checked only", balanceAfterMb: 2900 }), { code: "EVIDENCE_REQUIRED" });
  const done = await resolve(first._id, { outcome: "SUCCESS", note: "Recipient confirmed by phone call", balanceAfterMb: 2900, recipientConfirmed: true });
  assert.equal(done.status, "SUCCESS");
  assert.ok(done.operatorDurationMs >= 0 && done.totalDurationMs > 0);
  assert.deepEqual(done.history.map((h) => h.status), ["CREATED", "QUEUED", "DEVICE_RECEIVED", "AWAITING_OPERATOR", "PROCESSING", "AWAITING_VERIFICATION", "SUCCESS"]);
  assert.equal((await lab.getEvidence(req({}, { id: String(first._id) }))).jpegBase64, "/9j/4AAQSkZJRg==");
  let s = await stock();
  assert.deepEqual([s.verifiedBalanceMb, s.reservedMb, s.transferredMb], [2900, 0, 100]);
  await assert.rejects(resolve(first._id, { outcome: "FAILED", note: "Attempt to flip result", balanceAfterMb: 3000 }), /cannot be marked/);

  const accept = async () => {
    await age();
    const tx = await create();
    await phoneApi("/current");
    await phoneApi(`/${tx._id}/displayed`, { body: {} });
    await phoneApi(`/${tx._id}/accept`, { body: {} });
    return tx;
  };

  // Uncertain outcome holds the reservation and device lock until reconciliation.
  const unsure = await accept();
  assert.equal((await phoneApi(`/${unsure._id}/result`, { body: { outcome: "UNCERTAIN", networkResponse: "Screen closed, no SMS" } })).data.transfer.status, "PENDING_RECONCILIATION");
  await age();
  await assert.rejects(create(), { code: "DUPLICATE_UNRESOLVED" });
  await assert.rejects(create({ quantityMb: 200 }), { code: "DEVICE_BUSY" });
  assert.equal((await stock()).reservedMb, 100);
  await resolve(unsure._id, { outcome: "FAILED", note: "Balance unchanged; recipient got nothing", balanceAfterMb: 2900 });
  s = await stock();
  assert.deepEqual([s.verifiedBalanceMb, s.reservedMb, s.transferredMb], [2900, 0, 100]);

  // Silent operator: timeout becomes PENDING_RECONCILIATION, one late report is recorded.
  const silent = await accept();
  await SddeRealTransfer.updateOne({ _id: silent._id }, { $set: { acceptedAt: new Date(Date.now() - 3600000) } });
  assert.equal((await phoneApi("/current")).data.transfer.status, "PENDING_RECONCILIATION");
  await phoneApi(`/${silent._id}/result`, { body: { outcome: "SENT", networkResponse: "Gifted 100MB successfully" } });
  const late = await SddeRealTransfer.findById(silent._id);
  assert.equal(late.status, "PENDING_RECONCILIATION");
  assert.equal(late.networkResponse, "Gifted 100MB successfully");
  await resolve(silent._id, { outcome: "SUCCESS", note: "Recipient showed the data alert", balanceAfterMb: 2800, recipientConfirmed: true });

  // Rejection and emergency stop release reservations.
  await age();
  const rejected = await create();
  await phoneApi("/current");
  assert.equal((await phoneApi(`/${rejected._id}/reject`, { body: {} })).data.transfer.status, "CANCELLED");
  const stopped = await create();
  await lab.updateControls(req({ emergencyStop: true }));
  assert.equal((await SddeRealTransfer.findById(stopped._id)).status, "CANCELLED");
  await assert.rejects(create(), { code: "EMERGENCY_STOP" });
  await lab.updateControls(req({ emergencyStop: false }));
  assert.equal((await stock()).reservedMb, 0);

  // Limits and balance protections.
  await SddeRealInventory.updateOne({}, { $set: { dailyMaxMb: 300 } });
  await assert.rejects(create(), { code: "DAILY_LIMIT" });
  await SddeRealInventory.updateOne({}, { $set: { dailyMaxMb: 5000, verifiedBalanceMb: 550 } });
  await assert.rejects(create(), { code: "INSUFFICIENT_BALANCE" });
  await SddeRealInventory.updateOne({}, { $set: { lastVerifiedAt: new Date(Date.now() - 172800000) } });
  await assert.rejects(create(), { code: "BALANCE_STALE" });
  assert.equal((await SddeSimDevice.findById(device._id)).activeRealTransferId, null);

  // Isolation and safety.
  assert.equal(await SddeTransaction.countDocuments(), 0);
  assert.equal(await SddeInventory.countDocuments(), 0);
  assert.ok((await SddeAuditLog.countDocuments()) > 5);
  assert.equal(adapter.AUTOMATIC_EXECUTION_ENABLED, false);
  await assert.rejects(adapter.productionRegistry.MTN.requestTransfer({}), { code: "AUTOMATIC_EXECUTION_DISABLED" });
  const view = await lab.getLab();
  assert.ok(view.transfers.every((x) => !x.recipientPhoneEncrypted && !x.evidenceImageEncrypted && !x.idempotencyKey));
});
