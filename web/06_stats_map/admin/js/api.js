// Admin API client. Every non-GET request carries the CSRF token from the
// __Host-gstats_csrf cookie in X-CSRF-Token (double submit); the server also
// compares it with the session's own token.

const CSRF_COOKIE = "__Host-gstats_csrf";

function csrfToken() {
  for (const part of document.cookie.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === CSRF_COOKIE) return rest.join("=");
  }
  return "";
}

export async function api(method, path, body) {
  const opts = { method, credentials: "same-origin", headers: {} };
  if (method !== "GET") {
    opts.headers["X-CSRF-Token"] = csrfToken();
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body || {});
  }
  let res;
  try {
    res = await fetch("/admin/api/" + path, opts);
  } catch (e) {
    return { status: 0, data: { ok: false, message: "Network error." } };
  }
  let data;
  try {
    data = await res.json();
  } catch (e) {
    data = { ok: false, message: "Unexpected response (" + res.status + ")." };
  }
  // A lapsed session on any call after login sends the page back to the login form.
  if (res.status === 401 && !["login", "me", "stepup"].includes(path)) {
    window.dispatchEvent(new CustomEvent("admin:unauth", { detail: data }));
  }
  return { status: res.status, data };
}
