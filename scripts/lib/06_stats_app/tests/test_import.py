"""Schema migrations and the one-time import of the legacy JSON files."""

import contextlib
import io
import json
import os
import shutil
import unittest

from tests import common

from gstats import audit, db as gdb, legacy_import, store


class ImportTest(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox().env()
        self.comm = os.path.join(self.sb.data, "community_nodes.json")
        self.hidden = os.path.join(self.sb.data, "ecosystem_hidden.json")
        self.err = io.StringIO()
        self._redir = contextlib.ExitStack()
        self._redir.enter_context(contextlib.redirect_stderr(self.err))
        self._redir.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.conn = gdb.connect()

    def tearDown(self):
        self.conn.close()
        self._redir.close()
        self.sb.close()

    def _counts(self):
        c = self.conn
        return tuple(c.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
                     for t in ("eco_community_node", "eco_override", "eco_import", "eco_audit"))

    def test_schema_migration_is_idempotent(self):
        self.assertEqual(gdb.schema_version(self.conn), gdb.MIGRATIONS[-1][0])
        gdb.migrate(self.conn)
        again = gdb.connect()
        again.close()
        rows = self.conn.execute("SELECT COUNT(*) FROM eco_schema_version").fetchone()[0]
        self.assertEqual(rows, len(gdb.MIGRATIONS))

    def test_import_twice_is_a_noop(self):
        first = legacy_import.ensure_imported(self.conn)
        self.assertEqual(first, {"community_nodes.json": 6, "ecosystem_hidden.json": 2})
        self.assertFalse(os.path.exists(self.comm))
        self.assertFalse(os.path.exists(self.hidden))
        self.assertTrue(os.path.exists(self.comm + ".imported"))
        self.assertTrue(os.path.exists(self.hidden + ".imported"))
        counts = self._counts()

        second = legacy_import.ensure_imported(self.conn)
        self.assertEqual(second, {"community_nodes.json": None, "ecosystem_hidden.json": None})
        self.assertEqual(self._counts(), counts)

        # A legacy file that shows up again (an old writer still running) is
        # reported and ignored, never merged and never renamed.
        shutil.copy(os.path.join(common.FIXTURES, "community_nodes.json"), self.comm)
        third = legacy_import.ensure_imported(self.conn)
        self.assertEqual(third["community_nodes.json"], None)
        self.assertEqual(self._counts(), counts)
        self.assertTrue(os.path.exists(self.comm))
        self.assertIn("already imported", self.err.getvalue())

    def test_imported_fields(self):
        legacy_import.ensure_imported(self.conn)
        rows = {r["url"]: r for r in self.conn.execute("SELECT * FROM eco_community_node")}
        self.assertEqual(rows["https://comm1.example.net"]["verified"], 1)
        self.assertEqual(rows["https://comm2.example.net/"]["fail_count"], 3)
        self.assertEqual(rows["https://comm2.example.net/"]["url_key"], "https://comm2.example.net")
        self.assertEqual(rows["https://tcomm.example.net"]["net"], "testnet")
        self.assertEqual(json.loads(rows["https://tcomm.example.net"]["extra_json"]),
                         {"note": "kept"})
        ov = store.get_override(self.conn, "https://wallet-d.example.net")
        self.assertEqual(ov["hidden"], 1)
        shipped = store.load_all_shipped(self.sb.bin)
        ship = store.shipped_index(shipped)["https://wallet-d.example.net"]
        self.assertEqual(ov["shipped_hash"], store.entry_hash(ship))
        # A hidden URL that matches no shipped entry is kept (it can still be
        # un-hidden) with no shipped hash.
        self.assertIsNone(store.get_override(self.conn, "https://not-listed.example.org")["shipped_hash"])

    def test_malformed_files_do_not_crash_and_are_not_renamed(self):
        with open(self.comm, "w", encoding="utf-8") as f:
            f.write('{"mainnet": [ {"url": ')
        with open(self.hidden, "w", encoding="utf-8") as f:
            json.dump({"not": "a list"}, f)
        res = legacy_import.ensure_imported(self.conn)
        self.assertEqual(res, {"community_nodes.json": None, "ecosystem_hidden.json": None})
        self.assertTrue(os.path.exists(self.comm))
        self.assertTrue(os.path.exists(self.hidden))
        self.assertFalse(os.path.exists(self.comm + ".imported"))
        self.assertEqual(self._counts(), (0, 0, 0, 0))
        self.assertIn("not imported", self.err.getvalue())

        # Fixed by the operator → imported on the next run.
        shutil.copy(os.path.join(common.FIXTURES, "community_nodes.json"), self.comm)
        res = legacy_import.ensure_imported(self.conn)
        self.assertEqual(res["community_nodes.json"], 6)
        self.assertIsNone(res["ecosystem_hidden.json"])

    def test_non_utf8_and_wrong_shapes(self):
        with open(self.comm, "wb") as f:
            f.write(b"\xff\xfe\x00garbage")
        with open(self.hidden, "w", encoding="utf-8") as f:
            f.write("[]")
        res = legacy_import.ensure_imported(self.conn)
        self.assertIsNone(res["community_nodes.json"])
        self.assertEqual(res["ecosystem_hidden.json"], 0)
        self.assertTrue(os.path.exists(self.comm))

    def test_entries_without_url_are_skipped(self):
        with open(self.comm, "w", encoding="utf-8") as f:
            json.dump({"mainnet": [{"submitted_ts": 1}, "x", {"url": "https://ok.example.net"}],
                       "testnet": "nope"}, f)
        res = legacy_import.ensure_imported(self.conn)
        self.assertEqual(res["community_nodes.json"], 1)
        self.assertIn("skipped", self.err.getvalue())

    def test_missing_files_import_nothing(self):
        os.remove(self.comm)
        os.remove(self.hidden)
        res = legacy_import.ensure_imported(self.conn)
        self.assertEqual(res, {"community_nodes.json": None, "ecosystem_hidden.json": None})
        self.assertEqual(self._counts(), (0, 0, 0, 0))

    def test_hidden_import_can_be_undone_as_a_batch(self):
        legacy_import.ensure_imported(self.conn)
        batch = self.conn.execute(
            "SELECT batch_id FROM eco_audit WHERE action = 'override.import_hidden'").fetchone()[0]
        self.assertEqual(audit.undo_batch(self.conn, batch, "test"), 2)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_override").fetchone()[0], 0)
        self.assertEqual(audit.undo_batch(self.conn, batch, "test"), 0)


class StoreTest(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        self._redir = contextlib.redirect_stderr(io.StringIO())
        self._redir.__enter__()
        self.conn = gdb.connect()
        self.shipped = store.load_all_shipped(self.sb.bin)

    def tearDown(self):
        self.conn.close()
        self._redir.__exit__(None, None, None)
        self.sb.close()

    def test_no_overrides_is_the_shipped_list(self):
        self.assertEqual(store.visible_entries(self.conn, self.shipped), self.shipped)

    def test_override_fields_are_laid_over(self):
        store.set_override(self.conn, "https://explorer.example.org", {
            "caution": "Owner changed.", "verified": 1, "name": "Explorer A2",
            "category": "Explorers"}, actor="test", shipped=self.shipped)
        store.set_override(self.conn, "https://ex-c.example.io", {"caution": ""},
                           actor="test", shipped=self.shipped)
        store.set_override(self.conn, "https://ex-b.example.com/trade", {"verified": 0},
                           actor="test", shipped=self.shipped)
        by_url = {e["url"]: e for e in store.visible_entries(self.conn, self.shipped)}
        a = by_url["https://explorer.example.org/"]
        self.assertEqual((a["name"], a["category"], a["caution"], a["verified"]),
                         ("Explorer A2", "Explorers", "Owner changed.", True))
        self.assertNotIn("caution", by_url["https://ex-c.example.io/"])
        self.assertNotIn("verified", by_url["https://ex-b.example.com/trade"])

    def test_upstream_change_is_flagged(self):
        store.set_override(self.conn, "https://ex-c.example.io/", {"hidden": 1},
                           actor="test", shipped=self.shipped)
        changed = [dict(e) for e in self.shipped]
        changed[3]["caution"] = "New upstream text."
        flags = {x["key"]: x["upstream"] for x in store.listings(self.conn, changed)}
        self.assertEqual(flags["https://ex-c.example.io"], "changed")
        self.assertIsNone(flags["https://explorer.example.org"])
        gone = [e for e in self.shipped if "ex-c" not in e["url"]]
        orphan = [x for x in store.listings(self.conn, gone) if x["upstream"] == "removed"]
        self.assertEqual([x["key"] for x in orphan], ["https://ex-c.example.io"])

    def test_local_entries_follow_shipped_and_hidden_drops(self):
        self.conn.execute(
            "INSERT INTO eco_local_entry(url_key, url, name, category, created_ts, created_by,"
            " updated_ts) VALUES ('https://new.example.org', 'https://new.example.org',"
            " 'New', 'Wallet', 1, 'test', 1)")
        self.conn.execute(
            "INSERT INTO eco_local_entry(url_key, url, name, category, created_ts, created_by,"
            " updated_ts) VALUES ('https://explorer.example.org', 'https://explorer.example.org',"
            " 'Dup', 'Explorer', 1, 'test', 1)")
        store.set_override(self.conn, "https://down.example.org", {"hidden": 1},
                           actor="test", shipped=self.shipped)
        vis = store.visible_entries(self.conn, self.shipped)
        self.assertEqual(vis[-1], {"category": "Wallet", "name": "New",
                                   "url": "https://new.example.org", "since": None})
        self.assertNotIn("https://down.example.org/", [e["url"] for e in vis])
        self.assertEqual(sum(1 for e in vis if "explorer.example.org" in e["url"]), 1)

    def test_override_undo_restores_previous_row(self):
        store.set_override(self.conn, "https://ex-c.example.io", {"caution": "A"},
                           actor="test", shipped=self.shipped)
        store.set_override(self.conn, "https://ex-c.example.io", {"caution": "B"},
                           actor="test", shipped=self.shipped)
        last = self.conn.execute("SELECT MAX(id) FROM eco_audit").fetchone()[0]
        self.assertTrue(audit.undo(self.conn, last, "test"))
        self.assertEqual(store.get_override(self.conn, "https://ex-c.example.io")["caution"], "A")
        self.assertFalse(audit.undo(self.conn, last, "test"))

    def test_unknown_override_field_is_refused(self):
        with self.assertRaises(ValueError):
            store.set_override(self.conn, "https://x.example", {"url": "y"}, actor="t",
                               shipped=self.shipped)

    def test_missing_sites_file_raises(self):
        os.remove(os.path.join(self.sb.bin, "06_ecosystem_sites.json"))
        with self.assertRaises(store.ShippedLoadError):
            store.load_all_shipped(self.sb.bin)


if __name__ == "__main__":
    unittest.main()
