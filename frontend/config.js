// Centralized API base URL resolution.
// - When served by Express (http://localhost:5000 or deployed domain), uses same origin.
// - When opened directly from disk (file://) or Live Server on another port, targets http://localhost:5000.
(function () {
  const isFileProtocol = window.location.protocol === "file:";
  const isLocalDevPort =
    (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") &&
    window.location.port !== "5000";

  window.LIBSHARE_CONFIG = {
    API_BASE_URL: isFileProtocol || isLocalDevPort ? "http://localhost:5000" : window.location.origin
  };
})();
