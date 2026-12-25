const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const {
  LogisticsPartnerPlatformSettings,
  LogisticsPartner,
  PartnerBranch,
  PartnerMembership,
  PartnerRider,
  PartnerCustomer,
  PartnerDeliveryOrder,
  PartnerDeliveryStatusHistory,
  PartnerReceipt,
  PartnerPricing,
  PartnerBillingConfiguration,
  PartnerServiceCreditLedger,
  PartnerPlatformFee,
  PartnerPaymentRecord,
  PartnerProofOfDelivery,
  PartnerNotification,
  PartnerAuditLog,
} = require("../models/logisticsPartner.models");
const { sanitizeRoleAssignment } = require("../services/logisticsPartner/lpnAuth.service");
const lpn = require("../services/logisticsPartner/lpnEngine.service");
const receiptSvc = require("../services/logisticsPartner/lpnReceipt.service");

test("LPN role escalation prevention blocks internal ServicePay roles", () => {
  for (const forbidden of ["HEAD_OFFICE", "SUPER_ADMIN", "ADMIN", "DELIVERY_MANAGER", "CUSTOMER"]) {
    assert.throws(() => sanitizeRoleAssignment(forbidden), (e) => e.status === 403 && e.code === "ROLE_ESCALATION_BLOCKED");
  }
  assert.equal(sanitizeRoleAssignment("logistics_partner_branch_manager"), "LOGISTICS_PARTNER_BRANCH_MANAGER");
});

test("LPN co-branded receipts render unpaid invoice vs paid receipt and valid A4/80mm/58mm PDFs + SVG", async () => {
  const partner = {
    partnerId: "SP-LPN-ALPHA",
    companyName: "Alpha Express Logistics Ltd",
    officeAddress: "14 Broad Street, Lagos",
    ownerFullName: "Amina Yusuf",
    supportPhone: "08030001111",
  };
  const unpaidOrder = {
    trackingNumber: "SPL-TEST-001",
    status: "ORDER_CREATED",
    deliveryType: "STANDARD_DELIVERY",
    senderName: "Chidi Okafor",
    senderPhone: "08021112222",
    senderAddress: "10 Marina",
    pickupState: "Lagos",
    receiverName: "Bola Adeyemi",
    receiverPhone: "08093334444",
    receiverAddress: "25 Wuse II",
    destinationState: "FCT",
    packageDescription: "Documents",
    packageCategory: "DOCUMENTS",
    packageWeightKg: 1,
    packageQuantity: 1,
    deliveryPrice: 3500,
      prohibitedItemsDeclarationAccepted: true,
    discount: 0,
    additionalCharges: 0,
    totalAmount: 3500,
    paymentMethod: "UNPAID",
    paymentStatus: "UNPAID",
    codAmount: 0,
    createdAt: new Date(),
  };
  const receipt = { receiptNumber: "RCP-TEST-001" };

  const unpaidHtml = receiptSvc.buildCoBrandedReceiptHtml({ partner, order: unpaidOrder, receipt, format: "a4" });
  assert.ok(unpaidHtml.includes("ORDER CONFIRMATION / INVOICE (UNPAID)"));
  assert.ok(!unpaidHtml.includes("DELIVERY PAYMENT RECEIPT"));
  assert.ok(unpaidHtml.includes("ServicePay Logistics Partner Network"));
  assert.ok(unpaidHtml.includes("Powered by ServicePay Technology"));

  const paidOrder = { ...unpaidOrder, paymentMethod: "CASH", paymentStatus: "PAID" };
  const paidHtml = receiptSvc.buildCoBrandedReceiptHtml({ partner, order: paidOrder, receipt, format: "80mm" });
  assert.ok(paidHtml.includes("DELIVERY PAYMENT RECEIPT"));

  const [pdfA4, pdf80, pdf58] = await Promise.all([
    receiptSvc.generateCoBrandedReceiptPdf({ partner, order: paidOrder, receipt, format: "a4" }),
    receiptSvc.generateCoBrandedReceiptPdf({ partner, order: paidOrder, receipt, format: "80mm" }),
    receiptSvc.generateCoBrandedReceiptPdf({ partner, order: paidOrder, receipt, format: "58mm" }),
  ]);
  for (const buf of [pdfA4, pdf80, pdf58]) {
    assert.ok(Buffer.isBuffer(buf) && buf.length > 1000 && buf.subarray(0, 4).toString() === "%PDF");
  }
  const svg = receiptSvc.buildReceiptSvgImage({ partner, order: paidOrder, receipt });
  assert.ok(svg.startsWith("<svg") && svg.includes("Alpha Express Logistics Ltd"));
  const png = receiptSvc.generateReceiptPngBuffer({ partner, order: paidOrder, receipt });
  assert.ok(Buffer.isBuffer(png) && png.length > 500 && png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
  assert.ok(paidHtml.includes("https://servicepay.ng/track?code=SPL-TEST-001"));
});

test("LPN two-company end-to-end lifecycle: feature flag, tenant isolation, deduplication, status/POD enforcement, idempotent billing, privacy-safe tracking", async (t) => {
  const settingsDoc = {
    _id: new mongoose.Types.ObjectId(),
    key: "DEFAULT",
    publicOnboardingEnabled: false,
    interstateNetworkEnabled: false,
    defaultBillingModel: "PAY_PER_DELIVERY",
    defaultPlatformFeeNgn: 50,
    defaultFreeTrialDays: 30,
    restrictNewOrdersWhenCreditsLow: true,
    partnershipAgreementVersion: "v1.0",
    async save() { return this; },
    toObject() { return { ...this }; },
  };
  const partners = [];
  const branches = [];
  const members = [];
  const riders = [];
  const customers = [];
  const orders = [];
  const histories = [];
  const receipts = [];
  const billingCfgs = [];
  const fees = [];
  const ledgers = [];
  const pods = [];

  const wrapDoc = (o) => ({ ...o, async save() { return this; }, toObject() { return { ...this }; } });
  const q = (val) => ({ async lean() { return val; }, sort() { return this; }, limit() { return this; }, then(r, j) { return Promise.resolve(val).then(r, j); } });

  const orig = {
    setFindOne: LogisticsPartnerPlatformSettings.findOne,
    pFindOne: LogisticsPartner.findOne,
    pCreate: LogisticsPartner.create,
    pFindOneAndUpdate: LogisticsPartner.findOneAndUpdate,
    pUpdateOne: LogisticsPartner.updateOne,
    bFindOne: PartnerBranch.findOne,
    bCreate: PartnerBranch.create,
    mFindOne: PartnerMembership.findOne,
    mCreate: PartnerMembership.create,
    mUpdateMany: PartnerMembership.updateMany,
    rFindOne: PartnerRider.findOne,
    rCreate: PartnerRider.create,
    cFindOneAndUpdate: PartnerCustomer.findOneAndUpdate,
    cUpdateOne: PartnerCustomer.updateOne,
    oFindOne: PartnerDeliveryOrder.findOne,
    oCreate: PartnerDeliveryOrder.create,
    oUpdateOne: PartnerDeliveryOrder.updateOne,
    hCreate: PartnerDeliveryStatusHistory.create,
    hFind: PartnerDeliveryStatusHistory.find,
    rcCreate: PartnerReceipt.create,
    rcFindOne: PartnerReceipt.findOne,
    bcCreate: PartnerBillingConfiguration.create,
    bcFindOne: PartnerBillingConfiguration.findOne,
    pfFindOne: PartnerPlatformFee.findOne,
    pfCreate: PartnerPlatformFee.create,
    clCreate: PartnerServiceCreditLedger.create,
    prCreate: PartnerPaymentRecord.create,
    podCreate: PartnerProofOfDelivery.create,
    podFindOne: PartnerProofOfDelivery.findOne,
    nCreate: PartnerNotification.create,
    aCreate: PartnerAuditLog.create,
  };
  t.after(() => {
    LogisticsPartnerPlatformSettings.findOne = orig.setFindOne;
    LogisticsPartner.findOne = orig.pFindOne;
    LogisticsPartner.create = orig.pCreate;
    LogisticsPartner.findOneAndUpdate = orig.pFindOneAndUpdate;
    LogisticsPartner.updateOne = orig.pUpdateOne;
    PartnerBranch.findOne = orig.bFindOne;
    PartnerBranch.create = orig.bCreate;
    PartnerMembership.findOne = orig.mFindOne;
    PartnerMembership.create = orig.mCreate;
    PartnerMembership.updateMany = orig.mUpdateMany;
    PartnerRider.findOne = orig.rFindOne;
    PartnerRider.create = orig.rCreate;
    PartnerCustomer.findOneAndUpdate = orig.cFindOneAndUpdate;
    PartnerCustomer.updateOne = orig.cUpdateOne;
    PartnerDeliveryOrder.findOne = orig.oFindOne;
    PartnerDeliveryOrder.create = orig.oCreate;
    PartnerDeliveryOrder.updateOne = orig.oUpdateOne;
    PartnerDeliveryStatusHistory.create = orig.hCreate;
    PartnerDeliveryStatusHistory.find = orig.hFind;
    PartnerReceipt.create = orig.rcCreate;
    PartnerReceipt.findOne = orig.rcFindOne;
    PartnerBillingConfiguration.create = orig.bcCreate;
    PartnerBillingConfiguration.findOne = orig.bcFindOne;
    PartnerPlatformFee.findOne = orig.pfFindOne;
    PartnerPlatformFee.create = orig.pfCreate;
    PartnerServiceCreditLedger.create = orig.clCreate;
    PartnerPaymentRecord.create = orig.prCreate;
    PartnerProofOfDelivery.create = orig.podCreate;
    PartnerProofOfDelivery.findOne = orig.podFindOne;
    PartnerNotification.create = orig.nCreate;
    PartnerAuditLog.create = orig.aCreate;
  });

  LogisticsPartnerPlatformSettings.findOne = () => q(settingsDoc);
  LogisticsPartner.findOne = (f) => q(partners.find((x) => (f.partnerId && x.partnerId === f.partnerId) || (f.slug && x.slug === f.slug)) || null);
  LogisticsPartner.create = async (d) => { const x = wrapDoc({ _id: new mongoose.Types.ObjectId(), serviceCreditBalance: 0, outstandingPlatformFees: 0, ...d }); partners.push(x); return x; };
  LogisticsPartner.findOneAndUpdate = async (f, u) => {
    const x = partners.find((i) => i.partnerId === f.partnerId && (f.serviceCreditBalance?.$gte === undefined || i.serviceCreditBalance >= f.serviceCreditBalance.$gte));
    if (!x) return null;
    if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) x[k] = Number(((x[k] || 0) + v).toFixed(2));
    return x;
  };
  LogisticsPartner.updateOne = async (f, u) => {
    const x = partners.find((i) => i.partnerId === f.partnerId);
    if (x && u.$inc) for (const [k, v] of Object.entries(u.$inc)) x[k] = (x[k] || 0) + v;
  };
  PartnerBranch.findOne = (f) => q(branches.find((b) => b.partnerId === f.partnerId && (!f._id || String(b._id) === String(f._id))) || null);
  PartnerBranch.create = async (d) => { const x = wrapDoc({ _id: new mongoose.Types.ObjectId(), ...d }); branches.push(x); return x; };
  PartnerMembership.findOne = (f) => q(members.find((m) => (!f.email || m.email === f.email) && (!f.partnerId || m.partnerId === f.partnerId)) || null);
  PartnerMembership.create = async (d) => { const x = wrapDoc({ _id: new mongoose.Types.ObjectId(), tokenVersion: 1, ...d }); members.push(x); return x; };
  PartnerMembership.updateMany = async (f, u) => {
    for (const m of members) {
      if (m.partnerId === f.partnerId && (!f.role || m.role === f.role)) {
        if (u.$set) Object.assign(m, u.$set);
        if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) m[k] = (m[k] || 0) + v;
      }
    }
  };
  PartnerRider.findOne = (f) => q(riders.find((r) => r.partnerId === f.partnerId && String(r._id) === String(f._id)) || null);
  PartnerRider.create = async (d) => { const x = wrapDoc({ _id: new mongoose.Types.ObjectId(), ...d }); riders.push(x); return x; };
  PartnerCustomer.findOneAndUpdate = async (f, u) => {
    let c = customers.find((x) => x.partnerId === f.partnerId && x.phone === f.phone);
    if (!c) { c = { _id: new mongoose.Types.ObjectId(), partnerId: f.partnerId, phone: f.phone, totalOrders: 0, completedOrders: 0, outstandingBalance: 0 }; customers.push(c); }
    if (u.$set) Object.assign(c, u.$set);
    if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) c[k] = (c[k] || 0) + v;
    return c;
  };
  PartnerCustomer.updateOne = async () => {};
  PartnerDeliveryOrder.findOne = (f) => q(orders.find((o) => (!f.partnerId || o.partnerId === f.partnerId) && (!f._id || String(o._id) === String(f._id)) && (!f.idempotencyKey || o.idempotencyKey === f.idempotencyKey) && (!f.trackingNumber || o.trackingNumber === f.trackingNumber)) || null);
  PartnerDeliveryOrder.create = async (d) => { const x = wrapDoc({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...d }); orders.push(x); return x; };
  PartnerDeliveryOrder.updateOne = async (f, u) => { const o = orders.find((x) => String(x._id) === String(f._id)); if (o && u.$set) Object.assign(o, u.$set); };
  PartnerDeliveryStatusHistory.create = async (d) => { const x = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...d }; histories.push(x); return x; };
  PartnerDeliveryStatusHistory.find = (f) => q(histories.filter((h) => String(h.orderId) === String(f.orderId)));
  PartnerReceipt.create = async (d) => { const x = wrapDoc({ _id: new mongoose.Types.ObjectId(), ...d }); receipts.push(x); return x; };
  PartnerReceipt.findOne = (f) => q(receipts.find((r) => String(r.orderId) === String(f.orderId)) || null);
  PartnerBillingConfiguration.create = async (d) => { billingCfgs.push(d); return d; };
  PartnerBillingConfiguration.findOne = (f) => q(billingCfgs.find((b) => b.partnerId === f.partnerId) || null);
  PartnerPlatformFee.findOne = (f) => q(fees.find((x) => String(x.orderId) === String(f.orderId)) || null);
  PartnerPlatformFee.create = async (d) => { const x = wrapDoc({ _id: new mongoose.Types.ObjectId(), ...d }); fees.push(x); return x; };
  PartnerServiceCreditLedger.create = async (d) => { const x = wrapDoc({ _id: new mongoose.Types.ObjectId(), ...d }); ledgers.push(x); return x; };
  PartnerPaymentRecord.create = async (d) => wrapDoc({ _id: new mongoose.Types.ObjectId(), ...d });
  PartnerProofOfDelivery.create = async (d) => { const x = wrapDoc({ _id: new mongoose.Types.ObjectId(), ...d }); pods.push(x); return x; };
  PartnerProofOfDelivery.findOne = (f) => q(pods.find((x) => String(x.orderId) === String(f.orderId)) || null);
  PartnerNotification.create = async (d) => d;
  PartnerAuditLog.create = async (d) => d;

  const hoUser = { _id: new mongoose.Types.ObjectId(), role: "HEAD_OFFICE", fullName: "ServicePay Head Office" };

  // 1. Public onboarding is OFF by default
  await assert.rejects(
    () => lpn.submitPublicPartnerApplication({ body: { companyName: "Blocked Co" } }),
    (e) => e.status === 403 && e.code === "PUBLIC_ONBOARDING_DISABLED"
  );

  // 2. Head Office creates two independent companies (Alpha & Beta)
  const alphaRes = await lpn.headOfficeCreatePartner({
    user: hoUser,
    body: {
      companyName: "Alpha Swift Couriers",
      ownerFullName: "Musa Bello",
      ownerPhone: "08031110000",
      email: "owner@alphaswift.ng",
      officeAddress: "12 Kano Road",
      state: "Kano",
      lga: "Nassarawa",
      freeTrialDays: 0, // Test paid billing immediately
    },
  });
  const betaRes = await lpn.headOfficeCreatePartner({
    user: hoUser,
    body: {
      companyName: "Beta Metro Logistics",
      ownerFullName: "Ngozi Eze",
      ownerPhone: "08052220000",
      email: "owner@betametro.ng",
      officeAddress: "8 Allen Avenue",
      state: "Lagos",
      lga: "Ikeja",
      freeTrialDays: 30, // Free trial active
    },
  });

  // Top up Alpha with NGN 1000 service credits
  const topup = await lpn.creditPartnerServiceCredits({ partnerId: alphaRes.partner.partnerId, amountNgn: 1000, actor: hoUser });
  assert.equal(topup.partnerBalance, 1000);

  const alphaOwner = members.find((m) => m.partnerId === alphaRes.partner.partnerId);
  const betaOwner = members.find((m) => m.partnerId === betaRes.partner.partnerId);
  const alphaPartner = partners.find((p) => p.partnerId === alphaRes.partner.partnerId);
  const betaPartner = partners.find((p) => p.partnerId === betaRes.partner.partnerId);

  // 3. Create order for Alpha + test duplicate prevention (idempotency / offline draft sync)
  const o1 = await lpn.createPartnerOrder({
    tenantPartnerId: alphaPartner.partnerId,
    partner: alphaPartner,
    partnerMember: alphaOwner,
    body: {
      clientDraftId: "draft-alpha-1",
      senderName: "Aliyu Garba",
      senderPhone: "08034445555",
      senderAddress: "15 Zoo Road, Kano",
      receiverName: "Tunde Bakare",
      receiverPhone: "08096667777",
      receiverAddress: "22 Victoria Island, Lagos",
      pickupState: "Kano",
      destinationState: "Lagos",
      packageDescription: "Electronics Parcel",
      deliveryPrice: 5000,
      prohibitedItemsDeclarationAccepted: true,
      paymentMethod: "CASH",
      paymentStatus: "PAID",
    },
  });
  assert.equal(o1.deduplicated, false);

  const o1Dup = await lpn.createPartnerOrder({
    tenantPartnerId: alphaPartner.partnerId,
    partner: alphaPartner,
    partnerMember: alphaOwner,
    body: { clientDraftId: "draft-alpha-1", senderName: "Aliyu Garba" },
  });
  assert.equal(o1Dup.deduplicated, true);
  assert.equal(o1Dup.order.trackingNumber, o1.order.trackingNumber);

  // 4. Cross-Tenant Isolation: Beta CANNOT transition or touch Alpha's order!
  await assert.rejects(
    () => lpn.transitionOrderStatus({
      tenantPartnerId: betaPartner.partnerId,
      partner: betaPartner,
      partnerMember: betaOwner,
      params: { id: o1.order._id },
      body: { status: "PACKAGE_PICKED_UP" },
    }),
    (e) => e.status === 404
  );

  // 5. Invalid status transition rejected + POD required for DELIVERED
  await assert.rejects(
    () => lpn.transitionOrderStatus({
      tenantPartnerId: alphaPartner.partnerId,
      partner: alphaPartner,
      partnerMember: alphaOwner,
      params: { id: o1.order._id },
      body: { status: "DELIVERED" },
    }),
    (e) => e.code === "INVALID_STATUS_TRANSITION"
  );

  // Valid lifecycle progression -> DELIVERED -> charges NGN 50 ONCE!
  await lpn.transitionOrderStatus({ tenantPartnerId: alphaPartner.partnerId, partner: alphaPartner, partnerMember: alphaOwner, params: { id: o1.order._id }, body: { status: "PACKAGE_PICKED_UP" } });
  await lpn.transitionOrderStatus({ tenantPartnerId: alphaPartner.partnerId, partner: alphaPartner, partnerMember: alphaOwner, params: { id: o1.order._id }, body: { status: "OUT_FOR_DELIVERY" } });
  const done = await lpn.transitionOrderStatus({
    tenantPartnerId: alphaPartner.partnerId,
    partner: alphaPartner,
    partnerMember: alphaOwner,
    params: { id: o1.order._id },
    body: { status: "DELIVERED", proofOfDelivery: { receiverName: "Tunde Bakare", otp: o1.deliveryOtp } },
  });
  assert.equal(done.order.status, "DELIVERED");
  assert.equal(done.proofOfDelivery.otpVerified, true);
  assert.equal(done.billing.fee.feeAmountNgn, 50);
  assert.equal(alphaPartner.serviceCreditBalance, 950);

  // Duplicate fee protection: calling chargePlatformFeeOnce again NEVER double-charges!
  const dupFee = await lpn.chargePlatformFeeOnce({ partner: alphaPartner, order: o1.order });
  assert.equal(dupFee.alreadyCharged, true);
  assert.equal(alphaPartner.serviceCreditBalance, 950);

  // 6. Privacy-safe public tracking hides full addresses, private phone numbers, and financial amounts
  const pub = await lpn.getPublicTracking({ trackingNumber: o1.order.trackingNumber });
  assert.equal(pub.currentStatus, "DELIVERED");
  assert.equal(pub.proofOfDeliveryStatus, "CONFIRMED (OTP)");
  assert.equal(pub.senderAddress, undefined);
  assert.equal(pub.receiverAddress, undefined);
  assert.equal(pub.totalAmount, undefined);

  // 7. Partner Suspension revokes sessions (increments tokenVersion)
  const beforeTv = alphaOwner.tokenVersion;
  await lpn.headOfficeUpdatePartnerStatus({ params: { partnerId: alphaPartner.partnerId }, body: { status: "SUSPENDED", reason: "Compliance check" }, user: hoUser });
  assert.equal(alphaOwner.tokenVersion, beforeTv + 1);
});
