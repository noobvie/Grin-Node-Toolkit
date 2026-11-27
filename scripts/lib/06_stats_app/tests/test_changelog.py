"""The public changelog (changelog.json): which audit rows become public events,
and the privacy rules: a caution is "caution_set" with no text, and no actor,
inbox item, sender hash, setting, block or community-node removal ever appears.
"""

import json
import os
import shutil
import subprocess
import unittest

from tests import common
from tests.routes_base import NOW, SITE_A, SITE_B, SITE_C, RoutesBase

from gstats import audit, changelog

SECRET = "Payouts stopped in March; do not deposit. SECRETWORDS"
SENDER = "c" * 64
STATS_WEB = os.path.normpath(os.path.join(common.LIB_DIR, "..", "..", "web", "06_stats_map",
                                          "stats"))


class ChangelogTest(RoutesBase):

    def doc(self):
        with open(os.path.join(self.sb.www, "changelog.json"), encoding="utf-8") as f:
            return json.load(f)

    def events(self):
        return [(e["event"], e["name"]) for e in self.doc()["entries"]]

    def test_public_actions_are_listed_newest_first(self):
        self.ok("listings/hide", {"key": SITE_A, "hidden": True})
        self.ok("listings/hide", {"key": SITE_A, "hidden": False})
        self.ok("listings/verified", {"key": SITE_A, "verified": True})
        self.ok("listings/verified", {"key": SITE_B, "verified": False})
        self.ok("listings/add", {"name": "New Site", "url": "https://new.example.net/",
                                 "category": "Wallet"})
        self.ok("listings/delete", {"key": "https://new.example.net"})
        got = self.events()
        self.assertEqual([e for e, _ in got],
                         ["removed", "added", "unverified", "verified", "shown", "hidden"])
        self.assertEqual(got[0][1], "New Site")
        self.assertEqual(got[-1][1], "Explorer A")
        entry = self.doc()["entries"][-1]
        self.assertEqual(set(entry), {"ts", "event", "name", "url", "category"})
        self.assertEqual(entry["ts"], NOW)

    def test_a_caution_never_publishes_its_text(self):
        self.ok("listings/caution", {"key": SITE_A, "text": SECRET})
        self.ok("listings/caution", {"key": SITE_C, "text": ""})
        self.assertEqual([e for e, _ in self.events()], ["caution_cleared", "caution_set"])
        raw = open(os.path.join(self.sb.www, "changelog.json"), encoding="utf-8").read()
        self.assertNotIn("SECRETWORDS", raw)
        self.assertNotIn("Payouts", raw)
        self.assertNotIn("caution\":", raw)  # no text field at all

    def test_auto_caution_is_a_caution_set_too(self):
        audit.write(self.conn, "system:checker", "listing.auto_caution", "eco_override",
                    SITE_A, None, {"url_key": SITE_A, "caution": "Domain expired — under review"},
                    ts=NOW)
        entries = changelog.build(self.conn, shipped_dir=self.sb.bin)["entries"]
        self.assertEqual([e["event"] for e in entries], ["caution_set"])
        raw = json.dumps(changelog.build(self.conn, shipped_dir=self.sb.bin))
        self.assertNotIn("expired", raw)

    def test_private_actions_never_appear(self):
        node = self.submit_node("https://node.example.org", NOW - 50)
        self.ok("community/remove", {"id": node})
        self.ok("community/pause", {"paused": True})
        self.ok("community/block", {"domain": "spam.example.com"})
        self.conn.execute(
            "INSERT INTO eco_inbox(ts, kind, status, message, ip_hash) VALUES (?, 'support',"
            " 'new', ?, ?)", (NOW, "private message", SENDER))
        self.ok("listings/edit", {"key": SITE_A, "name": "Renamed", "category": "Explorer"})
        audit.write_note(self.conn, "admin:admin", "inbox.delete", "eco_inbox:9", {"kind": "x"},
                         ts=NOW)
        self.assertEqual(self.events(), [])
        raw = open(os.path.join(self.sb.www, "changelog.json"), encoding="utf-8").read()
        for needle in ("admin", SENDER[:10], "private message", "spam.example.com"):
            self.assertNotIn(needle, raw)

    def test_community_verification_shows_the_host_only(self):
        node = self.submit_node("https://node.example.org", NOW - 50)
        self.ok("community/verify", {"id": node, "verified": True})
        entry = self.doc()["entries"][0]
        self.assertEqual((entry["event"], entry["name"]), ("verified", "node.example.org"))
        self.assertEqual(set(entry), {"ts", "event", "name", "url", "category"})

    def test_a_community_node_url_is_never_published_beyond_its_host(self):
        node = self.submit_node("https://node.example.org/private/path?token=SECRETTOKEN", NOW - 50)
        self.ok("community/verify", {"id": node, "verified": True})
        raw = open(os.path.join(self.sb.www, "changelog.json"), encoding="utf-8").read()
        self.assertNotIn("SECRETTOKEN", raw)
        self.assertNotIn("/private/path", raw)
        self.assertEqual(self.doc()["entries"][0]["name"], "node.example.org")

    def test_cli_hide_and_unhide_are_listed(self):
        # gstats-admin hide / unhide (hub 08) writes override.hide / override.unhide.
        audit.write(self.conn, "cli:root", "override.hide", "eco_override", SITE_A, None,
                    {"url_key": SITE_A, "hidden": 1}, ts=NOW)
        audit.write(self.conn, "cli:root", "override.unhide", "eco_override", SITE_A,
                    {"url_key": SITE_A, "hidden": 1}, {"url_key": SITE_A, "hidden": 0}, ts=NOW + 1)
        entries = changelog.build(self.conn, shipped_dir=self.sb.bin)["entries"]
        self.assertEqual([e["event"] for e in entries], ["shown", "hidden"])
        self.assertNotIn("cli:root", json.dumps(entries))

    def test_a_revert_publishes_what_it_visibly_undid(self):
        self.ok("listings/hide", {"key": SITE_A, "hidden": True})
        self.ok("listings/caution", {"key": SITE_A, "text": SECRET})
        self.ok("listings/revert", {"key": SITE_A})
        got = [e for e, _ in self.events()]
        # Without the revert events the log would still read "hidden" + "caution set".
        self.assertEqual(sorted(got[:2]), ["caution_cleared", "shown"])
        self.assertEqual(got[2:], ["caution_set", "hidden"])
        self.assertNotIn("SECRETWORDS",
                         open(os.path.join(self.sb.www, "changelog.json"), encoding="utf-8").read())
        # Undoing the revert brings the override back: its events drop out again.
        row = self.audit_rows("listing.revert")[0]
        self.ok("audit/undo", {"id": row["id"]})
        self.assertEqual([e for e, _ in self.events()], ["caution_set", "hidden"])

    def test_an_undone_action_is_not_listed_and_a_redo_is(self):
        self.ok("listings/hide", {"key": SITE_A, "hidden": True})
        row = self.audit_rows("listing.hide")[0]
        self.ok("audit/undo", {"id": row["id"]})
        self.assertEqual(self.events(), [])
        undo = self.audit_rows("undo:listing.hide")[0]
        self.ok("audit/undo", {"id": undo["id"]})  # redo: hidden again
        self.assertEqual([e for e, _ in self.events()], ["hidden"])

    def test_the_log_is_capped(self):
        for i in range(8):
            self.ok("listings/hide", {"key": SITE_A, "hidden": i % 2 == 0})
        self.assertEqual(len(changelog.build(self.conn, shipped_dir=self.sb.bin, keep=5)["entries"]), 5)

    def test_hostile_names_are_data_not_markup_and_are_length_capped(self):
        evil = "<img src=x onerror=alert(1)>" + "x" * 300
        audit.write(self.conn, "admin:admin", "listing.add", "eco_local_entry", "https://e.example",
                    None, {"url": "https://e.example", "name": evil, "category": "Wallet"}, ts=NOW)
        e = changelog.build(self.conn, shipped_dir=self.sb.bin)["entries"][0]
        self.assertLessEqual(len(e["name"]), 120)
        self.assertTrue(e["name"].startswith("<img"))  # the page escapes it (textContent)

    def test_no_audit_rows_gives_an_empty_valid_file(self):
        self.ok("listings/hide", {"key": SITE_A, "hidden": True})
        self.conn.execute("DELETE FROM eco_audit")
        doc = changelog.build(self.conn, shipped_dir=self.sb.bin, now=NOW)
        self.assertEqual(doc, {"generated": NOW, "entries": []})


class ChangelogPageScriptTest(unittest.TestCase):
    """js/changelog.js: unknown events, bad times and missing names are dropped."""

    def run_js(self, doc):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not available")
        script = ("const m = require(process.argv[1]);"
                  "process.stdout.write(JSON.stringify(m.entries(JSON.parse(process.argv[2]))));")
        out = subprocess.run([node, "-e", script, os.path.join(STATS_WEB, "js", "changelog.js"),
                              json.dumps(doc)], capture_output=True, text=True, timeout=60,
                             check=True).stdout
        return json.loads(out)

    def test_only_known_complete_entries_survive(self):
        good = {"ts": 1700000000, "event": "caution_set", "name": "X"}
        got = self.run_js({"entries": [
            good, {"ts": 1, "event": "evil", "name": "X"}, {"ts": "1", "event": "added", "name": "X"},
            {"ts": 1, "event": "added", "name": ""}, {"ts": 1, "event": "toString", "name": "X"},
            None, "x", {"ts": 1, "event": "hidden"}]})
        self.assertEqual(got, [good])

    def test_missing_or_broken_documents_give_nothing(self):
        for doc in (None, {}, {"entries": "x"}, [], 5):
            self.assertEqual(self.run_js(doc), [], doc)


if __name__ == "__main__":
    unittest.main()
