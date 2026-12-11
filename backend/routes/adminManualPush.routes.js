const express = require("express");
const crypto = require("node:crypto");
const { requirePermission } = require("../middleware/staffPermission.middleware");
const Request = require("../models/manualPushRequest.model");
const manual = require("../services/manualPush.service");

const sendRateWindow = new Map();
const MAX_SENDS_PER_MINUTE = 10;

function checkRateLimit(actorId) {
  const now = Date.now();
  const key = String(actorId);
  const recent = (sendRateWindow.get(key) || []).filter(ts => now - ts < 60000);
  if (recent.length >= MAX_SENDS_PER_MINUTE) {
    return false;
  }
  recent.push(now);
  sendRateWindow.set(key, recent);
  return true;
}

function createManualRouter({ sender = manual.createSender() } = {}) {
  const router = express.Router();
  // Mounted after the existing Admin JWT, staff-role and GLOBAL scope checks.
  router.use("/manual-send", (req, res, next) => req.user?.role === "HEAD_OFFICE" ? next() :
    res.status(403).json({ success: false, message: "Head Office manual-notification authority is required." }));
  const wrap = fn => async (req, res) => {
    try { await fn(req, res); }
    catch (error) { res.status(error.status || 503).json({ success: false,
      message: error.status ? error.message : "Unable to confirm this manual request. Keep its request key.",
      outcomeUnknown: error.outcomeUnknown === true }); }
  };
  router.get("/manual-send", requirePermission("notifications.view"), wrap(async (req, res) => {
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const rows = await Request.find({})
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    res.json({
      success: true,
      requests: rows.map(row => ({
        ...manual.view(row),
        title: row.title,
        message: row.message,
        audience: row.audience,
        createdAt: row.createdAt,
        completedAt: row.completedAt,
      })),
    });
  }));
  router.post("/manual-send", requirePermission("notifications.send"), wrap(async (req, res) => {
    if (!checkRateLimit(req.user._id)) {
      return res.status(429).json({ success: false, message: "Too many notification sends. Please wait a minute before trying again." });
    }
    const result = await sender.send(req.body || {}, req.user);
    res.status(result.request.status === "SENDING" ? 202 : 200).json({ success: true, ...result });
  }));
  router.post("/manual-send/:id/retry", requirePermission("notifications.send"), wrap(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(400).json({ success: false, message: "Invalid request." });
    if (!checkRateLimit(req.user._id)) {
      return res.status(429).json({ success: false, message: "Too many notification sends. Please wait a minute." });
    }
    const prior = await Request.findById(req.params.id).lean();
    if (!prior) return res.status(404).json({ success: false, message: "Manual request not found." });
    const targetUserIds = [...new Set((prior.targets || []).map(t => String(t.userId)))].slice(0, 500);
    if (!targetUserIds.length) {
      return res.status(400).json({ success: false, message: "This request has no retryable customer targets." });
    }
    const retryKey = `retry_${crypto.randomBytes(12).toString("hex")}`;
    const result = await sender.send({
      title: prior.title,
      message: prior.message,
      audience: prior.audience === "SELECTED_CUSTOMERS"
        ? { kind: "SELECTED_CUSTOMERS", userIds: targetUserIds }
        : { kind: prior.audience },
      confirmation: true,
      idempotencyKey: retryKey,
    }, req.user);
    res.status(result.request.status === "SENDING" ? 202 : 200).json({ success: true, retriedFrom: String(prior._id), ...result });
  }));
  router.get("/manual-send/:id", requirePermission("notifications.view"), wrap(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) return res.status(400).json({ success: false, message: "Invalid request." });
    const record = await Request.findOne({ _id: req.params.id, createdBy: req.user._id }).lean();
    if (!record) return res.status(404).json({ success: false, message: "Manual request not found." });
    res.json({ success: true, request: manual.view(record) });
  }));
  return router;
}
module.exports = { createManualRouter };
