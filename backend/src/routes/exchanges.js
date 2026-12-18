const express = require("express");
const Book = require("../models/Book");
const ExchangeRequest = require("../models/ExchangeRequest");
const { EXCHANGE_STATUSES, ACTIVE_EXCHANGE_STATUSES } = ExchangeRequest;
const { LOAN_DURATION_DAYS } = require("../config/env");
const { authenticate } = require("../middleware/auth");
const { writeRateLimiter } = require("../middleware/rateLimit");
const { ApiError, isValidObjectId, parsePagination } = require("../utils/validation");
const { runInTransaction } = require("../utils/transactions");

const router = express.Router();

function populateExchange(query) {
  return query
    .populate("ownerId", "name email")
    .populate("requesterId", "name email")
    .populate("bookId", "title author location totalCopies availableCopies bookType");
}

// POST /exchanges - Request a peer-owned book (state: -> requested)
router.post("/exchanges", authenticate, writeRateLimiter, async (req, res, next) => {
  try {
    const { bookId, message = "" } = req.body || {};
    if (!isValidObjectId(bookId)) {
      return res.status(400).json({ success: false, message: "Valid bookId is required." });
    }
    if (message !== undefined && typeof message !== "string") {
      return res.status(400).json({ success: false, message: "Message must be a string." });
    }

    const book = await Book.findById(bookId).lean();
    if (!book) {
      return res.status(404).json({ success: false, message: "Book not found." });
    }
    if (book.bookType !== "peer" || !book.ownerId) {
      return res.status(400).json({
        success: false,
        message: "Exchanges are only available for peer-owned books. Use POST /borrow/:bookId for library books."
      });
    }
    if (String(book.ownerId) === req.user.id) {
      return res.status(400).json({
        success: false,
        message: "You cannot request an exchange for your own book."
      });
    }
    if (book.availableCopies < 1) {
      return res.status(409).json({
        success: false,
        message: "This peer book currently has no available copies."
      });
    }

    let exchange;
    try {
      exchange = await ExchangeRequest.create({
        bookId: book._id,
        bookTitle: book.title,
        ownerId: book.ownerId,
        requesterId: req.user._id,
        status: "requested",
        message: message.trim().slice(0, 500)
      });
    } catch (err) {
      if (err.code === 11000) {
        return res.status(409).json({
          success: false,
          message: "You already have an active exchange request for this book."
        });
      }
      throw err;
    }

    return res.status(201).json({
      success: true,
      message: `Exchange requested for "${book.title}".`,
      exchange
    });
  } catch (err) {
    next(err);
  }
});

// GET /exchanges - List exchanges where user is owner or requester
router.get("/exchanges", authenticate, async (req, res, next) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 50 });
    const roleFilter = typeof req.query.role === "string" ? req.query.role.toLowerCase() : "";
    const statusFilter = typeof req.query.status === "string" ? req.query.status.toLowerCase() : "";

    const query = {};
    if (roleFilter === "owner") {
      query.ownerId = req.user._id;
    } else if (roleFilter === "requester") {
      query.requesterId = req.user._id;
    } else {
      query.$or = [{ ownerId: req.user._id }, { requesterId: req.user._id }];
    }

    if (statusFilter && EXCHANGE_STATUSES.includes(statusFilter)) {
      query.status = statusFilter;
    } else if (statusFilter === "active") {
      query.status = { $in: ACTIVE_EXCHANGE_STATUSES };
    }

    const [totalExchanges, exchanges] = await Promise.all([
      ExchangeRequest.countDocuments(query),
      populateExchange(
        ExchangeRequest.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit)
      ).lean()
    ]);

    const totalPages = Math.ceil(totalExchanges / limit) || 1;

    return res.json({
      success: true,
      exchanges,
      pagination: {
        totalExchanges,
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

// GET /exchanges/:id - View a single exchange request
router.get("/exchanges/:id", authenticate, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid exchange ID format." });
    }

    const exchange = await populateExchange(ExchangeRequest.findById(id)).lean();
    if (!exchange) {
      return res.status(404).json({ success: false, message: "Exchange request not found." });
    }

    const isOwner = String(exchange.ownerId?._id || exchange.ownerId) === req.user.id;
    const isRequester = String(exchange.requesterId?._id || exchange.requesterId) === req.user.id;
    if (!isOwner && !isRequester && req.user.role !== "admin") {
      return res.status(403).json({ success: false, message: "Access denied." });
    }

    return res.json({ success: true, exchange });
  } catch (err) {
    next(err);
  }
});

// POST /exchanges/:id/accept - Owner accepts (requested -> accepted) and reserves a copy atomically
router.post("/exchanges/:id/accept", authenticate, writeRateLimiter, async (req, res, next) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) {
    return res.status(400).json({ success: false, message: "Invalid exchange ID format." });
  }

  try {
    const result = await runInTransaction(async (session) => {
      const sessionOpts = session ? { session } : {};

      const snapshot = await ExchangeRequest.findById(id, null, sessionOpts).lean();
      if (!snapshot) {
        throw new ApiError(404, "Exchange request not found.");
      }
      if (String(snapshot.ownerId) !== req.user.id) {
        throw new ApiError(403, "Only the book owner can accept this exchange request.");
      }
      if (snapshot.status !== "requested") {
        throw new ApiError(409, `Cannot accept exchange in status '${snapshot.status}'.`);
      }

      // 1. Atomically reserve one copy first so two concurrent accepts can never oversell
      const book = await Book.findOneAndUpdate(
        { _id: snapshot.bookId, bookType: "peer", availableCopies: { $gt: 0 } },
        { $inc: { availableCopies: -1 } },
        { new: true, ...sessionOpts }
      );
      if (!book) {
        throw new ApiError(409, "No available copies left to accept this request.");
      }

      // 2. Atomically transition requested -> accepted
      let exchange;
      try {
        exchange = await ExchangeRequest.findOneAndUpdate(
          { _id: id, ownerId: req.user._id, status: "requested" },
          { $set: { status: "accepted", acceptedAt: new Date() } },
          { new: true, ...sessionOpts }
        ).lean();
      } catch (err) {
        if (!session) {
          await Book.findByIdAndUpdate(snapshot.bookId, { $inc: { availableCopies: 1 } });
        }
        throw err;
      }

      if (!exchange) {
        if (!session) {
          await Book.findByIdAndUpdate(snapshot.bookId, { $inc: { availableCopies: 1 } });
        }
        throw new ApiError(409, "Exchange request is no longer in 'requested' status.");
      }

      return { exchange, availableCopies: book.availableCopies };
    });

    return res.json({
      success: true,
      message: `Accepted exchange request for "${result.exchange.bookTitle}".`,
      exchange: result.exchange,
      availableCopies: result.availableCopies
    });
  } catch (err) {
    next(err);
  }
});

// POST /exchanges/:id/decline - Owner declines (requested -> declined)
router.post("/exchanges/:id/decline", authenticate, writeRateLimiter, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid exchange ID format." });
    }

    const updated = await ExchangeRequest.findOneAndUpdate(
      { _id: id, ownerId: req.user._id, status: "requested" },
      { $set: { status: "declined", declinedAt: new Date() } },
      { new: true }
    ).lean();

    if (!updated) {
      const existing = await ExchangeRequest.findById(id).lean();
      if (!existing) throw new ApiError(404, "Exchange request not found.");
      if (String(existing.ownerId) !== req.user.id) {
        throw new ApiError(403, "Only the book owner can decline this exchange request.");
      }
      throw new ApiError(409, `Cannot decline exchange in status '${existing.status}'.`);
    }

    return res.json({
      success: true,
      message: `Declined exchange request for "${updated.bookTitle}".`,
      exchange: updated
    });
  } catch (err) {
    next(err);
  }
});

// POST /exchanges/:id/handover - Owner hands over book (accepted -> handed_over)
router.post("/exchanges/:id/handover", authenticate, writeRateLimiter, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid exchange ID format." });
    }

    const handedOverAt = new Date();
    const dueDate = new Date(handedOverAt);
    dueDate.setDate(dueDate.getDate() + LOAN_DURATION_DAYS);

    const updated = await ExchangeRequest.findOneAndUpdate(
      { _id: id, ownerId: req.user._id, status: "accepted" },
      { $set: { status: "handed_over", handedOverAt, dueDate } },
      { new: true }
    ).lean();

    if (!updated) {
      const existing = await ExchangeRequest.findById(id).lean();
      if (!existing) throw new ApiError(404, "Exchange request not found.");
      if (String(existing.ownerId) !== req.user.id) {
        throw new ApiError(403, "Only the book owner can mark this exchange as handed over.");
      }
      throw new ApiError(409, `Cannot mark exchange as handed over from status '${existing.status}'.`);
    }

    return res.json({
      success: true,
      message: `"${updated.bookTitle}" marked as handed over.`,
      exchange: updated
    });
  } catch (err) {
    next(err);
  }
});

// POST /exchanges/:id/return - Owner or requester marks (handed_over -> returned)
router.post("/exchanges/:id/return", authenticate, writeRateLimiter, async (req, res, next) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) {
    return res.status(400).json({ success: false, message: "Invalid exchange ID format." });
  }

  try {
    const result = await runInTransaction(async (session) => {
      const sessionOpts = session ? { session } : {};

      const exchange = await ExchangeRequest.findOneAndUpdate(
        {
          _id: id,
          status: "handed_over",
          $or: [{ ownerId: req.user._id }, { requesterId: req.user._id }]
        },
        { $set: { status: "returned", returnedAt: new Date() } },
        { new: true, ...sessionOpts }
      ).lean();

      if (!exchange) {
        const existing = await ExchangeRequest.findById(id, null, sessionOpts).lean();
        if (!existing) throw new ApiError(404, "Exchange request not found.");
        const isParticipant =
          String(existing.ownerId) === req.user.id || String(existing.requesterId) === req.user.id;
        if (!isParticipant) {
          throw new ApiError(403, "Only the owner or requester can mark this exchange as returned.");
        }
        throw new ApiError(409, `Cannot return exchange in status '${existing.status}'.`);
      }

      let updatedBook;
      try {
        updatedBook = await Book.findOneAndUpdate(
          { _id: exchange.bookId, $expr: { $lt: ["$availableCopies", "$totalCopies"] } },
          { $inc: { availableCopies: 1 } },
          { new: true, ...sessionOpts }
        );
        if (!updatedBook) {
          const exists = await Book.exists({ _id: exchange.bookId }).session(session || null);
          if (!exists) {
            throw new ApiError(409, "Book listing no longer exists; return rolled back.");
          }
        }
      } catch (bookErr) {
        if (!session) {
          await ExchangeRequest.findByIdAndUpdate(exchange._id, {
            $set: { status: "handed_over" },
            $unset: { returnedAt: "" }
          });
        }
        throw bookErr;
      }

      return { exchange, availableCopies: updatedBook ? updatedBook.availableCopies : null };
    });

    return res.json({
      success: true,
      message: `"${result.exchange.bookTitle}" marked as returned.`,
      exchange: result.exchange,
      availableCopies: result.availableCopies
    });
  } catch (err) {
    next(err);
  }
});

// POST /exchanges/:id/cancel - Cancel (requested: requester only; accepted: requester or owner)
router.post("/exchanges/:id/cancel", authenticate, writeRateLimiter, async (req, res, next) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) {
    return res.status(400).json({ success: false, message: "Invalid exchange ID format." });
  }

  try {
    const result = await runInTransaction(async (session) => {
      const sessionOpts = session ? { session } : {};

      const snapshot = await ExchangeRequest.findById(id, null, sessionOpts).lean();
      if (!snapshot) throw new ApiError(404, "Exchange request not found.");

      const isOwner = String(snapshot.ownerId) === req.user.id;
      const isRequester = String(snapshot.requesterId) === req.user.id;
      if (!isOwner && !isRequester) {
        throw new ApiError(403, "Only the requester or owner can cancel this exchange.");
      }

      if (snapshot.status === "requested" && !isRequester) {
        throw new ApiError(403, "Only the requester can cancel a pending request. Owners should decline it instead.");
      }
      if (snapshot.status !== "requested" && snapshot.status !== "accepted") {
        throw new ApiError(409, `Cannot cancel exchange in status '${snapshot.status}'.`);
      }

      const previousStatus = snapshot.status;
      const exchange = await ExchangeRequest.findOneAndUpdate(
        { _id: id, status: previousStatus },
        {
          $set: {
            status: "cancelled",
            cancelledAt: new Date(),
            cancelledBy: req.user._id
          }
        },
        { new: true, ...sessionOpts }
      ).lean();

      if (!exchange) {
        throw new ApiError(409, "Exchange state changed concurrently. Please refresh and try again.");
      }

      let availableCopies = null;
      if (previousStatus === "accepted") {
        try {
          const updatedBook = await Book.findOneAndUpdate(
            { _id: exchange.bookId, $expr: { $lt: ["$availableCopies", "$totalCopies"] } },
            { $inc: { availableCopies: 1 } },
            { new: true, ...sessionOpts }
          );
          if (!updatedBook) {
            const exists = await Book.exists({ _id: exchange.bookId }).session(session || null);
            if (!exists) {
              throw new ApiError(409, "Book listing no longer exists; cancel rolled back.");
            }
          } else {
            availableCopies = updatedBook.availableCopies;
          }
        } catch (bookErr) {
          if (!session) {
            await ExchangeRequest.findByIdAndUpdate(exchange._id, {
              $set: { status: "accepted" },
              $unset: { cancelledAt: "", cancelledBy: "" }
            });
          }
          throw bookErr;
        }
      }

      return { exchange, availableCopies };
    });

    return res.json({
      success: true,
      message: `Cancelled exchange request for "${result.exchange.bookTitle}".`,
      exchange: result.exchange,
      availableCopies: result.availableCopies
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
