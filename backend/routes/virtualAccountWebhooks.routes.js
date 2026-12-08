"use strict";

const express = require("express");
const router = express.Router();
const {
  handleFincraWebhook,
  handlePaystackWebhook,
} = require("../controllers/virtualAccountWebhooks.controller");

router.post("/fincra", handleFincraWebhook);
router.post("/paystack", handlePaystackWebhook);

module.exports = router;
