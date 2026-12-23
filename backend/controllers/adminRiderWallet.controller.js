const crypto = require("crypto");
const mongoose = require("mongoose");
const User = require("../models/user.model");
const AppSettings = require("../models/appSettings.model");
const RiderWalletLedger = require("../models/riderWalletLedger.model");
const AdminAuditLog = require("../models/adminAuditLog.model");

const text = (value = "") => String(value).trim();
const amountOf = (value) => Number(Number(value).toFixed(2));
const actor = (req) => ({
  id: req.user?._id || req.user?.id,
  name: req.user?.fullName || req.user?.name || "",
  role: text(req.user?.role).toUpperCase(),
});
const isHeadOffice = (req) => ["HEAD_OFFICE", "HEAD_OFFICE_ADMIN", "SUPER_ADMIN", "ADMIN"].includes(actor(req).role);
const audit = (req, action, reason, previousData, newData, metadata, session) => {
  const current = actor(req);
  return AdminAuditLog.create([{
    actorId: current.id, actorRole: current.role, actorName: current.name,
    targetUserId: metadata?.riderId || null, action, reason, previousData, newData, metadata,
    requestMethod: req.method || "", requestPath: req.originalUrl || "", status: "SUCCESSFUL",
  }], { session });
};

const DEFAULT_MIN_WITHDRAWAL = Math.max(Number(process.env.RIDER_MIN_WITHDRAWAL_AMOUNT || 1000), 0);
const DEFAULT_MAX_WITHDRAWAL = Math.max(Number(process.env.RIDER_MAX_WITHDRAWAL_AMOUNT || 500000), DEFAULT_MIN_WITHDRAWAL);
const DEFAULT_WITHDRAWAL_FEE = Math.max(Number(process.env.RIDER_WITHDRAWAL_FEE || 0), 0);

const formatControl = (settings) => {
  const control = settings?.riderWithdrawalControl || {};
  const minW = Number.isFinite(Number(control.minimumWithdrawal)) ? Math.max(0, Number(control.minimumWithdrawal)) : DEFAULT_MIN_WITHDRAWAL;
  const maxW = Number.isFinite(Number(control.maximumWithdrawal)) ? Math.max(minW, Number(control.maximumWithdrawal)) : DEFAULT_MAX_WITHDRAWAL;
  const fee = Number.isFinite(Number(control.withdrawalFee)) ? Math.max(0, Number(control.withdrawalFee)) : DEFAULT_WITHDRAWAL_FEE;
  return {
    enabled: control.enabled !== false,
    minimumWithdrawal: amountOf(minW),
    maximumWithdrawal: amountOf(maxW),
    withdrawalFee: amountOf(fee),
    updatedAt: control.updatedAt || settings?.updatedAt,
    updatedBy: control.updatedBy || null,
    updatedByName: control.updatedByName || "",
  };
};

exports.getWithdrawalControl = async (req, res) => {
  try {
    const settings = await AppSettings.getGlobalSettings();
    return res.json({ success: true, data: formatControl(settings) });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load Rider withdrawal availability." });
  }
};

exports.updateWithdrawalControl = async (req, res) => {
  if (!isHeadOffice(req)) return res.status(403).json({ success: false, message: "Only Head Office can change Rider withdrawal settings." });
  const hasEnabled = typeof req.body.enabled === "boolean";
  const hasMin = req.body.minimumWithdrawal !== undefined && req.body.minimumWithdrawal !== "";
  const hasMax = req.body.maximumWithdrawal !== undefined && req.body.maximumWithdrawal !== "";
  const hasFee = req.body.withdrawalFee !== undefined && req.body.withdrawalFee !== "";
  if (!hasEnabled && !hasMin && !hasMax && !hasFee) {
    return res.status(400).json({ success: false, message: "Provide enabled, minimumWithdrawal, maximumWithdrawal, or withdrawalFee." });
  }
  const session = await mongoose.startSession();
  try {
    let control;
    await session.withTransaction(async () => {
      const settings = await AppSettings.findOne({ key: "GLOBAL_SETTINGS" }).session(session) || await AppSettings.create([{ key: "GLOBAL_SETTINGS" }], { session }).then((items) => items[0]);
      const prev = formatControl(settings);
      const nextEnabled = hasEnabled ? req.body.enabled : prev.enabled;
      const nextMin = hasMin ? Number(req.body.minimumWithdrawal) : prev.minimumWithdrawal;
      const nextMax = hasMax ? Number(req.body.maximumWithdrawal) : prev.maximumWithdrawal;
      const nextFee = hasFee ? Number(req.body.withdrawalFee) : prev.withdrawalFee;
      if (!Number.isFinite(nextMin) || nextMin < 0) throw Object.assign(new Error("minimumWithdrawal must be a non-negative number."), { statusCode: 400 });
      if (!Number.isFinite(nextMax) || nextMax < nextMin) throw Object.assign(new Error("maximumWithdrawal must be greater than or equal to minimumWithdrawal."), { statusCode: 400 });
      if (!Number.isFinite(nextFee) || nextFee < 0) throw Object.assign(new Error("withdrawalFee must be a non-negative number."), { statusCode: 400 });
      const current = actor(req);
      settings.riderWithdrawalControl = {
        enabled: nextEnabled,
        minimumWithdrawal: amountOf(nextMin),
        maximumWithdrawal: amountOf(nextMax),
        withdrawalFee: amountOf(nextFee),
        updatedAt: new Date(),
        updatedBy: current.id,
        updatedByName: current.name,
      };
      await settings.save({ session });
      control = formatControl(settings);
      await audit(
        req,
        "RIDER_WITHDRAWAL_TOGGLE_UPDATED",
        text(req.body.reason) || "Updated Rider withdrawal settings.",
        { enabled: prev.enabled, minimumWithdrawal: prev.minimumWithdrawal, maximumWithdrawal: prev.maximumWithdrawal, withdrawalFee: prev.withdrawalFee },
        { enabled: control.enabled, minimumWithdrawal: control.minimumWithdrawal, maximumWithdrawal: control.maximumWithdrawal, withdrawalFee: control.withdrawalFee },
        control,
        session
      );
    });
    return res.json({ success: true, message: `Rider withdrawal settings updated (${control.enabled ? "enabled" : "disabled"}).`, data: control });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message || "Unable to update Rider withdrawal settings." });
  } finally { await session.endSession(); }
};

exports.adjustRiderWallet = async (req, res) => {
  if (!isHeadOffice(req)) return res.status(403).json({ success: false, message: "Only Head Office can adjust Rider wallets." });
  const commissionControl = require("../config/commissionControl");
  if (!(await commissionControl.isRoleEnabled("DELIVERY_RIDER"))) {
    return res.status(503).json({ success: false, code: commissionControl.CODE, message: "Delivery Rider commission adjustments are currently disabled by Head Office." });
  }
  const riderId = text(req.params.id);
  const action = text(req.body.action).toUpperCase();
  const amount = amountOf(req.body.amount);
  const reason = text(req.body.reason);
  const note = text(req.body.note || req.body.reference);
  if (!mongoose.Types.ObjectId.isValid(riderId)) return res.status(400).json({ success: false, message: "Invalid rider ID." });
  if (!["CREDIT", "DEBIT"].includes(action) || !Number.isFinite(amount) || amount <= 0 || !reason) return res.status(400).json({ success: false, message: "Action, positive amount, and reason are required." });
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      const rider = await User.findOne({ _id: riderId, role: "DELIVERY_RIDER" }).session(session);
      if (!rider) throw Object.assign(new Error("Delivery Rider was not found."), { statusCode: 404 });
      const oldBalance = amountOf(rider.pendingRiderSettlement);
      const filter = { _id: rider._id, role: "DELIVERY_RIDER", ...(action === "DEBIT" ? { pendingRiderSettlement: { $gte: amount } } : {}) };
      const updated = await User.findOneAndUpdate(filter, { $inc: { pendingRiderSettlement: action === "CREDIT" ? amount : -amount } }, { new: true, session });
      if (!updated) throw Object.assign(new Error("Rider available balance is insufficient for this debit."), { statusCode: 422 });
      const reference = `RIDER-ADJ-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
      const current = actor(req);
      await RiderWalletLedger.create([{
        riderId: rider._id, type: action === "CREDIT" ? "ADMIN_CREDIT" : "ADMIN_DEBIT", direction: action,
        amount, oldBalance, newBalance: amountOf(updated.pendingRiderSettlement), reference, reason,
        adminId: current.id, adminName: current.name, metadata: { note },
      }], { session });
      await audit(req, action === "CREDIT" ? "RIDER_WALLET_CREDITED" : "RIDER_WALLET_DEBITED", reason,
        { pendingRiderSettlement: oldBalance }, { pendingRiderSettlement: amountOf(updated.pendingRiderSettlement) },
        { riderId: String(rider._id), amount, reference, note }, session);
      result = { rider: updated, oldBalance, reference };
    });
    return res.json({ success: true, message: action === "CREDIT" ? "Rider wallet credited successfully" : "Rider wallet debited successfully", data: { reference: result.reference, availableBalance: amountOf(result.rider.pendingRiderSettlement) } });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false, message: error.message || "Unable to adjust Rider wallet." });
  } finally { await session.endSession(); }
};

exports.getCommissionRoleControls = async (req, res) => {
  try {
    const commissionControl = require("../config/commissionControl");
    const settings = await AppSettings.getGlobalSettings();
    const raw = settings?.commissionRoleControls || {};
    const controls = commissionControl.setRoleControlsCache(raw);
    return res.json({
      success: true,
      data: {
        ...controls,
        updatedAt: raw.updatedAt || settings?.updatedAt || null,
        updatedBy: raw.updatedBy || null,
        updatedByName: raw.updatedByName || "",
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Unable to load role-specific commission controls." });
  }
};

exports.updateCommissionRoleControls = async (req, res) => {
  if (!isHeadOffice(req)) {
    return res.status(403).json({ success: false, message: "Only Head Office can update role commission controls." });
  }
  const commissionControl = require("../config/commissionControl");
  const updates = {};
  for (const key of commissionControl.ROLE_KEYS) {
    if (typeof req.body?.[key] === "boolean") updates[key] = req.body[key];
  }
  if (Object.keys(updates).length === 0) {
    return res.status(400).json({
      success: false,
      message: `Provide at least one boolean role control (${commissionControl.ROLE_KEYS.join(", ")}).`,
    });
  }
  const session = await mongoose.startSession();
  try {
    let savedControls;
    await session.withTransaction(async () => {
      const settings =
        (await AppSettings.findOne({ key: "GLOBAL_SETTINGS" }).session(session)) ||
        (await AppSettings.create([{ key: "GLOBAL_SETTINGS" }], { session }).then((items) => items[0]));
      const previous = commissionControl.coerceRoleControls(settings.commissionRoleControls || {});
      const next = { ...previous, ...updates };
      const current = actor(req);
      settings.commissionRoleControls = {
        ...next,
        updatedAt: new Date(),
        updatedBy: current.id,
        updatedByName: current.name,
      };
      await settings.save({ session });
      savedControls = next;
      await audit(
        req,
        "COMMISSION_ROLE_CONTROLS_UPDATED",
        text(req.body.reason) || "Updated independent role-specific commission controls.",
        previous,
        next,
        { updates },
        session
      );
    });
    commissionControl.setRoleControlsCache(savedControls);
    return res.json({
      success: true,
      message: "Role-specific commission controls updated successfully.",
      data: savedControls,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Unable to update role-specific commission controls.",
    });
  } finally {
    await session.endSession();
  }
};

exports.getMissedRiderCommissionAuditReport = async (req, res) => {
  if (!isHeadOffice(req)) {
    return res.status(403).json({ success: false, message: "Only Head Office can view the rider commission audit report." });
  }
  try {
    const Delivery = require("../models/delivery.model");
    const KekeRide = require("../models/kekeRide.model");
    const [uncreditedDeliveries, zeroEarningKekeRides] = await Promise.all([
      Delivery.find({
        status: "DELIVERED",
        paymentStatus: "PAID",
        assignedRiderId: { $ne: null },
        deliveryFee: { $gt: 0 },
        riderCommissionCredited: { $ne: true },
      })
        .select("_id trackingNumber assignedRiderId deliveryFee pricingType riderCommissionType riderCommissionValue riderCommissionPercentageConfigured riderCommissionAmount createdAt deliveredAt")
        .sort({ deliveredAt: -1 })
        .limit(500)
        .lean(),
      KekeRide.find({
        status: "COMPLETED",
        paymentStatus: "PAID",
        driverId: { $ne: null },
        totalFare: { $gt: 0 },
        $or: [{ driverEarning: { $lte: 0 } }, { driverEarning: { $exists: false } }],
      })
        .select("_id rideReference driverId totalFare servicePayCommission driverEarning paymentMethod completedAt createdAt")
        .sort({ completedAt: -1 })
        .limit(500)
        .lean()
        .catch(() => []),
    ]);

    const deliveryRefs = uncreditedDeliveries.map((d) => `RIDER-DEL-${d._id}-EARNING`);
    const kekeRefs = zeroEarningKekeRides.map((r) => `RIDER-KEKE-${r._id}-EARNING`);
    const existingLedger = await RiderWalletLedger.find({
      reference: { $in: [...deliveryRefs, ...kekeRefs] },
    }).select("reference").lean();
    const ledgerSet = new Set(existingLedger.map((l) => l.reference));

    const missedDeliveries = uncreditedDeliveries
      .filter((d) => !ledgerSet.has(`RIDER-DEL-${d._id}-EARNING`))
      .map((d) => ({
        orderId: d._id,
        trackingNumber: d.trackingNumber,
        riderId: d.assignedRiderId,
        deliveryFee: amountOf(d.deliveryFee || 0),
        recordedCommissionAmount: amountOf(d.riderCommissionAmount || 0),
        deliveredAt: d.deliveredAt || d.createdAt,
      }));

    const missedKekeRides = zeroEarningKekeRides
      .filter((r) => !ledgerSet.has(`RIDER-KEKE-${r._id}-EARNING`))
      .map((r) => ({
        rideId: r._id,
        rideReference: r.rideReference,
        driverId: r.driverId,
        totalFare: amountOf(r.totalFare || 0),
        paymentMethod: r.paymentMethod || "",
        completedAt: r.completedAt || r.createdAt,
      }));

    return res.json({
      success: true,
      readOnlyAudit: true,
      note: "Auditable read-only report only. No historical balances have been modified automatically.",
      summary: {
        missedDeliveryCount: missedDeliveries.length,
        missedKekeRideCount: missedKekeRides.length,
        totalAffectedOrders: missedDeliveries.length + missedKekeRides.length,
      },
      missedDeliveries,
      missedKekeRides,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Unable to generate rider commission reconciliation audit report.",
    });
  }
};