const express = require("express");

const {
  getMyTransactions,
  getTransactionById,
  setTransactionVisibility,
} = require(
  "../controllers/transaction.controller"
);

const {
  protect,
} = require("../middleware/auth.middleware");

const router = express.Router();

router.patch("/:id/visibility", protect, setTransactionVisibility);

router.get(
  "/",
  protect,
  getMyTransactions
);

router.get(
  "/:id",
  protect,
  getTransactionById
);

module.exports = router;
