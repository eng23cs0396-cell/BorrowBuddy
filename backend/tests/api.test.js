// Isolate tests from the dev/prod database and set testable policy thresholds
process.env.NODE_ENV = "test";
process.env.MONGO_URI = process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017/libshare_test";
process.env.JWT_SECRET = "test_secret_key_for_libshare_suite";
process.env.MAX_ACTIVE_BORROWS = "3";
process.env.MAX_RENEWALS = "2";
process.env.FINE_PER_DAY = "5";

const http = require("http");
const assert = require("assert");
const bcrypt = require("bcryptjs");
const { app, mongoose, connectDB, disconnectDB, User, Book, Borrow } = require("../server");
const ExchangeRequest = require("../src/models/ExchangeRequest");
const Reservation = require("../src/models/Reservation");

let testServer;
let port;

function apiRequest(method, path, body = null, { token = null, rawAuth = null, rawBody = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = rawBody !== null ? rawBody : (body !== null ? JSON.stringify(body) : null);
    const headers = {};

    if (data !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(data);
    }
    if (rawAuth !== null) {
      headers["Authorization"] = rawAuth;
    } else if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    const req = http.request(
      { hostname: "127.0.0.1", port, path, method, headers },
      (res) => {
        let resBody = "";
        res.on("data", (chunk) => { resBody += chunk; });
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(resBody) });
          } catch {
            resolve({ status: res.statusCode, headers: res.headers, body: resBody });
          }
        });
      }
    );

    req.on("error", reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

async function runAllTests() {
  console.log("=================================================");
  console.log("      LIBSHARE AUTOMATED TEST SUITE              ");
  console.log("=================================================\n");

  const uri = process.env.MONGO_URI;
  assert.ok(uri.includes("_test"), `Refusing to run destructive test setup on non-test URI: ${uri}`);

  await connectDB(uri, { seed: false });
  await Promise.all([
    User.deleteMany({}),
    Book.deleteMany({}),
    Borrow.deleteMany({}),
    ExchangeRequest.deleteMany({}),
    Reservation.deleteMany({})
  ]);

  await new Promise((resolve) => {
    testServer = app.listen(0, "127.0.0.1", () => {
      port = testServer.address().port;
      console.log(`[SETUP] Test server on port ${port} using isolated DB: ${mongoose.connection.name}\n`);
      resolve();
    });
  });

  let passed = 0;
  let failed = 0;

  async function test(name, fn) {
    process.stdout.write(`• ${name}... `);
    try {
      await fn();
      console.log("\x1b[32mPASSED\x1b[0m");
      passed++;
    } catch (err) {
      console.log("\x1b[31mFAILED\x1b[0m");
      console.error("  Error:", err.message);
      if (err.actual !== undefined && err.expected !== undefined) {
        console.error(`  Expected: ${err.expected}, Actual: ${err.actual}`);
      }
      failed++;
    }
  }

  const ts = Date.now();
  const aliceEmail = `alice_${ts}@test.com`;
  const bobEmail = `bob_${ts}@test.com`;
  const charlieEmail = `charlie_${ts}@test.com`;
  const adminEmail = `admin_${ts}@test.com`;
  let aliceToken = "";
  let bobToken = "";
  let charlieToken = "";
  let adminToken = "";
  let libraryBookId = "";

  try {
    /* ------------------------------------------------------------------ */
    /* 1. SYSTEM, STRICT CSP, DOCS & STATIC ASSETS                        */
    /* ------------------------------------------------------------------ */

    await test("GET /health reports healthy DB & Helmet sets strict CSP without unsafe-inline scripts", async () => {
      const res = await apiRequest("GET", "/health");
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.database.connected, true);
      const csp = res.headers["content-security-policy"] || "";
      assert.ok(csp.includes("script-src 'self'"), `Expected strict script-src in CSP, got: ${csp}`);
      assert.ok(!csp.includes("script-src 'self' 'unsafe-inline'"), "script-src must not allow unsafe-inline");
      assert.ok(csp.includes("script-src-attr 'none'"), "script-src-attr must be none");
    });

    await test("GET /api-docs/ and external frontend scripts are served", async () => {
      const docs = await apiRequest("GET", "/api-docs/");
      assert.strictEqual(docs.status, 200);
      assert.ok(String(docs.body).includes("swagger-ui"));

      for (const asset of [
        "/index.html", "/login.html", "/register.html", "/dashboard.html",
        "/styles.css", "/config.js", "/api.js",
        "/js/index.js", "/js/login.js", "/js/register.js", "/js/dashboard.js"
      ]) {
        const res = await apiRequest("GET", asset);
        assert.strictEqual(res.status, 200, `Expected 200 for ${asset}`);
      }
    });

    await test("GET /api-docs.json serves OpenAPI 3.0 spec with exchange & reservation routes", async () => {
      const res = await apiRequest("GET", "/api-docs.json");
      assert.strictEqual(res.status, 200);
      assert.ok(res.body.paths["/exchanges"]);
      assert.ok(res.body.paths["/reservations"]);
      assert.ok(res.body.paths["/borrow/{borrowId}/renew"]);
    });

    /* ------------------------------------------------------------------ */
    /* 2. AUTH & DB-VERIFIED ROLE CHECKS                                  */
    /* ------------------------------------------------------------------ */

    await test("POST /register validates inputs, prevents admin escalation, rejects duplicate (409)", async () => {
      assert.strictEqual((await apiRequest("POST", "/register", { name: "A", email: "bad", password: "StrongPassword123" })).status, 400);
      assert.strictEqual((await apiRequest("POST", "/register", { name: "Alice", email: aliceEmail, password: "short" })).status, 400);

      const created = await apiRequest("POST", "/register", {
        name: "Alice",
        email: aliceEmail,
        password: "StrongPassword123",
        role: "admin"
      });
      assert.strictEqual(created.status, 201);
      assert.strictEqual(created.body.user.role, "student");

      const dup = await apiRequest("POST", "/register", {
        name: "Alice Dup",
        email: aliceEmail,
        password: "StrongPassword123"
      });
      assert.strictEqual(dup.status, 409);
    });

    await test("POST /login returns 401 for wrong password and 200 + JWT for valid credentials", async () => {
      const bad = await apiRequest("POST", "/login", { email: aliceEmail, password: "WrongPassword123" });
      assert.strictEqual(bad.status, 401);

      const ok = await apiRequest("POST", "/login", { email: aliceEmail, password: "StrongPassword123" });
      assert.strictEqual(ok.status, 200);
      assert.ok(ok.body.token);
      aliceToken = ok.body.token;
    });

    await test("Auth rejects raw non-Bearer token and verifies role/existence live against DB", async () => {
      const raw = await apiRequest("GET", "/me", null, { rawAuth: aliceToken });
      assert.strictEqual(raw.status, 401);

      // Create temp admin, get JWT, then demote in DB — next call MUST get 403 immediately
      const tempEmail = `demote_${ts}@test.com`;
      const hash = await bcrypt.hash("AdminPass123!", 10);
      const tempUser = await User.create({ name: "Temp Admin", email: tempEmail, password: hash, role: "admin" });
      const login = await apiRequest("POST", "/login", { email: tempEmail, password: "AdminPass123!" });
      const tempToken = login.body.token;

      assert.strictEqual((await apiRequest("GET", "/admin/borrows", null, { token: tempToken })).status, 200);
      await User.findByIdAndUpdate(tempUser._id, { $set: { role: "student" } });
      assert.strictEqual((await apiRequest("GET", "/admin/borrows", null, { token: tempToken })).status, 403);

      // Delete user in DB — still-valid JWT MUST get 401 immediately
      await User.deleteOne({ _id: tempUser._id });
      assert.strictEqual((await apiRequest("GET", "/me", null, { token: tempToken })).status, 401);
    });

    // Seed permanent admin, Bob, and Charlie
    const adminHash = await bcrypt.hash("AdminPass123!", 10);
    await User.create({ name: "Admin", email: adminEmail, password: adminHash, role: "admin" });
    adminToken = (await apiRequest("POST", "/login", { email: adminEmail, password: "AdminPass123!" })).body.token;

    await apiRequest("POST", "/register", { name: "Bob", email: bobEmail, password: "StrongPassword123" });
    bobToken = (await apiRequest("POST", "/login", { email: bobEmail, password: "StrongPassword123" })).body.token;

    await apiRequest("POST", "/register", { name: "Charlie", email: charlieEmail, password: "StrongPassword123" });
    charlieToken = (await apiRequest("POST", "/login", { email: charlieEmail, password: "StrongPassword123" })).body.token;

    /* ------------------------------------------------------------------ */
    /* 3. ATOMIC BOOK CRUD & PATCH STOCK-COUNT RACE FIX                   */
    /* ------------------------------------------------------------------ */

    await test("POST /books creates library book (201), rejects duplicate (409) and non-integer copies (400)", async () => {
      assert.strictEqual((await apiRequest("POST", "/books", { title: "X", author: "Y", totalCopies: 1 }, { token: aliceToken })).status, 403);
      assert.strictEqual((await apiRequest("POST", "/books", { title: "X", author: "Y", totalCopies: "2abc" }, { token: adminToken })).status, 400);

      const res = await apiRequest(
        "POST",
        "/books",
        { title: "Clean Architecture", author: "Robert C. Martin", totalCopies: 3, location: "Shelf D4" },
        { token: adminToken }
      );
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.body.book.bookType, "library");
      libraryBookId = res.body.book._id;

      const dup = await apiRequest(
        "POST",
        "/books",
        { title: "clean architecture", author: "robert c. martin", totalCopies: 1 },
        { token: adminToken }
      );
      assert.strictEqual(dup.status, 409);
    });

    await test("PATCH /books/:id updates stock atomically under concurrent borrow and handles $literal titles", async () => {
      const book = await Book.create({
        title: `Atomic Patch ${ts}`,
        author: "Tester",
        totalCopies: 3,
        availableCopies: 3,
        location: "Shelf A1",
        bookType: "library"
      });

      // Fire PATCH totalCopies=5 and POST /borrow simultaneously
      const [patchRes, borrowRes] = await Promise.all([
        apiRequest("PATCH", `/books/${book._id}`, { totalCopies: 5, title: "$Literal Title" }, { token: adminToken }),
        apiRequest("POST", `/borrow/${book._id}`, null, { token: aliceToken })
      ]);

      assert.strictEqual(patchRes.status, 200);
      assert.strictEqual(borrowRes.status, 200);

      const inDb = await Book.findById(book._id).lean();
      assert.strictEqual(inDb.title, "$Literal Title");
      assert.strictEqual(inDb.totalCopies, 5);
      // Regardless of operation order, 1 active loan means availableCopies MUST be exactly 4
      assert.strictEqual(inDb.availableCopies, 4);

      // Cannot shrink below active borrows (1)
      assert.strictEqual((await apiRequest("PATCH", `/books/${book._id}`, { totalCopies: 0 }, { token: adminToken })).status, 400);

      // Create second active loan, then try shrinking to 1 (must return 409)
      const b2 = await apiRequest("POST", `/borrow/${book._id}`, null, { token: bobToken });
      assert.strictEqual(b2.status, 200);
      const shrinkFail = await apiRequest("PATCH", `/books/${book._id}`, { totalCopies: 1 }, { token: adminToken });
      assert.strictEqual(shrinkFail.status, 409);

      // Clean up borrows
      await apiRequest("POST", `/return/${borrowRes.body.borrow._id}`, null, { token: aliceToken });
      await apiRequest("POST", `/return/${b2.body.borrow._id}`, null, { token: bobToken });
    });

    /* ------------------------------------------------------------------ */
    /* 4. STANDALONE MONGODB RETURN ROLLBACK SAFETY                       */
    /* ------------------------------------------------------------------ */

    await test("POST /return/:borrowId rolls back Borrow on standalone MongoDB when Book update fails", async () => {
      const book = await Book.create({
        title: `Rollback Test ${ts}`,
        author: "Fault Injector",
        totalCopies: 2,
        availableCopies: 2,
        bookType: "library"
      });

      const borrowRes = await apiRequest("POST", `/borrow/${book._id}`, null, { token: aliceToken });
      assert.strictEqual(borrowRes.status, 200);
      const borrowId = borrowRes.body.borrow._id;

      // Simulate transient MongoDB failure on the SECOND write (Book.findOneAndUpdate)
      const originalFindOneAndUpdate = Book.findOneAndUpdate;
      Book.findOneAndUpdate = () => Promise.reject(new Error("Simulated disk error on Book update"));

      let retRes;
      try {
        retRes = await apiRequest("POST", `/return/${borrowId}`, null, { token: aliceToken });
      } finally {
        Book.findOneAndUpdate = originalFindOneAndUpdate;
      }

      assert.strictEqual(retRes.status, 500);
      const borrowInDb = await Borrow.findById(borrowId).lean();
      assert.strictEqual(borrowInDb.returned, false, "Borrow MUST be rolled back to returned=false");
      assert.strictEqual(borrowInDb.returnDate, undefined, "returnDate MUST be unset after rollback");

      // Normal retry succeeds cleanly
      const retry = await apiRequest("POST", `/return/${borrowId}`, null, { token: aliceToken });
      assert.strictEqual(retry.status, 200);
      assert.strictEqual((await Book.findById(book._id)).availableCopies, 2);
    });

    /* ------------------------------------------------------------------ */
    /* 5. CONCURRENCY, BORROW LIMITS, RENEWALS, FINES & RESERVATIONS      */
    /* ------------------------------------------------------------------ */

    await test("Multi-user concurrent borrow on last copy: 1 succeeds (200), 1 gets 409", async () => {
      const book = await Book.create({
        title: `Last Copy ${ts}`,
        author: "Race",
        totalCopies: 1,
        availableCopies: 1,
        bookType: "library"
      });
      const [r1, r2] = await Promise.all([
        apiRequest("POST", `/borrow/${book._id}`, null, { token: aliceToken }),
        apiRequest("POST", `/borrow/${book._id}`, null, { token: bobToken })
      ]);
      assert.strictEqual([r1, r2].filter(r => r.status === 200).length, 1);
      assert.strictEqual([r1, r2].filter(r => r.status === 409).length, 1);
      assert.strictEqual((await Book.findById(book._id)).availableCopies, 0);

      // Return so users stay clean for limit tests
      const winner = [r1, r2].find(r => r.status === 200);
      const winnerToken = winner === r1 ? aliceToken : bobToken;
      await apiRequest("POST", `/return/${winner.body.borrow._id}`, null, { token: winnerToken });
    });

    await test("Concurrent double-return: only 1 succeeds (200), cross-user gets 403", async () => {
      const borrowRes = await apiRequest("POST", `/borrow/${libraryBookId}`, null, { token: aliceToken });
      assert.strictEqual(borrowRes.status, 200);
      const borrowId = borrowRes.body.borrow._id;

      assert.strictEqual((await apiRequest("POST", `/return/${borrowId}`, null, { token: bobToken })).status, 403);

      const [r1, r2] = await Promise.all([
        apiRequest("POST", `/return/${borrowId}`, null, { token: aliceToken }),
        apiRequest("POST", `/return/${borrowId}`, null, { token: aliceToken })
      ]);
      assert.strictEqual([r1, r2].filter(r => r.status === 200).length, 1);
      assert.strictEqual([r1, r2].filter(r => r.status === 409).length, 1);
      assert.strictEqual((await Book.findById(libraryBookId)).availableCopies, 3);
    });

    await test("Per-user borrow limit (MAX_ACTIVE_BORROWS=3) enforced including concurrent boundary", async () => {
      const books = await Book.insertMany([
        { title: `Limit B1 ${ts}`, author: "L", totalCopies: 2, availableCopies: 2, bookType: "library" },
        { title: `Limit B2 ${ts}`, author: "L", totalCopies: 2, availableCopies: 2, bookType: "library" },
        { title: `Limit B3 ${ts}`, author: "L", totalCopies: 2, availableCopies: 2, bookType: "library" },
        { title: `Limit B4 ${ts}`, author: "L", totalCopies: 2, availableCopies: 2, bookType: "library" }
      ]);

      const b1 = await apiRequest("POST", `/borrow/${books[0]._id}`, null, { token: charlieToken });
      const b2 = await apiRequest("POST", `/borrow/${books[1]._id}`, null, { token: charlieToken });
      assert.strictEqual(b1.status, 200);
      assert.strictEqual(b2.status, 200);

      // Charlie has 2 active loans; fire 2 simultaneous borrows -> only 1 should succeed (limit=3)
      const [c1, c2] = await Promise.all([
        apiRequest("POST", `/borrow/${books[2]._id}`, null, { token: charlieToken }),
        apiRequest("POST", `/borrow/${books[3]._id}`, null, { token: charlieToken })
      ]);
      assert.strictEqual([c1, c2].filter(r => r.status === 200).length, 1);
      assert.strictEqual([c1, c2].filter(r => r.status === 409).length, 1);

      const third = [c1, c2].find(r => r.status === 200);
      await apiRequest("POST", `/return/${b1.body.borrow._id}`, null, { token: charlieToken });
      await apiRequest("POST", `/return/${b2.body.borrow._id}`, null, { token: charlieToken });
      await apiRequest("POST", `/return/${third.body.borrow._id}`, null, { token: charlieToken });
    });

    await test("Renewals extend dueDate up to MAX_RENEWALS=2 and stop when reserved", async () => {
      const book = await Book.create({
        title: `Renew Book ${ts}`,
        author: "R",
        totalCopies: 1,
        availableCopies: 1,
        bookType: "library"
      });

      const br = await apiRequest("POST", `/borrow/${book._id}`, null, { token: aliceToken });
      const borrowId = br.body.borrow._id;

      const ren1 = await apiRequest("POST", `/borrow/${borrowId}/renew`, null, { token: aliceToken });
      assert.strictEqual(ren1.status, 200);
      assert.strictEqual(ren1.body.renewCount, 1);

      // Bob reserves the now out-of-stock book -> Alice cannot renew again
      const resv = await apiRequest("POST", "/reservations", { bookId: book._id }, { token: bobToken });
      assert.strictEqual(resv.status, 201);
      assert.strictEqual(resv.body.queuePosition, 1);

      const blockedRenew = await apiRequest("POST", `/borrow/${borrowId}/renew`, null, { token: aliceToken });
      assert.strictEqual(blockedRenew.status, 409);

      // Cancel reservation -> Alice can do her 2nd renewal, but NOT a 3rd
      assert.strictEqual((await apiRequest("POST", `/reservations/${resv.body.reservation._id}/cancel`, null, { token: bobToken })).status, 200);
      assert.strictEqual((await apiRequest("POST", `/borrow/${borrowId}/renew`, null, { token: aliceToken })).status, 200);
      assert.strictEqual((await apiRequest("POST", `/borrow/${borrowId}/renew`, null, { token: aliceToken })).status, 409);

      await apiRequest("POST", `/return/${borrowId}`, null, { token: aliceToken });
    });

    await test("Reservations reject in-stock books, notify next user on return, and fulfill on borrow", async () => {
      const book = await Book.create({
        title: `Reserve Flow ${ts}`,
        author: "Q",
        totalCopies: 1,
        availableCopies: 1,
        bookType: "library"
      });

      // In stock -> 409
      assert.strictEqual((await apiRequest("POST", "/reservations", { bookId: book._id }, { token: bobToken })).status, 409);

      const br = await apiRequest("POST", `/borrow/${book._id}`, null, { token: aliceToken });
      const resv = await apiRequest("POST", "/reservations", { bookId: book._id }, { token: bobToken });
      assert.strictEqual(resv.status, 201);
      assert.strictEqual(resv.body.reservation.status, "pending");

      // Duplicate reservation rejected (409)
      assert.strictEqual((await apiRequest("POST", "/reservations", { bookId: book._id }, { token: bobToken })).status, 409);

      // Alice returns -> Bob's reservation automatically becomes "notified"
      const ret = await apiRequest("POST", `/return/${br.body.borrow._id}`, null, { token: aliceToken });
      assert.strictEqual(ret.status, 200);
      assert.ok(ret.body.nextReservation);
      assert.strictEqual(ret.body.nextReservation.status, "notified");

      // Bob borrows -> reservation becomes "fulfilled"
      const bobBorrow = await apiRequest("POST", `/borrow/${book._id}`, null, { token: bobToken });
      assert.strictEqual(bobBorrow.status, 200);
      const resvAfter = await Reservation.findById(resv.body.reservation._id).lean();
      assert.strictEqual(resvAfter.status, "fulfilled");

      await apiRequest("POST", `/return/${bobBorrow.body.borrow._id}`, null, { token: bobToken });
    });

    await test("Overdue loans compute fines, block new borrows until paid, and admin can mark paid", async () => {
      const br = await apiRequest("POST", `/borrow/${libraryBookId}`, null, { token: bobToken });
      const borrowId = br.body.borrow._id;

      // Backdate dueDate by 3 days to simulate overdue loan
      const pastDue = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      await Borrow.findByIdAndUpdate(borrowId, { $set: { dueDate: pastDue } });

      // Cannot renew overdue loan
      assert.strictEqual((await apiRequest("POST", `/borrow/${borrowId}/renew`, null, { token: bobToken })).status, 409);

      // Return calculates fine = 3 * 5 = 15
      const ret = await apiRequest("POST", `/return/${borrowId}`, null, { token: bobToken });
      assert.strictEqual(ret.status, 200);
      assert.strictEqual(ret.body.lateDays, 3);
      assert.strictEqual(ret.body.fineAmount, 15);

      // Bob blocked from borrowing while fine is unpaid
      const blocked = await apiRequest("POST", `/borrow/${libraryBookId}`, null, { token: bobToken });
      assert.strictEqual(blocked.status, 403);

      // Student cannot mark own fine paid
      assert.strictEqual((await apiRequest("POST", `/admin/borrows/${borrowId}/pay-fine`, null, { token: bobToken })).status, 403);

      // Admin marks fine paid -> Bob can borrow again
      const paid = await apiRequest("POST", `/admin/borrows/${borrowId}/pay-fine`, null, { token: adminToken });
      assert.strictEqual(paid.status, 200);

      const okBorrow = await apiRequest("POST", `/borrow/${libraryBookId}`, null, { token: bobToken });
      assert.strictEqual(okBorrow.status, 200);
      await apiRequest("POST", `/return/${okBorrow.body.borrow._id}`, null, { token: bobToken });
    });

    /* ------------------------------------------------------------------ */
    /* 6. PEER-TO-PEER EXCHANGE STATE MACHINE                             */
    /* ------------------------------------------------------------------ */

    await test("Peer listing & full exchange happy path: requested -> accepted -> handed_over -> returned", async () => {
      const peerRes = await apiRequest(
        "POST",
        "/books/peer",
        { title: `Dune ${ts}`, author: "Frank Herbert", totalCopies: 1, location: "Library Cafe" },
        { token: aliceToken }
      );
      assert.strictEqual(peerRes.status, 201);
      assert.strictEqual(peerRes.body.book.bookType, "peer");
      const peerBookId = peerRes.body.book._id;

      // Cannot borrow peer book through /borrow
      assert.strictEqual((await apiRequest("POST", `/borrow/${peerBookId}`, null, { token: bobToken })).status, 400);
      // Cannot request own book
      assert.strictEqual((await apiRequest("POST", "/exchanges", { bookId: peerBookId }, { token: aliceToken })).status, 400);
      // Cannot request library book through /exchanges
      assert.strictEqual((await apiRequest("POST", "/exchanges", { bookId: libraryBookId }, { token: bobToken })).status, 400);

      const reqRes = await apiRequest("POST", "/exchanges", { bookId: peerBookId, message: "Meet at 5pm?" }, { token: bobToken });
      assert.strictEqual(reqRes.status, 201);
      assert.strictEqual(reqRes.body.exchange.status, "requested");
      const exId = reqRes.body.exchange._id;

      // Invalid early transitions rejected
      assert.strictEqual((await apiRequest("POST", `/exchanges/${exId}/handover`, null, { token: aliceToken })).status, 409);
      assert.strictEqual((await apiRequest("POST", `/exchanges/${exId}/return`, null, { token: bobToken })).status, 409);
      // Requester cannot accept
      assert.strictEqual((await apiRequest("POST", `/exchanges/${exId}/accept`, null, { token: bobToken })).status, 403);

      // Accept -> reserves copy (1 -> 0)
      const acc = await apiRequest("POST", `/exchanges/${exId}/accept`, null, { token: aliceToken });
      assert.strictEqual(acc.status, 200);
      assert.strictEqual(acc.body.exchange.status, "accepted");
      assert.strictEqual(acc.body.availableCopies, 0);

      // Cannot delete peer book while accepted exchange is active
      assert.strictEqual((await apiRequest("DELETE", `/books/${peerBookId}`, null, { token: aliceToken })).status, 409);
      // Cannot decline after accept
      assert.strictEqual((await apiRequest("POST", `/exchanges/${exId}/decline`, null, { token: aliceToken })).status, 409);

      // Handover -> handed_over with dueDate
      const hand = await apiRequest("POST", `/exchanges/${exId}/handover`, null, { token: aliceToken });
      assert.strictEqual(hand.status, 200);
      assert.strictEqual(hand.body.exchange.status, "handed_over");
      assert.ok(hand.body.exchange.dueDate);

      // Cannot cancel after handover
      assert.strictEqual((await apiRequest("POST", `/exchanges/${exId}/cancel`, null, { token: bobToken })).status, 409);

      // Return -> restores copy (0 -> 1)
      const ret = await apiRequest("POST", `/exchanges/${exId}/return`, null, { token: bobToken });
      assert.strictEqual(ret.status, 200);
      assert.strictEqual(ret.body.exchange.status, "returned");
      assert.strictEqual(ret.body.availableCopies, 1);

      // Terminal state rejects further transitions
      assert.strictEqual((await apiRequest("POST", `/exchanges/${exId}/return`, null, { token: aliceToken })).status, 409);
      assert.strictEqual((await apiRequest("POST", `/exchanges/${exId}/accept`, null, { token: aliceToken })).status, 409);
    });

    await test("Concurrent accept of two requests for 1-copy peer book: 1 wins (200), 1 gets 409", async () => {
      const peerRes = await apiRequest(
        "POST",
        "/books/peer",
        { title: `Race Peer ${ts}`, author: "Peer Author", totalCopies: 1 },
        { token: aliceToken }
      );
      const peerBookId = peerRes.body.book._id;

      const exBob = await apiRequest("POST", "/exchanges", { bookId: peerBookId }, { token: bobToken });
      const exCharlie = await apiRequest("POST", "/exchanges", { bookId: peerBookId }, { token: charlieToken });
      assert.strictEqual(exBob.status, 201);
      assert.strictEqual(exCharlie.status, 201);

      const [a1, a2] = await Promise.all([
        apiRequest("POST", `/exchanges/${exBob.body.exchange._id}/accept`, null, { token: aliceToken }),
        apiRequest("POST", `/exchanges/${exCharlie.body.exchange._id}/accept`, null, { token: aliceToken })
      ]);

      assert.strictEqual([a1, a2].filter(r => r.status === 200).length, 1);
      assert.strictEqual([a1, a2].filter(r => r.status === 409).length, 1);
      assert.strictEqual((await Book.findById(peerBookId)).availableCopies, 0);

      // Cancelling the accepted exchange restores copy back to 1
      const winner = [a1, a2].find(r => r.status === 200);
      const loser = winner === a1 ? exCharlie.body.exchange._id : exBob.body.exchange._id;
      const cancelAccepted = await apiRequest("POST", `/exchanges/${winner.body.exchange._id}/cancel`, null, { token: aliceToken });
      assert.strictEqual(cancelAccepted.status, 200);
      assert.strictEqual(cancelAccepted.body.availableCopies, 1);

      // Declining the remaining requested exchange succeeds & leaves availableCopies at 1
      const declined = await apiRequest("POST", `/exchanges/${loser}/decline`, null, { token: aliceToken });
      assert.strictEqual(declined.status, 200);
      assert.strictEqual(declined.body.exchange.status, "declined");
      assert.strictEqual((await Book.findById(peerBookId)).availableCopies, 1);
    });

    await test("Exchange return rolls back to handed_over on standalone MongoDB when Book update fails", async () => {
      const peerRes = await apiRequest(
        "POST",
        "/books/peer",
        { title: `Ex Rollback ${ts}`, author: "R", totalCopies: 1 },
        { token: aliceToken }
      );
      const peerBookId = peerRes.body.book._id;
      const ex = await apiRequest("POST", "/exchanges", { bookId: peerBookId }, { token: bobToken });
      const exId = ex.body.exchange._id;
      await apiRequest("POST", `/exchanges/${exId}/accept`, null, { token: aliceToken });
      await apiRequest("POST", `/exchanges/${exId}/handover`, null, { token: aliceToken });

      const original = Book.findOneAndUpdate;
      Book.findOneAndUpdate = () => Promise.reject(new Error("Simulated exchange Book update failure"));
      let failRes;
      try {
        failRes = await apiRequest("POST", `/exchanges/${exId}/return`, null, { token: aliceToken });
      } finally {
        Book.findOneAndUpdate = original;
      }

      assert.strictEqual(failRes.status, 500);
      const inDb = await ExchangeRequest.findById(exId).lean();
      assert.strictEqual(inDb.status, "handed_over", "Exchange MUST roll back to handed_over");
      assert.strictEqual(inDb.returnedAt, undefined);
    });

    /* ------------------------------------------------------------------ */
    /* 7. ERROR HANDLING                                                  */
    /* ------------------------------------------------------------------ */

    await test("404 handler, malformed JSON (400), and invalid ObjectIds (400)", async () => {
      assert.strictEqual((await apiRequest("GET", "/api/missing-route")).status, 404);
      assert.strictEqual((await apiRequest("POST", "/login", null, { rawBody: "{bad" })).status, 400);
      assert.strictEqual((await apiRequest("POST", "/borrow/bad-id", null, { token: aliceToken })).status, 400);
      assert.strictEqual((await apiRequest("POST", "/return/bad-id", null, { token: aliceToken })).status, 400);
      assert.strictEqual((await apiRequest("POST", "/exchanges/bad-id/accept", null, { token: aliceToken })).status, 400);
    });
  } finally {
    await Promise.all([
      User.deleteMany({}),
      Book.deleteMany({}),
      Borrow.deleteMany({}),
      ExchangeRequest.deleteMany({}),
      Reservation.deleteMany({})
    ]);
    await new Promise(resolve => testServer.close(resolve));
    await disconnectDB();
  }

  console.log("\n-------------------------------------------------");
  console.log(`Test Results: ${passed} passed, ${failed} failed`);
  console.log("-------------------------------------------------");

  if (failed > 0) process.exit(1);
  console.log("\x1b[32m✔ All automated tests passed successfully!\x1b[0m\n");
  process.exit(0);
}

runAllTests().catch(async (err) => {
  console.error("Test execution failed unexpectedly:", err);
  await disconnectDB();
  process.exit(1);
});
