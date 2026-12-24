const express = require("express");
const multer = require("multer");

const {
  registerUser,
  loginUser,
  refreshCustomerSession,
  revokeCustomerRefreshSession,
  getProfile,
  getMyReferral,
  validateReferralCode,
  updateProfile,
  changePassword,
  forgotPassword,
  resetPassword,
  updateRiderAvailability,
  updateProfilePhoto,
  requestCustomerActivation,
  verifyCustomerActivation,
} = require("../controllers/auth.controller");

const {
  protect,
} = require("../middleware/auth.middleware");
const {
  referralValidationRateLimit,
} = require("../middleware/referralValidationRateLimit.middleware");
const { registrationRateLimit } = require("../middleware/registrationRateLimit.middleware");
const { passwordRecoveryRateLimit } = require("../middleware/passwordRecoveryRateLimit.middleware");

const router = express.Router();
const customerProfile = require("../controllers/customerProfile.controller");
router.post("/profile/contact/request", protect, customerProfile.requestSelfContact);

const profilePhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
  },
  fileFilter: (req, file, callback) => {
    const mime =
      String(file.mimetype || "").toLowerCase();

    const originalName =
      String(file.originalname || "");

    const hasImageExtension =
      /\.(jpg|jpeg|png|webp|heic|heif)$/i.test(
        originalName
      );

    if (
      mime.startsWith("image/") ||
      (
        mime === "application/octet-stream" &&
        hasImageExtension
      )
    ) {
      callback(null, true);
      return;
    }

    callback(
      new Error(
        "Only image files are allowed.",
      ),
    );
  },
});


router.post(
  "/register",
  registrationRateLimit,
  registerUser
);

router.get(
  "/referral/validate",
  referralValidationRateLimit,
  validateReferralCode
);

router.post(
  "/forgot-password",
  passwordRecoveryRateLimit,
  forgotPassword
);

router.post(
  "/reset-password",
  resetPassword
);

router.post(
  "/customer-activation/request",
  requestCustomerActivation
);

router.post(
  "/customer-activation/verify",
  verifyCustomerActivation
);

router.post(
  "/login",
  loginUser
);

// Signed 256-bit refresh credentials cannot be guessed; bound requests and
// limit attempts before signature verification without adding a collection.
const refreshWindows = new Map();
const limitRefresh = (req, res, next) => {
  const now = Date.now();
  const key = String(req.ip || "");
  let entry = refreshWindows.get(key);
  if (!entry || entry.until <= now) entry = { until: now + 900000, count: 0 };
  if (refreshWindows.size > 10000) refreshWindows.delete(refreshWindows.keys().next().value);
  refreshWindows.set(key, entry);
  if (++entry.count > 50) return res.status(429).json({ success: false, message: "Too many session refresh attempts." });
  return next();
};
router.post("/refresh", limitRefresh, refreshCustomerSession);
router.post("/refresh/revoke", limitRefresh, revokeCustomerRefreshSession);

router.get(
  "/profile",
  protect,
  getProfile
);

router.put(
  "/profile",
  protect,
  updateProfile
);

router.put(
  "/change-password",
  protect,
  changePassword
);

/*
|--------------------------------------------------------------------------
| DELIVERY RIDER AVAILABILITY
|--------------------------------------------------------------------------
*/

router.patch(
  "/rider/availability",
  protect,
  updateRiderAvailability
);


router.get(
  "/referral",
  protect,
  getMyReferral
);



/*
 * Customer profile photo upload.
 * Multipart field name: photo
 */
router.patch(
  "/profile/photo",
  protect,
  profilePhotoUpload.single("photo"),
  updateProfilePhoto
);

module.exports = router;
