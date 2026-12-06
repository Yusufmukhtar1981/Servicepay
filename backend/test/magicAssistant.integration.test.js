const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const RateLimit = require("../models/aiSupportRateLimit.model");
const AppSettings = require("../models/appSettings.model");
const magic = require("../services/magicAssistant.service");

let mongo;
const now = Date.now();
test.before(async () => {
  // Run this file only through a secret-free child or an equivalent clean shell.
  for (const name of ["MONGODB_URI", "MONGO_URI", "DATABASE_URL",
    "OPENAI_API_KEY", "MAGIC_OPENAI_API_KEY", "MARKETING_OPENAI_API_KEY", "FIREBASE_SERVICE_ACCOUNT_JSON"]) {
    assert.equal(Boolean(process.env[name]), false, `Ambient ${name} must be absent`);
  }
  mongo = await MongoMemoryReplSet.create({
    binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY },
    replSet: { count: 1 },
    instanceOpts: [{ args: ["--nounixsocket"] }],
  });
  const uri = mongo.getUri();
  assert.ok(/^mongodb:\/\/127\.0\.0\.1:/.test(uri), "Only disposable loopback Mongo is permitted");
  await mongoose.connect(uri, { dbName: "magic_assistant_disposable" });
  await Promise.all([RateLimit.init(), AppSettings.init()]);
});
test.after(async () => { await mongoose.disconnect(); await mongo?.stop(); });
test.beforeEach(async () => {
  assert.equal(mongoose.connection.host, "127.0.0.1");
  await RateLimit.collection.deleteMany({});
  await AppSettings.collection.deleteMany({});
});

test("real Mongo concurrency enforces the independent $2 daily cap", async () => {
  await RateLimit.create({ user: "000000000000000000000001", bucket: -Math.floor(now / 86400000),
    count: 300000, expiresAt: new Date(now + 86400000) });
  const results = await Promise.all(Array.from({ length: 100 }, () => magic.reserveBudget({ now })));
  assert.equal(results.filter(Boolean).length, 20);
  const magicRow = await RateLimit.findOne({ user: magic.BUDGET_ID }).lean();
  assert.equal(magicRow.count, 2000000);
  const supportRow = await RateLimit.findOne({ user: "000000000000000000000001" }).lean();
  assert.equal(supportRow.count, 300000);
  assert.equal(await magic.reserveBudget({ now }), false);
  assert.equal(await magic.reserveBudget({ now: now + 86400000 }), true);
});

test("per-user rate counters do not consume Support counters or Magic dollar budget", async () => {
  const userId = new mongoose.Types.ObjectId();
  const window = Math.floor(now / 600000);
  await RateLimit.create({ user: userId, bucket: window, count: 10,
    expiresAt: new Date(now + 86400000) });
  const admissions = await Promise.all(Array.from({ length: 40 },
    () => magic.admitRequest({ userId, now })));
  assert.equal(admissions.filter(Boolean).length, 30);
  assert.equal((await RateLimit.findOne({ user: userId, bucket: window }).lean()).count, 10);
  assert.equal(await RateLimit.countDocuments({ user: magic.BUDGET_ID }), 0);
});

test("loading the registry never creates or enables production-style settings", async () => {
  await assert.rejects(magic.loadRegistry(), { statusCode: 503 });
  assert.equal(await AppSettings.countDocuments(), 0);
  await AppSettings.create({ key: "GLOBAL_SETTINGS", services: { dataEnabled: false } });
  const before = await AppSettings.findOne({ key: "GLOBAL_SETTINGS" }).lean();
  const rows = await magic.loadRegistry();
  assert.equal(rows.find(s => s.id === "data").available, false);
  const after = await AppSettings.findOne({ key: "GLOBAL_SETTINGS" }).lean();
  assert.deepEqual(after, before);
});

test("actual budget reservations survive ambiguous provider failure and cannot be replayed free", async () => {
  let calls = 0;
  const services = magic.registryFrom({ services: {}, fintechControl: {} });
  const result = await magic.interpret({ message: "Please help me connect", ready: true, services,
    reserve: () => magic.reserveBudget({ now }),
    provider: async () => { calls++; throw new Error("mock timeout"); } });
  assert.equal(result.aiUnavailableReason, "AI_PROVIDER_UNAVAILABLE");
  assert.equal(calls, 1);
  assert.equal((await RateLimit.findOne({ user: magic.BUDGET_ID }).lean()).count, 100000);
});

test("voice and interpretation share one atomic two-dollar daily cap", async () => {
  const amounts = [500000, 500000, 500000, 500000, ...Array(20).fill(100000)];
  const admitted = await Promise.all(amounts.map(reservationMicroUsd =>
    magic.reserveBudget({ now, reservationMicroUsd })));
  const total = amounts.reduce((sum, value, index) => sum + (admitted[index] ? value : 0), 0);
  assert.equal(total, 2000000);
  assert.equal((await RateLimit.findOne({ user: magic.BUDGET_ID }).lean()).count, total);
  await assert.rejects(magic.reserveBudget({ now, reservationMicroUsd: 1 }), { statusCode: 400 });
  assert.equal(await magic.reserveBudget({ now }), false);
});
