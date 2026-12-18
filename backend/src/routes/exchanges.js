const express = require("express");
const Book = require("../models/Book");
const ExchangeRequest = require("../models/ExchangeRequest");
const { EXCHANGE_STATUSES, ACTIVE_EXCHANGE_STATUSES, CONTACT_VISIBLE_STATUSES } = ExchangeRequest;
const { LOAN_DURATION_DAYS } = require("../config/env");
const { authenticate } = require("../middleware/auth");
const { writeRateLimiter } = require("../middleware/rateLimit");
const { ApiError, isValidObjectId, parsePagination, computeLateDays } = require("../utils/validation");
const { runInTransaction } = require("../utils/transactions");

const router = express.Router();

function populateExchange(query) {
  return query
    .populate("ownerId", "name email")
    .populate("requesterId", "name email")
    .populate("bookId", "title author location totalCopies availableCopies bookType");
}

/**
 * Strips participant emails unless the peer-lending request has been accepted
 * (accepted, handed_over, or lost), and adds overdue tracking metadata.
 */
function sanitizeAndEnrichExchange(ex) {
  const showContact = CONTACT_VISIBLE_STATUSES.includes(ex.status);
  const sanitizeUser = (u) => {
    if (!u || typeof u !== "object") return u;
    return showContact ? { _id: u._id, name: u.name, email: u.email } : { _id: u._id, name: u.name };
  };

  const trackOverdue = ex.status === "handed_over" && ex.dueDate;
  const lateDays = trackOverdue ? computeLateDays(ex.dueDate) : 0;

  return {
    ...ex,
    ownerId: sanitizeUser(ex.ownerId),
    requesterId: sanitizeUser(ex.requesterId),
    isOverdue: lateDays > 0,
    lateDays,
    handoverConfirmedByOwner: Boolean(ex.ownerHandoverConfirmedAt),
    handoverConfirmedByRequester: Boolean(ex.requesterHandoverConfirmedAt)
  };
}

// POST /exchanges - Request a peer-owned book (peer lending, state: -> requested)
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
        message: "Peer lending is only available for peer-owned books. Use POST /borrow/:bookId for library books."
      });
    }
    if (String(book.ownerId) === req.user.id) {
      return res.status(400).json({
        success: false,
        message: "You cannot request your own book."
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
          message: "You already have an active request for this book."
        });
      }
      throw err;
    }

    return res.status(201).json({
      success: true,
      message: `Peer-lending request sent for "${book.title}".`,
      exchange: sanitizeAndEnrichExchange(exchange.toObject())
    });
  } catch (err) {
    next(err);
  }
});

// GET /exchanges - List peer-lending requests where user is owner or requester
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

    if (statusFilter === "overdue") {
      query.status = "handed_over";
      query.dueDate = { $lt: new Date() };
    } else if (statusFilter === "active") {
      query.status = { $in: ACTIVE_EXCHANGE_STATUSES };
    } else if (statusFilter && EXCHANGE_STATUSES.includes(statusFilter)) {
      query.status = statusFilter;
    }

    const [totalExchanges, rawExchanges] = await Promise.all([
      ExchangeRequest.countDocuments(query),
      populateExchange(
        ExchangeRequest.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit)
      ).lean()
    ]);

    const exchanges = rawExchanges.map(sanitizeAndEnrichExchange);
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

// GET /exchanges/:id - View a single peer-lending request (contact emails hidden unless accepted)
router.get("/exchanges/:id", authenticate, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid request ID format." });
    }

    const exchange = await populateExchange(ExchangeRequest.findById(id)).lean();
    if (!exchange) {
      return res.status(404).json({ success: false, message: "Peer-lending request not found." });
    }

    const isOwner = String(exchange.ownerId?._id || exchange.ownerId) === req.user.id;
    const isRequester = String(exchange.requesterId?._id || exchange.requesterId) === req.user.id;
    if (!isOwner && !isRequester && req.user.role !== "admin") {
      return res.status(403).json({ success: false, message: "Access denied." });
    }

    return res.json({ success: true, exchange: sanitizeAndEnrichExchange(exchange) });
  } catch (err) {
    next(err);
  }
});

// POST /exchanges/:id/accept - Owner accepts (requested -> accepted) and reserves a copy atomically
router.post("/exchanges/:id/accept", authenticate, writeRateLimiter, async (req, res, next) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) {
    return res.status(400).json({ success: false, message: "Invalid request ID format." });
  }

  try {
    const result = await runInTransaction(async (session) => {
      const sessionOpts = session ? { session } : {};

      const snapshot = await ExchangeRequest.findById(id, null, sessionOpts).lean();
      if (!snapshot) throw new ApiError(404, "Peer-lending request not found.");
      if (String(snapshot.ownerId) !== req.user.id) {
        throw new ApiError(403, "Only the book owner can accept this request.");
      }
      if (snapshot.status !== "requested") {
        throw new ApiError(409, `Cannot accept request in status '${snapshot.status}'.`);
      }

      const book = await Book.findOneAndUpdate(
        { _id: snapshot.bookId, bookType: "peer", availableCopies: { $gt: 0 } },
        { $inc: { availableCopies: -1 } },
        { new: true, ...sessionOpts }
      );
      if (!book) {
        throw new ApiError(409, "No available copies left to accept this request.");
      }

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
        throw new ApiError(409, "Request is no longer in 'requested' status.");
      }

      return { exchange, availableCopies: book.availableCopies };
    });

    return res.json({
      success: true,
      message: `Accepted peer-lending request for "${result.exchange.bookTitle}". Contact details are now shared.`,
      exchange: sanitizeAndEnrichExchange(result.exchange),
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
      return res.status(400).json({ success: false, message: "Invalid request ID format." });
    }

    const updated = await ExchangeRequest.findOneAndUpdate(
      { _id: id, ownerId: req.user._id, status: "requested" },
      { $set: { status: "declined", declinedAt: new Date() } },
      { new: true }
    ).lean();

    if (!updated) {
      const existing = await ExchangeRequest.findById(id).lean();
      if (!existing) throw new ApiError(404, "Peer-lending request not found.");
      if (String(existing.ownerId) !== req.user.id) {
        throw new ApiError(403, "Only the book owner can decline this request.");
      }
      throw new ApiError(409, `Cannot decline request in status '${existing.status}'.`);
    }

    return res.json({
      success: true,
      message: `Declined request for "${updated.bookTitle}".`,
      exchange: sanitizeAndEnrichExchange(updated)
    });
  } catch (err) {
    next(err);
  }
});

// POST /exchanges/:id/handover - Mutual confirmation: BOTH owner and requester confirm.
// Transitions accepted -> handed_over (and sets dueDate) atomically once both sides confirm.
router.post("/exchanges/:id/handover", authenticate, writeRateLimiter, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid request ID format." });
    }

    const snapshot = await ExchangeRequest.findById(id).lean();
    if (!snapshot) throw new ApiError(404, "Peer-lending request not found.");

    const isOwner = String(snapshot.ownerId) === req.user.id;
    const isRequester = String(snapshot.requesterId) === req.user.id;
    if (!isOwner && !isRequester) {
      throw new ApiError(403, "Only the owner or borrower can confirm handover.");
    }
    if (snapshot.status !== "accepted") {
      throw new ApiError(409, `Cannot confirm handover from status '${snapshot.status}'.`);
    }

    const now = new Date();
    const dueDate = new Date(now);
    dueDate.setDate(dueDate.getDate() + LOAN_DURATION_DAYS);

    const confirmField = isOwner ? "ownerHandoverConfirmedAt" : "requesterHandoverConfirmedAt";
    const otherField = isOwner ? "requesterHandoverConfirmedAt" : "ownerHandoverConfirmedAt";

    // Single atomic pipeline update records this party's confirmation and transitions
    // status to "handed_over" iff the other party has already confirmed.
    const updated = await ExchangeRequest.findOneAndUpdate(
      { _id: id, status: "accepted", [confirmField]: { $exists: false } },
      [
        { $set: { [confirmField]: now } },
        {
          $set: {
            status: {
              $cond: [{ $ifNull: [`$${otherField}`, false] }, "handed_over", "accepted"]
            },
            handedOverAt: {
              $cond: [{ $ifNull: [`$${otherField}`, false] }, now, "$handedOverAt"]
            },
            dueDate: {
              $cond: [{ $ifNull: [`$${otherField}`, false] }, dueDate, "$dueDate"]
            }
          }
        }
      ],
      { new: true, updatePipeline: true }
    ).lean();

    if (!updated) {
      const latest = await ExchangeRequest.findById(id).lean();
      if (!latest) throw new ApiError(404, "Peer-lending request not found.");
      if (latest.status !== "accepted") {
        throw new ApiError(409, `Cannot confirm handover from status '${latest.status}'.`);
      }
      throw new ApiError(409, "You have already confirmed handover. Waiting for the other party.");
    }

    const completed = updated.status === "handed_over";
    const awaiting = completed ? null : (isOwner ? "requester" : "owner");

    return res.json({
      success: true,
      message: completed
        ? `Both parties confirmed! "${updated.bookTitle}" is now handed over.`
        : `Handover confirmed by ${isOwner ? "owner" : "borrower"}. Waiting for ${awaiting} confirmation.`,
      confirmationPending: awaiting,
      exchange: sanitizeAndEnrichExchange(updated)
    });
  } catch (err) {
    next(err);
  }
});

// POST /exchanges/:id/return - Owner or requester marks (handed_over -> returned)
router.post("/exchanges/:id/return", authenticate, writeRateLimiter, async (req, res, next) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) {
    return res.status(400).json({ success: false, message: "Invalid request ID format." });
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
        if (!existing) throw new ApiError(404, "Peer-lending request not found.");
        const isParticipant =
          String(existing.ownerId) === req.user.id || String(existing.requesterId) === req.user.id;
        if (!isParticipant) {
          throw new ApiError(403, "Only the owner or borrower can mark this book as returned.");
        }
        throw new ApiError(409, `Cannot return request in status '${existing.status}'.`);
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
      exchange: sanitizeAndEnrichExchange(result.exchange),
      availableCopies: result.availableCopies
    });
  } catch (err) {
    next(err);
  }
});

// POST /exchanges/:id/lost - Owner or borrower reports a handed-over book as lost (terminal state)
// Leaves availableCopies un-restored since the copy is permanently lost.
router.post("/exchanges/:id/lost", authenticate, writeRateLimiter, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid request ID format." });
    }
    const notes = typeof req.body?.notes === "string" ? req.body.notes.trim().slice(0, 500) : "";

    const updated = await ExchangeRequest.findOneAndUpdate(
      {
        _id: id,
        status: "handed_over",
        $or: [{ ownerId: req.user._id }, { requesterId: req.user._id }]
      },
      {
        $set: {
          status: "lost",
          lostAt: new Date(),
          lostReportedBy: req.user._id,
          lostNotes: notes
        }
      },
      { new: true }
    ).lean();

    if (!updated) {
      const existing = await ExchangeRequest.findById(id).lean();
      if (!existing) throw new ApiError(404, "Peer-lending request not found.");
      const isParticipant =
        String(existing.ownerId) === req.user.id || String(existing.requesterId) === req.user.id;
      if (!isParticipant) {
        throw new ApiError(403, "Only the owner or borrower can report this book as lost.");
      }
      throw new ApiError(409, `Cannot report lost from status '${existing.status}'.`);
    }

    return res.json({
      success: true,
      message: `"${updated.bookTitle}" reported as lost. Inventory remains decremented.`,
      exchange: sanitizeAndEnrichExchange(updated)
    });
  } catch (err) {
    next(err);
  }
});

// POST /exchanges/:id/cancel - Cancel (requested: requester only; accepted: requester or owner)
router.post("/exchanges/:id/cancel", authenticate, writeRateLimiter, async (req, res, next) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) {
    return res.status(400).json({ success: false, message: "Invalid request ID format." });
  }

  try {
    const result = await runInTransaction(async (session) => {
      const sessionOpts = session ? { session } : {};

      const snapshot = await ExchangeRequest.findById(id, null, sessionOpts).lean();
      if (!snapshot) throw new ApiError(404, "Peer-lending request not found.");

      const isOwner = String(snapshot.ownerId) === req.user.id;
      const isRequester = String(snapshot.requesterId) === req.user.id;
      if (!isOwner && !isRequester) {
        throw new ApiError(403, "Only the requester or owner can cancel this request.");
      }

      if (snapshot.status === "requested" && !isRequester) {
        throw new ApiError(403, "Only the requester can cancel a pending request. Owners should decline it instead.");
      }
      if (snapshot.status !== "requested" && snapshot.status !== "accepted") {
        throw new ApiError(409, `Cannot cancel request in status '${snapshot.status}'.`);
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
        throw new ApiError(409, "Request state changed concurrently. Please refresh and try again.");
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
      message: `Cancelled request for "${result.exchange.bookTitle}".`,
      exchange: sanitizeAndEnrichExchange(result.exchange),
      availableCopies: result.availableCopies
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
