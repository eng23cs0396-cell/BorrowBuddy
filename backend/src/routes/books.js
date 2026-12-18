const express = require("express");
const Book = require("../models/Book");
const Borrow = require("../models/Borrow");
const ExchangeRequest = require("../models/ExchangeRequest");
const { MAX_PEER_COPIES } = require("../config/env");
const { authenticate, requireRole } = require("../middleware/auth");
const { writeRateLimiter } = require("../middleware/rateLimit");
const {
  escapeRegex,
  isValidObjectId,
  parseStrictInteger,
  parsePagination
} = require("../utils/validation");

const router = express.Router();

// GET /books - Paginated catalog with safe search and optional ?type=library|peer
router.get("/books", async (req, res, next) => {
  try {
    const rawSearch = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const typeFilter = typeof req.query.type === "string" ? req.query.type.trim().toLowerCase() : "";
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 8, maxLimit: 50 });

    const query = {};
    if (typeFilter === "library" || typeFilter === "peer") {
      query.bookType = typeFilter;
    }

    if (rawSearch) {
      const safeSearch = escapeRegex(rawSearch);
      query.$or = [
        { title: { $regex: safeSearch, $options: "i" } },
        { author: { $regex: safeSearch, $options: "i" } },
        { location: { $regex: safeSearch, $options: "i" } }
      ];
    }

    const [totalBooks, books] = await Promise.all([
      Book.countDocuments(query),
      Book.find(query)
        .populate("ownerId", "name")
        .sort({ title: 1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    const totalPages = Math.ceil(totalBooks / limit) || 1;

    return res.json({
      success: true,
      books,
      pagination: {
        totalBooks,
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

// GET /books/mine - Current user's peer-listed books (must be declared before /books/:id)
router.get("/books/mine", authenticate, async (req, res, next) => {
  try {
    const books = await Book.find({ bookType: "peer", ownerId: req.user._id })
      .sort({ createdAt: -1 })
      .lean();

    return res.json({ success: true, books });
  } catch (err) {
    next(err);
  }
});

// GET /books/:id - Get single book details
router.get("/books/:id", async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid book ID format." });
    }

    const book = await Book.findById(id).populate("ownerId", "name").lean();
    if (!book) {
      return res.status(404).json({ success: false, message: "Book not found." });
    }

    return res.json({ success: true, book });
  } catch (err) {
    next(err);
  }
});

// POST /books - Admin: add a library-owned book
router.post("/books", authenticate, requireRole("admin"), writeRateLimiter, async (req, res, next) => {
  try {
    const { title, author, totalCopies, location } = req.body || {};

    if (!title || typeof title !== "string" || title.trim().length === 0) {
      return res.status(400).json({ success: false, message: "Valid book title is required." });
    }
    if (!author || typeof author !== "string" || author.trim().length === 0) {
      return res.status(400).json({ success: false, message: "Valid book author is required." });
    }

    const copies = parseStrictInteger(totalCopies, { min: 1 });
    if (copies === null) {
      return res.status(400).json({
        success: false,
        message: "Total copies must be a positive whole number (at least 1)."
      });
    }

    const cleanTitle = title.trim();
    const cleanAuthor = author.trim();
    const cleanLocation =
      location && typeof location === "string" && location.trim().length > 0
        ? location.trim()
        : "General Shelf";

    const duplicate = await Book.findOne({ bookType: "library", title: cleanTitle, author: cleanAuthor })
      .collation({ locale: "en", strength: 2 })
      .lean();
    if (duplicate) {
      return res.status(409).json({
        success: false,
        message: "A library book with this title and author already exists."
      });
    }

    let book;
    try {
      book = await Book.create({
        title: cleanTitle,
        author: cleanAuthor,
        totalCopies: copies,
        availableCopies: copies,
        location: cleanLocation,
        bookType: "library",
        ownerId: null
      });
    } catch (createErr) {
      if (createErr.code === 11000) {
        return res.status(409).json({
          success: false,
          message: "A library book with this title and author already exists."
        });
      }
      throw createErr;
    }

    return res.status(201).json({
      success: true,
      message: "Library book added successfully.",
      book
    });
  } catch (err) {
    next(err);
  }
});

// POST /books/peer - Any authenticated user lists a peer-owned book for exchange
router.post("/books/peer", authenticate, writeRateLimiter, async (req, res, next) => {
  try {
    const { title, author, totalCopies = 1, location } = req.body || {};

    if (!title || typeof title !== "string" || title.trim().length === 0) {
      return res.status(400).json({ success: false, message: "Valid book title is required." });
    }
    if (!author || typeof author !== "string" || author.trim().length === 0) {
      return res.status(400).json({ success: false, message: "Valid book author is required." });
    }

    const copies = parseStrictInteger(totalCopies, { min: 1, max: MAX_PEER_COPIES });
    if (copies === null) {
      return res.status(400).json({
        success: false,
        message: `Total copies for a peer-lending listing must be a whole number between 1 and ${MAX_PEER_COPIES}.`
      });
    }

    const cleanTitle = title.trim();
    const cleanAuthor = author.trim();
    const cleanLocation =
      location && typeof location === "string" && location.trim().length > 0
        ? location.trim()
        : "Peer Exchange";

    const duplicate = await Book.findOne({
      bookType: "peer",
      ownerId: req.user._id,
      title: cleanTitle,
      author: cleanAuthor
    })
      .collation({ locale: "en", strength: 2 })
      .lean();
    if (duplicate) {
      return res.status(409).json({
        success: false,
        message: "You have already listed a book with this title and author."
      });
    }

    let book;
    try {
      book = await Book.create({
        title: cleanTitle,
        author: cleanAuthor,
        totalCopies: copies,
        availableCopies: copies,
        location: cleanLocation,
        bookType: "peer",
        ownerId: req.user._id
      });
    } catch (createErr) {
      if (createErr.code === 11000) {
        return res.status(409).json({
          success: false,
          message: "You have already listed a book with this title and author."
        });
      }
      throw createErr;
    }

    return res.status(201).json({
      success: true,
      message: "Peer book listed for exchange.",
      book
    });
  } catch (err) {
    next(err);
  }
});

// PATCH /books/:id - Admin (library books) or owner (peer books)
// Performs stock count adjustment as ONE atomic conditional aggregation pipeline update
// so concurrent borrow/return operations can never corrupt availableCopies.
router.patch("/books/:id", authenticate, writeRateLimiter, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid book ID format." });
    }

    const existing = await Book.findById(id).lean();
    if (!existing) {
      return res.status(404).json({ success: false, message: "Book not found." });
    }

    const isAdmin = req.user.role === "admin";
    const isOwner = existing.bookType === "peer" && String(existing.ownerId) === req.user.id;
    if (!isAdmin && !isOwner) {
      return res.status(403).json({
        success: false,
        message: existing.bookType === "library"
          ? "Access denied. Admin role required to update library books."
          : "Access denied. Only the book owner or an admin can update this listing."
      });
    }

    const { title, author, totalCopies, location } = req.body || {};
    const fieldUpdates = {};

    if (title !== undefined) {
      if (typeof title !== "string" || title.trim().length === 0) {
        return res.status(400).json({ success: false, message: "Title must be a non-empty string." });
      }
      fieldUpdates.title = title.trim();
    }

    if (author !== undefined) {
      if (typeof author !== "string" || author.trim().length === 0) {
        return res.status(400).json({ success: false, message: "Author must be a non-empty string." });
      }
      fieldUpdates.author = author.trim();
    }

    if (location !== undefined) {
      if (typeof location === "string" && location.trim().length > 0) {
        fieldUpdates.location = location.trim();
      } else {
        return res.status(400).json({ success: false, message: "Location must be a non-empty string." });
      }
    }

    let parsedCopies = null;
    if (totalCopies !== undefined) {
      const maxAllowed = existing.bookType === "peer" ? MAX_PEER_COPIES : Number.MAX_SAFE_INTEGER;
      parsedCopies = parseStrictInteger(totalCopies, { min: 1, max: maxAllowed });
      if (parsedCopies === null) {
        return res.status(400).json({
          success: false,
          message: existing.bookType === "peer"
            ? `Total copies for a peer-lending listing must be a whole number between 1 and ${MAX_PEER_COPIES}.`
            : "Total copies must be a positive whole number (at least 1)."
        });
      }
    }

    if (Object.keys(fieldUpdates).length === 0 && parsedCopies === null) {
      return res.status(400).json({
        success: false,
        message: "Provide at least one field to update (title, author, totalCopies, location)."
      });
    }

    const nextTitle = fieldUpdates.title ?? existing.title;
    const nextAuthor = fieldUpdates.author ?? existing.author;
    if (fieldUpdates.title !== undefined || fieldUpdates.author !== undefined) {
      const dupFilter = existing.bookType === "library"
        ? { _id: { $ne: existing._id }, bookType: "library", title: nextTitle, author: nextAuthor }
        : { _id: { $ne: existing._id }, bookType: "peer", ownerId: existing.ownerId, title: nextTitle, author: nextAuthor };

      const duplicate = await Book.findOne(dupFilter)
        .collation({ locale: "en", strength: 2 })
        .lean();

      if (duplicate) {
        return res.status(409).json({
          success: false,
          message: "Another book listing with this title and author already exists."
        });
      }
    }

    let updated;
    if (parsedCopies !== null) {
      // Single atomic conditional update using aggregation pipeline:
      // newAvailable = availableCopies + (newTotal - oldTotal) >= 0
      // (equivalently: newTotal >= currentlyCheckedOutCopies)
      const setStage = {
        availableCopies: {
          $add: ["$availableCopies", { $subtract: [parsedCopies, "$totalCopies"] }]
        },
        totalCopies: parsedCopies
      };
      for (const [key, value] of Object.entries(fieldUpdates)) {
        setStage[key] = { $literal: value };
      }

      try {
        updated = await Book.findOneAndUpdate(
          {
            _id: existing._id,
            $expr: {
              $gte: [{ $add: ["$availableCopies", { $subtract: [parsedCopies, "$totalCopies"] }] }, 0]
            }
          },
          [{ $set: setStage }],
          { new: true, updatePipeline: true, runValidators: true }
        );
      } catch (err) {
        if (err.code === 11000) {
          return res.status(409).json({
            success: false,
            message: "Another book listing with this title and author already exists."
          });
        }
        throw err;
      }

      if (!updated) {
        const stillExists = await Book.findById(existing._id).lean();
        if (!stillExists) {
          return res.status(404).json({ success: false, message: "Book not found." });
        }
        const checkedOut = stillExists.totalCopies - stillExists.availableCopies;
        return res.status(409).json({
          success: false,
          message: `Cannot reduce total copies to ${parsedCopies}; ${checkedOut} cop${checkedOut === 1 ? "y is" : "ies are"} currently borrowed or reserved in an active exchange.`
        });
      }
    } else {
      try {
        updated = await Book.findByIdAndUpdate(
          existing._id,
          { $set: fieldUpdates },
          { new: true, runValidators: true }
        );
      } catch (err) {
        if (err.code === 11000) {
          return res.status(409).json({
            success: false,
            message: "Another book listing with this title and author already exists."
          });
        }
        throw err;
      }
      if (!updated) {
        return res.status(404).json({ success: false, message: "Book not found." });
      }
    }

    if (fieldUpdates.title !== undefined) {
      await Promise.all([
        Borrow.updateMany({ bookId: updated._id, returned: false }, { $set: { bookTitle: fieldUpdates.title } }),
        ExchangeRequest.updateMany(
          { bookId: updated._id, status: { $in: ["requested", "accepted", "handed_over"] } },
          { $set: { bookTitle: fieldUpdates.title } }
        )
      ]);
    }

    return res.json({
      success: true,
      message: "Book updated successfully.",
      book: updated
    });
  } catch (err) {
    next(err);
  }
});

// DELETE /books/:id - Admin (library books) or owner (peer books)
router.delete("/books/:id", authenticate, writeRateLimiter, async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid book ID format." });
    }

    const book = await Book.findById(id).lean();
    if (!book) {
      return res.status(404).json({ success: false, message: "Book not found." });
    }

    const isAdmin = req.user.role === "admin";
    const isOwner = book.bookType === "peer" && String(book.ownerId) === req.user.id;
    if (!isAdmin && !isOwner) {
      return res.status(403).json({
        success: false,
        message: book.bookType === "library"
          ? "Access denied. Admin role required to delete library books."
          : "Access denied. Only the book owner or an admin can delete this listing."
      });
    }

    const [activeBorrows, activeExchanges] = await Promise.all([
      Borrow.countDocuments({ bookId: book._id, returned: false }),
      ExchangeRequest.countDocuments({ bookId: book._id, status: { $in: ["accepted", "handed_over"] } })
    ]);

    if (activeBorrows > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete "${book.title}" while ${activeBorrows} active loan${activeBorrows === 1 ? " exists" : "s exist"}.`
      });
    }
    if (activeExchanges > 0) {
      return res.status(409).json({
        success: false,
        message: `Cannot delete "${book.title}" while ${activeExchanges} accepted or handed-over exchange${activeExchanges === 1 ? " exists" : "s exist"}.`
      });
    }

    // Cancel any pending requested exchanges for this peer listing before removing it
    if (book.bookType === "peer") {
      await ExchangeRequest.updateMany(
        { bookId: book._id, status: "requested" },
        { $set: { status: "cancelled", cancelledAt: new Date(), cancelledBy: req.user._id } }
      );
    }

    await Book.deleteOne({ _id: book._id });

    return res.json({
      success: true,
      message: `"${book.title}" deleted successfully.`,
      deletedBookId: book._id
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
