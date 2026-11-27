"""gstats.store validation (shared with the CLI) and gstats.render (no network):
URL rules, category typo suggestion, duplicates, local entries, and the document
built from the store plus stored check results."""

import contextlib
import io
import json
import unittest

from tests import common

from gstats import categories, check_results, community, db as gdb, render, store


class ValidationTest(unittest.TestCase):

    def test_normalize_url(self):
        n = store.normalize_url
        self.assertEqual(n("  HTTPS://Example.ORG  "), "https://example.org/")
        self.assertEqual(n("https://example.org/a/b/?q=1#frag"), "https://example.org/a/b/?q=1")
        self.assertEqual(n("https://example.org:8443"), "https://example.org:8443/")
        self.assertEqual(n("http://abc.onion"), "http://abc.onion/")
        self.assertEqual(n("https://abc.onion/x"), "https://abc.onion/x")

    def test_normalize_url_refusals(self):
        for bad in ("", "example.org", "http://example.org", "ftp://example.org",
                    "https://u:p@example.org", "https://127.0.0.1", "https://[::1]/",
                    "https://localhost", "https://exa mple.org", "https://example.org:99999",
                    "https://" + "a" * 300 + ".org", "javascript:alert(1)", "https:///x"):
            with self.assertRaises(store.ValidationError, msg=bad):
                store.normalize_url(bad)

    def test_http_refusal_names_the_onion_exception(self):
        with self.assertRaises(store.ValidationError) as cm:
            store.normalize_url("http://example.org")
        self.assertIn(".onion", cm.exception.message)

    def test_edit_distance(self):
        self.assertEqual(store.edit_distance("wallet", "wallet"), 0)
        self.assertEqual(store.edit_distance("wallet", "wallt"), 1)
        self.assertEqual(store.edit_distance("explorer", "exchange"), 6)
        self.assertEqual(store.edit_distance("", "abc"), 3)

    def test_category_suggestion_threshold_is_two(self):
        existing = ["Explorer", "Exchange", "Wallet"]
        self.assertEqual(store.suggest_category("Walet", existing), "Wallet")
        self.assertEqual(store.suggest_category("Wallets", existing), "Wallet")
        self.assertEqual(store.suggest_category("Wallxxx", existing), None)  # distance 3
        self.assertEqual(store.suggest_category("Wal", existing), None)
        self.assertIsNone(store.suggest_category("wallet", existing))  # same name: no typo

    def test_resolve_category(self):
        existing = ["Explorer", "Wallet"]
        self.assertEqual(store.resolve_category("wallet", existing), "Wallet")
        self.assertEqual(store.resolve_category("  Brand  New ", existing), "Brand New")
        with self.assertRaises(store.ValidationError) as cm:
            store.resolve_category("Explorr", existing)
        self.assertEqual(cm.exception.extra["suggestion"], "Explorer")
        self.assertEqual(store.resolve_category("Explorr", existing, confirm_new=True), "Explorr")
        with self.assertRaises(store.ValidationError):
            store.resolve_category("", existing)
        with self.assertRaises(store.ValidationError):
            store.resolve_category("x" * 61, existing)


class LocalEntryTest(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        self._quiet = contextlib.redirect_stderr(io.StringIO())
        self._quiet.__enter__()
        self.conn = gdb.connect()

    def tearDown(self):
        self.conn.close()
        self._quiet.__exit__(None, None, None)
        self.sb.close()

    def add(self, **kw):
        args = dict(name="Site", url="https://site.example.net", category="Wallet",
                    actor="admin:t", shipped_dir=self.sb.bin, now=common.T_NOW)
        args.update(kw)
        return store.add_local(self.conn, **args)

    def test_add_stores_a_normalised_row_and_audits_it(self):
        row = self.add(url="HTTPS://Site.Example.net/Path/")
        self.assertEqual((row["url_key"], row["url"]),
                         ("https://site.example.net/Path", "https://site.example.net/Path/"))
        self.assertEqual(self.conn.execute(
            "SELECT action, before_json FROM eco_audit").fetchone()[:], ("listing.add", None))
        keys = [x["key"] for x in store.listings(self.conn, shipped_dir=self.sb.bin)]
        self.assertEqual(keys[-1], row["url_key"])

    def test_duplicates_are_refused_across_shipped_local_and_community(self):
        self.add()
        community.add_submission(self.conn, "https://node.example.net", "mainnet", set(), 50)
        for url, owner in (("https://explorer.example.org", "shipped"),
                           ("https://SITE.example.net/", "local"),
                           ("https://node.example.net", "community")):
            with self.assertRaises(store.ValidationError) as cm:
                self.add(url=url)
            self.assertEqual(cm.exception.extra["duplicate"], owner)

    def test_refusals_leave_no_row_and_no_audit(self):
        for patch in ({"url": "http://site.example.net"}, {"category": "Wallt"},
                      {"name": ""}, {"since": "soon"}, {"listing_type": "ftp"}):
            with self.assertRaises(store.ValidationError):
                self.add(**patch)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_local_entry").fetchone()[0], 0)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_audit").fetchone()[0], 0)

    def test_update_and_delete_local(self):
        row = self.add()
        after = store.update_local(self.conn, row["url_key"], {"caution": "careful", "hidden": True},
                                   "admin:t")
        self.assertEqual((after["caution"], after["hidden"]), ("careful", 1))
        self.assertIsNone(store.update_local(self.conn, "https://none.example", {"hidden": 1}, "admin:t"))
        with self.assertRaises(ValueError):
            store.update_local(self.conn, row["url_key"], {"url": "x"}, "admin:t")
        self.assertTrue(store.delete_local(self.conn, row["url_key"], "admin:t"))
        self.assertFalse(store.delete_local(self.conn, row["url_key"], "admin:t"))


class RenderTest(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        self._quiet = contextlib.redirect_stderr(io.StringIO())
        self._quiet.__enter__()
        self.conn = gdb.connect()

    def tearDown(self):
        self.conn.close()
        self._quiet.__exit__(None, None, None)
        self.sb.close()

    def build(self, **kw):
        return render.build(self.conn, shipped_dir=self.sb.bin, **kw)

    def test_unchecked_rows_are_pending_not_ok(self):
        doc = self.build()
        self.assertTrue(all(s["pending"] and s["ok"] is False for s in doc["services"]))
        seed = doc["dns_seeds"]["testnet"][0]
        self.assertEqual((seed["host"], seed["ips"], seed["note"]),
                         ("tseed.example.org", [], "Not available yet — DNS record pending"))
        hosts = [n["host"] for n in doc["external_nodes"]["mainnet"]]
        self.assertEqual(hosts, ["api.example.com", "main.example.org", "abc.onion"])

    def test_stored_result_is_used_with_current_listing_fields_on_top(self):
        url = "https://explorer.example.org/"
        rec = check_results.record("service", "https://explorer.example.org", url, True,
                                   {"category": "Explorer", "name": "OLD", "url": url, "type": "http",
                                    "since": None, "verified": False, "caution": None,
                                    "ok": True, "status_code": 200, "response_ms": 33,
                                    "uptime_days": 4}, status_code=200, response_ms=33)
        check_results.store_results(self.conn, [rec], now=1000)
        store.set_override(self.conn, url, {"caution": "careful", "name": "Explorer New"}, "admin:t",
                           shipped=store.load_all_shipped(self.sb.bin))
        row = next(s for s in self.build()["services"] if s["url"] == url)
        self.assertEqual((row["name"], row["caution"], row["response_ms"], row["uptime_days"]),
                         ("Explorer New", "careful", 33, 4))
        self.assertNotIn("pending", row)
        self.assertEqual(list(row)[:7], ["category", "name", "url", "type", "since",
                                         "verified", "caution"])

    def test_updated_is_the_newest_probe_time_not_now(self):
        rec = check_results.record("service", "https://explorer.example.org",
                                   "https://explorer.example.org/", True, {})
        check_results.store_results(self.conn, [rec], now=4242)
        self.assertEqual(self.build()["updated"], 4242)
        self.assertEqual(self.build(updated=7)["updated"], 7)

    def test_community_nodes_follow_the_store_and_carry_the_verified_flag(self):
        community.add_submission(self.conn, "https://n1.example.net", "mainnet", set(), 50)
        node_id = self.conn.execute("SELECT id FROM eco_community_node").fetchone()[0]
        community.set_verified(self.conn, node_id, True, "admin:t")
        nodes = self.build()["external_nodes"]["mainnet"]
        node = next(n for n in nodes if n["host"] == "n1.example.net")
        self.assertEqual((node["verified"], node["community"]), (True, True))
        self.assertEqual(nodes[-1]["host"], "abc.onion")  # protocol groups keep the curated order
        community.remove_ids(self.conn, [node_id], "admin:t", "community.remove")
        self.assertNotIn("n1.example.net", [n["host"] for n in self.build()["external_nodes"]["mainnet"]])

    def test_typing_a_renamed_category_files_under_its_key(self):
        known = store.known_categories(self.conn, shipped_dir=self.sb.bin)
        categories.rename(self.conn, "Wallet", "Wallet apps", "admin:t", known)
        row = store.add_local(self.conn, "Site", "https://site.example.net", "wallet APPS",
                              "admin:t", shipped_dir=self.sb.bin)
        self.assertEqual(row["category"], "Wallet")
        self.assertEqual(store.known_categories(self.conn, shipped_dir=self.sb.bin), known)

    def test_categories_rename_and_order_apply_to_the_document(self):
        known = store.known_categories(self.conn, shipped_dir=self.sb.bin)
        categories.rename(self.conn, "Wallet", "Wallets", "admin:t", known)
        names = [s["category"] for s in self.build()["services"]]
        self.assertIn("Wallets", names)
        self.assertNotIn("Wallet", names)
        self.assertEqual(names.index("Explorer"), 0)  # unranked keep their order

    def test_write_is_atomic_and_compact(self):
        path = render.write_ecosystem({"updated": 1, "services": []}, self.sb.www)
        with open(path, encoding="utf-8") as f:
            self.assertEqual(f.read(), '{"updated":1,"services":[]}')
        self.assertEqual(json.loads(open(path).read())["updated"], 1)

    def test_updated_is_empty_before_any_check(self):
        self.assertIsNone(self.build()["updated"])

    def test_node_answers_reach_the_page_only_as_integers(self):
        evil = "<img src=x onerror=alert(1)>"
        community.add_submission(self.conn, "https://n1.example.net", "mainnet", set(), 50)
        rec = check_results.record("node", "https://n1.example.net", "https://n1.example.net", True,
                                   {"host": "n1.example.net", "protocol": "https", "ok": True,
                                    "response_ms": evil, "tip_height": [evil]})
        check_results.store_results(self.conn, [rec], now=1000)
        node = next(n for n in self.build()["external_nodes"]["mainnet"]
                    if n["host"] == "n1.example.net")
        self.assertEqual((node["ok"], node["tip_height"], node["response_ms"]), (True, None, None))
        # The checker hands its own fresh rows in; they are cleaned the same way.
        given = {"mainnet": [{"host": "h", "protocol": "https", "ok": True, "tip_height": evil,
                              "response_ms": True}, {"host": "g", "tip_height": 7, "response_ms": 9}],
                 "testnet": []}
        rows = self.build(external_nodes=given)["external_nodes"]["mainnet"]
        self.assertEqual([(r["tip_height"], r["response_ms"]) for r in rows], [(None, None), (7, 9)])
        self.assertEqual(given["mainnet"][0]["tip_height"], evil)  # the caller's dict is not changed

    def test_result_older_than_the_last_run_is_pending_not_current(self):
        a, h = "https://explorer.example.org/", "https://grincoin.example.mw/"
        old = check_results.record("service", "https://explorer.example.org", a, True,
                                   {"ok": True, "response_ms": 20})
        check_results.store_results(self.conn, [old], now=1000)
        new = check_results.record("service", "https://grincoin.example.mw", h, True,
                                   {"ok": True, "response_ms": 30})
        check_results.store_results(self.conn, [new], now=1000 + render.STALE_AFTER + 1)
        rows = {s["url"]: s for s in self.build()["services"]}
        self.assertEqual((rows[a]["ok"], rows[a].get("pending")), (False, True))
        self.assertEqual((rows[h]["ok"], rows[h]["response_ms"]), (True, 30))
        self.assertNotIn("pending", rows[h])

    def test_concurrent_writes_never_publish_a_torn_file(self):
        import os
        import threading
        small = {"updated": 1, "services": []}
        big = {"updated": 2, "services": [{"name": "x" * 50, "n": i} for i in range(3000)]}
        errors = []

        def writer(doc):
            try:
                for _ in range(25):
                    render.write_ecosystem(doc, self.sb.www)
            except Exception as exc:  # noqa: BLE001 - any failure fails the test
                errors.append(exc)

        threads = [threading.Thread(target=writer, args=(d,)) for d in (small, big, small, big)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(60)
        if os.name == "nt":
            # Windows refuses to replace a file another thread is replacing at
            # that instant; the VPS (Linux) replaces atomically.
            errors = [e for e in errors if not isinstance(e, PermissionError)]
        self.assertEqual(errors, [])
        with open(os.path.join(self.sb.www, "ecosystem.json"), encoding="utf-8") as f:
            self.assertIn(json.load(f)["updated"], (1, 2))
        self.assertEqual([n for n in os.listdir(self.sb.www) if n.endswith(".tmp")], [])
        if os.name == "posix":  # nginx reads it as another user
            mode = os.stat(os.path.join(self.sb.www, "ecosystem.json")).st_mode & 0o777
            self.assertEqual(mode, 0o644)

    def test_unreadable_sidecar_is_a_render_error(self):
        import os
        os.remove(self.sb.path("bin", "06_external_nodes.json"))
        with self.assertRaises(render.RenderError):
            self.build()


if __name__ == "__main__":
    unittest.main()
