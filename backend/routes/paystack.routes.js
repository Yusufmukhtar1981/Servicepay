const express = require("express");
const router = express.Router();

const {
  initializePayment,
  verifyPayment,
  handleCallback,
  handleWebhook,
} = require("../controllers/paystack.controller");

const {
  protect,
} = require("../middleware/auth.middleware");

router.post("/initialize", protect, initializePayment);
router.post("/verify", protect, verifyPayment);
router.get("/callback", handleCallback);
router.post("/webhook", handleWebhook);

module.exports = router;