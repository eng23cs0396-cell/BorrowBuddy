(function () {
  if (LibShareAPI.getToken()) {
    window.location.href = "dashboard.html";
    return;
  }

  const form = document.getElementById("loginForm");
  const alertBox = document.getElementById("alertBox");
  const btn = document.getElementById("loginBtn");

  function showAlert(msg) {
    alertBox.textContent = msg;
    alertBox.style.display = "block";
  }

  function hideAlert() {
    alertBox.style.display = "none";
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideAlert();

    const email = document.getElementById("email").value.trim();
    const password = document.getElementById("password").value;

    if (!email || !password) {
      showAlert("Please enter both email and password.");
      return;
    }

    btn.disabled = true;
    btn.textContent = "Signing in...";

    try {
      const { ok, data } = await LibShareAPI.apiFetch("/login", {
        method: "POST",
        body: { email, password }
      });

      if (!ok || !data.token) {
        showAlert(data.message || "Login failed. Please check your credentials.");
        btn.disabled = false;
        btn.textContent = "Sign In";
        return;
      }

      LibShareAPI.saveSession({
        token: data.token,
        role: data.role || "student",
        name: data.name || "User",
        email: data.email || email
      });

      window.location.href = "dashboard.html";
    } catch (err) {
      console.error(err);
      showAlert("Cannot connect to server. Ensure the backend server is running on port 5000.");
      btn.disabled = false;
      btn.textContent = "Sign In";
    }
  });
})();
