(function () {
  const BASE_URL = (window.LIBSHARE_CONFIG && window.LIBSHARE_CONFIG.API_BASE_URL) || "http://localhost:5000";

  function getToken() {
    return localStorage.getItem("token");
  }

  function clearSession() {
    localStorage.clear();
  }

  function saveSession(data) {
    if (data.token) localStorage.setItem("token", data.token);
    if (data.role) localStorage.setItem("role", data.role);
    if (data.name) localStorage.setItem("name", data.name);
    if (data.email) localStorage.setItem("email", data.email);
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  /**
   * Computes calendar-day difference (dueDate - today) using local midnight.
   * Prevents off-by-one errors from raw millisecond rounding.
   */
  function getCalendarDaysUntil(dateInput) {
    const due = new Date(dateInput);
    const now = new Date();
    const dueDay = new Date(due.getFullYear(), due.getMonth(), due.getDate());
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((dueDay - today) / (1000 * 60 * 60 * 24));
  }

  function showToast(message, type = "info") {
    const container = document.getElementById("toastContainer");
    if (!container) return;
    const toast = document.createElement("div");
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transform = "translateY(10px)";
      toast.style.transition = "all 0.3s ease";
      setTimeout(() => toast.remove(), 300);
    }, 3500);
  }

  async function apiFetch(path, options = {}) {
    const { auth = false, body = undefined, headers = {}, ...rest } = options;
    const finalHeaders = { ...headers };

    if (body !== undefined) {
      finalHeaders["Content-Type"] = "application/json";
    }

    if (auth) {
      const token = getToken();
      if (token) {
        finalHeaders["Authorization"] = `Bearer ${token}`;
      }
    }

    const res = await fetch(`${BASE_URL}${path}`, {
      ...rest,
      headers: finalHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = {};
    }

    return { ok: res.ok, status: res.status, data };
  }

  window.LibShareAPI = {
    BASE_URL,
    getToken,
    clearSession,
    saveSession,
    escapeHtml,
    getCalendarDaysUntil,
    showToast,
    apiFetch
  };
})();
