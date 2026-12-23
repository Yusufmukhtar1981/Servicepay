const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const PDFDocument = require("pdfkit");
const deliveryDoc = require("../deliveryDocument.service");
const {
  renderProhibitedItemsDisclaimerHtml,
  drawProhibitedItemsDisclaimerPdf,
} = require("../prohibitedItemsCompliance.service");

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
  return `https://servicepay.ng/track?code=${encodeURIComponent(String(trackingNumber || ""))}`;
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

function buildCoBrandedReceiptHtml({ partner, order, receipt, format = "a4", copies = 1 }) {
  const fmt = ["58mm", "80mm"].includes(String(format).toLowerCase()) ? String(format).toLowerCase() : "a4";
  const maxWidth = fmt === "58mm" ? "58mm" : fmt === "80mm" ? "80mm" : "210mm";
  const screenWidth = fmt === "58mm" ? "230px" : fmt === "80mm" ? "315px" : "740px";
  const title = resolveDocumentTitle(order.paymentStatus);
  const trackUrl = buildPublicTrackUrl(order.trackingNumber);
  const qrDataUrl = buildQrSvg(trackUrl, fmt === "a4" ? 132 : 104);
  const spLogo = fs.existsSync(LOGO_PATH) ? `data:image/png;base64,${fs.readFileSync(LOGO_PATH).toString("base64")}` : "";
  const createdStr = new Date(order.createdAt || Date.now()).toLocaleString("en-NG", { timeZone: "Africa/Lagos" }) + " WAT";
  const waText = encodeURIComponent(
    `${partner.companyName} (${title})\nReceipt: ${receipt.receiptNumber}\nTracking: ${order.trackingNumber}\nStatus: ${order.status}\nAmount: ${money(order.totalAmount)} (${order.paymentStatus})\nTrack: ${trackUrl}\nPowered by ServicePay Technology`
  );
  const copyCount = Math.min(5, Math.max(1, Number(copies || 1)));

  const singleSheet = `
  <div class="sheet">
    <div class="brand-row">
      <div>
        ${partner.companyLogoUrl ? `<img class="logo" src="${escapeHtml(partner.companyLogoUrl)}" alt="Partner Logo" />` : ""}
        <h1>${escapeHtml(partner.companyName)}</h1>
        <div class="muted">ServicePay Logistics Partner Network • ID: ${escapeHtml(partner.partnerId)}</div>
        <div class="muted">${escapeHtml(order.branchSnapshot?.branchName || "Main Office")} • ${escapeHtml(order.branchSnapshot?.branchAddress || partner.officeAddress)}</div>
        <div class="muted">Manager: ${escapeHtml(order.branchSnapshot?.branchManagerName || partner.ownerFullName)} • Support: ${escapeHtml(partner.supportPhone || partner.ownerPhone)}</div>
      </div>
      ${spLogo ? `<img class="logo" src="${spLogo}" alt="ServicePay" />` : ""}
    </div>

    <div class="doc-title">${escapeHtml(title)}</div>
    <div class="muted">Receipt: <strong>${escapeHtml(receipt.receiptNumber)}</strong> • Date: ${escapeHtml(createdStr)}</div>

    <table>
      <tr><th>Tracking No</th><td><strong>${escapeHtml(order.trackingNumber)}</strong></td></tr>
      <tr><th>Delivery Status</th><td>${escapeHtml(order.status)} (${escapeHtml(order.deliveryType)})</td></tr>
      <tr><th>Sender</th><td>${escapeHtml(order.senderName)} (${escapeHtml(order.senderPhone)}) — ${escapeHtml(order.senderAddress)}, ${escapeHtml(order.pickupState)}</td></tr>
      <tr><th>Receiver</th><td>${escapeHtml(order.receiverName)} (${escapeHtml(order.receiverPhone)}) — ${escapeHtml(order.receiverAddress)}, ${escapeHtml(order.destinationState)}</td></tr>
      <tr><th>Package</th><td>${escapeHtml(order.packageDescription)} (${escapeHtml(order.packageCategory || "GENERAL")}, ${order.packageWeightKg || 1}kg x ${order.packageQuantity || 1})</td></tr>
    </table>

    <table>
      <tr><td>Delivery Fee</td><td class="num">${money(order.deliveryPrice)}</td></tr>
      <tr><td>Discount</td><td class="num">- ${money(order.discount)}</td></tr>
      <tr><td>Additional Charges</td><td class="num">${money(order.additionalCharges)}</td></tr>
      <tr class="total"><td>Total Amount</td><td class="num">${money(order.totalAmount)}</td></tr>
      <tr><td>Payment</td><td class="num">${escapeHtml(order.paymentMethod)} • <strong>${escapeHtml(order.paymentStatus)}</strong></td></tr>
      ${order.codAmount > 0 ? `<tr><td>Cash on Delivery</td><td class="num">${money(order.codAmount)}</td></tr>` : ""}
    </table>

    <div class="qr-box">
      ${qrDataUrl ? `<img src="${qrDataUrl}" alt="Tracking QR" style="width:${fmt === "a4" ? "122px" : "94px"};height:auto;" />` : ""}
      <div class="muted">Track: ${escapeHtml(trackUrl)}</div>
      <div class="muted" style="margin-top:4px;">Independent provider: <strong>${escapeHtml(partner.companyName)}</strong></div>
      <div class="muted"><strong>Powered by ServicePay Technology</strong></div>
    </div>
    ${renderProhibitedItemsDisclaimerHtml({ thermal: fmt !== "a4" })}
  </div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(partner.companyName)} — ${escapeHtml(receipt.receiptNumber)}</title>
<style>
  @page { size: ${fmt === "a4" ? "A4 portrait" : `${maxWidth} auto`}; margin: ${fmt === "a4" ? "10mm" : "2mm"}; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:#ffffff; color:#000000; margin:0; padding:${fmt === "a4" ? "14px" : "6px"}; }
  .sheet { max-width:${screenWidth}; margin:0 auto 14px; background:#ffffff; border:1px solid #000000; padding:${fmt === "a4" ? "20px" : "8px"}; page-break-after:always; }
  .sheet:last-of-type { page-break-after:auto; }
  .brand-row { display:flex; justify-content:space-between; align-items:flex-start; border-bottom:2px solid #000000; padding-bottom:8px; margin-bottom:8px; gap:6px; }
  .logo { height:${fmt === "a4" ? "34px" : "20px"}; object-fit:contain; filter:grayscale(100%) contrast(130%); }
  .doc-title { border:1.5px solid #000000; padding:4px 6px; font-size:${fmt === "a4" ? "12px" : "9.5px"}; font-weight:800; text-align:center; margin-bottom:6px; letter-spacing:.3px; }
  h1 { margin:2px 0; font-size:${fmt === "a4" ? "17px" : "12px"}; color:#000000; }
  .muted { color:#222222; font-size:${fmt === "a4" ? "11.5px" : "9px"}; line-height:1.35; }
  table { width:100%; border-collapse:collapse; margin:7px 0; font-size:${fmt === "a4" ? "12.5px" : "9.5px"}; }
  td, th { padding:4px 3px; border-bottom:1px solid #cccccc; text-align:left; vertical-align:top; word-break:break-word; }
  .num { text-align:right; font-variant-numeric:tabular-nums; }
  .total td { font-weight:800; font-size:${fmt === "a4" ? "14px" : "11px"}; border-top:1.5px solid #000000; border-bottom:1.5px solid #000000; }
  .qr-box { text-align:center; margin-top:10px; padding-top:8px; border-top:1px dashed #000000; }
  .actions { max-width:${screenWidth}; margin:10px auto 20px; display:flex; flex-wrap:wrap; gap:6px; justify-content:center; }
  .btn { background:#0B6E4F; color:#ffffff; border:none; border-radius:6px; padding:8px 11px; font-size:12px; cursor:pointer; text-decoration:none; font-weight:600; }
  .btn-alt { background:#073B2A; }
  @media print { .actions { display:none !important; } body { padding:0; } .sheet { border:none; max-width:${maxWidth}; margin:0; padding:${fmt === "a4" ? "6mm" : "1mm"}; } }
</style>
</head>
<body>
  ${Array.from({ length: copyCount }, () => singleSheet).join("")}
  <div class="actions">
    <button class="btn" onclick="window.print()">Print Receipt</button>
    <a class="btn btn-alt" href="?format=58mm">58mm Thermal</a>
    <a class="btn btn-alt" href="?format=80mm">80mm Thermal</a>
    <a class="btn btn-alt" href="?format=a4">A4</a>
    <a class="btn" target="_blank" rel="noopener" href="https://wa.me/?text=${waText}">Share via WhatsApp</a>
    <button class="btn btn-alt" onclick="nativeShare()">Share Receipt</button>
    <button class="btn btn-alt" onclick="navigator.clipboard&&navigator.clipboard.writeText('${escapeHtml(trackUrl)}').then(()=>alert('Tracking link copied'))">Copy Tracking Link</button>
  </div>
  <script>
    function nativeShare() {
      const text = decodeURIComponent('${waText}');
      if (navigator.share) { navigator.share({ title: '${escapeHtml(partner.companyName)} Receipt', text, url: '${escapeHtml(trackUrl)}' }).catch(()=>{}); }
      else { window.open('https://wa.me/?text=${waText}', '_blank'); }
    }
  </script>
</body>
</html>`;
}

async function generateCoBrandedReceiptPdf({ partner, order, receipt, format = "a4" }) {
  const fmt = ["58mm", "80mm"].includes(String(format).toLowerCase()) ? String(format).toLowerCase() : "a4";
  const pageSize = fmt === "58mm" ? [164, 700] : fmt === "80mm" ? [226, 720] : "A4";
  const margin = fmt === "a4" ? 36 : 10;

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
      try { doc.image(LOGO_PATH, doc.page.width - 116, margin, { width: 76 }); } catch (_) {}
    }

    // Pure black-and-white printer-friendly PDF output
    doc.fillColor("#000000").fontSize(small ? 10.5 : 15).text(partner.companyName || "Logistics Partner");
    doc.fillColor("#222222").fontSize(small ? 6.8 : 9)
      .text(`ServicePay Logistics Partner Network • ID: ${partner.partnerId}`)
      .text(`${order.branchSnapshot?.branchName || "Main Office"} • ${order.branchSnapshot?.branchAddress || partner.officeAddress || ""}`)
      .text(`Manager: ${order.branchSnapshot?.branchManagerName || partner.ownerFullName || ""} • Support: ${partner.supportPhone || partner.ownerPhone || ""}`);

    doc.moveDown(0.4);
    doc.fillColor("#000000").fontSize(small ? 8 : 11).text(title);
    doc.fontSize(small ? 7.2 : 9.5)
      .text(`Receipt No: ${receipt.receiptNumber}`)
      .text(`Tracking No: ${order.trackingNumber}`)
      .text(`Order Date: ${new Date(order.createdAt || Date.now()).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })} WAT`)
      .text(`Delivery Status: ${order.status} (${order.deliveryType})`);

    doc.moveDown(0.35);
    doc.text(`Sender: ${order.senderName} (${order.senderPhone})`)
      .text(`Pickup: ${order.senderAddress}, ${order.pickupState}`)
      .text(`Receiver: ${order.receiverName} (${order.receiverPhone})`)
      .text(`Destination: ${order.receiverAddress}, ${order.destinationState}`)
      .text(`Package: ${order.packageDescription} (${order.packageWeightKg || 1}kg x ${order.packageQuantity || 1})`);

    doc.moveDown(0.35);
    doc.text(`Delivery Fee: ${money(order.deliveryPrice)}`)
      .text(`Discount: - ${money(order.discount)}`)
      .text(`Additional Charges: ${money(order.additionalCharges)}`);
    doc.fontSize(small ? 9 : 11).text(`Total Amount: ${money(order.totalAmount)}`);
    doc.fontSize(small ? 7.2 : 9.5).text(`Payment: ${order.paymentMethod} • Status: ${order.paymentStatus}`);
    if (order.codAmount > 0) doc.text(`COD Amount: ${money(order.codAmount)}`);

    doc.moveDown(0.5);
    doc.fontSize(small ? 6.5 : 8.5)
      .text(`Track Package: ${trackUrl}`)
      .text(`Independent delivery provider: ${partner.companyName}`)
      .text("Powered by ServicePay Technology");

    drawProhibitedItemsDisclaimerPdf(doc, {
      x: margin,
      y: doc.y + (small ? 8 : 12),
      width: doc.page.width - margin * 2,
      thermal: small,
    });

    doc.end();
  });
}

function buildReceiptSvgImage({ partner, order, receipt }) {
  const title = resolveDocumentTitle(order.paymentStatus);
  const trackUrl = buildPublicTrackUrl(order.trackingNumber);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="680" height="440" viewBox="0 0 680 440">
  <rect width="680" height="440" rx="10" fill="#ffffff" stroke="#000000" stroke-width="2"/>
  <text x="24" y="38" fill="#000000" font-family="sans-serif" font-size="20" font-weight="bold">${escapeHtml(partner.companyName)}</text>
  <text x="24" y="58" fill="#222222" font-family="sans-serif" font-size="12">ServicePay Logistics Partner Network • ID: ${escapeHtml(partner.partnerId)}</text>
  <line x1="24" y1="70" x2="656" y2="70" stroke="#000000" stroke-width="2"/>
  <text x="24" y="98" fill="#000000" font-family="sans-serif" font-size="14" font-weight="bold">${escapeHtml(title)}</text>
  <text x="24" y="126" fill="#000000" font-family="sans-serif" font-size="13">Receipt: ${escapeHtml(receipt.receiptNumber)}  |  Tracking: ${escapeHtml(order.trackingNumber)}</text>
  <text x="24" y="154" fill="#000000" font-family="sans-serif" font-size="13">Sender: ${escapeHtml(order.senderName)} (${escapeHtml(order.senderPhone)})</text>
  <text x="24" y="180" fill="#000000" font-family="sans-serif" font-size="13">Receiver: ${escapeHtml(order.receiverName)} (${escapeHtml(order.receiverPhone)})</text>
  <text x="24" y="206" fill="#000000" font-family="sans-serif" font-size="13">Package: ${escapeHtml(order.packageDescription)}</text>
  <text x="24" y="242" fill="#000000" font-family="sans-serif" font-size="17" font-weight="bold">Total: ${escapeHtml(money(order.totalAmount))} (${escapeHtml(order.paymentStatus)})</text>
  <text x="24" y="272" fill="#000000" font-family="sans-serif" font-size="13">Status: ${escapeHtml(order.status)}  |  Payment Method: ${escapeHtml(order.paymentMethod)}</text>
  <text x="24" y="320" fill="#222222" font-family="sans-serif" font-size="12">Track online: ${escapeHtml(trackUrl)}</text>
  <text x="24" y="350" fill="#222222" font-family="sans-serif" font-size="12">Independent delivery service provider: ${escapeHtml(partner.companyName)}</text>
  <text x="24" y="380" fill="#000000" font-family="sans-serif" font-size="13" font-weight="bold">Powered by ServicePay Technology</text>
</svg>`;
}

// Pure-JS PNG encoder (black-and-white high-contrast receipt image for Android & WhatsApp compatibility)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

// Compact 5x7 uppercase/numeric bitmap glyphs for crisp B&W thermal PNG rendering
const GLYPHS = {
  A: ["01110","10001","10001","11111","10001","10001","10001"],
  B: ["11110","10001","10001","11110","10001","10001","11110"],
  C: ["01110","10001","10000","10000","10000","10001","01110"],
  D: ["11100","10010","10001","10001","10001","10010","11100"],
  E: ["11111","10000","10000","11110","10000","10000","11111"],
  F: ["11111","10000","10000","11110","10000","10000","10000"],
  G: ["01110","10001","10000","10111","10001","10001","01110"],
  H: ["10001","10001","10001","11111","10001","10001","10001"],
  I: ["01110","00100","00100","00100","00100","00100","01110"],
  J: ["00111","00010","00010","00010","10010","10010","01100"],
  K: ["10001","10010","10100","11000","10100","10010","10001"],
  L: ["10000","10000","10000","10000","10000","10000","11111"],
  M: ["10001","11011","10101","10101","10001","10001","10001"],
  N: ["10001","11001","10101","10011","10001","10001","10001"],
  O: ["01110","10001","10001","10001","10001","10001","01110"],
  P: ["11110","10001","10001","11110","10000","10000","10000"],
  Q: ["01110","10001","10001","10001","10101","10010","01101"],
  R: ["11110","10001","10001","11110","10100","10010","10001"],
  S: ["01111","10000","10000","01110","00001","00001","11110"],
  T: ["11111","00100","00100","00100","00100","00100","00100"],
  U: ["10001","10001","10001","10001","10001","10001","01110"],
  V: ["10001","10001","10001","10001","10001","01010","00100"],
  W: ["10001","10001","10001","10101","10101","11011","10001"],
  X: ["10001","10001","01010","00100","01010","10001","10001"],
  Y: ["10001","10001","01010","00100","00100","00100","00100"],
  Z: ["11111","00001","00010","00100","01000","10000","11111"],
  0: ["01110","10011","10101","10101","11001","10001","01110"],
  1: ["00100","01100","00100","00100","00100","00100","01110"],
  2: ["01110","10001","00001","00110","01000","10000","11111"],
  3: ["11110","00001","00001","01110","00001","00001","11110"],
  4: ["00010","00110","01010","10010","11111","00010","00010"],
  5: ["11111","10000","11110","00001","00001","10001","01110"],
  6: ["01110","10000","11110","10001","10001","10001","01110"],
  7: ["11111","00001","00010","00100","01000","01000","01000"],
  8: ["01110","10001","10001","01110","10001","10001","01110"],
  9: ["01110","10001","10001","01111","00001","00001","01110"],
  ":": ["00000","00100","00100","00000","00100","00100","00000"],
  "-": ["00000","00000","00000","11111","00000","00000","00000"],
  ".": ["00000","00000","00000","00000","00000","01100","01100"],
  "/": ["00001","00010","00010","00100","01000","01000","10000"],
  " ": ["00000","00000","00000","00000","00000","00000","00000"],
};

function generateReceiptPngBuffer({ partner, order, receipt }) {
  const width = 580;
  const height = 420;
  const pixels = Buffer.alloc(width * height, 255); // Pure white background

  const setPx = (x, y, v = 0) => {
    if (x >= 0 && x < width && y >= 0 && y < height) pixels[y * width + x] = v;
  };
  const drawLine = (y) => { for (let x = 16; x < width - 16; x++) { setPx(x, y, 0); setPx(x, y + 1, 0); } };
  const drawText = (text, x0, y0, scale = 2) => {
    const s = String(text || "").toUpperCase().slice(0, Math.floor((width - x0 - 16) / (6 * scale)));
    let cx = x0;
    for (const ch of s) {
      const g = GLYPHS[ch] || GLYPHS[" "];
      for (let r = 0; r < 7; r++) {
        for (let c = 0; c < 5; c++) {
          if (g[r][c] === "1") {
            for (let dy = 0; dy < scale; dy++) {
              for (let dx = 0; dx < scale; dx++) setPx(cx + c * scale + dx, y0 + r * scale + dy, 0);
            }
          }
        }
      }
      cx += 6 * scale;
    }
  };

  // Outer border
  for (let x = 8; x < width - 8; x++) { setPx(x, 8, 0); setPx(x, height - 9, 0); }
  for (let y = 8; y < height - 8; y++) { setPx(8, y, 0); setPx(width - 9, y, 0); }

  drawText(partner.companyName || "LOGISTICS PARTNER", 20, 22, 2);
  drawText(`PARTNER ID: ${partner.partnerId}`, 20, 44, 1);
  drawLine(58);
  drawText(resolveDocumentTitle(order.paymentStatus), 20, 70, 2);
  drawText(`RECEIPT: ${receipt.receiptNumber}`, 20, 96, 1);
  drawText(`TRACKING: ${order.trackingNumber}`, 20, 112, 2);
  drawText(`STATUS: ${order.status} / ${order.paymentStatus}`, 20, 136, 1);
  drawLine(152);
  drawText(`SENDER: ${order.senderName} ${order.senderPhone}`, 20, 164, 1);
  drawText(`RECEIVER: ${order.receiverName} ${order.receiverPhone}`, 20, 182, 1);
  drawText(`ROUTE: ${order.pickupState} TO ${order.destinationState}`, 20, 200, 1);
  drawText(`PACKAGE: ${order.packageDescription}`, 20, 218, 1);
  drawLine(238);
  drawText(`TOTAL: ${money(order.totalAmount)}`, 20, 250, 2);
  drawText(`PAYMENT METHOD: ${order.paymentMethod}`, 20, 276, 1);
  drawText(`SUPPORT: ${partner.supportPhone || partner.ownerPhone || ""}`, 20, 294, 1);
  drawLine(314);
  drawText("TRACK: SERVICEPAY.NG/TRACK", 20, 328, 1);
  drawText("SERVICEPAY LOGISTICS PARTNER NETWORK", 20, 350, 1);
  drawText("POWERED BY SERVICEPAY TECHNOLOGY", 20, 372, 2);

  // Encode grayscale PNG (color type 0, bit depth 8)
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filter type 0
    pixels.copy(raw, y * (width + 1) + 1, y * width, (y + 1) * width);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // grayscale
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

module.exports = {
  buildPublicTrackUrl,
  resolveDocumentTitle,
  buildCoBrandedReceiptHtml,
  generateCoBrandedReceiptPdf,
  buildReceiptSvgImage,
  generateReceiptPngBuffer,
};
