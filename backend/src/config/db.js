const mongoose = require("mongoose");
const fs = require("fs");
const path = require("path");
const User = require("../models/User");
const Book = require("../models/Book");
const Borrow = require("../models/Borrow");
const ExchangeRequest = require("../models/ExchangeRequest");
const Reservation = require("../models/Reservation");

let dbConnected = false;
let transactionsSupported = false;

async function detectTransactionSupport() {
  try {
    const info = await mongoose.connection.db.admin().command({ hello: 1 });
    transactionsSupported = Boolean(info.setName || info.msg === "isdbgrid");
  } catch {
    transactionsSupported = false;
  }
  return transactionsSupported;
}

async function ensureIndexes() {
  try {
    // Drop legacy unique index on books if it exists without bookType partialFilter
    const existingBookIndexes = await Book.collection.indexes().catch(() => []);
    const legacyBookIdx = existingBookIndexes.find(i => i.name === "unique_book_title_author");
    if (legacyBookIdx) {
      await Book.collection.dropIndex("unique_book_title_author").catch(() => {});
    }

    await Promise.all([
      User.syncIndexes(),
      Book.syncIndexes(),
      Borrow.syncIndexes(),
      ExchangeRequest.syncIndexes(),
      Reservation.syncIndexes()
    ]);
  } catch (err) {
    console.error("Index sync warning:", err.message);
  }
}

async function seedBooksIfEmpty() {
  try {
    const count = await Book.countDocuments();
    if (count === 0) {
      const seedFile = path.join(__dirname, "..", "..", "..", "books.json");
      if (fs.existsSync(seedFile)) {
        const raw = fs.readFileSync(seedFile, "utf-8");
        const books = JSON.parse(raw);
        if (Array.isArray(books) && books.length > 0) {
          const docs = books.map(b => ({
            ...b,
            bookType: b.bookType || "library",
            ownerId: b.ownerId || null
          }));
          await Book.insertMany(docs);
          console.log(`Auto-seeded ${docs.length} initial books from books.json`);
        }
      }
    }
  } catch (err) {
    console.error("Auto-seed error:", err.message);
  }
}

async function connectDB(uri, { seed = true } = {}) {
  if (mongoose.connection.readyState === 1) {
    dbConnected = true;
    return mongoose.connection;
  }

  mongoose.connection.on("disconnected", () => {
    dbConnected = false;
  });
  mongoose.connection.on("connected", () => {
    dbConnected = true;
  });

  await mongoose.connect(uri);
  dbConnected = true;
  await detectTransactionSupport();
  await ensureIndexes();
  if (seed) {
    await seedBooksIfEmpty();
  }
  return mongoose.connection;
}

async function disconnectDB() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.connection.close();
  }
  dbConnected = false;
  transactionsSupported = false;
}

function isDbConnected() {
  return dbConnected && mongoose.connection.readyState === 1;
}

function supportsTransactions() {
  return transactionsSupported;
}

module.exports = {
  connectDB,
  disconnectDB,
  isDbConnected,
  supportsTransactions,
  ensureIndexes,
  seedBooksIfEmpty
};
