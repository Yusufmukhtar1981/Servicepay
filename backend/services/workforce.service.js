"use strict";

const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const AdminAuditLog = require("../models/adminAuditLog.model");
const Notification = require("../models/notification.model");
const {
  WorkforceTerritoryAssignment,
  WorkforceSalaryConfig,
  WorkforcePayrollRecord,
} = require("../models/workforce.models");
const { NIGERIA_TERRITORIES, ZONES, validateTerritory } = require("../config/nigeriaTerritories");

const LAGOS_OFFSET_MS = 3600 * 1000;
const WORKFORCE_ROLES = ["ZONAL_MANAGER", "STATE_MANAGER", "AGENT"];
const HEAD_OFFICE_ROLES = new Set([
  "HEAD_OFFICE",
  "HEAD_OFFICE_ADMIN",
  "SUPER_ADMIN",
  "ADMIN",
  "SERVICEPAY_SUPER_ADMIN",
]);

function normalizeWorkforceRole(raw) {
  const up = String(raw || "").trim().toUpperCase().replace(/\s+/g, "_");
  if (up === "AGGREGATOR" || up === "AGENT") return "AGENT";
  if (up === "STATE_MANAGER") return "STATE_MANAGER";
  if (up === "ZONAL_MANAGER") return "ZONAL_MANAGER";
  return null;
}

function displayRoleName(role) {
  if (role === "AGENT") return "Aggregator";
  if (role === "STATE_MANAGER") return "State Manager";
  if (role === "ZONAL_MANAGER") return "Zonal Manager";
  return role || "Staff";
}

function makeTerritoryKey({ role, zone, state, lga }) {
  if (role === "ZONAL_MANAGER") return `ZONE:${String(zone || "").trim().toUpperCase()}`;
  if (role === "STATE_MANAGER") return `STATE:${String(state || "").trim().toUpperCase()}`;
  if (lga) return `LGA:${String(state || "").trim().toUpperCase()}:${String(lga).trim().toUpperCase()}`;
  if (state) return `STATE:${String(state).trim().toUpperCase()}`;
  return `ZONE:${String(zone || "UNASSIGNED").trim().toUpperCase()}`;
}

function parseWorkforceDateRange(query = {}) {
  const preset = String(query.preset || query.range || "this_month").trim().toLowerCase();
  const now = new Date();
  const lagosNow = new Date(now.getTime() + LAGOS_OFFSET_MS);
  const y = lagosNow.getUTCFullYear();
  const m = lagosNow.getUTCMonth();
  const d = lagosNow.getUTCDate();
  const startOfToday = new Date(Date.UTC(y, m, d) - LAGOS_OFFSET_MS);

  if (preset === "today") return { preset, from: startOfToday, to: now };
  if (preset === "yesterday") {
    return {
      preset,
      from: new Date(startOfToday.getTime() - 86400000),
      to: new Date(startOfToday.getTime() - 1),
    };
  }
  if (preset === "this_week") {
    const dow = (lagosNow.getUTCDay() + 6) % 7; // Monday = 0
    return { preset, from: new Date(startOfToday.getTime() - dow * 86400000), to: now };
  }
  if (preset === "last_month") {
    const from = new Date(Date.UTC(y, m - 1, 1) - LAGOS_OFFSET_MS);
    const to = new Date(Date.UTC(y, m, 1) - LAGOS_OFFSET_MS - 1);
    return { preset, from, to };
  }
  if (preset === "custom" && query.startDate) {
    const from = new Date(`${String(query.startDate).trim()}T00:00:00.000+01:00`);
    const to = query.endDate
      ? new Date(`${String(query.endDate).trim()}T23:59:59.999+01:00`)
      : now;
    if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime())) {
      return { preset: "custom", from, to };
    }
  }
  const startOfMonth = new Date(Date.UTC(y, m, 1) - LAGOS_OFFSET_MS);
  return { preset: "this_month", from: startOfMonth, to: now };
}

function periodMonthToRange(periodMonth) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(periodMonth || "").trim());
  if (!match) {
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth();
    const ym = `${y}-${String(m + 1).padStart(2, "0")}`;
    return {
      periodMonth: ym,
      from: new Date(Date.UTC(y, m, 1) - LAGOS_OFFSET_MS),
      to: new Date(Date.UTC(y, m + 1, 1) - LAGOS_OFFSET_MS - 1),
    };
  }
  const y = Number(match[1]);
  const m = Number(match[2]) - 1;
  return {
    periodMonth: `${match[1]}-${match[2]}`,
    from: new Date(Date.UTC(y, m, 1) - LAGOS_OFFSET_MS),
    to: new Date(Date.UTC(y, m + 1, 1) - LAGOS_OFFSET_MS - 1),
  };
}

/**
 * Resolves strict hierarchical visibility for the authenticated actor.
 * HEAD_OFFICE > ZONAL_MANAGER > STATE_MANAGER > AGENT (Aggregator)
 */
async function resolveActorScope(actor) {
  const role = String(actor?.role || "").toUpperCase();
  if (HEAD_OFFICE_ROLES.has(role)) {
    return { level: "HEAD_OFFICE", canManage: true, actorId: actor._id, allowedStaffIds: null };
  }
  if (role === "ZONAL_MANAGER") {
    const subs = await User.find({
      role: { $in: ["STATE_MANAGER", "AGENT"] },
      $or: [
        { zonalManagerId: actor._id },
        ...(actor.zone ? [{ zone: new RegExp(`^${actor.zone.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") }] : []),
      ],
    }).select("_id").lean();
    return {
      level: "ZONAL_MANAGER",
      canManage: false,
      actorId: actor._id,
      zone: actor.zone || null,
      allowedStaffIds: [actor._id, ...subs.map((s) => s._id)],
    };
  }
  if (role === "STATE_MANAGER") {
    const subs = await User.find({
      role: "AGENT",
      $or: [
        { stateManagerId: actor._id },
        ...(actor.state ? [{ state: new RegExp(`^${actor.state.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") }] : []),
      ],
    }).select("_id").lean();
    return {
      level: "STATE_MANAGER",
      canManage: false,
      actorId: actor._id,
      state: actor.state || null,
      allowedStaffIds: [actor._id, ...subs.map((s) => s._id)],
    };
  }
  if (role === "AGENT") {
    return {
      level: "AGENT",
      canManage: false,
      actorId: actor._id,
      allowedStaffIds: [actor._id],
    };
  }
  const err = new Error("You are not authorized to access Workforce Management.");
  err.statusCode = 403;
  throw err;
}

function assertStaffInScope(scope, staffId) {
  if (scope.level === "HEAD_OFFICE") return;
  const target = String(staffId);
  const ok = (scope.allowedStaffIds || []).some((id) => String(id) === target);
  if (!ok) {
    const err = new Error("Access denied: staff member is outside your authorized territory.");
    err.statusCode = 403;
    throw err;
  }
}

async function logWorkforceAudit(actor, { action, targetUser = null, reason = "", metadata = {} }) {
  try {
    const cleanReason = String(reason || action || "Workforce management update").trim().slice(0, 500);
    await AdminAuditLog.create({
      actorId: actor._id,
      actorRole: String(actor.role || "HEAD_OFFICE").toUpperCase(),
      actorName: actor.fullName || actor.name || actor.email || "Admin",
      targetUserId: targetUser?._id || null,
      targetUserName: targetUser?.fullName || targetUser?.name || "",
      action,
      reason: cleanReason,
      metadata: { module: "WORKFORCE", reason: cleanReason, ...metadata },
    });
  } catch (err) {
    console.warn("Workforce audit log write failed:", err.message);
  }
}

async function notifyHeadOfficeAdmins({ title, message, metadata = {} }) {
  try {
    const admins = await User.find({ role: { $in: [...HEAD_OFFICE_ROLES] } }).select("_id").lean();
    if (!admins.length) return;
    await Notification.insertMany(
      admins.map((a) => ({
        userId: a._id,
        title,
        message,
        type: "SYSTEM",
        read: false,
        metadata: { module: "WORKFORCE", ...metadata },
      })),
      { ordered: false }
    );
  } catch (err) {
    console.warn("Workforce admin notification failed:", err.message);
  }
}

function getEffectiveSalaryConfig(staff, configsMap) {
  const staffOverride = configsMap.get(`STAFF_OVERRIDE:${staff._id}`);
  if (staffOverride) return staffOverride;
  const roleDefault = configsMap.get(`ROLE_DEFAULT:${staff.role}`);
  if (roleDefault) return roleDefault;
  return {
    monthlyBaseSalary: 0,
    targetPeriod: "MONTHLY",
    targets: {
      customerAcquisition: 50,
      activeCustomers: 30,
      transactionCount: 200,
      transactionVolume: 500000,
    },
    kpiWeights: {
      customerAcquisition: 25,
      activeCustomers: 25,
      transactionCount: 25,
      transactionVolume: 25,
    },
    performanceBonusPool: 0,
    maxPayableBonus: 0,
    commissionRatePct: 0,
  };
}

/**
 * Pure, deterministic KPI performance score (0–100) and salary calculator.
 * Uses ONLY verified successful transactions & active customer metrics — never
 * penalizes staff for provider downtime, reversed transactions, or system errors.
 */
function calculatePerformanceAndPayable(metrics, config, approvedCommission = 0, adjustments = []) {
  const targets = config.targets || {};
  const weights = config.kpiWeights || {};
  const totalWeight =
    Number(weights.customerAcquisition || 0) +
    Number(weights.activeCustomers || 0) +
    Number(weights.transactionCount || 0) +
    Number(weights.transactionVolume || 0);

  const ratio = (actual, target) => {
    const t = Number(target || 0);
    if (t <= 0) return 1;
    return Math.min(1, Math.max(0, Number(actual || 0) / t));
  };

  let weightedScore = 0;
  if (totalWeight > 0) {
    weightedScore =
      (ratio(metrics.customerRegistrations, targets.customerAcquisition) * Number(weights.customerAcquisition || 0) +
        ratio(metrics.activeCustomers, targets.activeCustomers) * Number(weights.activeCustomers || 0) +
        ratio(metrics.successfulTransactions, targets.transactionCount) * Number(weights.transactionCount || 0) +
        ratio(metrics.transactionVolume, targets.transactionVolume) * Number(weights.transactionVolume || 0)) /
      totalWeight;
  }
  const performanceScore = Math.round(weightedScore * 10000) / 100; // 0..100
  const baseSalary = Math.max(0, Number(config.monthlyBaseSalary || 0));
  const pool = Math.max(0, Number(config.performanceBonusPool || 0));
  const cap = Number(config.maxPayableBonus || 0) > 0 ? Number(config.maxPayableBonus) : pool;
  const calculatedBonus = Math.min(cap, Math.round((performanceScore / 100) * pool));
  const commission = Math.max(0, Number(approvedCommission || 0));
  const adjustmentsTotal = (adjustments || []).reduce((sum, a) => sum + Number(a.amount || 0), 0);
  const finalPayable = Math.max(0, Math.round((baseSalary + calculatedBonus + commission + adjustmentsTotal) * 100) / 100);

  return {
    performanceScore,
    baseSalary,
    calculatedBonus,
    approvedCommission: commission,
    authorizedAdjustmentsTotal: adjustmentsTotal,
    finalPayable,
  };
}

async function computeMetricsForStaffList(staffDocs, from, to) {
  if (!staffDocs.length) return new Map();

  const staffIdsByRole = { ZONAL_MANAGER: [], STATE_MANAGER: [], AGENT: [] };
  for (const s of staffDocs) {
    if (staffIdsByRole[s.role]) staffIdsByRole[s.role].push(s._id);
  }

  const allIds = staffDocs.map((s) => s._id);
  const customerMatch = {
    role: "CUSTOMER",
    $or: [
      { agentId: { $in: allIds } },
      { stateManagerId: { $in: allIds } },
      { zonalManagerId: { $in: allIds } },
    ],
  };

  const [customers, txAgg, teamAgg] = await Promise.all([
    User.find(customerMatch)
      .select("_id agentId stateManagerId zonalManagerId createdAt kycStatus isVerified")
      .lean(),
    Transaction.aggregate([
      {
        $match: {
          createdAt: { $gte: from, $lte: to },
          $or: [
            { agentId: { $in: allIds } },
            { stateManagerId: { $in: allIds } },
            { zonalManagerId: { $in: allIds } },
          ],
        },
      },
      {
        $project: {
          agentId: 1,
          stateManagerId: 1,
          zonalManagerId: 1,
          customerId: 1,
          status: 1,
          amount: { $ifNull: ["$amount", 0] },
          servicepayProfit: { $ifNull: ["$servicepayProfit", 0] },
        },
      },
    ]),
    User.find({
      role: { $in: ["STATE_MANAGER", "AGENT"] },
      $or: [{ zonalManagerId: { $in: allIds } }, { stateManagerId: { $in: allIds } }],
    })
      .select("_id role zonalManagerId stateManagerId createdAt")
      .lean(),
  ]);

  const metricsMap = new Map();
  for (const s of staffDocs) {
    metricsMap.set(String(s._id), {
      staffId: String(s._id),
      totalAssignedCustomers: 0,
      customerRegistrations: 0,
      verifiedCustomers: 0,
      activeCustomerSet: new Set(),
      firstSuccessfulTransactions: 0,
      successfulTransactions: 0,
      failedOrReversedTransactions: 0,
      transactionVolume: 0,
      revenueGenerated: 0,
      agentRecruitment: 0,
      teamSize: 0,
    });
  }

  const fieldForRole = (role) =>
    role === "ZONAL_MANAGER" ? "zonalManagerId" : role === "STATE_MANAGER" ? "stateManagerId" : "agentId";

  for (const c of customers) {
    const createdInRange = c.createdAt && c.createdAt >= from && c.createdAt <= to;
    const isVerified = c.isVerified === true || String(c.kycStatus || "").toUpperCase() === "APPROVED";
    for (const key of ["agentId", "stateManagerId", "zonalManagerId"]) {
      const m = c[key] ? metricsMap.get(String(c[key])) : null;
      if (!m) continue;
      m.totalAssignedCustomers += 1;
      if (createdInRange) m.customerRegistrations += 1;
      if (isVerified) m.verifiedCustomers += 1;
    }
  }

  for (const t of txAgg) {
    const isSuccess = t.status === "SUCCESSFUL";
    const isFailedOrRev = t.status === "FAILED" || t.status === "REFUNDED";
    for (const key of ["agentId", "stateManagerId", "zonalManagerId"]) {
      const m = t[key] ? metricsMap.get(String(t[key])) : null;
      if (!m) continue;
      if (isSuccess) {
        m.successfulTransactions += 1;
        m.transactionVolume += Number(t.amount || 0);
        m.revenueGenerated += Number(t.servicepayProfit || 0);
        if (t.customerId) m.activeCustomerSet.add(String(t.customerId));
      } else if (isFailedOrRev) {
        m.failedOrReversedTransactions += 1;
      }
    }
  }

  for (const sub of teamAgg) {
    const recruitedInRange = sub.createdAt && sub.createdAt >= from && sub.createdAt <= to;
    for (const key of ["zonalManagerId", "stateManagerId"]) {
      const m = sub[key] ? metricsMap.get(String(sub[key])) : null;
      if (!m) continue;
      m.teamSize += 1;
      if (sub.role === "AGENT" && recruitedInRange) m.agentRecruitment += 1;
    }
  }

  const finalMap = new Map();
  for (const [id, m] of metricsMap.entries()) {
    const activeCustomers = m.activeCustomerSet.size;
    const inactiveCustomers = Math.max(0, m.totalAssignedCustomers - activeCustomers);
    const customerRetentionPct =
      m.totalAssignedCustomers > 0
        ? Math.round((activeCustomers / m.totalAssignedCustomers) * 10000) / 100
        : 0;
    finalMap.set(id, {
      staffId: id,
      totalAssignedCustomers: m.totalAssignedCustomers,
      customerRegistrations: m.customerRegistrations,
      verifiedCustomers: m.verifiedCustomers,
      firstSuccessfulTransactions: activeCustomers,
      activeCustomers,
      inactiveCustomers,
      successfulTransactions: m.successfulTransactions,
      failedOrReversedTransactions: m.failedOrReversedTransactions,
      transactionVolume: Math.round(m.transactionVolume * 100) / 100,
      revenueGenerated: Math.round(m.revenueGenerated * 100) / 100,
      customerRetentionPct,
      agentRecruitment: m.agentRecruitment,
      teamSize: m.teamSize,
    });
  }
  return finalMap;
}

async function loadSalaryConfigsMap() {
  const docs = await WorkforceSalaryConfig.find({}).lean();
  const map = new Map();
  for (const d of docs) {
    const key = d.scope === "STAFF_OVERRIDE" ? `STAFF_OVERRIDE:${d.staffId}` : `ROLE_DEFAULT:${d.role}`;
    map.set(key, d);
  }
  return map;
}

async function listStaff(scope, query = {}) {
  const filter = { role: { $in: WORKFORCE_ROLES } };
  if (scope.allowedStaffIds) filter._id = { $in: scope.allowedStaffIds };
  if (query.role && query.role !== "ALL") {
    const norm = normalizeWorkforceRole(query.role);
    if (norm) filter.role = norm;
  }
  if (query.state && query.state !== "ALL") filter.state = new RegExp(`^${String(query.state).trim()}$`, "i");
  if (query.zone && query.zone !== "ALL") filter.zone = new RegExp(`^${String(query.zone).trim()}$`, "i");
  if (query.lga && query.lga !== "ALL") filter.lga = new RegExp(`^${String(query.lga).trim()}$`, "i");
  if (query.status && query.status !== "ALL") {
    const st = String(query.status).toUpperCase();
    if (st === "ACTIVE") filter.isActive = { $ne: false };
    else if (st === "INACTIVE" || st === "SUSPENDED") filter.isActive = false;
  }
  if (query.search) {
    const rx = new RegExp(String(query.search).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = [{ fullName: rx }, { phone: rx }, { email: rx }, { workforceStaffId: rx }];
  }

  const [staff, configsMap] = await Promise.all([
    User.find(filter)
      .select("fullName phone email role status isActive state lga zone zonalManagerId stateManagerId reportingManagerId workforceStaffId dateAppointed createdAt")
      .populate("zonalManagerId", "fullName role")
      .populate("stateManagerId", "fullName role")
      .populate("reportingManagerId", "fullName role")
      .sort({ createdAt: -1 })
      .limit(500)
      .lean(),
    loadSalaryConfigsMap(),
  ]);

  return staff.map((s) => {
    const cfg = getEffectiveSalaryConfig(s, configsMap);
    const manager = s.reportingManagerId || (s.role === "AGENT" ? s.stateManagerId : s.zonalManagerId) || null;
    return {
      _id: s._id,
      staffId: s.workforceStaffId || `SP-${String(s._id).slice(-6).toUpperCase()}`,
      fullName: s.fullName || "",
      phone: s.phone || "",
      email: s.email || "",
      role: s.role,
      displayRole: displayRoleName(s.role),
      accountStatus: s.isActive === false ? (String(s.status || "").toUpperCase() === "SUSPENDED" ? "SUSPENDED" : "INACTIVE") : "ACTIVE",
      state: s.state || null,
      lga: s.lga || null,
      zone: s.zone || null,
      reportingManager: manager ? { _id: manager._id, fullName: manager.fullName, role: manager.role } : null,
      dateAppointed: s.dateAppointed || s.createdAt,
      salaryConfig: {
        monthlyBaseSalary: cfg.monthlyBaseSalary || 0,
        performanceBonusPool: cfg.performanceBonusPool || 0,
        commissionRatePct: cfg.commissionRatePct || 0,
      },
      targets: cfg.targets || {},
    };
  });
}

async function createWorkforceStaff(actor, body = {}) {
  const role = normalizeWorkforceRole(body.role);
  if (!role) {
    const err = new Error("Role must be Zonal Manager, State Manager, or Aggregator.");
    err.statusCode = 400;
    throw err;
  }
  const fullName = String(body.fullName || "").trim();
  const phone = String(body.phone || "").trim();
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "").trim();
  if (!fullName || !phone || !password || password.length < 6) {
    const err = new Error("Full name, phone number, and a password (min 6 chars) are required.");
    err.statusCode = 400;
    throw err;
  }

  const terr = validateTerritory({ zone: body.zone, state: body.state, lga: body.lga });
  if (!terr.valid) {
    const err = new Error(terr.error);
    err.statusCode = 400;
    throw err;
  }

  const territoryKey = makeTerritoryKey({ role, zone: terr.zone, state: terr.state, lga: terr.lga });
  const exclusive = body.exclusive !== false;
  if (exclusive && (terr.zone || terr.state || terr.lga)) {
    const conflict = await WorkforceTerritoryAssignment.findOne({
      territoryKey,
      staffRole: role,
      status: "ACTIVE",
      exclusive: true,
    }).populate("staffId", "fullName").lean();
    if (conflict) {
      const err = new Error(
        `Exclusive territory conflict: ${conflict.staffId?.fullName || "another staff member"} is already assigned to ${territoryKey}.`
      );
      err.statusCode = 409;
      throw err;
    }
  }

  const prefix = role === "ZONAL_MANAGER" ? "SP-ZM" : role === "STATE_MANAGER" ? "SP-SM" : "SP-AG";
  const staffCode = `${prefix}-${Date.now().toString(36).slice(-4).toUpperCase()}${Math.floor(10 + Math.random() * 89)}`;

  const created = await User.create({
    fullName,
    phone,
    ...(email ? { email } : {}),
    password,
    role,
    zone: terr.zone,
    state: terr.state,
    lga: terr.lga,
    zonalManagerId: body.zonalManagerId || null,
    stateManagerId: body.stateManagerId || null,
    reportingManagerId: body.reportingManagerId || body.stateManagerId || body.zonalManagerId || null,
    workforceStaffId: staffCode,
    dateAppointed: body.dateAppointed ? new Date(body.dateAppointed) : new Date(),
    isActive: true,
    status: "ACTIVE",
  });

  if (terr.zone || terr.state || terr.lga) {
    await WorkforceTerritoryAssignment.create({
      staffId: created._id,
      staffRole: role,
      zone: terr.zone,
      state: terr.state,
      lga: terr.lga,
      territoryKey,
      exclusive,
      status: "ACTIVE",
      effectiveDate: body.effectiveDate ? new Date(body.effectiveDate) : new Date(),
      reason: String(body.reason || "Initial appointment").trim(),
      assignedBy: actor._id,
    });
  }

  await Promise.all([
    logWorkforceAudit(actor, {
      action: "WORKFORCE_STAFF_CREATED",
      targetUser: created,
      reason: body.reason || "New workforce staff appointed",
      metadata: { role, staffCode, territoryKey },
    }),
    notifyHeadOfficeAdmins({
      title: `New ${displayRoleName(role)} Appointed`,
      message: `${fullName} (${staffCode}) was appointed by ${actor.fullName || "Head Office"}.`,
      metadata: { staffId: created._id, role },
    }),
  ]);

  return {
    _id: created._id,
    staffId: staffCode,
    fullName: created.fullName,
    phone: created.phone,
    email: created.email || "",
    role: created.role,
    displayRole: displayRoleName(created.role),
    zone: created.zone,
    state: created.state,
    lga: created.lga,
  };
}

async function updateWorkforceStaff(actor, staffId, body = {}) {
  const user = await User.findById(staffId);
  if (!user || !WORKFORCE_ROLES.includes(user.role)) {
    const err = new Error("Workforce staff member not found.");
    err.statusCode = 404;
    throw err;
  }
  const before = {
    fullName: user.fullName,
    phone: user.phone,
    email: user.email,
    reportingManagerId: user.reportingManagerId,
  };
  if (body.fullName !== undefined) user.fullName = String(body.fullName).trim();
  if (body.phone !== undefined) user.phone = String(body.phone).trim();
  if (body.email !== undefined) user.email = String(body.email).trim().toLowerCase() || undefined;
  if (body.dateAppointed !== undefined) user.dateAppointed = new Date(body.dateAppointed);
  if (body.zonalManagerId !== undefined) user.zonalManagerId = body.zonalManagerId || null;
  if (body.stateManagerId !== undefined) user.stateManagerId = body.stateManagerId || null;
  if (body.reportingManagerId !== undefined) user.reportingManagerId = body.reportingManagerId || null;
  await user.save();

  await logWorkforceAudit(actor, {
    action: "WORKFORCE_STAFF_UPDATED",
    targetUser: user,
    reason: String(body.reason || "Staff profile updated").trim(),
    metadata: { before, after: { fullName: user.fullName, phone: user.phone, email: user.email } },
  });
  return { _id: user._id, fullName: user.fullName, phone: user.phone, email: user.email || "" };
}

async function updateStaffStatus(actor, staffId, { status, reason = "" }) {
  const nextStatus = String(status || "").trim().toUpperCase();
  if (!["ACTIVE", "INACTIVE", "SUSPENDED"].includes(nextStatus)) {
    const err = new Error("Status must be ACTIVE, INACTIVE, or SUSPENDED.");
    err.statusCode = 400;
    throw err;
  }
  const user = await User.findById(staffId);
  if (!user || !WORKFORCE_ROLES.includes(user.role)) {
    const err = new Error("Workforce staff member not found.");
    err.statusCode = 404;
    throw err;
  }
  const prevStatus = user.isActive === false ? user.status || "INACTIVE" : "ACTIVE";
  user.isActive = nextStatus === "ACTIVE";
  user.status = nextStatus;
  if (nextStatus !== "ACTIVE") {
    user.tokenVersion = Number(user.tokenVersion || 0) + 1;
  }
  await user.save();

  await Promise.all([
    logWorkforceAudit(actor, {
      action: "WORKFORCE_STAFF_STATUS_CHANGED",
      targetUser: user,
      reason: String(reason || `Status changed to ${nextStatus}`).trim(),
      metadata: { previousStatus: prevStatus, nextStatus },
    }),
    nextStatus !== "ACTIVE"
      ? notifyHeadOfficeAdmins({
          title: `Staff ${nextStatus === "SUSPENDED" ? "Suspended" : "Deactivated"}`,
          message: `${user.fullName} (${displayRoleName(user.role)}) status changed to ${nextStatus}. Reason: ${reason || "Not specified"}.`,
          metadata: { staffId: user._id, nextStatus },
        })
      : Promise.resolve(),
  ]);
  return { _id: user._id, status: nextStatus, isActive: user.isActive };
}

async function assignTerritory(actor, { staffId, zone, state, lga, effectiveDate, exclusive = true, reason = "" }) {
  const user = await User.findById(staffId);
  if (!user || !WORKFORCE_ROLES.includes(user.role)) {
    const err = new Error("Workforce staff member not found.");
    err.statusCode = 404;
    throw err;
  }
  const terr = validateTerritory({ zone, state, lga });
  if (!terr.valid) {
    const err = new Error(terr.error);
    err.statusCode = 400;
    throw err;
  }
  if (!terr.zone && !terr.state && !terr.lga) {
    const err = new Error("Provide at least a Zone, State, or LGA for territory assignment.");
    err.statusCode = 400;
    throw err;
  }

  const territoryKey = makeTerritoryKey({ role: user.role, zone: terr.zone, state: terr.state, lga: terr.lga });
  if (exclusive) {
    const conflict = await WorkforceTerritoryAssignment.findOne({
      territoryKey,
      staffRole: user.role,
      status: "ACTIVE",
      exclusive: true,
      staffId: { $ne: user._id },
    }).populate("staffId", "fullName").lean();
    if (conflict) {
      const err = new Error(
        `Exclusive territory conflict: ${conflict.staffId?.fullName || "another staff member"} is already actively assigned to ${territoryKey}.`
      );
      err.statusCode = 409;
      throw err;
    }
  }

  const effDate = effectiveDate ? new Date(effectiveDate) : new Date();
  // End previous active assignment(s) cleanly — NEVER delete historical transactions/customers/commissions!
  await WorkforceTerritoryAssignment.updateMany(
    { staffId: user._id, status: "ACTIVE" },
    { $set: { status: "TRANSFERRED", endedAt: effDate, endedBy: actor._id } }
  );

  const assignment = await WorkforceTerritoryAssignment.create({
    staffId: user._id,
    staffRole: user.role,
    zone: terr.zone,
    state: terr.state,
    lga: terr.lga,
    territoryKey,
    exclusive: Boolean(exclusive),
    status: "ACTIVE",
    effectiveDate: effDate,
    reason: String(reason || "Territory assignment updated").trim(),
    assignedBy: actor._id,
  });

  const previous = { zone: user.zone, state: user.state, lga: user.lga };
  user.zone = terr.zone;
  user.state = terr.state;
  user.lga = terr.lga;
  await user.save();

  await Promise.all([
    logWorkforceAudit(actor, {
      action: "WORKFORCE_TERRITORY_ASSIGNED",
      targetUser: user,
      reason: String(reason || "Territory assigned").trim(),
      metadata: { previous, next: terr, territoryKey, effectiveDate: effDate, assignmentId: assignment._id },
    }),
    notifyHeadOfficeAdmins({
      title: "Territory Assignment Changed",
      message: `${user.fullName} (${displayRoleName(user.role)}) assigned to ${terr.lga || terr.state || terr.zone}.`,
      metadata: { staffId: user._id, territoryKey },
    }),
  ]);

  return assignment;
}

async function removeTerritoryAssignment(actor, assignmentId, { reason = "" } = {}) {
  const assignment = await WorkforceTerritoryAssignment.findById(assignmentId);
  if (!assignment) {
    const err = new Error("Territory assignment not found.");
    err.statusCode = 404;
    throw err;
  }
  const now = new Date();
  assignment.status = "ENDED";
  assignment.endedAt = now;
  assignment.endedBy = actor._id;
  if (reason) assignment.reason = `${assignment.reason ? `${assignment.reason} | ` : ""}Removed: ${reason}`;
  await assignment.save();

  const user = await User.findById(assignment.staffId);
  if (user && user.zone === assignment.zone && user.state === assignment.state && user.lga === assignment.lga) {
    user.zone = null;
    user.state = null;
    user.lga = null;
    await user.save();
  }

  await logWorkforceAudit(actor, {
    action: "WORKFORCE_TERRITORY_REMOVED",
    targetUser: user,
    reason: String(reason || "Territory assignment removed").trim(),
    metadata: { assignmentId: assignment._id, territoryKey: assignment.territoryKey },
  });
  return assignment;
}

async function getPerformanceDashboard(scope, query = {}) {
  const { preset, from, to } = parseWorkforceDateRange(query);
  const staffFilter = { role: { $in: WORKFORCE_ROLES } };
  if (scope.allowedStaffIds) staffFilter._id = { $in: scope.allowedStaffIds };
  if (query.role && query.role !== "ALL") {
    const norm = normalizeWorkforceRole(query.role);
    if (norm) staffFilter.role = norm;
  }
  if (query.state && query.state !== "ALL") staffFilter.state = new RegExp(`^${String(query.state).trim()}$`, "i");
  if (query.zone && query.zone !== "ALL") staffFilter.zone = new RegExp(`^${String(query.zone).trim()}$`, "i");
  if (query.lga && query.lga !== "ALL") staffFilter.lga = new RegExp(`^${String(query.lga).trim()}$`, "i");

  const [staffDocs, configsMap] = await Promise.all([
    User.find(staffFilter)
      .select("fullName phone email role isActive status state lga zone workforceStaffId dateAppointed createdAt")
      .lean(),
    loadSalaryConfigsMap(),
  ]);

  const metricsMap = await computeMetricsForStaffList(staffDocs, from, to);

  const rows = staffDocs.map((s) => {
    const m = metricsMap.get(String(s._id));
    const cfg = getEffectiveSalaryConfig(s, configsMap);
    const calc = calculatePerformanceAndPayable(m, cfg, 0, []);
    return {
      _id: s._id,
      staffId: s.workforceStaffId || `SP-${String(s._id).slice(-6).toUpperCase()}`,
      fullName: s.fullName || "",
      role: s.role,
      displayRole: displayRoleName(s.role),
      zone: s.zone || null,
      state: s.state || null,
      lga: s.lga || null,
      isActive: s.isActive !== false,
      metrics: m,
      performanceScore: calc.performanceScore,
    };
  });

  rows.sort((a, b) => b.performanceScore - a.performanceScore || b.metrics.transactionVolume - a.metrics.transactionVolume);

  const totals = rows.reduce(
    (acc, r) => {
      acc.customerRegistrations += r.metrics.customerRegistrations;
      acc.verifiedCustomers += r.metrics.verifiedCustomers;
      acc.activeCustomers += r.metrics.activeCustomers;
      acc.inactiveCustomers += r.metrics.inactiveCustomers;
      acc.successfulTransactions += r.metrics.successfulTransactions;
      acc.failedOrReversedTransactions += r.metrics.failedOrReversedTransactions;
      acc.transactionVolume += r.metrics.transactionVolume;
      acc.revenueGenerated += r.metrics.revenueGenerated;
      acc.agentRecruitment += r.metrics.agentRecruitment;
      acc.scoreSum += r.performanceScore;
      return acc;
    },
    {
      customerRegistrations: 0,
      verifiedCustomers: 0,
      activeCustomers: 0,
      inactiveCustomers: 0,
      successfulTransactions: 0,
      failedOrReversedTransactions: 0,
      transactionVolume: 0,
      revenueGenerated: 0,
      agentRecruitment: 0,
      scoreSum: 0,
    }
  );

  return {
    range: { preset, from: from.toISOString(), to: to.toISOString(), timezone: "Africa/Lagos" },
    totals: {
      ...totals,
      averagePerformanceScore: rows.length ? Math.round((totals.scoreSum / rows.length) * 100) / 100 : 0,
      staffCount: rows.length,
    },
    staffPerformance: rows,
  };
}

async function getStaffProfile(scope, staffId, query = {}) {
  assertStaffInScope(scope, staffId);
  const staff = await User.findById(staffId)
    .select("fullName phone email role isActive status state lga zone zonalManagerId stateManagerId reportingManagerId workforceStaffId dateAppointed createdAt")
    .populate("zonalManagerId", "fullName role")
    .populate("stateManagerId", "fullName role")
    .populate("reportingManagerId", "fullName role")
    .lean();
  if (!staff || !WORKFORCE_ROLES.includes(staff.role)) {
    const err = new Error("Workforce staff member not found.");
    err.statusCode = 404;
    throw err;
  }

  const todayRange = parseWorkforceDateRange({ preset: "today" });
  const weekRange = parseWorkforceDateRange({ preset: "this_week" });
  const monthRange = parseWorkforceDateRange({ preset: query.preset || "this_month", startDate: query.startDate, endDate: query.endDate });

  const [
    dailyMap,
    weeklyMap,
    monthlyMap,
    configsMap,
    territoryHistory,
    payrollHistory,
    auditHistory,
    assignedCustomers,
    teamMembers,
  ] = await Promise.all([
    computeMetricsForStaffList([staff], todayRange.from, todayRange.to),
    computeMetricsForStaffList([staff], weekRange.from, weekRange.to),
    computeMetricsForStaffList([staff], monthRange.from, monthRange.to),
    loadSalaryConfigsMap(),
    WorkforceTerritoryAssignment.find({ staffId: staff._id }).sort({ effectiveDate: -1 }).limit(50).lean(),
    WorkforcePayrollRecord.find({ staffId: staff._id }).sort({ periodMonth: -1 }).limit(24).lean(),
    AdminAuditLog.find({ $or: [{ targetUserId: staff._id }, { actorId: staff._id }] }).sort({ createdAt: -1 }).limit(40).lean(),
    User.find({
      role: "CUSTOMER",
      $or: [{ agentId: staff._id }, { stateManagerId: staff._id }, { zonalManagerId: staff._id }],
    }).select("fullName phone email createdAt kycStatus").sort({ createdAt: -1 }).limit(50).lean(),
    User.find({
      role: { $in: ["STATE_MANAGER", "AGENT"] },
      $or: [{ zonalManagerId: staff._id }, { stateManagerId: staff._id }],
    }).select("fullName phone role state lga isActive").limit(100).lean(),
  ]);

  const cfg = getEffectiveSalaryConfig(staff, configsMap);
  const monthlyMetrics = monthlyMap.get(String(staff._id));
  const calc = calculatePerformanceAndPayable(monthlyMetrics, cfg, 0, []);

  return {
    profile: {
      _id: staff._id,
      staffId: staff.workforceStaffId || `SP-${String(staff._id).slice(-6).toUpperCase()}`,
      fullName: staff.fullName,
      phone: staff.phone,
      email: staff.email || "",
      role: staff.role,
      displayRole: displayRoleName(staff.role),
      accountStatus: staff.isActive === false ? staff.status || "INACTIVE" : "ACTIVE",
      currentTerritory: { zone: staff.zone, state: staff.state, lga: staff.lga },
      dateAppointed: staff.dateAppointed || staff.createdAt,
      reportingManager: staff.reportingManagerId || staff.stateManagerId || staff.zonalManagerId || null,
    },
    performanceScore: calc.performanceScore,
    dailyPerformance: dailyMap.get(String(staff._id)),
    weeklyPerformance: weeklyMap.get(String(staff._id)),
    monthlyPerformance: monthlyMetrics,
    salaryConfig: cfg,
    territoryHistory,
    payrollHistory,
    assignedCustomers,
    teamMembers,
    activityHistory: auditHistory,
  };
}

async function getOverview(scope, query = {}) {
  const perf = await getPerformanceDashboard(scope, query);
  const allRows = perf.staffPerformance;
  const byState = {};
  const byZone = {};
  let totalZonal = 0;
  let totalState = 0;
  let totalAgg = 0;
  let activeCount = 0;
  let inactiveCount = 0;

  for (const r of allRows) {
    if (r.role === "ZONAL_MANAGER") totalZonal++;
    else if (r.role === "STATE_MANAGER") totalState++;
    else if (r.role === "AGENT") totalAgg++;
    if (r.isActive) activeCount++;
    else inactiveCount++;
    const st = r.state || "Unassigned";
    const zn = r.zone || "Unassigned";
    byState[st] = (byState[st] || 0) + 1;
    byZone[zn] = (byZone[zn] || 0) + 1;
  }

  const now = new Date();
  const currentMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const payrolls = await WorkforcePayrollRecord.find({ periodMonth: currentMonth }).lean();
  const monthlyPayrollExpenditure = payrolls
    .filter((p) => p.status === "PAID")
    .reduce((s, p) => s + Number(p.finalPayable || 0), 0);
  const outstandingPayroll = payrolls
    .filter((p) => ["DRAFT", "PENDING_APPROVAL", "APPROVED"].includes(p.status))
    .reduce((s, p) => s + Number(p.finalPayable || 0), 0);

  return {
    range: perf.range,
    counts: {
      totalStateManagers: totalState,
      totalZonalManagers: totalZonal,
      totalAggregators: totalAgg,
      activeStaff: activeCount,
      inactiveStaff: inactiveCount,
    },
    staffByState: Object.entries(byState).map(([state, count]) => ({ state, count })).sort((a, b) => b.count - a.count),
    staffByZone: Object.entries(byZone).map(([zone, count]) => ({ zone, count })).sort((a, b) => b.count - a.count),
    totals: perf.totals,
    payrollSummary: {
      periodMonth: currentMonth,
      monthlyPayrollExpenditure,
      outstandingPayroll,
    },
    topPerformers: allRows.slice(0, 5),
    underperformingStaff: [...allRows].reverse().slice(0, 5),
  };
}

async function getLeaderboard(scope, query = {}) {
  const perf = await getPerformanceDashboard(scope, query);
  const rows = perf.staffPerformance;
  return {
    range: perf.range,
    topStateManagers: rows.filter((r) => r.role === "STATE_MANAGER").slice(0, 10),
    topZonalManagers: rows.filter((r) => r.role === "ZONAL_MANAGER").slice(0, 10),
    topAggregators: rows.filter((r) => r.role === "AGENT").slice(0, 10),
    bestCustomerAcquisition: [...rows].sort((a, b) => b.metrics.customerRegistrations - a.metrics.customerRegistrations).slice(0, 10),
    bestActiveCustomerGrowth: [...rows].sort((a, b) => b.metrics.activeCustomers - a.metrics.activeCustomers).slice(0, 10),
    highestTransactionVolume: [...rows].sort((a, b) => b.metrics.transactionVolume - a.metrics.transactionVolume).slice(0, 10),
    bestCustomerRetention: [...rows].sort((a, b) => b.metrics.customerRetentionPct - a.metrics.customerRetentionPct).slice(0, 10),
  };
}

async function upsertSalaryConfig(actor, body = {}) {
  const role = normalizeWorkforceRole(body.role);
  if (!role) {
    const err = new Error("Role must be Zonal Manager, State Manager, or Aggregator.");
    err.statusCode = 400;
    throw err;
  }
  const staffId = body.staffId ? new mongoose.Types.ObjectId(body.staffId) : null;
  const scope = staffId ? "STAFF_OVERRIDE" : "ROLE_DEFAULT";

  const doc = await WorkforceSalaryConfig.findOneAndUpdate(
    { scope, role, staffId },
    {
      $set: {
        monthlyBaseSalary: Math.max(0, Number(body.monthlyBaseSalary || 0)),
        targetPeriod: ["DAILY", "WEEKLY", "MONTHLY"].includes(String(body.targetPeriod || "").toUpperCase())
          ? String(body.targetPeriod).toUpperCase()
          : "MONTHLY",
        targets: {
          customerAcquisition: Math.max(0, Number(body.targets?.customerAcquisition ?? 50)),
          activeCustomers: Math.max(0, Number(body.targets?.activeCustomers ?? 30)),
          transactionCount: Math.max(0, Number(body.targets?.transactionCount ?? 200)),
          transactionVolume: Math.max(0, Number(body.targets?.transactionVolume ?? 500000)),
        },
        kpiWeights: {
          customerAcquisition: Math.max(0, Number(body.kpiWeights?.customerAcquisition ?? 25)),
          activeCustomers: Math.max(0, Number(body.kpiWeights?.activeCustomers ?? 25)),
          transactionCount: Math.max(0, Number(body.kpiWeights?.transactionCount ?? 25)),
          transactionVolume: Math.max(0, Number(body.kpiWeights?.transactionVolume ?? 25)),
        },
        performanceBonusPool: Math.max(0, Number(body.performanceBonusPool || 0)),
        maxPayableBonus: Math.max(0, Number(body.maxPayableBonus || 0)),
        commissionRatePct: Math.min(100, Math.max(0, Number(body.commissionRatePct || 0))),
        updatedBy: actor._id,
      },
    },
    { upsert: true, returnDocument: "after" }
  );

  await logWorkforceAudit(actor, {
    action: "WORKFORCE_SALARY_CONFIG_UPDATED",
    reason: String(body.reason || "Salary configuration updated").trim(),
    metadata: { scope, role, staffId, monthlyBaseSalary: doc.monthlyBaseSalary, performanceBonusPool: doc.performanceBonusPool },
  });
  return doc;
}

async function previewOrGeneratePayroll(actor, { periodMonth, role = "ALL", persist = false }) {
  const { periodMonth: ym, from, to } = periodMonthToRange(periodMonth);
  const filter = { role: { $in: WORKFORCE_ROLES }, isActive: { $ne: false } };
  if (role && role !== "ALL") {
    const norm = normalizeWorkforceRole(role);
    if (norm) filter.role = norm;
  }
  const [staffDocs, configsMap] = await Promise.all([
    User.find(filter).select("fullName role state lga zone workforceStaffId").lean(),
    loadSalaryConfigsMap(),
  ]);
  const metricsMap = await computeMetricsForStaffList(staffDocs, from, to);

  const items = [];
  for (const s of staffDocs) {
    const m = metricsMap.get(String(s._id));
    const cfg = getEffectiveSalaryConfig(s, configsMap);
    const estCommission = Math.round(((Number(cfg.commissionRatePct || 0) / 100) * Number(m.revenueGenerated || 0)) * 100) / 100;
    const calc = calculatePerformanceAndPayable(m, cfg, estCommission, []);
    const payload = {
      staffId: s._id,
      staffName: s.fullName || "",
      staffCode: s.workforceStaffId || `SP-${String(s._id).slice(-6).toUpperCase()}`,
      staffRole: s.role,
      periodMonth: ym,
      territorySnapshot: { zone: s.zone || null, state: s.state || null, lga: s.lga || null },
      metricsSnapshot: {
        customerRegistrations: m.customerRegistrations,
        activeCustomers: m.activeCustomers,
        successfulTransactions: m.successfulTransactions,
        transactionVolume: m.transactionVolume,
        revenueGenerated: m.revenueGenerated,
        performanceScore: calc.performanceScore,
      },
      baseSalary: calc.baseSalary,
      calculatedBonus: calc.calculatedBonus,
      approvedBonus: calc.calculatedBonus,
      approvedCommission: calc.approvedCommission,
      authorizedAdjustmentsTotal: 0,
      finalPayable: calc.finalPayable,
    };

    if (persist) {
      const existing = await WorkforcePayrollRecord.findOne({ staffId: s._id, periodMonth: ym });
      if (existing && ["APPROVED", "PAID"].includes(existing.status)) {
        items.push(existing);
        continue;
      }
      const saved = await WorkforcePayrollRecord.findOneAndUpdate(
        { staffId: s._id, periodMonth: ym },
        {
          $set: { ...payload, status: "PENDING_APPROVAL", generatedBy: actor._id },
        },
        { upsert: true, returnDocument: "after" }
      );
      items.push(saved);
    } else {
      items.push(payload);
    }
  }

  if (persist) {
    await Promise.all([
      logWorkforceAudit(actor, {
        action: "WORKFORCE_PAYROLL_GENERATED",
        reason: `Payroll generated for ${ym}`,
        metadata: { periodMonth: ym, count: items.length },
      }),
      notifyHeadOfficeAdmins({
        title: `Payroll Submitted for Approval (${ym})`,
        message: `${items.length} staff payroll records for ${ym} are ready for Head Office approval.`,
        metadata: { periodMonth: ym, count: items.length },
      }),
    ]);
  }
  return { periodMonth: ym, count: items.length, items };
}

async function addPayrollAdjustment(actor, payrollId, { type, amount, reason }) {
  if (!reason || !String(reason).trim()) {
    const err = new Error("A written reason is required for every manual payroll adjustment.");
    err.statusCode = 400;
    throw err;
  }
  const record = await WorkforcePayrollRecord.findById(payrollId);
  if (!record) {
    const err = new Error("Payroll record not found.");
    err.statusCode = 404;
    throw err;
  }
  if (record.status === "PAID") {
    const err = new Error("Paid payroll records cannot be modified.");
    err.statusCode = 409;
    throw err;
  }
  const signedAmount =
    String(type).toUpperCase() === "PENALTY" ? -Math.abs(Number(amount || 0)) : Number(amount || 0);
  record.adjustments.push({
    type: ["BONUS_ADDITION", "PENALTY", "CORRECTION"].includes(String(type).toUpperCase())
      ? String(type).toUpperCase()
      : "CORRECTION",
    amount: signedAmount,
    reason: String(reason).trim(),
    addedBy: actor._id,
    addedByName: actor.fullName || actor.email || "Admin",
  });
  record.authorizedAdjustmentsTotal = record.adjustments.reduce((s, a) => s + Number(a.amount || 0), 0);
  record.finalPayable = Math.max(
    0,
    Math.round(
      (record.baseSalary + record.approvedBonus + record.approvedCommission + record.authorizedAdjustmentsTotal) * 100
    ) / 100
  );
  await record.save();

  await logWorkforceAudit(actor, {
    action: "WORKFORCE_PAYROLL_ADJUSTED",
    reason: String(reason).trim(),
    metadata: { payrollId: record._id, type, signedAmount, finalPayable: record.finalPayable },
  });
  return record;
}

async function transitionPayrollStatus(actor, payrollId, { action, paymentReference = "", reason = "" }) {
  const record = await WorkforcePayrollRecord.findById(payrollId);
  if (!record) {
    const err = new Error("Payroll record not found.");
    err.statusCode = 404;
    throw err;
  }
  if (action === "APPROVE") {
    if (record.status === "PAID") throw Object.assign(new Error("Already paid."), { statusCode: 409 });
    record.status = "APPROVED";
    record.approvedBy = actor._id;
    record.approvedAt = new Date();
    record.rejectionReason = "";
    await record.save();
    await logWorkforceAudit(actor, {
      action: "WORKFORCE_PAYROLL_APPROVED",
      reason: reason || "Payroll approved by Head Office",
      metadata: { payrollId: record._id, finalPayable: record.finalPayable },
    });
  } else if (action === "REJECT") {
    if (record.status === "PAID") throw Object.assign(new Error("Cannot reject a paid payroll."), { statusCode: 409 });
    if (!String(reason || "").trim()) throw Object.assign(new Error("Rejection reason is required."), { statusCode: 400 });
    record.status = "REJECTED";
    record.rejectionReason = String(reason).trim();
    await record.save();
    await logWorkforceAudit(actor, {
      action: "WORKFORCE_PAYROLL_REJECTED",
      reason: String(reason).trim(),
      metadata: { payrollId: record._id },
    });
  } else if (action === "MARK_PAID") {
    if (record.status !== "APPROVED") {
      throw Object.assign(new Error("Payroll must be APPROVED before it can be marked as PAID."), { statusCode: 409 });
    }
    if (!String(paymentReference || "").trim()) {
      throw Object.assign(new Error("Payment reference is required to mark payroll as paid."), { statusCode: 400 });
    }
    record.status = "PAID";
    record.paymentReference = String(paymentReference).trim();
    record.paidBy = actor._id;
    record.paidAt = new Date();
    await record.save();
    await logWorkforceAudit(actor, {
      action: "WORKFORCE_PAYROLL_PAID",
      reason: reason || `Marked paid with reference ${record.paymentReference}`,
      metadata: { payrollId: record._id, paymentReference: record.paymentReference, finalPayable: record.finalPayable },
    });
  }
  return record;
}

function buildPerformanceCsv(rows = []) {
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const headers = [
    "Staff ID",
    "Full Name",
    "Role",
    "Zone",
    "State",
    "LGA",
    "Status",
    "Customer Registrations",
    "Verified Customers",
    "Active Customers",
    "Inactive Customers",
    "Successful Transactions",
    "Failed/Reversed Transactions",
    "Transaction Volume (NGN)",
    "Revenue Generated (NGN)",
    "Retention (%)",
    "Performance Score (%)",
  ];
  const lines = [headers.map(esc).join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.staffId,
        r.fullName,
        r.displayRole,
        r.zone || "",
        r.state || "",
        r.lga || "",
        r.isActive ? "ACTIVE" : "INACTIVE",
        r.metrics.customerRegistrations,
        r.metrics.verifiedCustomers,
        r.metrics.activeCustomers,
        r.metrics.inactiveCustomers,
        r.metrics.successfulTransactions,
        r.metrics.failedOrReversedTransactions,
        r.metrics.transactionVolume,
        r.metrics.revenueGenerated,
        r.metrics.customerRetentionPct,
        r.performanceScore,
      ]
        .map(esc)
        .join(",")
    );
  }
  return lines.join("\n");
}

module.exports = {
  NIGERIA_TERRITORIES,
  ZONES,
  WORKFORCE_ROLES,
  normalizeWorkforceRole,
  displayRoleName,
  makeTerritoryKey,
  parseWorkforceDateRange,
  resolveActorScope,
  calculatePerformanceAndPayable,
  listStaff,
  createWorkforceStaff,
  updateWorkforceStaff,
  updateStaffStatus,
  assignTerritory,
  removeTerritoryAssignment,
  getPerformanceDashboard,
  getStaffProfile,
  getOverview,
  getLeaderboard,
  upsertSalaryConfig,
  previewOrGeneratePayroll,
  addPayrollAdjustment,
  transitionPayrollStatus,
  buildPerformanceCsv,
};
