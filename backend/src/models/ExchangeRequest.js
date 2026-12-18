const mongoose = require("mongoose");

const EXCHANGE_STATUSES = [
  "requested",
  "accepted",
  "handed_over",
  "returned",
  "declined",
  "cancelled",
  "lost"
];

const ACTIVE_EXCHANGE_STATUSES = ["requested", "accepted", "handed_over"];
const CONTACT_VISIBLE_STATUSES = ["accepted", "handed_over", "lost"];

const exchangeRequestSchema = new mongoose.Schema({
  bookId: { type: mongoose.Schema.Types.ObjectId, ref: "Book", required: true },
  bookTitle: { type: String, required: true },
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  requesterId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  status: {
    type: String,
    enum: EXCHANGE_STATUSES,
    default: "requested",
    required: true
  },
  message: { type: String, default: "", trim: true, maxlength: 500 },
  dueDate: { type: Date },
  acceptedAt: { type: Date },
  ownerHandoverConfirmedAt: { type: Date },
  requesterHandoverConfirmedAt: { type: Date },
  handedOverAt: { type: Date },
  returnedAt: { type: Date },
  declinedAt: { type: Date },
  cancelledAt: { type: Date },
  cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  lostAt: { type: Date },
  lostReportedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  lostNotes: { type: String, default: "", trim: true, maxlength: 500 }
}, { timestamps: true });

// Prevent duplicate active peer-lending requests by the same requester for the same book
exchangeRequestSchema.index(
  { requesterId: 1, bookId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ACTIVE_EXCHANGE_STATUSES } },
    name: "unique_active_requester_book_exchange"
  }
);

exchangeRequestSchema.index({ ownerId: 1, status: 1, createdAt: -1 });
exchangeRequestSchema.index({ requesterId: 1, status: 1, createdAt: -1 });
exchangeRequestSchema.index({ bookId: 1, status: 1 });
exchangeRequestSchema.index({ status: 1, dueDate: 1 });

const ExchangeRequest = mongoose.model("ExchangeRequest", exchangeRequestSchema);

module.exports = ExchangeRequest;
module.exports.EXCHANGE_STATUSES = EXCHANGE_STATUSES;
module.exports.ACTIVE_EXCHANGE_STATUSES = ACTIVE_EXCHANGE_STATUSES;
module.exports.CONTACT_VISIBLE_STATUSES = CONTACT_VISIBLE_STATUSES;
