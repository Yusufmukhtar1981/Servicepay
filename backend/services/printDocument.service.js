"use strict";
// Universal delivery printing: one black-and-white renderer for receipts, waybills,
// parcel labels and tracking barcodes. Read-only: it never changes a delivery or wallet.
const fs = require("fs");
const path = require("path");
const PDFDocument = require("pdfkit");
const { encodeQrMatrix, resolveDocumentContext } = require("./deliveryDocument.service");

const ASSETS_DIR = path.join(__dirname, "..", "assets");
const LOGO_PATH = path.join(ASSETS_DIR, "print-logo.png");
const FONT_PATH = path.join(ASSETS_DIR, "DejaVuSans.ttf");
const SUPPORT_PHONE = "09136151515";
const WEBSITE = "www.servicepay.ng";
// Public status page that resolves local, office, interstate and partner tracking numbers.
const trackingUrl = (trackingNumber) => `https://api.servicepay.ng/track?code=${encodeURIComponent(String(trackingNumber || ""))}`;
const MM = 72 / 25.4;

const DOC_TYPES = ["receipt", "waybill", "label", "barcode"];
const LABEL_SIZES = ["100x150", "100x100", "80x50"];
// width/height in millimetres. height null = continuous roll, cut to content.
const SIZES = {
  a4: { w: 210, h: 297 },
  "80mm": { w: 80, h: null, printable: 72 },
  "58mm": { w: 58, h: null, printable: 48 },
  "100x150": { w: 100, h: 150 },
  "100x100": { w: 100, h: 100 },
  "80x50": { w: 80, h: 50 },
};

const CODE128 = [
  "212222","222122","222221","121223","121322","131222","122213","122312","132212","221213",
  "221312","231212","112232","122132","122231","113222","123122","123221","223211","221132",
  "221231","213212","223112","312131","311222","321122","321221","312212","322112","322211",
  "212123","212321","232121","111323","131123","131321","112313","132113","132311","211313",
  "231113","231311","112133","112331","132131","113123","113321","133121","313121","211331",
  "231131","213113","213311","213131","311123","311321","331121","312113","312311","332111",
  "314111","221411","431111","111224","111422","121124","121421","141122","141221","112214",
  "112412","122114","122411","142112","142211","241211","221114","413111","241112","134111",
  "111242","121142","121241","114212","124112","124211","411212","421112","421211","212141",
  "214121","412121","111143","111341","131141","114113","114311","411113","411311","113141",
  "114131","311141","411131","211412","211214","211232","2331112",
];

/** Code 128 (set B) as alternating bar/space module widths. */
function code128Widths(text) {
  const clean = String(text || "").replace(/[^\x20-\x7e]/g, "").slice(0, 40);
  const values = [104, ...Array.from(clean, (c) => c.charCodeAt(0) - 32)];
  const check = values.reduce((sum, v, i) => sum + v * (i || 1), 0) % 103;
  return [...values, check, 106].map((v) => CODE128[v]).join("").split("").map(Number);
}

function normalizeType(raw) {
  const t = String(raw || "receipt").trim().toLowerCase();
  return DOC_TYPES.includes(t) ? t : "receipt";
}

function normalizeSize(raw) {
  const s = String(raw || "a4").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(SIZES, s) ? s : "a4";
}

const money = (v) => `NGN ${Number(v || 0).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dateTime = (v) => `${new Date(v || Date.now()).toLocaleString("en-GB", { timeZone: "Africa/Lagos", hour12: false, day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })} WAT`;
const join = (...parts) => parts.filter(Boolean).join(", ");

async function recordFromDelivery(order) {
  const ctx = await resolveDocumentContext(order);
  const o = ctx.order;
  // Branch counter bookings print the booking branch, not a guessed delivery office.
  const branch = o.counter?.branch;
  return {
    trackingNumber: o.trackingNumber || String(o._id),
    trackingUrl: trackingUrl(o.trackingNumber),
    officeName: branch?.name || ctx.office.name,
    officeAddress: branch ? String(branch.address || "") : join(ctx.office.address, ctx.office.lga, ctx.office.state),
    officePhone: !branch && /\d{7}/.test(ctx.office.contactPhone || "") ? ctx.office.contactPhone : "",
    sender: { name: o.senderName, phone: o.senderPhone, address: join(o.pickupAddress, o.pickupLga, o.pickupState), area: join(o.pickupLga, o.pickupState) },
    receiver: { name: o.receiverName, phone: o.receiverPhone, address: join(o.deliveryAddress, o.deliveryLga, o.deliveryState), area: join(o.deliveryLga, o.deliveryState) },
    parcel: { description: join(o.packageName, o.packageDescription) || "Parcel", quantity: Number(o.packageQuantity || 1), weightKg: Number(o.packageWeight || 0) },
    fee: Number(o.deliveryFee || 0),
    paymentStatus: o.paymentStatus || "UNPAID",
    paymentMethod: o.paymentMethod || "",
    status: o.status || "PENDING",
    createdAt: o.createdAt,
  };
}

/** Interstate shipments, including office and branch counter registrations. */
function recordFromInterstate(s, originBranch) {
  const party = (p = {}) => ({ name: p.name, phone: p.phone, address: join(p.address, p.lga, p.state), area: join(p.lga, p.state) });
  return {
    trackingNumber: s.trackingNumber || String(s._id),
    trackingUrl: trackingUrl(s.trackingNumber),
    officeName: s.counter?.branch?.name || s.officeName || originBranch?.name || "ServicePay Interstate Logistics",
    officeAddress: s.counter?.branch?.address || join(originBranch?.address, originBranch?.lga, originBranch?.state),
    officePhone: "",
    sender: party(s.sender),
    receiver: party(s.receiver),
    parcel: { description: s.parcel?.description || "Parcel", quantity: Number(s.parcel?.quantity || 1), weightKg: Number(s.verifiedWeightKg || s.parcel?.weightKg || 0) },
    fee: Number(s.quote?.total || 0),
    paymentStatus: s.paymentStatus || "UNPAID",
    paymentMethod: s.counter?.payment?.method || "",
    status: String(s.status || "PENDING").replace(/_/g, " "),
    createdAt: s.createdAt,
  };
}

function recordFromPartnerOrder(o, partner) {
  return {
    trackingNumber: o.trackingNumber || String(o._id),
    trackingUrl: trackingUrl(o.trackingNumber),
    officeName: partner.companyName,
    officeAddress: join(o.branchSnapshot?.branchName, o.branchSnapshot?.branchAddress || partner.officeAddress),
    officePhone: partner.supportPhone || partner.ownerPhone || "",
    partnerLine: "ServicePay Logistics Partner",
    sender: { name: o.senderName, phone: o.senderPhone, address: join(o.senderAddress, o.pickupState), area: join(o.pickupState) },
    receiver: { name: o.receiverName, phone: o.receiverPhone, address: join(o.receiverAddress, o.destinationState), area: join(o.destinationState) },
    parcel: { description: o.packageDescription || "Parcel", quantity: Number(o.packageQuantity || 1), weightKg: Number(o.packageWeightKg || 0) },
    fee: Number(o.totalAmount ?? o.deliveryPrice ?? 0),
    paymentStatus: o.paymentStatus || "UNPAID",
    paymentMethod: o.paymentMethod || "",
    status: o.status || "PENDING",
    createdAt: o.createdAt,
  };
}

const TEST_RECORD = {
  trackingNumber: "SPD-TEST-000000",
  trackingUrl: "https://servicepay.ng",
  officeName: "PRINTER TEST PAGE",
  officeAddress: "Sample data only - not a delivery",
  officePhone: "",
  sender: { name: "Sample Sender", phone: "08000000000", address: "1 Sample Street, Kano Municipal, Kano", area: "Kano Municipal, Kano" },
  receiver: { name: "Sample Receiver", phone: "08000000001", address: "2 Sample Road, Ikeja, Lagos", area: "Ikeja, Lagos" },
  parcel: { description: "Test parcel", quantity: 1, weightKg: 1 },
  fee: 0,
  paymentStatus: "TEST",
  paymentMethod: "NONE",
  status: "TEST",
  createdAt: new Date("2026-01-01T12:00:00Z"),
};

function drawQr(doc, text, x, y, size) {
  const mat = encodeQrMatrix(text);
  const cell = size / (mat.length + 4);
  doc.save().rect(x, y, size, size).fill("#FFFFFF").fillColor("#000000");
  for (let r = 0; r < mat.length; r++) {
    for (let c = 0; c < mat.length; c++) {
      if (mat[r][c]) doc.rect(x + (c + 2) * cell, y + (r + 2) * cell, cell, cell).fill();
    }
  }
  doc.restore();
}

function drawBarcode(doc, text, x, y, width, height) {
  const widths = code128Widths(text);
  const total = widths.reduce((a, b) => a + b, 0);
  const module = width / (total + 20); // 10-module quiet zone each side
  let cursor = x + module * 10;
  doc.save().fillColor("#000000");
  widths.forEach((w, i) => {
    if (i % 2 === 0) doc.rect(cursor, y, w * module, height).fill();
    cursor += w * module;
  });
  doc.restore();
}

function layout(doc, rec, type, size, pageW, pageH, margin) {
  const width = pageW - margin * 2;
  const roll = SIZES[size].h === null;
  const base = size === "58mm" ? 7 : size === "80mm" ? 8.2 : size === "a4" ? 10.5 : size === "80x50" ? 6.5 : 9;
  let y = margin;
  const text = (value, fontSize = base, options = {}) => {
    doc.fillColor("#000000").fontSize(fontSize).text(String(value || "-"), margin, y, { width, lineBreak: true, ...options });
    y = doc.y + 1;
  };
  const center = (value, fontSize) => text(value, fontSize, { align: "center" });
  const rule = () => {
    y += 2;
    doc.moveTo(margin, y).lineTo(margin + width, y).lineWidth(0.8).strokeColor("#000000").stroke();
    y += 4;
  };
  const logo = (side) => {
    if (!fs.existsSync(LOGO_PATH)) return;
    doc.image(LOGO_PATH, margin + (width - side) / 2, y, { fit: [side, side] });
    y += side + 2;
  };
  const barcode = (height) => {
    drawBarcode(doc, rec.trackingNumber, margin, y, Math.min(width, 300), height);
    y += height + 2;
    center(rec.trackingNumber, base);
  };
  const party = (label, p, withAddress = true) => {
    text(label, base - 1);
    text(`${p.name || "-"}  ${p.phone || ""}`, base + 0.5);
    if (withAddress) text(p.address, base);
  };

  if (type === "barcode") {
    if (size === "80x50") {
      // Too short to stack: QR on the left, linear barcode and number beside it.
      center("ServicePay", base + 1);
      const side = pageH - y - margin - 2;
      drawQr(doc, rec.trackingUrl, margin, y, side);
      const x = margin + side + 4;
      const w = pageW - margin - x;
      drawBarcode(doc, rec.trackingNumber, x, y + 6, w, side - 30);
      doc.fillColor("#000000").fontSize(base - 1).text(rec.trackingNumber, x, y + side - 20, { width: w, align: "center", height: 18 });
      return y + side;
    }
    center("ServicePay", base + 2);
    barcode(size === "58mm" ? 48 : 70);
    const side = size === "a4" ? 130 : size === "58mm" ? 84 : 100;
    drawQr(doc, rec.trackingUrl, margin + (width - side) / 2, y + 4, side);
    y += side + 8;
    return y;
  }

  if (type === "label") {
    const compact = size === "80x50" || size === "58mm";
    if (compact) {
      text(`TO: ${rec.receiver.name}  ${rec.receiver.phone}`, base + 1, { height: (base + 1) * 2.6, ellipsis: true });
      text(rec.receiver.address, base, { height: base * 2.6, ellipsis: true });
      text(`FROM: ${rec.sender.name} - ${rec.sender.area}`, base - 0.5, { height: base * 1.4, ellipsis: true });
      barcode(size === "80x50" ? 34 : 40);
      return y;
    }
    logo(44);
    center(rec.officeName, base + 1);
    rule();
    text("DELIVER TO", base);
    text(rec.receiver.name, base + 6, { height: (base + 6) * 2.6, ellipsis: true });
    text(rec.receiver.phone, base + 4);
    text(rec.receiver.address, base + 2, { height: (base + 2) * 4, ellipsis: true });
    rule();
    text(`FROM: ${rec.sender.name}  ${rec.sender.phone}`, base);
    text(rec.sender.area, base);
    text(`Parcel: ${rec.parcel.description} | Qty ${rec.parcel.quantity}${rec.parcel.weightKg ? ` | ${rec.parcel.weightKg} kg` : ""}`, base, { height: base * 2.6, ellipsis: true });
    rule();
    barcode(size === "100x100" ? 42 : 60);
    if (size !== "100x100") {
      const qr = 70;
      drawQr(doc, rec.trackingUrl, margin + (width - qr) / 2, y, qr);
      y += qr + 2;
    }
    center(`Support ${SUPPORT_PHONE} | ${WEBSITE}`, base - 1);
    return y;
  }

  const isWaybill = type === "waybill";
  logo(size === "a4" ? 70 : size === "80mm" ? 44 : 34);
  center(`SERVICEPAY DELIVERY ${isWaybill ? "WAYBILL" : "RECEIPT"}`, base + 2);
  center(rec.officeName, base + 1);
  if (rec.partnerLine) center(rec.partnerLine, base - 1);
  if (rec.officeAddress) center(rec.officeAddress, base - 0.5);
  if (rec.officePhone) center(`Tel: ${rec.officePhone}`, base - 0.5);
  rule();
  text(`Tracking: ${rec.trackingNumber}`, base + 1.5);
  text(`Date: ${dateTime(rec.createdAt)}`);
  text(`Delivery status: ${rec.status}`);
  rule();
  party("SENDER", rec.sender);
  y += 3;
  party("RECEIVER", rec.receiver);
  rule();
  text(`Pickup: ${rec.sender.area}`);
  text(`Destination: ${rec.receiver.area}`);
  text(`Parcel: ${rec.parcel.description}`);
  text(`Quantity: ${rec.parcel.quantity}${rec.parcel.weightKg ? `   Weight: ${rec.parcel.weightKg} kg` : ""}`);
  rule();
  text(`Delivery charge: ${money(rec.fee)}`, base + 1.5);
  text(`Payment status: ${rec.paymentStatus}${rec.paymentMethod ? ` (${rec.paymentMethod})` : ""}`);
  if (!/^(PAID|COD_COLLECTED)$/i.test(rec.paymentStatus)) text("Not proof of payment.", base - 0.5);
  if (isWaybill) {
    rule();
    y += base * 3;
    doc.moveTo(margin, y).lineTo(margin + width, y).stroke();
    y += 2;
    text("Receiver name, signature, date and time", base - 1);
  }
  rule();
  const qr = size === "a4" ? 96 : size === "58mm" ? 72 : 88;
  if (!roll && y + qr + 120 > pageH - margin) { doc.addPage(); y = margin; }
  drawQr(doc, rec.trackingUrl, margin + (width - qr) / 2, y, qr);
  y += qr + 3;
  barcode(34);
  center("Scan to track your delivery", base - 0.5);
  center(`Customer support: ${SUPPORT_PHONE}`, base);
  center(`Website: ${WEBSITE}`, base);
  return y;
}

function render(rec, type, size, pageW, pageH, margin, copies = 1) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [pageW, pageH], margins: { top: margin, left: margin, right: margin, bottom: 0 }, info: { Title: `ServicePay ${type} ${rec.trackingNumber}` } });
    const chunks = [];
    let endY = 0;
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve({ buffer: Buffer.concat(chunks), endY }));
    doc.on("error", reject);
    if (fs.existsSync(FONT_PATH)) doc.font(FONT_PATH);
    endY = layout(doc, rec, type, size, pageW, pageH, margin);
    for (let copy = 1; copy < copies; copy++) {
      doc.addPage();
      layout(doc, rec, type, size, pageW, pageH, margin);
    }
    doc.end();
  });
}

async function renderPrintDocument(rec, { type, size, copies } = {}) {
  const n = Math.min(10, Math.max(1, Math.trunc(Number(copies)) || 1));
  const t = normalizeType(type);
  const s = normalizeSize(size);
  if (LABEL_SIZES.includes(s) && (t === "receipt" || t === "waybill")) {
    throw Object.assign(new Error("Receipts and waybills print on A4, 80mm or 58mm paper."), { status: 400 });
  }
  const spec = SIZES[s];
  const pageW = spec.w * MM;
  // Roll paper: draw inside the printable width, centred on the paper.
  const margin = spec.h === null ? ((spec.w - spec.printable) / 2) * MM : s === "a4" ? 40 : s === "80x50" ? 6 : 12;
  if (spec.h !== null) return (await render(rec, t, s, pageW, spec.h * MM, margin, n)).buffer;
  const measured = await render(rec, t, s, pageW, 3000, margin);
  return (await render(rec, t, s, pageW, Math.ceil(measured.endY + margin + 4), margin, n)).buffer;
}

module.exports = { DOC_TYPES, SIZES, LABEL_SIZES, TEST_RECORD, code128Widths, normalizeType, normalizeSize, recordFromDelivery, recordFromPartnerOrder, renderPrintDocument, recordFromInterstate, trackingUrl };
