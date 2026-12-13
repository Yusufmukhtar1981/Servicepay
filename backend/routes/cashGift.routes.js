const express = require("express");
const { protect } = require("../middleware/auth.middleware");
const {
  requireNoRestriction,
  requireSpendableBalance,
} = require("../middleware/accountRestriction.middleware");
const controller = require("../controllers/cashGift.controller");

const router = express.Router();

router.get("/config", protect, controller.getConfig);
router.get("/recipient/:phone", protect, controller.lookupRecipient);
router.post(
  "/send",
  protect,
  requireNoRestriction("BLOCK_OUTGOING_TRANSFERS", "BLOCK_WALLET_DEBIT"),
  requireSpendableBalance,
  controller.sendGift
);

// ServicePay Gift Link endpoints (public preview + authenticated create/claim/cancel)
router.get("/links/public/:token", controller.getPublicGiftLinkPreview);
router.post(
  "/links",
  protect,
  requireNoRestriction("BLOCK_OUTGOING_TRANSFERS", "BLOCK_WALLET_DEBIT"),
  requireSpendableBalance,
  controller.createGiftLink
);
router.post(
  "/links/:token/claim/request-otp",
  protect,
  controller.requestGiftLinkClaimOtp
);
router.post("/links/:token/claim", protect, controller.claimGiftLink);
router.post("/links/:idOrReference/cancel", protect, controller.cancelGiftLink);

router.get("/received", protect, controller.getReceivedGifts);
router.get("/sent", protect, controller.getSentGifts);
router.get("/history", protect, controller.getGiftHistory);
router.get("/status/:reference", protect, controller.getGiftDetails);
router.get("/:idOrReference", protect, controller.getGiftDetails);

module.exports = router;
