const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const Borrow = require("../models/Borrow");
const { JWT_SECRET, JWT_EXPIRES_IN, MAX_ACTIVE_BORROWS, MAX_RENEWALS, FINE_PER_DAY } = require("../config/env");
const { authenticate } = require("../middleware/auth");
const { authRateLimiter } = require("../middleware/rateLimit");
const { validateEmail } = require("../utils/validation");

const router = express.Router();

const MIN_PASSWORD_LENGTH = 8;

router.post("/register", authRateLimiter, async (req, res, next) => {
  try {
    let { name, email, password } = req.body || {};

    if (!name || typeof name !== "string" || name.trim().length < 2) {
      return res.status(400).json({
        success: false,
        message: "Name must be at least 2 characters long."
      });
    }

    if (!email || !validateEmail(email)) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid email address."
      });
    }

    if (!password || typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
      return res.status(400).json({
        success: false,
        message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`
      });
    }

    name = name.trim();
    email = email.trim().toLowerCase();

    const existingUser = await User.findOne({ email }).lean();
    if (existingUser) {
      return res.status(409).json({
        success: false,
        message: "An account with this email already exists."
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    // Public registration always creates a student account to prevent privilege escalation.
    let user;
    try {
      user = await User.create({
        name,
        email,
        password: hashedPassword,
        role: "student"
      });
    } catch (createErr) {
      if (createErr.code === 11000) {
        return res.status(409).json({
          success: false,
          message: "An account with this email already exists."
        });
      }
      throw createErr;
    }

    return res.status(201).json({
      success: true,
      message: "User registered successfully.",
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role
      }
    });
  } catch (err) {
    next(err);
  }
});

router.post("/login", authRateLimiter, async (req, res, next) => {
  try {
    let { email, password } = req.body || {};

    if (!email || !password || typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({
        success: false,
        message: "Email and password are required."
      });
    }

    email = email.trim().toLowerCase();

    const user = await User.findOne({ email }).select("+password");
    if (!user) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password."
      });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password."
      });
    }

    // Embed user ID and tokenVersion only; role & revocation are verified against DB per request
    const token = jwt.sign(
      { id: user._id, tv: user.tokenVersion || 0 },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    return res.json({
      success: true,
      token,
      role: user.role,
      name: user.name,
      email: user.email,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role
      }
    });
  } catch (err) {
    next(err);
  }
});

router.post("/logout", authenticate, async (req, res, next) => {
  try {
    await User.findByIdAndUpdate(req.user._id, { $inc: { tokenVersion: 1 } });
    return res.json({
      success: true,
      message: "Logged out. All active sessions have been revoked."
    });
  } catch (err) {
    next(err);
  }
});

router.get("/me", authenticate, async (req, res, next) => {
  try {
    const [activeBorrowCount, unpaidFinesAgg] = await Promise.all([
      Borrow.countDocuments({ userId: req.user._id, returned: false }),
      Borrow.aggregate([
        { $match: { userId: req.user._id, fineAmount: { $gt: 0 }, finePaid: false } },
        { $group: { _id: null, total: { $sum: "$fineAmount" } } }
      ])
    ]);

    const unpaidFines = unpaidFinesAgg[0]?.total || 0;

    return res.json({
      success: true,
      user: {
        id: req.user.id,
        name: req.user.name,
        email: req.user.email,
        role: req.user.role,
        createdAt: req.user.createdAt,
        updatedAt: req.user.updatedAt
      },
      summary: {
        activeBorrowCount,
        maxActiveBorrows: MAX_ACTIVE_BORROWS,
        maxRenewals: MAX_RENEWALS,
        finePerDay: FINE_PER_DAY,
        unpaidFines
      }
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
