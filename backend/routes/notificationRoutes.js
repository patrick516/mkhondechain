// In-app notifications — requires admin JWT (same as other /api routes).

const express = require("express");
const router = express.Router();
const {
  listNotifications,
  markRead,
} = require("../controllers/notificationController");

router.get("/", listNotifications);
router.post("/read", markRead);

module.exports = router;
