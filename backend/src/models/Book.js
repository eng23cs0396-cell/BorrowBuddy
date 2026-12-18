const mongoose = require("mongoose");

const bookSchema = new mongoose.Schema({
  title: { type: String, required: true, trim: true, minlength: 1, maxlength: 200 },
  author: { type: String, required: true, trim: true, minlength: 1, maxlength: 100 },
  totalCopies: { type: Number, required: true, min: 1 },
  availableCopies: { type: Number, required: true, min: 0 },
  location: { type: String, default: "General Shelf", trim: true, maxlength: 100 },
  bookType: {
    type: String,
    enum: ["library", "peer"],
    default: "library",
    required: true
  },
  ownerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    default: null
  }
}, { timestamps: true });

bookSchema.index({ title: 1 });
bookSchema.index({ author: 1 });
bookSchema.index({ location: 1 });
bookSchema.index({ bookType: 1, ownerId: 1 });

// Unique library catalog entries (case-insensitive)
bookSchema.index(
  { title: 1, author: 1 },
  {
    unique: true,
    collation: { locale: "en", strength: 2 },
    partialFilterExpression: { bookType: "library" },
    name: "unique_library_book_title_author"
  }
);

// Prevent the same peer owner from creating duplicate listings for the same title+author
bookSchema.index(
  { ownerId: 1, title: 1, author: 1 },
  {
    unique: true,
    collation: { locale: "en", strength: 2 },
    partialFilterExpression: { bookType: "peer" },
    name: "unique_peer_owner_book_title_author"
  }
);

module.exports = mongoose.model("Book", bookSchema);
