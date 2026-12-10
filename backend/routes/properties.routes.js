const express = require("express");
const jwt = require("jsonwebtoken");
const multer = require("multer");

const { protect } = require("../middleware/auth.middleware");
const { requireTransactionPin } = require("../middleware/transactionPin.middleware");
const User = require("../models/user.model");
const controller = require("../controllers/properties.controller");
const { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } = require("../services/propertyMedia.service");

const router = express.Router();

// Optional JWT attachment for public browse/details so logged-in favorites & owner preview work
async function optionalAuth(req, _res, next) {
  try {
    const authHeader = String(req.headers.authorization || "");
    if (!authHeader.startsWith("Bearer ")) return next();
    const token = authHeader.slice(7).trim();
    if (!token || !process.env.JWT_SECRET) return next();
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const id = decoded?.id || decoded?._id || decoded?.userId;
    if (id) {
      const user = await User.findById(id).select("_id role fullName name email phone").lean();
      if (user) req.user = user;
    }
  } catch (_) {
    // Public endpoints still succeed even if an expired/invalid token was sent
  }
  return next();
}

// Lightweight sliding-window anti-spam limiter for inquiries & fraud reports
function createSimpleLimiter({ windowMs, max, message }) {
  const buckets = new Map();
  return (req, res, next) => {
    const key = String(req.user?._id || req.ip || "anon");
    const now = Date.now();
    const cutoff = now - windowMs;
    const arr = (buckets.get(key) || []).filter((t) => t > cutoff);
    if (arr.length >= max) {
      return res.status(429).json({
        success: false,
        code: "RATE_LIMITED",
        message,
      });
    }
    arr.push(now);
    buckets.set(key, arr);
    if (buckets.size > 5000) {
      for (const [k, v] of buckets.entries()) {
        if (!v.length || v[v.length - 1] <= cutoff) buckets.delete(k);
      }
    }
    return next();
  };
}

const inquiryLimiter = createSimpleLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  message: "Too many property inquiries sent recently. Please try again in a few minutes.",
});

const reportLimiter = createSimpleLimiter({
  windowMs: 60 * 60 * 1000,
  max: 10,
  message: "Too many listing reports submitted recently. Please wait before submitting another.",
});

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
});

const videoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VIDEO_BYTES, files: 1 },
});

function runUpload(middleware, maxLabel) {
  return (req, res, next) => {
    middleware(req, res, (err) => {
      if (!err) return next();
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({
          success: false,
          code: "FILE_TOO_LARGE",
          message: `Uploaded file exceeds the maximum allowed size (${maxLabel}).`,
        });
      }
      return res.status(400).json({
        success: false,
        code: "INVALID_UPLOAD",
        message: err.message || "Invalid file upload request.",
      });
    });
  };
}

// Public / customer browse routes
router.get("/", optionalAuth, controller.searchProperties);
router.get("/pricing", controller.getPricingPublic);

// Authenticated customer favorites
router.get("/favorites", protect, controller.listFavorites);

// Authenticated Agent / Owner routes (placed before /:id to avoid route shadowing)
router.post("/agent/register", protect, controller.registerOrUpdateAgent);
router.put("/agent/profile", protect, controller.registerOrUpdateAgent);
router.get("/agent/dashboard", protect, controller.getAgentDashboard);
router.post("/agent/inquiries/:inquiryId/reply", protect, controller.replyToInquiry);

// Secure media upload endpoints
router.post("/upload/image", protect, runUpload(imageUpload.single("file"), "5 MB"), controller.uploadImage);
router.post("/upload/video", protect, runUpload(videoUpload.single("file"), "30 MB"), controller.uploadVideo);

// Server-side verified monetization (Transaction PIN + idempotencyKey required)
router.post("/payments", protect, requireTransactionPin, controller.payForListingService);

// Listing CRUD
router.post("/", protect, controller.createListing);
router.get("/:id", optionalAuth, controller.getPropertyDetails);
router.put("/:id", protect, controller.updateListing);
router.delete("/:id", protect, controller.deleteListing);

// Customer interaction routes on a specific property
router.post("/:id/favorite", protect, controller.toggleFavorite);
router.post("/:id/inquiries", protect, inquiryLimiter, controller.submitInquiry);
router.post("/:id/report", protect, reportLimiter, controller.reportProperty);

module.exports = router;
