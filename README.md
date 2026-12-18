# 📚 LibShare - Library Management & Peer Exchange Platform

LibShare is a full-stack library management and peer-to-peer book sharing platform built with **Node.js, Express 5, MongoDB/Mongoose, and Vanilla Web Technologies**. It supports library loans (with borrow limits, renewals, overdue fines, and reservations), peer-owned book exchanges with an atomic state machine, hardened DB-verified JWT auth, strict CSP, Docker, and GitHub Actions CI.

---

## 🏗️ Project Structure

```text
libshare/
├── .github/workflows/ci.yml      # GitHub Actions CI (MongoDB 7 service, CSP check, tests)
├── Dockerfile                    # Multi-stage production container (non-root user + healthcheck)
├── docker-compose.yml            # App + MongoDB 7 stack
├── backend/
│   ├── .env.example              # Environment variable template
│   ├── server.js                 # Entry point & graceful shutdown
│   ├── scripts/seedAdmin.js      # Safe CLI admin creation (`npm run seed:admin`)
│   ├── src/
│   │   ├── app.js                # Express app (strict CSP, CORS, rate limits, Swagger, static UI)
│   │   ├── config/               # env.js (dotenv + prod JWT guard), db.js
│   │   ├── models/               # User, Book, Borrow, ExchangeRequest, Reservation
│   │   ├── middleware/           # DB-backed Bearer auth, role guard, rate limiters, error handler
│   │   ├── routes/               # health, auth, books, borrows, exchanges, reservations
│   │   ├── utils/                # validation helpers, transaction wrapper
│   │   └── docs/openapi.js       # OpenAPI 3.0 spec
│   └── tests/api.test.js         # Isolated automated API suite (`libshare_test`)
├── frontend/
│   ├── styles.css                # Shared stylesheet
│   ├── config.js                 # Dynamic API base URL resolver
│   ├── api.js                    # Shared fetch helper (Bearer auth, toast, escaping)
│   ├── js/                       # External scripts (zero inline scripts / handlers)
│   │   ├── index.js
│   │   ├── login.js
│   │   ├── register.js
│   │   └── dashboard.js
│   ├── index.html
│   ├── login.html
│   ├── register.html
│   └── dashboard.html
└── books.json                    # Initial catalog seed data
```

---

## 🔄 Peer Exchange State Machine

Books have `bookType: "library" | "peer"` and `ownerId` (`null` for library books, user ID for peer-owned books).

- `requested` → `accepted` *(owner only; atomically reserves 1 copy)*
- `requested` → `declined` *(owner only)*
- `requested` → `cancelled` *(requester only)*
- `accepted` → `handed_over` *(owner only; sets `dueDate`)*
- `accepted` → `cancelled` *(owner or requester; atomically restores 1 copy)*
- `handed_over` → `returned` *(owner or requester; atomically restores 1 copy)*
- Terminal states: `returned`, `declined`, `cancelled`

All transitions use atomic conditional `findOneAndUpdate` calls with explicit standalone-MongoDB rollback on book update failures (and true ACID transactions when running on a replica set / Atlas).

---

## 📡 API Reference

Interactive Swagger UI: **`http://localhost:5000/api-docs`** (raw spec: `/api-docs.json`).

### System & Auth
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | No | Server uptime and MongoDB readiness |
| `POST` | `/register` | No | Register a student account (`201`, duplicate `409`) |
| `POST` | `/login` | No | Sign in and receive JWT (`200`, invalid `401`) |
| `GET` | `/me` | Bearer | DB-verified profile + active loan & fine summary |

### Books
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/books` | No | Paginated catalog (`?search=&type=library\|peer&page=&limit=`) |
| `GET` | `/books/mine` | Bearer | Current user's peer-listed books |
| `GET` | `/books/:id` | No | Single book details |
| `POST` | `/books` | Admin | Add library-owned book |
| `POST` | `/books/peer` | Bearer | List a peer-owned book for exchange |
| `PATCH` | `/books/:id` | Admin / Owner | Single atomic conditional update (stock-race safe) |
| `DELETE` | `/books/:id` | Admin / Owner | Delete book (blocked with `409` if active loans/exchanges exist) |

### Library Loans & Reservations
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/borrow/:bookId` | Bearer | Borrow library copy (borrow limit, overdue & unpaid fine checks) |
| `POST` | `/borrow/:borrowId/renew` | Owner | Renew active non-overdue loan (`+7d`, max renewals, no pending reservation) |
| `POST` | `/return/:borrowId` | Owner / Admin | Return atomically with standalone rollback, fines & reservation notification |
| `GET` | `/my-borrows` | Bearer | Current user's loans with live overdue/fine fields |
| `GET` | `/admin/borrows` | Admin | All loans (`?status=active\|overdue\|unpaid\|returned`) |
| `POST` | `/admin/borrows/:borrowId/pay-fine` | Admin | Mark overdue fine paid |
| `POST` | `/reservations` | Bearer | Reserve an out-of-stock library book |
| `GET` | `/my-reservations` | Bearer | Current user's reservations |
| `POST` | `/reservations/:id/cancel` | Owner / Admin | Cancel reservation (`DELETE /reservations/:id` also supported) |

### Peer Exchanges
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/exchanges` | Bearer | Create exchange request (`-> requested`) |
| `GET` | `/exchanges` | Bearer | List user's exchanges (`?role=owner\|requester&status=`) |
| `GET` | `/exchanges/:id` | Participant / Admin | Single exchange request |
| `POST` | `/exchanges/:id/accept` | Owner | `requested -> accepted` (atomic copy reserve) |
| `POST` | `/exchanges/:id/decline` | Owner | `requested -> declined` |
| `POST` | `/exchanges/:id/handover` | Owner | `accepted -> handed_over` |
| `POST` | `/exchanges/:id/return` | Participant | `handed_over -> returned` (atomic copy restore + rollback) |
| `POST` | `/exchanges/:id/cancel` | Participant | Cancel `requested` (requester) or `accepted` (either; restores copy) |

---

## 🔒 Security Highlights

- **Strict CSP:** `script-src 'self'` and `script-src-attr 'none'` (all frontend scripts live in `frontend/js/` with zero inline handlers). Relaxed CSP is scoped exclusively to `/api-docs`.
- **DB-verified JWT auth:** Tokens only carry the user ID; every authenticated request verifies user existence and current `role` against MongoDB.
- **Layered rate limiting:** `apiRateLimiter` (global), `writeRateLimiter` (mutations), and `authRateLimiter` (`/register`, `/login`).
- **Fail-fast config:** Production startup refuses to run without `JWT_SECRET`.

---

## 🚀 Local & Docker Setup

### Local
```bash
cd backend
cp .env.example .env
npm install
npm start          # or `npm run dev`
npm run seed:admin # creates admin using ADMIN_EMAIL / ADMIN_PASSWORD
```

### Docker Compose
```bash
JWT_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))") docker compose up --build
```
Access the app at **`http://localhost:5000`** and Swagger UI at **`http://localhost:5000/api-docs`**.

### Automated Tests
```bash
cd backend
npm test
```
Runs against an isolated `libshare_test` database covering auth/DB role revocation, strict CSP headers, atomic `PATCH /books/:id` under concurrency, standalone MongoDB return rollback fault injection, borrow limits (including concurrent boundary), renewals, fines, reservations, full peer exchange state machine & concurrent accepts, and error handling.
