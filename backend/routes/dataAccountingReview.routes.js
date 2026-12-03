"use strict";
const router = require("express").Router();
const { protect, adminOnly } = require("../middleware/auth.middleware");
const { loadStaffRole, requirePermission } = require("../middleware/staffPermission.middleware");
const { STAFF_PERMISSIONS: P } = require("../config/staffPermissions");
const controller = require("../controllers/dataAccountingReview.controller");
router.use(protect, adminOnly("HEAD_OFFICE"), loadStaffRole);
router.get("/", requirePermission(P.TRANSACTIONS_VIEW), controller.list);
router.get("/:id", requirePermission(P.TRANSACTIONS_VIEW), controller.detail);
router.get("/:id/history", requirePermission(P.TRANSACTIONS_VIEW), controller.history);
// Wildcard Head Office access alone is deliberately insufficient to write a
// financial review. The controller independently checks the exact permission.
router.post("/:id/decisions", controller.decide);
module.exports = router;
