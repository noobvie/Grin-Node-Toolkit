"""admin_server over HTTP: security headers, cookies, CSRF, Host, the network gate,
session rotation, idle expiry vs the activity ping, step-up on a protected route,
and the loopback-only bind.

The server runs in-process on 127.0.0.1 with an OS-chosen port and is shut down
in tearDown. scrypt runs at a reduced cost and auth.clock is a settable clock.
"""

import contextlib
import io
import json
import os
import re
import threading
import unittest
import urllib.error
import urllib.request

from tests import common

import admin_server
from gstats import auth, db as gdb, settings

DOMAIN = "stats.example.org"
PW = "correct horse battery"
IP = "198.51.100.7"
ADMIN_WWW = os.path.join(os.path.dirname(common.LIB_DIR), "..", "web", "06_stats_map", "admin")
CSP = ("default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; "
       "base-uri 'none'")


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


class Client:
    """Keeps cookies like a browser would (names only; attributes are checked
    by the tests from the raw Set-Cookie lines)."""

    def __init__(self, base):
        self.base = base
        self.cookies = {}
        self.last_set_cookie = []

    def request(self, method, path, body=None, ip=IP, host=DOMAIN, csrf="auto", headers=None):
        h = {"X-Real-IP": ip, "Host": host}
        if self.cookies:
            h["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.cookies.items())
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        if csrf == "auto":
            csrf = self.cookies.get(auth.COOKIE_CSRF)
        if csrf:
            h["X-CSRF-Token"] = csrf
        h.update(headers or {})
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                status, hdrs, raw = r.status, r.headers, r.read()
        except urllib.error.HTTPError as e:
            status, hdrs, raw = e.code, e.headers, e.read()
        self.last_set_cookie = hdrs.get_all("Set-Cookie") or []
        for line in self.last_set_cookie:
            name, _, rest = line.partition("=")
            value = rest.split(";")[0]
            if "Max-Age=0" in line:
                self.cookies.pop(name, None)
            else:
                self.cookies[name] = value
        try:
            payload = json.loads(raw)
        except ValueError:
            payload = raw
        return status, hdrs, payload

    def post(self, path, body=None, **kw):
        return self.request("POST", path, body if body is not None else {}, **kw)


class Base(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        os.environ.update({"STATS_DOMAIN": DOMAIN, "GRIN_STATS_IP_SALT": "salt-http",
                           "GRIN_ADMIN_WWW": os.path.normpath(ADMIN_WWW)})
        self._saved = (auth.SCRYPT, auth.clock)
        auth.SCRYPT = {"n": 2 ** 10, "r": 8, "p": 1}
        self.clock = Clock(common.T_NOW)
        auth.clock = self.clock
        self.conn = gdb.connect()
        self.user, _ = auth.set_password(self.conn, "admin", PW)
        self._quiet = contextlib.ExitStack()
        self._quiet.enter_context(contextlib.redirect_stderr(io.StringIO()))
        self.server = admin_server.make_server("127.0.0.1", 0)
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.c = Client(self.base)

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(10)
        self._quiet.close()
        auth.SCRYPT, auth.clock = self._saved
        self.conn.close()
        self.sb.close()

    def login(self, client=None, **fields):
        c = client or self.c
        c.request("GET", "/admin/")
        body = {"username": "admin", "password": PW, "totp": ""}
        body.update(fields)
        return c.post("/admin/api/login", body)


class StaticTest(Base):

    def test_index_headers_and_csrf_cookie(self):
        status, h, raw = self.c.request("GET", "/admin/")
        self.assertEqual(status, 200)
        self.assertTrue(h["Content-Security-Policy"].startswith(CSP))
        self.assertEqual(h["X-Robots-Tag"], "noindex, nofollow")
        self.assertEqual(h["Cache-Control"], "no-store")
        self.assertNotIn("Access-Control-Allow-Origin", h)
        (line,) = self.c.last_set_cookie
        self.assertTrue(line.startswith(auth.COOKIE_CSRF + "="))
        for attr in ("Path=/", "Secure", "SameSite=Strict"):
            self.assertIn(attr, line)
        self.assertNotIn("HttpOnly", line)  # the page script must read it

    def test_page_has_no_inline_script(self):
        _s, _h, raw = self.c.request("GET", "/admin/")
        html = raw.decode()
        self.assertNotIn("<script>", html)
        self.assertIsNone(re.search(r"\son[a-z]+\s*=", html))  # no inline handlers
        status, h, _ = self.c.request("GET", "/admin/js/app.js")
        self.assertEqual(status, 200)
        self.assertTrue(h["Content-Type"].startswith("text/javascript"))

    def test_bad_paths_get_nginx_404(self):
        for path in ("/admin/.env", "/admin/js/../../x.html", "/admin/missing.html",
                     "/admin/README", "/other/", "/admin"):
            status, h, raw = self.c.request("GET", path)
            self.assertEqual((status, raw), (404, admin_server.NGINX_404), path)

    def test_unknown_api_path_is_json_404(self):
        status, _h, body = self.c.request("GET", "/admin/api/nope")
        self.assertEqual(status, 404)
        self.assertFalse(body["ok"])


class LoginTest(Base):

    def test_login_sets_host_cookies_and_rotates_csrf(self):
        self.c.request("GET", "/admin/")
        pre = self.c.cookies[auth.COOKIE_CSRF]
        status, _h, body = self.c.post("/admin/api/login",
                                       {"username": "admin", "password": PW})
        self.assertEqual(status, 200, body)
        sid = [x for x in self.c.last_set_cookie if x.startswith(auth.COOKIE_SID + "=")][0]
        for attr in ("Path=/", "Secure", "HttpOnly", "SameSite=Strict"):
            self.assertIn(attr, sid)
        self.assertNotIn("Domain=", sid)
        self.assertNotEqual(self.c.cookies[auth.COOKIE_CSRF], pre)
        status, _h, body = self.c.request("GET", "/admin/api/me")
        self.assertEqual((status, body["session"]["username"]), (200, "admin"))

    def test_same_answer_for_unknown_user_and_bad_password(self):
        a = self.login(username="nobody")
        b = self.login(password="wrong password")
        self.assertEqual((a[0], a[2]), (b[0], b[2]))
        self.assertEqual(a[2]["message"], auth.MSG_BAD)

    def test_lockout_over_http(self):
        for _ in range(auth.LOCK_FAILS):
            self.login(password="wrong password")
        status, _h, body = self.login()
        self.assertEqual(status, 429)
        self.assertGreater(body["retry_after"], 0)

    def test_planted_session_is_replaced(self):
        planted, _ = auth.create_session(self.conn, self.user["id"], IP)
        self.c.cookies[auth.COOKIE_SID] = planted
        self.assertEqual(self.login()[0], 200)
        self.assertNotEqual(self.c.cookies[auth.COOKIE_SID], planted)
        self.assertIsNone(auth.load_session(self.conn, planted)[0])

    def test_logout(self):
        self.login()
        token = self.c.cookies[auth.COOKIE_SID]
        status, _h, _b = self.c.post("/admin/api/logout")
        self.assertEqual(status, 200)
        self.assertNotIn(auth.COOKIE_SID, self.c.cookies)
        self.assertIsNone(auth.load_session(self.conn, token)[0])
        self.assertEqual(self.c.request("GET", "/admin/api/me")[0], 401)

    def test_login_log_shows_short_hash_only(self):
        self.login(password="wrong password")
        self.login()
        status, _h, body = self.c.request("GET", "/admin/api/security/logins")
        self.assertEqual(status, 200)
        self.assertEqual([r["ok"] for r in body["rows"]], [True, False])
        self.assertTrue(all(len(r["source"]) == 10 for r in body["rows"]))
        dump = "\n".join(self.conn.iterdump())
        self.assertNotIn(IP, dump)


class CsrfTest(Base):

    def test_login_without_token_refused(self):
        self.c.request("GET", "/admin/")
        status, _h, body = self.c.post("/admin/api/login",
                                       {"username": "admin", "password": PW}, csrf=None)
        self.assertEqual((status, body.get("csrf")), (403, True))

    def test_login_with_mismatched_token_refused(self):
        self.c.request("GET", "/admin/")
        status, _h, _b = self.c.post("/admin/api/login", {"username": "admin", "password": PW},
                                     csrf="x" * 43)
        self.assertEqual(status, 403)

    def test_session_post_needs_the_session_token(self):
        self.login()
        forged = "y" * 43
        self.c.cookies[auth.COOKIE_CSRF] = forged  # cookie and header agree, session does not
        status, _h, _b = self.c.post("/admin/api/activity", csrf=forged)
        self.assertEqual(status, 403)

    def test_json_content_type_required(self):
        self.login()
        status, _h, _b = self.c.request("POST", "/admin/api/activity",
                                        headers={"Content-Type": "text/plain"})
        self.assertEqual(status, 415)


class HostTest(Base):

    def test_wrong_host_refused(self):
        status, _h, body = self.c.request("GET", "/admin/api/me", host="evil.example.com")
        self.assertEqual(status, 421)
        status, _h, _b = self.c.request("GET", "/admin/", host="evil.example.com")
        self.assertEqual(status, 421)

    def test_port_is_ignored_and_case_folded(self):
        self.assertEqual(self.c.request("GET", "/admin/", host="Stats.Example.org:443")[0], 200)

    def test_no_domain_configured_refuses_all(self):
        os.environ.pop("STATS_DOMAIN")
        self.assertEqual(self.c.request("GET", "/admin/")[0], 421)


class GateTest(Base):

    def setUp(self):
        super().setUp()
        settings.set_value(self.conn, "admin_allow_cidrs", "10.0.0.0/8", "test")

    def test_outsider_gets_nginx_404_everywhere(self):
        for method, path in (("GET", "/admin/"), ("GET", "/admin/js/app.js"),
                             ("GET", "/admin/api/me"), ("POST", "/admin/api/login")):
            status, h, raw = self.c.request(method, path, body={} if method == "POST" else None)
            self.assertEqual((status, raw), (404, admin_server.NGINX_404), path)
            self.assertNotIn("Content-Security-Policy", h)
            self.assertNotIn("Set-Cookie", h)

    def test_gate_applies_before_host_check(self):
        status, _h, raw = self.c.request("GET", "/admin/", host="evil.example.com")
        self.assertEqual((status, raw), (404, admin_server.NGINX_404))

    def test_member_reaches_login(self):
        self.assertEqual(self.c.request("GET", "/admin/", ip="10.1.2.3")[0], 200)


class OddRequestTest(Base):

    def test_unknown_method_gets_nginx_404_even_when_gated(self):
        for gated in (False, True):
            if gated:
                settings.set_value(self.conn, "admin_allow_cidrs", "10.0.0.0/8", "t")
            status, h, raw = self.c.request("FOO", "/admin/")
            self.assertEqual((status, raw), (404, admin_server.NGINX_404), gated)
            self.assertNotIn("Content-Security-Policy", h)

    def test_deeply_nested_json_is_400(self):
        self.c.request("GET", "/admin/")
        h = {"Content-Type": "application/json",
             "X-CSRF-Token": self.c.cookies[auth.COOKIE_CSRF]}
        body = b"[" * 4000
        req = urllib.request.Request(self.base + "/admin/api/login", data=body, method="POST",
                                     headers=dict(h, Host=DOMAIN, **{"X-Real-IP": IP,
                                     "Cookie": f"{auth.COOKIE_CSRF}={self.c.cookies[auth.COOKIE_CSRF]}"}))
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(req, timeout=10)
        self.assertEqual(cm.exception.code, 400)


class IdleTest(Base):

    def test_passive_get_does_not_extend(self):
        self.login()
        self.clock.t += 20 * 60
        self.assertEqual(self.c.request("GET", "/admin/api/me")[0], 200)
        self.clock.t += 11 * 60
        status, _h, body = self.c.request("GET", "/admin/api/me")
        self.assertEqual(status, 401)
        self.assertTrue(body["session_expired"])
        self.assertEqual(body["reason"], "idle")

    def test_activity_ping_extends(self):
        self.login()
        self.clock.t += 20 * 60
        status, _h, body = self.c.post("/admin/api/activity")
        self.assertEqual(status, 200)
        self.assertEqual(body["session"]["idle_remaining"], 30 * 60)
        self.clock.t += 20 * 60
        self.assertEqual(self.c.request("GET", "/admin/api/me")[0], 200)

    def test_cap_holds_against_pings(self):
        self.login()
        for _ in range(int(auth.SESSION_MAX_AGE / 1500)):
            self.clock.t += 1500
            self.c.post("/admin/api/activity")
        self.clock.t = common.T_NOW + auth.SESSION_MAX_AGE
        status, _h, body = self.c.post("/admin/api/activity")
        self.assertEqual((status, body["reason"]), (401, "expired"))


class StepUpTest(Base):

    def test_protected_route_needs_fresh_stepup(self):
        self.login()
        status, _h, body = self.c.post("/admin/api/security/allow", {"cidrs": IP + "/32"})
        self.assertEqual((status, body.get("step_up_required")), (403, True))
        status, _h, body = self.c.post("/admin/api/stepup", {"password": "wrong password"})
        self.assertEqual((status, body["message"]), (401, auth.MSG_BAD))
        status, _h, body = self.c.post("/admin/api/stepup", {"password": PW})
        self.assertEqual(status, 200)
        self.assertEqual(body["session"]["stepup_remaining"], auth.STEPUP_SECONDS)
        status, _h, body = self.c.post("/admin/api/security/allow", {"cidrs": IP + "/32"})
        self.assertEqual(status, 200, body)
        row = self.conn.execute("SELECT actor, action FROM eco_audit ORDER BY id DESC LIMIT 1"
                                ).fetchone()
        self.assertEqual((row["actor"], row["action"]), ("admin:admin", "setting.allow_cidrs"))
        self.clock.t += auth.STEPUP_SECONDS
        status, _h, body = self.c.post("/admin/api/security/allow", {"cidrs": ""})
        self.assertEqual((status, body.get("step_up_required")), (403, True))

    def test_allow_list_that_excludes_me_is_refused(self):
        self.login()
        self.c.post("/admin/api/stepup", {"password": PW})
        status, _h, body = self.c.post("/admin/api/security/allow", {"cidrs": "10.0.0.0/8"})
        self.assertEqual(status, 400)
        self.assertEqual(settings.get(self.conn, "admin_allow_cidrs"), None)


class BindTest(unittest.TestCase):

    def test_non_loopback_refused(self):
        for host in ("0.0.0.0", "::", "192.0.2.1", "localhost", ""):
            with self.assertRaises(ValueError, msg=host):
                admin_server.make_server(host, 0)

    def test_main_exits_2_on_public_bind(self):
        saved = os.environ.get("GRIN_ADMIN_BIND")
        os.environ["GRIN_ADMIN_BIND"] = "0.0.0.0"
        try:
            with contextlib.redirect_stderr(io.StringIO()) as err:
                self.assertEqual(admin_server.main(), 2)
            self.assertIn("loopback only", err.getvalue())
        finally:
            if saved is None:
                os.environ.pop("GRIN_ADMIN_BIND", None)
            else:
                os.environ["GRIN_ADMIN_BIND"] = saved


if __name__ == "__main__":
    unittest.main()
