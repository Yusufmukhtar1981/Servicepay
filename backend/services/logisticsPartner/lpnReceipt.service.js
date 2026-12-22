const fs = require("fs");
const path = require("path");
const PDFDocument = require("pdfkit");
const deliveryDoc = require("../deliveryDocument.service");

const ASSETS_DIR = path.join(__dirname, "..", "..", "assets");
const LOGO_PATH = path.join(ASSETS_DIR, "branch-counter-logo.png");
const FONT_PATH = path.join(ASSETS_DIR, "DejaVuSans.ttf");

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function money(v) {
  return `NGN ${Number(v || 0).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function buildPublicTrackUrl(trackingNumber) {
  return `https://api.servicepay.ng/track?code=${encodeURIComponent(String(trackingNumber || ""))}`;
}

function resolveDocumentTitle(paymentStatus) {
  return ["PAID", "COD_COLLECTED"].includes(String(paymentStatus || "").toUpperCase())
    ? "DELIVERY PAYMENT RECEIPT"
    : "ORDER CONFIRMATION / INVOICE (UNPAID)";
}

function buildQrSvg(text, size = 120) {
  if (typeof deliveryDoc.buildQrSvgDataUrl === "function") {
    return deliveryDoc.buildQrSvgDataUrl(text, size);
  }
  return "";
}

function buildCoBrandedReceiptHtml({ partner, order, receipt, format = "a4" }) {
  const fmt = ["58mm", "80mm"].includes(String(format).toLowerCase()) ? String(format).toLowerCase() : "a4";
  const maxWidth = fmt === "58mm" ? "220px" : fmt === "80mm" ? "305px" : "740px";
  const title = resolveDocumentTitle(order.paymentStatus);
  const trackUrl = buildPublicTrackUrl(order.trackingNumber);
  const qrDataUrl = buildQrSvg(trackUrl, fmt === "a4" ? 130 : 96);
  const spLogo = fs.existsSync(LOGO_PATH) ? `data:image/png;base64,${fs.readFileSync(LOGO_PATH).toString("base64")}` : "";
  const createdStr = new Date(order.createdAt || Date.now()).toLocaleString("en-NG", { timeZone: "Africa/Lagos" }) + " WAT";
  const waText = encodeURIComponent(
    `${partner.companyName} (${title})\nReceipt: ${receipt.receiptNumber}\nTracking: ${order.trackingNumber}\nStatus: ${order.status}\nAmount: ${money(order.totalAmount)} (${order.paymentStatus})\nTrack: ${trackUrl}\nPowered by ServicePay Technology`
  );

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(partner.companyName)} — ${escapeHtml(receipt.receiptNumber)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:#f4f7f5; color:#102a1f; margin:0; padding:16px; }
  .sheet { max-width:${maxWidth}; margin:0 auto; background:#fff; border:1px solid #d7e6de; border-radius:10px; padding:${fmt === "a4" ? "24px" : "12px"}; box-shadow:0 2px 10px rgba(0,0,0,.05); }
  .brand-row { display:flex; justify-content:space-between; align-items:center; border-bottom:2px solid #0b6e4f; padding-bottom:10px; margin-bottom:12px; gap:8px; }
  .logo { height:${fmt === "a4" ? "38px" : "24px"}; object-fit:contain; }
  .badge { background:#0b6e4f; color:#fff; padding:4px 8px; border-radius:6px; font-size:${fmt === "a4" ? "12px" : "10px"}; font-weight:700; display:inline-block; }
  .unpaid { background:#b45309; }
  h1 { margin:4px 0 2px; font-size:${fmt === "a4" ? "18px" : "13px"}; color:#073b2a; }
  .muted { color:#4a6357; font-size:${fmt === "a4" ? "12px" : "10px"}; }
  table { width:100%; border-collapse:collapse; margin:10px 0; font-size:${fmt === "a4" ? "13px" : "10.5px"}; }
  td, th { padding:5px 4px; border-bottom:1px solid #e7efe9; text-align:left; vertical-align:top; }
  .num { text-align:right; font-variant-numeric:tabular-nums; }
  .total { font-weight:800; font-size:${fmt === "a4" ? "15px" : "12px"}; color:#073b2a; }
  .qr-box { text-align:center; margin-top:12px; padding-top:10px; border-top:1px dashed #b9d4c6; }
  .actions { max-width:${maxWidth}; margin:12px auto 0; display:flex; flex-wrap:wrap; gap:8px; justify-content:center; }
  .btn { background:#0b6e4f; color:#fff; border:none; border-radius:6px; padding:8px 12px; font-size:12px; cursor:pointer; text-decoration:none; font-weight:600; }
  .btn-alt { background:#1f4f3c; }
  @media print { .actions { display:none !important; } body { background:#fff; padding:0; } .sheet { border:none; box-shadow:none; } }
</style>
</head>
<body>
  <div class="sheet" id="receipt-sheet">
    <div class="brand-row">
      <div>
        ${partner.companyLogoUrl ? `<img class="logo" src="${escapeHtml(partner.companyLogoUrl)}" alt="Partner Logo" />` : ""}
        <h1>${escapeHtml(partner.companyName)}</h1>
        <div class="muted">ServicePay Logistics Partner Network • Partner ID: ${escapeHtml(partner.partnerId)}</div>
        <div class="muted">${escapeHtml(order.branchSnapshot?.branchName || "Main Office")} • ${escapeHtml(order.branchSnapshot?.branchAddress || partner.officeAddress)}</div>
        <div class="muted">Branch Manager: ${escapeHtml(order.branchSnapshot?.branchManagerName || partner.ownerFullName)} • Support: ${escapeHtml(partner.supportPhone || partner.ownerPhone)}</div>
      </div>
      ${spLogo ? `<img class="logo" src="${spLogo}" alt="ServicePay" />` : ""}
    </div>

    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
      <span class="badge ${["PAID", "COD_COLLECTED"].includes(order.paymentStatus) ? "" : "unpaid"}">${escapeHtml(title)}</span>
      <span class="muted">Receipt: <strong>${escapeHtml(receipt.receiptNumber)}</strong> • Date: ${escapeHtml(createdStr)}</span>
    </div>

    <table>
      <tr><th>Tracking Number</th><td><strong>${escapeHtml(order.trackingNumber)}</strong></td></tr>
      <tr><th>Delivery Status</th><td>${escapeHtml(order.status)} (${escapeHtml(order.deliveryType)})</td></tr>
      <tr><th>Sender</th><td>${escapeHtml(order.senderName)} (${escapeHtml(order.senderPhone)}) — ${escapeHtml(order.senderAddress)}, ${escapeHtml(order.pickupState)}</td></tr>
      <tr><th>Receiver</th><td>${escapeHtml(order.receiverName)} (${escapeHtml(order.receiverPhone)}) — ${escapeHtml(order.receiverAddress)}, ${escapeHtml(order.destinationState)}</td></tr>
      <tr><th>Package</th><td>${escapeHtml(order.packageDescription)} (${escapeHtml(order.packageCategory)}, ${order.packageWeightKg || 1}kg × ${order.packageQuantity || 1})</td></tr>
    </table>

    <table>
      <tr><td>Delivery Fee</td><td class="num">${money(order.deliveryPrice)}</td></tr>
      <tr><td>Discount</td><td class="num">- ${money(order.discount)}</td></tr>
      <tr><td>Additional Charges</td><td class="num">${money(order.additionalCharges)}</td></tr>
      <tr class="total"><td>Total Amount</td><td class="num">${money(order.totalAmount)}</td></tr>
      <tr><td>Payment Method / Status</td><td class="num">${escapeHtml(order.paymentMethod)} • <strong>${escapeHtml(order.paymentStatus)}</strong></td></tr>
      ${order.codAmount > 0 ? `<tr><td>Cash on Delivery (COD)</td><td class="num">${money(order.codAmount)}</td></tr>` : ""}
    </table>

    <div class="qr-box">
      ${qrDataUrl ? `<img src="${qrDataUrl}" alt="Tracking QR" style="width:${fmt === "a4" ? "120px" : "88px"};height:auto;" />` : ""}
      <div class="muted">Track online: ${escapeHtml(trackUrl)}</div>
      <div class="muted" style="margin-top:6px;">Delivery service provided independently by <strong>${escapeHtml(partner.companyName)}</strong>.</div>
      <div class="muted"><strong>Powered by ServicePay Technology</strong></div>
    </div>
  </div>

  <div class="actions">
    <button class="btn" onclick="window.print()">Print Receipt</button>
    <a class="btn btn-alt" href="?format=a4">A4</a>
    <a class="btn btn-alt" href="?format=80mm">80mm Thermal</a>
    <a class="btn btn-alt" href="?format=58mm">58mm Thermal</a>
    <a class="btn" target="_blank" rel="noopener" href="https://wa.me/?text=${waText}">Share WhatsApp</a>
    <a class="btn btn-alt" href="mailto:?subject=${encodeURIComponent(partner.companyName + " Receipt " + receipt.receiptNumber)}&body=${waText}">Share Email</a>
    <button class="btn btn-alt" onclick="navigator.clipboard&&navigator.clipboard.writeText('${escapeHtml(trackUrl)}').then(()=>alert('Tracking link copied'))">Copy Tracking Link</button>
  </div>
</body>
</html>`;
}

async function generateCoBrandedReceiptPdf({ partner, order, receipt, format = "a4" }) {
  const fmt = ["58mm", "80mm"].includes(String(format).toLowerCase()) ? String(format).toLowerCase() : "a4";
  const pageSize = fmt === "58mm" ? [164, 520] : fmt === "80mm" ? [226, 560] : "A4";
  const margin = fmt === "a4" ? 36 : 12;

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: pageSize, margin });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    if (fs.existsSync(FONT_PATH)) doc.font(FONT_PATH);

    const title = resolveDocumentTitle(order.paymentStatus);
    const trackUrl = buildPublicTrackUrl(order.trackingNumber);
    const small = fmt !== "a4";

    if (fs.existsSync(LOGO_PATH) && !small) {
      try { doc.image(LOGO_PATH, doc.page.width - 120, margin, { width: 80 }); } catch (_) {}
    }

    doc.fillColor("#073B2A").fontSize(small ? 11 : 16).text(partner.companyName || "Logistics Partner");
    doc.fillColor("#4A6357").fontSize(small ? 7 : 9)
      .text(`ServicePay Logistics Partner Network • Partner ID: ${partner.partnerId}`)
      .text(`${order.branchSnapshot?.branchName || "Main Office"} • ${order.branchSnapshot?.branchAddress || partner.officeAddress || ""}`)
      .text(`Manager: ${order.branchSnapshot?.branchManagerName || partner.ownerFullName || ""} • Support: ${partner.supportPhone || partner.ownerPhone || ""}`);

    doc.moveDown(0.5);
    doc.fillColor(["PAID", "COD_COLLECTED"].includes(order.paymentStatus) ? "#0B6E4F" : "#B45309")
      .fontSize(small ? 8.5 : 11)
      .text(title);
    doc.fillColor("#102A1F").fontSize(small ? 7.5 : 9.5)
      .text(`Receipt No: ${receipt.receiptNumber}`)
      .text(`Tracking No: ${order.trackingNumber}`)
      .text(`Order Date: ${new Date(order.createdAt || Date.now()).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })} WAT`)
      .text(`Delivery Status: ${order.status} (${order.deliveryType})`);

    doc.moveDown(0.4);
    doc.fontSize(small ? 7.5 : 9.5)
      .text(`Sender: ${order.senderName} (${order.senderPhone})`)
      .text(`Pickup: ${order.senderAddress}, ${order.pickupState}`)
      .text(`Receiver: ${order.receiverName} (${order.receiverPhone})`)
      .text(`Destination: ${order.receiverAddress}, ${order.destinationState}`)
      .text(`Package: ${order.packageDescription} (${order.packageWeightKg || 1}kg x ${order.packageQuantity || 1})`);

    doc.moveDown(0.4);
    doc.text(`Delivery Fee: ${money(order.deliveryPrice)}`)
      .text(`Discount: - ${money(order.discount)}`)
      .text(`Additional Charges: ${money(order.additionalCharges)}`);
    doc.fontSize(small ? 9 : 11).fillColor("#073B2A").text(`Total Amount: ${money(order.totalAmount)}`);
    doc.fontSize(small ? 7.5 : 9.5).fillColor("#102A1F")
      .text(`Payment: ${order.paymentMethod} • Status: ${order.paymentStatus}`);
    if (order.codAmount > 0) doc.text(`COD Amount: ${money(order.codAmount)}`);

    doc.moveDown(0.6);
    doc.fillColor("#4A6357").fontSize(small ? 6.8 : 8.5)
      .text(`Track Package: ${trackUrl}`)
      .text(`Independent delivery provider: ${partner.companyName}`)
      .text("Powered by ServicePay Technology");

    doc.end();
  });
}

function buildReceiptSvgImage({ partner, order, receipt }) {
  const title = resolveDocumentTitle(order.paymentStatus);
  const trackUrl = buildPublicTrackUrl(order.trackingNumber);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="680" height="440" viewBox="0 0 680 440">
  <rect width="680" height="440" rx="14" fill="#ffffff" stroke="#0B6E4F" stroke-width="3"/>
  <rect width="680" height="72" rx="12" fill="#073B2A"/>
  <text x="24" y="34" fill="#ffffff" font-family="sans-serif" font-size="20" font-weight="bold">${escapeHtml(partner.companyName)}</text>
  <text x="24" y="56" fill="#B7E4C7" font-family="sans-serif" font-size="12">ServicePay Logistics Partner Network • ID: ${escapeHtml(partner.partnerId)}</text>
  <text x="24" y="102" fill="#0B6E4F" font-family="sans-serif" font-size="14" font-weight="bold">${escapeHtml(title)}</text>
  <text x="24" y="128" fill="#102A1F" font-family="sans-serif" font-size="13">Receipt: ${escapeHtml(receipt.receiptNumber)}  |  Tracking: ${escapeHtml(order.trackingNumber)}</text>
  <text x="24" y="156" fill="#102A1F" font-family="sans-serif" font-size="13">Sender: ${escapeHtml(order.senderName)} (${escapeHtml(order.senderPhone)})</text>
  <text x="24" y="182" fill="#102A1F" font-family="sans-serif" font-size="13">Receiver: ${escapeHtml(order.receiverName)} (${escapeHtml(order.receiverPhone)})</text>
  <text x="24" y="208" fill="#102A1F" font-family="sans-serif" font-size="13">Package: ${escapeHtml(order.packageDescription)}</text>
  <text x="24" y="242" fill="#073B2A" font-family="sans-serif" font-size="17" font-weight="bold">Total: ${escapeHtml(money(order.totalAmount))} (${escapeHtml(order.paymentStatus)})</text>
  <text x="24" y="272" fill="#102A1F" font-family="sans-serif" font-size="13">Status: ${escapeHtml(order.status)}  |  Payment Method: ${escapeHtml(order.paymentMethod)}</text>
  <text x="24" y="320" fill="#4A6357" font-family="sans-serif" font-size="12">Track online: ${escapeHtml(trackUrl)}</text>
  <text x="24" y="352" fill="#4A6357" font-family="sans-serif" font-size="12">Independent delivery service provider: ${escapeHtml(partner.companyName)}</text>
  <text x="24" y="380" fill="#0B6E4F" font-family="sans-serif" font-size="13" font-weight="bold">Powered by ServicePay Technology</text>
</svg>`;
}

module.exports = {
  buildPublicTrackUrl,
  resolveDocumentTitle,
  buildCoBrandedReceiptHtml,
  generateCoBrandedReceiptPdf,
  buildReceiptSvgImage,
};
