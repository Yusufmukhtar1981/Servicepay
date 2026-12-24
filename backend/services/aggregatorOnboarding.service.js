"use strict";
const mongoose = require("mongoose");
const User = require("../models/user.model");
const Transaction = require("../models/transaction.model");
const Onboarding = require("../models/customerOnboarding.model");
const Verify = require("./twilioVerify.service");
const Admission = require("./accountRecoveryAdmission.service");
const { normalizeNigerianMsisdn } = require("./nigerianMsisdn.service");
const { passwordLoginIdentifier } = require("./passwordLoginIdentifier.service");
const { period } = require("./managementPeriod.service");
const { validateCustomerPasscode, validateTransactionPin } = require("../utils/passwordPolicy");

const DAY = 86400000;
const INVITE_TTL = 30 * DAY, CODE_TTL = 10 * 60000, ACTIVE_WINDOW = 30 * DAY;
const DAILY_INVITES = 50;
const SUCCESS = { status: "SUCCESSFUL", reversalReference: { $in: ["", null] }, reversalTransactionId: null };
const hooks = {
  ready: phone => Verify.enabled(phone), start: phone => Verify.start(phone),
  check: input => Verify.check(input), reserveSend: () => Admission.reserveSend(),
  reserveIp: ip => Admission.reservePublicIp(ip),
  afterActivation(userId) {
    require("./dualVirtualAccountProvisioning.service")
      .queueDualProvisioningForCustomer(userId, { source: "REGISTRATION" });
  },
};
const fail = (message, statusCode = 400, code = "ONBOARDING_REJECTED") =>
  Object.assign(new Error(message), { statusCode, code });
const text = (value, max) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ").slice(0, max) : "");
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const appOrigin = () => String(process.env.ONBOARDING_PUBLIC_API_ORIGIN || "https://api.servicepay.ng").replace(/\/$/, "");
const activationUrl = () => `${appOrigin()}/api/onboarding/activate`;

const phoneInUse = (phone, session) =>
  User.exists(passwordLoginIdentifier(phone).filter).session(session || null);

async function invite(actor, body = {}) {
  if (actor?.role !== "AGENT" || actor.status !== "ACTIVE") throw fail("Only an active Aggregator can onboard customers.", 403);
  let firstName = text(body.firstName, 60), lastName = text(body.lastName, 60);
  // Older app versions send one name field.
  if (!firstName && !lastName) [firstName = "", ...lastName] = text(body.fullName, 120).split(" ");
  if (Array.isArray(lastName)) lastName = lastName.join(" ");
  const phone = normalizeNigerianMsisdn(String(body.phone || ""));
  const email = text(body.email, 160).toLowerCase();
  const state = text(body.state, 60) || text(actor.state, 60), lga = text(body.lga, 80) || text(actor.lga, 80);
  if (!firstName || !lastName) throw fail("Enter the customer's first and last name.");
  if (!phone) throw fail("Enter a valid Nigerian phone number.");
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail("Enter a valid email address or leave it empty.");
  if (await phoneInUse(phone)) throw fail("An account already exists with this phone number.", 409, "ALREADY_REGISTERED");
  if (email && await User.exists({ email })) throw fail("An account already exists with this email address.", 409, "ALREADY_REGISTERED");
  if (!state || !lga) throw fail("State and Local Government Area are required.");

  const now = new Date();
  await Onboarding.updateMany({ openPhone: phone, expiresAt: { $lte: now } },
    { $set: { status: "EXPIRED" }, $unset: { openPhone: 1, otp: 1 } });
  const open = await Onboarding.findOne({ openPhone: phone }).lean();
  if (open) {
    if (String(open.aggregatorId) !== String(actor._id)) {
      throw fail("This phone number already has a pending invitation.", 409, "ALREADY_INVITED");
    }
    return { invitation: publicInvite(open), activationUrl: activationUrl(), alreadyInvited: true };
  }
  if (await Onboarding.countDocuments({ aggregatorId: actor._id, createdAt: { $gt: new Date(+now - DAY) } }) >= DAILY_INVITES) {
    throw fail("Daily onboarding limit reached. Try again tomorrow.", 429, "DAILY_LIMIT");
  }
  try {
    const row = await Onboarding.create({ aggregatorId: actor._id, firstName, lastName, phone, openPhone: phone,
      email: email || undefined, state, lga, expiresAt: new Date(+now + INVITE_TTL) });
    return { invitation: publicInvite(row), activationUrl: activationUrl() };
  } catch (error) {
    if (error.code === 11000) throw fail("This phone number already has a pending invitation.", 409, "ALREADY_INVITED");
    throw error;
  }
}

function publicInvite(row) {
  const status = row.status === "PENDING" && new Date(row.expiresAt) <= new Date() ? "EXPIRED" : row.status;
  return { id: row._id, firstName: row.firstName, lastName: row.lastName, phone: row.phone,
    email: row.email || "", state: row.state, lga: row.lga, status, createdAt: row.createdAt,
    expiresAt: row.expiresAt, activatedAt: row.activatedAt || null };
}

async function cancel(actor, id) {
  if (!mongoose.isObjectIdOrHexString(id)) throw fail("Invitation not found.", 404);
  const row = await Onboarding.findOneAndUpdate({ _id: id, aggregatorId: actor._id, status: "PENDING" },
    { $set: { status: "CANCELLED" }, $unset: { openPhone: 1, otp: 1 } }, { new: true }).lean();
  if (!row) throw fail("Pending invitation not found.", 404);
  return { invitation: publicInvite(row) };
}

/* ---------------- Customer activation (public) ---------------- */

const GENERIC_SENT = "If a ServicePay invitation exists for this number, a code has been sent by SMS.";

async function startActivation(body = {}, ip) {
  const phone = normalizeNigerianMsisdn(String(body.phone || ""));
  if (!phone) throw fail("Enter a valid Nigerian phone number.");
  if (!hooks.ready()) throw fail("SMS verification is temporarily unavailable. Try again later.", 503, "SMS_UNAVAILABLE");
  await hooks.reserveIp(ip);
  const now = Date.now();
  const row = await Onboarding.findOne({ openPhone: phone, expiresAt: { $gt: new Date() } }).select("+otp").lean();
  if (!row || await phoneInUse(phone)) return { message: GENERIC_SENT };
  const rate = row.otp || {}, bucket = Math.floor(now / 3600000);
  const count = rate.bucket === bucket ? Number(rate.count || 0) : 0;
  if (Number(rate.sentAt || 0) > now - 60000 || count >= 3) return { message: GENERIC_SENT };
  // Claim the send slot first so concurrent requests cannot send twice.
  const claimed = await Onboarding.updateOne(
    { _id: row._id, status: "PENDING", "otp.sentAt": rate.sentAt ?? null },
    { $set: { otp: { sentAt: now, bucket, count: count + 1, attempts: 0 } } });
  if (claimed.modifiedCount !== 1) return { message: GENERIC_SENT };
  let sent;
  try { await hooks.reserveSend(); sent = await hooks.start(phone); }
  catch (_) { sent = { success: false }; }
  if (sent.success) {
    await Onboarding.updateOne({ _id: row._id, "otp.sentAt": now }, { $set: {
      "otp.verificationSid": sent.verificationSid, "otp.serviceFingerprint": sent.serviceFingerprint,
      "otp.expiresAt": now + CODE_TTL } });
  }
  return { message: GENERIC_SENT };
}

async function attribution(aggregatorId, session) {
  // The version bump serializes this against a concurrent reassignment.
  const agent = await User.findOneAndUpdate(
    { _id: aggregatorId, role: "AGENT", status: "ACTIVE", isDeleted: { $ne: true } },
    { $inc: { hierarchyVersion: 1 } }, { session, new: true, timestamps: false }).lean();
  if (!agent) throw fail("The Aggregator who invited you is no longer active. Please register from the ServicePay app.", 409);
  // Follow the Aggregator's recorded reporting line. Only link managers that
  // are still active in the right role; records are never rewritten here.
  const manager = async (id, role) => id && await User.exists(
    { _id: id, role, status: "ACTIVE", isDeleted: { $ne: true } }).session(session) ? id : undefined;
  return {
    agentId: agent._id,
    stateManagerId: await manager(agent.stateManagerId, "STATE_MANAGER"),
    zonalManagerId: await manager(agent.zonalManagerId, "ZONAL_MANAGER"),
    zone: agent.zone || undefined, state: agent.state || undefined,
  };
}

// A registration through an Aggregator's referral link is attributed to that
// Aggregator at creation only; it never changes an existing customer.
async function referralAttribution(referralCode) {
  if (!referralCode) return {};
  const agent = await User.findOne({ referralCode, role: "AGENT", status: "ACTIVE", isDeleted: { $ne: true } })
    .select("_id").lean();
  if (!agent) return {};
  const session = await mongoose.startSession();
  try {
    let link = {};
    await session.withTransaction(async () => { link = await attribution(agent._id, session); });
    // The customer's own selected state and LGA are kept when the line has none.
    return Object.fromEntries(Object.entries(link).filter(([, value]) => value));
  } catch (_) {
    return {}; // Never block an otherwise valid registration.
  } finally { await session.endSession(); }
}

async function completeActivation(body = {}) {
  const phone = normalizeNigerianMsisdn(String(body.phone || ""));
  const code = String(body.code || "").trim();
  const passcode = String(body.passcode || ""), pin = String(body.pin || "");
  if (!phone || !/^\d{6}$/.test(code)) throw fail("Enter your phone number and the 6-digit SMS code.");
  const passcodeCheck = validateCustomerPasscode(passcode);
  if (!passcodeCheck.valid) throw fail(passcodeCheck.message, 400, "INVALID_PASSCODE");
  if (body.confirmPasscode !== passcode) throw fail("Passcodes do not match.", 400, "PASSCODE_MISMATCH");
  const pinCheck = validateTransactionPin(pin);
  if (!pinCheck.valid) throw fail(pinCheck.message, 400, "INVALID_TRANSACTION_PIN");
  if (body.confirmPin !== pin) throw fail("Transaction PINs do not match.", 400, "TRANSACTION_PIN_MISMATCH");
  if (body.acceptTerms !== true) throw fail("You must accept the Terms and Privacy Policy.", 400, "TERMS_REQUIRED");

  const invalid = () => fail("That code is incorrect or has expired. Request a new code.", 400, "INVALID_CODE");
  const row = await Onboarding.findOneAndUpdate(
    { openPhone: phone, expiresAt: { $gt: new Date() }, "otp.expiresAt": { $gt: Date.now() }, "otp.attempts": { $lt: 5 } },
    { $inc: { "otp.attempts": 1 } }, { new: true }).select("+otp").lean();
  if (!row) throw invalid();
  const checked = await hooks.check({ verificationSid: row.otp.verificationSid,
    serviceFingerprint: row.otp.serviceFingerprint, phone, code });
  if (!checked.success || checked.status !== "APPROVED") throw invalid();

  const session = await mongoose.startSession();
  let user;
  try {
    await session.withTransaction(async () => {
      const current = await Onboarding.findOne({ _id: row._id, status: "PENDING", openPhone: phone }).session(session);
      if (!current || await phoneInUse(phone, session)) throw fail("This number is already registered. Please sign in.", 409);
      const link = await attribution(current.aggregatorId, session);
      const email = current.email && !await User.exists({ email: current.email }).session(session)
        ? current.email : undefined;
      const consent = body.virtualAccountConsentAccepted === true;
      const now = new Date();
      [user] = await User.create([{
        fullName: `${current.firstName} ${current.lastName}`, phone, email,
        password: passcode, transactionPin: pin, role: "CUSTOMER", status: "ACTIVE",
        phoneVerified: true, walletBalance: 0, ...link,
        state: link.state || current.state, lga: current.lga,
        onboardingSource: "AGGREGATOR",
        ...(consent ? { virtualAccountConsent: { accepted: true, acceptedAt: now, source: "REGISTRATION", version: "v1" },
          virtualAccount: { consentRecordedAt: now } } : {}),
      }], { session });
      current.status = "ACTIVATED";
      current.activatedAt = now;
      current.customerId = user._id;
      current.openPhone = undefined;
      current.otp = undefined;
      await current.save({ session });
    });
  } catch (error) {
    if (error.code === 11000) throw fail("This number is already registered. Please sign in.", 409);
    throw error;
  } finally { await session.endSession(); }
  try { hooks.afterActivation(user._id); } catch (_) {}
  return { message: "Your ServicePay account is ready. Sign in with your phone number and passcode." };
}

/* ---------------- Aggregator dashboard ---------------- */

const customerFilter = agentId => ({ role: "CUSTOMER", agentId, isDeleted: { $ne: true } });
const lagosDay = () => period({ period: "TODAY" });
// Captured transactions keep the Aggregator recorded on them; older rows
// without a capture stay visible through the customer relationship.
const custody = field => ({ $or: [{ agentId: field }, { agentId: null }] });

async function activity(customerIds, extra = {}) {
  if (!customerIds.length) return new Map();
  const rows = await Transaction.aggregate([
    { $match: { customerId: { $in: customerIds }, ...SUCCESS, ...extra } },
    { $group: { _id: { customer: "$customerId", agent: { $ifNull: ["$agentId", null] } },
      count: { $sum: 1 }, amount: { $sum: "$amount" }, last: { $max: "$createdAt" } } },
  ]).option({ maxTimeMS: 15000 });
  const result = new Map();
  for (const row of rows) {
    const key = `${row._id.customer}:${row._id.agent || ""}`;
    result.set(key, row);
  }
  return result;
}
function ownActivity(map, customerId, agentId) {
  const total = { count: 0, amount: 0, last: null };
  for (const key of [`${customerId}:${agentId}`, `${customerId}:`]) {
    const row = map.get(key);
    if (!row) continue;
    total.count += row.count; total.amount += row.amount;
    if (!total.last || row.last > total.last) total.last = row.last;
  }
  return total;
}

async function summary(actor) {
  const today = lagosDay();
  const customers = await User.find(customerFilter(actor._id)).select("_id createdAt").lean();
  const map = await activity(customers.map(c => c._id));
  const since = new Date(Date.now() - ACTIVE_WINDOW);
  const result = { totalOnboarded: customers.length, onboardedToday: 0, activeCustomers: 0,
    inactiveCustomers: 0, customersWithTransactions: 0, transactionVolume: 0, pendingActivations: 0 };
  for (const customer of customers) {
    const own = ownActivity(map, customer._id, actor._id);
    if (customer.createdAt >= today.from && customer.createdAt < today.to) result.onboardedToday += 1;
    if (own.count) result.customersWithTransactions += 1;
    if (own.last && own.last >= since) result.activeCustomers += 1;
    result.transactionVolume += own.amount;
  }
  result.inactiveCustomers = result.totalOnboarded - result.activeCustomers;
  result.transactionVolume = Math.round(result.transactionVolume * 100) / 100;
  result.pendingActivations = await Onboarding.countDocuments(
    { aggregatorId: actor._id, status: "PENDING", expiresAt: { $gt: new Date() } });
  return { summary: result, activeDefinition: "At least one successful transaction in the last 30 days." };
}

const paging = query => ({ page: Math.max(1, Math.min(100000, Number.parseInt(query.page, 10) || 1)),
  limit: Math.max(1, Math.min(100, Number.parseInt(query.limit, 10) || 25)) });
function dateRange(query) {
  if (!query.from && !query.to) return null;
  const { from, to } = period({ period: "CUSTOM", from: query.from || query.to, to: query.to || query.from });
  return { $gte: from, $lt: to };
}

async function customers(actor, query = {}) {
  const { page, limit } = paging(query);
  const filter = customerFilter(actor._id);
  const search = text(query.search, 100);
  if (search) {
    const regex = { $regex: escape(search), $options: "i" };
    filter.$or = [{ fullName: regex }, { phone: regex }];
  }
  const range = dateRange(query);
  if (range) filter.createdAt = range;
  const wanted = String(query.activity || "").toUpperCase();
  const since = new Date(Date.now() - ACTIVE_WINDOW);
  if (["ACTIVE", "INACTIVE"].includes(wanted)) {
    const ids = await Transaction.distinct("customerId",
      { ...SUCCESS, createdAt: { $gte: since }, ...custody(actor._id) });
    filter._id = wanted === "ACTIVE" ? { $in: ids } : { $nin: ids };
  }
  const [rows, total] = await Promise.all([
    User.find(filter).select("_id fullName phone state lga status createdAt onboardingSource")
      .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    User.countDocuments(filter),
  ]);
  const map = await activity(rows.map(r => r._id));
  return { total, page, limit, customers: rows.map(row => {
    const own = ownActivity(map, row._id, actor._id);
    return { id: row._id, fullName: row.fullName, phone: row.phone, state: row.state || "", lga: row.lga || "",
      status: row.status, createdAt: row.createdAt, activity: own.last && own.last >= since ? "ACTIVE" : "INACTIVE",
      successfulTransactions: own.count, transactionVolume: Math.round(own.amount * 100) / 100 };
  }) };
}

async function history(actor, query = {}) {
  const { page, limit } = paging(query);
  const filter = { aggregatorId: actor._id };
  const range = dateRange(query);
  if (range) filter.createdAt = range;
  const [rows, total] = await Promise.all([
    Onboarding.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Onboarding.countDocuments(filter),
  ]);
  return { total, page, limit, activationUrl: activationUrl(), invitations: rows.map(publicInvite) };
}

async function referral(actor) {
  let code = actor.referralCode;
  if (!code) {
    code = `SP-AGG-${require("crypto").randomBytes(5).toString("hex").toUpperCase()}`;
    await User.updateOne({ _id: actor._id, referralCode: { $in: [null, ""] } }, { $set: { referralCode: code } });
    code = (await User.findById(actor._id).select("referralCode").lean()).referralCode;
  }
  return { referralCode: code, referralLink: `https://servicepay.ng/register?ref=${encodeURIComponent(code)}` };
}

/* ---------------- Head Office monitoring ---------------- */

function reportPeriod(query) {
  const key = String(query.period || "MONTHLY").toUpperCase();
  const presets = { DAILY: "TODAY", WEEKLY: "THIS_WEEK", MONTHLY: "THIS_MONTH" };
  if (presets[key]) return period({ period: presets[key] });
  if (key === "YEARLY") {
    const today = new Date(Date.now() + 3600000).toISOString().slice(0, 10);
    return period({ period: "CUSTOM", from: `${today.slice(0, 4)}-01-01`, to: today });
  }
  if (key === "CUSTOM") return period({ period: "CUSTOM", from: query.from, to: query.to });
  throw fail("Choose DAILY, WEEKLY, MONTHLY, YEARLY or CUSTOM.");
}

function territoryIssues(agent, managers) {
  const issues = [];
  const zonal = managers.get(String(agent.zonalManagerId));
  const state = managers.get(String(agent.stateManagerId));
  const active = (m, role) => m && m.role === role && m.status === "ACTIVE" && m.isDeleted !== true;
  if (!active(zonal, "ZONAL_MANAGER")) issues.push("No active Zonal Manager");
  else if (zonal.zone !== agent.zone) issues.push(`Zone "${agent.zone || ""}" differs from Zonal Manager's "${zonal.zone || ""}"`);
  if (!active(state, "STATE_MANAGER")) issues.push("No active State Manager");
  else if (String(state.state || "").toLowerCase() !== String(agent.state || "").toLowerCase()) {
    issues.push(`State differs from State Manager's "${state.state || ""}"`);
  }
  return issues;
}

async function headOfficeReport(query = {}) {
  const { page, limit } = paging(query);
  const window = reportPeriod(query);
  const inPeriod = { $gte: window.from, $lt: window.to };
  const filter = { role: "AGENT", isDeleted: { $ne: true } };
  const search = text(query.search, 100);
  if (search) {
    const regex = { $regex: escape(search), $options: "i" };
    filter.$or = [{ fullName: regex }, { phone: regex }, { state: regex }, { zone: regex }];
  }
  const fields = "_id fullName phone role status state zone zonalManagerId stateManagerId isDeleted";
  const agents = await User.find(filter).select(fields).lean();
  const ids = agents.map(a => a._id);
  const managers = new Map((await User.find({ role: { $in: ["STATE_MANAGER", "ZONAL_MANAGER"] } })
    .select(fields).lean()).map(m => [String(m._id), m]));
  const [customerRows, inviteRows, pendingRows] = await Promise.all([
    User.find({ role: "CUSTOMER", agentId: { $in: ids }, isDeleted: { $ne: true } })
      .select("_id agentId createdAt").lean(),
    Onboarding.aggregate([{ $match: { aggregatorId: { $in: ids }, createdAt: inPeriod } },
      { $group: { _id: "$aggregatorId", count: { $sum: 1 } } }]),
    Onboarding.aggregate([{ $match: { aggregatorId: { $in: ids }, status: "PENDING", expiresAt: { $gt: new Date() } } },
      { $group: { _id: "$aggregatorId", count: { $sum: 1 } } }]),
  ]);
  const map = await activity(customerRows.map(c => c._id), { createdAt: inPeriod });
  const invited = new Map(inviteRows.map(r => [String(r._id), r.count]));
  const pending = new Map(pendingRows.map(r => [String(r._id), r.count]));
  const stats = new Map(agents.map(a => [String(a._id), { id: a._id, fullName: a.fullName, phone: a.phone,
    status: a.status, state: a.state || "", zone: a.zone || "", totalCustomers: 0, newCustomers: 0,
    invitations: invited.get(String(a._id)) || 0, pendingActivations: pending.get(String(a._id)) || 0,
    activeCustomers: 0, successfulTransactions: 0, transactionVolume: 0,
    territoryIssues: territoryIssues(a, managers) }]));
  for (const customer of customerRows) {
    const row = stats.get(String(customer.agentId));
    if (!row) continue;
    const own = ownActivity(map, customer._id, customer.agentId);
    row.totalCustomers += 1;
    if (customer.createdAt >= window.from && customer.createdAt < window.to) row.newCustomers += 1;
    if (own.count) row.activeCustomers += 1;
    row.successfulTransactions += own.count;
    row.transactionVolume = Math.round((row.transactionVolume + own.amount) * 100) / 100;
  }
  const all = [...stats.values()].sort((a, b) => b.newCustomers - a.newCustomers ||
    b.totalCustomers - a.totalCustomers || String(a.fullName).localeCompare(String(b.fullName)));
  const totals = all.reduce((sum, row) => {
    for (const key of ["totalCustomers", "newCustomers", "invitations", "pendingActivations",
      "activeCustomers", "successfulTransactions", "transactionVolume"]) sum[key] = (sum[key] || 0) + row[key];
    return sum;
  }, { aggregators: all.length, aggregatorsWithTerritoryIssues: all.filter(r => r.territoryIssues.length).length });
  return { period: { from: window.from, to: window.to }, totals, total: all.length, page, limit,
    aggregators: all.slice((page - 1) * limit, page * limit),
    definitions: { active: "Customer with a successful transaction in the selected period.",
      newCustomers: "Accounts created in the selected period.", volume: "Successful transaction value in the selected period (NGN)." } };
}

module.exports = { hooks, referralAttribution, invite, cancel, startActivation, completeActivation, summary, customers,
  history, referral, headOfficeReport, activationUrl };
