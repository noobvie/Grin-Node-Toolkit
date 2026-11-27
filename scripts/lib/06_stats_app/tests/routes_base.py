"""Shared base for the admin screen route tests: a logged-in client against the
in-process admin server, the sandboxed shipped sidecars, and helpers to read
ecosystem.json and the audit log."""

import json
import os

from tests import common
from tests.test_admin_server import Base, PW

from gstats import auth, community

SITE_C = "https://ex-c.example.io"       # shipped, carries a caution
SITE_A = "https://explorer.example.org"  # shipped, plain
SITE_B = "https://ex-b.example.com/trade"  # shipped, verified


class RoutesBase(Base):

    def setUp(self):
        super().setUp()
        self.assertEqual(self.login()[0], 200)

    def api(self, method, path, body=None, client=None):
        c = client or self.c
        if method == "GET":
            status, _h, payload = c.request("GET", "/admin/api/" + path)
        else:
            status, _h, payload = c.post("/admin/api/" + path, body or {})
        return status, payload

    def get(self, path):
        return self.api("GET", path)

    def post(self, path, body=None):
        return self.api("POST", path, body)

    def ok(self, path, body=None):
        status, payload = self.post(path, body)
        self.assertEqual(status, 200, payload)
        self.assertTrue(payload["ok"], payload)
        return payload

    def stepup(self):
        status, payload = self.post("stepup", {"password": PW, "totp": ""})
        self.assertEqual(status, 200, payload)

    def ecosystem(self):
        with open(os.path.join(self.sb.www, "ecosystem.json"), encoding="utf-8") as f:
            return json.load(f)

    def service(self, url_key):
        for s in self.ecosystem()["services"]:
            if s["url"].rstrip("/").lower() == url_key.lower():
                return s
        return None

    def audit_rows(self, action_prefix=""):
        return [dict(r) for r in self.conn.execute(
            "SELECT * FROM eco_audit WHERE action LIKE ? ORDER BY id",
            (action_prefix + "%",))]

    def listing(self, key):
        status, body = self.get("listings")
        self.assertEqual(status, 200, body)
        for row in body["rows"]:
            if row["key"] == key:
                return row
        return None

    def submit_node(self, url, ts, net="mainnet"):
        self.assertEqual(community.add_submission(self.conn, url, net, set(), 50, now=ts), "ok")
        return self.conn.execute("SELECT id FROM eco_community_node WHERE url = ?",
                                 (url,)).fetchone()[0]


NOW = common.T_NOW
