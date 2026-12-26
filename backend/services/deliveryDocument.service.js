const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const PDFDocument = require("pdfkit");
const { DeliveryOffice } = require("../models/deliveryCenter.models");
const {
  renderProhibitedItemsDisclaimerHtml,
  drawProhibitedItemsDisclaimerPdf,
} = require("./prohibitedItemsCompliance.service");

const ASSETS_DIR = path.join(__dirname, "..", "assets");
const LOGO_PATH = path.join(ASSETS_DIR, "branch-counter-logo.png");
const FONT_PATH = path.join(ASSETS_DIR, "DejaVuSans.ttf");

let cachedLogoBase64 = null;
function getLogoBase64() {
  if (cachedLogoBase64 !== null) return cachedLogoBase64;
  try {
    cachedLogoBase64 = fs.existsSync(LOGO_PATH)
      ? `data:image/png;base64,${fs.readFileSync(LOGO_PATH).toString("base64")}`
      : "";
  } catch (_) {
    cachedLogoBase64 = "";
  }
  return cachedLogoBase64;
}

function normalizeFormat(raw) {
  const f = String(raw || "a4").trim().toLowerCase();
  if (f === "58mm" || f === "58") return "58mm";
  if (f === "80mm" || f === "80") return "80mm";
  return "a4";
}

function normalizeDocType(raw) {
  return String(raw || "RECEIPT").trim().toUpperCase() === "WAYBILL" ? "WAYBILL" : "RECEIPT";
}

function buildTrackingUrl(trackingNumber) {
  return `https://servicepay.ng/#/track/${encodeURIComponent(String(trackingNumber || ""))}`;
}

function formatOrderClassification(orderSource) {
  const src = String(orderSource || "ONLINE_APP").trim().toUpperCase();
  if (src === "ONLINE_APP" || src === "ONLINE") return "ONLINE ORDER (Customer App)";
  if (src === "OFFLINE_WALK_IN") return "OFFLINE ORDER (Walk-in Desk)";
  if (src === "OFFLINE_OFFICE") return "OFFLINE ORDER (Delivery Office)";
  if (src === "OFFLINE_PHONE") return "OFFLINE ORDER (Phone Booking)";
  if (src.startsWith("OFFLINE")) return "OFFLINE ORDER";
  return "ONLINE ORDER";
}

const SERVICEPAY_WEBSITE = "https://servicepay.ng";
const SERVICEPAY_SUPPORT_PHONE = "09136151515";

const PDF_CACHE_TTL_MS = 5 * 60 * 1000;
const PDF_CACHE_MAX_ENTRIES = 120;
const pdfCache = new Map();

function buildReceiptNumber(order) {
  const trk = String(order?.trackingNumber || order?._id || "000000").trim().toUpperCase();
  return trk.startsWith("RCP-") ? trk : `RCP-${trk}`;
}

function getCachedPdf(key) {
  const hit = pdfCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    pdfCache.delete(key);
    return null;
  }
  return hit.buffer;
}

function setCachedPdf(key, buffer) {
  if (pdfCache.size >= PDF_CACHE_MAX_ENTRIES) {
    const firstKey = pdfCache.keys().next().value;
    if (firstKey) pdfCache.delete(firstKey);
  }
  pdfCache.set(key, { buffer, expiresAt: Date.now() + PDF_CACHE_TTL_MS });
}

function formatMoney(amount) {
  const n = Number(amount || 0);
  return `₦${n.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatDateTime(dateVal) {
  const d = dateVal ? new Date(dateVal) : new Date();
  if (Number.isNaN(d.getTime())) return new Date().toISOString();
  return d.toLocaleString("en-NG", {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
    timeZone: "Africa/Lagos",
  }) + " WAT";
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ============================================================================
// Pure-JS ISO/IEC 18004 QR Code Encoder (Byte Mode, Error Correction Level M)
// Supports Versions 1..6 (up to 106 bytes) — produces real scannable QR codes!
// ============================================================================
const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
(function initGf() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) QR_GF_EXP[i] = QR_GF_EXP[i - 255];
})();

function qrGfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return QR_GF_EXP[QR_GF_LOG[a] + QR_GF_LOG[b]];
}

function qrRsGenerator(ecLen) {
  let poly = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = QR_GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= qrGfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function qrRsCompute(data, ecLen) {
  const gen = qrRsGenerator(ecLen);
  const rem = new Array(ecLen).fill(0);
  for (const byte of data) {
    const factor = byte ^ rem.shift();
    rem.push(0);
    if (factor !== 0) {
      for (let i = 0; i < ecLen; i++) {
        rem[i] ^= qrGfMul(gen[i + 1], factor);
      }
    }
  }
  return rem;
}

// Version specs for EC Level M: [version, dataCodewords, ecPerBlock, blocks, alignPositions]
const QR_SPECS_M = [
  { v: 2, data: 28, ec: 16, blocks: 1, align: [6, 18] },
  { v: 3, data: 44, ec: 26, blocks: 1, align: [6, 22] },
  { v: 4, data: 64, ec: 18, blocks: 2, align: [6, 26] },
  { v: 5, data: 86, ec: 24, blocks: 2, align: [6, 30] },
  { v: 6, data: 108, ec: 16, blocks: 4, align: [6, 34] },
];

// Format info bits for EC Level M (00), Mask 0..7 (precomputed BCH(15,5) ^ 0x5412)
const QR_FORMAT_M = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0];

function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ""), "utf8");
  const spec =
    QR_SPECS_M.find((s) => bytes.length + 2 <= s.data) || QR_SPECS_M[QR_SPECS_M.length - 1];
  const payload = bytes.slice(0, spec.data - 2);

  // Build bit stream: Byte mode (0100), 8-bit length, data, terminator, pad bytes
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(payload.length, 8);
  for (const b of payload) pushBits(b, 8);
  const maxBits = spec.data * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  let padToggle = 0;
  while (bits.length < maxBits) {
    pushBits(padToggle % 2 === 0 ? 0xec : 0x11, 8);
    padToggle++;
  }

  const dataCw = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataCw.push(b);
  }

  // Split into RS blocks and interleave
  const blockSize = Math.floor(spec.data / spec.blocks);
  const dataBlocks = [];
  const ecBlocks = [];
  for (let i = 0; i < spec.blocks; i++) {
    const blk = dataCw.slice(i * blockSize, (i + 1) * blockSize);
    dataBlocks.push(blk);
    ecBlocks.push(qrRsCompute(blk, spec.ec));
  }
  const finalCw = [];
  for (let i = 0; i < blockSize; i++) {
    for (let b = 0; b < spec.blocks; b++) finalCw.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < spec.ec; i++) {
    for (let b = 0; b < spec.blocks; b++) finalCw.push(ecBlocks[b][i]);
  }

  const size = spec.v * 4 + 17;
  const mat = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setMod = (r, c, dark, func = true) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    mat[r][c] = dark ? 1 : 0;
    if (func) isFunc[r][c] = 1;
  };

  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setMod(r, c, dark, true);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setMod(6, i, i % 2 === 0, true);
    setMod(i, 6, i % 2 === 0, true);
  }

  // Alignment pattern (center at align[1], align[1])
  const aPos = spec.align[1];
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
      setMod(aPos + dr, aPos + dc, dark, true);
    }
  }

  // Reserve format info & dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      isFunc[8][i] = 1;
      isFunc[i][8] = 1;
    }
  }
  for (let i = size - 8; i < size; i++) {
    isFunc[8][i] = 1;
    isFunc[i][8] = 1;
  }
  setMod(size - 8, 8, true, true);

  // Place data bits in upward/downward zigzag
  const allBits = [];
  for (const cw of finalCw) {
    for (let i = 7; i >= 0; i--) allBits.push((cw >> i) & 1);
  }
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          const bit = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
          // Apply Mask 0: (r + c) % 2 === 0
          const masked = ((r + c) % 2 === 0) ? (bit ^ 1) : bit;
          mat[r][c] = masked;
        }
      }
    }
    upward = !upward;
  }

  // Write Format Info (EC Level M, Mask 0). Arguments are (row, column).
  const fmt = QR_FORMAT_M[0];
  for (let i = 0; i <= 5; i++) setMod(i, 8, (fmt >> i) & 1, true);
  setMod(7, 8, (fmt >> 6) & 1, true);
  setMod(8, 8, (fmt >> 7) & 1, true);
  setMod(8, 7, (fmt >> 8) & 1, true);
  for (let i = 9; i < 15; i++) setMod(8, 14 - i, (fmt >> i) & 1, true);
  for (let i = 0; i < 8; i++) setMod(8, size - 1 - i, (fmt >> i) & 1, true);
  for (let i = 8; i < 15; i++) setMod(size - 15 + i, 8, (fmt >> i) & 1, true);

  return mat;
}

function generateQrSvgDataUrl(payload) {
  const mat = encodeQrMatrix(payload);
  const size = mat.length;
  const quiet = 3;
  const scale = 5;
  const cells = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (mat[r][c]) {
        cells.push(
          `<rect x="${(c + quiet) * scale}" y="${(r + quiet) * scale}" width="${scale}" height="${scale}" fill="#073B2A"/>`
        );
      }
    }
  }
  const dim = (size + quiet * 2) * scale;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}"><rect width="100%" height="100%" fill="#FFFFFF"/>${cells.join("")}</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

/**
 * Read-only enrichment of office & manager info for legacy orders that predate
 * frozen officeSnapshot / managerSnapshot. Never writes to the database.
 */
async function resolveDocumentContext(order) {
  const plain = typeof order?.toObject === "function" ? order.toObject() : { ...(order || {}) };
  let office = plain.officeSnapshot && plain.officeSnapshot.name ? plain.officeSnapshot : null;
  let manager = plain.managerSnapshot && plain.managerSnapshot.fullName ? plain.managerSnapshot : null;

  if (!office && mongoose.connection?.readyState === 1) {
    try {
      let found = null;
      if (plain.officeId && mongoose.isValidObjectId(plain.officeId)) {
        found = await DeliveryOffice.findById(plain.officeId)
          .populate("managerId", "_id fullName name managerCode")
          .lean();
      } else if (plain.branchId && mongoose.isValidObjectId(plain.branchId)) {
        found = await DeliveryOffice.findOne({ branchId: plain.branchId })
          .populate("managerId", "_id fullName name managerCode")
          .lean();
      } else if (plain.pickupState) {
        const st = String(plain.pickupState).trim().toUpperCase();
        found = await DeliveryOffice.findOne({
          status: "ACTIVE",
          $or: [{ state: st }, { "territory.states": st }],
        })
          .sort({ createdAt: 1 })
          .populate("managerId", "_id fullName name managerCode")
          .lean();
      }
      if (found) {
        office = {
          officeCode: found.officeCode || "",
          name: found.name || "",
          address: found.address || "",
          state: found.state || "",
          lga: found.lga || "",
          contactPhone: found.contactPhone || "",
        };
        if (!manager && found.managerId) {
          manager = {
            managerCode: found.managerId.managerCode || "",
            fullName: found.managerId.fullName || found.managerId.name || "",
          };
        }
      }
    } catch (_) {
      // Non-fatal fallback for offline/unit-test environments
    }
  }

  return {
    order: plain,
    office: office || {
      officeCode: "",
      name: "ServicePay Delivery Operations",
      address: [plain.pickupLga, plain.pickupState].filter(Boolean).join(", ") || "Nigeria",
      state: plain.pickupState || "",
      lga: plain.pickupLga || "",
      contactPhone: "support@servicepay.ng",
    },
    manager: manager || {
      managerCode: "",
      fullName: "Assigned Delivery Manager",
    },
    trackingUrl: buildTrackingUrl(plain.trackingNumber),
    classification: formatOrderClassification(plain.orderSource),
    orderReference: plain.paymentReference || String(plain._id || plain.trackingNumber || ""),
    issuedAt: formatDateTime(plain.createdAt),
  };
}

function drawQrOnPdf(doc, text, x, y, boxSize) {
  const mat = encodeQrMatrix(text);
  const count = mat.length;
  const quiet = 2;
  const totalMods = count + quiet * 2;
  const cell = boxSize / totalMods;

  doc.save();
  doc.rect(x, y, boxSize, boxSize).fill("#FFFFFF");
  doc.fillColor("#073B2A");
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (mat[r][c]) {
        doc.rect(x + (c + quiet) * cell, y + (r + quiet) * cell, cell + 0.15, cell + 0.15).fill();
      }
    }
  }
  doc.restore();
}

async function generateDeliveryDocumentPdf(order, { docType = "RECEIPT", format = "a4" } = {}) {
  const type = normalizeDocType(docType);
  const fmt = normalizeFormat(format);
  const cacheKey = `${order?._id || order?.trackingNumber || "anon"}:${order?.updatedAt || ""}:${order?.status || ""}:${order?.paymentStatus || ""}:${type}:${fmt}`;
  const cached = getCachedPdf(cacheKey);
  if (cached) return cached;

  const ctx = await resolveDocumentContext(order);
  const o = ctx.order;
  const isWaybill = type === "WAYBILL";
  const title = isWaybill ? "SERVICEPAY DELIVERY WAYBILL" : "SERVICEPAY DELIVERY RECEIPT";

  const hasFont = fs.existsSync(FONT_PATH);
  const hasLogo = fs.existsSync(LOGO_PATH);

  return new Promise((resolve, reject) => {
    const isThermal = fmt === "80mm" || fmt === "58mm";
    const pageWidth = fmt === "58mm" ? 164.41 : fmt === "80mm" ? 226.77 : 595.28;
    const pageHeight = fmt === "58mm" ? 730 : fmt === "80mm" ? 800 : 841.89;
    const margin = fmt === "58mm" ? 10 : fmt === "80mm" ? 14 : 36;

    const doc = new PDFDocument({
      size: [pageWidth, pageHeight],
      margin,
      info: {
        Title: `${title} - ${o.trackingNumber || ""}`,
        Author: "ServicePay Nigeria",
        Subject: `Delivery ${type} for ${o.trackingNumber || ""}`,
      },
    });

    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => {
      const buf = Buffer.concat(chunks);
      setCachedPdf(cacheKey, buf);
      resolve(buf);
    });
    doc.on("error", reject);

    if (hasFont) {
      doc.registerFont("SP-Regular", FONT_PATH);
      doc.font("SP-Regular");
    }

    const contentW = pageWidth - margin * 2;
    const brandGreen = "#0B6E4F";
    const brandDark = "#073B2A";
    const muted = "#4D6B60";

    if (isThermal) {
      // ================================================================
      // 58mm / 80mm THERMAL RECEIPT / WAYBILL LAYOUT
      // ================================================================
      const fBase = fmt === "58mm" ? 7.2 : 8.5;
      const fTitle = fmt === "58mm" ? 9 : 10.5;
      let y = margin;

      if (hasLogo) {
        const logoW = fmt === "58mm" ? 32 : 40;
        try {
          doc.image(LOGO_PATH, (pageWidth - logoW) / 2, y, { width: logoW });
          y += logoW + 4;
        } catch (_) {}
      }

      doc.fillColor(brandGreen).fontSize(fTitle).text(title, margin, y, { width: contentW, align: "center" });
      y = doc.y + 2;
      doc.fillColor(brandDark).fontSize(fBase).text(ctx.office.name + (ctx.office.officeCode ? ` (${ctx.office.officeCode})` : ""), margin, y, { width: contentW, align: "center" });
      y = doc.y + 1;
      doc.fillColor(muted).fontSize(fBase - 0.5).text(
        [ctx.office.address, ctx.office.lga, ctx.office.state].filter(Boolean).join(", "),
        margin, y, { width: contentW, align: "center" }
      );
      y = doc.y + 1;
      doc.text(`Tel: ${ctx.office.contactPhone} | Mgr: ${ctx.manager.fullName}`, margin, y, { width: contentW, align: "center" });
      y = doc.y + 6;

      const hr = () => {
        doc.moveTo(margin, y).lineTo(pageWidth - margin, y).dash(2, { space: 2 }).strokeColor("#8BB8A4").stroke().undash();
        y += 5;
      };
      const row = (label, val) => {
        doc.fillColor(muted).fontSize(fBase - 0.6).text(label, margin, y, { width: contentW });
        y = doc.y;
        doc.fillColor(brandDark).fontSize(fBase).text(String(val || "-"), margin, y, { width: contentW });
        y = doc.y + 3;
      };

      hr();
      row("TRACKING NUMBER", o.trackingNumber);
      row("ORDER REFERENCE", ctx.orderReference);
      row("ORDER TYPE", `${ctx.classification} • ${o.deliveryScope || "INTRASTATE"}`);
      row("DATE & TIME", ctx.issuedAt);
      hr();
      row("SENDER", `${o.senderName || "-"} (${o.senderPhone || "-"})`);
      row("PICKUP ADDRESS", `${o.pickupAddress || "-"} (${[o.pickupLga, o.pickupState].filter(Boolean).join(", ")})`);
      row("RECEIVER", `${o.receiverName || "-"} (${o.receiverPhone || "-"})`);
      row("DELIVERY ADDRESS", `${o.deliveryAddress || "-"} (${[o.deliveryLga, o.deliveryState].filter(Boolean).join(", ")})`);
      hr();
      row("PARCEL", `${o.packageName || "Parcel"} • Qty ${o.packageQuantity || 1} • ${o.packageWeight || 0} kg`);
      row("DELIVERY FEE", `${formatMoney(o.deliveryFee)} — ${o.paymentStatus || "UNPAID"} (${o.paymentMethod || "WALLET"})`);
      row("DELIVERY STATUS", o.status || "PENDING");
      if (isWaybill) {
        hr();
        doc.fillColor(muted).fontSize(fBase - 0.6).text("RECEIVER SIGNATURE & DATE:", margin, y, { width: contentW });
        y = doc.y + 18;
        doc.moveTo(margin, y).lineTo(pageWidth - margin, y).strokeColor("#4D6B60").stroke();
        y += 6;
      }
      hr();
      const qrSize = fmt === "58mm" ? 68 : 82;
      drawQrOnPdf(doc, ctx.trackingUrl, (pageWidth - qrSize) / 2, y, qrSize);
      y += qrSize + 4;
      doc.fillColor(muted).fontSize(fBase - 1).text("Scan QR to track delivery on servicepay.ng", margin, y, { width: contentW, align: "center" });
      drawProhibitedItemsDisclaimerPdf(doc, {
        x: margin,
        y: doc.y + 6,
        width: contentW,
        thermal: true,
      });
    } else {
      // ================================================================
      // A4 PROFESSIONAL BRANDED RECEIPT / WAYBILL LAYOUT
      // ================================================================
      let y = margin;

      // Top Brand Header Bar
      doc.roundedRect(margin, y, contentW, 68, 8).fill(brandGreen);
      if (hasLogo) {
        try {
          doc.image(LOGO_PATH, margin + 12, y + 10, { width: 48, height: 48 });
        } catch (_) {}
      }
      const titleX = hasLogo ? margin + 70 : margin + 16;
      doc.fillColor("#FFFFFF").fontSize(16).text(title, titleX, y + 13, { width: contentW - 180 });
      doc.fillColor("#D6F5E7").fontSize(9.5).text(
        `Tracking #: ${o.trackingNumber || "-"}   •   Ref: ${ctx.orderReference}`,
        titleX, y + 36, { width: contentW - 180 }
      );
      doc.fillColor("#FFFFFF").fontSize(8.5).text(
        `${ctx.classification}  |  ${o.deliveryScope || "INTRASTATE"}`,
        titleX, y + 50, { width: contentW - 180 }
      );

      // Status Pill on Top-Right
      doc.roundedRect(pageWidth - margin - 115, y + 18, 103, 30, 6).fill("#FFFFFF");
      doc.fillColor(brandDark).fontSize(8.5).text(`${o.status || "PENDING"}`, pageWidth - margin - 115, y + 23, { width: 103, align: "center" });
      doc.fillColor(brandGreen).fontSize(8).text(`${o.paymentStatus || "UNPAID"}`, pageWidth - margin - 115, y + 35, { width: 103, align: "center" });
      y += 80;

      // Issuing Office & Manager Attribution Box
      doc.roundedRect(margin, y, contentW, 56, 6).fillAndStroke("#EBF7F1", "#BFE3D0");
      doc.fillColor(brandDark).fontSize(9.5).text(
        `Issuing Office: ${ctx.office.name}${ctx.office.officeCode ? ` (${ctx.office.officeCode})` : ""}`,
        margin + 12, y + 8, { width: contentW - 24 }
      );
      doc.fillColor(muted).fontSize(8.5).text(
        `Address: ${[ctx.office.address, ctx.office.lga, ctx.office.state].filter(Boolean).join(", ")}`,
        margin + 12, y + 23, { width: contentW - 24 }
      );
      doc.fillColor(brandDark).fontSize(8.5).text(
        `Office Contact: ${ctx.office.contactPhone}   |   Delivery Manager: ${ctx.manager.fullName}${ctx.manager.managerCode ? ` (${ctx.manager.managerCode})` : ""}   |   Issued: ${ctx.issuedAt}`,
        margin + 12, y + 38, { width: contentW - 24 }
      );
      y += 68;

      // 2-Column Sender & Receiver Cards
      const colW = (contentW - 12) / 2;
      const boxH = 104;
      doc.roundedRect(margin, y, colW, boxH, 6).fillAndStroke("#F8FCFA", "#DCEEE4");
      doc.roundedRect(margin + colW + 12, y, colW, boxH, 6).fillAndStroke("#F8FCFA", "#DCEEE4");

      doc.fillColor(brandGreen).fontSize(8.5).text("SENDER & PICKUP", margin + 10, y + 8, { width: colW - 20 });
      doc.fillColor(brandDark).fontSize(10.5).text(o.senderName || "-", margin + 10, y + 22, { width: colW - 20 });
      doc.fillColor(muted).fontSize(9).text(`Phone: ${o.senderPhone || "-"}`, margin + 10, y + 38, { width: colW - 20 });
      doc.fillColor(brandDark).fontSize(8.5).text(
        `Pickup: ${o.pickupAddress || "-"}${o.pickupLga || o.pickupState ? ` (${[o.pickupLga, o.pickupState].filter(Boolean).join(", ")})` : ""}`,
        margin + 10, y + 54, { width: colW - 20 }
      );

      const rx = margin + colW + 22;
      doc.fillColor(brandGreen).fontSize(8.5).text("RECEIVER & DELIVERY", rx, y + 8, { width: colW - 20 });
      doc.fillColor(brandDark).fontSize(10.5).text(o.receiverName || "-", rx, y + 22, { width: colW - 20 });
      doc.fillColor(muted).fontSize(9).text(`Phone: ${o.receiverPhone || "-"}`, rx, y + 38, { width: colW - 20 });
      doc.fillColor(brandDark).fontSize(8.5).text(
        `Delivery: ${o.deliveryAddress || "-"}${o.deliveryLga || o.deliveryState ? ` (${[o.deliveryLga, o.deliveryState].filter(Boolean).join(", ")})` : ""}`,
        rx, y + 54, { width: colW - 20 }
      );
      y += boxH + 14;

      // 2-Column Parcel Details & Payment Summary
      const boxH2 = 104;
      doc.roundedRect(margin, y, colW, boxH2, 6).fillAndStroke("#F8FCFA", "#DCEEE4");
      doc.roundedRect(margin + colW + 12, y, colW, boxH2, 6).fillAndStroke("#F8FCFA", "#DCEEE4");

      doc.fillColor(brandGreen).fontSize(8.5).text("PARCEL & DISPATCH DETAILS", margin + 10, y + 8, { width: colW - 20 });
      doc.fillColor(brandDark).fontSize(10).text(o.packageName || "Standard Parcel", margin + 10, y + 22, { width: colW - 20 });
      doc.fillColor(muted).fontSize(8.5).text(
        o.packageDescription || "Standard delivery item",
        margin + 10, y + 38, { width: colW - 20 }
      );
      doc.text(
        `Qty: ${Number(o.packageQuantity || 1)}  |  Weight: ${Number(o.packageWeight || 0)} kg  |  Speed: ${o.serviceSpeed || "STANDARD"}`,
        margin + 10, y + 60, { width: colW - 20 }
      );
      if (o.riderName) {
        doc.fillColor(brandDark).text(`Assigned Rider: ${o.riderName} (${o.riderPhone || "-"})`, margin + 10, y + 76, { width: colW - 20 });
      }

      doc.fillColor(brandGreen).fontSize(8.5).text("DELIVERY CHARGES & PAYMENT", rx, y + 8, { width: colW - 20 });
      doc.fillColor(brandDark).fontSize(14).text(formatMoney(o.deliveryFee), rx, y + 24, { width: colW - 20 });
      const isPaid = String(o.paymentStatus || "").toUpperCase() === "PAID";
      doc.fillColor(isPaid ? brandGreen : "#B45309").fontSize(9).text(
        `Payment Status: ${isPaid ? "PAID (CONFIRMED)" : `${o.paymentStatus || "UNPAID"} — NOT A PAYMENT RECEIPT`}`,
        rx, y + 46, { width: colW - 20 }
      );
      doc.fillColor(muted).text(`Payment Method: ${o.paymentMethod || "WALLET"}`, rx, y + 60, { width: colW - 20 });
      doc.text(`Receipt #: ${buildReceiptNumber(o)}  |  ${ctx.classification}`, rx, y + 74, { width: colW - 20 });
      y += boxH2 + 16;

      if (isWaybill) {
        doc.roundedRect(margin, y, contentW, 74, 6).fillAndStroke("#FFFFFF", "#BFE3D0");
        doc.fillColor(brandGreen).fontSize(8.5).text("WAYBILL RECEIVER SIGN-OFF / PROOF OF DELIVERY", margin + 12, y + 8);
        doc.moveTo(margin + 12, y + 52).lineTo(margin + contentW / 2 - 12, y + 52).strokeColor("#7CA895").stroke();
        doc.moveTo(margin + contentW / 2 + 12, y + 52).lineTo(pageWidth - margin - 12, y + 52).stroke();
        doc.fillColor(muted).fontSize(8).text("Receiver Full Name & Signature", margin + 12, y + 56);
        doc.text("Date, Time & Delivery OTP", margin + contentW / 2 + 12, y + 56);
        y += 88;
      }

      // Footer with Real Scannable Tracking QR Code
      doc.moveTo(margin, y).lineTo(pageWidth - margin, y).dash(3, { space: 3 }).strokeColor("#B5D6C5").stroke().undash();
      y += 14;
      const qrSize = 96;
      drawQrOnPdf(doc, ctx.trackingUrl, pageWidth - margin - qrSize, y, qrSize);
      doc.fillColor(brandGreen).fontSize(10).text("Track Your Delivery Online", margin, y + 6, { width: contentW - qrSize - 16 });
      doc.fillColor(brandDark).fontSize(8.5).text(ctx.trackingUrl, margin, y + 22, { width: contentW - qrSize - 16 });
      doc.fillColor(muted).fontSize(8).text(
        "Scan the QR code to verify this ServicePay delivery in real time.\nThis document is computer-generated and does not alter wallet balances.",
        margin, y + 40, { width: contentW - qrSize - 16 }
      );
      doc.fillColor(brandDark).fontSize(8).text(
        `Issued: ${ctx.issuedAt}  •  Website: ${SERVICEPAY_WEBSITE}  •  Support: ${SERVICEPAY_SUPPORT_PHONE}`,
        margin, y + 76, { width: contentW - qrSize - 16 }
      );
      drawProhibitedItemsDisclaimerPdf(doc, {
        x: margin,
        y: y + qrSize + 10,
        width: contentW,
        thermal: false,
      });
    }

    doc.end();
  });
}

async function renderDeliveryDocumentHtml(order, { docType = "RECEIPT", format = "a4", autoPrint = false } = {}) {
  const type = normalizeDocType(docType);
  const fmt = normalizeFormat(format);
  const ctx = await resolveDocumentContext(order);
  const o = ctx.order;
  const isWaybill = type === "WAYBILL";
  const title = isWaybill ? "SERVICEPAY DELIVERY WAYBILL" : "SERVICEPAY DELIVERY RECEIPT";
  const qrDataUrl = generateQrSvgDataUrl(ctx.trackingUrl);
  const logoDataUrl = getLogoBase64();
  const isThermal = fmt === "80mm" || fmt === "58mm";
  const pageCss = fmt === "58mm" ? "@page { size: 58mm auto; margin: 2mm; }" : fmt === "80mm" ? "@page { size: 80mm auto; margin: 3mm; }" : "@page { size: A4; margin: 12mm; }";
  const maxWidth = fmt === "58mm" ? "54mm" : fmt === "80mm" ? "74mm" : "740px";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${escapeHtml(title)} - ${escapeHtml(o.trackingNumber)}</title>
<style>
  ${pageCss}
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #073B2A; margin: ${isThermal ? "4px" : "20px"}; background: ${isThermal ? "#FFFFFF" : "#F3FAF6"}; font-size: ${fmt === "58mm" ? "10.5px" : fmt === "80mm" ? "12px" : "13.5px"}; }
  .card { max-width: ${maxWidth}; margin: 0 auto; background: #FFFFFF; border: ${isThermal ? "none" : "1px solid #CBE7D8"}; border-radius: ${isThermal ? "0" : "12px"}; padding: ${isThermal ? "6px" : "24px"}; }
  .header { display: flex; ${isThermal ? "flex-direction: column; text-align: center;" : "justify-content: space-between; align-items: center;"} border-bottom: 2px solid #0B6E4F; padding-bottom: 12px; margin-bottom: 12px; gap: 8px; }
  .logo { height: ${isThermal ? "36px" : "48px"}; width: auto; object-fit: contain; }
  .brand { font-size: ${isThermal ? "14px" : "19px"}; font-weight: 800; color: #0B6E4F; }
  .badge { display: inline-block; background: #E6F7EF; color: #0B6E4F; padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 700; }
  .office-bar { background: #EBF7F1; border: 1px solid #BFE3D0; border-radius: 8px; padding: 10px 12px; margin-bottom: 14px; line-height: 1.45; }
  .grid { display: grid; grid-template-columns: ${isThermal ? "1fr" : "1fr 1fr"}; gap: ${isThermal ? "8px" : "14px"}; margin-bottom: 14px; }
  .box { background: #F8FCFA; border: 1px solid #DCEEE4; border-radius: 8px; padding: ${isThermal ? "8px" : "12px"}; }
  .label { font-size: 10px; text-transform: uppercase; color: #547065; font-weight: 700; letter-spacing: 0.4px; }
  .val { font-size: ${isThermal ? "12px" : "14px"}; font-weight: 700; margin-top: 3px; }
  .footer { display: flex; ${isThermal ? "flex-direction: column; text-align: center;" : "justify-content: space-between;"} align-items: center; border-top: 1px dashed #B5D6C5; padding-top: 12px; margin-top: 12px; gap: 10px; }
  .toolbar { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
  .btn { background: #0B6E4F; color: #fff; border: none; padding: 8px 16px; border-radius: 6px; cursor: pointer; font-weight: 700; font-size: 13px; }
  @media print { body { background: #fff; margin: 0; } .card { border: none; padding: ${isThermal ? "2px" : "0"}; } .no-print { display: none !important; } }
</style>
</head>
<body>
<div class="card">
  <div class="header">
    <div style="display:flex;${isThermal ? "flex-direction:column;" : ""}align-items:center;gap:10px;">
      ${logoDataUrl ? `<img class="logo" src="${logoDataUrl}" alt="ServicePay Logo"/>` : ""}
      <div>
        <div class="brand">${escapeHtml(title)}</div>
        <div style="font-size:11.5px;color:#4D6B60;">Receipt #: <strong>${escapeHtml(buildReceiptNumber(o))}</strong> | Tracking #: <strong>${escapeHtml(o.trackingNumber)}</strong> | Order Ref: <strong>${escapeHtml(ctx.orderReference)}</strong></div>
        <div style="font-size:11px;color:#0B6E4F;font-weight:700;">${escapeHtml(ctx.classification)} • ${escapeHtml(o.deliveryScope || "INTRASTATE")} • Status: ${escapeHtml(o.status || "PENDING")}</div>
      </div>
    </div>
    <span class="badge">${escapeHtml(o.status || "PENDING")} / ${escapeHtml(o.paymentStatus || "UNPAID")}</span>
  </div>
  <div class="office-bar">
    <div><strong>Issuing Office:</strong> ${escapeHtml(ctx.office.name)}${ctx.office.officeCode ? ` (${escapeHtml(ctx.office.officeCode)})` : ""}</div>
    <div><strong>Address:</strong> ${escapeHtml([ctx.office.address, ctx.office.lga, ctx.office.state].filter(Boolean).join(", "))}</div>
    <div><strong>Office Contact:</strong> ${escapeHtml(ctx.office.contactPhone)} &nbsp;|&nbsp; <strong>Delivery Manager:</strong> ${escapeHtml(ctx.manager.fullName)}${ctx.manager.managerCode ? ` (${escapeHtml(ctx.manager.managerCode)})` : ""}</div>
    <div><strong>Date &amp; Time:</strong> ${escapeHtml(ctx.issuedAt)}</div>
  </div>
  <div class="grid">
    <div class="box">
      <div class="label">Sender &amp; Pickup</div>
      <div class="val">${escapeHtml(o.senderName)}</div>
      <div>${escapeHtml(o.senderPhone)}</div>
      <div style="color:#4D6B60;margin-top:4px;">${escapeHtml(o.pickupAddress)} (${escapeHtml([o.pickupLga, o.pickupState].filter(Boolean).join(", "))})</div>
    </div>
    <div class="box">
      <div class="label">Receiver &amp; Delivery</div>
      <div class="val">${escapeHtml(o.receiverName)}</div>
      <div>${escapeHtml(o.receiverPhone)}</div>
      <div style="color:#4D6B60;margin-top:4px;">${escapeHtml(o.deliveryAddress)} (${escapeHtml([o.deliveryLga, o.deliveryState].filter(Boolean).join(", "))})</div>
    </div>
  </div>
  <div class="grid">
    <div class="box">
      <div class="label">Parcel Details</div>
      <div class="val">${escapeHtml(o.packageName || "Standard Parcel")}</div>
      <div>${escapeHtml(o.packageDescription || "Standard delivery item")}</div>
      <div style="color:#4D6B60;margin-top:4px;">Qty: ${Number(o.packageQuantity || 1)} | Weight: ${Number(o.packageWeight || 0)} kg | Speed: ${escapeHtml(o.serviceSpeed || "STANDARD")}</div>
      ${o.riderName ? `<div style="margin-top:4px;">Rider: ${escapeHtml(o.riderName)} (${escapeHtml(o.riderPhone || "")})</div>` : ""}
    </div>
    <div class="box">
      <div class="label">Delivery Charges &amp; Payment</div>
      <div class="val" style="color:#0B6E4F;">${escapeHtml(formatMoney(o.deliveryFee))}</div>
      <div>Status: <strong>${escapeHtml(o.paymentStatus || "UNPAID")}</strong></div>
      <div>Method: ${escapeHtml(o.paymentMethod || "WALLET")}</div>
      <div>Type: ${escapeHtml(ctx.classification)}</div>
    </div>
  </div>
  ${isWaybill ? `<div class="box" style="margin-bottom:12px;"><div class="label">Receiver Sign-off / Proof of Delivery</div><div style="height:36px;border-bottom:1px solid #8BB8A4;margin-top:8px;"></div><div style="font-size:10.5px;color:#547065;margin-top:4px;">Receiver Name, Signature &amp; Date/Time</div></div>` : ""}
  <div class="footer">
    <div>
      <div style="font-weight:700;color:#0B6E4F;">Track Online • ${escapeHtml(SERVICEPAY_WEBSITE)}</div>
      <div style="font-size:11px;color:#4D6B60;word-break:break-all;">${escapeHtml(ctx.trackingUrl)}</div>
      <div style="font-size:10.5px;color:#073B2A;margin-top:4px;"><strong>Customer Support:</strong> ${escapeHtml(SERVICEPAY_SUPPORT_PHONE)} &nbsp;|&nbsp; Issued: ${escapeHtml(ctx.issuedAt)}</div>
    </div>
    <img src="${qrDataUrl}" alt="Delivery Tracking QR Code" width="${isThermal ? "92" : "104"}" height="${isThermal ? "92" : "104"}"/>
  </div>
  ${renderProhibitedItemsDisclaimerHtml({ thermal: isThermal })}
  <div class="toolbar no-print">
    <button class="btn" onclick="window.print()">Print ${isWaybill ? "Waybill" : "Receipt"} (${escapeHtml(fmt.toUpperCase())})</button>
  </div>
</div>
${autoPrint ? `<script>window.addEventListener("load",function(){setTimeout(function(){window.print();},250);});</script>` : ""}
</body>
</html>`;
}

module.exports = {
  normalizeFormat,
  normalizeDocType,
  buildTrackingUrl,
  formatOrderClassification,
  encodeQrMatrix,
  generateQrSvgDataUrl,
  resolveDocumentContext,
  generateDeliveryDocumentPdf,
  renderDeliveryDocumentHtml,
};
