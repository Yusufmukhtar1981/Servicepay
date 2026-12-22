const crypto = require("crypto");
const mongoose = require("mongoose");
const { DeliveryOffice, DeliveryAuditLog } = require("../models/deliveryCenter.models");

const fail = (message, status = 400) => Object.assign(new Error(message), { status });

const normalizeState = (value) =>
  String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[_-]+/g, " ");

const ALLOWED_TRANSITIONS = Object.freeze({
  PENDING: ["ASSIGNED", "CANCELLED"],
  ASSIGNED: ["ACCEPTED", "PICKED_UP", "PENDING", "CANCELLED"],
  ACCEPTED: ["PICKED_UP", "CANCELLED", "FAILED"],
  PICKED_UP: ["IN_TRANSIT", "DELIVERED", "FAILED", "RETURNED"],
  IN_TRANSIT: ["DELIVERED", "FAILED", "RETURNED"],
  FAILED: ["ASSIGNED", "RETURNED", "CANCELLED"],
  DELIVERED: [],
  CANCELLED: [],
  RETURNED: [],
});

function getTerritoryContext(req) {
  const isHeadOffice = Boolean(req.staffAccess?.isHeadOffice);
  const requestedOfficeId =
    req.query?.officeId || req.body?.officeId || null;

  if (isHeadOffice) {
    return {
      isHeadOffice: true,
      officeId: mongoose.isValidObjectId(requestedOfficeId) ? String(requestedOfficeId) : null,
      assignedOfficeId: null,
      branchIds: [],
      states: [],
      lgas: [],
      allowInterstate: true,
      canManagePricing: true,
    };
  }

  const assignedOfficeId = req.user?.deliveryOfficeId
    ? String(req.user.deliveryOfficeId)
    : null;
  if (
    requestedOfficeId &&
    mongoose.isValidObjectId(requestedOfficeId) &&
    assignedOfficeId &&
    String(requestedOfficeId) !== assignedOfficeId
  ) {
    throw fail("You are not authorized to access another delivery office.", 403);
  }

  const t = req.user?.deliveryTerritory || {};
  const branchIds = [
    ...(Array.isArray(t.branchIds) ? t.branchIds : []),
    ...(req.user?.branchId ? [req.user.branchId] : []),
  ]
    .map((id) => String(id || "").trim())
    .filter((id) => mongoose.isValidObjectId(id));
  const states = [
    ...(Array.isArray(t.states) ? t.states : []),
    ...(req.user?.state ? [req.user.state] : []),
  ]
    .map(normalizeState)
    .filter(Boolean);
  const lgas = [
    ...(Array.isArray(t.lgas) ? t.lgas : []),
    ...(req.user?.lga ? [req.user.lga] : []),
  ]
    .map((v) => String(v || "").trim())
    .filter(Boolean);

  return {
    isHeadOffice: false,
    officeId: assignedOfficeId,
    assignedOfficeId,
    branchIds: [...new Set(branchIds)],
    states: [...new Set(states)],
    lgas: [...new Set(lgas)],
    allowInterstate: t.allowInterstate !== false,
    canManagePricing: t.canManagePricing === true,
  };
}

function buildDeliveryTerritoryFilter(req, extra = {}) {
  const ctx = getTerritoryContext(req);
  const filter = { ...extra };

  if (ctx.isHeadOffice) {
    if (ctx.officeId) {
      filter.officeId = new mongoose.Types.ObjectId(ctx.officeId);
    }
    return filter;
  }

  const orClauses = [];
  if (ctx.assignedOfficeId && mongoose.isValidObjectId(ctx.assignedOfficeId)) {
    const officeObjId = new mongoose.Types.ObjectId(ctx.assignedOfficeId);
    // STRICT OFFICE-LEVEL ISOLATION: A Delivery Manager assigned to an office may ONLY see
    // orders belonging to their verified officeId (or legacy unassigned orders in their explicit branchId
    // that do not belong to any other office). Same-state orders of another office are NEVER visible.
    orClauses.push({ officeId: officeObjId });
    if (ctx.branchIds.length > 0) {
      const branchObjIds = ctx.branchIds.map((id) => new mongoose.Types.ObjectId(id));
      orClauses.push({
        $and: [
          { $or: [{ officeId: null }, { officeId: { $exists: false } }] },
          { $or: [{ branchId: { $in: branchObjIds } }, { "counter.branch._id": { $in: branchObjIds } }] },
        ],
      });
    }
  } else {
    if (ctx.branchIds.length > 0) {
      const objectIds = ctx.branchIds.map((id) => new mongoose.Types.ObjectId(id));
      orClauses.push({ branchId: { $in: objectIds } });
      orClauses.push({ "counter.branch._id": { $in: objectIds } });
    }
    if (ctx.states.length > 0) {
      orClauses.push({
        $and: [
          { $or: [{ officeId: null }, { officeId: { $exists: false } }] },
          { $or: [{ pickupState: { $in: ctx.states } }, { deliveryState: { $in: ctx.states } }] },
        ],
      });
    }
  }
  if (orClauses.length === 0) {
    filter._id = { $in: [] };
    return filter;
  }
  if (filter.$or) {
    filter.$and = [{ $or: filter.$or }, { $or: orClauses }];
    delete filter.$or;
  } else {
    filter.$or = orClauses;
  }
  return filter;
}

function assertOrderInTerritory(req, order) {
  const ctx = getTerritoryContext(req);
  if (ctx.isHeadOffice) return true;
  if (!order) throw fail("Delivery order not found.", 404);

  const orderOffice = order.officeId ? String(order.officeId) : "";
  // If the order explicitly belongs to another delivery office, strictly block access!
  if (orderOffice && ctx.assignedOfficeId && orderOffice !== ctx.assignedOfficeId) {
    throw fail("This delivery order belongs to another delivery office.", 403);
  }
  if (orderOffice && ctx.assignedOfficeId && orderOffice === ctx.assignedOfficeId) {
    return true;
  }

  const orderBranch = String(order.branchId || order.counter?.branch?._id || "");
  const pState = normalizeState(order.pickupState);
  const dState = normalizeState(order.deliveryState);
  const branchOk = orderBranch && ctx.branchIds.includes(orderBranch);
  const stateOk =
    (pState && ctx.states.includes(pState)) ||
    (dState && ctx.states.includes(dState));

  if (!branchOk && !stateOk) {
    throw fail("This delivery order is outside your authorized office and territory.", 403);
  }
  return true;
}

function assertBranchOrStateInTerritory(req, { officeId, branchId, state }) {
  const ctx = getTerritoryContext(req);
  if (ctx.isHeadOffice) return true;
  const oStr = officeId ? String(officeId) : "";
  if (oStr && ctx.assignedOfficeId && oStr !== ctx.assignedOfficeId) {
    throw fail("Selected delivery office is outside your authorized scope.", 403);
  }
  if (oStr && ctx.assignedOfficeId && oStr === ctx.assignedOfficeId) return true;

  const normState = normalizeState(state);
  const bStr = branchId ? String(branchId) : "";
  const branchOk = bStr && ctx.branchIds.includes(bStr);
  const stateOk = normState && ctx.states.includes(normState);
  if (!branchOk && !stateOk) {
    throw fail("Selected office, branch, or state is outside your assigned territory.", 403);
  }
  return true;
}

function parseDateRange(query = {}) {
  const now = new Date();
  const period = String(query.period || "monthly").trim().toLowerCase();
  let start = null;
  let end = new Date(now);
  end.setHours(23, 59, 59, 999);

  if (query.startDate || query.endDate) {
    if (query.startDate) {
      const parsed = new Date(query.startDate);
      if (!Number.isNaN(parsed.getTime())) start = parsed;
    }
    if (query.endDate) {
      const parsed = new Date(query.endDate);
      if (!Number.isNaN(parsed.getTime())) {
        parsed.setHours(23, 59, 59, 999);
        end = parsed;
      }
    }
    return { period: "custom", start, end };
  }

  start = new Date(now);
  start.setHours(0, 0, 0, 0);
  if (period === "daily" || period === "today") {
    // today 00:00
  } else if (period === "yesterday") {
    start.setDate(start.getDate() - 1);
    end = new Date(start);
    end.setHours(23, 59, 59, 999);
  } else if (period === "weekly") {
    start.setDate(start.getDate() - 6);
  } else if (period === "yearly") {
    start.setFullYear(start.getFullYear() - 1);
  } else if (period === "all") {
    start = null;
  } else {
    start.setDate(start.getDate() - 29);
  }
  return { period, start, end };
}

async function resolveResponsibleOfficeAttribution({
  officeId = null,
  branchId = null,
  state = "",
  fallbackManager = null,
  session = null,
} = {}) {
  let office = null;
  const queryOpts = (q) => (session ? q.session(session) : q);

  if (officeId && mongoose.isValidObjectId(officeId)) {
    office = await queryOpts(
      DeliveryOffice.findById(officeId).populate("managerId", "_id fullName name managerCode")
    ).lean();
  }
  if (!office && branchId && mongoose.isValidObjectId(branchId)) {
    office = await queryOpts(
      DeliveryOffice.findOne({ branchId, status: "ACTIVE" }).populate("managerId", "_id fullName name managerCode")
    ).lean();
  }
  const normState = normalizeState(state);
  if (!office && normState) {
    office = await queryOpts(
      DeliveryOffice.findOne({
        status: "ACTIVE",
        $or: [{ state: normState }, { "territory.states": normState }],
      })
        .sort({ createdAt: 1 })
        .populate("managerId", "_id fullName name managerCode")
    ).lean();
  }

  const mgr = office?.managerId || fallbackManager || null;
  const mgrId = mgr?._id || null;
  const mgrName = mgr ? mgr.fullName || mgr.name || "" : "";
  const mgrCode = mgr?.managerCode || (mgrId ? `SPDM-${String(mgrId).slice(-6).toUpperCase()}` : "");

  return {
    officeId: office?._id || null,
    officeSnapshot: office
      ? {
          officeId: office._id,
          officeCode: office.officeCode || "",
          name: office.name || "",
          address: office.address || "",
          state: office.state || "",
          lga: office.lga || "",
          contactPhone: office.contactPhone || "",
        }
      : undefined,
    responsibleManagerId: mgrId,
    managerSnapshot: mgrId
      ? {
          managerId: mgrId,
          managerCode: mgrCode,
          fullName: mgrName,
        }
      : undefined,
  };
}

async function writeDeliveryAudit(req, { action, entityType, entityId = "", officeId = null, branchId = null, state = "", summary, metadata = {} }) {
  try {
    const resolvedOffice =
      officeId || req.user?.deliveryOfficeId || null;
    await DeliveryAuditLog.create({
      actorId: req.user._id,
      actorRole: req.staffAccess?.roleName || req.user.role || "STAFF",
      action,
      entityType,
      entityId: String(entityId || ""),
      officeId: mongoose.isValidObjectId(resolvedOffice) ? resolvedOffice : null,
      branchId: mongoose.isValidObjectId(branchId) ? branchId : null,
      state: normalizeState(state),
      summary: String(summary || action).slice(0, 500),
      metadata,
    });
  } catch (err) {
    console.error("[DELIVERY_CENTER_AUDIT] write failed:", err.message);
  }
}

function generateOfficeCode(state = "NG") {
  const st = normalizeState(state).replace(/[^A-Z]/g, "").slice(0, 3) || "NG";
  const rand = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `SPOFF-${st}-${rand}`;
}

function generateManagerCode() {
  const yr = new Date().getUTCFullYear();
  const rand = crypto.randomBytes(2).toString("hex").toUpperCase();
  return `SPDM-${yr}-${rand}`;
}

function generateTrackingNumber(scope = "INTRASTATE") {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const prefix = scope === "INTERSTATE" ? "SPI" : "SPD";
  const rand = crypto.randomBytes(4).toString("hex").toUpperCase();
  return `${prefix}-${datePart}-${rand}`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function generateQrSvgDataUrl(payload) {
  const hash = crypto.createHash("sha256").update(String(payload)).digest();
  const size = 21;
  const cells = [];
  const isFinder = (r, c) =>
    (r < 7 && c < 7) || (r < 7 && c >= size - 7) || (r >= size - 7 && c < 7);

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      let dark = false;
      if (isFinder(r, c)) {
        const lr = r < 7 ? r : r - (size - 7);
        const lc = c < 7 ? c : c - (size - 7);
        dark =
          lr === 0 || lr === 6 || lc === 0 || lc === 6 ||
          (lr >= 2 && lr <= 4 && lc >= 2 && lc <= 4);
      } else {
        const idx = (r * size + c) % (hash.length * 8);
        dark = Boolean((hash[Math.floor(idx / 8)] >> (idx % 8)) & 1);
      }
      if (dark) {
        cells.push(`<rect x="${(c + 2) * 6}" y="${(r + 2) * 6}" width="6" height="6" fill="#0B3D2E"/>`);
      }
    }
  }
  const dim = (size + 4) * 6;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}"><rect width="100%" height="100%" fill="#FFFFFF"/>${cells.join("")}</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

function buildTrackingUrl(trackingNumber) {
  return `https://servicepay.ng/#/track/${encodeURIComponent(trackingNumber)}`;
}

function renderDocumentHtml(order, docType = "RECEIPT") {
  const trackingUrl = buildTrackingUrl(order.trackingNumber);
  const qrDataUrl = generateQrSvgDataUrl(trackingUrl);
  const isWaybill = docType === "WAYBILL";
  const title = isWaybill ? "SERVICEPAY DELIVERY WAYBILL" : "SERVICEPAY DELIVERY RECEIPT";
  const office = order.officeSnapshot || null;
  const mgr = order.managerSnapshot || null;

  const officeBannerHtml = office && office.name
    ? `<div class="office-bar">
        <div><strong>Issuing Office:</strong> ${escapeHtml(office.name)} (${escapeHtml(office.officeCode || "")})</div>
        <div>${escapeHtml(office.address || "")}${office.lga ? ", " + escapeHtml(office.lga) : ""}${office.state ? ", " + escapeHtml(office.state) : ""}</div>
        <div><strong>Office Contact:</strong> ${escapeHtml(office.contactPhone || "")}${mgr && mgr.fullName ? ` &nbsp;|&nbsp; <strong>Manager:</strong> ${escapeHtml(mgr.fullName)} (${escapeHtml(mgr.managerCode || "")})` : ""}</div>
      </div>`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>${escapeHtml(title)} - ${escapeHtml(order.trackingNumber)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #102A22; margin: 24px; background: #F4FBF7; }
  .card { max-width: 720px; margin: 0 auto; background: #FFFFFF; border: 1px solid #CBE7D8; border-radius: 12px; padding: 24px; }
  .header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #0B6E4F; padding-bottom: 14px; margin-bottom: 14px; }
  .office-bar { background: #EBF7F1; border: 1px solid #BFE3D0; border-radius: 8px; padding: 10px 14px; margin-bottom: 16px; font-size: 12.5px; line-height: 1.5; color: #0B3D2E; }
  .brand { font-size: 20px; font-weight: 800; color: #0B6E4F; }
  .badge { background: #E6F7EF; color: #0B6E4F; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-bottom: 18px; }
  .box { background: #F8FCFA; border: 1px solid #E1F0E8; border-radius: 8px; padding: 12px; }
  .label { font-size: 11px; text-transform: uppercase; color: #547065; font-weight: 700; letter-spacing: 0.4px; }
  .val { font-size: 14px; font-weight: 600; margin-top: 4px; }
  .footer { display: flex; justify-content: space-between; align-items: center; border-top: 1px dashed #B5D6C5; padding-top: 16px; margin-top: 16px; }
  @media print { body { background: #fff; margin: 0; } .no-print { display: none; } }
</style>
</head>
<body>
<div class="card">
  <div class="header">
    <div>
      <div class="brand">${escapeHtml(title)}</div>
      <div style="font-size:12px;color:#4D6B60;">Tracking #: <strong>${escapeHtml(order.trackingNumber)}</strong> | Scope: ${escapeHtml(order.deliveryScope || "INTRASTATE")} | Source: ${escapeHtml(order.orderSource || "ONLINE_APP")}</div>
    </div>
    <span class="badge">${escapeHtml(order.status)} / ${escapeHtml(order.paymentStatus)}</span>
  </div>
  ${officeBannerHtml}
  <div class="grid">
    <div class="box">
      <div class="label">Sender</div>
      <div class="val">${escapeHtml(order.senderName)}</div>
      <div style="font-size:13px;">${escapeHtml(order.senderPhone)}</div>
      <div style="font-size:12px;color:#4D6B60;margin-top:4px;">${escapeHtml(order.pickupAddress)} (${escapeHtml(order.pickupState || "")}${order.pickupLga ? ", " + escapeHtml(order.pickupLga) : ""})</div>
    </div>
    <div class="box">
      <div class="label">Receiver</div>
      <div class="val">${escapeHtml(order.receiverName)}</div>
      <div style="font-size:13px;">${escapeHtml(order.receiverPhone)}</div>
      <div style="font-size:12px;color:#4D6B60;margin-top:4px;">${escapeHtml(order.deliveryAddress)} (${escapeHtml(order.deliveryState || "")}${order.deliveryLga ? ", " + escapeHtml(order.deliveryLga) : ""})</div>
    </div>
  </div>
  <div class="grid">
    <div class="box">
      <div class="label">Parcel Details</div>
      <div class="val">${escapeHtml(order.packageName)}</div>
      <div style="font-size:13px;">${escapeHtml(order.packageDescription || "Standard parcel")}</div>
      <div style="font-size:12px;color:#4D6B60;margin-top:4px;">Qty: ${Number(order.packageQuantity || 1)} | Weight: ${Number(order.packageWeight || 0)} kg | Speed: ${escapeHtml(order.serviceSpeed || "STANDARD")}</div>
      ${order.specialInstructions ? `<div style="font-size:12px;margin-top:4px;"><strong>Instructions:</strong> ${escapeHtml(order.specialInstructions)}</div>` : ""}
    </div>
    <div class="box">
      <div class="label">Payment & Dispatch</div>
      <div class="val">Fee: NGN ${Number(order.deliveryFee || 0).toLocaleString("en-NG", { minimumFractionDigits: 2 })}</div>
      <div style="font-size:13px;">Method: ${escapeHtml(order.paymentMethod || "CASH")} (${escapeHtml(order.paymentStatus)})</div>
      ${order.paymentReference ? `<div style="font-size:12px;">Ref: ${escapeHtml(order.paymentReference)}</div>` : ""}
      ${order.riderName ? `<div style="font-size:12px;margin-top:4px;">Rider: ${escapeHtml(order.riderName)} (${escapeHtml(order.riderPhone || "")})</div>` : ""}
    </div>
  </div>
  ${isWaybill ? `<div class="box" style="margin-bottom:14px;"><div class="label">Receiver Sign-off / Proof of Delivery</div><div style="height:40px;border-bottom:1px solid #9BBFB0;margin-top:8px;"></div><div style="font-size:11px;color:#547065;margin-top:4px;">Receiver Name, Signature & Date/Time</div></div>` : ""}
  <div class="footer">
    <div>
      <div style="font-size:12px;font-weight:700;color:#0B6E4F;">Track Online</div>
      <div style="font-size:11px;color:#4D6B60;">${escapeHtml(trackingUrl)}</div>
      <div style="font-size:11px;color:#4D6B60;margin-top:4px;">Issued: ${escapeHtml(new Date(order.createdAt || Date.now()).toISOString())}</div>
    </div>
    <img src="${qrDataUrl}" alt="Tracking QR" width="96" height="96"/>
  </div>
  <div class="no-print" style="margin-top:16px;text-align:right;">
    <button onclick="window.print()" style="background:#0B6E4F;color:#fff;border:none;padding:8px 16px;border-radius:6px;cursor:pointer;font-weight:700;">Print ${isWaybill ? "Waybill" : "Receipt"}</button>
  </div>
</div>
</body>
</html>`;
}

module.exports = {
  fail,
  normalizeState,
  ALLOWED_TRANSITIONS,
  getTerritoryContext,
  buildDeliveryTerritoryFilter,
  assertOrderInTerritory,
  assertBranchOrStateInTerritory,
  parseDateRange,
  resolveResponsibleOfficeAttribution,
  writeDeliveryAudit,
  generateOfficeCode,
  generateManagerCode,
  generateTrackingNumber,
  generateQrSvgDataUrl,
  buildTrackingUrl,
  renderDocumentHtml,
};
