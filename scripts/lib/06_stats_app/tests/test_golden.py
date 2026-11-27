"""Golden test: the store-backed checker writes the same ecosystem.json as the
original file-backed checker for the same inputs (added fields only).

fixtures/golden_ecosystem.json and golden_community_state.json were produced by
running the original checker (git 09bc73d:scripts/lib/06_ecosystem_checker.py)
over these fixtures with the network stubbed. When git and that commit are
available the original is also re-run here, so a fixture edit cannot leave the
golden file behind unnoticed.
"""

import json
import os
import shutil
import subprocess
import unittest
from unittest import mock

from tests import common

from gstats import db as gdb

CHECKER = os.path.join(common.LIB_DIR, "06_ecosystem_checker.py")
ORIGINAL_REV = "09bc73d"


def _load_golden():
    with open(os.path.join(common.FIXTURES, "golden_ecosystem.json"), encoding="utf-8") as f:
        return json.load(f, object_pairs_hook=common.Ordered)


def _community_state(db_path):
    conn = gdb.connect(db_path)
    try:
        return sorted([r["net"], r["url"], r["fail_count"]]
                      for r in conn.execute("SELECT * FROM eco_community_node"))
    finally:
        conn.close()


class GoldenTest(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox()

    def tearDown(self):
        self.sb.close()

    def test_matches_golden_file(self):
        after = common.canonical(common.run_checker(CHECKER, self.sb))
        problems = common.diff_apart_from_added(_load_golden(), after)
        self.assertEqual(problems, [], "\n".join(problems[:20]))

    def test_community_state_matches_original(self):
        common.run_checker(CHECKER, self.sb)
        with open(os.path.join(common.FIXTURES, "golden_community_state.json"),
                  encoding="utf-8") as f:
            expected = json.load(f)
        self.assertEqual(_community_state(self.sb.db_path), expected)

    def test_only_the_known_fields_were_added(self):
        # Each field the store-backed page has on top of the original, by section.
        # A new one must be added here on purpose.
        after = common.to_plain(common.canonical(common.run_checker(CHECKER, self.sb)))
        golden = common.to_plain(_load_golden())

        def added(rows_after, rows_before):
            keys = set()
            for a, b in zip(rows_after, rows_before):
                keys |= set(a) - set(b)
            return keys

        seeds = [r for net in ("mainnet", "testnet") for r in after["dns_seeds"][net]]
        seeds0 = [r for net in ("mainnet", "testnet") for r in golden["dns_seeds"][net]]
        nodes = [r for net in after["external_nodes"] for r in after["external_nodes"][net]]
        nodes0 = [r for net in golden["external_nodes"] for r in golden["external_nodes"][net]]
        health = {"state", "checked_ts", "uptime_7d", "uptime_30d"}
        self.assertEqual(set(after), set(golden))
        self.assertEqual(added(seeds, seeds0), {"expiry_source"})
        self.assertEqual(added(nodes, nodes0), health | {"blocks_behind", "sync"})
        self.assertEqual(added(after["services"], golden["services"]),
                         health | {"expiry_source", "unmaintained"})

    def test_check_url_rechecks_one_row_and_keeps_the_full_run_time(self):
        common.run_checker(CHECKER, self.sb)
        later = common.T_NOW + 600
        with common.frozen_world(), common.stubbed_checks(), \
                mock.patch("time.time", return_value=float(later)):
            mod = common.load_script(CHECKER, self.sb.bin, "grin-ecosystem-checker.py")
            mod.cmd_check_url("https://explorer.example.org/")
        with open(os.path.join(self.sb.www, "ecosystem.json"), encoding="utf-8") as f:
            doc = json.load(f)
        self.assertEqual(doc["updated"], common.T_NOW)
        checked = {s["url"]: s["checked_ts"] for s in doc["services"]}
        self.assertEqual(checked["https://explorer.example.org/"], later)
        self.assertEqual(checked["https://ex-b.example.com/trade"], common.T_NOW)

    def test_hidden_entry_is_dropped_after_import(self):
        doc = common.to_plain(common.run_checker(CHECKER, self.sb))
        self.assertNotIn("https://Wallet-D.example.net/", [s["url"] for s in doc["services"]])
        self.assertTrue(os.path.exists(os.path.join(self.sb.data, "ecosystem_hidden.json.imported")))

    def test_check_results_are_stored_per_url(self):
        doc = common.to_plain(common.run_checker(CHECKER, self.sb))
        conn = gdb.connect(self.sb.db_path)
        try:
            kinds = dict(conn.execute("SELECT kind, COUNT(*) FROM eco_check GROUP BY kind").fetchall())
            down = conn.execute("SELECT * FROM eco_check WHERE kind = 'service' AND url_key = ?",
                                ("https://down.example.org",)).fetchone()
            node = conn.execute("SELECT * FROM eco_check WHERE kind = 'node' AND url_key = ?",
                                ("https://api.example.com",)).fetchone()
            hourly = conn.execute("SELECT checks, fails FROM eco_check_hourly WHERE kind = 'service'"
                                  " AND url_key = ?", ("https://down.example.org",)).fetchone()
        finally:
            conn.close()
        n_nodes = sum(len(v) for v in doc["external_nodes"].values())
        n_seeds = sum(len(v) for v in doc["dns_seeds"].values())
        self.assertEqual(kinds, {"service": len(doc["services"]), "node": n_nodes, "seed": n_seeds})
        self.assertEqual((down["ok"], down["status_code"], down["consecutive_fail"]), (0, 503, 1))
        page_row = next(s for s in doc["services"] if s["url"] == "https://down.example.org/")
        # The stored row is the page row without what render derives at build time.
        derived = {"state", "checked_ts", "uptime_7d", "uptime_30d"}
        self.assertEqual(json.loads(down["result_json"]),
                         {k: v for k, v in page_row.items() if k not in derived})
        self.assertEqual((node["net"], node["ok"], node["last_ok_ts"]), ("mainnet", 1, common.T_NOW))
        self.assertEqual(tuple(hourly), (1, 1))

    def test_second_run_writes_the_same_page(self):
        first = common.to_plain(common.canonical(common.run_checker(CHECKER, self.sb)))
        self.assertFalse(os.path.exists(os.path.join(self.sb.data, "community_nodes.json")))
        second = common.to_plain(common.canonical(common.run_checker(CHECKER, self.sb)))
        # The first run removed dying.example.net (fail_count reached the
        # threshold); apart from that the page is unchanged.
        first["external_nodes"]["mainnet"] = [
            n for n in first["external_nodes"]["mainnet"] if n["host"] != "dying.example.net"]
        self.assertEqual(first, second)

    def test_matches_original_checker_from_git(self):
        git = shutil.which("git")
        if not git:
            self.skipTest("git not available")
        res = subprocess.run(
            [git, "-C", common.LIB_DIR, "show",
             f"{ORIGINAL_REV}:scripts/lib/06_ecosystem_checker.py"],
            capture_output=True)
        if res.returncode != 0:
            self.skipTest(f"original checker {ORIGINAL_REV} not in this checkout")
        orig = self.sb.path("orig_checker.py")
        with open(orig, "wb") as f:
            f.write(res.stdout)
        other = common.Sandbox()
        try:
            before = common.canonical(common.run_checker(orig, other))
            with open(os.path.join(other.data, "community_nodes.json"), encoding="utf-8") as f:
                comm = json.load(f)
        finally:
            other.close()
        golden = _load_golden()
        self.assertEqual(common.diff_apart_from_added(golden, before), [],
                         "golden_ecosystem.json is stale: regenerate it from the original")
        after = common.canonical(common.run_checker(CHECKER, self.sb))
        problems = common.diff_apart_from_added(before, after)
        self.assertEqual(problems, [], "\n".join(problems[:20]))
        self.assertEqual(
            _community_state(self.sb.db_path),
            sorted([net, n["url"], n.get("fail_count", 0)] for net in comm for n in comm[net]))


if __name__ == "__main__":
    unittest.main()
