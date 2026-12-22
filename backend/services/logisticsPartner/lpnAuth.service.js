const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const {
  PARTNER_ROLES,
  PARTNER_PERMISSIONS,
  LogisticsPartner,
  PartnerMembership,
  PartnerAuditLog,
} = require("../../models/logisticsPartner.models");

const ROLE_DEFAULT_PERMISSIONS = {
  LOGISTICS_PARTNER_OWNER: [...PARTNER_PERMISSIONS],
  LOGISTICS_PARTNER_ADMIN: [...PARTNER_PERMISSIONS],
  LOGISTICS_PARTNER_MANAGER: [
    "CREATE_ORDERS",
    "EDIT_ORDERS",
    "ASSIGN_RIDERS",
    "CANCEL_ORDERS",
    "CONFIRM_PAYMENTS",
    "VIEW_FINANCIAL_REPORTS",
    "MANAGE_EXPENSES",
    "CREATE_RIDERS",
    "PRINT_RECEIPTS",
    "EXPORT_REPORTS",
    "MANAGE_CUSTOMERS",
  ],
  LOGISTICS_PARTNER_BRANCH_MANAGER: [
    "CREATE_ORDERS",
    "EDIT_ORDERS",
    "ASSIGN_RIDERS",
    "CANCEL_ORDERS",
    "CONFIRM_PAYMENTS",
    "VIEW_FINANCIAL_REPORTS",
    "MANAGE_EXPENSES",
    "CREATE_RIDERS",
    "PRINT_RECEIPTS",
    "MANAGE_CUSTOMERS",
  ],
  LOGISTICS_PARTNER_STAFF: ["CREATE_ORDERS", "EDIT_ORDERS", "PRINT_RECEIPTS", "MANAGE_CUSTOMERS"],
  LOGISTICS_PARTNER_ACCOUNTANT: ["CONFIRM_PAYMENTS", "VIEW_FINANCIAL_REPORTS", "MANAGE_EXPENSES", "EXPORT_REPORTS", "PRINT_RECEIPTS"],
  LOGISTICS_PARTNER_RIDER: ["PRINT_RECEIPTS"],
};

const FORBIDDEN_INTERNAL_ROLES = new Set([
  "HEAD_OFFICE",
  "HEAD_OFFICE_ADMIN",
  "SUPER_ADMIN",
  "ADMIN",
  "SVP",
  "OPERATIONS_MANAGER",
  "DELIVERY_MANAGER",
  "BRANCH_MANAGER",
  "STAFF",
  "CUSTOMER",
]);

function getJwtSecret() {
  return process.env.JWT_SECRET || "servicepay-lpn-dev-jwt-secret";
}

function hashToken(raw) {
  return crypto.createHash("sha256").update(String(raw || "")).digest("hex");
}

function generateSecureToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString("hex");
}

async function hashPassword(plain) {
  return bcrypt.hash(String(plain || ""), 10);
}

async function verifyPassword(plain, hash) {
  return bcrypt.compare(String(plain || ""), String(hash || ""));
}

function signPartnerJwt(member) {
  return jwt.sign(
    {
      sub: String(member._id),
      scope: "LOGISTICS_PARTNER",
      partnerId: member.partnerId,
      branchId: member.branchId ? String(member.branchId) : null,
      role: member.role,
      tv: member.tokenVersion || 1,
    },
    getJwtSecret(),
    { expiresIn: "24h" }
  );
}

function sanitizeRoleAssignment(role) {
  const normalized = String(role || "").trim().toUpperCase();
  if (FORBIDDEN_INTERNAL_ROLES.has(normalized) || !PARTNER_ROLES.includes(normalized)) {
    const err = new Error("Invalid role. Partners cannot assign internal ServicePay roles or escalate privileges.");
    err.status = 403;
    err.code = "ROLE_ESCALATION_BLOCKED";
    throw err;
  }
  return normalized;
}

function resolvePermissions(role, customPermissions) {
  const defaults = ROLE_DEFAULT_PERMISSIONS[role] || [];
  if (!Array.isArray(customPermissions) || customPermissions.length === 0) return defaults;
  return customPermissions
    .map((p) => String(p || "").trim().toUpperCase())
    .filter((p) => PARTNER_PERMISSIONS.includes(p));
}

async function writeAudit({ partnerId = "HEAD_OFFICE", actor = null, action, entityType = "", entityId = "", summary = "", before = null, after = null }) {
  try {
    await PartnerAuditLog.create({
      partnerId,
      actorId: actor?._id || null,
      actorName: actor?.fullName || actor?.name || actor?.email || "System",
      actorRole: actor?.role || "SYSTEM",
      action,
      entityType,
      entityId: String(entityId || ""),
      summary,
      before,
      after,
    });
  } catch (_) {
    // Non-blocking audit fallback
  }
}

async function authenticatePartner(req, res, next) {
  try {
    const auth = String(req.headers.authorization || "");
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (!token) {
      return res.status(401).json({ success: false, message: "Partner authentication required." });
    }
    const decoded = jwt.verify(token, getJwtSecret());
    if (decoded.scope !== "LOGISTICS_PARTNER" || !decoded.partnerId) {
      return res.status(403).json({ success: false, message: "Invalid partner portal token." });
    }

    const member = await PartnerMembership.findById(decoded.sub).lean();
    if (!member || member.status !== "ACTIVE" || (member.tokenVersion || 1) !== (decoded.tv || 1)) {
      return res.status(401).json({ success: false, message: "Partner session expired or inactive." });
    }
    if (member.partnerId !== decoded.partnerId) {
      return res.status(403).json({ success: false, message: "Cross-tenant session mismatch rejected." });
    }

    const partner = await LogisticsPartner.findOne({ partnerId: member.partnerId }).lean();
    if (!partner) {
      return res.status(404).json({ success: false, message: "Logistics partner organization not found." });
    }
    if (!["APPROVED", "ACTIVE"].includes(partner.status)) {
      return res.status(403).json({
        success: false,
        message: `Partner account is currently ${partner.status}. Access restricted.`,
        code: "PARTNER_ACCOUNT_INACTIVE",
      });
    }

    // Strict tenant isolation: partnerId ALWAYS comes from verified JWT + DB membership, NEVER req.body/req.query!
    req.partnerMember = member;
    req.partner = partner;
    req.tenantPartnerId = partner.partnerId;

    // Enforce mandatory first-login password change before any Partner Dashboard access!
    const allowedWhileMustChange = req.path === "/change-password" || req.path === "/me";
    if (member.mustChangePassword && !allowedWhileMustChange) {
      return res.status(403).json({
        success: false,
        message: "You must change your temporary password before accessing the Partner Dashboard.",
        code: "PASSWORD_CHANGE_REQUIRED",
      });
    }
    return next();
  } catch (err) {
    return res.status(401).json({ success: false, message: "Invalid or expired partner token." });
  }
}

function requirePartnerPermission(permission) {
  return (req, res, next) => {
    const member = req.partnerMember;
    if (!member) return res.status(401).json({ success: false, message: "Partner authentication required." });
    if (["LOGISTICS_PARTNER_OWNER", "LOGISTICS_PARTNER_ADMIN"].includes(member.role)) return next();
    const perms = Array.isArray(member.permissions) && member.permissions.length
      ? member.permissions
      : ROLE_DEFAULT_PERMISSIONS[member.role] || [];
    if (!perms.includes(permission)) {
      return res.status(403).json({
        success: false,
        message: `Missing required partner permission: ${permission}.`,
        code: "PARTNER_PERMISSION_DENIED",
      });
    }
    return next();
  };
}

const HEAD_OFFICE_ROLES = new Set(["HEAD_OFFICE", "HEAD_OFFICE_ADMIN", "ADMIN", "SUPER_ADMIN"]);
function requireHeadOfficeOnly(req, res, next) {
  const role = String(req.user?.role || "").toUpperCase();
  const isHo = Boolean(req.staffAccess?.isHeadOffice) || HEAD_OFFICE_ROLES.has(role);
  if (!isHo) {
    return res.status(403).json({
      success: false,
      message: "Logistics Partners Head Office Control Center is restricted to authorized Head Office administrators.",
    });
  }
  return next();
}

module.exports = {
  ROLE_DEFAULT_PERMISSIONS,
  hashToken,
  generateSecureToken,
  hashPassword,
  verifyPassword,
  signPartnerJwt,
  sanitizeRoleAssignment,
  resolvePermissions,
  writeAudit,
  authenticatePartner,
  requirePartnerPermission,
  requireHeadOfficeOnly,
};
