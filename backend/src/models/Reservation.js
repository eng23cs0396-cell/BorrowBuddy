const mongoose = require("mongoose");

const RESERVATION_STATUSES = ["pending", "notified", "fulfilled", "cancelled", "expired"];

const reservationSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  bookId: { type: mongoose.Schema.Types.ObjectId, ref: "Book", required: true },
  bookTitle: { type: String, required: true },
  status: {
    type: String,
    enum: RESERVATION_STATUSES,
    default: "pending",
    required: true
  },
  notifiedAt: { type: Date },
  holdExpiresAt: { type: Date },
  fulfilledAt: { type: Date },
  cancelledAt: { type: Date },
  expiredAt: { type: Date }
}, { timestamps: true });

// One active reservation (pending or notified) per user per book
reservationSchema.index(
  { userId: 1, bookId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ["pending", "notified"] } },
    name: "unique_active_user_book_reservation"
  }
);

reservationSchema.index({ bookId: 1, status: 1, createdAt: 1 });
reservationSchema.index({ status: 1, holdExpiresAt: 1 });
reservationSchema.index({ userId: 1, status: 1, createdAt: -1 });

const Reservation = mongoose.model("Reservation", reservationSchema);

module.exports = Reservation;
module.exports.RESERVATION_STATUSES = RESERVATION_STATUSES;
