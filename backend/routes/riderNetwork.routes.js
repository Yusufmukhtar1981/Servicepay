"use strict";
const express = require("express");
const multer = require("multer");
const { protect } = require("../middleware/auth.middleware");
const { loadStaffRole } = require("../middleware/staffPermission.middleware");
const { registrationRateLimit } = require("../middleware/registrationRateLimit.middleware");
const service = require("../services/riderNetwork.service");

const router = express.Router();
const wrap = (fn, status = 200) => async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    res.status(status).json({ success: true, data: await fn(req) });
  } catch (error) {
    const code = error.status || error.statusCode || 500;
    if (code >= 500 && code !== 503) console.error("[RIDER_NETWORK]", error);
    res.status(code).json({ success: false, ...(error.code && typeof error.code === "string" ? { code: error.code } : {}),
      message: code >= 500 && code !== 503 ? "The request could not be completed. Please try again." : error.message });
  }
};

const uploads = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 4, fields: 20, fieldSize: 2000 } })
  .fields(["profilePhoto", "identityDocument", "drivingLicence", "vehicleDocument"].map((name) => ({ name, maxCount: 1 })));
const receive = (req, res, next) => uploads(req, res, (error) => error
  ? res.status(400).json({ success: false, message: "Each document must be a single file of 8 MB or less." })
  : next());

router.post("/apply", registrationRateLimit, receive, wrap((req) => service.apply(req), 201));

router.get("/me", protect, wrap(service.me));
router.get("/marketplace", protect, wrap(service.listOpen));
router.post("/marketplace/:id/accept", protect, wrap(service.acceptOpen));
router.get("/remittances", protect, wrap(service.myRemittances));
router.post("/deliveries/:id/remittance", protect, wrap(service.declareRemittance));

const staff = [protect, loadStaffRole];
router.get("/admin/riders", staff, wrap(service.listRiders));
router.get("/admin/riders/:id", staff, wrap(service.profile));
router.post("/admin/riders/:id/office", staff, wrap(service.assignOffice));
router.delete("/admin/riders/:id/office", staff, wrap(service.removeOffice));
router.post("/admin/riders/:id/decision", staff, wrap(service.decide));
router.post("/admin/riders/:id/status", staff, wrap(service.setStatus));
router.get("/admin/orders", staff, wrap(service.monitor));
router.post("/admin/orders/:id/reassign", staff, wrap(service.reassign));
router.post("/admin/orders/:id/reject-remittance", staff, wrap(service.rejectRemittance));
router.get("/admin/settings", staff, wrap(service.getSettings));
router.put("/admin/settings", staff, wrap(service.putSettings));

module.exports = router;
