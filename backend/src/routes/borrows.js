const express = require("express");
const Book = require("../models/Book");
const Borrow = require("../models/Borrow");
const Reservation = require("../models/Reservation");
const {
  LOAN_DURATION_DAYS,
  MAX_ACTIVE_BORROWS,
  MAX_RENEWALS,
  FINE_PER_DAY
} = require("../config/env");
const { authenticate, requireRole } = require("../middleware/auth");
const { writeRateLimiter } = require("../middleware/rateLimit");
const { ApiError, isValidObjectId, parsePagination, computeLateDays } = require("../utils/validation");
const { runInTransaction } = require("../utils/transactions");
const { releaseExpiredHolds, promoteNextReservation } = require("../utils/reservations");

const router = express.Router();

function enrichBorrowRecord(borrow) {
  const lateDays = borrow.returned
    ? (borrow.lateDays || 0)
    : computeLateDays(borrow.dueDate);
  const fineAmount = borrow.returned
    ? (borrow.fineAmount || 0)
    : lateDays * FINE_PER_DAY;
  return {
    ...borrow,
    isOverdue: !borrow.returned && lateDays > 0,
    estimatedLateDays: lateDays,
    estimatedFine: fineAmount,
    maxRenewals: MAX_RENEWALS
  };
}

/**
 * POST /borrow/:bookId
 * Enforces:
 * - Library books only (peer books must use /exchanges)
 * - No unpaid fines or overdue active loans
 * - Per-user active borrow limit (MAX_ACTIVE_BORROWS), verified atomically with rollback
 * - No duplicate active loan for the same book (partial unique index)
 * - Atomic copy decrement (availableCopies > 0)
 * - Fulfils user's notified reservation if one exists
 */
router.post("/borrow/:bookId", authenticate, writeRateLimiter, async (req, res, next) => {
  const { bookId } = req.params;

  if (!isValidObjectId(bookId)) {
    return res.status(400).json({ success: false, message: "Invalid book ID format." });
  }

  try {
    const result = await runInTransaction(async (session) => {
      const sessionOpts = session ? { session } : {};
      const now = new Date();

      // Check unpaid fines
      const unpaidFine = await Borrow.exists({
        userId: req.user._id,
        fineAmount: { $gt: 0 },
        finePaid: false
      }).session(session || null);
      if (unpaidFine) {
        throw new ApiError(403, "Borrowing blocked: please settle your unpaid library fines first.");
      }

      // Check overdue active loans
      const overdueActive = await Borrow.findOne(
        { userId: req.user._id, returned: false, dueDate: { $lt: now } },
        { dueDate: 1 },
        sessionOpts
      ).lean();
      if (overdueActive && computeLateDays(overdueActive.dueDate, now) > 0) {
        throw new ApiError(403, "Borrowing blocked: please return your overdue book(s) before borrowing more.");
      }

      // Enforce borrow limit (fast pre-check)
      const activeCount = await Borrow.countDocuments({
        userId: req.user._id,
        returned: false
      }).session(session || null);
      if (activeCount >= MAX_ACTIVE_BORROWS) {
        throw new ApiError(409, `Borrow limit reached (${MAX_ACTIVE_BORROWS} active loans). Return a book first.`);
      }

      // Check duplicate active loan
      const existingBorrow = await Borrow.findOne(
        { userId: req.user._id, bookId, returned: false },
        null,
        sessionOpts
      ).lean();
      if (existingBorrow) {
        throw new ApiError(
          409,
          "You already have an active loan for this book. Please return it before borrowing again."
        );
      }

      // Expire any stale reservation holds on this book before checking copy availability
      await releaseExpiredHolds(bookId, sessionOpts);

      // Protect copies held for other users' unexpired "notified" reservations
      const [userNotifiedHold, otherActiveHolds] = await Promise.all([
        Reservation.findOne(
          { userId: req.user._id, bookId, status: "notified", holdExpiresAt: { $gt: now } },
          { _id: 1 },
          sessionOpts
        ).lean(),
        Reservation.countDocuments({
          bookId,
          userId: { $ne: req.user._id },
          status: "notified",
          holdExpiresAt: { $gt: now }
        }).session(session || null)
      ]);

      // Non-holders can only borrow if unheld copies remain (`availableCopies > otherActiveHolds`)
      const minCopiesNeeded = userNotifiedHold ? 0 : otherActiveHolds;
      const book = await Book.findOneAndUpdate(
        { _id: bookId, bookType: "library", availableCopies: { $gt: minCopiesNeeded } },
        { $inc: { availableCopies: -1 } },
        { new: true, ...sessionOpts }
      );

      if (!book) {
        const existingBook = await Book.findById(bookId, { bookType: 1, availableCopies: 1 }, sessionOpts).lean();
        if (!existingBook) {
          throw new ApiError(404, "Book not found.");
        }
        if (existingBook.bookType === "peer") {
          throw new ApiError(400, "This is a peer-owned book. Use POST /exchanges to request peer lending.");
        }
        if (existingBook.availableCopies > 0 && otherActiveHolds > 0) {
          const earliest = await Reservation.findOne(
            { bookId, userId: { $ne: req.user._id }, status: "notified", holdExpiresAt: { $gt: now } },
            { holdExpiresAt: 1 },
            sessionOpts
          ).sort({ holdExpiresAt: 1 }).lean();
          const until = earliest?.holdExpiresAt ? earliest.holdExpiresAt.toISOString() : "hold expiry";
          throw new ApiError(409, `Available copy is currently held for a reserved user until ${until}.`);
        }
        throw new ApiError(409, "Sorry, this book is currently out of stock. You can place a reservation instead.");
      }

      const borrowDate = new Date();
      const dueDate = new Date(borrowDate);
      dueDate.setDate(dueDate.getDate() + LOAN_DURATION_DAYS);

      let borrow;
      try {
        [borrow] = await Borrow.create(
          [
            {
              userId: req.user._id,
              bookId: book._id,
              bookTitle: book.title,
              borrowDate,
              dueDate,
              renewCount: 0,
              returned: false
            }
          ],
          sessionOpts
        );

        // Deterministic race-safe borrow limit check:
        // Sort active loans by (createdAt, _id) so only the first MAX_ACTIVE_BORROWS win.
        // Unlike a raw count check, two concurrent requests can NEVER both roll themselves back.
        const allowedSlots = await Borrow.find(
          { userId: req.user._id, returned: false },
          { _id: 1 },
          sessionOpts
        )
          .sort({ createdAt: 1, _id: 1 })
          .limit(MAX_ACTIVE_BORROWS)
          .lean();

        const hasSlot = allowedSlots.some(doc => String(doc._id) === String(borrow._id));
        if (!hasSlot) {
          if (!session) {
            await Borrow.deleteOne({ _id: borrow._id });
            await Book.findByIdAndUpdate(bookId, { $inc: { availableCopies: 1 } });
          }
          throw new ApiError(409, `Borrow limit reached (${MAX_ACTIVE_BORROWS} active loans). Return a book first.`);
        }
      } catch (createErr) {
        if (!session && !(createErr instanceof ApiError)) {
          await Book.findByIdAndUpdate(bookId, { $inc: { availableCopies: 1 } });
        }
        if (createErr.code === 11000) {
          throw new ApiError(
            409,
            "You already have an active loan for this book. Please return it before borrowing again."
          );
        }
        throw createErr;
      }

      // Fulfill any active reservation this user had for this book
      await Reservation.findOneAndUpdate(
        { userId: req.user._id, bookId: book._id, status: { $in: ["pending", "notified"] } },
        { $set: { status: "fulfilled", fulfilledAt: new Date() } },
        sessionOpts
      );

      return { book, borrow, dueDate };
    });

    return res.status(200).json({
      success: true,
      message: `Successfully borrowed "${result.book.title}".`,
      dueDate: result.dueDate,
      borrow: enrichBorrowRecord(result.borrow.toObject ? result.borrow.toObject() : result.borrow),
      availableCopies: result.book.availableCopies
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /borrow/:borrowId/renew
 * Extends dueDate by LOAN_DURATION_DAYS atomically if:
 * - Loan belongs to user and is active (not returned)
 * - Not overdue
 * - renewCount < MAX_RENEWALS
 * - No other user has a pending reservation for this book
 */
router.post("/borrow/:borrowId/renew", authenticate, writeRateLimiter, async (req, res, next) => {
  const { borrowId } = req.params;
  if (!isValidObjectId(borrowId)) {
    return res.status(400).json({ success: false, message: "Invalid borrow ID format." });
  }

  try {
    const existing = await Borrow.findById(borrowId).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Loan record not found." });
    }
    if (String(existing.userId) !== req.user.id) {
      return res.status(403).json({ success: false, message: "You can only renew your own loans." });
    }
    if (existing.returned) {
      return res.status(409).json({ success: false, message: "Cannot renew a returned loan." });
    }

    const now = new Date();
    if (computeLateDays(existing.dueDate, now) > 0) {
      return res.status(409).json({ success: false, message: "Cannot renew an overdue loan. Please return it first." });
    }

    if ((existing.renewCount || 0) >= MAX_RENEWALS) {
      return res.status(409).json({
        success: false,
        message: `Maximum renewal limit reached (${MAX_RENEWALS} renewals per loan).`
      });
    }

    const pendingReservation = await Reservation.exists({
      bookId: existing.bookId,
      userId: { $ne: req.user._id },
      status: "pending"
    });
    if (pendingReservation) {
      return res.status(409).json({
        success: false,
        message: "Cannot renew: another user has a pending reservation for this book."
      });
    }

    const msToAdd = LOAN_DURATION_DAYS * 24 * 60 * 60 * 1000;
    const renewed = await Borrow.findOneAndUpdate(
      {
        _id: borrowId,
        userId: req.user._id,
        returned: false,
        renewCount: { $lt: MAX_RENEWALS },
        dueDate: { $gte: new Date(now.getFullYear(), now.getMonth(), now.getDate()) }
      },
      [
        {
          $set: {
            dueDate: { $add: ["$dueDate", msToAdd] },
            renewCount: { $add: [{ $ifNull: ["$renewCount", 0] }, 1] }
          }
        }
      ],
      { new: true, updatePipeline: true }
    ).lean();

    if (!renewed) {
      return res.status(409).json({
        success: false,
        message: "Loan could not be renewed (state changed concurrently). Please refresh and try again."
      });
    }

    return res.json({
      success: true,
      message: `"${renewed.bookTitle}" renewed for ${LOAN_DURATION_DAYS} more days.`,
      dueDate: renewed.dueDate,
      renewCount: renewed.renewCount,
      borrow: enrichBorrowRecord(renewed)
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /return/:borrowId
 * Standalone-MongoDB-safe atomic return:
 * - Marks Borrow returned=true + calculates lateDays & fineAmount.
 * - Increments Book availableCopies (clamped < totalCopies).
 * - If running WITHOUT transactions and the Book update throws or the book is missing,
 *   explicitly rolls Borrow back to returned=false so state never drifts.
 * - Automatically notifies the oldest pending Reservation for the returned book.
 */
router.post("/return/:borrowId", authenticate, writeRateLimiter, async (req, res, next) => {
  const { borrowId } = req.params;

  if (!isValidObjectId(borrowId)) {
    return res.status(400).json({ success: false, message: "Invalid borrow ID format." });
  }

  try {
    const isAdmin = req.user.role === "admin";

    const result = await runInTransaction(async (session) => {
      const sessionOpts = session ? { session } : {};
      const returnDate = new Date();

      const filter = isAdmin
        ? { _id: borrowId, returned: false }
        : { _id: borrowId, userId: req.user._id, returned: false };

      // Compute lateDays/fineAmount inside atomic pipeline transition
      const dueDateTrunc = { $dateTrunc: { date: "$dueDate", unit: "day", timezone: "UTC" } };
      const retDateTrunc = { $dateTrunc: { date: returnDate, unit: "day", timezone: "UTC" } };

      const borrow = await Borrow.findOneAndUpdate(
        filter,
        [
          {
            $set: {
              returned: true,
              returnDate,
              lateDays: {
                $max: [
                  0,
                  { $dateDiff: { startDate: dueDateTrunc, endDate: retDateTrunc, unit: "day" } }
                ]
              }
            }
          },
          {
            $set: {
              fineAmount: { $multiply: ["$lateDays", FINE_PER_DAY] }
            }
          }
        ],
        { new: true, updatePipeline: true, ...sessionOpts }
      );

      if (!borrow) {
        const existing = await Borrow.findById(borrowId, null, sessionOpts).lean();
        if (!existing) {
          throw new ApiError(404, "Loan record not found.");
        }
        if (!isAdmin && String(existing.userId) !== req.user.id) {
          throw new ApiError(403, "You are not authorized to return another user's loan.");
        }
        throw new ApiError(409, "This book has already been returned.");
      }

      // Second write: increment book inventory with explicit rollback on standalone MongoDB
      let updatedBook;
      try {
        updatedBook = await Book.findOneAndUpdate(
          { _id: borrow.bookId, $expr: { $lt: ["$availableCopies", "$totalCopies"] } },
          { $inc: { availableCopies: 1 } },
          { new: true, ...sessionOpts }
        );

        if (!updatedBook) {
          const exists = await Book.exists({ _id: borrow.bookId }).session(session || null);
          if (!exists) {
            throw new ApiError(409, "Book record no longer exists; return rolled back.");
          }
        }
      } catch (bookErr) {
        if (!session) {
          await Borrow.findByIdAndUpdate(borrow._id, {
            $set: { returned: false, lateDays: 0, fineAmount: 0 },
            $unset: { returnDate: "" }
          });
        }
        throw bookErr;
      }

      // Expire stale holds, then promote oldest pending reservation with a protected hold window
      await releaseExpiredHolds(borrow.bookId, sessionOpts);
      const nextReservation = await promoteNextReservation(borrow.bookId, sessionOpts);

      return { borrow, updatedBook, nextReservation };
    });

    const fineMsg = result.borrow.fineAmount > 0
      ? ` Overdue fine recorded: ${result.borrow.fineAmount} (${result.borrow.lateDays} day${result.borrow.lateDays === 1 ? "" : "s"} late).`
      : "";

    return res.status(200).json({
      success: true,
      message: `"${result.borrow.bookTitle}" returned successfully.${fineMsg}`,
      borrowId: result.borrow._id,
      bookId: result.borrow.bookId,
      availableCopies: result.updatedBook ? result.updatedBook.availableCopies : null,
      lateDays: result.borrow.lateDays,
      fineAmount: result.borrow.fineAmount,
      nextReservation: result.nextReservation || null
    });
  } catch (err) {
    next(err);
  }
});

// POST /admin/borrows/:borrowId/pay-fine - Admin marks a loan's fine as paid
router.post("/admin/borrows/:borrowId/pay-fine", authenticate, requireRole("admin"), writeRateLimiter, async (req, res, next) => {
  const { borrowId } = req.params;
  if (!isValidObjectId(borrowId)) {
    return res.status(400).json({ success: false, message: "Invalid borrow ID format." });
  }

  try {
    const updated = await Borrow.findOneAndUpdate(
      { _id: borrowId, fineAmount: { $gt: 0 }, finePaid: false },
      { $set: { finePaid: true, finePaidAt: new Date() } },
      { new: true }
    ).lean();

    if (!updated) {
      const existing = await Borrow.findById(borrowId).lean();
      if (!existing) {
        return res.status(404).json({ success: false, message: "Loan record not found." });
      }
      if (!existing.fineAmount || existing.fineAmount <= 0) {
        return res.status(409).json({ success: false, message: "This loan has no fine due." });
      }
      return res.status(409).json({ success: false, message: "Fine has already been marked as paid." });
    }

    return res.json({
      success: true,
      message: `Fine of ${updated.fineAmount} marked as paid.`,
      borrow: enrichBorrowRecord(updated)
    });
  } catch (err) {
    next(err);
  }
});

// GET /my-borrows - Current user's loans with optional filter and pagination
router.get("/my-borrows", authenticate, async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 50 });
    const query = { userId: req.user._id };

    if (req.query.returned === "true") query.returned = true;
    if (req.query.returned === "false") query.returned = false;

    const [totalBorrows, rawBorrows] = await Promise.all([
      Borrow.countDocuments(query),
      Borrow.find(query).sort({ returned: 1, dueDate: 1 }).skip(skip).limit(limit).lean()
    ]);

    const borrows = rawBorrows.map(enrichBorrowRecord);
    const totalPages = Math.ceil(totalBorrows / limit) || 1;

    return res.json({
      success: true,
      borrows,
      pagination: {
        totalBorrows,
        currentPage: page,
        totalPages,
        limit,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1
      }
    });
  } catch (err) {
    next(err);
  }
});

// GET /admin/borrows - Admin: view all loans (?status=active|returned|overdue|unpaid)
router.get("/admin/borrows", authenticate, requireRole("admin"), async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
    const status = typeof req.query.status === "string" ? req.query.status.toLowerCase() : "";
    const query = {};

    if (status === "active") {
      query.returned = false;
    } else if (status === "returned") {
      query.returned = true;
    } else if (status === "overdue") {
      query.returned = false;
      query.dueDate = { $lt: new Date() };
    } else if (status === "unpaid") {
      query.fineAmount = { $gt: 0 };
      query.finePaid = false;
    }

    const [totalBorrows, rawBorrows] = await Promise.all([
      Borrow.countDocuments(query),
      Borrow.find(query)
        .populate("userId", "name email role")
        .sort({ returned: 1, dueDate: 1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    const borrows = rawBorrows.map(enrichBorrowRecord);
    const totalPages = Math.ceil(totalBorrows / limit) || 1;

    return res.json({
      success: true,
      borrows,
      pagination: {
        totalBorrows,
        currentPage: page,
        totalPages,
        limit,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1
      }
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
