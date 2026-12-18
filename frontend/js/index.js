(function () {
  const token = localStorage.getItem("token");
  window.location.replace(token ? "dashboard.html" : "login.html");
})();
