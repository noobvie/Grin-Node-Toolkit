"""Scheduled notices: validation, the window rules (server side in notices.json,
client side in js/notices.js), the admin routes (auth, CSRF, audit, undo) and the
rendered file. Pages must keep working when the file is missing."""

import json
import os
import shutil
import subprocess
import unittest

from tests import common
from tests.routes_base import NOW, RoutesBase
from tests.test_admin_server import Client

from gstats import notices

DAY = 86400
HOUR = 3600
STATS_WEB = os.path.normpath(os.path.join(common.LIB_DIR, "..", "..", "web", "06_stats_map",
                                          "stats"))


def fields(**over):
    base = {"pages": ["stats", "ecosystem"], "level": "info", "text": "Maintenance tonight",
            "start": NOW - HOUR, "end": NOW + HOUR}
    base.update(over)
    return base


class ValidateTest(unittest.TestCase):

    def v(self, **over):
        return notices.validate(fields(**over), NOW)

    def test_clean_values(self):
        c = self.v(pages=["ecosystem", "stats"], text="  a\n b\t c  ")
        self.assertEqual(c["pages"], ["stats", "ecosystem"])
        self.assertEqual(c["text"], "a b c")
        self.assertEqual((c["start_ts"], c["end_ts"]), (NOW - HOUR, NOW + HOUR))

    def test_utc_strings(self):
        c = self.v(start="2026-12-01 09:00", end="2026-12-02T10:30")
        self.assertEqual(c["start_ts"], 1796115600)
        self.assertEqual(c["end_ts"], 1796115600 + DAY + 90 * 60)

    def test_start_defaults_to_now_and_end_is_required(self):
        self.assertEqual(self.v(start="")["start_ts"], NOW)
        with self.assertRaises(notices.NoticeError):
            self.v(end="")
        with self.assertRaises(notices.NoticeError):
            self.v(end=None)

    def test_refusals(self):
        for bad in (dict(pages=[]), dict(pages=["admin"]), dict(pages="stats"),
                    dict(pages=[1]), dict(level="error"), dict(level=None), dict(text=""),
                    dict(text="   "), dict(text=5), dict(text="x" * 301),
                    dict(end=NOW - 2 * HOUR), dict(end=NOW - HOUR),
                    dict(end=NOW + 400 * DAY), dict(start="soon"), dict(end="2026-13-45 99:99"),
                    dict(end=True), dict(end=1.5), dict(text="a\x07b"), dict(text="a\x00b"),
                    # Outside SQLite's integer range: was a 500 from the save route.
                    dict(start=2 ** 70, end=2 ** 70 + 60), dict(start=-5, end=60)):
            with self.assertRaises(notices.NoticeError, msg=bad):
                self.v(**bad)

    def test_markup_is_kept_as_plain_text(self):
        evil = "<script>alert(1)</script> & <b>x</b>"
        self.assertEqual(self.v(text=evil)["text"], evil)  # escaped by the page, never parsed


class WindowTest(RoutesBase):
    """notices.json holds only notices that are active now or about to start."""

    def add(self, start, end, text="n", pages=("stats",), level="info"):
        return notices.create(self.conn, fields(start=start, end=end, text=text,
                                                pages=list(pages), level=level),
                              "admin:t", now=NOW - 10 * DAY)

    def texts(self, now=NOW):
        return [n["text"] for n in notices.document(self.conn, now=now)["notices"]]

    def test_only_the_active_and_imminent_are_rendered(self):
        self.add(NOW - HOUR, NOW + HOUR, "active")
        self.add(NOW - 3 * DAY, NOW - DAY, "expired")
        self.add(NOW + HOUR, NOW + DAY, "soon")
        self.add(NOW + 3 * HOUR, NOW + DAY, "later")
        self.add(NOW - HOUR, NOW, "ends exactly now")
        self.assertEqual(self.texts(), ["active", "soon"])

    def test_the_edges_of_the_window(self):
        self.add(NOW, NOW + HOUR, "w")
        self.assertEqual(self.texts(NOW - 2 * HOUR - 1), [])
        self.assertEqual(self.texts(NOW - 2 * HOUR), ["w"])
        self.assertEqual(self.texts(NOW + HOUR - 1), ["w"])
        self.assertEqual(self.texts(NOW + HOUR), [])

    def test_the_document_has_no_author_or_private_fields(self):
        self.add(NOW - HOUR, NOW + HOUR)
        n = notices.document(self.conn, now=NOW)["notices"][0]
        self.assertEqual(set(n), {"id", "pages", "level", "text", "start_ts", "end_ts"})

    def test_status_labels(self):
        self.add(NOW - HOUR, NOW + HOUR, "a")
        self.add(NOW + HOUR, NOW + DAY, "s")
        self.add(NOW - 2 * HOUR, NOW - HOUR, "e")
        got = {r["text"]: r["status"] for r in notices.list_all(self.conn, NOW)}
        self.assertEqual(got, {"a": "active", "s": "scheduled", "e": "expired"})

    def test_a_row_with_unknown_pages_is_not_published(self):
        self.add(NOW - HOUR, NOW + HOUR, "x")
        self.conn.execute("UPDATE eco_notice SET page = 'nowhere'")
        self.assertEqual(self.texts(), [])

    def test_row_cap(self):
        for i in range(notices.MAX_ROWS):
            self.add(NOW - HOUR, NOW + HOUR, f"n{i}")
        with self.assertRaises(notices.NoticeError):
            self.add(NOW - HOUR, NOW + HOUR, "one too many")


class RouteTest(RoutesBase):

    def www_doc(self):
        with open(os.path.join(self.sb.www, "notices.json"), encoding="utf-8") as f:
            return json.load(f)

    def save(self, **over):
        return self.post("notices/save", fields(**over))

    def test_every_route_needs_a_session_and_csrf(self):
        anon = Client(self.base)
        anon.request("GET", "/admin/")
        self.assertEqual(anon.request("GET", "/admin/api/notices")[0], 401)
        for path in ("save", "delete"):
            self.assertEqual(anon.post("/admin/api/notices/" + path, {"id": 1})[0], 401, path)
        status, _h, body = self.c.post("/admin/api/notices/save", fields(), csrf=None)
        self.assertEqual((status, body.get("csrf")), (403, True))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_notice").fetchone()[0], 0)

    def test_create_renders_and_audits(self):
        status, body = self.save()
        self.assertEqual(status, 200, body)
        self.assertTrue(body["rendered"])
        self.assertEqual([n["text"] for n in self.www_doc()["notices"]], ["Maintenance tonight"])
        rows = self.audit_rows("notice.add")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["target"], f"eco_notice:{body['id']}")
        self.assertEqual(rows[0]["actor"], "admin:admin")
        self.assertIsNone(rows[0]["before_json"])

    def test_a_notice_outside_its_window_is_not_rendered(self):
        self.assertEqual(self.save(start=NOW - 3 * DAY, end=NOW - DAY)[0], 200)
        self.save(start=NOW + 2 * DAY, end=NOW + 3 * DAY, text="far future")
        self.assertEqual(self.www_doc()["notices"], [])
        _s, listing = self.get("notices")
        self.assertEqual(sorted(r["status"] for r in listing["rows"]), ["expired", "scheduled"])

    def test_edit_and_delete_are_audited_and_rendered(self):
        nid = self.ok("notices/save", fields())["id"]
        self.ok("notices/save", dict(fields(text="Changed", level="warn"), id=nid))
        doc = self.www_doc()["notices"]
        self.assertEqual((doc[0]["text"], doc[0]["level"]), ("Changed", "warn"))
        edit = self.audit_rows("notice.edit")[0]
        self.assertEqual(json.loads(edit["before_json"])["text"], "Maintenance tonight")
        self.ok("notices/delete", {"id": nid})
        self.assertEqual(self.www_doc()["notices"], [])
        self.assertEqual(len(self.audit_rows("notice.delete")), 1)

    def test_delete_can_be_undone_from_the_audit_screen(self):
        nid = self.ok("notices/save", fields())["id"]
        self.ok("notices/delete", {"id": nid})
        row = self.audit_rows("notice.delete")[0]
        self.ok("audit/undo", {"id": row["id"]})
        self.assertEqual([n["text"] for n in self.www_doc()["notices"]], ["Maintenance tonight"])

    def test_bad_input_is_refused_and_changes_nothing(self):
        for patch in (dict(level="fatal"), dict(pages=["evil"]), dict(text=""), dict(end=""),
                      dict(end=NOW - 2 * HOUR)):
            status, body = self.save(**patch)
            self.assertEqual(status, 400, patch)
            self.assertFalse(body["ok"])
        self.assertEqual(self.post("notices/save", dict(fields(), id="abc"))[0], 400)
        self.assertEqual(self.post("notices/save", dict(fields(), id=999))[0], 400)
        self.assertEqual(self.post("notices/delete", {"id": 999})[0], 404)
        self.assertEqual(self.post("notices/delete", {})[0], 400)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_notice").fetchone()[0], 0)
        self.assertEqual(self.audit_rows("notice."), [])

    def test_markup_text_is_stored_and_served_as_plain_text(self):
        evil = "<img src=x onerror=alert(1)>"
        self.ok("notices/save", fields(text=evil))
        self.assertEqual(self.www_doc()["notices"][0]["text"], evil)
        _s, listing = self.get("notices")
        self.assertEqual(listing["rows"][0]["text"], evil)

    def test_the_other_public_files_are_written_with_it(self):
        self.ok("notices/save", fields())
        self.assertTrue(os.path.isfile(os.path.join(self.sb.www, "changelog.json")))
        self.assertTrue(os.path.isfile(os.path.join(self.sb.www, "ecosystem.json")))


class PageScriptTest(unittest.TestCase):
    """js/notices.js shows a notice only inside its window, on its pages, with a
    known level, and ignores anything malformed."""

    def run_js(self, doc, page, now):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not available")
        script = ("const m = require(process.argv[1]);"
                  "process.stdout.write(JSON.stringify(m.activeNotices(JSON.parse(process.argv[2]),"
                  " process.argv[3], Number(process.argv[4])).map(n => n.text)));")
        out = subprocess.run([node, "-e", script, os.path.join(STATS_WEB, "js", "notices.js"),
                              json.dumps(doc), page, str(now)], capture_output=True, text=True,
                             timeout=60, check=True).stdout
        return json.loads(out)

    def doc(self, **over):
        n = {"id": 1, "pages": ["stats"], "level": "info", "text": "hello",
             "start_ts": 1000, "end_ts": 2000}
        n.update(over)
        return {"notices": [n]}

    def test_window_is_start_inclusive_end_exclusive(self):
        d = self.doc()
        self.assertEqual(self.run_js(d, "stats", 999), [])
        self.assertEqual(self.run_js(d, "stats", 1000), ["hello"])
        self.assertEqual(self.run_js(d, "stats", 1999), ["hello"])
        self.assertEqual(self.run_js(d, "stats", 2000), [])

    def test_page_filter(self):
        d = self.doc(pages=["index", "ecosystem"])
        self.assertEqual(self.run_js(d, "stats", 1500), [])
        self.assertEqual(self.run_js(d, "ecosystem", 1500), ["hello"])

    def test_malformed_notices_are_ignored(self):
        for patch in (dict(level="fatal"), dict(text=""), dict(text=7), dict(text="x" * 501),
                      dict(start_ts="1000"), dict(end_ts=None), dict(start_ts=1000.5),
                      dict(pages="stats"), dict(pages=None), dict(start_ts=-5)):
            self.assertEqual(self.run_js(self.doc(**patch), "stats", 1500), [], patch)

    def test_missing_or_broken_documents_show_nothing(self):
        for doc in (None, {}, {"notices": None}, {"notices": "x"}, [], 7, {"notices": [None, 3]}):
            self.assertEqual(self.run_js(doc, "stats", 1500), [], doc)

    def test_page_names(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not available")
        script = ("const m = require(process.argv[1]);"
                  "process.stdout.write(JSON.stringify(process.argv.slice(2).map(m.pageName)));")
        out = subprocess.run(
            [node, "-e", script, os.path.join(STATS_WEB, "js", "notices.js"), "/stats.html",
             "/ecosystem.html", "/index.html", "/", "", "/Stats.HTML"],
            capture_output=True, text=True, timeout=60, check=True).stdout
        self.assertEqual(json.loads(out),
                         ["stats", "ecosystem", "index", "index", "index", "stats"])


if __name__ == "__main__":
    unittest.main()
