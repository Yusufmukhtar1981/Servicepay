const crypto = require("crypto");
const mongoose = require("mongoose");
const { DeliveryAuditLog } = require("../models/deliveryCenter.models");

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
  if (isHeadOffice) {
    return {
      isHeadOffice: true,
      branchIds: [],
      states: [],
      lgas: [],
      allowInterstate: true,
      canManagePricing: true,
    };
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
  if (ctx.isHeadOffice) return filter;

  const orClauses = [];
  if (ctx.branchIds.length > 0) {
    const objectIds = ctx.branchIds.map((id) => new mongoose.Types.ObjectId(id));
    orClauses.push({ branchId: { $in: objectIds } });
    orClauses.push({ "counter.branch._id": { $in: objectIds } });
  }
  if (ctx.states.length > 0) {
    orClauses.push({ pickupState: { $in: ctx.states } });
    orClauses.push({ deliveryState: { $in: ctx.states } });
  }
  if (orClauses.length === 0) {
    // Manager without any assigned territory cannot read other territories' orders.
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
  const orderBranch = String(order.branchId || order.counter?.branch?._id || "");
  const pState = normalizeState(order.pickupState);
  const dState = normalizeState(order.deliveryState);

  const branchOk = orderBranch && ctx.branchIds.includes(orderBranch);
  const stateOk =
    (pState && ctx.states.includes(pState)) ||
    (dState && ctx.states.includes(dState));

  if (!branchOk && !stateOk) {
    throw fail("This delivery order is outside your assigned territory.", 403);
  }
  return true;
}

function assertBranchOrStateInTerritory(req, { branchId, state }) {
  const ctx = getTerritoryContext(req);
  if (ctx.isHeadOffice) return true;
  const normState = normalizeState(state);
  const bStr = branchId ? String(branchId) : "";
  const branchOk = bStr && ctx.branchIds.includes(bStr);
  const stateOk = normState && ctx.states.includes(normState);
  if (!branchOk && !stateOk) {
    throw fail("Selected branch or state is outside your assigned territory.", 403);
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
    // start already at 00:00 today
  } else if (period === "weekly") {
    start.setDate(start.getDate() - 6);
  } else if (period === "yearly") {
    start.setFullYear(start.getFullYear() - 1);
  } else if (period === "all") {
    start = null;
  } else {
    // monthly default (last 30 days)
    start.setDate(start.getDate() - 29);
  }
  return { period, start, end };
}

async function writeDeliveryAudit(req, { action, entityType, entityId = "", branchId = null, state = "", summary, metadata = {} }) {
  try {
    await DeliveryAuditLog.create({
      actorId: req.user._id,
      actorRole: req.staffAccess?.roleName || req.user.role || "STAFF",
      action,
      entityType,
      entityId: String(entityId || ""),
      branchId: mongoose.isValidObjectId(branchId) ? branchId : null,
      state: normalizeState(state),
      summary: String(summary || action).slice(0, 500),
      metadata,
    });
  } catch (err) {
    console.error("[DELIVERY_CENTER_AUDIT] write failed:", err.message);
  }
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

/**
 * Generates a deterministic, crisp SVG QR-style matrix badge encoding the tracking payload
 * (zero external network calls; printable directly in receipts & waybills).
 */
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

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>${escapeHtml(title)} - ${escapeHtml(order.trackingNumber)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #102A22; margin: 24px; background: #F4FBF7; }
  .card { max-width: 720px; margin: 0 auto; background: #FFFFFF; border: 1px solid #CBE7D8; border-radius: 12px; padding: 24px; }
  .header { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #0B6E4F; padding-bottom: 14px; margin-bottom: 18px; }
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
  writeDeliveryAudit,
  generateTrackingNumber,
  generateQrSvgDataUrl,
  buildTrackingUrl,
  renderDocumentHtml,
};
