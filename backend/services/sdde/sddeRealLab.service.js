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
const adapters = require("./sddeRealAdapter");
const { describeAdapter } = adapters;
const engine = require("./sddeEngine.service");

const TERMINAL = ["SUCCESS", "FAILED", "CANCELLED"];
const BEFORE_ACCEPT = ["CREATED", "QUEUED", "DEVICE_RECEIVED", "AWAITING_OPERATOR"];
const VERIFIABLE = ["AWAITING_VERIFICATION", "PENDING_RECONCILIATION"];
const DEFAULT_TIMEOUT_MINUTES = 30;
const AUTOMATIC_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_POLL_WAIT_SECONDS = 25;
const DEVICE_REQUESTS_PER_MINUTE = 150;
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

const adjustment = ({ expected, observed, transferId = null, note = "", actorId = null }) => ({
  type: "ADJUSTMENT",
  at: new Date(),
  deltaMb: observed - expected,
  expectedMb: expected,
  observedMb: observed,
  status: "PENDING_INVESTIGATION",
  note: clean(note, 600),
  transferId,
  actorId,
});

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
    const inventory = current.inventoryId
      ? await SddeRealInventory.findById(current.inventoryId).select("verifiedBalanceMb reservedMb").session(session).lean()
      : null;
    const terminal = TERMINAL.includes(to);
    const update = { ...set, status: to };
    if (terminal) {
      update.completedAt = now;
      update.totalDurationMs = now - current.createdAt;
    }
    const next = await SddeRealTransfer.findOneAndUpdate(
      { _id: id, status: current.status },
      { $set: update, $push: { history: entry(to, actor, note) }, ...(terminal ? { $unset: { openKey: 1 } } : {}) },
      { new: true, session }
    );
    if (!next) return null;
    if (terminal && next.inventoryId) {
      const inc = { reservedMb: -next.quantityMb };
      if (to === "SUCCESS") inc.transferredMb = next.quantityMb;
      const inventorySet = {};
      const movements = [];
      // Deduct only after verified success; an observed balance always wins, and
      // any gap from the expected figure is recorded separately, never as a sale.
      const observed = update.balanceAfterMb ?? null;
      const spent = to === "SUCCESS" ? next.quantityMb : 0;
      const expected = Math.max(0, (inventory?.verifiedBalanceMb ?? 0) - spent);
      if (to === "SUCCESS") {
        movements.push({ type: "TRANSFER", at: now, deltaMb: -spent, transferId: next._id, note: next.reference });
        inventorySet.verifiedBalanceMb = observed ?? expected;
      }
      if (observed !== null) {
        inventorySet.verifiedBalanceMb = observed;
        inventorySet.lastVerifiedAt = now;
        if (observed !== expected) {
          movements.push(adjustment({ expected, observed, transferId: next._id, note: `Found while closing ${next.reference}` }));
        }
      }
      const released = await SddeRealInventory.updateOne(
        { _id: next.inventoryId, reservedMb: { $gte: next.quantityMb } },
        {
          $inc: inc,
          ...(Object.keys(inventorySet).length ? { $set: inventorySet } : {}),
          ...(movements.length ? { $push: { movements: { $each: movements } } } : {}),
        },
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

/** Unaccepted requests expire; silent accepted requests need reconciliation (never retried). */
async function sweep(extra = {}) {
  const now = Date.now();
  const settings = await engine.getOrInitSettings();
  const queueMs = (settings.realLab?.queueTimeoutMinutes || DEFAULT_TIMEOUT_MINUTES) * 60000;
  const processingMs = (settings.realLab?.processingTimeoutMinutes || DEFAULT_TIMEOUT_MINUTES) * 60000;
  const stale = await SddeRealTransfer.find({
    ...extra,
    $or: [
      { status: { $in: BEFORE_ACCEPT }, createdAt: { $lt: new Date(now - queueMs) } },
      { status: "PROCESSING", executionMethod: "OPERATOR_ASSISTED", acceptedAt: { $lt: new Date(now - processingMs) } },
      // Recovery after a crash mid-dispatch: the outcome is unknown and is never re-sent.
      { status: "PROCESSING", executionMethod: "AUTOMATIC", acceptedAt: { $lt: new Date(now - AUTOMATIC_TIMEOUT_MS) } },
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
        ? "No result within the configured time. Outcome unknown; do not resend."
        : "Expired before the operator accepted it.",
    });
  }
}

function stepTimes(t) {
  const at = (status) => {
    const found = (t.history || []).find((h) => h.status === status);
    return found ? new Date(found.at).getTime() : null;
  };
  const span = (a, b) => (a && b && b >= a ? b - a : null);
  const created = at("CREATED");
  const queued = at("QUEUED");
  const received = at("DEVICE_RECEIVED");
  const accepted = at("PROCESSING");
  const submitted = t.submittedAt ? new Date(t.submittedAt).getTime() : null;
  const completed = t.completedAt ? new Date(t.completedAt).getTime() : null;
  return {
    queueMs: span(created, queued),
    dispatchMs: span(queued, received),
    controllerResponseMs: span(received, accepted),
    executionMs: span(accepted, submitted),
    confirmationMs: span(submitted, completed),
    totalMs: span(created, completed),
  };
}

function presentTransfer(doc, { forDevice = false } = {}) {
  const t = typeof doc.toObject === "function" ? doc.toObject() : { ...doc };
  const phone = decryptSecret(t.recipientPhoneEncrypted);
  const evidence = t.evidenceImageEncrypted;
  delete t.recipientPhoneEncrypted;
  delete t.evidenceImageEncrypted;
  delete t.idempotencyKey;
  delete t.recipientPhoneHash;
  delete t.openKey;
  t.timing = stepTimes(t);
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
  inv.expiresSoon = !expired && new Date(inv.expiresAt).getTime() - Date.now() < 3 * 86400000;
  inv.unresolvedDifferenceMb = (inv.movements || [])
    .filter((m) => m.status === "PENDING_INVESTIGATION")
    .reduce((sum, m) => sum + m.deltaMb, 0);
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
    SddeRealTransfer.find().select("-evidenceImageEncrypted -idempotencyKey -openKey -recipientPhoneHash").sort({ createdAt: -1 }).limit(100).lean(),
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
    queueTimeoutMinutes: lab.queueTimeoutMinutes || DEFAULT_TIMEOUT_MINUTES,
    processingTimeoutMinutes: lab.processingTimeoutMinutes || DEFAULT_TIMEOUT_MINUTES,
    autoAssignEnabled: lab.autoAssignEnabled !== false,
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
  for (const [key, max] of [["queueTimeoutMinutes", 240], ["processingTimeoutMinutes", 120]]) {
    if (b[key] !== undefined) set[`realLab.${key}`] = wholeNumber(b[key], "Timeout (minutes)", { min: 5, max });
  }
  if (typeof b.autoAssignEnabled === "boolean") set["realLab.autoAssignEnabled"] = b.autoAssignEnabled;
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
    lowAlertMb: b.lowAlertMb === undefined || b.lowAlertMb === "" ? 1024 : wholeNumber(b.lowAlertMb, "Low stock alert (MB)"),
    updatedBy: req.user?._id || null,
  };
  const existing = await SddeRealInventory.findOne({ deviceId: device._id, network });
  if (b.simPhone) fields.simPhoneEncrypted = encryptSecret(normalizePhone(b.simPhone));
  else if (!existing) throw fail("Enter the SIM number.");
  const actorId = req.user?._id || null;
  const loaded = { type: "BUNDLE_LOADED", observedMb: verifiedBalanceMb, deltaMb: verifiedBalanceMb, actorId };
  let doc;
  if (existing) {
    const movements = [];
    if (b.newBundle === true) movements.push(loaded);
    else {
      const expected = existing.verifiedBalanceMb;
      movements.push({ type: "BALANCE_VERIFIED", expectedMb: expected, observedMb: verifiedBalanceMb, actorId });
      if (verifiedBalanceMb !== expected) {
        movements.push(adjustment({ expected, observed: verifiedBalanceMb, actorId, note: "Balance check differed from the recorded figure" }));
      }
    }
    doc = await SddeRealInventory.findOneAndUpdate(
      // The previous balance is part of the filter so a concurrent change is not overwritten.
      { _id: existing._id, reservedMb: 0, verifiedBalanceMb: existing.verifiedBalanceMb },
      { $set: fields, $push: { movements: { $each: movements } } },
      { new: true, runValidators: true }
    );
    if (!doc) throw fail("Resolve the open transfer (or refresh) before changing this inventory.", 409);
  } else {
    doc = await SddeRealInventory.create({ ...fields, deviceId: device._id, network, movements: [loaded] });
  }
  await audit(req, "SDDE_REAL_INVENTORY_VERIFIED", "SddeRealInventory", doc._id,
    `Recorded ${network} real test balance ${verifiedBalanceMb}MB on ${device.deviceCode}`,
    { originalBundleMb, verifiedBalanceMb, purchaseCost });
  return presentInventory(doc);
}

const stopped = (settings) => Boolean(settings.emergencyKillSwitch || settings.realLab?.emergencyStop);

function lagosDayStart() {
  const lagos = new Date(Date.now() + LAGOS_OFFSET_MS);
  return new Date(Date.UTC(lagos.getUTCFullYear(), lagos.getUTCMonth(), lagos.getUTCDate()) - LAGOS_OFFSET_MS);
}

/** Why this controller and SIM cannot take the request right now, or null. */
function ineligibility({ device, inventory, quantityMb, method }) {
  if (!device || device.deviceType !== "ANDROID_CONTROLLER") return fail("Select a registered Android Controller.");
  if (device.credentialStatus !== "ACTIVE" || !device.enabled) {
    return fail("This controller is revoked or remote control is disabled.", 409, "DEVICE_DISABLED");
  }
  if (method === "OPERATOR_ASSISTED" && engine.computeActualConnectionStatus(device) !== "ONLINE") {
    return fail("The controller is not online. Open the app on the phone first.", 409, "DEVICE_OFFLINE");
  }
  if (!inventory || !inventory.enabled) return fail("No enabled real test inventory for this device and network.", 409, "NO_INVENTORY");
  if (inventory.expiresAt <= new Date()) return fail("The bundle has expired.", 409, "BUNDLE_EXPIRED");
  if (Date.now() - inventory.lastVerifiedAt.getTime() > BALANCE_FRESH_MS) {
    return fail("Verify the SIM balance again (older than 24 hours).", 409, "BALANCE_STALE");
  }
  if (quantityMb < inventory.minTransferMb || quantityMb > inventory.maxTransferMb) {
    return fail(`Quantity must be ${inventory.minTransferMb}-${inventory.maxTransferMb}MB for this SIM.`, 409, "TRANSFER_LIMIT");
  }
  if (inventory.verifiedBalanceMb - inventory.reservedMb - inventory.minRemainingMb < quantityMb) {
    return fail("Not enough verified transferable balance.", 409, "INSUFFICIENT_BALANCE");
  }
  return null;
}

/** Atomically lock the controller and reserve stock. Limits are re-checked inside the transaction. */
async function reserve(session, { device, inventory, quantityMb, transferId }) {
  const locked = await SddeSimDevice.updateOne(
    { _id: device._id, activeRealTransferId: null, credentialStatus: "ACTIVE", enabled: true },
    { $set: { activeRealTransferId: transferId } },
    { session }
  );
  if (!locked.modifiedCount) {
    throw fail("This device already has an unresolved transfer. Resolve it first.", 409, "DEVICE_BUSY");
  }
  const today = await SddeRealTransfer.find({
    deviceId: device._id, _id: { $ne: transferId }, createdAt: { $gte: lagosDayStart() }, status: { $ne: "CANCELLED" },
  })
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
      $expr: { $gte: [{ $subtract: ["$verifiedBalanceMb", { $add: ["$reservedMb", "$minRemainingMb"] }] }, quantityMb] },
    },
    { $inc: { reservedMb: quantityMb } },
    { session }
  );
  if (!reserved.modifiedCount) throw fail("Not enough verified transferable balance.", 409, "INSUFFICIENT_BALANCE");
}

const assignment = (device, inventory, quantityMb) => ({
  deviceId: device._id,
  deviceCode: device.deviceCode,
  inventoryId: inventory._id,
  estimatedCost: Number(((quantityMb / 1024) * inventory.costPerGb).toFixed(2)),
});

/** Assign waiting requests, oldest first. All state is in the database, so restarts lose nothing. */
async function dispatch() {
  const settings = await engine.getOrInitSettings();
  if (stopped(settings) || settings.realLab?.autoAssignEnabled === false) return;
  const waiting = await SddeRealTransfer.find({ status: "CREATED", deviceId: null }).sort({ createdAt: 1 }).limit(10);
  for (const transfer of waiting) {
    const { network, quantityMb, executionMethod: method } = transfer;
    let reason = settings.realLab?.networkEnabled?.[network] ? "No eligible controller yet" : "Network disabled";
    if (settings.realLab?.networkEnabled?.[network]) {
      const stock = await SddeRealInventory.find({ network, enabled: true }).sort({ verifiedBalanceMb: -1 });
      for (const inventory of stock) {
        const device = await SddeSimDevice.findById(inventory.deviceId);
        const problem =
          ineligibility({ device, inventory, quantityMb, method }) ||
          (device.activeRealTransferId ? fail("Controller busy") : null);
        if (problem) {
          reason = problem.message;
          continue;
        }
        try {
          await inTransaction(async (session) => {
            await reserve(session, { device, inventory, quantityMb, transferId: transfer._id });
            const claimed = await SddeRealTransfer.updateOne(
              { _id: transfer._id, status: "CREATED", deviceId: null },
              {
                $set: { ...assignment(device, inventory, quantityMb), status: "QUEUED", waitingReason: "" },
                $push: { history: entry("QUEUED", "SYSTEM", `Assigned to ${device.deviceCode}`) },
              },
              { session }
            );
            if (!claimed.modifiedCount) throw fail("Already assigned", 409, "ALREADY_ASSIGNED");
          });
          reason = "";
          break;
        } catch (err) {
          if (!err.status) throw err;
          reason = err.message;
        }
      }
    }
    if (reason) {
      await SddeRealTransfer.updateOne({ _id: transfer._id, status: "CREATED" }, { $set: { waitingReason: clean(reason, 200) } });
    }
  }
}

/** Options are set by server code only, never taken from the request body. */
async function createTransfer(req, { executionMethod = "OPERATOR_ASSISTED" } = {}) {
  await assertStorage();
  const b = req.body || {};
  const idempotencyKey = clean(b.idempotencyKey, 100);
  if (idempotencyKey.length < 8) throw fail("A unique request key is required.");
  const duplicate = await SddeRealTransfer.findOne({ idempotencyKey });
  if (duplicate) return { deduplicated: true, transfer: presentTransfer(duplicate) };

  await sweep();
  const settings = await engine.getOrInitSettings();
  if (stopped(settings)) throw fail("Emergency stop is active.", 423, "EMERGENCY_STOP");
  if (b.confirmRealData !== true) throw fail("Confirm that this will move real data.");
  const automaticAssignment = b.deviceId === "AUTO";
  if (!automaticAssignment && !mongoose.isValidObjectId(b.deviceId)) throw fail("Select a registered Android Controller.");
  if (automaticAssignment && settings.realLab?.autoAssignEnabled === false) throw fail("Automatic assignment is turned off.", 409);
  const network = String(b.network || "").toUpperCase();
  if (!settings.realLab?.networkEnabled?.[network]) throw fail("Real tests are disabled for this network.", 409, "NETWORK_DISABLED");
  const phone = normalizePhone(b.recipientPhone);
  const recipient = (settings.realLab.approvedRecipients || []).find((r) => r.phoneHash === hashToken(phone));
  if (!recipient) throw fail("This number is not an approved test recipient.", 403, "RECIPIENT_NOT_APPROVED");
  const quantityMb = wholeNumber(b.quantityMb, "Data quantity (MB)", { min: 1, max: 5120 });

  let device = null;
  let inventory = null;
  if (!automaticAssignment) {
    device = await SddeSimDevice.findById(b.deviceId);
    inventory = device && (await SddeRealInventory.findOne({ deviceId: device._id, network }));
    const problem = ineligibility({ device, inventory, quantityMb, method: executionMethod });
    if (problem) throw problem;
  }

  const id = new mongoose.Types.ObjectId();
  const openKey = hashToken(`${network}|${phone}|${quantityMb}`);
  const base = {
    _id: id,
    reference: `RTL-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString("hex").toUpperCase()}`,
    idempotencyKey,
    openKey,
    executionMethod,
    network,
    recipientPhoneEncrypted: encryptSecret(phone),
    recipientPhoneHash: hashToken(phone),
    recipientLabel: recipient.label,
    quantityMb,
    createdBy: req.user?._id || null,
  };
  try {
    if (await SddeRealTransfer.exists({ openKey })) throw Object.assign(new Error(), { code: 11000 });
    await inTransaction(async (session) => {
      if (automaticAssignment) {
        await SddeRealTransfer.create(
          [{ ...base, estimatedCost: 0, status: "CREATED", waitingReason: "Waiting for assignment", history: [entry("CREATED", "HEAD_OFFICE")] }],
          { session }
        );
        return;
      }
      await reserve(session, { device, inventory, quantityMb, transferId: id });
      await SddeRealTransfer.create(
        [{ ...base, ...assignment(device, inventory, quantityMb), status: "QUEUED", history: [entry("CREATED", "HEAD_OFFICE"), entry("QUEUED", "SYSTEM")] }],
        { session }
      );
    });
  } catch (err) {
    if (err?.code !== 11000 && err?.code !== "DEVICE_BUSY") throw err;
    const winner = await SddeRealTransfer.findOne({ idempotencyKey });
    if (winner) return { deduplicated: true, transfer: presentTransfer(winner) };
    if (err.code === "DEVICE_BUSY") throw err;
    throw fail("An identical transfer to this number is still unresolved. Resolve it first.", 409, "DUPLICATE_UNRESOLVED");
  }
  if (automaticAssignment) await dispatch();
  const created = await SddeRealTransfer.findById(id);
  await audit(req, "SDDE_REAL_TRANSFER_CREATED", "SddeRealTransfer", id,
    `${created.reference}: ${quantityMb}MB ${network} to ${maskPhone(phone)} (${created.deviceCode || "queued"})`);
  return { deduplicated: false, transfer: presentTransfer(created) };
}

/** Head Office closes a recorded difference with an explanation; the figures are kept. */
async function explainAdjustment(req) {
  const { id, movementId } = req.params;
  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(movementId)) throw fail("Invalid adjustment.");
  const note = clean(req.body?.note, 600);
  if (note.length < 10) throw fail("Explain the difference (at least 10 characters).");
  const result = await SddeRealInventory.updateOne(
    { _id: id, movements: { $elemMatch: { _id: movementId, status: "PENDING_INVESTIGATION" } } },
    { $set: { "movements.$.status": "EXPLAINED", "movements.$.resolvedAt": new Date(), "movements.$.resolutionNote": note } }
  );
  if (!result.modifiedCount) throw fail("That difference is not pending investigation.", 409);
  await audit(req, "SDDE_REAL_DISCREPANCY_EXPLAINED", "SddeRealInventory", id, `Explained an inventory difference: ${note}`);
  return presentInventory(await SddeRealInventory.findById(id));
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
    if (!inventory) throw fail("This request has no reserved stock to reconcile.", 409);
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
  const minute = Math.floor(Date.now() / 60000);
  const seen = requestCounts.get(String(device._id));
  const count = seen?.minute === minute ? seen.count + 1 : 1;
  requestCounts.set(String(device._id), { minute, count });
  if (count > DEVICE_REQUESTS_PER_MINUTE) throw fail("Too many requests from this controller.", 429, "RATE_LIMITED");
  return device;
}
const requestCounts = new Map();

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
  // Long poll: the handset hears about a new request within about a second.
  const waitSeconds = Math.min(MAX_POLL_WAIT_SECONDS, Math.max(0, Number(req.query?.wait) || 0));
  const deadline = Date.now() + waitSeconds * 1000;
  const known = clean(req.query?.known, 40);
  for (;;) {
    await sweep({ deviceId: device._id });
    // Polling counts as presence, so the dashboard stays accurate while the app is connected.
    await SddeSimDevice.updateOne({ _id: device._id }, { $set: { lastHeartbeatAt: new Date() } });
    await dispatch();
    let doc = await SddeRealTransfer.findOne({
      deviceId: device._id, status: { $nin: TERMINAL }, executionMethod: "OPERATOR_ASSISTED",
    });
    if (doc && doc.status === "QUEUED" && device.enabled) {
      doc =
        (await transition({ id: doc._id, from: ["QUEUED"], to: "DEVICE_RECEIVED", actor: "DEVICE" })) ||
        (await SddeRealTransfer.findById(doc._id));
    }
    const visible = doc && !TERMINAL.includes(doc.status) && doc.status !== "QUEUED" ? doc : null;
    const signature = visible ? `${visible._id}:${visible.status}` : "";
    if (signature !== known || Date.now() >= deadline || req.socket?.destroyed) {
      return {
        transfer: visible ? presentTransfer(visible, { forDevice: true }) : null,
        automaticExecution: describeAdapter(),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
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
      network: t.network,
      operatorOutcome: t.operatorOutcome,
      completedAt: t.completedAt,
      totalMs: t.timing.totalMs,
    };
  });
}

// ---------- AUTOMATIC EXECUTION (mock adapters only until a supplier is authorized) ----------
async function executeAutomatic(id, { registry = adapters.productionRegistry, timeoutMs = 5000 } = {}) {
  const transfer = await loadTransfer(id);
  const adapter = adapters.requireExecutable(registry, transfer.network);
  const settings = await engine.getOrInitSettings();
  if (stopped(settings)) throw fail("Emergency stop is active.", 423, "EMERGENCY_STOP");
  if (!settings.realLab?.networkEnabled?.[transfer.network]) throw fail("Network disabled.", 409, "NETWORK_DISABLED");
  // Claim first, persist, then call. A crash after this line can only lead to reconciliation.
  const claimed = await transition({
    id, from: ["QUEUED"], to: "PROCESSING", actor: "SYSTEM", set: { acceptedAt: new Date() },
    filter: { executionMethod: "AUTOMATIC" },
  });
  if (!claimed) return presentTransfer(await loadTransfer(id));
  let result;
  try {
    result = await adapters.withTimeout(
      adapter.requestTransfer({
        reference: claimed.reference,
        network: claimed.network,
        recipientPhone: decryptSecret(claimed.recipientPhoneEncrypted),
        quantityMb: claimed.quantityMb,
      }),
      timeoutMs
    );
  } catch (err) {
    result = { outcome: "UNKNOWN", message: err.message };
  }
  return applyAdapterResult(claimed, adapter, result);
}

async function applyAdapterResult(transfer, adapter, result) {
  const verdict = adapters.interpret(result);
  const set = {
    submittedAt: new Date(),
    providerReference: verdict.providerReference,
    networkResponse: clean(verdict.message, 1000),
  };
  if (verdict.status === "SUCCESS") {
    try {
      const balance = await adapter.balanceInquiry({ network: transfer.network });
      if (Number.isInteger(balance?.balanceMb) && balance.balanceMb >= 0) set.balanceAfterMb = balance.balanceMb;
    } catch (_) {
      // Manual balance verification remains the fallback; the verified transfer is still deducted.
    }
  }
  const next = await transition({
    id: transfer._id,
    from: verdict.status === "PENDING_RECONCILIATION" ? ["PROCESSING"] : ["PROCESSING", "PENDING_RECONCILIATION"],
    to: verdict.status,
    actor: "PROVIDER",
    note: verdict.message,
    set,
  });
  return presentTransfer(next || (await loadTransfer(transfer._id)));
}

/** Status enquiry only; this never sends the transfer again. */
async function reconcileAutomatic(id, { registry = adapters.productionRegistry } = {}) {
  const transfer = await loadTransfer(id);
  if (transfer.executionMethod !== "AUTOMATIC" || transfer.status !== "PENDING_RECONCILIATION") return presentTransfer(transfer);
  const adapter = adapters.requireExecutable(registry, transfer.network);
  const result = await adapter.transferStatusInquiry({ reference: transfer.reference });
  if (adapters.interpret(result).status === "PENDING_RECONCILIATION") return presentTransfer(transfer);
  return applyAdapterResult(transfer, adapter, result);
}

/** A second provider may only be considered once non-delivery is established. */
const mayUseAnotherProvider = (transfer) => ["FAILED", "CANCELLED"].includes(transfer.status);

let worker = null;
let working = false;
function startWorker(intervalMs = 5000) {
  if (worker) return worker;
  worker = setInterval(async () => {
    if (working || mongoose.connection.readyState !== 1) return;
    working = true;
    try {
      if (await SddeRealTransfer.exists({ status: { $nin: TERMINAL } })) {
        await sweep();
        await dispatch();
      }
    } catch (err) {
      console.error("[SDDE_WORKER]", err.code || err.message);
    } finally {
      working = false;
    }
  }, intervalMs);
  worker.unref?.();
  return worker;
}

module.exports = {
  sweep,
  dispatch,
  executeAutomatic,
  reconcileAutomatic,
  mayUseAnotherProvider,
  explainAdjustment,
  startWorker,
  presentInventory,
  presentTransfer,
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
