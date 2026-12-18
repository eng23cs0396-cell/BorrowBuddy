const openApiSpec = {
  openapi: "3.0.3",
  info: {
    title: "LibShare API",
    version: "3.1.0",
    description:
      "Library Management & Peer Lending REST API with DB-verified JWT auth & logout revocation, strict CSP, privacy-safe contact sharing, peer copy caps, expiring reservation holds, atomic inventory updates, borrow limits, renewals, overdue fines, and a peer-lending state machine with mutual handover confirmation and lost reporting."
  },
  servers: [{ url: "http://localhost:5000", description: "Local Development Server" }],
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" }
    },
    schemas: {
      BookInput: {
        type: "object",
        required: ["title", "author", "totalCopies"],
        properties: {
          title: { type: "string", example: "Refactoring" },
          author: { type: "string", example: "Martin Fowler" },
          totalCopies: { type: "integer", minimum: 1, example: 4 },
          location: { type: "string", example: "Shelf D4" }
        }
      },
      PeerBookInput: {
        type: "object",
        required: ["title", "author", "totalCopies"],
        properties: {
          title: { type: "string", example: "Dune" },
          author: { type: "string", example: "Frank Herbert" },
          totalCopies: { type: "integer", minimum: 1, maximum: 3, example: 1 },
          location: { type: "string", example: "Campus Cafe" }
        }
      },
      BookUpdateInput: {
        type: "object",
        properties: {
          title: { type: "string" },
          author: { type: "string" },
          totalCopies: { type: "integer", minimum: 1 },
          location: { type: "string" }
        }
      }
    }
  },
  paths: {
    "/health": {
      get: { tags: ["System"], summary: "Health & DB readiness check", responses: { 200: { description: "Healthy" }, 503: { description: "Degraded" } } }
    },
    "/register": {
      post: {
        tags: ["Auth"],
        summary: "Register a student account",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["name", "email", "password"],
                properties: {
                  name: { type: "string" },
                  email: { type: "string", format: "email" },
                  password: { type: "string", minLength: 8 }
                }
              }
            }
          }
        },
        responses: { 201: { description: "Created" }, 400: { description: "Validation error" }, 409: { description: "Duplicate email" } }
      }
    },
    "/login": {
      post: {
        tags: ["Auth"],
        summary: "Sign in and receive JWT (user ID + tokenVersion; role & revocation checked against DB per request)",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["email", "password"], properties: { email: { type: "string" }, password: { type: "string" } } } } }
        },
        responses: { 200: { description: "Authenticated" }, 401: { description: "Invalid credentials" } }
      }
    },
    "/logout": {
      post: {
        tags: ["Auth"],
        summary: "Revoke all active JWT sessions for the current user (increments tokenVersion)",
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: "Logged out & sessions revoked" }, 401: { description: "Unauthorized" } }
      }
    },
    "/me": {
      get: { tags: ["Auth"], summary: "Current user profile + active loan & fine summary", security: [{ bearerAuth: [] }], responses: { 200: { description: "OK" }, 401: { description: "Unauthorized" } } }
    },
    "/books": {
      get: {
        tags: ["Books"],
        summary: "List books (?search=&type=library|peer&page=&limit=). Returns only owner name (never email).",
        parameters: [
          { name: "search", in: "query", schema: { type: "string" } },
          { name: "type", in: "query", schema: { type: "string", enum: ["library", "peer"] } },
          { name: "page", in: "query", schema: { type: "integer", default: 1 } },
          { name: "limit", in: "query", schema: { type: "integer", default: 8, maximum: 50 } }
        ],
        responses: { 200: { description: "Paginated catalog" } }
      },
      post: {
        tags: ["Books"],
        summary: "Add a library-owned book (Admin)",
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/BookInput" } } } },
        responses: { 201: { description: "Created" }, 403: { description: "Admin only" }, 409: { description: "Duplicate" } }
      }
    },
    "/books/peer": {
      post: {
        tags: ["Books"],
        summary: "List a peer-owned book for peer lending (capped at MAX_PEER_COPIES, default 3)",
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/PeerBookInput" } } } },
        responses: { 201: { description: "Listed" }, 400: { description: "Validation error / exceeds peer copy cap" }, 409: { description: "Duplicate listing by same owner" } }
      }
    },
    "/books/mine": {
      get: { tags: ["Books"], summary: "List current user's peer-owned listings", security: [{ bearerAuth: [] }], responses: { 200: { description: "OK" } } }
    },
    "/books/{id}": {
      get: { tags: ["Books"], summary: "Get single book (owner name only; never email)", parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "OK" }, 404: { description: "Not found" } } },
      patch: {
        tags: ["Books"],
        summary: "Atomically update book (Admin for library, owner for peer; peer copy cap enforced)",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/BookUpdateInput" } } } },
        responses: { 200: { description: "Updated" }, 400: { description: "Validation error" }, 403: { description: "Forbidden" }, 409: { description: "Conflict / stock below checked-out copies" } }
      },
      delete: {
        tags: ["Books"],
        summary: "Delete book with no active loans or accepted/handed-over requests",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        responses: { 200: { description: "Deleted" }, 409: { description: "Active loan or peer-lending request exists" } }
      }
    },
    "/borrow/{bookId}": {
      post: { tags: ["Borrows"], summary: "Borrow a library book copy (respects reservation holds, borrow limit, unpaid fines, overdue check)", security: [{ bearerAuth: [] }], parameters: [{ name: "bookId", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Borrowed" }, 403: { description: "Unpaid fine or overdue book" }, 409: { description: "Out of stock, held by reservation, duplicate, or limit reached" } } }
    },
    "/borrow/{borrowId}/renew": {
      post: { tags: ["Borrows"], summary: "Renew an active loan (+7 days if not overdue, below max renewals, no pending reservations)", security: [{ bearerAuth: [] }], parameters: [{ name: "borrowId", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Renewed" }, 409: { description: "Overdue, max renewals, or reserved" } } }
    },
    "/return/{borrowId}": {
      post: { tags: ["Borrows"], summary: "Return a loan atomically (calculates fines, notifies next reservation with expiring hold, rolls back safely on standalone MongoDB)", security: [{ bearerAuth: [] }], parameters: [{ name: "borrowId", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Returned" }, 409: { description: "Already returned" } } }
    },
    "/my-borrows": {
      get: { tags: ["Borrows"], summary: "Current user's loans with live overdue/fine metadata", security: [{ bearerAuth: [] }], responses: { 200: { description: "OK" } } }
    },
    "/admin/borrows": {
      get: { tags: ["Borrows"], summary: "All loans (?status=active|overdue|unpaid|returned)", security: [{ bearerAuth: [] }], responses: { 200: { description: "OK" }, 403: { description: "Admin only" } } }
    },
    "/admin/borrows/{borrowId}/pay-fine": {
      post: { tags: ["Borrows"], summary: "Mark a loan's overdue fine as paid (Admin)", security: [{ bearerAuth: [] }], parameters: [{ name: "borrowId", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Paid" }, 409: { description: "No fine or already paid" } } }
    },
    "/reservations": {
      post: {
        tags: ["Reservations"],
        summary: "Reserve an out-of-stock library book (protected hold window granted on notification)",
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["bookId"], properties: { bookId: { type: "string" } } } } } },
        responses: { 201: { description: "Reserved" }, 409: { description: "Book in stock or already reserved" } }
      }
    },
    "/my-reservations": {
      get: { tags: ["Reservations"], summary: "List current user's reservations (lazily expires stale holds)", security: [{ bearerAuth: [] }], responses: { 200: { description: "OK" } } }
    },
    "/reservations/{id}/cancel": {
      post: { tags: ["Reservations"], summary: "Cancel a reservation (promotes next pending user if cancelled while notified)", security: [{ bearerAuth: [] }], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Cancelled" } } }
    },
    "/exchanges": {
      post: {
        tags: ["Peer Lending"],
        summary: "Request to borrow a peer-owned book (state -> requested; emails stay hidden)",
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["bookId"], properties: { bookId: { type: "string" }, message: { type: "string" } } } } } },
        responses: { 201: { description: "Requested" }, 400: { description: "Not a peer book or own book" }, 409: { description: "Duplicate or out of stock" } }
      },
      get: {
        tags: ["Peer Lending"],
        summary: "List user's peer-lending requests (?role=owner|requester&status=active|overdue|lost|returned|...). Emails shown only when accepted/handed_over/lost.",
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: "OK" } }
      }
    },
    "/exchanges/{id}": {
      get: { tags: ["Peer Lending"], summary: "Get single peer-lending request", security: [{ bearerAuth: [] }], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "OK" } } }
    },
    "/exchanges/{id}/accept": {
      post: { tags: ["Peer Lending"], summary: "Owner accepts (requested -> accepted), reserves copy & shares contact emails", security: [{ bearerAuth: [] }], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Accepted" }, 409: { description: "Invalid transition or no copies left" } } }
    },
    "/exchanges/{id}/decline": {
      post: { tags: ["Peer Lending"], summary: "Owner declines (requested -> declined)", security: [{ bearerAuth: [] }], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Declined" }, 409: { description: "Invalid transition" } } }
    },
    "/exchanges/{id}/handover": {
      post: { tags: ["Peer Lending"], summary: "Mutual handover confirmation (owner AND borrower confirm -> handed_over with dueDate)", security: [{ bearerAuth: [] }], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Confirmed (or handed over once both confirm)" }, 409: { description: "Invalid transition or already confirmed by this user" } } }
    },
    "/exchanges/{id}/return": {
      post: { tags: ["Peer Lending"], summary: "Owner or borrower marks returned (handed_over -> returned) & restores copy", security: [{ bearerAuth: [] }], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Returned" }, 409: { description: "Invalid transition" } } }
    },
    "/exchanges/{id}/lost": {
      post: {
        tags: ["Peer Lending"],
        summary: "Owner or borrower reports a handed-over book as lost (terminal state; copy stays decremented)",
        security: [{ bearerAuth: [] }],
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { notes: { type: "string" } } } } } },
        responses: { 200: { description: "Reported lost" }, 409: { description: "Invalid transition" } }
      }
    },
    "/exchanges/{id}/cancel": {
      post: { tags: ["Peer Lending"], summary: "Cancel (requested: requester; accepted: requester or owner & restores copy)", security: [{ bearerAuth: [] }], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { 200: { description: "Cancelled" }, 409: { description: "Invalid transition" } } }
    }
  }
};

module.exports = openApiSpec;
