const mongoose = require("mongoose");
const { supportsTransactions } = require("../config/db");

/**
 * Runs a callback inside a MongoDB multi-document transaction when supported
 * (replica sets / MongoDB Atlas / mongos). On standalone MongoDB instances,
 * executes the callback with `session = null` so routes rely on atomic
 * conditional updates and explicit rollback logic.
 */
async function runInTransaction(work) {
  if (!supportsTransactions()) {
    return work(null);
  }

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await work(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

module.exports = { runInTransaction };
