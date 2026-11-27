"""Public server additions: pause, domain and sender blocks, /support and /report,
the stored limits, the missing-salt behaviour and the deprecated removal.

Same harness as test_submit_server: in-process server on 127.0.0.1 (port chosen
by the OS, shut down in tearDown), node probe stubbed, no network.
"""

import contextlib
import io
import json
import os
import subprocess
import sys
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from unittest import mock

from tests import common

from gstats import blocks, checks, config as gconfig, db as gdb, inbox, settings

SERVER = os.path.join(common.PKG_ROOT, "public_server.py")
TOKEN = "t0ken-for-tests"
SALT = "salt-for-tests"
RAW_IPS = ("198.51.100.7", "198.51.100.8", "203.0.113.5")


class Base(unittest.TestCase):
    salt = SALT

    def setUp(self):
        self.sb = common.Sandbox().env()
        os.environ["GRIN_SUBMIT_TOKEN"] = TOKEN
        os.environ["GRIN_EXTERNAL_NODES"] = os.path.join(self.sb.bin, "06_external_nodes.json")
        if self.salt:
            os.environ["GRIN_STATS_IP_SALT"] = self.salt
        self._quiet = contextlib.ExitStack()
        self.out = io.StringIO()
        self.err = io.StringIO()
        self._quiet.enter_context(contextlib.redirect_stdout(self.out))
        self._quiet.enter_context(contextlib.redirect_stderr(self.err))
        self.mod = common.load_script(SERVER, self.sb.bin, "public_server.py")
        self.mod._probe_node = lambda url: (True, "mainnet", None)
        conn = gdb.connect()
        try:
            self.mod.legacy_import.ensure_imported(conn, shipped_dir=self.sb.bin)
        finally:
            conn.close()
        self.server = self.mod.ThreadedServer(("127.0.0.1", 0), self.mod.Handler)
        self.base = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(10)
        self._quiet.close()
        self.sb.close()

    def req(self, method, path, body=None, ip="198.51.100.7", headers=None):
        data = urllib.parse.urlencode(body).encode() if body is not None else None
        h = {"X-Real-IP": ip}
        h.update(headers or {})
        r = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(r, timeout=10) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def token(self):
        return self.req("GET", "/submit-token")[1]["token"]

    def post_msg(self, path="/support", ip="198.51.100.7", headers=None, **fields):
        body = {"submit_token": self.token(), "message": "hello there"}
        body.update(fields)
        return self.req("POST", path, body, ip=ip, headers=headers)

    def add_node(self, url, ip="198.51.100.7", **extra):
        body = {"submit_token": self.token(), "node_url": url}
        body.update(extra)
        return self.req("POST", "/add-node", body, ip=ip)

    def query(self, sql, args=()):
        conn = gdb.connect()
        try:
            return [tuple(r) for r in conn.execute(sql, args)]
        finally:
            conn.close()

    def execute(self, sql, args=()):
        conn = gdb.connect()
        try:
            conn.execute(sql, args)
        finally:
            conn.close()

    def pause(self, on=True):
        conn = gdb.connect()
        try:
            settings.set_value(conn, "submissions_paused", "1" if on else "0", "test")
        finally:
            conn.close()

    def block(self, kind, value, expires=None):
        self.execute("INSERT INTO eco_block(kind, value, created_ts, created_by, expires_ts)"
                     " VALUES (?, ?, 1, 'test', ?)", (kind, value, expires))


class PauseTest(Base):
    def test_paused_refuses_all_three_posts_with_503(self):
        self.pause()
        for path, body in (("/add-node", {"node_url": "https://a.example.net"}),
                           ("/support", {"message": "hi"}),
                           ("/report", {"message": "hi"})):
            status, resp = self.req("POST", path, dict(body, submit_token=self.token()))
            self.assertEqual(status, 503, path)
            self.assertEqual(resp["message"],
                             "Submissions are temporarily closed. Please try again later.")
            self.assertTrue(resp["paused"])
        self.assertEqual(self.query("SELECT COUNT(*) FROM eco_inbox"), [(0,)])

    def test_token_endpoint_stays_up_and_resume_works(self):
        self.pause()
        self.assertEqual(self.req("GET", "/submit-token")[0], 200)
        self.pause(False)
        self.assertEqual(self.post_msg()[0], 200)

    def test_pause_does_not_consume_the_add_node_quota(self):
        self.pause()
        for _ in range(3):
            self.assertEqual(self.add_node("https://q.example.net")[0], 503)
        self.pause(False)
        self.assertEqual(self.add_node("https://q.example.net")[0], 200)


class BlockTest(Base):
    def test_domain_block_covers_subdomains_only(self):
        self.block("domain", "spam.example")
        for url in ("https://spam.example", "https://a.b.SPAM.example"):
            status, body = self.add_node(url, ip="203.0.113.5")
            self.assertEqual((status, body["message"]),
                             (403, "Submissions from this domain are not accepted."), url)
        status, _ = self.add_node("https://notspam.example", ip="198.51.100.8")
        self.assertEqual(status, 200)
        self.assertEqual(self.query("SELECT host FROM eco_community_node WHERE host LIKE '%spam%'"),
                         [("notspam.example",)])

    def test_domain_blocked_helper(self):
        self.block("domain", "spam.example")
        conn = gdb.connect()
        try:
            self.assertTrue(blocks.domain_blocked(conn, "x.y.spam.example"))
            self.assertTrue(blocks.domain_blocked(conn, "SPAM.example."))
            self.assertFalse(blocks.domain_blocked(conn, "example"))
            self.assertFalse(blocks.domain_blocked(conn, ""))
        finally:
            conn.close()

    def test_expired_block_is_ignored(self):
        self.block("domain", "old.example", expires=2)
        self.assertEqual(self.add_node("https://old.example")[0], 200)

    def test_ip_hash_block_refuses_all_posts(self):
        self.block("ip_hash", gconfig.ip_hash("198.51.100.7"))
        for path in ("/add-node", "/support", "/report"):
            status, body = self.req("POST", path, {
                "submit_token": self.token(), "message": "x",
                "node_url": "https://z.example.net"})
            self.assertEqual((status, body["message"]),
                             (403, "Submissions from this sender are not accepted."))
        self.assertEqual(self.post_msg(ip="198.51.100.8")[0], 200)


class MessageTest(Base):
    def test_support_and_report_are_stored(self):
        status, body = self.post_msg("/support", message="  The map is wrong \x00 ",
                                     contact="npub1abc")
        self.assertEqual((status, body), (200, {
            "ok": True, "message": "Thank you — your message was received."}))
        status, _ = self.post_msg("/report", message="Looks like a scam",
                                  url_key="https://Bad.example.org/")
        self.assertEqual(status, 200)
        rows = self.query("SELECT kind, status, message, contact, listing_key FROM eco_inbox"
                          " ORDER BY id")
        self.assertEqual(rows, [("support", "new", "The map is wrong", "npub1abc", None),
                                ("report", "new", "Looks like a scam", None,
                                 "https://bad.example.org")])

    def test_support_ignores_url_key(self):
        self.post_msg("/support", url_key="https://x.example.org")
        self.assertEqual(self.query("SELECT listing_key FROM eco_inbox"), [(None,)])

    def test_validation_and_caps(self):
        cases = [
            ({"message": ""}, "Please write a message."),
            ({"message": "   "}, "Please write a message."),
            ({"message": "x" * 2001}, "Message is too long (max 2000 characters)."),
            ({"message": "ok", "contact": "c" * 201},
             "Contact is too long (max 200 characters)."),
        ]
        for i, (fields, msg) in enumerate(cases):
            status, body = self.post_msg(ip=f"192.0.2.{i + 1}", **fields)
            self.assertEqual((status, body["message"]), (400, msg))
        status, _ = self.post_msg("/report", ip="192.0.2.60", url_key="u" * 501)
        self.assertEqual(status, 400)
        self.assertEqual(self.post_msg(message="x" * 2000)[0], 200)
        self.assertEqual(self.post_msg(message="y", contact="c" * 200,
                                       ip="192.0.2.99")[0], 200)

    def test_oversized_body_and_bad_length(self):
        status, body = self.post_msg(message="x" * 5000)
        self.assertEqual((status, body["message"]), (413, "Request body too large."))
        r = urllib.request.Request(self.base + "/support", data=b"", method="POST",
                                   headers={"Content-Length": "abc", "X-Real-IP": "192.0.2.50"})
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(r, timeout=10)
        self.assertEqual(cm.exception.code, 400)

    def test_bad_or_missing_token(self):
        status, body = self.req("POST", "/support", {"message": "hi"})
        self.assertEqual((status, body["message"]),
                         (400, "Invalid or expired submission token — please try again."))
        status, _ = self.req("POST", "/report", {"message": "hi", "submit_token": "x" * 24})
        self.assertEqual(status, 400)
        self.assertEqual(self.query("SELECT COUNT(*) FROM eco_inbox"), [(0,)])

    def test_honeypot_fakes_success_stores_nothing(self):
        status, body = self.post_msg(website="http://spam")
        self.assertEqual((status, body["ok"]), (200, True))
        self.assertEqual(self.query("SELECT COUNT(*) FROM eco_inbox"), [(0,)])

    def test_three_per_day_per_sender_across_kinds(self):
        for i, path in enumerate(("/support", "/report", "/support")):
            self.assertEqual(self.post_msg(path, message=f"msg {i}")[0], 200)
        status, body = self.post_msg("/report", message="msg 4")
        self.assertEqual((status, body["message"]),
                         (429, "Too many messages — try again tomorrow."))
        # another sender is unaffected
        self.assertEqual(self.post_msg(message="msg 5", ip="198.51.100.8")[0], 200)
        self.assertEqual(self.query("SELECT COUNT(*) FROM eco_inbox"), [(4,)])

    def test_rate_window_expires(self):
        conn = gdb.connect()
        try:
            for i in range(3):
                self.assertEqual(
                    inbox.add_public(conn, "support", f"m{i}", "", "", "h1", now=1000), "ok")
            self.assertEqual(
                inbox.add_public(conn, "support", "m9", "", "", "h1", now=1100), "rate")
            self.assertEqual(
                inbox.add_public(conn, "support", "m9", "", "", "h1",
                                 now=1000 + inbox.RATE_WINDOW + 1), "ok")
        finally:
            conn.close()

    def test_two_senders_with_the_same_text_are_both_stored(self):
        self.assertEqual(self.post_msg(message="Same text")[0], 200)
        status, _ = self.post_msg(message="  same   TEXT ", ip="198.51.100.8",
                                  contact="@second")
        self.assertEqual(status, 200)
        self.assertEqual(self.query("SELECT contact FROM eco_inbox ORDER BY id"),
                         [(None,), ("@second",)])

    def test_same_sender_repeat_is_refused_without_naming_anyone_else(self):
        self.assertEqual(self.post_msg(message="Same text")[0], 200)
        self.assertEqual(self.post_msg(message="Other sender", ip="198.51.100.8")[0], 200)
        status, body = self.post_msg(message="  same   TEXT ")
        self.assertEqual((status, body["message"]), (409, "You already sent this message."))
        self.assertEqual(self.query("SELECT COUNT(*) FROM eco_inbox"), [(2,)])
        # A sender who never sent it is not told it exists elsewhere.
        status, body = self.post_msg(message="Other sender", ip="198.51.100.8")
        self.assertEqual(status, 409)
        status, _ = self.post_msg(message="Same text", ip="203.0.113.5")
        self.assertEqual(status, 200)

    def test_duplicate_window_expires(self):
        conn = gdb.connect()
        try:
            self.assertEqual(inbox.add_public(conn, "support", "hi", "", "", "h1", now=1000), "ok")
            self.assertEqual(inbox.add_public(conn, "support", "hi", "", "", "h1", now=1100),
                             "duplicate")
            self.assertEqual(inbox.add_public(conn, "support", "hi", "", "", "h2", now=1100), "ok")
            self.assertEqual(
                inbox.add_public(conn, "support", "hi", "", "", "h1",
                                 now=1000 + inbox.DUP_WINDOW + 1), "ok")
        finally:
            conn.close()

    def test_all_senders_together_are_capped_per_hour(self):
        conn = gdb.connect()
        try:
            for i in range(inbox.GLOBAL_PER_HOUR):
                self.assertEqual(inbox.add_public(conn, "support", f"m{i}", "", "", f"h{i}",
                                                  now=common.T_NOW - 60), "ok")
            self.assertEqual(inbox.add_public(conn, "report", "late", "", "", "fresh",
                                              now=common.T_NOW), "busy")
            self.assertEqual(inbox.add_public(conn, "report", "late", "", "", "fresh",
                                              now=common.T_NOW + 3600), "ok")
        finally:
            conn.close()

    def test_flood_answers_busy_and_stores_nothing_more(self):
        self.execute("INSERT INTO eco_inbox(ts, kind, status, message, body_hash)"
                     " SELECT strftime('%s','now'), 'support', 'new', 'x', 'h'"
                     " FROM (WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n"
                     " WHERE i < ?) SELECT i FROM n)", (inbox.GLOBAL_PER_HOUR,))
        status, body = self.post_msg(message="a real question", ip="203.0.113.5")
        self.assertEqual((status, body.get("busy")), (429, True))
        self.assertEqual(self.query("SELECT COUNT(*) FROM eco_inbox"), [(inbox.GLOBAL_PER_HOUR,)])

    def test_failed_validation_does_not_burn_the_quota(self):
        for _ in range(4):
            self.post_msg(message="")
        self.assertEqual(self.post_msg(message="real one")[0], 200)

    def test_no_raw_ip_in_db_or_output(self):
        self.post_msg("/support", ip=RAW_IPS[0])
        self.post_msg("/report", message="other", ip=RAW_IPS[1])
        self.add_node("https://ipcheck.example.net", ip=RAW_IPS[2])
        self.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        want = gconfig.ip_hash(RAW_IPS[0])
        self.assertEqual(self.query("SELECT ip_hash FROM eco_inbox ORDER BY id")[0], (want,))
        blob = b""
        for suffix in ("", "-wal"):
            p = self.sb.db_path + suffix
            if os.path.exists(p):
                with open(p, "rb") as fh:
                    blob += fh.read()
        for ip in RAW_IPS:
            self.assertNotIn(ip.encode(), blob)
            self.assertNotIn(ip, self.out.getvalue() + self.err.getvalue())

    def test_client_supplied_forwarded_for_is_ignored(self):
        # The sender key is X-Real-IP only; a spoofed X-Forwarded-For changes nothing.
        for i in range(3):
            self.post_msg(message=f"m{i}", headers={"X-Forwarded-For": f"10.0.0.{i}"})
        status, _ = self.post_msg(message="m9", headers={"X-Forwarded-For": "10.9.9.9"})
        self.assertEqual(status, 429)


class MissingSaltTest(Base):
    salt = ""

    def test_nothing_identifying_is_stored(self):
        self.assertEqual(self.post_msg(ip=RAW_IPS[0])[0], 200)
        self.assertEqual(self.add_node("https://nosalt.example.net", ip=RAW_IPS[1])[0], 200)
        self.assertEqual(self.query("SELECT ip_hash FROM eco_inbox"), [(None,)])
        self.assertEqual(self.query("SELECT ip_hash FROM eco_community_node"
                                    " WHERE host = 'nosalt.example.net'"), [(None,)])
        self.assertEqual(self.query("SELECT COUNT(*) FROM eco_rate_event"), [(0,)])

    def test_limits_fall_back_to_memory(self):
        for i in range(3):
            self.assertEqual(self.post_msg(message=f"m{i}", ip=RAW_IPS[0])[0], 200)
        self.assertEqual(self.post_msg(message="m9", ip=RAW_IPS[0])[0], 429)
        self.assertEqual(self.post_msg(message="m10", ip=RAW_IPS[1])[0], 200)

    def test_duplicate_is_per_sender_in_memory(self):
        self.assertEqual(self.post_msg(message="Same text", ip=RAW_IPS[0])[0], 200)
        status, body = self.post_msg(message="same text", ip=RAW_IPS[0])
        self.assertEqual((status, body["message"]), (409, "You already sent this message."))
        self.assertEqual(self.post_msg(message="Same text", ip=RAW_IPS[1])[0], 200)
        self.assertEqual(self.query("SELECT COUNT(*) FROM eco_inbox"), [(2,)])

    def test_ip_hash_block_cannot_match(self):
        self.block("ip_hash", "anything")
        self.assertEqual(self.post_msg()[0], 200)


class DeprecatedRemoveTest(Base):
    def test_remove_still_works_and_warns(self):
        self.assertEqual(self.add_node("https://gone.example.net")[0], 200)
        q = urllib.parse.urlencode({"url": "https://gone.example.net", "token": TOKEN})
        status, body = self.req("DELETE", "/remove-node?" + q)
        self.assertEqual((status, body), (200, {"ok": True, "message": "Node removed."}))
        self.assertIn("deprecated", self.err.getvalue())
        self.assertEqual(self.query("SELECT COUNT(*) FROM eco_community_node"
                                    " WHERE host = 'gone.example.net'"), [(0,)])

    def test_bad_token_gets_no_warning_and_unknown_routes_404(self):
        q = urllib.parse.urlencode({"url": "https://x.example.net", "token": "ü"})
        self.assertEqual(self.req("DELETE", "/remove-node?" + q)[0], 403)
        self.assertNotIn("deprecated", self.err.getvalue())
        self.assertEqual(self.req("GET", "/support")[0], 404)
        self.assertEqual(self.req("POST", "/nope", {})[0], 404)


class ProbeTest(unittest.TestCase):
    """The real _probe_node (no server): a hostname that resolves to a non-public
    address is refused before any request, redirects are not followed, and an
    odd JSON answer is a rejection rather than a server error."""

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        self.mod = common.load_script(SERVER, self.sb.bin, "public_server.py")

    def tearDown(self):
        self.sb.close()

    def _resolve(self, ip):
        return lambda host, port, *a, **kw: [(2, 1, 6, "", (ip, port))]

    def test_internal_addresses_are_refused_before_connecting(self):
        for ip in ("127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.0.5", "::1",
                   "fd00::1", "::ffff:127.0.0.1"):
            with mock.patch("socket.getaddrinfo", self._resolve(ip)),                     mock.patch.object(self.mod._PROBE_OPENER, "open") as op:
                ok, net, err = self.mod._probe_node("https://node.example.com")
                op.assert_not_called()
            self.assertFalse(ok, ip)
            self.assertIn("private or local", err)

    def test_redirects_are_not_followed(self):
        kinds = [type(h) for h in self.mod._PROBE_OPENER.handlers]
        self.assertIn(checks.NoRedirect, kinds)
        self.assertNotIn(urllib.request.HTTPRedirectHandler, kinds)
        self.assertIsNone(checks.NoRedirect().redirect_request(
            None, None, 302, "Found", {}, "http://127.0.0.1:3413/"))

    def test_odd_json_is_a_rejection(self):
        for body in (b"[]", b'{"result": {"Ok": "x"}}', b'{"result": []}'):
            resp = common._FakeResp(body)
            with mock.patch("socket.getaddrinfo", self._resolve("93.184.216.34")),                     mock.patch.object(self.mod._PROBE_OPENER, "open", return_value=resp):
                ok, net, err = self.mod._probe_node("https://node.example.com")
            self.assertEqual((ok, net), (False, None), body)


class IsolatedEntryPointTest(unittest.TestCase):
    """systemd and the gstats-admin wrapper start these files with `python3 -I`,
    which leaves the script directory off sys.path: each must find the package
    on its own, from any working directory, without GRIN_STATS_LIB."""

    def test_entry_points_import_under_isolated_mode(self):
        env = {k: v for k, v in os.environ.items() if k != "GRIN_STATS_LIB"}
        for name in ("public_server.py", "admin_server.py", "cli.py", "deploy_tools.py"):
            path = os.path.join(common.PKG_ROOT, name)
            code = ("import runpy, sys\n"
                    f"ns = runpy.run_path({path!r}, run_name='entry_check')\n"
                    "print('LOADED', 'gstats' in sys.modules)\n")
            with self.subTest(name=name):
                out = subprocess.run([sys.executable, "-I", "-B", "-c", code], env=env,
                                     cwd=os.path.dirname(common.LIB_DIR), capture_output=True,
                                     text=True, timeout=60)
                self.assertIn("LOADED True", out.stdout, out.stderr)


if __name__ == "__main__":
    unittest.main()
