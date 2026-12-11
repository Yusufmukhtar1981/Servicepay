const express = require("express");
const customerPush = require("../controllers/customerPush.controller");
const router = express.Router();

const {
  getMyNotifications,
  getUnreadCount,
  getNotificationDetail,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  deleteAllNotifications,
  sendNotificationToUser,
  sendNotificationToAll,
} = require("../controllers/notification.controller");

const { protect, adminOnly } = require("../middleware/auth.middleware");
const customerExperience = require("../controllers/customerExperience.controller");

// Customer
router.post("/register-token", protect, customerPush.register);
router.delete("/remove-token", protect, customerPush.remove);
router.get("/manual-push/:id", protect, customerPush.manualDetail);
router.post("/manual-push/:id/receipt", protect, customerPush.manualReceipt);
router.get("/customer-settings", protect, customerExperience.getSettings);
router.patch("/customer-settings", protect, customerExperience.updateSettings);
router.post("/wallet-credit-alerts/next", protect, customerExperience.nextAlert);
router.get("/", protect, getMyNotifications);
router.get("/unread-count", protect, getUnreadCount);
router.get("/:id", protect, getNotificationDetail);
router.put("/read-all", protect, markAllAsRead);
router.put("/read/:id", protect, markAsRead);
router.delete("/:id", protect, deleteNotification);
router.delete("/", protect, deleteAllNotifications);

// Admin
router.post("/send", protect, adminOnly("HEAD_OFFICE"), sendNotificationToUser);
router.post("/broadcast", protect, adminOnly("HEAD_OFFICE"), sendNotificationToAll);

module.exports = router;