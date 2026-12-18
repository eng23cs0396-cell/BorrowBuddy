const mongoose = require("mongoose");

const borrowSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  bookId: { type: mongoose.Schema.Types.ObjectId, ref: "Book", required: true },
  bookTitle: { type: String, required: true },
  borrowDate: { type: Date, default: Date.now },
  dueDate: { type: Date, required: true },
  renewCount: { type: Number, default: 0, min: 0 },
  returned: { type: Boolean, default: false },
  returnDate: { type: Date },
  lateDays: { type: Number, default: 0, min: 0 },
  fineAmount: { type: Number, default: 0, min: 0 },
  finePaid: { type: Boolean, default: false },
  finePaidAt: { type: Date }
}, { timestamps: true });

// Partial unique index: A user cannot have multiple ACTIVE loans for the same book simultaneously
borrowSchema.index(
  { userId: 1, bookId: 1 },
  {
    unique: true,
    partialFilterExpression: { returned: false },
    name: "unique_active_user_book_borrow"
  }
);

borrowSchema.index({ userId: 1, returned: 1, dueDate: 1 });
borrowSchema.index({ userId: 1, fineAmount: 1, finePaid: 1 });
borrowSchema.index({ returned: 1, dueDate: 1 });
borrowSchema.index({ bookId: 1, returned: 1 });

module.exports = mongoose.model("Borrow", borrowSchema);
