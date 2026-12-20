const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const {
  STAFF_PERMISSIONS,
  directRolePermissions,
  scopeForRole,
  effectivePermissionsForUser,
} = require("../config/permissionRegistry");
const {
  ALLOWED_TRANSITIONS,
  getTerritoryContext,
  buildDeliveryTerritoryFilter,
  assertOrderInTerritory,
  assertBranchOrStateInTerritory,
  generateOfficeCode,
  generateManagerCode,
  generateTrackingNumber,
  generateQrSvgDataUrl,
  renderDocumentHtml,
} = require("../services/deliveryCenter.territory");
const Delivery = require("../models/delivery.model");
const User = require("../models/user.model");
const {
  DeliveryOffice,
  DeliveryExpense,
  DeliveryCashReconciliation,
  DeliveryComplaint,
  DeliveryAuditLog,
} = require("../models/deliveryCenter.models");

test("DELIVERY_MANAGER role is registered in User schema and permission registry without wallet credit/debit authority", () => {
  const roleEnum = User.schema.path("role").enumValues;
  assert.ok(roleEnum.includes("DELIVERY_MANAGER"), "User role enum must include DELIVERY_MANAGER");

  const perms = directRolePermissions.DELIVERY_MANAGER;
  assert.ok(perms.includes(STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW));
  assert.ok(perms.includes(STAFF_PERMISSIONS.DELIVERY_CENTER_ORDERS_CREATE));
  assert.ok(perms.includes(STAFF_PERMISSIONS.DELIVERY_CENTER_ORDERS_MANAGE));
  assert.ok(perms.includes(STAFF_PERMISSIONS.DELIVERY_CENTER_PAYMENTS_CONFIRM));
  assert.ok(perms.includes(STAFF_PERMISSIONS.DELIVERY_CENTER_RIDERS_MANAGE));
  assert.ok(perms.includes(STAFF_PERMISSIONS.DELIVERY_CENTER_FINANCE_VIEW));
  assert.ok(perms.includes(STAFF_PERMISSIONS.DELIVERY_CENTER_EXPENSES_MANAGE));
  assert.ok(perms.includes(STAFF_PERMISSIONS.DELIVERY_CENTER_REPORTS_EXPORT));
  assert.ok(perms.includes(STAFF_PERMISSIONS.DELIVERY_CENTER_SUPPORT_MANAGE));

  // Security boundaries: no unrestricted wallet, refund, or Head Office manager control!
  assert.ok(!perms.includes(STAFF_PERMISSIONS.WALLETS_FUND));
  assert.ok(!perms.includes(STAFF_PERMISSIONS.WALLETS_ADJUST));
  assert.ok(!perms.includes(STAFF_PERMISSIONS.DELIVERY_CENTER_MANAGERS_MANAGE));
  assert.ok(!perms.includes(STAFF_PERMISSIONS.DELIVERY_CENTER_PRICING_MANAGE));

  const effective = effectivePermissionsForUser({ role: "DELIVERY_MANAGER" });
  assert.ok(effective.includes("delivery_center.view"));
});

test("DELIVERY_MANAGER territory scope restricts orders and branches strictly to assigned territory", () => {
  const kanoBranchId = new mongoose.Types.ObjectId();
  const lagosBranchId = new mongoose.Types.ObjectId();

  const req = {
    staffAccess: { isHeadOffice: false, roleName: "DELIVERY_MANAGER" },
    user: {
      _id: new mongoose.Types.ObjectId(),
      role: "DELIVERY_MANAGER",
      deliveryTerritory: {
        branchIds: [kanoBranchId],
        states: ["KANO"],
        lgas: ["Nassarawa"],
        allowInterstate: true,
        canManagePricing: false,
      },
    },
  };

  const scope = scopeForRole("DELIVERY_MANAGER", req.user);
  assert.equal(scope.type, "DELIVERY_TERRITORY");
  assert.deepEqual(scope.states, ["KANO"]);

  const ctx = getTerritoryContext(req);
  assert.equal(ctx.isHeadOffice, false);
  assert.deepEqual(ctx.states, ["KANO"]);

  const filter = buildDeliveryTerritoryFilter(req, { status: "PENDING" });
  assert.equal(filter.status, "PENDING");
  assert.ok(Array.isArray(filter.$or) && filter.$or.length >= 2);

  // In-territory passes
  assert.equal(assertOrderInTerritory(req, { branchId: kanoBranchId, pickupState: "KANO", deliveryState: "KANO" }), true);
  assert.equal(assertBranchOrStateInTerritory(req, { branchId: kanoBranchId, state: "KANO" }), true);

  // Out-of-territory throws 403
  assert.throws(
    () => assertOrderInTerritory(req, { branchId: lagosBranchId, pickupState: "LAGOS", deliveryState: "OGUN" }),
    (err) => err.status === 403
  );
  assert.throws(
    () => assertBranchOrStateInTerritory(req, { branchId: lagosBranchId, state: "LAGOS" }),
    (err) => err.status === 403
  );
});

test("Controlled delivery status transitions enforce valid workflow and terminal states", () => {
  assert.ok(ALLOWED_TRANSITIONS.PENDING.includes("ASSIGNED"));
  assert.ok(!ALLOWED_TRANSITIONS.PENDING.includes("DELIVERED"));
  assert.ok(ALLOWED_TRANSITIONS.IN_TRANSIT.includes("DELIVERED"));
  assert.ok(ALLOWED_TRANSITIONS.IN_TRANSIT.includes("RETURNED"));
  assert.deepEqual(ALLOWED_TRANSITIONS.DELIVERED, []);
  assert.deepEqual(ALLOWED_TRANSITIONS.CANCELLED, []);
  assert.deepEqual(ALLOWED_TRANSITIONS.RETURNED, []);
  assert.ok(Delivery.schema.path("status").enumValues.includes("RETURNED"));
});

test("Tracking number, QR SVG data URL, and printable Receipt & Waybill HTML render cleanly", () => {
  const trk = generateTrackingNumber("INTERSTATE");
  assert.match(trk, /^SPI-\d{8}-[A-F0-9]{8}$/);

  const qr = generateQrSvgDataUrl(`https://servicepay.ng/#/track/${trk}`);
  assert.ok(qr.startsWith("data:image/svg+xml;base64,"));

  const sampleOrder = {
    trackingNumber: trk,
    deliveryScope: "INTERSTATE",
    orderSource: "OFFLINE_WALK_IN",
    status: "PENDING",
    paymentStatus: "UNPAID",
    paymentMethod: "CASH",
    deliveryFee: 3500,
    senderName: "Amina Musa",
    senderPhone: "08030001111",
    pickupAddress: "12 Zoo Road",
    pickupState: "KANO",
    pickupLga: "Tarauni",
    receiverName: "Ibrahim Sani",
    receiverPhone: "08090002222",
    deliveryAddress: "45 Ahmadu Bello Way",
    deliveryState: "KADUNA",
    deliveryLga: "Kaduna North",
    packageName: "Documents Envelope",
    packageQuantity: 1,
    packageWeight: 0.5,
    createdAt: new Date(),
  };

  const receiptHtml = renderDocumentHtml(sampleOrder, "RECEIPT");
  assert.ok(receiptHtml.includes("SERVICEPAY DELIVERY RECEIPT"));
  assert.ok(receiptHtml.includes(trk));
  assert.ok(receiptHtml.includes("data:image/svg+xml;base64,"));

  const waybillHtml = renderDocumentHtml(sampleOrder, "WAYBILL");
  assert.ok(waybillHtml.includes("SERVICEPAY DELIVERY WAYBILL"));
  assert.ok(waybillHtml.includes("Receiver Sign-off / Proof of Delivery"));
});

test("Delivery Center Mongoose models validate cleanly", () => {
  const actorId = new mongoose.Types.ObjectId();
  const expense = new DeliveryExpense({
    state: "KANO",
    category: "FUEL",
    amount: 4500,
    description: "Dispatch bike fuel refill",
    recordedBy: actorId,
  });
  assert.equal(expense.validateSync(), undefined);

  const rec = new DeliveryCashReconciliation({
    state: "KANO",
    dateKey: "2026-12-20",
    expectedCash: 25000,
    countedCash: 25000,
    variance: 0,
    reconciledBy: actorId,
  });
  assert.equal(rec.validateSync(), undefined);

  const complaint = new DeliveryComplaint({
    complaintNumber: "SPDC-123456-AB12",
    state: "KANO",
    customerName: "Sadiq Bala",
    customerPhone: "08031112222",
    category: "DELAY",
    description: "Parcel delayed at sorting hub",
    createdBy: actorId,
  });
  assert.equal(complaint.validateSync(), undefined);

  const audit = new DeliveryAuditLog({
    actorId,
    actorRole: "DELIVERY_MANAGER",
    action: "OFFLINE_ORDER_CREATED",
    entityType: "Delivery",
    summary: "Created offline order",
  });
  assert.equal(audit.validateSync(), undefined);

  const office = new DeliveryOffice({
    officeCode: generateOfficeCode("KANO"),
    name: "Kano Central Delivery Office",
    address: "15 Zoo Road, Kano",
    state: "KANO",
    lga: "Tarauni",
    geoLocation: { latitude: 11.9812, longitude: 8.5364, landmark: "Near Ado Bayero Mall" },
    contactPhone: "08030009999",
    territory: { states: ["KANO"], lgas: ["Tarauni", "Nassarawa"], allowInterstate: true },
  });
  assert.equal(office.validateSync(), undefined);
  assert.match(generateManagerCode(), /^SPDM-\d{4}-[A-F0-9]{4}$/);
});

test("Office-level isolation blocks cross-office access and receipts/waybills display frozen office attribution", () => {
  const officeA = new mongoose.Types.ObjectId();
  const officeB = new mongoose.Types.ObjectId();

  const mgrReq = {
    staffAccess: { isHeadOffice: false, roleName: "DELIVERY_MANAGER" },
    user: {
      _id: new mongoose.Types.ObjectId(),
      role: "DELIVERY_MANAGER",
      deliveryOfficeId: officeA,
      deliveryTerritory: { states: ["KANO"], lgas: ["Tarauni"] },
    },
    query: {},
  };

  // Accessing own office order succeeds
  assert.equal(
    assertOrderInTerritory(mgrReq, { officeId: officeA, pickupState: "KANO", deliveryState: "KANO" }),
    true
  );

  // Accessing another office's order in the SAME state is blocked (403)
  assert.throws(
    () => assertOrderInTerritory(mgrReq, { officeId: officeB, pickupState: "KANO", deliveryState: "KANO" }),
    (err) => err.status === 403
  );

  // Querying another officeId directly is blocked (403)
  assert.throws(
    () => getTerritoryContext({ ...mgrReq, query: { officeId: String(officeB) } }),
    (err) => err.status === 403
  );

  // Head Office can filter by any officeId or view consolidated
  const hoReq = {
    staffAccess: { isHeadOffice: true, roleName: "HEAD_OFFICE" },
    user: { _id: new mongoose.Types.ObjectId(), role: "HEAD_OFFICE" },
    query: { officeId: String(officeB) },
  };
  const hoFilter = buildDeliveryTerritoryFilter(hoReq);
  assert.equal(String(hoFilter.officeId), String(officeB));

  // Receipt & Waybill include frozen office name, code, address, contact & manager attribution
  const attributedOrder = {
    trackingNumber: "SPD-20261220-ABCD1234",
    deliveryScope: "INTRASTATE",
    orderSource: "OFFLINE_OFFICE",
    status: "PENDING",
    paymentStatus: "UNPAID",
    paymentMethod: "CASH",
    deliveryFee: 2000,
    senderName: "Bala Ahmed",
    senderPhone: "08030001111",
    pickupAddress: "15 Zoo Road",
    pickupState: "KANO",
    receiverName: "Fatima Usman",
    receiverPhone: "08090002222",
    deliveryAddress: "22 BUK Road",
    deliveryState: "KANO",
    packageName: "Electronics Box",
    officeSnapshot: {
      officeId: officeA,
      officeCode: "SPOFF-KAN-A1B2",
      name: "Kano Central Delivery Office",
      address: "15 Zoo Road, Kano",
      state: "KANO",
      lga: "Tarauni",
      contactPhone: "08030009999",
    },
    managerSnapshot: {
      managerId: mgrReq.user._id,
      managerCode: "SPDM-2026-F9E8",
      fullName: "Musa Ibrahim",
    },
    createdAt: new Date(),
  };

  const receiptHtml = renderDocumentHtml(attributedOrder, "RECEIPT");
  assert.ok(receiptHtml.includes("Kano Central Delivery Office"));
  assert.ok(receiptHtml.includes("SPOFF-KAN-A1B2"));
  assert.ok(receiptHtml.includes("15 Zoo Road, Kano"));
  assert.ok(receiptHtml.includes("08030009999"));
  assert.ok(receiptHtml.includes("Musa Ibrahim"));

  const waybillHtml = renderDocumentHtml(attributedOrder, "WAYBILL");
  assert.ok(waybillHtml.includes("Kano Central Delivery Office"));
  assert.ok(waybillHtml.includes("08030009999"));
});
