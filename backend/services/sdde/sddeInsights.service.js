"use strict";
/** Read-only analytics and shadow routing advice. Nothing here moves data or changes live routing. */
const {
  NETWORKS,
  SddeSettings,
  SddeSimDevice,
  SddeRealInventory,
  SddeRealTransfer,
  SddeAuditLog,
} = require("../../models/sdde.models");
const Transaction = require("../../models/transaction.model");
const engine = require("./sddeEngine.service");
const lab = require("./sddeRealLab.service");

const DIRECT = "SERVICEPAY_DIRECT";
const PROVIDERS = [DIRECT, "TELECOM_ABODE", "VTUGATE"];
const DAY = 86400000;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const average = (list) => {
  const values = list.filter((v) => typeof v === "number");
  return values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;
};
const rate = (ok, total) => (total ? Number(((ok / total) * 100).toFixed(1)) : null);
const lagosDate = (date) => new Date(new Date(date).getTime() + 3600000).toISOString().slice(0, 10);

/** Dates are Nigerian calendar days; default is today. */
function range(query = {}) {
  const day = (v, fallback) => (/^\d{4}-\d{2}-\d{2}$/.test(v || "") ? v : fallback);
  const today = lagosDate(Date.now());
  const fromDay = day(query.from, today);
  const toDay = day(query.to, today);
  const from = new Date(`${fromDay}T00:00:00+01:00`);
  const to = new Date(new Date(`${toDay}T00:00:00+01:00`).getTime() + DAY);
  if (!(from < to) || to - from > 367 * DAY) throw fail("Choose a date range of up to one year.");
  return { from, to, fromDay, toDay };
}

async function getAnalytics(req) {
  const { from, to, fromDay, toDay } = range(req.query);
  await lab.sweep();
  const [devices, stock, transfers, open, recent, settings] = await Promise.all([
    SddeSimDevice.find({ deviceType: "ANDROID_CONTROLLER", credentialStatus: "ACTIVE" }).lean(),
    SddeRealInventory.find().lean(),
    SddeRealTransfer.find({ createdAt: { $gte: from, $lt: to } })
      .select("-recipientPhoneEncrypted -evidenceImageEncrypted -idempotencyKey")
      .lean(),
    SddeRealTransfer.find({ status: { $in: ["CREATED", "PENDING_RECONCILIATION", "AWAITING_VERIFICATION"] } })
      .select("reference status waitingReason createdAt")
      .lean(),
    SddeAuditLog.find({ action: /^SDDE_REAL/ }).sort({ createdAt: -1 }).limit(15).select("action summary createdAt").lean(),
    engine.getOrInitSettings(),
  ]);
  const inventory = stock.map(lab.presentInventory);
  const timed = transfers.map((t) => ({ ...t, timing: lab.presentTransfer(t).timing }));
  const count = (status) => timed.filter((t) => t.status === status).length;
  const success = timed.filter((t) => t.status === "SUCCESS");
  const failed = count("FAILED");
  const connection = devices.map((d) => ({ d, status: engine.computeActualConnectionStatus(d) }));

  const differences = [];
  const movements = {};
  for (const item of inventory) {
    for (const m of item.movements || []) {
      if (m.status === "PENDING_INVESTIGATION") {
        differences.push({
          inventoryId: item._id, movementId: m._id, network: item.network, at: m.at,
          expectedMb: m.expectedMb, observedMb: m.observedMb, differenceMb: m.deltaMb, note: m.note,
        });
      }
      if (m.at < from || m.at >= to) continue;
      const key = lagosDate(m.at);
      const row = (movements[key] ||= { date: key, loadedMb: 0, transferredMb: 0, unexplainedMb: 0 });
      if (m.type === "BUNDLE_LOADED") row.loadedMb += m.deltaMb;
      if (m.type === "TRANSFER") row.transferredMb -= m.deltaMb;
      if (m.type === "ADJUSTMENT") row.unexplainedMb += m.deltaMb;
    }
  }

  const alerts = [];
  const alert = (severity, message) => alerts.push({ severity, message });
  for (const i of inventory.filter((x) => x.enabled)) {
    if (i.expired) alert("HIGH", `${i.network} bundle has expired.`);
    else if (i.expiresSoon) alert("MEDIUM", `${i.network} bundle expires within 3 days.`);
    if (!i.expired && i.availableMb < (i.lowAlertMb ?? 1024)) alert("MEDIUM", `${i.network} transferable balance is low (${i.availableMb} MB).`);
    if (i.balanceStale) alert("LOW", `${i.network} balance has not been verified in 24 hours.`);
  }
  if (differences.length) alert("HIGH", `${differences.length} inventory difference(s) pending investigation.`);
  for (const { d, status } of connection) {
    if (d.enabled && status === "OFFLINE") alert("MEDIUM", `${d.deviceCode} is offline.`);
  }
  for (const t of open) {
    if (t.status === "PENDING_RECONCILIATION") alert("HIGH", `${t.reference} needs reconciliation. Do not resend.`);
    if (t.status === "AWAITING_VERIFICATION") alert("MEDIUM", `${t.reference} is awaiting verification.`);
    if (t.status === "CREATED") alert("LOW", `${t.reference} is waiting: ${t.waitingReason || "no eligible controller"}.`);
  }

  const networks = NETWORKS.map((network) => {
    const rows = timed.filter((t) => t.network === network);
    const ok = rows.filter((t) => t.status === "SUCCESS").length;
    const closed = ok + rows.filter((t) => t.status === "FAILED").length;
    return { network, transfers: rows.length, successRate: rate(ok, closed), avgTotalMs: average(rows.map((t) => t.timing.totalMs)) };
  });
  const timing = {};
  for (const key of ["queueMs", "dispatchMs", "controllerResponseMs", "executionMs", "confirmationMs", "totalMs"]) {
    timing[key] = average(success.map((t) => t.timing[key]));
  }
  const sum = (key) => inventory.filter((i) => !i.expired).reduce((n, i) => n + i[key], 0);
  return {
    from: fromDay,
    to: toDay,
    scope: "Controlled real tests only. No customer revenue is included.",
    controllers: {
      total: devices.length,
      online: connection.filter((c) => c.status === "ONLINE").length,
      offline: connection.filter((c) => c.status !== "ONLINE").length,
    },
    inventory: { verifiedMb: sum("verifiedBalanceMb"), transferableMb: sum("availableMb"), reservedMb: sum("reservedMb") },
    transfers: {
      total: timed.length,
      successful: success.length,
      failed,
      cancelled: count("CANCELLED"),
      pendingReconciliation: count("PENDING_RECONCILIATION"),
      successRate: rate(success.length, success.length + failed),
      estimatedDataCost: Number(success.reduce((n, t) => n + t.estimatedCost, 0).toFixed(2)),
    },
    timing,
    networks,
    discrepancies: differences,
    movements: Object.values(movements).sort((a, b) => b.date.localeCompare(a.date)),
    readiness: {
      automaticExecutionEnabled: false,
      emergencyStop: Boolean(settings.emergencyKillSwitch || settings.realLab?.emergencyStop),
      checks: [
        { label: "Persistent queue and controller assignment", ready: settings.realLab?.autoAssignEnabled !== false },
        { label: "Verified real inventory", ready: inventory.some((i) => !i.expired && !i.balanceStale && i.availableMb > 0) },
        { label: "Controller online", ready: connection.some((c) => c.d.enabled && c.status === "ONLINE") },
        { label: "Authorized telecom or supplier API", ready: false },
        { label: "Commercial distribution authorization", ready: false },
      ],
    },
    alerts,
    recentActivity: recent,
  };
}

/** Last 30 days of live DATA outcomes, read only. */
async function providerHistory(provider) {
  const rows = await Transaction.aggregate([
    { $match: { provider, createdAt: { $gte: new Date(Date.now() - 30 * DAY) }, serviceType: "DATA" } },
    { $group: { _id: "$status", n: { $sum: 1 }, ms: { $avg: "$processingMetrics.backendDurationMs" } } },
  ]).option({ maxTimeMS: 8000 });
  const of = (...statuses) => rows.filter((r) => statuses.includes(r._id));
  const good = of("SUCCESSFUL", "SUCCESS");
  const ok = good.reduce((n, r) => n + r.n, 0);
  const bad = of("FAILED", "REFUNDED").reduce((n, r) => n + r.n, 0);
  return { attempts: ok + bad, successRate: rate(ok, ok + bad), avgMs: average(good.map((r) => r.ms)) };
}

function rulesFrom(settings) {
  const saved = settings.realLab?.shadowRouting || {};
  return {
    providers: Object.fromEntries(
      PROVIDERS.map((p, i) => [p, { enabled: true, priority: i + 1, costPerGb: {}, ...(saved.providers?.[p] || {}) }])
    ),
    sellingPricePerGb: saved.sellingPricePerGb || {},
    minSuccessRate: saved.minSuccessRate ?? 80,
  };
}

/** Pure scoring so the advice can be explained and tested. */
function recommend(candidates, rules) {
  const eligible = candidates.filter(
    (c) =>
      c.enabled && c.available &&
      (c.successRate === null || c.successRate >= rules.minSuccessRate) &&
      (c.expectedProfit === null || c.expectedProfit > 0)
  );
  eligible.sort(
    (a, b) =>
      a.priority - b.priority ||
      (b.expectedProfit ?? -Infinity) - (a.expectedProfit ?? -Infinity) ||
      (b.successRate ?? 0) - (a.successRate ?? 0) ||
      (a.avgMs ?? Infinity) - (b.avgMs ?? Infinity)
  );
  return eligible[0]?.provider || null;
}

async function getShadowRouting(req) {
  const network = String(req.query?.network || "MTN").toUpperCase();
  if (!NETWORKS.includes(network)) throw fail("Choose a network.");
  const quantityMb = Math.min(5120, Math.max(1, Number(req.query?.quantityMb) || 1024));
  const settings = await engine.getOrInitSettings();
  const rules = rulesFrom(settings);
  const gb = quantityMb / 1024;
  const price = rules.sellingPricePerGb[network] ?? null;

  const stock = (await SddeRealInventory.find({ network, enabled: true }).lean()).map(lab.presentInventory);
  const devices = await SddeSimDevice.find({ _id: { $in: stock.map((s) => s.deviceId) } }).lean();
  const usable = stock.filter((s) => {
    const d = devices.find((x) => String(x._id) === String(s.deviceId));
    return (
      !s.balanceStale && s.availableMb >= quantityMb && quantityMb >= s.minTransferMb && quantityMb <= s.maxTransferMb &&
      d && d.enabled && d.credentialStatus === "ACTIVE" && !d.activeRealTransferId &&
      engine.computeActualConnectionStatus(d) === "ONLINE"
    );
  });
  const real = await SddeRealTransfer.find({ network, status: { $in: ["SUCCESS", "FAILED"] } }).sort({ createdAt: -1 }).limit(100).lean();
  const direct = {
    attempts: real.length,
    successRate: rate(real.filter((t) => t.status === "SUCCESS").length, real.length),
    avgMs: average(real.filter((t) => t.status === "SUCCESS").map((t) => lab.presentTransfer(t).timing.totalMs)),
  };

  const candidates = [];
  for (const provider of PROVIDERS) {
    const rule = rules.providers[provider];
    const history = provider === DIRECT ? direct : await providerHistory(provider);
    const costPerGb = provider === DIRECT ? usable[0]?.costPerGb ?? null : rule.costPerGb?.[network] ?? null;
    const available =
      provider === DIRECT
        ? usable.length > 0
        : settings.providers?.[provider]?.healthStatus !== "OFFLINE";
    candidates.push({
      provider,
      enabled: rule.enabled !== false,
      priority: rule.priority,
      available,
      costPerGb,
      expectedProfit: price === null || costPerGb === null ? null : Number(((price - costPerGb) * gb).toFixed(2)),
      ...history,
    });
  }
  return {
    mode: "SHADOW",
    appliesToCustomers: false,
    network,
    quantityMb,
    recommended: recommend(candidates, rules),
    candidates,
    rules,
    note: "Advice only. Live customer routing is unchanged. Direct transfers are operator-assisted tests and are not available to customers.",
  };
}

async function saveShadowRules(req) {
  const b = req.body || {};
  const number = (v, label, max) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > max) throw fail(`${label} must be between 0 and ${max}.`);
    return n;
  };
  const settings = await engine.getOrInitSettings();
  const rules = rulesFrom(settings);
  for (const provider of PROVIDERS) {
    const change = b.providers?.[provider];
    if (!change) continue;
    const rule = rules.providers[provider];
    if (typeof change.enabled === "boolean") rule.enabled = change.enabled;
    if (change.priority !== undefined) rule.priority = number(change.priority, "Priority", 9);
    for (const network of NETWORKS) {
      const cost = change.costPerGb?.[network];
      if (cost !== undefined && cost !== "") rule.costPerGb = { ...rule.costPerGb, [network]: number(cost, "Cost per GB", 100000) };
    }
  }
  for (const network of NETWORKS) {
    const price = b.sellingPricePerGb?.[network];
    if (price !== undefined && price !== "") rules.sellingPricePerGb[network] = number(price, "Selling price per GB", 100000);
  }
  if (b.minSuccessRate !== undefined && b.minSuccessRate !== "") rules.minSuccessRate = number(b.minSuccessRate, "Minimum success rate", 100);
  await SddeSettings.updateOne({ _id: settings._id }, { $set: { "realLab.shadowRouting": rules } });
  await engine.writeAudit(req, {
    action: "SDDE_REAL_SHADOW_RULES", entityType: "SddeSettings", entityId: settings._id,
    mode: "PRODUCTION", summary: "Shadow routing rules changed (advice only)",
  });
  return rules;
}

module.exports = { getAnalytics, getShadowRouting, saveShadowRules, recommend, range };
