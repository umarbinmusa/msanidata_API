const express = require("express");
const {
  dataReloadedWebhook,
  assalamWebhook,
  billStack,
} = require("../Controllers/webhooks");
const router = express.Router();
router.post("/assalam", assalamWebhook);
// LEGACY — remove once no DataReloaded transactions are in flight.
router.post("/dataReloaded", dataReloadedWebhook);
router.post("/billStack", billStack);

module.exports = router;

