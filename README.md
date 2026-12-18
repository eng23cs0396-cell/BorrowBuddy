# 📚 LibShare - Library Management & Peer Lending Platform

LibShare is a full-stack library management and **peer-to-peer book lending** platform built with **Node.js, Express 5, MongoDB/Mongoose, and Vanilla Web Technologies**. It supports library loans (with borrow limits, renewals, overdue fines, and expiring reservation holds), peer lending (not barter swaps) with an atomic state machine, DB-verified JWT auth with server-side logout revocation, strict CSP, Docker, and GitHub Actions CI.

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
│   │   ├── app.js                # Express app (trust proxy, strict CSP, CORS, rate limits, Swagger, static UI)
│   │   ├── config/               # env.js (dotenv + prod JWT guard), db.js
│   │   ├── models/               # User, Book, Borrow, ExchangeRequest, Reservation
│   │   ├── middleware/           # DB-backed Bearer auth + revocation check, role guard, rate limiters, error handler
│   │   ├── routes/               # health, auth, books, borrows, exchanges, reservations
│   │   ├── utils/                # validation helpers, reservation hold logic, transaction wrapper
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

## 🔄 Peer Lending State Machine

Books have `bookType: "library" | "peer"` and `ownerId` (`null` for library books, user ID for peer-owned books). Peer-lending listings are capped at `MAX_PEER_COPIES` (default `3`).

> **Privacy:** Public catalog endpoints (`GET /books`, `GET /books/:id`) return only the owner's `name` — never their email. Participant emails in `/exchanges` are revealed **only** once a request reaches `accepted`, `handed_over`, or `lost`.

Transitions:
- `requested` → `accepted` *(owner only; atomically reserves 1 copy & shares contact emails)*
- `requested` → `declined` *(owner only)*
- `requested` → `cancelled` *(requester only)*
- `accepted` → `handed_over` *(**mutual confirmation**: both owner and borrower must call `/handover`; sets `dueDate` + tracks overdue status)*
- `accepted` → `cancelled` *(owner or requester; atomically restores 1 copy)*
- `handed_over` → `returned` *(owner or requester; atomically restores 1 copy)*
- `handed_over` → `lost` *(owner or requester; terminal state, leaves copy decremented)*
- Terminal states: `returned`, `declined`, `cancelled`, `lost`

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
| `POST` | `/logout` | Bearer | Revoke all active tokens server-side (`tokenVersion` bump) |
| `GET` | `/me` | Bearer | DB-verified profile + active loan & fine summary |

### Books
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/books` | No | Paginated catalog (`?search=&type=library\|peer&page=&limit=`), owner `name` only |
| `GET` | `/books/mine` | Bearer | Current user's peer-listed books |
| `GET` | `/books/:id` | No | Single book details (owner `name` only) |
| `POST` | `/books` | Admin | Add library-owned book |
| `POST` | `/books/peer` | Bearer | List peer-owned book (`1..MAX_PEER_COPIES`, default `3`) |
| `PATCH` | `/books/:id` | Admin / Owner | Single atomic conditional update (stock-race safe) |
| `DELETE` | `/books/:id` | Admin / Owner | Delete book (blocked with `409` if active loans/requests exist) |

### Library Loans & Reservations
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/borrow/:bookId` | Bearer | Borrow library copy (protects notified reservation holds, enforces borrow limit, overdue & fine checks) |
| `POST` | `/borrow/:borrowId/renew` | Owner | Renew active non-overdue loan (`+7d`, max renewals, no pending reservation) |
| `POST` | `/return/:borrowId` | Owner / Admin | Return atomically with standalone rollback, fines & reservation hold notification |
| `GET` | `/my-borrows` | Bearer | Current user's loans with live overdue/fine fields |
| `GET` | `/admin/borrows` | Admin | All loans (`?status=active\|overdue\|unpaid\|returned`) |
| `POST` | `/admin/borrows/:borrowId/pay-fine` | Admin | Mark overdue fine paid |
| `POST` | `/reservations` | Bearer | Reserve an out-of-stock library book |
| `GET` | `/my-reservations` | Bearer | Current user's reservations (lazily expires stale holds) |
| `POST` | `/reservations/:id/cancel` | Owner / Admin | Cancel reservation (promotes next pending user if cancelled while notified) |

### Peer Lending (`/exchanges`)
| Method | Endpoint | Auth | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/exchanges` | Bearer | Request to borrow a peer-owned book (`-> requested`) |
| `GET` | `/exchanges` | Bearer | List user's requests (`?role=owner\|requester&status=active\|overdue\|lost\|returned`) |
| `GET` | `/exchanges/:id` | Participant / Admin | Single request (emails hidden unless accepted/handed_over/lost) |
| `POST` | `/exchanges/:id/accept` | Owner | `requested -> accepted` (atomic copy reserve & contact sharing) |
| `POST` | `/exchanges/:id/decline` | Owner | `requested -> declined` |
| `POST` | `/exchanges/:id/handover` | Participant | Mutual confirmation (`accepted -> handed_over` once both confirm) |
| `POST` | `/exchanges/:id/return` | Participant | `handed_over -> returned` (atomic copy restore + rollback) |
| `POST` | `/exchanges/:id/lost` | Participant | `handed_over -> lost` (terminal; copy stays decremented) |
| `POST` | `/exchanges/:id/cancel` | Participant | Cancel `requested` (requester) or `accepted` (either; restores copy) |

---

## 🔒 Security Highlights

- **Strict CSP:** `script-src 'self'` and `script-src-attr 'none'` (all frontend scripts live in `frontend/js/` with zero inline handlers). Relaxed CSP is scoped exclusively to `/api-docs`.
- **DB-verified JWT auth & revocation:** Tokens carry only `{ id, tv }`; every authenticated request checks user existence, `tokenVersion`, and current `role` against MongoDB. `POST /logout` increments `tokenVersion`, immediately revoking all active tokens. *(The frontend stores the token in `localStorage`, mitigated by the strict CSP.)*
- **Reverse-proxy support:** Set `TRUST_PROXY=1` behind Nginx/Render/Railway so rate limits key on real client IPs.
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
Runs against an isolated `libshare_test` database.
