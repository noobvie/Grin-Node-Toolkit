"""What render derives from the stored checks: flap damping, uptime windows,
the unmaintained badge, node lag, and the "Updated" time that the page's
stale-data banner reads (and that a single-row re-check must not move). The
page side of the banner and of each new state runs under node."""

import contextlib
import io
import os
import shutil
import subprocess
import tempfile
import unittest

from tests import common
from tests.test_page_escaping import HARNESS, STATS_WEB

from gstats import check_results, db as gdb, render

NOW = common.T_NOW
H = 3600
SITE = "https://explorer.example.org/"
KEY = "https://explorer.example.org"


class Base(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        self._quiet = contextlib.redirect_stderr(io.StringIO())
        self._quiet.__enter__()
        self.conn = gdb.connect()

    def tearDown(self):
        self.conn.close()
        self._quiet.__exit__(None, None, None)
        self.sb.close()

    def run_check(self, ok, now, key=KEY, url=SITE, kind="service", result=None):
        res = dict({"ok": ok, "response_ms": 10 if ok else None}, **(result or {}))
        check_results.store_results(
            self.conn, [check_results.record(kind, key, url, ok, res)], now=now)

    def row(self, url=SITE, **kw):
        return next(s for s in render.build(self.conn, shipped_dir=self.sb.bin, **kw)["services"]
                    if s["url"] == url)


class FlapDampingTest(Base):

    def test_down_only_after_three_failures_in_a_row(self):
        self.run_check(True, NOW)
        states = []
        for i in range(1, 5):
            self.run_check(False, NOW + i * H)
            check_results.mark_full_run(self.conn, NOW + i * H)
            states.append(self.row()["state"])
        self.assertEqual(states, ["unstable", "unstable", "down", "down"])
        self.run_check(True, NOW + 5 * H)
        self.assertEqual(self.row()["state"], "up")

    def test_a_row_never_seen_up_is_down_at_once(self):
        self.run_check(False, NOW)
        self.assertEqual(self.row()["state"], "down")

    def test_unchecked_rows_are_pending_with_no_numbers(self):
        row = self.row()
        self.assertEqual((row["state"], row["checked_ts"], row["uptime_7d"]), ("pending", None, None))
        self.assertTrue(row["pending"])

    def test_raw_ok_is_kept_beside_the_state(self):
        self.run_check(True, NOW)
        self.run_check(False, NOW + H)
        row = self.row()
        self.assertEqual((row["ok"], row["state"]), (False, "unstable"))


class UptimeTest(Base):

    def test_windows(self):
        # 40 days of hourly checks: 1 failure in the last 7 days, 9 more before.
        start = NOW - 40 * 24 * H
        for i in range(40 * 24 + 1):
            t = start + i * H
            age = NOW - t
            fail = (age == 3 * H) or (7 * 24 * H < age <= 7 * 24 * H + 9 * H) \
                or age > 30 * 24 * H
            self.run_check(not fail, t)
        check_results.mark_full_run(self.conn, NOW)
        up = check_results.uptime(self.conn, NOW)[("service", KEY)]
        n7 = 7 * 24                       # hours strictly inside the 7-day window
        n30 = 30 * 24
        self.assertEqual(up, (round(100 * (n7 - 1) / n7, 1), round(100 * (n30 - 10) / n30, 1)))
        row = self.row()
        self.assertEqual((row["uptime_7d"], row["uptime_30d"]), up)

    def test_no_checks_no_figure_and_rows_are_pruned(self):
        self.run_check(True, NOW - 40 * 24 * H)
        self.run_check(True, NOW)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_check_hourly").fetchone()[0], 1)
        self.assertEqual(check_results.uptime(self.conn, NOW + 31 * 24 * H), {})

    def test_hostile_percentages_never_reach_the_page(self):
        self.assertIsNone(render._percent("99"))
        self.assertIsNone(render._percent(101))
        self.assertIsNone(render._percent(True))
        self.assertEqual(render._percent(99.94), 99.9)


class UnmaintainedTest(Base):

    def repo(self, git_date, activity_date=None, unknown_activity=False):
        url = "https://github.com/o/r"
        result = {"type": "github", "git_date": git_date, "git_kind": "release", "git_tag": "v1"}
        if activity_date:
            result["activity_date"] = activity_date
        if unknown_activity:
            result["activity_date"] = None
        self.run_check(True, NOW, key=url, url=url, result=result)
        check_results.mark_full_run(self.conn, NOW)
        return self.row(url=url)

    def test_threshold_is_twelve_months(self):
        # The 365-day line falls between these two dates for T_NOW.
        self.assertFalse(self.repo("2025-11-20")["unmaintained"])
        self.assertTrue(self.repo("2025-11-16")["unmaintained"])

    def test_recent_commits_keep_an_old_release_maintained(self):
        self.assertFalse(self.repo("2023-01-01", activity_date="2026-10-01")["unmaintained"])

    def test_an_old_release_with_unknown_commit_activity_gets_no_badge(self):
        row = self.repo("2023-01-01", unknown_activity=True)
        self.assertNotIn("unmaintained", row)
        self.assertNotIn("activity_date", row)

    def test_unreadable_dates_get_no_badge(self):
        row = self.repo("<img>", activity_date="soon")
        self.assertNotIn("unmaintained", row)
        self.assertNotIn("activity_date", row)


class UpdatedTimeTest(Base):

    def test_updated_is_the_last_full_run_not_a_later_recheck(self):
        self.run_check(True, NOW)
        check_results.mark_full_run(self.conn, NOW)
        self.run_check(True, NOW + 1800)  # a single-row re-check
        doc = render.build(self.conn, shipped_dir=self.sb.bin)
        self.assertEqual(doc["updated"], NOW)
        self.assertEqual(self.row()["checked_ts"], NOW + 1800)

    def test_before_the_first_recorded_run_the_newest_probe_stands_in(self):
        self.run_check(True, NOW - 60)
        self.assertEqual(render.build(self.conn, shipped_dir=self.sb.bin)["updated"], NOW - 60)


class NodeStateTest(Base):

    def test_a_node_far_behind_is_down_and_others_show_their_lag(self):
        rows = {"mainnet": [
            {"host": "a", "protocol": "https", "ok": True, "tip_height": 5000, "_key": "https://a"},
            {"host": "b", "protocol": "https", "ok": True, "tip_height": 4995, "_key": "https://b"},
            {"host": "c", "protocol": "https", "ok": True, "tip_height": 4980, "_key": "https://c"},
            {"host": "d", "protocol": "https", "ok": True, "tip_height": 4000, "_key": "https://d"}],
            "testnet": []}
        for r in rows["mainnet"]:
            self.run_check(True, NOW, key=r["_key"], url=r["_key"], kind="node")
        out = render.build(self.conn, shipped_dir=self.sb.bin, updated=NOW,
                           external_nodes=rows)["external_nodes"]["mainnet"]
        self.assertEqual([(n["blocks_behind"], n["sync"], n["state"]) for n in out],
                         [(0, "synced", "up"), (5, "synced", "up"), (20, "behind", "up"),
                          (1000, "stuck", "down")])
        self.assertTrue(all("_key" not in n for n in out))
        self.assertTrue(all(n["checked_ts"] == NOW for n in out))


PAGE_STATES = r"""
const out = [];
out.push(String(isStale(1000, 1000 + 7200)), String(isStale(1000, 1000 + 7201)),
         String(isStale(null, 99999)), String(isStale('1000', 99999)));
R.renderServices([
  { category: 'A', name: 'p', url: 'https://p.example/', ok: false, pending: true },
  { category: 'A', name: 'u', url: 'https://u.example/', ok: false, state: 'unstable',
    checked_ts: 1795000000, uptime_7d: 99.5, uptime_30d: 98 },
  { category: 'A', name: 'm', url: 'https://m.example/', ok: true, state: 'up',
    expiry_str: 'Jan 2030', expiry_days: 900, expiry_source: 'manual' },
  { category: 'Development progress', name: 'r', url: 'https://github.com/o/r', ok: true,
    state: 'up', type: 'github', git_tag: 'v1', git_kind: 'release', unmaintained: true }]);
R.renderExternalNodes({ mainnet: [
  { host: 'a', protocol: 'https', ok: true, state: 'up', tip_height: 10, blocks_behind: 0, sync: 'synced' },
  { host: 'b', protocol: 'https', ok: true, state: 'up', tip_height: 9, blocks_behind: 12, sync: 'behind' },
  { host: 'c', protocol: 'https', ok: true, state: 'down', tip_height: 1, blocks_behind: 61, sync: 'stuck' }],
  testnet: [] });
out.push(Object.values(els).map(e => e.innerHTML).join('\n'));
process.stdout.write(out.join('\n'));
"""


class PageStatesTest(unittest.TestCase):

    def test_banner_trigger_and_each_state_on_the_page(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not available")
        harness = HARNESS[:HARNESS.index("const evil")] + PAGE_STATES
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "states.js")
            with open(path, "w", encoding="utf-8") as f:
                f.write(harness)
            out = subprocess.run([node, path, os.path.join(STATS_WEB, "js", "ecosystem.js"), "x"],
                                 capture_output=True, text=True, timeout=60, check=True).stdout
        lines = out.split("\n")
        self.assertEqual(lines[:4], ["false", "true", "false", "false"])
        html = "\n".join(lines[4:])
        self.assertIn('class="status-pending"', html)        # not ✗ for a pending row
        self.assertIn('class="status-unstable"', html)
        self.assertIn("checked 18 Nov", html)
        self.assertIn(">99.5%<", html)
        self.assertIn("30 days", html)
        self.assertIn("(manual)", html)
        self.assertIn(">unmaintained<", html)
        self.assertIn('ext-node-height">10</span><span></span>', html)     # synced: no lag marker
        # ASCII-only matches: the harness output is decoded in the locale's code page.
        self.assertIn('"ext-node-behind" title="12 blocks behind the network tip">', html)
        self.assertIn('"ext-node-stuck" title="61 blocks behind the network tip">', html)
        self.assertIn(" outdated<", html)
        self.assertEqual(html.count('class="status-fail"'), 1)  # only the stuck node


if __name__ == "__main__":
    unittest.main()
