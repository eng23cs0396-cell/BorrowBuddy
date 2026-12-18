const jwt = require("jsonwebtoken");
const User = require("../models/User");
const { JWT_SECRET } = require("../config/env");

async function authenticate(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== "string") {
    return res.status(401).json({
      success: false,
      message: "Authorization header required. Use format: Bearer <token>"
    });
  }

  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0] !== "Bearer" || !parts[1]) {
    return res.status(401).json({
      success: false,
      message: "Invalid Authorization header format. Use: Bearer <token>"
    });
  }

  let decoded;
  try {
    decoded = jwt.verify(parts[1], JWT_SECRET);
  } catch {
    return res.status(401).json({
      success: false,
      message: "Session expired or invalid token. Please log in again."
    });
  }

  // Always check user, token revocation version, and current role against DB
  try {
    const user = await User.findById(decoded.id)
      .select("name email role tokenVersion createdAt updatedAt")
      .lean();
    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Account no longer exists. Please log in again."
      });
    }

    const currentVersion = user.tokenVersion || 0;
    const tokenVersion = decoded.tv ?? 0;
    if (tokenVersion !== currentVersion) {
      return res.status(401).json({
        success: false,
        message: "Session has been revoked. Please log in again."
      });
    }

    req.user = {
      id: String(user._id),
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt
    };
    next();
  } catch (err) {
    next(err);
  }
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required."
      });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: `Access denied. Required role: ${allowedRoles.join(" or ")}.`
      });
    }
    next();
  };
}

module.exports = { authenticate, requireRole };
