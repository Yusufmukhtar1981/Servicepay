const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const Delivery = require("../models/delivery.model");
const { DeliveryOffice } = require("../models/deliveryCenter.models");
const deliveryController = require("../controllers/delivery.controller");

function makeRes() {
  const headers = {};
  return {
    statusCode: 200,
    body: null,
    headers,
    set(k, v) { headers[k.toLowerCase()] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    send(payload) { this.body = payload; return this; },
  };
}

test("Delivery receipt & waybill authorization allows owner customer, assigned delivery manager, and Head Office while blocking other customers", async (t) => {
  const customerA = new mongoose.Types.ObjectId();
  const customerB = new mongoose.Types.ObjectId();
  const managerA = new mongoose.Types.ObjectId();
  const managerB = new mongoose.Types.ObjectId();
  const headOffice = new mongoose.Types.ObjectId();
  const officeA = new mongoose.Types.ObjectId();
  const officeB = new mongoose.Types.ObjectId();
  const onlineOrderId = new mongoose.Types.ObjectId();
  const offlineOrderId = new mongoose.Types.ObjectId();

  const orders = new Map([
    [String(onlineOrderId), {
      _id: onlineOrderId,
      customerId: customerA,
      officeId: officeA,
      responsibleManagerId: managerA,
      trackingNumber: "SPDLV-TEST-001",
      orderSource: "ONLINE_APP",
      senderName: "Amina Musa",
      senderPhone: "08030001111",
      receiverName: "Bala Usman",
      receiverPhone: "08030002222",
      pickupAddress: "10 Zoo Road, Kano",
      deliveryAddress: "25 Sabon Gari, Kano",
      deliveryFee: 2500,
      paymentStatus: "PAID",
      paymentMethod: "WALLET",
      createdAt: new Date(),
    }],
    [String(offlineOrderId), {
      _id: offlineOrderId,
      customerId: null,
      counter: { walkIn: true },
      officeId: officeA,
      responsibleManagerId: managerA,
      trackingNumber: "SPDLV-OFF-002",
      orderSource: "OFFLINE_COUNTER",
      senderName: "Walk-in Sender",
      senderPhone: "08030003333",
      receiverName: "Walk-in Receiver",
      receiverPhone: "08030004444",
      pickupAddress: "Kano Central Office",
      deliveryAddress: "Wuse 2, Abuja",
      deliveryFee: 4500,
      paymentStatus: "PAID",
      paymentMethod: "CASH",
      createdAt: new Date(),
    }],
  ]);

  const origFindById = Delivery.findById;
  const origOfficeFindOne = DeliveryOffice.findOne;
  t.after(() => {
    Delivery.findById = origFindById;
    DeliveryOffice.findOne = origOfficeFindOne;
  });

  Delivery.findById = (id) => ({
    async lean() { return orders.get(String(id)) || null; },
  });
  DeliveryOffice.findOne = (q) => ({
    select() { return this; },
    async lean() {
      if (String(q.managerId) === String(managerA)) return { _id: officeA };
      if (String(q.managerId) === String(managerB)) return { _id: officeB };
      return null;
    },
  });

  const receiptPdf = deliveryController.getCustomerDeliveryDocumentPdf("RECEIPT");
  const waybillPdf = deliveryController.getCustomerDeliveryDocumentPdf("WAYBILL");

  // 1. Owner Customer accesses own online receipt & waybill in A4, 80mm, 58mm
  for (const format of ["a4", "80mm", "58mm"]) {
    const res = makeRes();
    await receiptPdf({ params: { id: String(onlineOrderId) }, query: { format }, user: { _id: customerA, role: "CUSTOMER" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "application/pdf");
    assert.ok(Buffer.isBuffer(res.body) && res.body.slice(0, 5).toString() === "%PDF-");
  }
  {
    const res = makeRes();
    await waybillPdf({ params: { id: String(onlineOrderId) }, query: { format: "80mm" }, user: { _id: customerA, role: "CUSTOMER" } }, res);
    assert.equal(res.statusCode, 200);
    assert.ok(Buffer.isBuffer(res.body) && res.body.slice(0, 5).toString() === "%PDF-");
  }

  // 2. Different Customer is STRICTLY BLOCKED (403)
  {
    const res = makeRes();
    await receiptPdf({ params: { id: String(onlineOrderId) }, query: { format: "a4" }, user: { _id: customerB, role: "CUSTOMER" } }, res);
    assert.equal(res.statusCode, 403);
    assert.match(res.body.message, /not authorized to access this delivery document/i);
  }

  // 3. Assigned Delivery Manager accesses their office's offline order (200)
  {
    const res = makeRes();
    await waybillPdf({ params: { id: String(offlineOrderId) }, query: { format: "a4" }, user: { _id: managerA, role: "DELIVERY_MANAGER" } }, res);
    assert.equal(res.statusCode, 200);
    assert.ok(Buffer.isBuffer(res.body) && res.body.slice(0, 5).toString() === "%PDF-");
  }

  // 4. Other Delivery Manager is BLOCKED (403)
  {
    const res = makeRes();
    await waybillPdf({ params: { id: String(offlineOrderId) }, query: { format: "a4" }, user: { _id: managerB, role: "DELIVERY_MANAGER" } }, res);
    assert.equal(res.statusCode, 403);
  }

  // 5. Head Office Admin accesses both online and offline orders (200)
  for (const oid of [onlineOrderId, offlineOrderId]) {
    const res = makeRes();
    await receiptPdf({ params: { id: String(oid) }, query: { format: "58mm" }, user: { _id: headOffice, role: "HEAD_OFFICE" } }, res);
    assert.equal(res.statusCode, 200);
    assert.ok(Buffer.isBuffer(res.body) && res.body.slice(0, 5).toString() === "%PDF-");
  }
});
