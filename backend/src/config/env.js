const dotenv = require("dotenv");
const path = require("path");

// Load .env from backend/.env without overriding already-set env vars
dotenv.config({ path: path.join(__dirname, "..", "..", ".env") });

const NODE_ENV = process.env.NODE_ENV || "development";
const PORT = Number(process.env.PORT) || 5000;
const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/libshare_final";
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "7d";

let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  if (NODE_ENV === "production") {
    throw new Error("FATAL: JWT_SECRET environment variable must be set in production.");
  }
  JWT_SECRET = "dev_only_libshare_secret_do_not_use_in_prod";
}

const DEFAULT_ORIGINS = [
  "http://localhost:3000",
  "http://localhost:5000",
  "http://127.0.0.1:5000",
  "http://127.0.0.1:5500",
  "http://localhost:5500",
  "http://localhost:8080",
  "http://127.0.0.1:8080"
];

const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(",").map(o => o.trim()).filter(Boolean)
  : DEFAULT_ORIGINS;

// Library policy settings
const LOAN_DURATION_DAYS = Number(process.env.LOAN_DURATION_DAYS) || 7;
const MAX_ACTIVE_BORROWS = Number(process.env.MAX_ACTIVE_BORROWS) || 5;
const MAX_RENEWALS = Number(process.env.MAX_RENEWALS) || 2;
const FINE_PER_DAY = process.env.FINE_PER_DAY !== undefined ? Number(process.env.FINE_PER_DAY) : 5;
const MAX_PEER_COPIES = Number(process.env.MAX_PEER_COPIES) || 3;
const RESERVATION_HOLD_HOURS = Number(process.env.RESERVATION_HOLD_HOURS) || 48;

// Reverse proxy trust configuration (required for accurate IP rate limiting behind proxies)
function parseTrustProxy(val) {
  if (val === undefined || val === "") return false;
  const trimmed = String(val).trim().toLowerCase();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  return val;
}
const TRUST_PROXY = parseTrustProxy(process.env.TRUST_PROXY);

// Rate limit settings
const AUTH_RATE_LIMIT_WINDOW_MS = Number(process.env.AUTH_RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000;
const AUTH_RATE_LIMIT_MAX = Number(process.env.AUTH_RATE_LIMIT_MAX) || 30;
const API_RATE_LIMIT_WINDOW_MS = Number(process.env.API_RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000;
const API_RATE_LIMIT_MAX = Number(process.env.API_RATE_LIMIT_MAX) || 200;
const WRITE_RATE_LIMIT_WINDOW_MS = Number(process.env.WRITE_RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000;
const WRITE_RATE_LIMIT_MAX = Number(process.env.WRITE_RATE_LIMIT_MAX) || 60;

module.exports = {
  NODE_ENV,
  PORT,
  MONGO_URI,
  JWT_SECRET,
  JWT_EXPIRES_IN,
  ALLOWED_ORIGINS,
  LOAN_DURATION_DAYS,
  MAX_ACTIVE_BORROWS,
  MAX_RENEWALS,
  FINE_PER_DAY,
  MAX_PEER_COPIES,
  RESERVATION_HOLD_HOURS,
  TRUST_PROXY,
  AUTH_RATE_LIMIT_WINDOW_MS,
  AUTH_RATE_LIMIT_MAX,
  API_RATE_LIMIT_WINDOW_MS,
  API_RATE_LIMIT_MAX,
  WRITE_RATE_LIMIT_WINDOW_MS,
  WRITE_RATE_LIMIT_MAX,
  isProduction: NODE_ENV === "production",
  isTest: NODE_ENV === "test"
};
