const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const path = require("path");
const swaggerUi = require("swagger-ui-express");

const { ALLOWED_ORIGINS, TRUST_PROXY, isProduction } = require("./config/env");
const { apiRateLimiter } = require("./middleware/rateLimit");
const { notFoundHandler, errorHandler } = require("./middleware/errorHandler");
const healthRoutes = require("./routes/health");
const authRoutes = require("./routes/auth");
const bookRoutes = require("./routes/books");
const borrowRoutes = require("./routes/borrows");
const exchangeRoutes = require("./routes/exchanges");
const reservationRoutes = require("./routes/reservations");
const openApiSpec = require("./docs/openapi");

const app = express();

// Trust reverse proxy headers (e.g. X-Forwarded-For) when configured so rate limits work accurately
app.set("trust proxy", TRUST_PROXY);

// Strict CSP: NO 'unsafe-inline' for scripts or inline event handler attributes
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://fonts.gstatic.com"],
        imgSrc: ["'self'", "data:"],
        connectSrc: ["'self'", "http://localhost:5000", "http://127.0.0.1:5000"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"]
      }
    }
  })
);

// CORS
const corsOptions = {
  origin(origin, callback) {
    if (!origin || origin === "null") return callback(null, true);
    if (!isProduction) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);

    const err = new Error(`CORS policy violation: Origin '${origin}' is not allowed`);
    err.status = 403;
    return callback(err);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"]
};

app.use(cors(corsOptions));
app.use(express.json({ limit: "1mb" }));

// Health check (exempt from rate limits so orchestrators/monitors never get throttled)
app.use(healthRoutes);

// OpenAPI spec JSON (strict CSP applies)
app.get("/api-docs.json", (req, res) => {
  res.json(openApiSpec);
});

// Swagger UI requires inline bootstrap scripts; scope relaxed CSP ONLY to /api-docs
app.use(
  "/api-docs",
  helmet.contentSecurityPolicy({
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'"]
    }
  }),
  swaggerUi.serve,
  swaggerUi.setup(openApiSpec)
);

// General rate limiter across all API endpoints
app.use(apiRateLimiter);

// API Routes
app.use(authRoutes);
app.use(bookRoutes);
app.use(borrowRoutes);
app.use(exchangeRoutes);
app.use(reservationRoutes);

// Serve static frontend so users can visit http://localhost:5000 directly
const frontendDir = path.join(__dirname, "..", "..", "frontend");
app.use(express.static(frontendDir));

// Error Handlers
app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
