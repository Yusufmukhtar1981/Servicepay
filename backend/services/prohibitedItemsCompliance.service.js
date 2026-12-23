const PROHIBITED_ITEMS_DECLARATION_VERSION = "2026-12-prohibited-items-v1";

const PROHIBITED_ITEMS_DISCLAIMER = Object.freeze({
  heading: "IMPORTANT NOTICE / MUHIMMIYAR SANARWA",
  english:
    "ServicePay strictly prohibits the transportation of illegal, prohibited or unlawful items. Any delivery order containing such items will be rejected. Customers are solely responsible for the contents of their packages and any legal consequences arising from false declarations or illegal shipments, subject to applicable law.",
  hausa:
    "ServicePay ba ta ɗaukar kayan haram ko duk wani kaya da doka ta hana. Duk wani odar da ya ƙunshi irin waɗannan kayan za a ƙi ɗaukarsa. Abokin ciniki ne ke da alhakin kayan da ya bayar da kuma duk wata matsalar shari'a da ta taso sakamakon bayar da bayanan ƙarya ko aika kayan da doka ta hana, bisa tanadin doka.",
});

const PROHIBITED_ITEMS_DECLARATION = Object.freeze({
  version: PROHIBITED_ITEMS_DECLARATION_VERSION,
  english:
    "I confirm that my package does not contain any illegal or prohibited items, and I accept responsibility for its contents.",
  hausa:
    "Na tabbatar cewa kayana ba su ƙunshi wani abu da doka ta hana ba, kuma na amince da ɗaukar alhakin abubuwan da ke cikinsu.",
});

const PROHIBITED_ITEMS_DECLARATION_SCHEMA = {
  accepted: { type: Boolean },
  acceptedAt: { type: Date },
  version: { type: String, trim: true, maxlength: 80 },
  channel: { type: String, trim: true, maxlength: 80 },
  customerId: { type: String, trim: true, maxlength: 80, default: null },
  staffId: { type: String, trim: true, maxlength: 80, default: null },
  recordedByRole: { type: String, trim: true, maxlength: 60, default: null },
};

const PROHIBITED_ITEMS_REJECTION_SCHEMA = {
  rejected: { type: Boolean, default: false },
  reason: { type: String, trim: true, maxlength: 500, default: null },
  rejectedAt: { type: Date, default: null },
  rejectedBy: { type: String, trim: true, maxlength: 80, default: null },
  rejectedByRole: { type: String, trim: true, maxlength: 60, default: null },
};

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isTruthyBoolean(value) {
  return value === true || value === "true" || value === 1 || value === "1";
}

/**
 * Validates mandatory customer prohibited-items declaration acceptance.
 * Never auto-accepts on behalf of customers, including staff-created orders.
 */
function validateProhibitedItemsDeclaration(
  body = {},
  {
    channel = "UNKNOWN",
    customerId = null,
    staffId = null,
    recordedByRole = null,
  } = {}
) {
  const nested =
    body && typeof body.prohibitedItemsDeclaration === "object" && body.prohibitedItemsDeclaration !== null
      ? body.prohibitedItemsDeclaration
      : null;

  const accepted =
    isTruthyBoolean(body?.prohibitedItemsDeclarationAccepted) ||
    isTruthyBoolean(body?.prohibitedItemsAcknowledged) ||
    isTruthyBoolean(nested?.accepted);

  if (!accepted) {
    const err = new Error(
      "Customer must accept the mandatory prohibited-items declaration before creating a delivery order. / Dole ne abokin ciniki ya amince da sanarwar hana kayan haram kafin a kammala odar aikawa."
    );
    err.status = 400;
    err.statusCode = 400;
    err.code = "PROHIBITED_ITEMS_DECLARATION_REQUIRED";
    throw err;
  }

  const requestedChannel = String(
    nested?.channel || body?.orderCreationChannel || channel || "UNKNOWN"
  )
    .trim()
    .toUpperCase()
    .slice(0, 80);

  return {
    accepted: true,
    acceptedAt: new Date(),
    version: String(nested?.version || PROHIBITED_ITEMS_DECLARATION_VERSION).trim().slice(0, 80),
    channel: requestedChannel || "UNKNOWN",
    customerId: customerId ? String(customerId) : null,
    staffId: staffId ? String(staffId) : null,
    recordedByRole: recordedByRole ? String(recordedByRole).toUpperCase().slice(0, 60) : null,
  };
}

function validateProhibitedItemsRejectionReason(body = {}) {
  const reason = String(body?.reason || body?.rejectionReason || "").trim();
  if (reason.length < 5) {
    const err = new Error(
      "A clear rejection reason (at least 5 characters) is required when rejecting an order for suspected prohibited items."
    );
    err.status = 400;
    err.statusCode = 400;
    err.code = "PROHIBITED_ITEMS_REJECTION_REASON_REQUIRED";
    throw err;
  }
  return reason.slice(0, 500);
}

function renderProhibitedItemsDisclaimerHtml({ thermal = false } = {}) {
  const fontSize = thermal ? "9px" : "10.5px";
  const headingSize = thermal ? "9.5px" : "11px";
  const pad = thermal ? "6px" : "10px 12px";
  return `<div class="sp-prohibited-notice" style="margin-top:${thermal ? "8px" : "14px"};padding:${pad};border:1px solid #DC2626;border-radius:${thermal ? "4px" : "8px"};background:#FEF2F2;text-align:left;line-height:1.4;break-inside:avoid;">
  <div style="color:#B91C1C;font-weight:800;font-size:${headingSize};letter-spacing:0.3px;margin-bottom:4px;">${escapeHtml(PROHIBITED_ITEMS_DISCLAIMER.heading)}</div>
  <div style="color:#1F2937;font-size:${fontSize};margin-bottom:4px;"><strong>English:</strong> ${escapeHtml(PROHIBITED_ITEMS_DISCLAIMER.english)}</div>
  <div style="color:#1F2937;font-size:${fontSize};"><strong>Hausa:</strong> ${escapeHtml(PROHIBITED_ITEMS_DISCLAIMER.hausa)}</div>
</div>`;
}

/**
 * Draws the bilingual prohibited-items disclaimer onto a pdfkit PDFDocument.
 * Call after registering DejaVuSans.ttf so Hausa characters (ɗ, ƙ) render cleanly.
 */
function drawProhibitedItemsDisclaimerPdf(doc, { x, y, width, thermal = false } = {}) {
  const headingSize = thermal ? 6.5 : 8;
  const bodySize = thermal ? 5.8 : 7.2;
  const pad = thermal ? 4 : 7;
  const innerW = Math.max(40, width - pad * 2);
  const enText = `English: ${PROHIBITED_ITEMS_DISCLAIMER.english}`;
  const haText = `Hausa: ${PROHIBITED_ITEMS_DISCLAIMER.hausa}`;

  doc.fontSize(headingSize);
  const hHead = doc.heightOfString(PROHIBITED_ITEMS_DISCLAIMER.heading, { width: innerW });
  doc.fontSize(bodySize);
  const hEn = doc.heightOfString(enText, { width: innerW });
  const hHa = doc.heightOfString(haText, { width: innerW });
  const boxH = pad * 2 + hHead + hEn + hHa + (thermal ? 5 : 8);

  if (!thermal && y + boxH > doc.page.height - 24) {
    doc.addPage();
    y = 28;
  }

  doc.save();
  doc.roundedRect(x, y, width, boxH, thermal ? 2 : 5).fillAndStroke("#FEF2F2", "#DC2626");
  let cy = y + pad;
  doc.fillColor("#B91C1C").fontSize(headingSize).text(PROHIBITED_ITEMS_DISCLAIMER.heading, x + pad, cy, { width: innerW });
  cy += hHead + (thermal ? 2 : 3);
  doc.fillColor("#1F2937").fontSize(bodySize).text(enText, x + pad, cy, { width: innerW });
  cy += hEn + (thermal ? 2 : 3);
  doc.fillColor("#1F2937").fontSize(bodySize).text(haText, x + pad, cy, { width: innerW });
  doc.restore();
  return y + boxH;
}

module.exports = {
  PROHIBITED_ITEMS_DECLARATION_VERSION,
  PROHIBITED_ITEMS_DISCLAIMER,
  PROHIBITED_ITEMS_DECLARATION,
  PROHIBITED_ITEMS_DECLARATION_SCHEMA,
  PROHIBITED_ITEMS_REJECTION_SCHEMA,
  validateProhibitedItemsDeclaration,
  validateProhibitedItemsRejectionReason,
  renderProhibitedItemsDisclaimerHtml,
  drawProhibitedItemsDisclaimerPdf,
};
