const mongoose = require("mongoose");

class ApiError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.details = details;
  }
}

function escapeRegex(text) {
  return String(text).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");
}

function isValidObjectId(id) {
  return mongoose.Types.ObjectId.isValid(id) && String(new mongoose.Types.ObjectId(id)) === String(id);
}

function validateEmail(email) {
  if (!email || typeof email !== "string") return false;
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email.trim()) && email.length <= 254;
}

/**
 * Strictly parses an integer (>= min, <= max).
 * Rejects floats (2.5), trailing characters ("3abc"), booleans, and NaN.
 */
function parseStrictInteger(value, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value === "number") {
    if (!Number.isInteger(value)) return null;
    return value >= min && value <= max ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num)) return null;
    return num >= min && num <= max ? num : null;
  }
  return null;
}

function parsePagination(query, { defaultLimit = 8, maxLimit = 50 } = {}) {
  const rawPage = Number.parseInt(query.page, 10);
  const rawLimit = Number.parseInt(query.limit, 10);

  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(maxLimit, rawLimit) : defaultLimit;
  const skip = (page - 1) * limit;

  return { page, limit, skip };
}

/**
 * Returns whole UTC calendar days late (0 if not overdue).
 */
function computeLateDays(dueDate, referenceDate = new Date()) {
  const due = new Date(dueDate);
  const ref = new Date(referenceDate);
  const dueUtc = Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate());
  const refUtc = Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate());
  const diffDays = Math.floor((refUtc - dueUtc) / (1000 * 60 * 60 * 24));
  return diffDays > 0 ? diffDays : 0;
}

module.exports = {
  ApiError,
  escapeRegex,
  isValidObjectId,
  validateEmail,
  parseStrictInteger,
  parsePagination,
  computeLateDays
};
