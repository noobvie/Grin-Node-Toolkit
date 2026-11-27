"""Audit undo safety and the shipped-hash rule of overrides.

Undo writes a whole old row back, so it must refuse when the row changed after
the audited change, must not delete a newer row through a unique key, must leave
checker-owned columns alone, and must not undo a security setting without a
step-up. An override keeps the shipped hash it was made against until the admin
explicitly accepts the upstream change.
"""

import contextlib
import io
import unittest

from tests import common

from gstats import audit, community, db as gdb, settings, store

URL = "https://ex-c.example.io/"
KEY = "https://ex-c.example.io"


def last_audit_id(conn):
    return conn.execute("SELECT MAX(id) FROM eco_audit").fetchone()[0]


class Base(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        self._quiet = contextlib.redirect_stderr(io.StringIO())
        self._quiet.__enter__()
        self.conn = gdb.connect()
        self.shipped = store.load_all_shipped(self.sb.bin)

    def tearDown(self):
        self.conn.close()
        self._quiet.__exit__(None, None, None)
        self.sb.close()


class UndoTest(Base):

    def test_undo_refuses_when_the_row_changed_since(self):
        store.set_override(self.conn, URL, {"caution": "Scam?"}, "admin:a", shipped=self.shipped)
        caution_id = last_audit_id(self.conn)
        store.set_override(self.conn, URL, {"hidden": 1}, "admin:a", shipped=self.shipped)
        with self.assertRaises(audit.AuditConflict):
            audit.undo(self.conn, caution_id, "admin:a")
        ov = store.get_override(self.conn, KEY)
        self.assertEqual((ov["hidden"], ov["caution"]), (1, "Scam?"))  # nothing lost
        undone = self.conn.execute("SELECT undone_ts FROM eco_audit WHERE id = ?",
                                   (caution_id,)).fetchone()[0]
        self.assertIsNone(undone)

    def test_newest_first_undo_still_works_and_force_overrides(self):
        store.set_override(self.conn, URL, {"caution": "A"}, "admin:a", shipped=self.shipped)
        first = last_audit_id(self.conn)
        store.set_override(self.conn, URL, {"caution": "B"}, "admin:a", shipped=self.shipped)
        second = last_audit_id(self.conn)
        self.assertTrue(audit.undo(self.conn, second, "admin:a"))
        self.assertTrue(audit.undo(self.conn, first, "admin:a"))
        self.assertIsNone(store.get_override(self.conn, KEY))
        store.set_override(self.conn, URL, {"caution": "C"}, "admin:a", shipped=self.shipped)
        third = last_audit_id(self.conn)
        store.set_override(self.conn, URL, {"hidden": 1}, "admin:a", shipped=self.shipped)
        self.assertTrue(audit.undo(self.conn, third, "admin:a", force=True))
        self.assertIsNone(store.get_override(self.conn, KEY))

    def test_undo_of_a_removal_never_deletes_a_resubmission(self):
        community.add_submission(self.conn, "https://n1.example.net", "mainnet", set(), 50)
        community.remove_by_url(self.conn, "https://n1.example.net", "admin:a")
        removal = last_audit_id(self.conn)
        community.add_submission(self.conn, "https://n1.example.net/", "mainnet", set(), 50)
        new_id = self.conn.execute("SELECT id FROM eco_community_node").fetchone()[0]
        with self.assertRaises(audit.AuditConflict):
            audit.undo(self.conn, removal, "admin:a")
        rows = [tuple(r) for r in self.conn.execute("SELECT id, url FROM eco_community_node")]
        self.assertEqual(rows, [(new_id, "https://n1.example.net/")])

    def test_undo_of_a_removal_restores_the_row(self):
        community.add_submission(self.conn, "https://n2.example.net", "mainnet", set(), 50)
        community.remove_by_url(self.conn, "https://n2.example.net", "admin:a")
        self.assertTrue(audit.undo(self.conn, last_audit_id(self.conn), "admin:a"))
        self.assertEqual(self.conn.execute("SELECT url FROM eco_community_node").fetchone()[0],
                         "https://n2.example.net")

    def test_checker_columns_neither_conflict_nor_roll_back(self):
        community.add_submission(self.conn, "https://n3.example.net", "mainnet", set(), 50)
        node = self.conn.execute("SELECT * FROM eco_community_node").fetchone()
        before = audit.fetch_row(self.conn, "eco_community_node", node["id"])
        with gdb.tx(self.conn):
            self.conn.execute("UPDATE eco_community_node SET verified = 1 WHERE id = ?",
                              (node["id"],))
            audit.write(self.conn, "admin:a", "community.verify", "eco_community_node",
                        node["id"], before,
                        audit.fetch_row(self.conn, "eco_community_node", node["id"]))
        verify = last_audit_id(self.conn)
        community.record_checks(self.conn, {node["id"]: False}, 168, "system:checker",
                                now=common.T_NOW)
        self.assertTrue(audit.undo(self.conn, verify, "admin:a"))
        row = self.conn.execute("SELECT verified, fail_count, last_check_ts"
                                " FROM eco_community_node").fetchone()
        self.assertEqual(tuple(row), (0, 1, common.T_NOW))

    def test_security_setting_undo_needs_stepup(self):
        settings.set_audited(self.conn, "admin_allow_cidrs", "10.0.0.0/8", "admin:a")
        change = last_audit_id(self.conn)
        with self.assertRaises(audit.AuditError):
            audit.undo(self.conn, change, "admin:a")
        self.assertEqual(settings.get(self.conn, "admin_allow_cidrs"), "10.0.0.0/8")
        self.assertTrue(audit.undo(self.conn, change, "admin:a", allow_protected=True))
        self.assertIsNone(settings.get(self.conn, "admin_allow_cidrs"))

    def test_batch_undo_is_all_or_nothing(self):
        batch = audit.new_batch_id()
        for url in ("https://explorer.example.org/", URL):
            store.set_override(self.conn, url, {"hidden": 1}, "admin:a", shipped=self.shipped,
                               batch_id=batch)
        store.set_override(self.conn, URL, {"caution": "later"}, "admin:a", shipped=self.shipped)
        with self.assertRaises(audit.AuditConflict):
            audit.undo_batch(self.conn, batch, "admin:a")
        self.assertEqual(store.get_override(self.conn, "https://explorer.example.org")["hidden"], 1)
        self.assertEqual(self.conn.execute(
            "SELECT COUNT(*) FROM eco_audit WHERE undone_ts IS NOT NULL").fetchone()[0], 0)


class UpstreamHashTest(Base):

    def changed(self):
        out = [dict(e) for e in self.shipped]
        out[3]["caution"] = "New upstream text."
        return out

    def flag(self, shipped):
        return {x["key"]: x["upstream"] for x in store.listings(self.conn, shipped)}[KEY]

    def test_unrelated_edit_keeps_the_upstream_flag(self):
        store.set_override(self.conn, URL, {"caution": "local"}, "admin:a", shipped=self.shipped)
        changed = self.changed()
        self.assertEqual(self.flag(changed), "changed")
        store.set_override(self.conn, URL, {"hidden": 1}, "admin:a", shipped=changed)
        self.assertEqual(self.flag(changed), "changed")

    def test_accepting_upstream_clears_the_flag(self):
        store.set_override(self.conn, URL, {"caution": "local"}, "admin:a", shipped=self.shipped)
        changed = self.changed()
        store.set_override(self.conn, URL, {}, "admin:a", shipped=changed, accept_upstream=True)
        self.assertIsNone(self.flag(changed))


if __name__ == "__main__":
    unittest.main()
