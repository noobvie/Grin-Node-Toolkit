"""The public pages against their Content-Security-Policy (gstats.pagecsp).

The admin shares the public pages' origin, so the pages run under a policy with
no inline script. These tests parse the real pages (and the shared header that
nginx splices in) and fail on anything the browser would refuse: an inline
<script>, an inline event handler, a javascript: URL, or a script source the
policy does not list. They run with and without the Google tag, after the same
injection the installer performs, and on deploy_tools' installer commands.
"""

import io
import os
import re
import shutil
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

from tests import common

import deploy_tools
from gstats import pagecsp

STATS_WEB = os.path.normpath(os.path.join(common.LIB_DIR, "..", "..", "web", "06_stats_map",
                                          "stats"))
GA = "G-VD8489MMYW"
# Downloaded into the web root at install time (06_global_grin_health.sh), not in git.
INSTALLED_LIBS = {"chart.min.js", "chartjs-adapter-date-fns.bundle.min.js", "leaflet.min.js"}
# The Google tag the installer wrote before the pages had a CSP (one line).
OLD_INLINE_TAG = (pagecsp.GA_MARK + '<script async src="https://www.googletagmanager.com/gtag/js'
                  '?id=G-OLD123"></script><script>window.dataLayer=window.dataLayer||[];'
                  "function gtag(){dataLayer.push(arguments);}gtag('js',new Date());"
                  "gtag('config','G-OLD123');</script>")


def page(name):
    with open(os.path.join(STATS_WEB, name), encoding="utf-8") as f:
        return f.read()


class PolicyTest(unittest.TestCase):

    def test_no_unsafe_script_sources(self):
        for ga in ("", GA):
            sources = pagecsp.script_sources(pagecsp.policy(ga))
            self.assertEqual(sources[0], "'self'")
            for bad in ("'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", "*", "data:",
                        "https:", "http:"):
                self.assertNotIn(bad, sources, ga)

    def test_google_hosts_only_when_a_tag_is_configured(self):
        self.assertNotIn("google", pagecsp.policy(""))
        with_ga = pagecsp.policy(GA)
        self.assertIn("https://*.googletagmanager.com", pagecsp.script_sources(with_ga))
        self.assertIn("connect-src 'self' https://*.google-analytics.com", with_ga)

    def test_policy_fits_one_nginx_double_quoted_string(self):
        for ga in ("", GA):
            p = pagecsp.policy(ga)
            self.assertNotIn('"', p)
            self.assertNotIn("\n", p)
            self.assertIn("object-src 'none'", p)
            self.assertIn("frame-ancestors 'self'", p)

    def test_bad_measurement_ids_are_refused(self):
        for bad in ('G-1"><script>alert(1)</script>', "UA-1234-1", "G-", "g-abc123",
                    "G-ABC 123", "G-" + "A" * 40):
            with self.assertRaises(pagecsp.BadGaId, msg=bad):
                pagecsp.ga_snippet(bad)
            with self.assertRaises(pagecsp.BadGaId, msg=bad):
                pagecsp.policy(bad)


class PagesFitThePolicyTest(unittest.TestCase):

    def test_every_page_and_the_header_fit_the_policy(self):
        for ga in ("", GA):
            csp = pagecsp.policy(ga)
            for name in pagecsp.PAGES + (pagecsp.HEADER,):
                with self.subTest(page=name, ga=ga):
                    self.assertEqual(pagecsp.audit(page(name), csp), [])

    def test_pages_with_the_google_tag_fit_the_policy_with_ga(self):
        for name in pagecsp.PAGES:
            html = pagecsp.apply_analytics(page(name), GA)
            self.assertEqual(pagecsp.audit(html, pagecsp.policy(GA)), [], name)
            # The same page under the policy without GA would lose the tag: the
            # audit sees it, which is why the installer writes both together.
            self.assertTrue(pagecsp.audit(html, pagecsp.policy("")), name)

    def test_every_page_script_is_a_file_that_ships(self):
        for name in pagecsp.PAGES + (pagecsp.HEADER,):
            for src in re.findall(r'<script[^>]*\bsrc="([^"]+)"', page(name)):
                with self.subTest(page=name, src=src):
                    if src in INSTALLED_LIBS:
                        continue
                    self.assertFalse(src.startswith(("http:", "https:", "//")), src)
                    self.assertTrue(os.path.isfile(os.path.join(STATS_WEB, src.lstrip("/"))), src)
        self.assertTrue(os.path.isfile(os.path.join(STATS_WEB, "js", "ga.js")))

    def test_the_header_is_spliced_into_every_page(self):
        for name in pagecsp.PAGES:
            self.assertIn('<!--#include virtual="/_header.html"-->', page(name))


class AuditCatchesTest(unittest.TestCase):

    def check(self, html, needle):
        problems = pagecsp.audit(html, pagecsp.policy(""))
        self.assertTrue(any(needle in p for p in problems), problems)

    def test_inline_script(self):
        self.check("<p>x</p>\n<script>alert(1)</script>", "inline <script>")
        self.check('<script type="module">alert(1)</script>', "inline <script>")
        self.check('<script type="text/javascript">alert(1)</script>', "inline <script>")

    def test_inline_handlers_and_javascript_urls(self):
        self.check('<img src="a.png" onerror="alert(1)">', "inline handler onerror")
        self.check('<button ONCLICK="x()">b</button>', "inline handler onclick")
        self.check('<a href=" javascript:alert(1)">a</a>', "javascript: URL")

    def test_foreign_and_plain_http_script_sources(self):
        self.check('<script src="https://cdn.example.net/x.js"></script>', "not allowed")
        self.check('<script src="//cdn.example.net/x.js"></script>', "not allowed")
        self.check('<script src="http://www.googletagmanager.com/gtag/js"></script>', "not allowed")

    def test_data_blocks_and_empty_inline_tags_are_fine(self):
        ok = ('<script type="application/ld+json">{"@type": "WebSite"}</script>'
              '<script src="js/a.js"></script><script src="/js/b.js" defer></script>')
        self.assertEqual(pagecsp.audit(ok, pagecsp.policy("")), [])


class AnalyticsTest(unittest.TestCase):

    def test_insert_is_idempotent_and_switches_and_removes(self):
        base = page("stats.html")
        one = pagecsp.apply_analytics(base, GA)
        self.assertEqual(one.count(pagecsp.GA_MARK), 1)
        self.assertIn(f'<script src="js/ga.js" data-ga-id="{GA}"></script>', one)
        self.assertEqual(pagecsp.apply_analytics(one, GA), one)
        other = pagecsp.apply_analytics(one, "G-OTHER12345")
        self.assertEqual(other.count(pagecsp.GA_MARK), 1)
        self.assertNotIn(GA, other)
        self.assertEqual(pagecsp.apply_analytics(other, ""), base)

    def test_the_old_inline_tag_is_replaced(self):
        old = page("index.html").replace("</head>", OLD_INLINE_TAG + "\n</head>", 1)
        self.assertTrue(pagecsp.audit(old, pagecsp.policy(GA)))
        new = pagecsp.apply_analytics(old, GA)
        self.assertNotIn("G-OLD123", new)
        self.assertEqual(pagecsp.audit(new, pagecsp.policy(GA)), [])
        self.assertEqual(pagecsp.apply_analytics(old, ""), page("index.html"))


class DeployToolsTest(unittest.TestCase):
    """The commands 06_lib_stats_admin.sh runs on the deployed web root."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        for name in pagecsp.PAGES + (pagecsp.HEADER,):
            shutil.copy(os.path.join(STATS_WEB, name), self.tmp)

    def tearDown(self):
        shutil.rmtree(self.tmp)

    def run_tool(self, *argv):
        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            code = deploy_tools.main(list(argv))
        return code, out.getvalue()

    def test_analytics_then_check_passes_with_the_matching_policy(self):
        self.assertEqual(self.run_tool("analytics", "--www", self.tmp, "--ga", GA)[0], 0)
        self.assertEqual(self.run_tool("check", "--www", self.tmp, "--ga", GA), (0, ""))
        code, out = self.run_tool("check", "--www", self.tmp)
        self.assertEqual(code, 1)
        self.assertIn("script src not allowed", out)
        self.assertEqual(self.run_tool("analytics", "--www", self.tmp)[0], 0)
        self.assertEqual(self.run_tool("check", "--www", self.tmp), (0, ""))

    def test_check_flags_a_page_edited_by_hand(self):
        path = os.path.join(self.tmp, "ecosystem.html")
        with open(path, "a", encoding="utf-8") as f:
            f.write("<script>alert(1)</script>\n")
        code, out = self.run_tool("check", "--www", self.tmp)
        self.assertEqual(code, 1)
        self.assertIn("ecosystem.html", out)

    def test_csp_snippet_is_one_add_header_line(self):
        out = os.path.join(self.tmp, "snip.conf")
        for ga, report_only in (("", False), (GA, True)):
            self.assertEqual(self.run_tool("csp-snippet", "--out", out, "--ga", ga,
                                           *(["--report-only"] if report_only else []))[0], 0)
            with open(out, encoding="utf-8") as f:
                lines = [ln for ln in f.read().splitlines() if not ln.startswith("#")]
            header = "Content-Security-Policy" + ("-Report-Only" if report_only else "")
            self.assertEqual(lines, [f'add_header {header} "{pagecsp.policy(ga)}";'])

    def test_a_bad_id_changes_nothing(self):
        before = page("stats.html")
        self.assertEqual(self.run_tool("analytics", "--www", self.tmp, "--ga", "G-1\"x")[0], 2)
        with open(os.path.join(self.tmp, "stats.html"), encoding="utf-8") as f:
            self.assertEqual(f.read(), before)


if __name__ == "__main__":
    unittest.main()
