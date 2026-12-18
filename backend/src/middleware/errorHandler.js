const { isProduction, isTest } = require("../config/env");

function notFoundHandler(req, res) {
  res.status(404).json({
    success: false,
    message: `Cannot ${req.method} ${req.originalUrl} - Route not found`
  });
}

function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }

  // Invalid JSON body from express.json()
  if (err instanceof SyntaxError && err.status === 400 && "body" in err) {
    return res.status(400).json({
      success: false,
      message: "Invalid JSON payload in request body."
    });
  }

  // Mongoose ValidationError
  if (err.name === "ValidationError") {
    const details = Object.values(err.errors || {}).map(e => e.message);
    return res.status(400).json({
      success: false,
      message: details[0] || "Validation failed.",
      details
    });
  }

  // Mongoose CastError (bad ObjectId etc.)
  if (err.name === "CastError") {
    return res.status(400).json({
      success: false,
      message: `Invalid value for field '${err.path}'.`
    });
  }

  // MongoDB Duplicate Key Error
  if (err.code === 11000) {
    return res.status(409).json({
      success: false,
      message: "A record with the same unique value already exists."
    });
  }

  const statusCode = err.status || err.statusCode || 500;

  if (!isTest) {
    console.error(`[ERROR] ${req.method} ${req.originalUrl} -> ${statusCode}:`, err.message || err);
  }

  const message = statusCode >= 500 && isProduction
    ? "Internal Server Error"
    : (err.message || "Internal Server Error");

  const payload = {
    success: false,
    message
  };

  if (err.details !== undefined) {
    payload.details = err.details;
  }

  if (!isProduction && !isTest && err.stack && statusCode >= 500) {
    payload.stack = err.stack;
  }

  return res.status(statusCode).json(payload);
}

module.exports = { notFoundHandler, errorHandler };
