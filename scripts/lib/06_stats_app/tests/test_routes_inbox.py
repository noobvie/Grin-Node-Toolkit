"""Inbox screen over HTTP: auth and CSRF, filters, state changes, the audited
delete, sender blocks (including the no-hash refusal) and the header badge."""

import json
import unittest

from tests.routes_base import NOW, RoutesBase
from tests.test_admin_server import Client

from gstats import blocks, config as gconfig, inbox

SENDER = "a" * 64
OTHER = "b" * 64


class InboxBase(RoutesBase):

    def add(self, kind="support", message="hello", contact=None, listing=None,
            ip_hash=SENDER, status="new", ts=None):
        cur = self.conn.execute(
            "INSERT INTO eco_inbox(ts, kind, status, message, contact, listing_key, ip_hash,"
            " body_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (ts or NOW - 100, kind, status, message, contact, listing, ip_hash,
             inbox.body_hash(message)))
        return cur.lastrowid

    def items(self, query=""):
        status, body = self.get("inbox" + query)
        self.assertEqual(status, 200, body)
        return body


class AccessTest(InboxBase):

    def test_every_route_needs_a_session(self):
        anon = Client(self.base)
        anon.request("GET", "/admin/")
        self.assertEqual(anon.request("GET", "/admin/api/inbox")[0], 401)
        self.assertEqual(anon.request("GET", "/admin/api/badges")[0], 401)
        for path in ("status", "delete", "block", "unblock"):
            self.assertEqual(anon.post("/admin/api/inbox/" + path, {"id": 1})[0], 401, path)

    def test_mutations_need_csrf(self):
        item = self.add()
        status, _h, body = self.c.post("/admin/api/inbox/delete", {"id": item}, csrf=None)
        self.assertEqual((status, body.get("csrf")), (403, True))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_inbox").fetchone()[0], 1)


class ListTest(InboxBase):

    def test_filters_by_status_and_kind(self):
        a = self.add("support", "one")
        b = self.add("report", "two", listing="https://x.example.org")
        c = self.add("system", "three", ip_hash=None)
        d = self.add("support", "four", status="read")
        e = self.add("report", "five", status="archived")
        ids = lambda q: [i["id"] for i in self.items(q)["items"]]
        self.assertEqual(ids(""), [c, b, a])  # default: new, newest first
        self.assertEqual(ids("?status=read"), [d])
        self.assertEqual(ids("?status=archived"), [e])
        self.assertEqual(ids("?status=all"), [e, d, c, b, a])
        self.assertEqual(ids("?status=all&kind=report"), [e, b])
        self.assertEqual(ids("?kind=system"), [c])
        body = self.items("?status=all")
        self.assertEqual(body["counts"], {"new": 3, "read": 1, "archived": 1})
        self.assertEqual(body["kinds"], {"support": 2, "report": 2, "system": 1})
        self.assertEqual(self.get("inbox?status=bogus")[0], 400)
        self.assertEqual(self.get("inbox?kind=bogus")[0], 400)

    def test_paging(self):
        for i in range(5):
            self.add(message=f"m{i}")
        page = self.items("?limit=2")
        self.assertEqual((len(page["items"]), page["has_more"]), (2, True))
        rest = self.items(f"?limit=10&before_id={page['items'][-1]['id']}")
        self.assertEqual((len(rest["items"]), rest["has_more"]), (3, False))

    def test_sender_is_a_short_hash_and_text_is_verbatim(self):
        evil = "<script>alert(1)</script> & \"quotes\""
        self.add(message=evil, contact="<img src=x onerror=1>", listing="https://x.example.org")
        item = self.items()["items"][0]
        self.assertEqual((item["message"], item["contact"]), (evil, "<img src=x onerror=1>"))
        self.assertEqual(item["sender"], SENDER[:10])
        self.assertTrue(item["blockable"])
        self.assertNotIn(SENDER, json.dumps(self.items("?status=all")))

    def test_no_hash_item_is_not_blockable(self):
        self.add("system", ip_hash=None)
        item = self.items()["items"][0]
        self.assertEqual((item["sender"], item["blockable"]), ("", False))


class StateTest(InboxBase):

    def test_mark_read_archive_and_back(self):
        item = self.add()
        for status in ("read", "archived", "new"):
            self.ok("inbox/status", {"id": item, "status": status})
            self.assertEqual(self.conn.execute("SELECT status FROM eco_inbox WHERE id = ?",
                                               (item,)).fetchone()[0], status)
        self.assertEqual(self.post("inbox/status", {"id": item, "status": "gone"})[0], 400)
        self.assertEqual(self.post("inbox/status", {"id": 999, "status": "read"})[0], 404)

    def test_delete_is_audited_without_the_text(self):
        item = self.add(message="private words", contact="@me", listing="https://x.example.org")
        self.ok("inbox/delete", {"id": item})
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_inbox").fetchone()[0], 0)
        rows = self.audit_rows("inbox.delete")
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]["actor"], rows[0]["target"]), ("admin:admin", f"eco_inbox:{item}"))
        blob = (rows[0]["before_json"] or "") + (rows[0]["after_json"] or "")
        self.assertNotIn("private words", blob)
        self.assertNotIn("@me", blob)
        self.assertNotIn(SENDER, blob)
        self.assertEqual(self.post("inbox/delete", {"id": item})[0], 404)

    def test_deleted_message_shows_in_audit_as_not_undoable(self):
        item = self.add()
        self.ok("inbox/delete", {"id": item})
        status, body = self.get("audit")
        row = next(r for r in body["rows"] if r["action"] == "inbox.delete")
        self.assertFalse(row["undoable"])
        self.assertEqual(self.post("audit/undo", {"id": row["id"]})[0], 400)

    def test_badge_counts_only_new(self):
        self.add()
        self.add(status="read")
        self.add(status="archived")
        self.assertEqual(self.get("badges")[1]["inbox_unread"], 1)
        new_id = self.items()["items"][0]["id"]
        self.ok("inbox/status", {"id": new_id, "status": "read"})
        self.assertEqual(self.get("badges")[1]["inbox_unread"], 0)


class BlockTest(InboxBase):

    def test_block_sender_refuses_the_hash_for_n_days_and_audits(self):
        item = self.add(ip_hash=SENDER)
        body = self.ok("inbox/block", {"id": item, "days": 7, "reason": "spam"})
        self.assertEqual(body["expires_ts"], NOW + 7 * 86400)
        self.assertTrue(blocks.ip_blocked(self.conn, SENDER, now=NOW))
        self.assertTrue(blocks.ip_blocked(self.conn, SENDER, now=NOW + 7 * 86400 - 1))
        self.assertFalse(blocks.ip_blocked(self.conn, SENDER, now=NOW + 7 * 86400 + 1))
        self.assertFalse(blocks.ip_blocked(self.conn, OTHER, now=NOW))
        self.assertEqual([r["action"] for r in self.audit_rows("block.")], ["block.sender"])
        shown = self.items()["items"][0]
        self.assertTrue(shown["blocked"])
        listed = self.items()["blocks"]
        self.assertEqual([(b["sender"], b["reason"]) for b in listed], [(SENDER[:10], "spam")])

    def test_blocking_again_rearms_instead_of_duplicating(self):
        item = self.add()
        self.ok("inbox/block", {"id": item, "days": 1})
        self.ok("inbox/block", {"id": item, "days": 30})
        rows = self.conn.execute("SELECT expires_ts FROM eco_block WHERE kind='ip_hash'").fetchall()
        self.assertEqual([r[0] for r in rows], [NOW + 30 * 86400])

    def test_null_hash_is_refused_with_a_clear_message(self):
        item = self.add("system", ip_hash=None)
        status, body = self.post("inbox/block", {"id": item, "days": 7})
        self.assertEqual(status, 400)
        self.assertIn("no sender hash", body["message"])
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_block").fetchone()[0], 0)

    def test_bad_days_and_missing_item(self):
        item = self.add()
        for days in (0, 366, "x"):
            self.assertEqual(self.post("inbox/block", {"id": item, "days": days})[0], 400, days)
        self.assertEqual(self.post("inbox/block", {"id": 999, "days": 3})[0], 404)

    def test_unblock_only_touches_sender_blocks(self):
        item = self.add()
        self.ok("inbox/block", {"id": item, "days": 3})
        block_id = self.conn.execute("SELECT id FROM eco_block").fetchone()[0]
        blocks.add_domain(self.conn, "spam.example", "", "test")
        domain_id = self.conn.execute(
            "SELECT id FROM eco_block WHERE kind = 'domain'").fetchone()[0]
        self.assertEqual(self.post("inbox/unblock", {"id": domain_id})[0], 404)
        self.ok("inbox/unblock", {"id": block_id})
        self.assertFalse(blocks.ip_blocked(self.conn, SENDER, now=NOW))

    def test_blocked_sender_is_refused_by_the_public_hash(self):
        # The hash stored by the public server is the one blocks.ip_blocked checks.
        h = gconfig.ip_hash("198.51.100.7")
        item = self.add(ip_hash=h)
        self.ok("inbox/block", {"id": item, "days": 2})
        self.assertTrue(blocks.ip_blocked(self.conn, h, now=NOW))


if __name__ == "__main__":
    unittest.main()
