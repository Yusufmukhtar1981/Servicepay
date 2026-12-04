"use strict";

const User = require("../models/user.model");
const Role = require("../models/role.model");
const { canonicalRoleName } = require("../config/staffPermissions");
const base = require("./marketing.service");
const PERMISSION = "marketing.owner_override.approve";

// No email, credential label, role name, Head Office wildcard or client claim
// identifies an owner. Use the existing user-to-role records, fail closed, and
// require a dedicated role so a shared grant cannot silently authorize others.
async function authorization(req, session = null) {
  if (!req.user || req.staffAccess?.isHeadOffice !== true) return null;
  const user = await User.findOne({ _id: req.user._id, status: "ACTIVE" })
    .select("role staffRoleId").session(session).lean();
  if (!user?.staffRoleId || canonicalRoleName(user.role) !== "HEAD_OFFICE") return null;
  const role = await Role.findOne({
    _id: user.staffRoleId, status: "ACTIVE", scopeType: "GLOBAL",
    department: "ADMINISTRATION", permissions: PERMISSION,
  }).select("_id").session(session).lean();
  if (!role || await User.countDocuments({ staffRoleId: role._id }).session(session) !== 1) return null;
  return { actorId: String(user._id), authorizationRoleId: String(role._id) };
}

async function approve(req) {
  if (req.params.kind !== "content") throw base.fail("Owner override applies only to marketing content.", 400);
  const input = req.body;
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(k => !["revision", "reason", "confirmed", "noIndependentReviewer"].includes(k))) {
    throw base.fail("Unsupported owner override field.");
  }
  if (!Number.isSafeInteger(input.revision) || input.revision < 0 ||
      typeof input.reason !== "string" || input.reason.trim().length < 3 ||
      input.reason.length > 1000 || input.confirmed !== true ||
      input.noIndependentReviewer !== true) {
    throw base.fail("Current revision, a reason, explicit confirmation and confirmation that no independent administrator is available are required.");
  }
  return base.mutate(req, async session => {
    const owner = await authorization(req, session);
    if (!owner) throw base.fail("Explicit owner override authorization is required.", 403);
    const record = await base.Record.findOne({
      _id: base.id(req.params.id), kind: "content",
    }).session(session);
    if (!record) throw base.fail("Marketing content not found.", 404);
    if (String(record.createdBy) !== owner.actorId) throw base.fail("Owner override is only for the owner's own submission.", 403);
    if (record.status !== "SUBMITTED" || record.revision !== input.revision ||
        record.data?.archivedAt || record.data?.ownerOverride) {
      throw base.fail("Submission changed or was already reviewed; reload before approving.", 409);
    }
    const before = record.toObject();
    record.status = "APPROVED";
    record.revision++;
    record.updatedBy = req.user._id;
    record.data = {
      ...record.data,
      ownerOverride: {
        ...owner, contentId: String(record._id), submittedRevision: input.revision,
        approvedRevision: record.revision, action: "OWNER_OVERRIDE_APPROVED",
        reason: input.reason.trim(), timestamp: new Date().toISOString(),
        noIndependentReviewer: true,
      },
    };
    record.markModified("data");
    await record.save({ session });
    // Append-only through existing Marketing APIs. Approval and its immutable
    // audit snapshot commit together or both roll back. No publishing call.
    await base.audit(req, session, "MARKETING_OWNER_OVERRIDE_APPROVED", record, before);
    const result = record.toObject();
    delete result.data.submissionDigest;
    delete result.binary;
    return result;
  });
}

module.exports = { authorization, approve, PERMISSION };
