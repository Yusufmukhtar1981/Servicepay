"use strict";
const express = require("express");
const manager = require("../services/marketingManager.service");
const base = require("../services/marketing.service");
const ownerOverride = require("../services/marketingOwnerOverride.service");
const burstLimit = require("../services/marketingManagerRateLimit.service").createLimiter();
const router = express.Router();
const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
router.use(wrap(async (req, res, next) => {
  // Mounted only after existing protect + loadStaffRole. Role checks precede
  // storage probes so non-admin callers cannot inspect manager state.
  manager.admin(req);
  res.set("Cache-Control", "private, no-store");
  next();
}));
router.use(burstLimit);
router.use(wrap(async (req, res, next) => {
  if (!await base.ready()) throw base.fail("Marketing storage is not provisioned. No data was changed.", 503);
  next();
}));
const ok = (res, data, status = 200) => res.status(status).json({ success: true, data });
router.get("/workspace", wrap(async (req, res) => ok(res, await manager.workspace(req))));
router.get("/records/:kind", wrap(async (req, res) => ok(res, await manager.records(req))));
router.post("/records/:kind", wrap(async (req, res) => ok(res, await manager.save(req), 201)));
router.patch("/records/:kind/:id", wrap(async (req, res) => ok(res, await manager.save(req, true))));
router.post("/records/:kind/:id/action", wrap(async (req, res) => ok(res, await manager.action(req))));
router.post("/records/:kind/:id/owner-override", wrap(async (req, res) => ok(res, await ownerOverride.approve(req))));
router.patch("/settings", wrap(async (req, res) => ok(res, await manager.settings(req))));
router.post("/generate", wrap(async (req, res) => ok(res, await manager.generate(req), 201)));
module.exports = router;
