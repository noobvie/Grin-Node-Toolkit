"""The submit server's HTTP behaviour is unchanged now that it writes stats.db.

The server runs in-process on 127.0.0.1 with an OS-chosen port and is shut down
in tearDown; the node probe is stubbed so no request leaves the machine.
"""

import contextlib
import io
import json
import os
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request

from tests import common

from gstats import db as gdb

SERVER = os.path.join(common.PKG_ROOT, "public_server.py")
TOKEN = "t0ken-for-tests"


class SubmitServerTest(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox().env()
        os.environ["GRIN_SUBMIT_TOKEN"] = TOKEN
        os.environ["GRIN_EXTERNAL_NODES"] = os.path.join(self.sb.bin, "06_external_nodes.json")
        self._quiet = contextlib.ExitStack()
        self._quiet.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self._quiet.enter_context(contextlib.redirect_stderr(io.StringIO()))
        self.mod = common.load_script(SERVER, self.sb.bin, "public_server.py")
        self.mod._probe_node = lambda url: (
            (True, "testnet", None) if "test" in url else (True, "mainnet", None))
        conn = self.mod._db()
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

    def _req(self, method, path, body=None, ip="198.51.100.7"):
        data = urllib.parse.urlencode(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method,
                                     headers={"X-Real-IP": ip})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def _token(self):
        status, body = self._req("GET", "/submit-token")
        self.assertEqual(status, 200)
        return body["token"]

    def _urls(self):
        conn = gdb.connect()
        try:
            return sorted(r["url"] for r in conn.execute("SELECT url FROM eco_community_node"))
        finally:
            conn.close()

    def test_add_then_duplicate_then_remove(self):
        status, body = self._req("POST", "/add-node", {
            "submit_token": self._token(), "node_url": "https://fresh.example.net/"})
        self.assertEqual((status, body), (200, {"ok": True, "message":
            "Node submitted as mainnet (detected automatically). "
            "It will appear after the next hourly ecosystem check."}))
        self.assertIn("https://fresh.example.net", self._urls())

        status, body = self._req("POST", "/add-node", {
            "submit_token": self._token(), "node_url": "https://FRESH.example.net"},
            ip="198.51.100.8")
        self.assertEqual((status, body["message"]),
                         (409, "This node is already listed on the community list."))

        status, body = self._req("POST", "/add-node", {
            "submit_token": self._token(), "node_url": "https://main.example.org"},
            ip="198.51.100.9")
        self.assertEqual((status, body["message"]),
                         (409, "This node is already on the curated node list."))

        status, _ = self._req("DELETE", "/remove-node?" + urllib.parse.urlencode(
            {"url": "https://fresh.example.net", "token": "wrong"}))
        self.assertEqual(status, 403)
        status, body = self._req("DELETE", "/remove-node?" + urllib.parse.urlencode(
            {"url": "https://fresh.example.net/", "token": TOKEN}))
        self.assertEqual((status, body), (200, {"ok": True, "message": "Node removed."}))
        self.assertNotIn("https://fresh.example.net", self._urls())
        status, body = self._req("DELETE", "/remove-node?" + urllib.parse.urlencode(
            {"url": "https://fresh.example.net", "token": TOKEN}))
        self.assertEqual((status, body["message"]), (404, "Node not found in community list."))

    def test_legacy_nodes_were_imported_and_dedup_against_them(self):
        self.assertIn("https://comm1.example.net", self._urls())
        status, body = self._req("POST", "/add-node", {
            "submit_token": self._token(), "node_url": "https://comm1.example.net"})
        self.assertEqual(status, 409)

    def test_honeypot_bad_token_and_rate_limit_unchanged(self):
        status, body = self._req("POST", "/add-node", {
            "website": "x", "node_url": "https://bot.example.net"}, ip="203.0.113.1")
        self.assertEqual((status, body["ok"]), (200, True))
        self.assertNotIn("https://bot.example.net", self._urls())

        status, body = self._req("POST", "/add-node", {
            "submit_token": "nope", "node_url": "https://x.example.net"}, ip="203.0.113.1")
        self.assertEqual((status, body["message"]),
                         (400, "Invalid or expired submission token — please try again."))

        # Two POSTs per IP per hour, counted before any other check.
        status, body = self._req("POST", "/add-node", {
            "submit_token": self._token(), "node_url": "https://y.example.net"}, ip="203.0.113.1")
        self.assertEqual((status, body["message"]),
                         (429, "Too many submissions — try again in an hour."))

    def test_testnet_submission_lands_in_testnet(self):
        status, _ = self._req("POST", "/add-node", {
            "submit_token": self._token(), "node_url": "https://testnode.example.net"})
        self.assertEqual(status, 200)
        conn = gdb.connect()
        try:
            net = conn.execute("SELECT net FROM eco_community_node WHERE host = ?",
                               ("testnode.example.net",)).fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(net, "testnet")


if __name__ == "__main__":
    unittest.main()
