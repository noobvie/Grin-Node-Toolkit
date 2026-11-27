#!/usr/bin/env python3
"""
Admin server for Global Grin Health (127.0.0.1:5061, systemd `grin-stats-admin`).

nginx proxies /admin/ on the stats HTTPS vhost here: the static admin UI
(GRIN_ADMIN_WWW, never copied to /var/www) and the JSON API under /admin/api/.
The login page is public, so every request passes these gates in order:

1. Network gate: when eco_setting `admin_allow_cidrs` is set, any other source
   gets nginx's own 404 page for every path, the login page included, so the
   admin is not visible from outside the list.
2. Host: must equal STATS_DOMAIN (config.env). Unset = every request refused.
3. API routes: session cookie (gstats.auth), CSRF double-submit on every non-GET
   (header X-CSRF-Token == cookie == the session's token; before login the
   header must equal the cookie), step-up freshness on routes that need it.

The client address comes from X-Real-IP only (gstats.web.client_ip): this server
binds loopback, so the peer is always nginx, which sets that header. The server
refuses to start on any non-loopback address.

Config (env vars, loaded from /opt/grin/grin-stats/config.env by systemd):
    GRIN_DB_PATH        stats.db (default /opt/grin/grin-stats/stats.db)
    GRIN_ADMIN_BIND     listen address, loopback only (default 127.0.0.1)
    GRIN_ADMIN_PORT     listen port (default 5061)
    GRIN_ADMIN_WWW      admin UI files (default /usr/local/lib/grin-stats/admin_www)
    STATS_DOMAIN        the stats vhost's domain; the only Host accepted
    GRIN_STATS_IP_SALT  secret for the stored source hashes (gstats.config.ip_hash)
"""

import hmac
import ipaddress
import json
import os
import re
import secrets
import sys

from http.server import BaseHTTPRequestHandler

# The package root itself, so this file also runs under `python3 -I` (isolated
# mode leaves the script directory off sys.path).
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from admin_routes import (audit as r_audit, categories as r_categories,
                          community as r_community, inbox as r_inbox,
                          listings as r_listings, notices as r_notices,
                          security as r_security,
                          session as r_session)
from gstats import auth, config as gconfig, db as gdb
from gstats.web import HttpError, Request, ThreadedServer

# nginx's built-in 404 page, byte for byte (CRLF line ends, no version, as with
# server_tokens off), so the gate's 404 reads like any other missing page.
NGINX_404 = (b"<html>\r\n<head><title>404 Not Found</title></head>\r\n<body>\r\n"
             b"<center><h1>404 Not Found</h1></center>\r\n<hr><center>nginx</center>\r\n"
             b"</body>\r\n</html>\r\n")

SECURITY_HEADERS = {
    "Content-Security-Policy": ("default-src 'self'; script-src 'self'; object-src 'none'; "
                                "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"),
    "X-Robots-Tag": "noindex, nofollow",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
}

STATIC_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js":   "text/javascript; charset=utf-8",
    ".css":  "text/css; charset=utf-8",
    ".svg":  "image/svg+xml",
    ".png":  "image/png",
    ".ico":  "image/x-icon",
    ".woff2": "font/woff2",
}
STATIC_PATH_RE = re.compile(r"^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$")
JSON_BODY_MAX = 4096
CSRF_HEADER = "X-CSRF-Token"

ROUTES = {}
for _mod in (r_session, r_security, r_listings, r_categories, r_community, r_audit, r_inbox,
             r_notices):
    for _method, _path, _fn, _flags in _mod.ROUTES:
        ROUTES[(_method, _path)] = (_fn, _flags)


def _cookies(headers):
    out = {}
    for part in (headers.get("Cookie") or "").split(";"):
        k, sep, v = part.strip().partition("=")
        if sep and k not in out:
            out[k] = v.strip()
    return out


def cookie_header(name, value, max_age, http_only):
    attrs = f"{name}={value}; Path=/; Max-Age={max_age}; Secure; SameSite=Strict"
    return attrs + ("; HttpOnly" if http_only else "")


class Ctx:
    """One API request: the parsed request, a DB connection, the session (None
    before login) and the cookies to set on the response."""

    def __init__(self, req, conn):
        self.req = req
        self.conn = conn
        self.ip = req.ip
        self.now = auth.now_ts()
        self.cookies = _cookies(req.headers)
        self.session = None
        self.session_reason = None
        self.set_cookies = []
        self._body = None

    @property
    def actor(self):
        return f"admin:{self.session['username']}" if self.session else "admin:?"

    def json(self):
        if self._body is None:
            ctype = (self.req.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if ctype != "application/json":
                raise HttpError(415, "Expected application/json.")
            try:
                length = int(self.req.headers.get("Content-Length", 0))
            except ValueError:
                raise HttpError(400, "Bad Content-Length.")
            if length < 0:
                raise HttpError(400, "Bad Content-Length.")
            if length > JSON_BODY_MAX:
                raise HttpError(413, "Request body too large.")
            raw = self.req.handler.rfile.read(length)
            try:
                body = json.loads(raw.decode("utf-8")) if raw else {}
            except (UnicodeDecodeError, ValueError, RecursionError):
                raise HttpError(400, "Bad JSON.")
            if not isinstance(body, dict):
                raise HttpError(400, "Bad JSON.")
            self._body = body
        return self._body

    def field(self, name, limit):
        value = self.json().get(name, "")
        if value is None:
            value = ""
        if not isinstance(value, (str, int)):
            raise HttpError(400, f"Bad field: {name}.")
        value = str(value)
        if len(value) > limit:
            raise HttpError(400, f"Field too long: {name}.")
        return value

    def start_session(self, token, csrf):
        self.set_cookies.append(cookie_header(auth.COOKIE_SID, token, auth.SESSION_MAX_AGE, True))
        self.set_cookies.append(cookie_header(auth.COOKIE_CSRF, csrf, auth.SESSION_MAX_AGE, False))

    def clear_session_cookie(self):
        self.set_cookies.append(cookie_header(auth.COOKIE_SID, "", 0, True))

    def ensure_csrf_cookie(self):
        """Give a visitor without a session a CSRF cookie for the login form."""
        if not self.cookies.get(auth.COOKIE_CSRF):
            value = secrets.token_urlsafe(32)
            self.cookies[auth.COOKIE_CSRF] = value
            self.set_cookies.append(cookie_header(auth.COOKIE_CSRF, value,
                                                  auth.SESSION_MAX_AGE, False))


def _csrf_ok(ctx, expected=None):
    sent = ctx.req.headers.get(CSRF_HEADER) or ""
    cookie = ctx.cookies.get(auth.COOKIE_CSRF) or ""
    if len(sent) < 16 or not hmac.compare_digest(sent.encode(), cookie.encode()):
        return False
    return expected is None or hmac.compare_digest(sent.encode(), expected.encode())


def host_ok(headers):
    want = gconfig.stats_domain()
    host = (headers.get("Host") or "").strip().lower()
    if host.startswith("["):
        host = host.split("]")[0] + "]"
    else:
        host = host.split(":")[0]
    return bool(want) and hmac.compare_digest(host.rstrip(".").encode(), want.encode())


def dispatch_api(method, req, conn):
    """(status, body, set_cookie list) for one /admin/api/ request."""
    route = ROUTES.get((method, req.path))
    if route is None:
        return 404, {"ok": False, "message": "Not found."}, []
    fn, flags = route
    ctx = Ctx(req, conn)
    try:
        need = flags.get("auth", "session")
        if need in ("session", "optional"):
            sess, reason = auth.load_session(conn, ctx.cookies.get(auth.COOKIE_SID), ctx.now)
            ctx.session = sess
            ctx.session_reason = reason
            if sess is None and ctx.cookies.get(auth.COOKIE_SID):
                ctx.clear_session_cookie()
            if sess is None and need == "session":
                raise HttpError(401, "Please log in.", session_expired=reason != "missing",
                                reason=reason)
        if method != "GET":
            expected = ctx.session["csrf_token"] if ctx.session else None
            if not _csrf_ok(ctx, expected):
                raise HttpError(403, "Missing or invalid CSRF token. Reload the page.",
                                csrf=True)
            ctx.json()  # every non-GET body must be JSON: no cross-site simple form post
            if ctx.session:
                auth.touch(conn, ctx.session, ctx.now)
        if flags.get("stepup") and not auth.stepup_fresh(ctx.session, ctx.now):
            raise HttpError(403, "Confirm your password to continue.", step_up_required=True)
        status, body = fn(ctx)
    except HttpError as exc:
        status, body = exc.status, exc.body
    except auth.AuthError as exc:
        status, body = exc.status, dict(exc.extra, ok=False, message=exc.message)
    return status, body, ctx.set_cookies


class AdminHandler(BaseHTTPRequestHandler):
    server_version = "nginx"
    sys_version = ""
    timeout = 30  # a stalled client frees its thread instead of holding it forever

    def log_message(self, fmt, *args):
        pass  # no access log: addresses must not reach the journal

    def send_error(self, code, message=None, explain=None):
        # http.server answers an unknown method or a malformed request with its
        # own HTML error page, which would show any source, the gated ones too,
        # that a Python server sits behind /admin/. Answer like a missing page.
        self.close_connection = True
        self._not_found(head=self.command == "HEAD")

    def _send(self, status, body, ctype, cookies=(), head=False, security=True):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        if security:
            for k, v in SECURITY_HEADERS.items():
                self.send_header(k, v)
        for c in cookies:
            self.send_header("Set-Cookie", c)
        self.end_headers()
        if not head:
            self.wfile.write(body)

    def _not_found(self, head=False):
        # Bare headers on purpose: the same as nginx's own 404 for a path it
        # does not proxy.
        self._send(404, NGINX_404, "text/html", head=head, security=False)

    def _json(self, status, body, cookies=()):
        self._send(status, json.dumps(body).encode(), "application/json", cookies)

    def _static(self, req, conn, head):
        rel = req.path[len("/admin/"):] or "index.html"
        root = os.path.realpath(gconfig.admin_www())
        ext = os.path.splitext(rel)[1].lower()
        if not STATIC_PATH_RE.match(rel) or ext not in STATIC_TYPES:
            return self._not_found(head)
        path = os.path.realpath(os.path.join(root, *rel.split("/")))
        if not path.startswith(root + os.sep) or not os.path.isfile(path):
            return self._not_found(head)
        with open(path, "rb") as f:
            data = f.read()
        cookies = []
        if ext == ".html":
            ctx = Ctx(req, conn)
            ctx.ensure_csrf_cookie()
            cookies = ctx.set_cookies
        self._send(200, data, STATIC_TYPES[ext], cookies, head=head)

    def _handle(self, method):
        head = method == "HEAD"
        try:
            req = Request(self)
            conn = gdb.connect()
        except Exception as exc:
            print(f"[ERROR] {method}: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
            return self._json(500, {"ok": False, "message": "Server error."})
        try:
            if not auth.ip_allowed(conn, req.ip) or not req.path.startswith("/admin/"):
                return self._not_found(head)
            if not host_ok(req.headers):
                return self._json(421, {"ok": False, "message": "Wrong host."})
            if req.path.startswith("/admin/api/"):
                if head:
                    return self._not_found(True)
                status, body, cookies = dispatch_api(method, req, conn)
                return self._json(status, body, cookies)
            if method in ("GET", "HEAD"):
                return self._static(req, conn, head)
            return self._not_found(head)
        except Exception as exc:
            print(f"[ERROR] {method} {req.path}: {type(exc).__name__}: {exc}",
                  file=sys.stderr, flush=True)
            return self._json(500, {"ok": False, "message": "Server error."})
        finally:
            conn.close()

    def do_GET(self):
        self._handle("GET")

    def do_HEAD(self):
        self._handle("HEAD")

    def do_POST(self):
        self._handle("POST")

    def do_PUT(self):
        self._handle("PUT")

    def do_DELETE(self):
        self._handle("DELETE")

    def do_PATCH(self):
        self._handle("PATCH")

    def do_OPTIONS(self):
        self._handle("OPTIONS")


def make_server(host, port):
    """The admin HTTP server, bound to `host`:`port`. Raises ValueError unless
    `host` is a literal loopback address: the admin must only ever be reachable
    through nginx, which is what makes X-Real-IP trustworthy."""
    try:
        is_loop = ipaddress.ip_address(host).is_loopback
    except ValueError:
        is_loop = False
    if not is_loop:
        raise ValueError(f"refusing to bind {host!r}: the admin server binds loopback only")
    return ThreadedServer((host, port), AdminHandler)


def main():
    host = os.environ.get("GRIN_ADMIN_BIND", "127.0.0.1").strip()
    port = gconfig.admin_port()
    try:
        server = make_server(host, port)
    except ValueError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr, flush=True)
        return 2
    if not gconfig.stats_domain():
        print("[WARN] STATS_DOMAIN not set — every admin request is refused (wrong host).",
              file=sys.stderr, flush=True)
    if not os.environ.get("GRIN_STATS_IP_SALT"):
        print("[WARN] GRIN_STATS_IP_SALT not set — source hashes are per-process and "
              "lockouts reset on restart.", file=sys.stderr, flush=True)
    conn = gdb.connect()
    try:
        if not conn.execute("SELECT 1 FROM adm_user LIMIT 1").fetchone():
            print("[WARN] no admin user yet — create one with: gstats-admin set-password <user>",
                  file=sys.stderr, flush=True)
    finally:
        conn.close()
    print(f"[OK] grin-stats-admin listening on {host}:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[OK] Stopped.", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
