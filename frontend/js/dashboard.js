(function () {
  const { apiFetch, escapeHtml, getCalendarDaysUntil, showToast, getToken, clearSession, BASE_URL } = LibShareAPI;

  if (!getToken()) {
    window.location.href = "login.html";
    return;
  }

  let currentUser = {
    id: "",
    name: localStorage.getItem("name") || "User",
    email: localStorage.getItem("email") || "",
    role: localStorage.getItem("role") || "student"
  };

  let activeBorrowedBookIds = new Set();
  let booksById = new Map();
  let currentPage = 1;
  let totalPages = 1;
  const pageSize = 8;
  let currentSearchQuery = "";
  let searchDebounceTimer = null;

  let currentBorrowPage = 1;
  let totalBorrowPages = 1;
  const borrowPageSize = 9;

  function applyUserProfile(user, summary) {
    currentUser = user;
    document.getElementById("userName").textContent = user.name;
    const roleBadge = document.getElementById("roleBadge");
    roleBadge.textContent = user.role.toUpperCase();

    const isAdmin = user.role === "admin";
    roleBadge.classList.toggle("role-admin", isAdmin);
    document.getElementById("adminSection").style.display = isAdmin ? "block" : "none";
    document.getElementById("adminBorrowsSection").style.display = isAdmin ? "block" : "none";

    if (summary) {
      document.getElementById("summaryLoans").textContent =
        `${summary.activeBorrowCount} / ${summary.maxActiveBorrows}`;
      document.getElementById("summaryFines").textContent = summary.unpaidFines;
      document.getElementById("summaryFinesPill").classList.toggle("warn", summary.unpaidFines > 0);
    }
  }

  function handleUnauthorized() {
    showToast("Session expired. Redirecting to login...", "error");
    clearSession();
    setTimeout(() => { window.location.href = "login.html"; }, 1000);
  }

  /* ================= MODAL & MENU WIRING ================= */

  const dropdown = document.getElementById("userDropdown");
  document.getElementById("profileMenuBtn").addEventListener("click", (e) => {
    e.stopPropagation();
    dropdown.classList.toggle("show");
  });
  window.addEventListener("click", () => dropdown.classList.remove("show"));

  const aboutModal = document.getElementById("aboutModal");
  document.getElementById("accountInfoBtn").addEventListener("click", () => {
    document.getElementById("modalName").textContent = currentUser.name;
    document.getElementById("modalEmail").textContent = currentUser.email || "Not provided";
    document.getElementById("modalRole").textContent = currentUser.role;
    aboutModal.classList.add("show");
  });
  document.getElementById("closeAboutModalBtn").addEventListener("click", () => aboutModal.classList.remove("show"));
  aboutModal.addEventListener("click", (e) => { if (e.target === aboutModal) aboutModal.classList.remove("show"); });

  document.getElementById("apiDocsBtn").addEventListener("click", () => {
    window.open(`${BASE_URL}/api-docs`, "_blank", "noopener");
  });
  document.getElementById("logoutBtn").addEventListener("click", async () => {
    try {
      await apiFetch("/logout", { method: "POST", auth: true });
    } catch {
      // Clear local session even if server is unreachable
    }
    clearSession();
    window.location.href = "login.html";
  });

  const editBookModal = document.getElementById("editBookModal");
  function closeEditBookModal() { editBookModal.classList.remove("show"); }
  document.getElementById("closeEditBookModalBtn").addEventListener("click", closeEditBookModal);
  document.getElementById("cancelEditBookBtn").addEventListener("click", closeEditBookModal);
  editBookModal.addEventListener("click", (e) => { if (e.target === editBookModal) closeEditBookModal(); });

  /* ================= CURRENT USER (/me) ================= */

  async function fetchCurrentUser() {
    const { ok, status, data } = await apiFetch("/me", { auth: true });
    if (status === 401) {
      handleUnauthorized();
      return false;
    }
    if (ok && data.user) {
      applyUserProfile(data.user, data.summary);
      LibShareAPI.saveSession(data.user);
    }
    return true;
  }

  /* ================= BOOKS CATALOG ================= */

  async function fetchBooks(search = "", page = 1) {
    currentPage = page;
    currentSearchQuery = search;
    const typeFilter = document.getElementById("typeFilter").value;

    const container = document.getElementById("booksGrid");
    const countBadge = document.getElementById("bookCount");
    const paginationWrapper = document.getElementById("paginationWrapper");

    try {
      const qs = `?search=${encodeURIComponent(search)}&page=${page}&limit=${pageSize}${typeFilter ? `&type=${encodeURIComponent(typeFilter)}` : ""}`;
      const { ok, data } = await apiFetch(`/books${qs}`);
      if (!ok) {
        container.innerHTML = `<div class="empty-state" style="color:#dc2626;">${escapeHtml(data.message || "Failed to load books.")}</div>`;
        return;
      }

      const books = data.books || [];
      const pagination = data.pagination || { totalBooks: books.length, currentPage: page, totalPages: 1 };
      totalPages = pagination.totalPages;
      container.innerHTML = "";
      booksById = new Map(books.map(b => [String(b._id), b]));

      if (books.length === 0) {
        container.innerHTML = `<div class="empty-state">No books found matching your filter.</div>`;
        countBadge.textContent = "0 books";
        paginationWrapper.style.display = "none";
        return;
      }

      countBadge.textContent = `${pagination.totalBooks} book${pagination.totalBooks === 1 ? "" : "s"}`;
      document.getElementById("pageInfo").textContent = `Page ${pagination.currentPage} of ${pagination.totalPages}`;
      document.getElementById("prevPageBtn").disabled = !pagination.hasPrevPage;
      document.getElementById("nextPageBtn").disabled = !pagination.hasNextPage;
      paginationWrapper.style.display = pagination.totalPages > 1 ? "flex" : "none";

      const isAdmin = currentUser.role === "admin";

      books.forEach(book => {
        const id = String(book._id);
        const isPeer = book.bookType === "peer";
        const ownerId = book.ownerId && typeof book.ownerId === "object" ? String(book.ownerId._id) : String(book.ownerId || "");
        const isOwner = isPeer && ownerId === currentUser.id;
        const isAvailable = book.availableCopies > 0;
        const isBorrowedByMe = activeBorrowedBookIds.has(id);

        let primaryActionHtml = "";
        if (isPeer) {
          if (isOwner) {
            primaryActionHtml = `<div class="borrowed-tag">Your Peer-Lending Listing</div>`;
          } else if (isAvailable) {
            primaryActionHtml = `<button class="btn-exchange" data-action="request-exchange" data-id="${escapeHtml(id)}">Request to Borrow</button>`;
          } else {
            primaryActionHtml = `<button class="btn-exchange" disabled>Unavailable</button>`;
          }
        } else if (isBorrowedByMe) {
          primaryActionHtml = `<div class="borrowed-tag">✓ Currently Borrowed</div>`;
        } else if (isAvailable) {
          primaryActionHtml = `<button id="borrowBtn_${escapeHtml(id)}" class="btn-borrow" data-action="borrow" data-id="${escapeHtml(id)}">Borrow Book</button>`;
        } else {
          primaryActionHtml = `<button class="btn-reserve" data-action="reserve" data-id="${escapeHtml(id)}">Reserve Copy</button>`;
        }

        const manageHtml = isAdmin || isOwner
          ? `<div class="admin-card-actions">
               <button class="btn btn-secondary btn-sm" data-action="edit" data-id="${escapeHtml(id)}">Edit</button>
               <button class="btn btn-danger btn-sm" data-action="delete" data-id="${escapeHtml(id)}">Delete</button>
             </div>`
          : "";

        const ownerRow = isPeer && book.ownerId && typeof book.ownerId === "object"
          ? `<div class="book-meta-row"><span>Owner:</span><b>${escapeHtml(book.ownerId.name)}</b></div>`
          : "";

        const typePill = isPeer
          ? `<span class="type-pill type-peer">Peer</span>`
          : `<span class="type-pill type-library">Library</span>`;

        const stockBadge = isAvailable
          ? `<span class="stock-tag in-stock">${book.availableCopies} of ${book.totalCopies} available</span>`
          : `<span class="stock-tag out-of-stock">Out of Stock</span>`;

        const card = document.createElement("div");
        card.className = "book-card";
        card.innerHTML = `
          <div class="book-info">
            <div class="book-title-row">
              <h3>${escapeHtml(book.title)}</h3>
              ${typePill}
            </div>
            <div class="book-author">by ${escapeHtml(book.author)}</div>
            <div class="book-meta">
              ${ownerRow}
              <div class="book-meta-row">
                <span>Location:</span>
                <b>📍 ${escapeHtml(book.location || "General Shelf")}</b>
              </div>
              <div class="book-meta-row">
                <span>Availability:</span>
                ${stockBadge}
              </div>
            </div>
          </div>
          <div class="book-actions">
            ${primaryActionHtml}
            ${manageHtml}
          </div>
        `;
        container.appendChild(card);
      });
    } catch (err) {
      console.error(err);
      container.innerHTML = `<div class="empty-state" style="color:#dc2626;">Error connecting to server.</div>`;
      paginationWrapper.style.display = "none";
    }
  }

  document.getElementById("booksGrid").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const { action, id } = btn.dataset;
    if (action === "borrow") borrowBook(id);
    if (action === "reserve") reserveBook(id);
    if (action === "request-exchange") requestExchange(id);
    if (action === "edit") openEditBookModal(id);
    if (action === "delete") deleteBook(id);
  });

  document.getElementById("typeFilter").addEventListener("change", () => fetchBooks(currentSearchQuery, 1));
  document.getElementById("prevPageBtn").addEventListener("click", () => { if (currentPage > 1) fetchBooks(currentSearchQuery, currentPage - 1); });
  document.getElementById("nextPageBtn").addEventListener("click", () => { if (currentPage < totalPages) fetchBooks(currentSearchQuery, currentPage + 1); });

  const searchInput = document.getElementById("searchInput");
  const clearSearchBtn = document.getElementById("clearSearchBtn");
  searchInput.addEventListener("input", () => {
    const val = searchInput.value.trim();
    clearSearchBtn.style.display = val ? "inline-block" : "none";
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => fetchBooks(val, 1), 300);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      clearTimeout(searchDebounceTimer);
      fetchBooks(searchInput.value.trim(), 1);
    }
  });
  document.getElementById("searchBtn").addEventListener("click", () => fetchBooks(searchInput.value.trim(), 1));
  clearSearchBtn.addEventListener("click", () => {
    clearTimeout(searchDebounceTimer);
    searchInput.value = "";
    clearSearchBtn.style.display = "none";
    fetchBooks("", 1);
  });

  /* ================= REFRESH ================= */

  async function refreshAllViews() {
    const ok = await fetchCurrentUser();
    if (!ok) return;
    await fetchActiveBorrowIds();
    const tasks = [
      fetchBooks(currentSearchQuery, currentPage),
      fetchBorrows(currentBorrowPage),
      fetchReservations(),
      fetchExchanges()
    ];
    if (currentUser.role === "admin") tasks.push(fetchAdminBorrows());
    await Promise.all(tasks);
  }

  async function fetchActiveBorrowIds() {
    const { ok, status, data } = await apiFetch("/my-borrows?returned=false&limit=50", { auth: true });
    if (status === 401) return handleUnauthorized();
    if (ok && Array.isArray(data.borrows)) {
      activeBorrowedBookIds = new Set(data.borrows.map(b => String(b.bookId)));
    }
  }

  /* ================= BORROW, RENEW, RETURN, RESERVE ================= */

  async function borrowBook(bookId) {
    const btn = document.getElementById(`borrowBtn_${bookId}`);
    if (btn) { btn.disabled = true; btn.textContent = "Borrowing..."; }

    try {
      const { ok, status, data } = await apiFetch(`/borrow/${bookId}`, { method: "POST", auth: true });
      if (status === 401) return handleUnauthorized();
      showToast(data.message || (ok ? "Book borrowed!" : "Failed to borrow."), ok ? "success" : "error");
      await refreshAllViews();
    } catch {
      showToast("Network error borrowing book.", "error");
      if (btn) { btn.disabled = false; btn.textContent = "Borrow Book"; }
    }
  }

  async function renewBorrow(borrowId) {
    const { ok, status, data } = await apiFetch(`/borrow/${borrowId}/renew`, { method: "POST", auth: true });
    if (status === 401) return handleUnauthorized();
    showToast(data.message || (ok ? "Loan renewed!" : "Could not renew."), ok ? "success" : "error");
    await refreshAllViews();
  }

  async function returnBook(borrowId) {
    const { ok, status, data } = await apiFetch(`/return/${borrowId}`, { method: "POST", auth: true });
    if (status === 401) return handleUnauthorized();
    showToast(data.message || (ok ? "Book returned!" : "Failed to return."), ok ? "success" : "error");
    await refreshAllViews();
  }

  async function markFinePaid(borrowId) {
    const { ok, status, data } = await apiFetch(`/admin/borrows/${borrowId}/pay-fine`, { method: "POST", auth: true });
    if (status === 401) return handleUnauthorized();
    showToast(data.message || (ok ? "Fine marked paid." : "Failed."), ok ? "success" : "error");
    await refreshAllViews();
  }

  async function reserveBook(bookId) {
    const { ok, status, data } = await apiFetch("/reservations", {
      method: "POST",
      auth: true,
      body: { bookId }
    });
    if (status === 401) return handleUnauthorized();
    showToast(data.message || (ok ? "Book reserved!" : "Could not reserve."), ok ? "success" : "error");
    await refreshAllViews();
  }

  async function cancelReservation(id) {
    const { ok, status, data } = await apiFetch(`/reservations/${id}/cancel`, { method: "POST", auth: true });
    if (status === 401) return handleUnauthorized();
    showToast(data.message || (ok ? "Reservation cancelled." : "Failed."), ok ? "success" : "error");
    await refreshAllViews();
  }

  /* ================= BORROW CARDS ================= */

  function renderBorrowCards(container, borrows, { isAdminView = false } = {}) {
    container.innerHTML = "";
    if (!borrows || borrows.length === 0) {
      container.innerHTML = `<div class="empty-state">No loan records found.</div>`;
      return;
    }

    borrows.forEach(item => {
      const id = String(item._id);
      const isReturned = Boolean(item.returned);
      const due = new Date(item.dueDate);
      const remainingDays = getCalendarDaysUntil(item.dueDate);
      const fineAmt = isReturned ? (item.fineAmount || 0) : (item.estimatedFine || 0);
      const renewCount = item.renewCount || 0;
      const maxRenewals = item.maxRenewals ?? 2;

      let statusBadge = "";
      let cardClass = "borrow-card";
      if (isReturned) {
        statusBadge = `<span class="status-badge badge-returned">Returned ${new Date(item.returnDate || item.updatedAt).toLocaleDateString()}</span>`;
        cardClass += " returned";
      } else if (remainingDays < 0) {
        const abs = Math.abs(remainingDays);
        statusBadge = `<span class="status-badge badge-overdue">⚠️ Overdue ${abs}d</span>`;
        cardClass += " overdue";
      } else if (remainingDays === 0) {
        statusBadge = `<span class="status-badge badge-today">⏰ Due Today</span>`;
      } else {
        statusBadge = `<span class="status-badge badge-active">${remainingDays}d left</span>`;
      }

      const userLine = isAdminView && item.userId && typeof item.userId === "object"
        ? `<span>Borrower: <b>${escapeHtml(item.userId.name)}</b> (${escapeHtml(item.userId.email)})</span>`
        : "";

      let fineHtml = "";
      if (fineAmt > 0) {
        fineHtml = item.finePaid
          ? `<span class="fine-paid-tag">Fine paid: ${fineAmt}</span>`
          : `<span class="fine-tag">Fine due: ${fineAmt}</span>`;
      }

      const actions = [];
      if (!isReturned) {
        if (!isAdminView && remainingDays >= 0 && renewCount < maxRenewals) {
          actions.push(`<button class="btn btn-secondary btn-sm" data-borrow-action="renew" data-id="${escapeHtml(id)}">Renew (${renewCount}/${maxRenewals})</button>`);
        }
        actions.push(`<button class="btn-return btn-sm" data-borrow-action="return" data-id="${escapeHtml(id)}">Return</button>`);
      } else if (isAdminView && fineAmt > 0 && !item.finePaid) {
        actions.push(`<button class="btn btn-primary btn-sm" data-borrow-action="pay-fine" data-id="${escapeHtml(id)}">Mark Paid</button>`);
      } else {
        actions.push(`<span style="font-size:12px; color:#64748b;">✓ Completed</span>`);
      }

      const card = document.createElement("div");
      card.className = cardClass;
      card.innerHTML = `
        <div>
          <div class="borrow-title">${escapeHtml(item.bookTitle)}</div>
          <div class="borrow-dates">
            ${userLine}
            <span>Borrowed: ${new Date(item.borrowDate || item.createdAt).toLocaleDateString()}</span>
            <span>Due: <b>${due.toDateString()}</b> (Renewals: ${renewCount}/${maxRenewals})</span>
            ${fineHtml}
          </div>
        </div>
        <div class="borrow-footer">
          ${statusBadge}
          <div class="action-row">${actions.join("")}</div>
        </div>
      `;
      container.appendChild(card);
    });
  }

  function wireBorrowActions(container) {
    container.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-borrow-action]");
      if (!btn) return;
      const { borrowAction, id } = btn.dataset;
      if (borrowAction === "return") returnBook(id);
      if (borrowAction === "renew") renewBorrow(id);
      if (borrowAction === "pay-fine") markFinePaid(id);
    });
  }
  wireBorrowActions(document.getElementById("borrowedGrid"));
  wireBorrowActions(document.getElementById("adminBorrowsGrid"));

  async function fetchBorrows(page = 1) {
    currentBorrowPage = page;
    const container = document.getElementById("borrowedGrid");
    const wrapper = document.getElementById("borrowPaginationWrapper");
    const filter = document.getElementById("myBorrowFilter").value;
    const qs = `?page=${page}&limit=${borrowPageSize}${filter ? `&returned=${filter}` : ""}`;

    const { ok, status, data } = await apiFetch(`/my-borrows${qs}`, { auth: true });
    if (status === 401) return handleUnauthorized();
    if (!ok) {
      container.innerHTML = `<div class="empty-state" style="color:#dc2626;">${escapeHtml(data.message || "Error loading loans.")}</div>`;
      return;
    }

    renderBorrowCards(container, data.borrows || []);
    const p = data.pagination || { currentPage: 1, totalPages: 1 };
    totalBorrowPages = p.totalPages;
    document.getElementById("borrowPageInfo").textContent = `Page ${p.currentPage} of ${p.totalPages}`;
    document.getElementById("prevBorrowPageBtn").disabled = !p.hasPrevPage;
    document.getElementById("nextBorrowPageBtn").disabled = !p.hasNextPage;
    wrapper.style.display = p.totalPages > 1 ? "flex" : "none";
  }

  document.getElementById("myBorrowFilter").addEventListener("change", () => fetchBorrows(1));
  document.getElementById("prevBorrowPageBtn").addEventListener("click", () => { if (currentBorrowPage > 1) fetchBorrows(currentBorrowPage - 1); });
  document.getElementById("nextBorrowPageBtn").addEventListener("click", () => { if (currentBorrowPage < totalBorrowPages) fetchBorrows(currentBorrowPage + 1); });

  /* ================= RESERVATIONS ================= */

  async function fetchReservations() {
    const container = document.getElementById("reservationsGrid");
    const { ok, status, data } = await apiFetch("/my-reservations", { auth: true });
    if (status === 401) return handleUnauthorized();
    const list = (ok && data.reservations) || [];
    container.innerHTML = "";
    if (list.length === 0) {
      container.innerHTML = `<div class="empty-state">No reservations yet. Reserve an out-of-stock library book to join the queue.</div>`;
      return;
    }

    list.forEach(r => {
      const id = String(r._id);
      const canCancel = r.status === "pending" || r.status === "notified";
      const card = document.createElement("div");
      card.className = "borrow-card";
      card.innerHTML = `
        <div>
          <div class="borrow-title">${escapeHtml(r.bookTitle)}</div>
          <div class="borrow-dates">
            <span>Created: ${new Date(r.createdAt).toLocaleDateString()}</span>
            ${r.status === "notified" ? `<span><b>Held for you until: ${r.holdExpiresAt ? new Date(r.holdExpiresAt).toLocaleString() : "limited time"}</b></span>` : ""}
            ${r.status === "expired" ? `<span>Hold window expired before borrowing.</span>` : ""}
          </div>
        </div>
        <div class="borrow-footer">
          <span class="status-badge badge-${escapeHtml(r.status)}">${escapeHtml(r.status.toUpperCase())}</span>
          ${canCancel ? `<button class="btn btn-danger btn-sm" data-cancel-reservation="${escapeHtml(id)}">Cancel</button>` : ""}
        </div>
      `;
      container.appendChild(card);
    });
  }

  document.getElementById("reservationsGrid").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-cancel-reservation]");
    if (btn) cancelReservation(btn.dataset.cancelReservation);
  });

  /* ================= PEER EXCHANGES ================= */

  async function requestExchange(bookId) {
    const message = window.prompt("Optional note to the book owner (e.g. meetup time):", "") ?? null;
    if (message === null) return;

    const { ok, status, data } = await apiFetch("/exchanges", {
      method: "POST",
      auth: true,
      body: { bookId, message }
    });
    if (status === 401) return handleUnauthorized();
    showToast(data.message || (ok ? "Exchange requested!" : "Request failed."), ok ? "success" : "error");
    await refreshAllViews();
  }

  async function exchangeTransition(id, action) {
    const { ok, status, data } = await apiFetch(`/exchanges/${id}/${action}`, { method: "POST", auth: true });
    if (status === 401) return handleUnauthorized();
    showToast(data.message || (ok ? "Exchange updated!" : "Transition failed."), ok ? "success" : "error");
    await refreshAllViews();
  }

  async function fetchExchanges() {
    const container = document.getElementById("exchangesGrid");
    const roleFilter = document.getElementById("exchangeRoleFilter").value;
    const statusFilter = document.getElementById("exchangeStatusFilter").value;
    const params = new URLSearchParams();
    if (roleFilter) params.set("role", roleFilter);
    if (statusFilter) params.set("status", statusFilter);
    const qs = params.toString() ? `?${params.toString()}` : "";

    const { ok, status, data } = await apiFetch(`/exchanges${qs}`, { auth: true });
    if (status === 401) return handleUnauthorized();
    const list = (ok && data.exchanges) || [];
    container.innerHTML = "";

    if (list.length === 0) {
      container.innerHTML = `<div class="empty-state">No peer-lending requests found.</div>`;
      return;
    }

    list.forEach(ex => {
      const id = String(ex._id);
      const ownerId = ex.ownerId && typeof ex.ownerId === "object" ? String(ex.ownerId._id) : String(ex.ownerId);
      const isOwner = ownerId === currentUser.id;
      const ownerName = ex.ownerId && typeof ex.ownerId === "object" ? ex.ownerId.name : "Owner";
      const reqName = ex.requesterId && typeof ex.requesterId === "object" ? ex.requesterId.name : "Borrower";
      const ownerEmail = ex.ownerId && typeof ex.ownerId === "object" && ex.ownerId.email ? ` (${escapeHtml(ex.ownerId.email)})` : "";
      const reqEmail = ex.requesterId && typeof ex.requesterId === "object" && ex.requesterId.email ? ` (${escapeHtml(ex.requesterId.email)})` : "";

      const btns = [];
      if (ex.status === "requested") {
        if (isOwner) {
          btns.push(`<button class="btn btn-primary btn-sm" data-ex-action="accept" data-id="${escapeHtml(id)}">Accept</button>`);
          btns.push(`<button class="btn btn-danger btn-sm" data-ex-action="decline" data-id="${escapeHtml(id)}">Decline</button>`);
        } else {
          btns.push(`<button class="btn btn-danger btn-sm" data-ex-action="cancel" data-id="${escapeHtml(id)}">Cancel</button>`);
        }
      } else if (ex.status === "accepted") {
        const myConfirmed = isOwner ? ex.handoverConfirmedByOwner : ex.handoverConfirmedByRequester;
        if (!myConfirmed) {
          btns.push(`<button class="btn btn-primary btn-sm" data-ex-action="handover" data-id="${escapeHtml(id)}">Confirm Handover</button>`);
        } else {
          btns.push(`<span class="section-meta">Awaiting other confirmation</span>`);
        }
        btns.push(`<button class="btn btn-danger btn-sm" data-ex-action="cancel" data-id="${escapeHtml(id)}">Cancel</button>`);
      } else if (ex.status === "handed_over") {
        btns.push(`<button class="btn-return btn-sm" data-ex-action="return" data-id="${escapeHtml(id)}">Mark Returned</button>`);
        btns.push(`<button class="btn btn-danger btn-sm" data-ex-action="lost" data-id="${escapeHtml(id)}">Report Lost</button>`);
      }

      const overdueHtml = ex.isOverdue
        ? `<span class="fine-tag">⚠️ Overdue by ${ex.lateDays} day${ex.lateDays === 1 ? "" : "s"}</span>`
        : "";

      const card = document.createElement("div");
      card.className = `borrow-card${ex.isOverdue ? " overdue" : ""}`;
      card.innerHTML = `
        <div>
          <div class="borrow-title">${escapeHtml(ex.bookTitle)}</div>
          <div class="borrow-dates">
            <span>Owner: <b>${escapeHtml(ownerName)}</b>${ownerEmail}</span>
            <span>Borrower: <b>${escapeHtml(reqName)}</b>${reqEmail}</span>
            ${ex.message ? `<span>Note: "${escapeHtml(ex.message)}"</span>` : ""}
            ${ex.dueDate ? `<span>Due: <b>${new Date(ex.dueDate).toDateString()}</b></span>` : ""}
            ${overdueHtml}
          </div>
        </div>
        <div class="borrow-footer">
          <span class="status-badge badge-${escapeHtml(ex.status)}">${escapeHtml(ex.status.replace("_", " ").toUpperCase())}</span>
          <div class="action-row">${btns.join("")}</div>
        </div>
      `;
      container.appendChild(card);
    });
  }

  document.getElementById("exchangeRoleFilter").addEventListener("change", fetchExchanges);
  document.getElementById("exchangeStatusFilter").addEventListener("change", fetchExchanges);
  document.getElementById("exchangesGrid").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-ex-action]");
    if (!btn) return;
    if (btn.dataset.exAction === "lost" && !window.confirm("Report this book as permanently lost?")) return;
    exchangeTransition(btn.dataset.id, btn.dataset.exAction);
  });

  /* ================= BOOK FORMS (ADMIN & PEER) ================= */

  document.getElementById("addBookForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = document.getElementById("addTitle").value.trim();
    const author = document.getElementById("addAuthor").value.trim();
    const totalCopies = Number(document.getElementById("addTotal").value);
    const location = document.getElementById("addLocation").value.trim() || "General Shelf";
    const btn = document.getElementById("addBookBtn");

    btn.disabled = true;
    try {
      const { ok, status, data } = await apiFetch("/books", {
        method: "POST",
        auth: true,
        body: { title, author, totalCopies, location }
      });
      if (status === 401) return handleUnauthorized();
      showToast(data.message || (ok ? `Added "${title}"!` : "Failed."), ok ? "success" : "error");
      if (ok) {
        document.getElementById("addBookForm").reset();
        await fetchBooks(currentSearchQuery, 1);
      }
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("addPeerBookForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = document.getElementById("peerTitle").value.trim();
    const author = document.getElementById("peerAuthor").value.trim();
    const totalCopies = Number(document.getElementById("peerTotal").value);
    const location = document.getElementById("peerLocation").value.trim() || "Peer Exchange";
    const btn = document.getElementById("addPeerBookBtn");

    btn.disabled = true;
    try {
      const { ok, status, data } = await apiFetch("/books/peer", {
        method: "POST",
        auth: true,
        body: { title, author, totalCopies, location }
      });
      if (status === 401) return handleUnauthorized();
      showToast(data.message || (ok ? `Listed "${title}"!` : "Failed."), ok ? "success" : "error");
      if (ok) {
        document.getElementById("addPeerBookForm").reset();
        await fetchBooks(currentSearchQuery, 1);
      }
    } finally {
      btn.disabled = false;
    }
  });

  function openEditBookModal(bookId) {
    const book = booksById.get(String(bookId));
    if (!book) return;
    document.getElementById("editBookId").value = book._id;
    document.getElementById("editTitle").value = book.title;
    document.getElementById("editAuthor").value = book.author;
    document.getElementById("editTotal").value = book.totalCopies;
    document.getElementById("editLocation").value = book.location || "General Shelf";
    editBookModal.classList.add("show");
  }

  document.getElementById("editBookForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = document.getElementById("editBookId").value;
    const title = document.getElementById("editTitle").value.trim();
    const author = document.getElementById("editAuthor").value.trim();
    const totalCopies = Number(document.getElementById("editTotal").value);
    const location = document.getElementById("editLocation").value.trim();
    const btn = document.getElementById("saveEditBookBtn");

    btn.disabled = true;
    try {
      const { ok, status, data } = await apiFetch(`/books/${id}`, {
        method: "PATCH",
        auth: true,
        body: { title, author, totalCopies, location }
      });
      if (status === 401) return handleUnauthorized();
      showToast(data.message || (ok ? "Book updated!" : "Failed."), ok ? "success" : "error");
      if (ok) {
        closeEditBookModal();
        await refreshAllViews();
      }
    } finally {
      btn.disabled = false;
    }
  });

  async function deleteBook(bookId) {
    const book = booksById.get(String(bookId));
    if (!book || !window.confirm(`Delete "${book.title}" by ${book.author}?`)) return;
    const { ok, status, data } = await apiFetch(`/books/${bookId}`, { method: "DELETE", auth: true });
    if (status === 401) return handleUnauthorized();
    showToast(data.message || (ok ? "Book deleted." : "Failed."), ok ? "success" : "error");
    if (ok) await refreshAllViews();
  }

  /* ================= ADMIN LOANS ================= */

  async function fetchAdminBorrows(page = 1) {
    const container = document.getElementById("adminBorrowsGrid");
    const statusFilter = document.getElementById("adminBorrowFilter").value;
    const qs = `?page=${page}&limit=20${statusFilter ? `&status=${encodeURIComponent(statusFilter)}` : ""}`;
    const { ok, status, data } = await apiFetch(`/admin/borrows${qs}`, { auth: true });
    if (status === 401) return handleUnauthorized();
    if (!ok) {
      container.innerHTML = `<div class="empty-state" style="color:#dc2626;">${escapeHtml(data.message || "Error loading loans.")}</div>`;
      return;
    }
    renderBorrowCards(container, data.borrows || [], { isAdminView: true });
  }
  document.getElementById("adminBorrowFilter").addEventListener("change", () => fetchAdminBorrows(1));

  /* ================= INIT ================= */

  async function init() {
    applyUserProfile(currentUser);
    const ok = await fetchCurrentUser();
    if (!ok) return;
    await fetchActiveBorrowIds();
    const tasks = [fetchBooks("", 1), fetchBorrows(1), fetchReservations(), fetchExchanges()];
    if (currentUser.role === "admin") tasks.push(fetchAdminBorrows(1));
    await Promise.all(tasks);
  }

  init();
})();
