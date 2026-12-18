(function () {
  if (LibShareAPI.getToken()) {
    window.location.href = "dashboard.html";
    return;
  }

  const form = document.getElementById("registerForm");
  const alertBox = document.getElementById("alertBox");
  const btn = document.getElementById("registerBtn");

  function showAlert(msg, isSuccess = false) {
    alertBox.textContent = msg;
    alertBox.className = "alert " + (isSuccess ? "alert-success" : "alert-error");
    alertBox.style.display = "block";
  }

  function hideAlert() {
    alertBox.style.display = "none";
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideAlert();

    const name = document.getElementById("name").value.trim();
    const email = document.getElementById("email").value.trim();
    const password = document.getElementById("password").value;

    if (!name || name.length < 2) {
      showAlert("Name must be at least 2 characters long.");
      return;
    }

    if (!email) {
      showAlert("Please enter a valid email address.");
      return;
    }

    if (password.length < 8) {
      showAlert("Password must be at least 8 characters long.");
      return;
    }

    btn.disabled = true;
    btn.textContent = "Creating Account...";

    try {
      const { ok, data } = await LibShareAPI.apiFetch("/register", {
        method: "POST",
        body: { name, email, password }
      });

      if (!ok) {
        showAlert(data.message || "Registration failed. Please try again.");
        btn.disabled = false;
        btn.textContent = "Create Account";
        return;
      }

      showAlert((data.message || "Registered!") + " Redirecting to login...", true);
      setTimeout(() => {
        window.location.href = "login.html";
      }, 1200);
    } catch (err) {
      console.error(err);
      showAlert("Cannot connect to server. Ensure the backend server is running on port 5000.");
      btn.disabled = false;
      btn.textContent = "Create Account";
    }
  });
})();
