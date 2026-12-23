"use strict";
/**
 * Real Transfer Lab: operator-assisted, controlled test transfers on company
 * devices. It never touches customer wallets, sandbox records, production
 * inventory, revenue reports or external provider routing.
 */
const crypto = require("crypto");
const mongoose = require("mongoose");
const {
  NETWORKS,
  SddeSettings,
  SddeSimDevice,
  SddeRealInventory,
  SddeRealTransfer,
} = require("../../models/sdde.models");
const { encryptSecret, decryptSecret, hashToken, maskPhone } = require("./sddeCrypto");
const { describeAdapter } = require("./sddeRealAdapter");
const engine = require("./sddeEngine.service");

const TERMINAL = ["SUCCESS", "FAILED", "CANCELLED"];
const BEFORE_ACCEPT = ["CREATED", "QUEUED", "DEVICE_RECEIVED", "AWAITING_OPERATOR"];
const VERIFIABLE = ["AWAITING_VERIFICATION", "PENDING_RECONCILIATION"];
const QUEUE_EXPIRY_MS = 30 * 60 * 1000;
const PROCESSING_TIMEOUT_MS = 15 * 60 * 1000;
const BALANCE_FRESH_MS = 24 * 60 * 60 * 1000;
const MIN_CREATE_INTERVAL_MS = 60 * 1000;
const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const MAX_EVIDENCE_CHARS = 70000; // stays inside the API's default JSON body limit

function fail(message, status = 400, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}
const clean = (v, max = 200) => String(v ?? "").trim().slice(0, max);

function normalizePhone(raw) {
  let digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("234") && digits.length === 13) digits = `0${digits.slice(3)}`;
  if (!/^0[789][01]\d{8}$/.test(digits)) throw fail("Enter a valid 11-digit Nigerian mobile number.");
  return digits;
}

function wholeNumber(value, label, { min = 0, max = 10 * 1024 * 1024 } = {}) {
  if (value === "" || value === null || value === undefined) throw fail(`${label} is required.`);
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw fail(`${label} must be a whole number between ${min} and ${max}.`);
  }
  return n;
}

const audit = (req, action, entityType, entityId, summary, metadata = {}) =>
  engine.writeAudit(req, { action, entityType, entityId, mode: "PRODUCTION", summary, metadata });

const entry = (status, actor, note = "") => ({ status, at: new Date(), actor, note: clean(note, 400) });

/**
 * Production never creates collections or indexes on first use, and the
 * duplicate-request protections depend on the unique indexes. Refuse to write
 * until both exist, and say what is missing.
 */
let storageVerified = null;
async function assertStorage() {
  if (storageVerified === mongoose.connection.db) return;
  const db = mongoose.connection.db;
  const missing = [];
  for (const Model of [SddeRealInventory, SddeRealTransfer]) {
    const name = Model.collection.name;
    const exists = await db.listCollections({ name }, { nameOnly: true }).hasNext();
    const indexes = exists ? await db.collection(name).indexes() : [];
    for (const [key, options] of Model.schema.indexes()) {
      if (!options.unique) continue;
      if (!indexes.some((i) => i.unique && JSON.stringify(i.key) === JSON.stringify(key))) {
        missing.push(`${name} (${Object.keys(key).join("+")})`);
      }
    }
  }
  if (missing.length) {
    throw fail(
      `Real test storage is not provisioned on the server, so nothing was saved. Missing: ${missing.join(", ")}.`,
      503,
      "SDDE_STORAGE_NOT_PROVISIONED"
    );
  }
  storageVerified = db;
}

async function inTransaction(work) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

/**
 * The only way a transfer changes status. The status filter makes concurrent
 * or repeated calls safe; terminal states release the reservation and the
 * device lock in the same transaction.
 */
async function transition({ id, from, to, actor, note, set = {}, filter = {} }) {
  return inTransaction(async (session) => {
    const now = new Date();
    const current = await SddeRealTransfer.findOne({ _id: id, status: { $in: from }, ...filter }).session(session);
    if (!current) return null;
    const terminal = TERMINAL.includes(to);
    const update = { ...set, status: to };
    if (terminal) {
      update.completedAt = now;
      update.totalDurationMs = now - current.createdAt;
    }
    const next = await SddeRealTransfer.findOneAndUpdate(
      { _id: id, status: current.status },
      { $set: update, $push: { history: entry(to, actor, note) } },
      { new: true, session }
    );
    if (!next) return null;
    if (terminal) {
      const inc = { reservedMb: -next.quantityMb };
      if (to === "SUCCESS") inc.transferredMb = next.quantityMb;
      const inventorySet = {};
      if (update.balanceAfterMb !== undefined && update.balanceAfterMb !== null) {
        inventorySet.verifiedBalanceMb = update.balanceAfterMb;
        inventorySet.lastVerifiedAt = now;
      }
      const released = await SddeRealInventory.updateOne(
        { _id: next.inventoryId, reservedMb: { $gte: next.quantityMb } },
        { $inc: inc, ...(Object.keys(inventorySet).length ? { $set: inventorySet } : {}) },
        { session }
      );
      if (!released.modifiedCount) throw fail("Inventory reservation is inconsistent; no change was made.", 409);
      await SddeSimDevice.updateOne(
        { _id: next.deviceId, activeRealTransferId: next._id },
        { $set: { activeRealTransferId: null } },
        { session }
      );
    }
    return next;
  });
}

/** Lazy sweep: unaccepted requests expire; silent accepted requests need reconciliation (never retried). */
async function sweep(extra = {}) {
  const now = Date.now();
  const stale = await SddeRealTransfer.find({
    ...extra,
    $or: [
      { status: { $in: BEFORE_ACCEPT }, createdAt: { $lt: new Date(now - QUEUE_EXPIRY_MS) } },
      { status: "PROCESSING", acceptedAt: { $lt: new Date(now - PROCESSING_TIMEOUT_MS) } },
    ],
  })
    .select("_id status")
    .lean();
  for (const row of stale) {
    const processing = row.status === "PROCESSING";
    await transition({
      id: row._id,
      from: processing ? ["PROCESSING"] : BEFORE_ACCEPT,
      to: processing ? "PENDING_RECONCILIATION" : "CANCELLED",
      actor: "SYSTEM",
      note: processing
        ? "No result received within 15 minutes. Outcome unknown; do not resend."
        : "Expired before the operator accepted it.",
    });
  }
}

function presentTransfer(doc, { forDevice = false } = {}) {
  const t = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  const phone = decryptSecret(t.recipientPhoneEncrypted);
  const evidence = t.evidenceImageEncrypted;
  delete t.recipientPhoneEncrypted;
  delete t.evidenceImageEncrypted;
  delete t.idempotencyKey;
  t.hasEvidenceImage = Boolean(evidence);
  // The handset only needs the full number while the request is open.
  t.recipientPhone = forDevice && TERMINAL.includes(t.status) ? maskPhone(phone) : phone;
  return t;
}

function presentInventory(doc) {
  const inv = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  inv.simPhoneMasked = maskPhone(decryptSecret(inv.simPhoneEncrypted));
  delete inv.simPhoneEncrypted;
  const expired = new Date(inv.expiresAt) <= new Date();
  inv.expired = expired;
  inv.balanceStale = Date.now() - new Date(inv.lastVerifiedAt).getTime() > BALANCE_FRESH_MS;
  inv.availableMb = expired ? 0 : Math.max(0, inv.verifiedBalanceMb - inv.reservedMb - inv.minRemainingMb);
  return inv;
}

// ---------- HEAD OFFICE ----------
async function getLab() {
  await sweep();
  const settings = await engine.getOrInitSettings();
  const [devices, inventory, transfers] = await Promise.all([
    SddeSimDevice.find({ deviceType: "ANDROID_CONTROLLER" }).sort({ createdAt: -1 }).lean(),
    SddeRealInventory.find().sort({ createdAt: -1 }).lean(),
    SddeRealTransfer.find().select("-evidenceImageEncrypted -idempotencyKey").sort({ createdAt: -1 }).limit(100).lean(),
  ]);
  const imageIds = new Set(
    (
      await SddeRealTransfer.find({ _id: { $in: transfers.map((t) => t._id) }, evidenceImageEncrypted: { $ne: "" } })
        .select("_id")
        .lean()
    ).map((t) => String(t._id))
  );
  const lab = settings.realLab || {};
  return {
    adapter: describeAdapter(),
    emergencyStop: Boolean(lab.emergencyStop || settings.emergencyKillSwitch),
    emergencyStopReason: lab.emergencyStopReason || "",
    networkEnabled: Object.fromEntries(NETWORKS.map((n) => [n, Boolean(lab.networkEnabled?.[n])])),
    approvedRecipients: (lab.approvedRecipients || []).map((r) => ({
      _id: r._id,
      label: r.label,
      phone: decryptSecret(r.phoneEncrypted),
    })),
    devices: devices.map((d) => ({
      _id: d._id,
      deviceCode: d.deviceCode,
      label: d.label,
      network: d.network,
      enabled: d.enabled,
      credentialStatus: d.credentialStatus,
      appVersion: d.appVersion,
      connectionStatus: engine.computeActualConnectionStatus(d),
      busy: Boolean(d.activeRealTransferId),
    })),
    inventory: inventory.map(presentInventory),
    transfers: transfers.map((t) => ({ ...presentTransfer(t), hasEvidenceImage: imageIds.has(String(t._id)) })),
  };
}

async function updateControls(req) {
  const b = req.body || {};
  const settings = await engine.getOrInitSettings();
  const set = {};
  if (typeof b.emergencyStop === "boolean") {
    set["realLab.emergencyStop"] = b.emergencyStop;
    set["realLab.emergencyStopReason"] = b.emergencyStop ? clean(b.reason, 300) || "Stopped by Head Office" : "";
  }
  for (const n of NETWORKS) {
    if (typeof b.networkEnabled?.[n] === "boolean") set[`realLab.networkEnabled.${n}`] = b.networkEnabled[n];
  }
  if (!Object.keys(set).length) throw fail("No lab control change supplied.");
  await SddeSettings.updateOne({ _id: settings._id }, { $set: set });
  await audit(req, "SDDE_REAL_LAB_CONTROLS", "SddeSettings", settings._id, "Real Transfer Lab controls changed", set);
  if (b.emergencyStop === true) {
    const open = await SddeRealTransfer.find({ status: { $in: BEFORE_ACCEPT } }).select("_id").lean();
    for (const row of open) {
      await transition({ id: row._id, from: BEFORE_ACCEPT, to: "CANCELLED", actor: "HEAD_OFFICE", note: "Emergency stop." });
    }
  }
  return getLab();
}

async function addRecipient(req) {
  const phone = normalizePhone(req.body?.phone);
  const label = clean(req.body?.label, 80);
  if (!label) throw fail("Name this approved test recipient.");
  const settings = await engine.getOrInitSettings();
  const phoneHash = hashToken(phone);
  const result = await SddeSettings.updateOne(
    { _id: settings._id, "realLab.approvedRecipients.phoneHash": { $ne: phoneHash }, "realLab.approvedRecipients.19": { $exists: false } },
    {
      $push: {
        "realLab.approvedRecipients": { label, phoneHash, phoneEncrypted: encryptSecret(phone), addedBy: req.user?._id || null },
      },
    }
  );
  if (!result.modifiedCount) throw fail("That number is already approved, or the 20-number limit is reached.", 409);
  await audit(req, "SDDE_REAL_RECIPIENT_ADDED", "SddeSettings", settings._id, `Approved test recipient ${maskPhone(phone)}`);
  return getLab();
}

async function removeRecipient(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid recipient.");
  const settings = await engine.getOrInitSettings();
  await SddeSettings.updateOne({ _id: settings._id }, { $pull: { "realLab.approvedRecipients": { _id: id } } });
  await audit(req, "SDDE_REAL_RECIPIENT_REMOVED", "SddeSettings", settings._id, "Removed an approved test recipient");
  return getLab();
}

/** Create or re-verify the real test bundle for a device SIM. Nothing is assumed from the original bundle. */
async function saveInventory(req) {
  await assertStorage();
  const b = req.body || {};
  if (!mongoose.isValidObjectId(b.deviceId)) throw fail("Select a registered Android Controller.");
  const device = await SddeSimDevice.findById(b.deviceId);
  if (!device || device.deviceType !== "ANDROID_CONTROLLER") throw fail("Select a registered Android Controller.");
  const network = String(b.network || "").toUpperCase();
  if (!NETWORKS.includes(network)) throw fail("Select a network.");
  if (b.companyOwnedConfirmed !== true) throw fail("Confirm that the device and SIM are company owned.");
  if (b.balanceCheckedNow !== true) throw fail("Confirm that you checked the current balance on the SIM.");
  const originalBundleMb = wholeNumber(b.originalBundleMb, "Original bundle (MB)", { min: 1 });
  const verifiedBalanceMb = wholeNumber(b.verifiedBalanceMb, "Current verified balance (MB)", { max: originalBundleMb });
  const purchaseCost = Number(b.purchaseCost);
  if (!Number.isFinite(purchaseCost) || purchaseCost <= 0) throw fail("Enter the bundle purchase cost.");
  const expiresAt = new Date(b.expiresAt);
  if (Number.isNaN(expiresAt.getTime()) || expiresAt <= new Date()) throw fail("Enter a future bundle expiry date.");
  const minTransferMb = wholeNumber(b.minTransferMb, "Minimum transfer (MB)", { min: 1 });
  const maxTransferMb = wholeNumber(b.maxTransferMb, "Maximum transfer (MB)", { min: minTransferMb, max: 5120 });
  const fields = {
    originalBundleMb,
    verifiedBalanceMb,
    purchaseCost,
    costPerGb: Number((purchaseCost / (originalBundleMb / 1024)).toFixed(2)),
    expiresAt,
    minRemainingMb: wholeNumber(b.minRemainingMb, "Minimum remaining balance (MB)"),
    minTransferMb,
    maxTransferMb,
    dailyMaxTransfers: wholeNumber(b.dailyMaxTransfers, "Daily transfer count limit", { min: 1, max: 20 }),
    dailyMaxMb: wholeNumber(b.dailyMaxMb, "Daily data limit (MB)", { min: 1, max: 20480 }),
    lastVerifiedAt: new Date(),
    enabled: b.enabled !== false,
    updatedBy: req.user?._id || null,
  };
  const existing = await SddeRealInventory.findOne({ deviceId: device._id, network });
  if (b.simPhone) fields.simPhoneEncrypted = encryptSecret(normalizePhone(b.simPhone));
  else if (!existing) throw fail("Enter the SIM number.");
  let doc;
  if (existing) {
    doc = await SddeRealInventory.findOneAndUpdate(
      { _id: existing._id, reservedMb: 0 },
      { $set: fields },
      { new: true, runValidators: true }
    );
    if (!doc) throw fail("Resolve the open transfer before changing this inventory.", 409);
  } else {
    doc = await SddeRealInventory.create({ ...fields, deviceId: device._id, network });
  }
  await audit(req, "SDDE_REAL_INVENTORY_VERIFIED", "SddeRealInventory", doc._id,
    `Recorded ${network} real test balance ${verifiedBalanceMb}MB on ${device.deviceCode}`,
    { originalBundleMb, verifiedBalanceMb, purchaseCost });
  return presentInventory(doc);
}

async function createTransfer(req) {
  await assertStorage();
  const b = req.body || {};
  const idempotencyKey = clean(b.idempotencyKey, 100);
  if (idempotencyKey.length < 8) throw fail("A unique request key is required.");
  const duplicate = await SddeRealTransfer.findOne({ idempotencyKey });
  if (duplicate) return { deduplicated: true, transfer: presentTransfer(duplicate) };

  await sweep();
  const settings = await engine.getOrInitSettings();
  if (settings.emergencyKillSwitch || settings.realLab?.emergencyStop) {
    throw fail("Emergency stop is active.", 423, "EMERGENCY_STOP");
  }
  if (b.confirmRealData !== true) throw fail("Confirm that this will move real data.");
  if (!mongoose.isValidObjectId(b.deviceId)) throw fail("Select a registered Android Controller.");
  const device = await SddeSimDevice.findById(b.deviceId);
  if (!device || device.deviceType !== "ANDROID_CONTROLLER") throw fail("Select a registered Android Controller.");
  if (device.credentialStatus !== "ACTIVE" || !device.enabled) {
    throw fail("This controller is revoked or remote control is disabled.", 409, "DEVICE_DISABLED");
  }
  if (engine.computeActualConnectionStatus(device) !== "ONLINE") {
    throw fail("The controller is not online. Open the app on the phone first.", 409, "DEVICE_OFFLINE");
  }
  const network = String(b.network || "").toUpperCase();
  if (!settings.realLab?.networkEnabled?.[network]) throw fail("Real tests are disabled for this network.", 409, "NETWORK_DISABLED");
  const phone = normalizePhone(b.recipientPhone);
  const recipient = (settings.realLab.approvedRecipients || []).find((r) => r.phoneHash === hashToken(phone));
  if (!recipient) throw fail("This number is not an approved test recipient.", 403, "RECIPIENT_NOT_APPROVED");
  const quantityMb = wholeNumber(b.quantityMb, "Data quantity (MB)", { min: 1, max: 5120 });
  const inventory = await SddeRealInventory.findOne({ deviceId: device._id, network });
  if (!inventory || !inventory.enabled) throw fail("No enabled real test inventory for this device and network.", 409);
  if (inventory.expiresAt <= new Date()) throw fail("The bundle has expired.", 409, "BUNDLE_EXPIRED");
  if (Date.now() - inventory.lastVerifiedAt.getTime() > BALANCE_FRESH_MS) {
    throw fail("Verify the SIM balance again (older than 24 hours).", 409, "BALANCE_STALE");
  }
  if (quantityMb < inventory.minTransferMb || quantityMb > inventory.maxTransferMb) {
    throw fail(`Quantity must be ${inventory.minTransferMb}-${inventory.maxTransferMb}MB for this SIM.`, 409, "TRANSFER_LIMIT");
  }

  const id = new mongoose.Types.ObjectId();
  try {
    await inTransaction(async (session) => {
      const locked = await SddeSimDevice.updateOne(
        { _id: device._id, activeRealTransferId: null, credentialStatus: "ACTIVE", enabled: true },
        { $set: { activeRealTransferId: id } },
        { session }
      );
      if (!locked.modifiedCount) {
        throw fail("This device already has an unresolved transfer. Resolve it first.", 409, "DEVICE_BUSY");
      }
      const lagosNow = new Date(Date.now() + LAGOS_OFFSET_MS);
      const dayStart = new Date(
        Date.UTC(lagosNow.getUTCFullYear(), lagosNow.getUTCMonth(), lagosNow.getUTCDate()) - LAGOS_OFFSET_MS
      );
      const today = await SddeRealTransfer.find({ deviceId: device._id, createdAt: { $gte: dayStart }, status: { $ne: "CANCELLED" } })
        .select("quantityMb createdAt")
        .session(session)
        .lean();
      if (today.some((t) => Date.now() - t.createdAt.getTime() < MIN_CREATE_INTERVAL_MS)) {
        throw fail("Wait one minute between test transfers.", 429, "RATE_LIMITED");
      }
      if (
        today.length + 1 > inventory.dailyMaxTransfers ||
        today.reduce((sum, t) => sum + t.quantityMb, 0) + quantityMb > inventory.dailyMaxMb
      ) {
        throw fail("Daily transfer limit reached for this SIM.", 409, "DAILY_LIMIT");
      }
      const reserved = await SddeRealInventory.updateOne(
        {
          _id: inventory._id,
          enabled: true,
          $expr: {
            $gte: [{ $subtract: ["$verifiedBalanceMb", { $add: ["$reservedMb", "$minRemainingMb"] }] }, quantityMb],
          },
        },
        { $inc: { reservedMb: quantityMb } },
        { session }
      );
      if (!reserved.modifiedCount) throw fail("Not enough verified transferable balance.", 409, "INSUFFICIENT_BALANCE");
      await SddeRealTransfer.create(
        [
          {
            _id: id,
            reference: `RTL-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
            idempotencyKey,
            deviceId: device._id,
            deviceCode: device.deviceCode,
            inventoryId: inventory._id,
            network,
            recipientPhoneEncrypted: encryptSecret(phone),
            recipientLabel: recipient.label,
            quantityMb,
            estimatedCost: Number(((quantityMb / 1024) * inventory.costPerGb).toFixed(2)),
            status: "QUEUED",
            history: [entry("CREATED", "HEAD_OFFICE"), entry("QUEUED", "SYSTEM")],
            createdBy: req.user?._id || null,
          },
        ],
        { session }
      );
    });
  } catch (err) {
    if (err?.code === 11000) {
      const winner = await SddeRealTransfer.findOne({ idempotencyKey });
      if (winner) return { deduplicated: true, transfer: presentTransfer(winner) };
    }
    throw err;
  }
  const created = await SddeRealTransfer.findById(id);
  await audit(req, "SDDE_REAL_TRANSFER_CREATED", "SddeRealTransfer", id,
    `${created.reference}: ${quantityMb}MB ${network} to ${maskPhone(phone)} via ${device.deviceCode}`);
  return { deduplicated: false, transfer: presentTransfer(created) };
}

async function loadTransfer(id) {
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid transfer.");
  const doc = await SddeRealTransfer.findById(id);
  if (!doc) throw fail("Transfer not found.", 404);
  return doc;
}

async function cancelTransfer(req) {
  const current = await loadTransfer(req.params.id);
  const next = await transition({
    id: current._id,
    from: BEFORE_ACCEPT,
    to: "CANCELLED",
    actor: "HEAD_OFFICE",
    note: clean(req.body?.note, 300) || "Cancelled by Head Office.",
  });
  if (!next) throw fail("Only a transfer the operator has not accepted can be cancelled.", 409);
  await audit(req, "SDDE_REAL_TRANSFER_CANCELLED", "SddeRealTransfer", next._id, `${next.reference} cancelled`);
  return presentTransfer(next);
}

async function resolveTransfer(req) {
  const current = await loadTransfer(req.params.id);
  const b = req.body || {};
  const outcome = String(b.outcome || "").toUpperCase();
  if (!["SUCCESS", "FAILED", "PENDING_RECONCILIATION"].includes(outcome)) throw fail("Choose an outcome.");
  const note = clean(b.note, 600);
  if (note.length < 10) throw fail("Describe how you verified this (at least 10 characters).");
  const set = { verificationNote: note };
  let from = VERIFIABLE;
  if (outcome === "PENDING_RECONCILIATION") from = ["PROCESSING", "AWAITING_VERIFICATION"];
  if (!from.includes(current.status)) throw fail(`A ${current.status} transfer cannot be marked ${outcome}.`, 409);
  if (outcome !== "PENDING_RECONCILIATION") {
    const inventory = await SddeRealInventory.findById(current.inventoryId).lean();
    set.balanceAfterMb = wholeNumber(b.balanceAfterMb, "Balance on the SIM now (MB)", { max: inventory.originalBundleMb });
    if (outcome === "SUCCESS") {
      if (b.recipientConfirmed !== true) throw fail("Recipient confirmation is required for success.", 409, "EVIDENCE_REQUIRED");
      if (current.networkResponse.length < 5) {
        const response = clean(b.networkResponse, 1000);
        if (response.length < 5) throw fail("Record the actual network response.", 409, "EVIDENCE_REQUIRED");
        set.networkResponse = response;
      }
      set.recipientConfirmed = true;
    }
  }
  const next = await transition({ id: current._id, from, to: outcome, actor: "HEAD_OFFICE", note, set });
  if (!next) throw fail(`A ${current.status} transfer cannot be marked ${outcome}.`, 409);
  await audit(req, "SDDE_REAL_TRANSFER_RESOLVED", "SddeRealTransfer", next._id, `${next.reference} marked ${outcome}`, {
    balanceAfterMb: set.balanceAfterMb ?? null,
  });
  return presentTransfer(next);
}

async function getEvidence(req) {
  const doc = await loadTransfer(req.params.id);
  await audit(req, "SDDE_REAL_EVIDENCE_VIEWED", "SddeRealTransfer", doc._id, `${doc.reference} evidence viewed`);
  return { jpegBase64: decryptSecret(doc.evidenceImageEncrypted) };
}

// ---------- ANDROID CONTROLLER ----------
async function authenticateDevice(req) {
  const device = await engine.authenticateControllerDevice(req);
  const uid = clean(req.headers["x-device-uid"], 120);
  if (!uid || !device.deviceUid || uid !== device.deviceUid) {
    throw fail("Pair this handset again before using real test transfers.", 401, "DEVICE_UID_MISMATCH");
  }
  return device;
}

const deviceLog = (device, message, status = "OK") =>
  engine.logDeviceActivity({
    deviceId: device._id,
    deviceCode: device.deviceCode,
    eventType: "REAL_TEST_TRANSFER",
    status,
    message,
  });

async function controllerCurrent(req) {
  const device = await authenticateDevice(req);
  await sweep({ deviceId: device._id });
  // Polling counts as presence, so the dashboard stays accurate while the app is open.
  await SddeSimDevice.updateOne({ _id: device._id }, { $set: { lastHeartbeatAt: new Date() } });
  let doc = await SddeRealTransfer.findOne({ deviceId: device._id, status: { $nin: TERMINAL } });
  if (doc && doc.status === "QUEUED" && device.enabled) {
    doc =
      (await transition({ id: doc._id, from: ["QUEUED"], to: "DEVICE_RECEIVED", actor: "DEVICE" })) ||
      (await SddeRealTransfer.findById(doc._id));
  }
  const visible = doc && !TERMINAL.includes(doc.status) && doc.status !== "QUEUED";
  return { transfer: visible ? presentTransfer(doc, { forDevice: true }) : null };
}

async function deviceStep(req, { from, to, done, note, set = {}, guard }) {
  const device = await authenticateDevice(req);
  const current = await loadTransfer(req.params.id);
  if (String(current.deviceId) !== String(device._id)) throw fail("Transfer not found.", 404);
  // A retried request after a lost response returns the stored state unchanged.
  if (done.includes(current.status)) return { transfer: presentTransfer(current, { forDevice: true }) };
  if (guard) await guard(device);
  const next = await transition({ id: current._id, from, to, actor: "DEVICE", note, set });
  if (!next) {
    const latest = await SddeRealTransfer.findById(current._id);
    throw fail(`This request is now ${latest.status}. Do not send anything.`, 409, "STATE_CHANGED");
  }
  await deviceLog(device, `${next.reference} -> ${next.status}`);
  return { transfer: presentTransfer(next, { forDevice: true }) };
}

const controllerDisplayed = (req) =>
  deviceStep(req, { from: ["DEVICE_RECEIVED"], to: "AWAITING_OPERATOR", done: ["AWAITING_OPERATOR"] });

const controllerAccept = (req) =>
  deviceStep(req, {
    from: ["AWAITING_OPERATOR"],
    to: "PROCESSING",
    done: ["PROCESSING"],
    set: { acceptedAt: new Date() },
    guard: async (device) => {
      const settings = await engine.getOrInitSettings();
      if (settings.emergencyKillSwitch || settings.realLab?.emergencyStop) throw fail("Emergency stop is active.", 423);
      if (!device.enabled) throw fail("Head Office has disabled this controller.", 409);
    },
  });

const controllerReject = (req) =>
  deviceStep(req, {
    from: ["DEVICE_RECEIVED", "AWAITING_OPERATOR"],
    to: "CANCELLED",
    done: ["CANCELLED"],
    note: clean(req.body?.reason, 300) || "Rejected by operator.",
  });

async function controllerResult(req) {
  const b = req.body || {};
  const outcome = String(b.outcome || "").toUpperCase();
  if (!["SENT", "NOT_SENT", "UNCERTAIN"].includes(outcome)) throw fail("Choose SENT, NOT_SENT or UNCERTAIN.");
  const networkResponse = clean(b.networkResponse, 1000);
  if (networkResponse.length < 5) throw fail("Type the exact network response or describe what happened.");
  const image = String(b.evidenceJpegBase64 || "");
  if (image && (image.length > MAX_EVIDENCE_CHARS || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(image))) {
    throw fail("The evidence picture must be a small JPEG.");
  }
  const submittedAt = new Date();
  const current = await loadTransfer(req.params.id);
  const set = {
    operatorOutcome: outcome,
    networkResponse,
    submittedAt,
    operatorDurationMs: current.acceptedAt ? submittedAt - current.acceptedAt : null,
    ...(image ? { evidenceImageEncrypted: encryptSecret(image) } : {}),
  };
  // A late report after the 15-minute timeout is still recorded, but only once.
  const lateReport = current.status === "PENDING_RECONCILIATION" && !current.submittedAt;
  // Only "SENT" goes to verification; anything else stays locked for Head Office reconciliation.
  const to = outcome === "SENT" && !lateReport ? "AWAITING_VERIFICATION" : "PENDING_RECONCILIATION";
  return deviceStep(req, {
    from: lateReport ? ["PENDING_RECONCILIATION"] : ["PROCESSING"],
    to,
    done: lateReport ? [] : ["AWAITING_VERIFICATION", "PENDING_RECONCILIATION", "SUCCESS", "FAILED"],
    note: `Operator reported ${outcome}.`,
    set,
  });
}

async function controllerHistory(req) {
  const device = await authenticateDevice(req);
  const rows = await SddeRealTransfer.find({ deviceId: device._id }).sort({ createdAt: -1 }).limit(20);
  return rows.map((r) => {
    const t = presentTransfer(r, { forDevice: true });
    return {
      reference: t.reference,
      status: t.status,
      quantityMb: t.quantityMb,
      recipientPhone: maskPhone(t.recipientPhone),
      createdAt: t.createdAt,
    };
  });
}

module.exports = {
  getLab,
  updateControls,
  addRecipient,
  removeRecipient,
  saveInventory,
  createTransfer,
  cancelTransfer,
  resolveTransfer,
  getEvidence,
  controllerCurrent,
  controllerDisplayed,
  controllerAccept,
  controllerReject,
  controllerResult,
  controllerHistory,
};
