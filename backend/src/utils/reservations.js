const Reservation = require("../models/Reservation");
const { RESERVATION_HOLD_HOURS } = require("../config/env");

function computeHoldExpiry(from = new Date()) {
  return new Date(from.getTime() + RESERVATION_HOLD_HOURS * 60 * 60 * 1000);
}

/**
 * Expires any `notified` reservations whose hold window has passed and promotes
 * the oldest `pending` reservation(s) up to the number of freed holds.
 */
async function releaseExpiredHolds(bookId = null, sessionOpts = {}) {
  const now = new Date();
  const filter = { status: "notified", holdExpiresAt: { $lte: now } };
  if (bookId) filter.bookId = bookId;

  const expired = await Reservation.find(filter, { _id: 1, bookId: 1 }, sessionOpts).lean();
  if (expired.length === 0) return [];

  const expiredIds = expired.map(r => r._id);
  await Reservation.updateMany(
    { _id: { $in: expiredIds }, status: "notified" },
    { $set: { status: "expired", expiredAt: now } },
    sessionOpts
  );

  // Count how many holds were freed per book and promote next pending reservation(s)
  const countsByBook = new Map();
  for (const r of expired) {
    const key = String(r.bookId);
    countsByBook.set(key, (countsByBook.get(key) || 0) + 1);
  }

  const promoted = [];
  for (const [bId, count] of countsByBook.entries()) {
    for (let i = 0; i < count; i++) {
      const next = await promoteNextReservation(bId, sessionOpts);
      if (!next) break;
      promoted.push(next);
    }
  }
  return promoted;
}

/**
 * Atomically promotes the oldest `pending` reservation for a book to `notified`
 * with a protected hold window of RESERVATION_HOLD_HOURS.
 */
async function promoteNextReservation(bookId, sessionOpts = {}) {
  const now = new Date();
  return Reservation.findOneAndUpdate(
    { bookId, status: "pending" },
    {
      $set: {
        status: "notified",
        notifiedAt: now,
        holdExpiresAt: computeHoldExpiry(now)
      }
    },
    { new: true, sort: { createdAt: 1 }, ...sessionOpts }
  ).lean();
}

module.exports = {
  computeHoldExpiry,
  releaseExpiredHolds,
  promoteNextReservation
};
