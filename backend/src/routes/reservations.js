const express = require("express");
const Book = require("../models/Book");
const Borrow = require("../models/Borrow");
const Reservation = require("../models/Reservation");
const { authenticate } = require("../middleware/auth");
const { writeRateLimiter } = require("../middleware/rateLimit");
const { isValidObjectId } = require("../utils/validation");
const { releaseExpiredHolds, promoteNextReservation } = require("../utils/reservations");

const router = express.Router();

// POST /reservations - Reserve an out-of-stock library book
router.post("/reservations", authenticate, writeRateLimiter, async (req, res, next) => {
  try {
    const { bookId } = req.body || {};
    if (!isValidObjectId(bookId)) {
      return res.status(400).json({ success: false, message: "Valid bookId is required." });
    }

    const book = await Book.findById(bookId).lean();
    if (!book) {
      return res.status(404).json({ success: false, message: "Book not found." });
    }
    if (book.bookType !== "library") {
      return res.status(400).json({
        success: false,
        message: "Reservations are only for library books. Use /exchanges for peer-owned books."
      });
    }
    if (book.availableCopies > 0) {
      return res.status(409).json({
        success: false,
        message: "This book is currently in stock. You can borrow it directly."
      });
    }

    const activeLoan = await Borrow.exists({ userId: req.user._id, bookId, returned: false });
    if (activeLoan) {
      return res.status(409).json({
        success: false,
        message: "You already have an active loan for this book."
      });
    }

    let reservation;
    try {
      reservation = await Reservation.create({
        userId: req.user._id,
        bookId: book._id,
        bookTitle: book.title,
        status: "pending"
      });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(409).json({
          success: false,
          message: "You already have an active reservation for this book."
        });
      }
      throw err;
    }

    const queuePosition = await Reservation.countDocuments({
      bookId: book._id,
      status: "pending",
      createdAt: { $lte: reservation.createdAt }
    });

    return res.status(201).json({
      success: true,
      message: `Reserved "${book.title}". Queue position: #${queuePosition}.`,
      queuePosition,
      reservation
    });
  } catch (err) {
    next(err);
  }
});

// GET /my-reservations - List current user's reservations (expires stale holds lazily)
router.get("/my-reservations", authenticate, async (req, res, next) => {
  try {
    await releaseExpiredHolds();
    const reservations = await Reservation.find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .lean();

    return res.json({ success: true, reservations });
  } catch (err) {
    next(err);
  }
});

async function cancelReservationHandler(req, res, next) {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid reservation ID format." });
    }

    const isAdmin = req.user.role === "admin";
    const snapshot = await Reservation.findById(id).lean();
    if (!snapshot) {
      return res.status(404).json({ success: false, message: "Reservation not found." });
    }
    if (!isAdmin && String(snapshot.userId) !== req.user.id) {
      return res.status(403).json({ success: false, message: "Not authorized to cancel this reservation." });
    }
    if (snapshot.status !== "pending" && snapshot.status !== "notified") {
      return res.status(409).json({
        success: false,
        message: `Cannot cancel reservation in status '${snapshot.status}'.`
      });
    }

    const updated = await Reservation.findOneAndUpdate(
      { _id: id, status: snapshot.status },
      { $set: { status: "cancelled", cancelledAt: new Date() } },
      { new: true }
    ).lean();

    if (!updated) {
      return res.status(409).json({ success: false, message: "Reservation state changed concurrently." });
    }

    // If a notified holder cancelled their hold, promote the next pending reservation
    let nextReservation = null;
    if (snapshot.status === "notified") {
      nextReservation = await promoteNextReservation(snapshot.bookId);
    }

    return res.json({
      success: true,
      message: "Reservation cancelled.",
      reservation: updated,
      nextReservation
    });
  } catch (err) {
    next(err);
  }
}

router.post("/reservations/:id/cancel", authenticate, writeRateLimiter, cancelReservationHandler);
router.delete("/reservations/:id", authenticate, writeRateLimiter, cancelReservationHandler);

module.exports = router;
