const mongoose = require("mongoose");
const Delivery = require("../models/delivery.model");
const User = require("../models/user.model");
const {
  DeliveryOffice,
  DeliveryExpense,
  DeliveryCashReconciliation,
} = require("../models/deliveryCenter.models");
const {
  fail,
  normalizeState,
  getTerritoryContext,
  parseDateRange,
  writeDeliveryAudit,
  generateOfficeCode,
  generateManagerCode,
} = require("./deliveryCenter.territory");

const cleanText = (v, max = 200) => String(v ?? "").trim().slice(0, max);
const roundMoney = (v) => Number((Number(v || 0) + Number.EPSILON).toFixed(2));
const escapeRegex = (s) => String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function parseOptionalCoordinates(rawLat, rawLng) {
  const latEmpty = rawLat === undefined || rawLat === null || String(rawLat).trim() === "";
  const lngEmpty = rawLng === undefined || rawLng === null || String(rawLng).trim() === "";
  if (latEmpty && lngEmpty) {
    return { latitude: null, longitude: null };
  }
  if (latEmpty !== lngEmpty) {
    throw fail("Provide both latitude and longitude together, or leave both empty.", 400);
  }
  const lat = Number(rawLat);
  const lng = Number(rawLng);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw fail("Latitude must be a valid number between -90 and 90.", 400);
  }
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
    throw fail("Longitude must be a valid number between -180 and 180.", 400);
  }
  return { latitude: lat, longitude: lng };
}

async function getAuthenticatedManagerAndOffice(req) {
  const userDoc = await User.findById(req.user._id)
    .select("_id fullName name email phone role status profilePhotoUrl managerCode deliveryOfficeId state lga branchId deliveryTerritory")
    .lean();
  const u = userDoc || req.user;
  const managerProfile = {
    _id: u._id,
    managerId: u.managerCode || `SPDM-${String(u._id).slice(-6).toUpperCase()}`,
    fullName: u.fullName || u.name || u.email || "",
    email: u.email || "",
    phone: u.phone || "",
    role: u.role || "",
    status: u.status || "ACTIVE",
    profilePhotoUrl: u.profilePhotoUrl || "",
  };

  const ctx = getTerritoryContext(req);
  const targetOfficeId = ctx.isHeadOffice ? ctx.officeId : (u.deliveryOfficeId || ctx.assignedOfficeId);
  let assignedOffice = null;
  if (targetOfficeId && mongoose.isValidObjectId(targetOfficeId)) {
    const office = await DeliveryOffice.findById(targetOfficeId)
      .populate("managerId", "_id fullName name email phone managerCode status profilePhotoUrl")
      .lean();
    if (office) {
      assignedOffice = {
        _id: office._id,
        officeId: office.officeCode,
        officeCode: office.officeCode,
        name: office.name,
        address: office.address,
        state: office.state,
        lga: office.lga,
        geoLocation: office.geoLocation || { latitude: null, longitude: null, landmark: "" },
        contactPhone: office.contactPhone,
        contactEmail: office.contactEmail || "",
        status: office.status,
        territory: office.territory || { states: [office.state], lgas: [office.lga], allowInterstate: true },
        manager: office.managerId || null,
      };
    }
  }
  return { managerProfile, assignedOffice };
}

async function listOffices(req) {
  const ctx = getTerritoryContext(req);
  const filter = {};
  if (!ctx.isHeadOffice) {
    if (!ctx.assignedOfficeId || !mongoose.isValidObjectId(ctx.assignedOfficeId)) {
      return [];
    }
    filter._id = new mongoose.Types.ObjectId(ctx.assignedOfficeId);
  }
  const offices = await DeliveryOffice.find(filter)
    .populate("managerId", "_id fullName name email phone managerCode status profilePhotoUrl")
    .sort({ createdAt: -1 })
    .lean();
  return offices.map((o) => ({
    ...o,
    officeId: o.officeCode,
  }));
}

async function createOffice(req) {
  const b = req.body || {};
  const name = cleanText(b.name, 160);
  const address = cleanText(b.address, 400);
  const state = normalizeState(b.state);
  const lga = cleanText(b.lga, 120);
  const contactPhone = cleanText(b.contactPhone, 32);
  if (!name || !address || !state || !lga || !contactPhone) {
    throw fail("Office name, address, state, LGA, and contact phone are required.");
  }

  // Prevent duplicate delivery offices with the same name in the same State & LGA
  const duplicate = await DeliveryOffice.findOne({
    state,
    lga: new RegExp(`^${escapeRegex(lga)}$`, "i"),
    name: new RegExp(`^${escapeRegex(name)}$`, "i"),
  }).lean();
  if (duplicate) {
    throw fail(`A delivery office named "${name}" already exists in ${lga}, ${state}.`, 409);
  }

  let officeCode = cleanText(b.officeCode || b.officeId, 32).toUpperCase();
  if (officeCode) {
    const exists = await DeliveryOffice.findOne({ officeCode }).lean();
    if (exists) throw fail(`Delivery office code ${officeCode} already exists.`, 409);
  } else {
    officeCode = generateOfficeCode(state);
    for (let attempt = 0; attempt < 8; attempt++) {
      if (!(await DeliveryOffice.exists({ officeCode }))) break;
      officeCode = generateOfficeCode(state);
    }
  }

  const states = (Array.isArray(b.territoryStates) ? b.territoryStates : [state])
    .map(normalizeState)
    .filter(Boolean);
  if (!states.includes(state)) states.unshift(state);
  const lgas = (Array.isArray(b.territoryLgas) ? b.territoryLgas : [lga])
    .map((x) => cleanText(x, 120))
    .filter(Boolean);

  const { latitude, longitude } = parseOptionalCoordinates(b.latitude, b.longitude);

  const office = await DeliveryOffice.create({
    officeCode,
    name,
    address,
    state,
    lga,
    geoLocation: {
      latitude,
      longitude,
      landmark: cleanText(b.landmark, 200),
    },
    contactPhone,
    contactEmail: cleanText(b.contactEmail, 160).toLowerCase(),
    branchId: mongoose.isValidObjectId(b.branchId) ? b.branchId : null,
    territory: {
      states: [...new Set(states)],
      lgas: [...new Set(lgas)],
      allowInterstate: b.allowInterstate !== false,
    },
    status: "ACTIVE",
    createdBy: req.user._id,
    updatedBy: req.user._id,
  });

  if (mongoose.isValidObjectId(b.managerId)) {
    await assignOrReplaceOfficeManager({
      ...req,
      params: { id: String(office._id) },
      body: { managerId: b.managerId, reason: "Initial manager assignment on office creation" },
    });
  }

  await writeDeliveryAudit(req, {
    action: "DELIVERY_OFFICE_CREATED",
    entityType: "DeliveryOffice",
    entityId: office._id,
    officeId: office._id,
    state,
    summary: `Head Office created delivery office ${name} (${officeCode}) in ${lga}, ${state}`,
    metadata: { officeCode, name, state, lga, contactPhone },
  });

  const fresh = await DeliveryOffice.findById(office._id)
    .populate("managerId", "_id fullName name email phone managerCode status profilePhotoUrl")
    .lean();
  return { ...fresh, officeId: fresh.officeCode };
}

async function updateOffice(req) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) throw fail("Invalid office ID.");
  const office = await DeliveryOffice.findById(id);
  if (!office) throw fail("Delivery office not found.", 404);

  const b = req.body || {};
  if (b.name !== undefined && cleanText(b.name, 160)) office.name = cleanText(b.name, 160);
  if (b.address !== undefined && cleanText(b.address, 400)) office.address = cleanText(b.address, 400);
  if (b.state !== undefined && normalizeState(b.state)) office.state = normalizeState(b.state);
  if (b.lga !== undefined && cleanText(b.lga, 120)) office.lga = cleanText(b.lga, 120);
  if (b.contactPhone !== undefined && cleanText(b.contactPhone, 32)) office.contactPhone = cleanText(b.contactPhone, 32);
  if (b.contactEmail !== undefined) office.contactEmail = cleanText(b.contactEmail, 160).toLowerCase();
  if (b.status && ["ACTIVE", "INACTIVE"].includes(String(b.status).toUpperCase())) {
    office.status = String(b.status).toUpperCase();
  }
  if (b.latitude !== undefined || b.longitude !== undefined || b.landmark !== undefined) {
    const coords =
      b.latitude !== undefined || b.longitude !== undefined
        ? parseOptionalCoordinates(
            b.latitude !== undefined ? b.latitude : office.geoLocation?.latitude,
            b.longitude !== undefined ? b.longitude : office.geoLocation?.longitude
          )
        : {
            latitude: office.geoLocation?.latitude ?? null,
            longitude: office.geoLocation?.longitude ?? null,
          };
    office.geoLocation = {
      latitude: coords.latitude,
      longitude: coords.longitude,
      landmark: b.landmark !== undefined ? cleanText(b.landmark, 200) : office.geoLocation?.landmark || "",
    };
  }
  if (Array.isArray(b.territoryStates) || Array.isArray(b.territoryLgas) || b.allowInterstate !== undefined) {
    const states = Array.isArray(b.territoryStates)
      ? [...new Set(b.territoryStates.map(normalizeState).filter(Boolean))]
      : office.territory?.states || [office.state];
    const lgas = Array.isArray(b.territoryLgas)
      ? [...new Set(b.territoryLgas.map((x) => cleanText(x, 120)).filter(Boolean))]
      : office.territory?.lgas || [office.lga];
    office.territory = {
      states: states.length > 0 ? states : [office.state],
      lgas,
      allowInterstate: b.allowInterstate !== undefined ? Boolean(b.allowInterstate) : office.territory?.allowInterstate !== false,
    };
  }
  office.updatedBy = req.user._id;
  await office.save();

  // Keep assigned manager's territory synced with updated office territory (without altering historical order snapshots!)
  if (office.managerId) {
    await User.updateOne(
      { _id: office.managerId, role: "DELIVERY_MANAGER" },
      {
        $set: {
          state: office.state,
          lga: office.lga,
          "deliveryTerritory.states": office.territory?.states || [office.state],
          "deliveryTerritory.lgas": office.territory?.lgas || [office.lga],
          "deliveryTerritory.allowInterstate": office.territory?.allowInterstate !== false,
        },
      }
    );
  }

  await writeDeliveryAudit(req, {
    action: "DELIVERY_OFFICE_UPDATED",
    entityType: "DeliveryOffice",
    entityId: office._id,
    officeId: office._id,
    state: office.state,
    summary: `Head Office updated delivery office ${office.name} (${office.officeCode}) [${office.status}]`,
    metadata: { officeCode: office.officeCode, status: office.status, state: office.state, lga: office.lga },
  });

  const fresh = await DeliveryOffice.findById(office._id)
    .populate("managerId", "_id fullName name email phone managerCode status profilePhotoUrl")
    .lean();
  return { ...fresh, officeId: fresh.officeCode };
}

async function assignOrReplaceOfficeManager(req) {
  const { id } = req.params;
  const { managerId, reason = "" } = req.body || {};
  if (!mongoose.isValidObjectId(id) || !mongoose.isValidObjectId(managerId)) {
    throw fail("Valid office ID and Delivery Manager ID are required.");
  }

  const [office, newManager] = await Promise.all([
    DeliveryOffice.findById(id),
    User.findOne({ _id: managerId, role: "DELIVERY_MANAGER" }),
  ]);
  if (!office) throw fail("Delivery office not found.", 404);
  if (!newManager) throw fail("Delivery Manager account not found.", 404);

  const now = new Date();
  const prevManagerId = office.managerId ? String(office.managerId) : null;

  // Close out previous manager assignment on this office (historical orders keep their frozen managerSnapshot!)
  if (prevManagerId && prevManagerId !== String(newManager._id)) {
    for (const h of office.managerHistory || []) {
      if (String(h.managerId) === prevManagerId && !h.unassignedAt) {
        h.unassignedAt = now;
        h.reason = cleanText(reason, 200) || "Replaced by Head Office";
      }
    }
    await User.updateOne(
      { _id: prevManagerId, deliveryOfficeId: office._id },
      { $set: { deliveryOfficeId: null } }
    );
  }

  // If newManager was managing another office, cleanly detach them from that prior office's active pointer
  if (newManager.deliveryOfficeId && String(newManager.deliveryOfficeId) !== String(office._id)) {
    const oldOffice = await DeliveryOffice.findById(newManager.deliveryOfficeId);
    if (oldOffice && String(oldOffice.managerId) === String(newManager._id)) {
      for (const h of oldOffice.managerHistory || []) {
        if (String(h.managerId) === String(newManager._id) && !h.unassignedAt) {
          h.unassignedAt = now;
          h.reason = cleanText(reason, 200) || `Transferred to ${office.name} (${office.officeCode})`;
        }
      }
      oldOffice.managerId = null;
      oldOffice.updatedBy = req.user._id;
      await oldOffice.save();
    }
  }

  if (!newManager.managerCode) newManager.managerCode = generateManagerCode();
  newManager.deliveryOfficeId = office._id;
  newManager.state = office.state;
  newManager.lga = office.lga;
  newManager.branchId = office.branchId || newManager.branchId || null;
  newManager.deliveryTerritory = {
    branchIds: office.branchId ? [office.branchId] : (newManager.deliveryTerritory?.branchIds || []),
    states: office.territory?.states?.length ? office.territory.states : [office.state],
    lgas: office.territory?.lgas?.length ? office.territory.lgas : [office.lga],
    allowInterstate: office.territory?.allowInterstate !== false,
    canManagePricing: newManager.deliveryTerritory?.canManagePricing === true,
  };
  await newManager.save();

  office.managerId = newManager._id;
  office.updatedBy = req.user._id;
  office.managerHistory.push({
    managerId: newManager._id,
    managerCode: newManager.managerCode,
    managerName: newManager.fullName || newManager.name || newManager.email,
    assignedAt: now,
    unassignedAt: null,
    reason: cleanText(reason, 200) || (prevManagerId ? "Manager replaced by Head Office" : "Manager assigned by Head Office"),
    changedBy: req.user._id,
  });
  await office.save();

  await writeDeliveryAudit(req, {
    action: prevManagerId ? "OFFICE_MANAGER_REPLACED" : "OFFICE_MANAGER_ASSIGNED",
    entityType: "DeliveryOffice",
    entityId: office._id,
    officeId: office._id,
    state: office.state,
    summary: `Assigned ${newManager.fullName || newManager.email} (${newManager.managerCode}) to office ${office.name} (${office.officeCode})`,
    metadata: { officeCode: office.officeCode, managerId: newManager._id, previousManagerId: prevManagerId, reason },
  });

  const fresh = await DeliveryOffice.findById(office._id)
    .populate("managerId", "_id fullName name email phone managerCode status profilePhotoUrl")
    .lean();
  return { ...fresh, officeId: fresh.officeCode };
}

async function transferManagerBetweenOffices(req) {
  const managerId = req.params.id;
  const { targetOfficeId, reason = "" } = req.body || {};
  if (!mongoose.isValidObjectId(managerId) || !mongoose.isValidObjectId(targetOfficeId)) {
    throw fail("Valid manager ID and target office ID are required.");
  }
  const result = await assignOrReplaceOfficeManager({
    ...req,
    params: { id: String(targetOfficeId) },
    body: {
      managerId,
      reason: cleanText(reason, 200) || "Manager transferred between offices by Head Office",
    },
  });
  return result;
}

async function getOfficePerformanceComparison(req) {
  const range = parseDateRange(req.query);
  const dateFilter = range.start ? { createdAt: { $gte: range.start, $lte: range.end } } : {};
  const expenseDateFilter = range.start ? { incurredAt: { $gte: range.start, $lte: range.end } } : {};

  const [offices, orders, expenses, riders, reconciliations] = await Promise.all([
    DeliveryOffice.find({})
      .populate("managerId", "_id fullName name email managerCode status")
      .sort({ name: 1 })
      .lean(),
    Delivery.find(dateFilter)
      .select("officeId orderSource status paymentStatus deliveryFee riderCommissionAmount pricingType riderCommissionValue riderCommissionPercentageConfigured")
      .lean(),
    DeliveryExpense.find({ status: { $ne: "VOIDED" }, ...expenseDateFilter })
      .select("officeId amount")
      .lean(),
    User.find({ role: "DELIVERY_RIDER" }).select("_id deliveryOfficeId state status isAvailable").lean(),
    DeliveryCashReconciliation.find({}).select("officeId dateKey variance status").lean(),
  ]);

  const officeStats = new Map();
  for (const o of offices) {
    officeStats.set(String(o._id), {
      _id: o._id,
      officeId: o.officeCode,
      name: o.name,
      state: o.state,
      lga: o.lga,
      status: o.status,
      managerName: o.managerId ? (o.managerId.fullName || o.managerId.name || o.managerId.email) : "Unassigned",
      managerCode: o.managerId?.managerCode || "",
      totalOrders: 0,
      onlineOrders: 0,
      offlineOrders: 0,
      deliveredOrders: 0,
      ridersCount: 0,
      activeRiders: 0,
      revenue: 0,
      collected: 0,
      companyEarnings: 0,
      expenses: 0,
      netProfit: 0,
      reconciliationCount: 0,
      completionRate: 0,
    });
  }

  for (const ord of orders) {
    const key = ord.officeId ? String(ord.officeId) : null;
    if (!key || !officeStats.has(key)) continue;
    const row = officeStats.get(key);
    const fee = Number(ord.deliveryFee || 0);
    row.totalOrders += 1;
    const src = String(ord.orderSource || "ONLINE_APP").toUpperCase();
    if (src === "ONLINE_APP") row.onlineOrders += 1;
    else row.offlineOrders += 1;
    if (ord.status === "DELIVERED") row.deliveredOrders += 1;
    if (ord.status !== "CANCELLED") row.revenue = roundMoney(row.revenue + fee);
    if (ord.paymentStatus === "PAID") {
      row.collected = roundMoney(row.collected + fee);
      const rShare = Number(ord.riderCommissionAmount || 0) || roundMoney((fee * (ord.pricingType === "STANDARD" ? 30 : 40)) / 100);
      row.companyEarnings = roundMoney(row.companyEarnings + Math.max(0, fee - rShare));
    }
  }

  for (const ex of expenses) {
    const key = ex.officeId ? String(ex.officeId) : null;
    if (!key || !officeStats.has(key)) continue;
    officeStats.get(key).expenses = roundMoney(officeStats.get(key).expenses + Number(ex.amount || 0));
  }

  for (const r of riders) {
    const key = r.deliveryOfficeId ? String(r.deliveryOfficeId) : null;
    if (key && officeStats.has(key)) {
      officeStats.get(key).ridersCount += 1;
      if (r.isAvailable && r.status === "ACTIVE") officeStats.get(key).activeRiders += 1;
    }
  }

  for (const rec of reconciliations) {
    const key = rec.officeId ? String(rec.officeId) : null;
    if (key && officeStats.has(key)) officeStats.get(key).reconciliationCount += 1;
  }

  const comparison = [...officeStats.values()].map((row) => ({
    ...row,
    netProfit: roundMoney(row.companyEarnings - row.expenses),
    completionRate: row.totalOrders > 0 ? roundMoney((row.deliveredOrders / row.totalOrders) * 100) : 0,
  }));

  return {
    period: range.period,
    totalOffices: comparison.length,
    activeOffices: comparison.filter((o) => o.status === "ACTIVE").length,
    offices: comparison,
  };
}

module.exports = {
  getAuthenticatedManagerAndOffice,
  listOffices,
  createOffice,
  updateOffice,
  assignOrReplaceOfficeManager,
  transferManagerBetweenOffices,
  getOfficePerformanceComparison,
};
