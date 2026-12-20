const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const {
  encodeQrMatrix,
  generateQrSvgDataUrl,
  generateDeliveryDocumentPdf,
  renderDeliveryDocumentHtml,
} = require("../services/deliveryDocument.service");

const sampleOrder = {
  _id: new mongoose.Types.ObjectId(),
  trackingNumber: "SPD-20261220-PDF1234",
  deliveryScope: "INTRASTATE",
  orderSource: "OFFLINE_WALK_IN",
  status: "IN_TRANSIT",
  paymentStatus: "PAID",
  paymentMethod: "POS",
  paymentReference: "POS-998877",
  senderName: "Bala Ibrahim",
  senderPhone: "08030001111",
  pickupAddress: "12 Ahmadu Bello Way",
  pickupState: "KANO",
  pickupLga: "Nassarawa",
  receiverName: "Hauwa Garba",
  receiverPhone: "08090002222",
  deliveryAddress: "45 Zoo Road",
  deliveryState: "KANO",
  deliveryLga: "Tarauni",
  packageName: "Electronics Parcel",
  packageDescription: "Sealed box",
  packageQuantity: 2,
  packageWeight: 3.5,
  serviceSpeed: "EXPRESS",
  deliveryFee: 3500,
  riderName: "Musa Rider",
  riderPhone: "08051112222",
  createdAt: new Date("2026-12-20T10:30:00.000Z"),
  officeSnapshot: {
    officeCode: "SPOFF-KAN-A1B2",
    name: "Kano Central Delivery Office",
    address: "15 Zoo Road",
    state: "KANO",
    lga: "Tarauni",
    contactPhone: "08030009999",
  },
  managerSnapshot: {
    managerCode: "SPDM-2026-9A8B",
    fullName: "Amina Yusuf",
  },
};

test("ISO-18004 QR encoder produces valid square matrix with all three finder patterns", () => {
  const mat = encodeQrMatrix("https://servicepay.ng/#/track/SPD-20261220-PDF1234");
  assert.ok(mat.length >= 25 && mat.length === mat[0].length);
  // Top-left, top-right, bottom-left 7x7 finder outer corners are dark (1)
  assert.equal(mat[0][0], 1);
  assert.equal(mat[0][6], 1);
  assert.equal(mat[6][0], 1);
  assert.equal(mat[3][3], 1);
  assert.equal(mat[0][mat.length - 1], 1);
  assert.equal(mat[mat.length - 1][0], 1);

  const svg = generateQrSvgDataUrl("https://servicepay.ng/#/track/SPD-20261220-PDF1234");
  assert.ok(svg.startsWith("data:image/svg+xml;base64,"));
});

test("Generates valid non-empty PDF receipts and waybills for A4, 80mm, and 58mm thermal sizes", async () => {
  for (const docType of ["RECEIPT", "WAYBILL"]) {
    for (const format of ["a4", "80mm", "58mm"]) {
      const buf = await generateDeliveryDocumentPdf(sampleOrder, { docType, format });
      assert.ok(Buffer.isBuffer(buf), `${docType} ${format} must return Buffer`);
      assert.ok(buf.length > 4000, `${docType} ${format} PDF must be non-empty (${buf.length} bytes)`);
      assert.equal(buf.subarray(0, 5).toString("ascii"), "%PDF-", `${docType} ${format} must have %PDF- header`);
      assert.ok(buf.toString("latin1").includes("%%EOF"), `${docType} ${format} must end cleanly with %%EOF`);
    }
  }
});

test("Legacy orders without officeSnapshot/managerSnapshot still generate valid PDF and HTML without mutating the order", async () => {
  const legacyOrder = {
    _id: new mongoose.Types.ObjectId(),
    trackingNumber: "SPD-LEGACY-0001",
    orderSource: "ONLINE_APP",
    status: "DELIVERED",
    paymentStatus: "PAID",
    paymentMethod: "WALLET",
    senderName: "Legacy Sender",
    senderPhone: "08011112222",
    pickupAddress: "1 Old Road",
    pickupState: "LAGOS",
    receiverName: "Legacy Receiver",
    receiverPhone: "08033334444",
    deliveryAddress: "2 New Road",
    deliveryState: "LAGOS",
    packageName: "Document",
    deliveryFee: 2000,
    createdAt: new Date("2025-11-01T08:00:00.000Z"),
  };
  const snapshotBefore = JSON.stringify(legacyOrder);

  const pdf = await generateDeliveryDocumentPdf(legacyOrder, { docType: "RECEIPT", format: "a4" });
  assert.equal(pdf.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.ok(pdf.length > 4000);

  const html = await renderDeliveryDocumentHtml(legacyOrder, { docType: "WAYBILL", format: "80mm" });
  assert.ok(html.includes("SERVICEPAY DELIVERY WAYBILL"));
  assert.ok(html.includes("SPD-LEGACY-0001"));
  assert.ok(html.includes("ONLINE ORDER (Customer App)"));
  assert.ok(html.includes("@page { size: 80mm auto;"));
  assert.ok(html.includes("data:image/svg+xml;base64,"));
  assert.equal(JSON.stringify(legacyOrder), snapshotBefore, "Document generation must be strictly read-only");
});

test("Printable HTML contains all required office, manager, order, charge, classification, and QR details", async () => {
  const html = await renderDeliveryDocumentHtml(sampleOrder, { docType: "RECEIPT", format: "58mm" });
  for (const expected of [
    "SERVICEPAY DELIVERY RECEIPT",
    "Kano Central Delivery Office",
    "SPOFF-KAN-A1B2",
    "15 Zoo Road",
    "08030009999",
    "Amina Yusuf",
    "SPD-20261220-PDF1234",
    "POS-998877",
    "Bala Ibrahim",
    "Hauwa Garba",
    "OFFLINE ORDER (Walk-in Desk)",
    "3,500.00",
    "PAID",
    "@page { size: 58mm auto;",
    "data:image/svg+xml;base64,",
  ]) {
    assert.ok(html.includes(expected), `Expected HTML to contain: ${expected}`);
  }
});
