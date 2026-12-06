"use strict";
const crypto = require("node:crypto");
const User = require("../models/user.model");
const Audit = require("../models/adminAuditLog.model");
const Requests = require("../models/officialRecordsRequest.model");
const history = require("./adminTransactionHistory.service");
const statements = require("./accountStatement.service");
const { dates } = require("./customerExperiencePolicy");

const missing = "Not available in historical record";
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const oid = value => {
  if (!/^[a-f\d]{24}$/i.test(String(value || ""))) throw fail("A valid customer ID is required.");
  return String(value);
};
const required = (value, max) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw fail("Required request information is missing or too long.");
  return value.trim();
};
const csvCell = value => {
  let result = (value == null ? missing : String(value)).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  if (/^[\s]*[=+\-@\t\r]/.test(result)) result = "'" + result;
  return '"' + result.replaceAll('"', '""') + '"';
};
async function log(req, operation, customerId, metadata = {}, session) {
  const record = {
    actorId: req.user._id, actorRole: req.user.role, actorName: req.user.fullName || "",
    targetUserId: customerId || undefined, action: "FINTECH_OPERATION",
    reason: metadata.reason || "Authorized central customer records access.",
    requestMethod: req.method, requestPath: req.baseUrl + req.path,
    metadata: { module: "CENTRAL_CUSTOMER_RECORDS", operation, ...metadata },
    status: "SUCCESSFUL",
  };
  // Audit must succeed before protected data is returned.
  return session ? Audit.create([record], { session }) : Audit.create(record);
}
async function register(req) {
  await verifyStorage();
  const b = req.body || {}, customer = oid(b.customerId);
  if (!/^[A-Za-z0-9_-]{16,100}$/.test(b.requestKey || "")) throw fail("A stable request key is required.");
  dates(b.start, b.end);
  const requestedAt = new Date(b.requestedAt);
  if (!Number.isFinite(requestedAt.getTime()) || requestedAt > new Date()) throw fail("Use the actual request date.");
  if (!Array.isArray(b.categories) || b.categories.length > 50 ||
      b.categories.some(v => typeof v !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(v))) {
    throw fail("Invalid authorized service categories.");
  }
  const informationTypes = b.informationTypes || ["TRANSACTIONS"];
  if (!Array.isArray(informationTypes) || !informationTypes.length || informationTypes.length > 4 ||
      informationTypes.some(v => !["TRANSACTIONS", "PERSONAL", "ACCOUNT", "KYC_SUMMARY"].includes(v))) {
    throw fail("Choose the specific authorized information types.");
  }
  const row = {
    reference: "SP-LEGAL-" + crypto.randomUUID(), customer,
    authority: required(b.authority, 200), authorityReference: required(b.authorityReference, 200),
    legalBasis: required(b.legalBasis, 2000), requestedInformation: required(b.requestedInformation, 2000),
    requestedAt, start: b.start, end: b.end, categories: [...new Set(b.categories)],
    preservation: b.preservation === true, createdBy: req.user._id,
    informationTypes: [...new Set(informationTypes)].sort(),
  };
  row.dedupKey = crypto.createHash("sha256").update(String(req.user._id) + ":" + b.requestKey).digest("hex");
  row.fingerprint = crypto.createHash("sha256").update(JSON.stringify({
    ...row, reference: undefined, categories: [...row.categories].sort(),
  })).digest("hex");
  const existing = await Requests.findOne({ dedupKey: row.dedupKey }).lean();
  if (existing) {
    if (existing.fingerprint !== row.fingerprint) throw fail("This request key was already used for a different scope.", 409);
    await log(req, "OFFICIAL_REQUEST_RETRY_VIEWED", customer, { requestId: String(existing._id) });
    return existing;
  }
  const session = await User.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const exists = await User.exists({ _id: customer, role: "CUSTOMER", isDeleted: { $ne: true } }).session(session);
      if (!exists) throw fail("Customer not found.", 404);
      if (row.preservation) {
        // The privacy completion transaction also writes this same customer.
        // This touch prevents a preservation/deletion snapshot write-skew.
        const locked = await User.collection.updateOne({
          _id: exists._id, role: "CUSTOMER", isDeleted: { $ne: true },
        }, { $inc: { recordsPreservationVersion: 1 } }, { session });
        if (locked.modifiedCount !== 1) throw fail("Customer changed; reload before registering preservation.", 409);
      }
      [result] = await Requests.create([row], { session });
      await log(req, "OFFICIAL_REQUEST_REGISTERED", customer, { requestId: String(result._id),
        reference: row.reference, preservation: row.preservation }, session);
    });
  } catch (e) {
    if (e.code !== 11000) throw e;
    const previous = await Requests.findOne({ dedupKey: row.dedupKey }).lean();
    if (!previous || previous.fingerprint !== row.fingerprint) throw fail("Conflicting official request reference.", 409);
    return previous;
  } finally { await session.endSession(); }
  return result.toObject();
}
async function transition(req) {
  if (req.body?.confirmed !== true) throw fail("Explicit confirmation is required.");
  const status = req.body?.status, reason = required(req.body?.reason, 500);
  if (status !== "CLOSED") throw fail("No approval workflow is required. Only explicit request closure is supported.");
  const requestId = oid(req.params.requestId), session = await User.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const before = await Requests.findById(requestId).session(session).lean();
      if (!before) throw fail("Official request not found.", 404);
      if (!["REGISTERED", "APPROVED", "REJECTED"].includes(before.status)) {
        throw fail("This request cannot make that transition.", 409);
      }
      result = await Requests.findOneAndUpdate({ _id: requestId, version: before.version }, {
        $set: { status },
        $inc: { version: 1 },
      }, { returnDocument: "after", session }).lean();
      if (!result) throw fail("The request changed; reload before deciding.", 409);
      await log(req, "OFFICIAL_REQUEST_" + status, before.customer, { requestId, reason,
        before: { status: before.status }, after: { status } }, session);
    });
  } finally { await session.endSession(); }
  return result;
}
async function directExport(req) {
  const row = await Requests.findById(oid(req.params.requestId)).lean();
  if (!row || !["REGISTERED", "APPROVED"].includes(row.status)) throw fail("Only an active registered request can release records.", 409);
  // No caller-supplied customer, dates or categories may widen recorded scope.
  if (Object.keys(req.query || {}).length) throw fail("Official exports use only their immutable recorded scope.");
  if (!await User.exists({ _id: row.customer, role: "CUSTOMER" })) throw fail("Customer not found.", 404);
  const types = row.informationTypes || ["TRANSACTIONS"];
  if (types.includes("KYC_SUMMARY") && !req.staffRole?.permissions?.includes("customer360.kyc")) {
    throw fail("An explicit customer360.kyc permission is also required for the protected KYC summary.", 403);
  }
  const data = types.includes("TRANSACTIONS") ? await history.list({ customerId: String(row.customer), from: row.start, to: row.end,
    timeZone: "Africa/Lagos", serviceTypes: row.categories.join(",") }, true) : { items: [] };
  const rows = data.items;
  const columns = ["Entry ID", "Customer ID", "Reference", "Date", "Service", "Status",
    "Direction", "Amount", "Fees", "Balance before", "Balance after"];
  const document = [
    ["ServicePay Head Office records release", row.reference],
    ["Generated (UTC)", new Date().toISOString()], ["Customer", String(row.customer)],
    ["Authority reference", row.authorityReference], ["Authorized information", types.join(",")],
    ["Authorized dates (Africa/Lagos)", row.start, row.end],
  ];
  if (types.includes("PERSONAL") || types.includes("ACCOUNT")) {
    const customer = await User.findById(row.customer).select("_id fullName phone email address accountNumber customerId status createdAt").lean();
    document.push(["Current profile as of export; not a reconstructed historical snapshot"]);
    for (const field of [
      ...(types.includes("PERSONAL") ? ["fullName", "phone", "email", "address"] : []),
      ...(types.includes("ACCOUNT") ? ["accountNumber", "customerId", "status", "createdAt"] : []),
    ]) document.push([field, customer[field] instanceof Date ? customer[field].toISOString() : customer[field]]);
  }
  if (types.includes("KYC_SUMMARY")) {
    const kyc = await require("../models/kycProfile.model").findOne({ user: row.customer })
      .select("level status updatedAt").lean();
    document.push(["Current KYC summary; identity numbers and documents are excluded"],
      ["Level", kyc?.level], ["Status", kyc?.status], ["Updated", kyc?.updatedAt?.toISOString()]);
  }
  if (types.includes("TRANSACTIONS")) document.push(["Authorized transaction records"], columns, ...rows.map(r => [
    r.id, String(row.customer), r.reference, r.createdAt?.toISOString?.() || r.createdAt,
    r.serviceType, r.status, r.direction, r.amount, r.fee, r.balanceBefore, r.balanceAfter,
   ]));
  const content = "\ufeff" + document.map(values => values.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const sha256 = crypto.createHash("sha256").update(content).digest("hex");
  const session = await User.startSession();
  try {
    await session.withTransaction(async () => {
      // Serialize release admission against closure/other lifecycle decisions.
      const admitted = await Requests.findOneAndUpdate({
        _id: row._id, version: row.version, status: row.status,
      }, { $inc: { version: 1 } }, { session, returnDocument: "after" });
      if (!admitted) throw fail("The authorization changed; no export was released.", 409);
      await log(req, "OFFICIAL_EXPORT_GENERATED_AND_RELEASED", row.customer, {
        requestId: String(row._id), reference: row.reference, rows: rows.length, sha256,
        scope: { start: row.start, end: row.end, categories: row.categories, informationTypes: types, timeZone: "Africa/Lagos" },
      }, session);
    });
  } finally { await session.endSession(); }
  return { content, reference: row.reference, sha256 };
}
async function preservationActive(customerId, session) {
  let query = Requests.exists({ customer: oid(customerId), preservation: true, status: { $ne: "CLOSED" } });
  if (session) query = query.session(session);
  return Boolean(await query);
}
async function verifyStorage() {
  try {
    const indexes = await Requests.collection.listIndexes().toArray();
    for (const key of ["reference", "dedupKey"]) {
      if (!indexes.some(i => i.unique === true && Object.keys(i.key).length === 1 && i.key[key] === 1)) {
        throw Error("Missing required index");
      }
    }
  } catch (_) {
    throw fail("Official records storage/index preparation has not been verified. No request was created.", 503);
  }
}
module.exports = { missing, fail, oid, log, csvCell, register, transition,
  directExport, preservationActive, verifyStorage, statements };
