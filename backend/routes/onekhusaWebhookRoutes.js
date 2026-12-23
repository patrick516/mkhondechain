// OneKhusa webhook — no admin JWT; authenticated via HMAC signature.
// Mounted with express.raw so the body can be verified before parsing.

const express = require("express");
const router = express.Router();
const {
  handleOneKhusaWebhook,
} = require("../controllers/onekhusaWebhookController");

router.post("/", handleOneKhusaWebhook);

module.exports = router;
