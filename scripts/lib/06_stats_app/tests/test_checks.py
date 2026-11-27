"""gstats.checks without a network: the parsing and comparison rules of each
detector, the guarded community-node probe, node sync, and the repository
activity date. Every network entry point is mocked."""

import contextlib
import io
import json
import unittest
import urllib.error
import urllib.request
from unittest import mock

from tests import common

from gstats import checks
from gstats.checks import domain, http, node

DAY = 86400
NOW = common.T_NOW


class _Resp:
    def __init__(self, body=b"", status=200, url="https://x.example/", ctype="text/html"):
        self.body, self.status, self._url = body, status, url
        self.headers = {"Content-Type": ctype}
        self.read_sizes = []

    def read(self, n=-1):
        # A stream: each read takes the next bytes, the end gives b"".
        self.read_sizes.append(n)
        pos = getattr(self, "_pos", 0)
        end = len(self.body) if n is None or n < 0 else pos + n
        self._pos = min(end, len(self.body))
        return self.body[pos:self._pos]

    def geturl(self):
        return self._url

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class SiteDetectorTest(unittest.TestCase):

    def test_site_domain_keeps_the_owner_label(self):
        self.assertEqual(http.site_domain("www.Example.org"), "example.org")
        self.assertEqual(http.site_domain("example.org."), "example.org")
        self.assertEqual(http.site_domain("shop.example.co.uk"), "example.co.uk")
        self.assertEqual(http.site_domain("alice.github.io"), "alice.github.io")
        self.assertNotEqual(http.site_domain("alice.github.io"), http.site_domain("bob.github.io"))

    def test_title_case_spacing_and_entities_do_not_matter(self):
        a = http.extract_title(b"<html><head><title>  Grin   Explorer </title>")
        b = http.extract_title(b"<TITLE>grin explorer</TITLE>")
        c = http.extract_title(b"<title>Grin&nbsp;Explorer</title>")
        self.assertEqual(a, "grin explorer")
        self.assertEqual(a, b)
        self.assertEqual(http.normalise_title(c), "grin explorer")
        self.assertIsNone(http.extract_title(b"<html>no title</html>"))

    def test_only_a_title_with_no_shared_word_is_unrelated(self):
        self.assertFalse(http.titles_unrelated("grin explorer", "grin explorer | home"))
        self.assertFalse(http.titles_unrelated("grin explorer", "grin explorer"))
        self.assertFalse(http.titles_unrelated(None, "anything"))
        self.assertTrue(http.titles_unrelated("grin explorer", "best casino bonus 2027"))

    def test_titles_in_other_scripts_compare_by_letter(self):
        # A CJK title has no Latin word of three letters: a small edit is not a new site.
        self.assertFalse(http.titles_unrelated("芝麻开门", "芝麻开门 首页"))
        self.assertTrue(http.titles_unrelated("芝麻开门", "best casino bonus"))
        # Nothing comparable on one side: never called unrelated.
        self.assertFalse(http.titles_unrelated("mw", "grin wallet"))

    def test_issuer_family_ignores_legal_form_words(self):
        self.assertEqual(http.issuer_family("Google Trust Services LLC"),
                         http.issuer_family("Google Trust Services"))
        self.assertEqual(http.issuer_family("Let's Encrypt"), "lets encrypt")
        self.assertNotEqual(http.issuer_family("Let's Encrypt"),
                            http.issuer_family("Google Trust Services"))
        self.assertIsNone(http.issuer_family(None))

    def test_parked_markers(self):
        self.assertTrue(http.is_parked("<h1>This domain is for sale!</h1>", "example.org"))
        self.assertTrue(http.is_parked("<script src='//sedoparking.com/x.js'>", "example.org"))
        self.assertTrue(http.is_parked("", "www.hugedomains.com"))
        self.assertFalse(http.is_parked("<h1>Grin explorer: blocks for sale? no</h1>", "example.org"))

    def test_site_probe_reads_title_parking_and_final_host(self):
        body = b"<html><title>Buy this domain</title>This domain is for sale</html>"
        resp = _Resp(body, url="https://www.example.org/landing")
        with mock.patch("urllib.request.OpenerDirector.open", return_value=resp):
            p = http.site_probe("https://example.org/")
        self.assertEqual((p["ok"], p["status_code"], p["final_url"]),
                         (True, 200, "https://www.example.org/landing"))
        self.assertEqual((p["title"], p["parked"]), ("buy this domain", True))
        self.assertLessEqual(sum(resp.read_sizes), http.BODY_READ_MAX + 1 + 16384)

    def test_for_sale_phrase_on_a_large_page_counts_only_in_its_title(self):
        # A forum front page quoting a thread "this domain is for sale" is not parked.
        big = (b"<html><title>Grin Forum</title><body>"
               + b"<a>This domain is for sale, thread</a>" + b"x" * http.BODY_READ_MAX)
        with mock.patch("urllib.request.OpenerDirector.open", return_value=_Resp(big)):
            p = http.site_probe("https://forum.example.org/")
        self.assertEqual((p["title"], p["parked"]), ("grin forum", False))
        big_parked = b"<title>This domain is for sale</title>" + b"x" * http.BODY_READ_MAX
        with mock.patch("urllib.request.OpenerDirector.open", return_value=_Resp(big_parked)):
            self.assertTrue(http.site_probe("https://example.org/")["parked"])

    def test_a_trickling_page_is_given_up_at_the_budget(self):
        resp = _Resp(b"<title>slow</title>" + b"x" * 100)
        clock = iter(range(0, 1000, 15))  # every look at the clock is 15 s later
        with mock.patch("urllib.request.OpenerDirector.open", return_value=resp), \
             mock.patch.object(http.time, "monotonic", side_effect=lambda: next(clock)):
            p = http.site_probe("https://example.org/")
        self.assertTrue(p["ok"])
        self.assertLessEqual(len(resp.read_sizes), 2)
        self.assertIsNot(p["parked"], True)

    def test_a_redirect_to_a_private_address_is_refused_and_reported(self):
        guard = http.PublicRedirects()
        req = urllib.request.Request("https://listed.example.org/")
        with mock.patch("socket.getaddrinfo",
                        return_value=[(2, 1, 6, "", ("127.0.0.1", 80))]):
            self.assertIsNone(guard.redirect_request(
                req, None, 302, "Found", {}, "http://internal.example.org:5061/admin/"))
        self.assertEqual(guard.refused, "http://internal.example.org:5061/admin/")
        with mock.patch("socket.getaddrinfo",
                        return_value=[(2, 1, 6, "", ("93.184.215.14", 443))]):
            self.assertIsNotNone(http.PublicRedirects().redirect_request(
                req, None, 302, "Found", {}, "https://www.example.org/"))
        # site_probe reports the refused target as where the site went, so the
        # ownership check sees a redirect to another domain.
        refused = http.PublicRedirects()
        refused.refused = "http://169.254.169.254/latest/"
        err = urllib.error.HTTPError("https://listed.example.org/", 302, "Found", {}, None)
        opener = mock.Mock()
        opener.open.side_effect = err
        with mock.patch.object(http, "_opener", return_value=(opener, refused)):
            p = http.site_probe("https://listed.example.org/")
        self.assertEqual((p["ok"], p["status_code"], p["final_url"]),
                         (True, 302, "http://169.254.169.254/latest/"))

    def test_site_probe_status_rules_are_unchanged(self):
        err = urllib.error.HTTPError("https://example.org/", 404, "nf", {}, None)
        with mock.patch("urllib.request.OpenerDirector.open", side_effect=err):
            self.assertEqual(http.site_probe("https://example.org/")["ok"], True)
        err = urllib.error.HTTPError("https://example.org/", 503, "x", {}, None)
        with mock.patch("urllib.request.OpenerDirector.open", side_effect=err):
            p = http.site_probe("https://example.org/")
        self.assertEqual((p["ok"], p["status_code"], p["title"]), (False, 503, None))
        with mock.patch("urllib.request.OpenerDirector.open", side_effect=OSError("refused")):
            self.assertFalse(http.site_probe("https://example.org/")["ok"])

    def test_non_html_is_not_read(self):
        resp = _Resp(b"{}", ctype="application/json")
        with mock.patch("urllib.request.OpenerDirector.open", return_value=resp):
            p = http.site_probe("https://example.org/")
        self.assertEqual((p["title"], p["parked"], resp.read_sizes), (None, None, []))


class RepoActivityTest(unittest.TestCase):

    def _github(self, answers):
        def fake(url, headers, timeout=10):
            for part, value in answers.items():
                if part in url:
                    if isinstance(value, Exception):
                        raise value
                    return value
            raise AssertionError(url)
        with mock.patch.object(http, "_get_json", side_effect=fake):
            return http.check_github("https://github.com/o/r", now=NOW)

    def test_recent_release_needs_no_commit_lookup(self):
        ok, _c, _ms, extra = self._github({"releases/latest": {"tag_name": "v1", "published_at":
                                                               "2026-10-01T00:00:00Z"}})
        self.assertTrue(ok)
        self.assertEqual(extra["activity_date"], "2026-10-01")

    def test_old_release_with_recent_commits_is_active(self):
        ok, _c, _ms, extra = self._github({
            "releases/latest": {"tag_name": "v1", "published_at": "2023-01-01T00:00:00Z"},
            "commits": [{"sha": "abcdef123", "commit": {"committer": {"date": "2026-11-01T00:00Z"}}}]})
        self.assertEqual((extra["git_date"], extra["activity_date"]), ("2023-01-01", "2026-11-01"))

    def test_old_release_with_a_failed_commit_lookup_is_unknown_not_old(self):
        # A rate limit on the second call must not turn an old release into
        # "no release or commit for over 12 months".
        limited = urllib.error.HTTPError("u", 403, "rate limited", {}, None)
        ok, _c, _ms, extra = self._github({
            "releases/latest": {"tag_name": "v1", "published_at": "2023-01-01T00:00:00Z"},
            "commits": limited})
        self.assertTrue(ok)
        self.assertEqual(extra["git_date"], "2023-01-01")
        self.assertIn("activity_date", extra)
        self.assertIsNone(extra["activity_date"])

    def test_no_release_falls_back_to_the_last_commit(self):
        nf = urllib.error.HTTPError("u", 404, "nf", {}, None)
        ok, _c, _ms, extra = self._github({
            "releases/latest": nf,
            "commits": [{"sha": "abcdef123", "commit": {"committer": {"date": "2024-05-05T00:00Z"}}}]})
        self.assertEqual((extra["git_kind"], extra["git_tag"], extra["activity_date"]),
                         ("commit", "abcdef1", "2024-05-05"))


class DomainTest(unittest.TestCase):

    def test_expired_only_from_a_live_answer_about_its_own_time(self):
        live = {"source": "rdap", "expiry_ts": NOW - DAY, "live_ts": NOW}
        self.assertTrue(domain.expired_live(live))
        self.assertTrue(domain.expired_live(dict(live, source="whois")))
        self.assertFalse(domain.expired_live(dict(live, source="manual")))
        # Cached when it was still in the future, never refreshed since.
        self.assertFalse(domain.expired_live(dict(live, live_ts=NOW - 2 * DAY)))
        self.assertFalse(domain.expired_live(dict(live, expiry_ts=NOW + DAY)))
        self.assertFalse(domain.expired_live(dict(live, live_ts=None)))

    def test_refresh_tags_each_source(self):
        sb = common.Sandbox(with_legacy=False).env()
        from gstats import db as gdb
        conn = gdb.connect()
        try:
            checks.init_legacy_tables(conn)
            manual = {"hand.mw": {"expiry_ts": NOW + 50 * DAY, "registered_ts": None}}
            rdap = {"live.org": (NOW + 9 * DAY, None, None)}
            with mock.patch.object(domain, "fetch_rdap_expiry",
                                   side_effect=lambda r: rdap.get(r, (None, None, "404"))), \
                 mock.patch.object(domain, "fetch_whois_expiry_raw",
                                   side_effect=lambda r: (NOW + 7 * DAY, None) if r == "who.is"
                                   else (None, "none")), \
                 mock.patch("time.sleep"), contextlib.redirect_stdout(io.StringIO()):
                domain.refresh(conn, ["live.org", "who.is", "hand.mw", "none.net"], manual, now=NOW)
            got = {r[0]: (r[1], r[2]) for r in conn.execute(
                "SELECT host, source, live_ts FROM dns_seed_whois")}
            self.assertEqual(got, {"live.org": ("rdap", NOW), "who.is": ("whois", NOW),
                                   "hand.mw": ("manual", None), "none.net": (None, None)})
            info = domain.lookup(conn, "hand.mw", manual, NOW)
            self.assertEqual((info["source"], info["expiry_ts"]), ("manual", NOW + 50 * DAY))
        finally:
            conn.close()
            sb.close()

    def test_a_passed_manual_date_is_dropped(self):
        manual = {"old.mw": {"expiry_ts": NOW - DAY, "registered_ts": 5}}
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(domain.manual_fallback(manual, "old.mw", NOW), (None, 5))


class GuardedNodeProbeTest(unittest.TestCase):
    """A submitted node is probed under the add-node rules."""

    def _resolve(self, ip):
        return lambda *a, **k: [(2, 1, 6, "", (ip, 443))]

    def test_private_resolution_is_refused_before_any_connection(self):
        for ip in ("127.0.0.1", "10.1.2.3", "169.254.169.254", "::1"):
            with mock.patch("socket.getaddrinfo", self._resolve(ip)), \
                 mock.patch.object(checks.NO_REDIRECT_OPENER, "open") as op, \
                 contextlib.redirect_stderr(io.StringIO()):
                self.assertFalse(node.health("https://n.example/", guarded=True)[0], ip)
                self.assertIsNone(node.tip_height("https://n.example/", guarded=True), ip)
            op.assert_not_called()

    def test_redirects_are_answered_not_followed(self):
        redirect = urllib.error.HTTPError("https://n.example/", 302, "Found", {}, None)
        with mock.patch("socket.getaddrinfo", self._resolve("93.184.216.34")), \
             mock.patch.object(checks.NO_REDIRECT_OPENER, "open", side_effect=redirect) as op, \
             contextlib.redirect_stderr(io.StringIO()):
            ok, code, _ms = node.health("https://n.example/", guarded=True)
            self.assertIsNone(node.tip_height("https://n.example/", guarded=True))
        self.assertEqual((ok, code), (True, 302))  # it answered; the target was not fetched
        self.assertEqual(op.call_count, 2)

    def test_answer_size_is_capped_and_height_kept_integer_only(self):
        resp = _Resp(json.dumps({"result": {"Ok": {"height": 3_100_000}}}).encode())
        with mock.patch("socket.getaddrinfo", self._resolve("93.184.216.34")), \
             mock.patch.object(checks.NO_REDIRECT_OPENER, "open", return_value=resp):
            self.assertEqual(node.tip_height("https://n.example/", guarded=True), 3_100_000)
        self.assertEqual(resp.read_sizes, [checks.PUBLIC_READ_MAX])
        evil = _Resp(json.dumps({"result": {"Ok": {"height": "<img>"}}}).encode())
        with mock.patch("socket.getaddrinfo", self._resolve("93.184.216.34")), \
             mock.patch.object(checks.NO_REDIRECT_OPENER, "open", return_value=evil):
            self.assertIsNone(node.tip_height("https://n.example/", guarded=True))

    def test_curated_nodes_keep_the_plain_opener(self):
        with mock.patch.object(checks.NO_REDIRECT_OPENER, "open") as guarded_open, \
             mock.patch("urllib.request.OpenerDirector.open", return_value=_Resp(b"")), \
             mock.patch("socket.getaddrinfo") as resolve:
            self.assertTrue(node.health("https://api.example.com/")[0])
        guarded_open.assert_not_called()
        resolve.assert_not_called()


class NodeSyncTest(unittest.TestCase):

    def rows(self, *specs):
        return [dict({"ok": True, "tip_height": h}, **kw) for h, kw in specs]

    def test_thresholds(self):
        rows = node.annotate_sync(self.rows(
            (1000, {}), (1000, {}), (995, {}), (989, {}), (940, {}), (939, {})))
        got = [(r["blocks_behind"], r["sync"]) for r in rows]
        self.assertEqual(got, [(0, "synced"), (0, "synced"), (5, "synced"), (11, "behind"),
                               (60, "behind"), (61, "stuck")])

    def test_down_or_heightless_rows_have_no_lag(self):
        rows = node.annotate_sync(self.rows((1000, {}), (998, {}), (None, {}),
                                            (900, {"ok": False})))
        self.assertEqual([r["sync"] for r in rows], ["synced", "synced", None, None])

    def test_one_far_ahead_unverified_node_cannot_set_the_tip(self):
        rows = node.annotate_sync(self.rows(
            (1000, {}), (999, {}), (10 ** 9, {"community": True}),
            (998, {"community": True})))
        self.assertEqual([r["blocks_behind"] for r in rows], [0, 1, 0, 2])
        # With only community nodes healthy, an uncorroborated outlier is skipped too.
        rows = node.annotate_sync(self.rows(
            (10 ** 9, {"community": True}), (1000, {"community": True}),
            (990, {"community": True})))
        self.assertEqual([r["sync"] for r in rows], ["synced", "synced", "synced"])
        self.assertEqual(rows[2]["blocks_behind"], 10)

    def test_a_single_healthy_node_gets_no_sync_label(self):
        # Measured against itself it would always read "synced": nothing was observed.
        rows = node.annotate_sync(self.rows((1234, {})))
        self.assertEqual((rows[0]["blocks_behind"], rows[0]["sync"]), (None, None))

    def test_one_lying_node_cannot_mark_an_honest_one_stuck(self):
        rows = node.annotate_sync(self.rows(
            (10 ** 9, {"community": True}), (1000, {"community": True})))
        self.assertEqual([r["sync"] for r in rows], [None, None])

    def test_an_unbacked_trusted_tip_never_calls_a_stuck_node_synced(self):
        # The only curated node is 500 blocks behind three community nodes: its
        # height is backed by nobody, so no node is labelled at all.
        rows = node.annotate_sync(self.rows(
            (500, {}), (1000, {"community": True}), (1000, {"community": True}),
            (1001, {"community": True})))
        self.assertEqual([r["sync"] for r in rows], [None, None, None, None])
        self.assertNotIn("synced", [r["sync"] for r in rows])


if __name__ == "__main__":
    unittest.main()
