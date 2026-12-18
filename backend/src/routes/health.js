const express = require("express");
const { isDbConnected, supportsTransactions } = require("../config/db");

const router = express.Router();

router.get("/health", (req, res) => {
  const dbOk = isDbConnected();
  const statusCode = dbOk ? 200 : 503;

  return res.status(statusCode).json({
    success: dbOk,
    status: dbOk ? "ok" : "degraded",
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
    database: {
      connected: dbOk,
      transactionsSupported: dbOk ? supportsTransactions() : false
    }
  });
});

module.exports = router;
