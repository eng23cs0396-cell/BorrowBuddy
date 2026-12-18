const mongoose = require("mongoose");
const app = require("./src/app");
const { PORT, MONGO_URI } = require("./src/config/env");
const { connectDB, disconnectDB } = require("./src/config/db");
const User = require("./src/models/User");
const Book = require("./src/models/Book");
const Borrow = require("./src/models/Borrow");

let server = null;

async function startServer() {
  try {
    await connectDB(MONGO_URI, { seed: true });
    console.log("MongoDB Connected successfully");

    server = app.listen(PORT, () => {
      console.log(`LibShare server running on http://localhost:${PORT}`);
      console.log(`API docs available at http://localhost:${PORT}/api-docs`);
    });

    const shutdown = async (signal) => {
      console.log(`\nReceived ${signal}. Shutting down gracefully...`);
      if (server) {
        await new Promise(resolve => server.close(resolve));
      }
      await disconnectDB();
      process.exit(0);
    };

    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  } catch (err) {
    console.error("Failed to start server:", err.message);
    process.exit(1);
  }
}

if (require.main === module) {
  startServer();
}

module.exports = { app, server, mongoose, connectDB, disconnectDB, User, Book, Borrow };
