// Login, session and screen routing. The idle timeout is driven by real input
// only: pointer, key, touch and wheel events send an activity ping (at most once
// per PING_EVERY_MS). Reading /admin/api/me or /badges never extends the session,
// and a tab becoming visible is not input, so a forgotten tab still times out.

import { api } from "./api.js";
import { clear, el } from "./ui.js";

const PING_EVERY_MS = 60 * 1000;
const INPUT_EVENTS = ["pointerdown", "keydown", "touchstart", "wheel"];
const SCREENS = {
  listings: () => import("./screens/listings.js"),
  categories: () => import("./screens/categories.js"),
  community: () => import("./screens/community.js"),
  audit: () => import("./screens/audit.js"),
  inbox: () => import("./screens/inbox.js"),
  notices: () => import("./screens/notices.js"),
};
const DEFAULT_SCREEN = "listings";

const $ = (id) => document.getElementById(id);
let lastPing = 0;
let pingBound = false;
let idleTimer = null;
let loggedIn = false;
let routeToken = 0;

function showLogin(message) {
  loggedIn = false;
  $("shell").hidden = true;
  $("login-card").hidden = false;
  $("login-msg").textContent = message || "";
  stopIdleTimer();
}

function showSession(session) {
  const first = !loggedIn;
  loggedIn = true;
  $("login-card").hidden = true;
  $("shell").hidden = false;
  $("session-user").textContent = session.username;
  renderIdle(session);
  bindActivity();
  if (first) route();
}

function renderIdle(session) {
  const min = Math.max(0, Math.round(session.idle_remaining / 60));
  $("session-idle").textContent = min + " min until sign-out";
  stopIdleTimer();
  // Re-check just after the idle window would end; the server decides.
  idleTimer = setTimeout(refresh, (session.idle_remaining + 2) * 1000);
}

function stopIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

async function ping() {
  const now = Date.now();
  if (now - lastPing < PING_EVERY_MS) return;
  lastPing = now;
  const { status, data } = await api("POST", "activity");
  if (status === 200) renderIdle(data.session);
  else if (status === 401) showLogin(data.session_expired ? "Signed out after inactivity." : "");
}

function bindActivity() {
  if (pingBound) return;
  pingBound = true;
  for (const ev of INPUT_EVENTS) window.addEventListener(ev, ping, { passive: true });
}

async function refresh() {
  const { status, data } = await api("GET", "me");
  if (status === 200 && data.logged_in) showSession(data.session);
  else showLogin(data.session_expired ? "Signed out after inactivity." : "");
}

async function loadBadges() {
  const { status, data } = await api("GET", "badges");
  const badge = $("inbox-badge");
  if (status === 401) return showLogin("Please log in.");
  badge.hidden = !(status === 200 && data.inbox_unread > 0);
  if (!badge.hidden) badge.textContent = String(data.inbox_unread);
}

function currentRoute() {
  const name = (location.hash.match(/^#\/([a-z]+)/) || [])[1];
  return SCREENS[name] ? name : DEFAULT_SCREEN;
}

async function route() {
  if (!loggedIn) return;
  const name = currentRoute();
  const token = ++routeToken;
  for (const a of document.querySelectorAll("#nav a")) {
    if (a.dataset.route === name) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const screen = $("screen");
  clear(screen);
  screen.append(el("p", { class: "hint", text: "Loading…" }));
  try {
    const mod = await SCREENS[name]();
    if (token !== routeToken) return;
    await mod.mount(screen);
  } catch (e) {
    if (token === routeToken) {
      clear(screen);
      screen.append(el("p", { class: "msg", text: "This screen failed to load. Reload the page." }));
    }
  }
  loadBadges();
}

async function onLogin(ev) {
  ev.preventDefault();
  const btn = $("login-form").querySelector("button");
  btn.disabled = true;
  $("login-msg").textContent = "";
  const { status, data } = await api("POST", "login", {
    username: $("login-user").value,
    password: $("login-pass").value,
    totp: $("login-totp").value,
  });
  btn.disabled = false;
  $("login-pass").value = "";
  $("login-totp").value = "";
  if (status === 200 && data.ok) {
    lastPing = Date.now();
    showSession(data.session);
  } else {
    $("login-msg").textContent = data.message || "Login failed.";
  }
}

async function onLogout() {
  await api("POST", "logout");
  showLogin("Logged out.");
}

$("login-form").addEventListener("submit", onLogin);
$("logout-btn").addEventListener("click", onLogout);
window.addEventListener("hashchange", route);
window.addEventListener("admin:badges", loadBadges);
window.addEventListener("admin:unauth", (ev) => {
  if (loggedIn) showLogin(ev.detail && ev.detail.session_expired ? "Signed out after inactivity." : "Please log in.");
});
refresh();
