"""Listings and Categories screens over HTTP: auth/CSRF on every route, each
action's effect on the store, its audit row, and ecosystem.json after the call."""

import json
import os
import unittest

from tests import common
from tests.routes_base import RoutesBase, SITE_A, SITE_B, SITE_C
from tests.test_admin_server import Base

import admin_server
from gstats import auth, check_results, community, store

SCREEN_PREFIXES = ("/admin/api/listings", "/admin/api/categories", "/admin/api/community",
                   "/admin/api/audit")


class AccessTest(Base):

    def routes(self):
        return [(m, p) for (m, p) in admin_server.ROUTES if p.startswith(SCREEN_PREFIXES)]

    def test_every_screen_route_needs_a_session(self):
        routes = self.routes()
        self.assertGreaterEqual(len(routes), 20)
        for method, path in routes:
            self.c.request("GET", "/admin/")
            status, _h, _b = self.c.request(method, path, {} if method == "POST" else None)
            self.assertEqual(status, 401, (method, path))

    def test_every_registered_route_is_gated(self):
        """All screens, inbox and security included: a session unless the route
        says otherwise, and the CSRF token on every non-GET."""
        open_routes = {("POST", "/admin/api/login"), ("POST", "/admin/api/logout"),
                       ("GET", "/admin/api/me")}
        for (method, path), (_fn, flags) in admin_server.ROUTES.items():
            self.assertEqual((method, path) in open_routes,
                             flags.get("auth", "session") != "session", path)
        for method, path in admin_server.ROUTES:
            if (method, path) in open_routes:
                continue
            self.c.request("GET", "/admin/")
            status, _h, _b = self.c.request(method, path, {} if method != "GET" else None)
            self.assertEqual(status, 401, (method, path))
        self.login()
        for method, path in admin_server.ROUTES:
            if method != "GET":
                status, _h, body = self.c.post(path, {}, csrf=None)
                self.assertEqual((status, body.get("csrf")), (403, True), path)

    def test_every_mutation_needs_the_csrf_token(self):
        self.login()
        posts = [(m, p) for (m, p) in self.routes() if m == "POST"]
        self.assertGreaterEqual(len(posts), 15)
        for method, path in posts:
            status, _h, body = self.c.post(path, {}, csrf=None)
            self.assertEqual((status, body.get("csrf")), (403, True), path)
            status, _h, _b = self.c.post(path, {}, csrf="z" * 43)
            self.assertEqual(status, 403, path)


class ListingsTest(RoutesBase):

    def test_list_shows_shipped_rows_and_categories(self):
        status, body = self.get("listings")
        self.assertEqual(status, 200)
        keys = [r["key"] for r in body["rows"]]
        self.assertIn(SITE_A, keys)
        row = next(r for r in body["rows"] if r["key"] == SITE_C)
        self.assertEqual((row["source"], row["category"], row["hidden"]), ("shipped", "Exchange", False))
        self.assertIn("Trust concerns", row["caution"])
        self.assertIn({"name": "Wallet", "shown": "Wallet"}, body["categories"])

    def test_list_carries_the_stored_check(self):
        rec = check_results.record("service", SITE_A, SITE_A + "/", True, {"ok": True},
                                   status_code=200, response_ms=40)
        check_results.store_results(self.conn, [rec], now=common.T_NOW - 100)
        row = self.listing(SITE_A)
        self.assertEqual((row["ok"], row["checked_ts"]), (True, common.T_NOW - 100))
        self.assertIsNone(self.listing(SITE_B)["checked_ts"])

    def test_hide_and_show_update_the_page_and_the_audit_log(self):
        body = self.ok("listings/hide", {"key": SITE_A, "hidden": True})
        self.assertTrue(body["rendered"])
        self.assertIsNone(self.service(SITE_A))
        self.assertTrue(self.listing(SITE_A)["hidden"])
        self.assertEqual(len(self.audit_rows("listing.hide")), 1)
        self.ok("listings/hide", {"key": SITE_A, "hidden": False})
        self.assertIsNotNone(self.service(SITE_A))
        self.assertEqual(len(self.audit_rows("listing.show")), 1)

    def test_hide_needs_a_boolean_and_a_known_key(self):
        self.assertEqual(self.post("listings/hide", {"key": SITE_A, "hidden": "yes"})[0], 400)
        self.assertEqual(self.post("listings/hide", {"key": "https://nope.example", "hidden": True})[0], 404)
        self.assertEqual(self.audit_rows("listing."), [])

    def test_caution_set_and_clear(self):
        self.ok("listings/caution", {"key": SITE_A, "text": "  Sketchy   payouts  "})
        self.assertEqual(self.service(SITE_A)["caution"], "Sketchy payouts")
        self.ok("listings/caution", {"key": SITE_C, "text": ""})  # clears the shipped caution
        self.assertIsNone(self.service(SITE_C)["caution"])
        self.assertEqual(self.post("listings/caution", {"key": SITE_A, "text": "x" * 301})[0], 400)

    def test_verified_toggle_on_a_shipped_entry(self):
        self.ok("listings/verified", {"key": SITE_A, "verified": True})
        self.assertTrue(self.service(SITE_A)["verified"])
        self.ok("listings/verified", {"key": SITE_B, "verified": False})  # shipped flag dropped
        self.assertFalse(self.service(SITE_B)["verified"])

    def test_edit_name_and_category(self):
        self.ok("listings/edit", {"key": SITE_A, "name": "Renamed Explorer", "category": "Wallet"})
        s = self.service(SITE_A)
        self.assertEqual((s["name"], s["category"]), ("Renamed Explorer", "Wallet"))
        self.assertEqual(len(self.audit_rows("listing.edit")), 1)

    def test_edit_with_nothing_changed_writes_nothing(self):
        body = self.ok("listings/edit", {"key": SITE_A, "name": "Explorer A", "category": "Explorer"})
        self.assertTrue(body["unchanged"])
        self.assertEqual(self.audit_rows("listing."), [])

    def test_category_typo_is_refused_with_a_suggestion_until_confirmed(self):
        status, body = self.post("listings/edit", {"key": SITE_A, "name": "Explorer A",
                                                   "category": "Wallt"})
        self.assertEqual((status, body["suggestion"]), (400, "Wallet"))
        self.ok("listings/edit", {"key": SITE_A, "name": "Explorer A", "category": "Wallt",
                                  "confirm_category": True})
        self.assertEqual(self.service(SITE_A)["category"], "Wallt")

    def test_the_shown_name_of_a_renamed_category_files_under_its_key(self):
        self.ok("categories/rename", {"name": "Wallet", "display": "Wallet apps"})
        self.ok("listings/edit", {"key": SITE_A, "name": "Explorer A", "category": "Wallet apps"})
        self.assertEqual(self.listing(SITE_A)["category"], "Wallet")
        self.assertEqual(self.service(SITE_A)["category"], "Wallet apps")

    def test_category_case_is_matched_to_the_existing_one(self):
        self.ok("listings/edit", {"key": SITE_A, "name": "Explorer A", "category": "wallet"})
        self.assertEqual(self.service(SITE_A)["category"], "Wallet")

    def test_add_site_appears_pending_with_an_audit_row(self):
        body = self.ok("listings/add", {"name": "New Site", "url": "HTTPS://New.Example.net/x#frag",
                                        "category": "Wallet", "since": "Mar 2024"})
        self.assertEqual(body["key"], "https://new.example.net/x")
        s = self.service("https://new.example.net/x")
        self.assertEqual((s["name"], s["since"], s["pending"], s["ok"]),
                         ("New Site", "Mar 2024", True, False))
        row = self.listing(body["key"])
        self.assertEqual(row["source"], "local")
        self.assertEqual(len(self.audit_rows("listing.add")), 1)

    def test_add_site_validation_errors(self):
        base = {"name": "N", "url": "https://ok.example.net/", "category": "Wallet"}
        cases = [
            ({"url": "http://plain.example.net/"}, "https is required"),
            ({"url": "ftp://x.example.net"}, "https://"),
            ({"url": "https://user:pw@x.example.net/"}, "user name"),
            ({"url": "https://127.0.0.1/"}, "domain name"),
            ({"url": "https://nodot/"}, "domain name"),
            ({"url": ""}, "address"),
            ({"name": ""}, "name"),
            ({"since": "last year"}, "Jan 2019"),
            ({"type": "ftp"}, "type"),
            ({"category": "Wallt"}, "Did you mean"),
        ]
        for patch, needle in cases:
            status, body = self.post("listings/add", dict(base, **patch))
            self.assertEqual(status, 400, patch)
            self.assertIn(needle, body["message"], patch)
        self.assertEqual(self.audit_rows("listing.add"), [])

    def test_add_onion_over_http_is_accepted(self):
        self.ok("listings/add", {"name": "Onion", "url": "http://abcdefghijklmnop.onion/",
                                 "category": "Community"})

    def test_add_refuses_duplicates_across_every_source(self):
        self.ok("listings/add", {"name": "One", "url": "https://dup.example.net", "category": "Wallet"})
        self.submit_node("https://nodedup.example.net", common.T_NOW)
        for url, owner in (("https://EXPLORER.example.org", "shipped"),
                           ("https://dup.example.net/", "local"),
                           ("https://nodedup.example.net", "community")):
            status, body = self.post("listings/add", {"name": "Two", "url": url,
                                                      "category": "Wallet"})
            self.assertEqual((status, body["duplicate"]), (400, owner), url)

    def test_delete_is_local_only_and_undoable(self):
        key = self.ok("listings/add", {"name": "Temp", "url": "https://temp.example.net",
                                       "category": "Wallet"})["key"]
        self.assertEqual(self.post("listings/delete", {"key": SITE_A})[0], 400)
        self.ok("listings/delete", {"key": key})
        self.assertIsNone(self.service(key))
        audit_id = self.audit_rows("listing.delete")[0]["id"]
        self.ok("audit/undo", {"id": audit_id})
        self.assertIsNotNone(self.service(key))

    def test_local_entry_actions(self):
        key = self.ok("listings/add", {"name": "Loc", "url": "https://loc.example.net",
                                       "category": "Wallet"})["key"]
        self.ok("listings/caution", {"key": key, "text": "careful"})
        self.ok("listings/verified", {"key": key, "verified": True})
        self.ok("listings/edit", {"key": key, "name": "Loc 2", "category": "Wallet"})
        s = self.service(key)
        self.assertEqual((s["caution"], s["verified"], s["name"]), ("careful", True, "Loc 2"))
        self.ok("listings/hide", {"key": key, "hidden": True})
        self.assertIsNone(self.service(key))

    def test_upstream_change_is_flagged_and_accepted(self):
        self.ok("listings/caution", {"key": SITE_A, "text": "mine"})
        self.assertIsNone(self.listing(SITE_A)["upstream"])
        path = os.path.join(self.sb.bin, "06_ecosystem_sites.json")
        with open(path, encoding="utf-8") as f:
            sites = json.load(f)
        sites[0]["name"] = "Explorer A (new owner)"
        with open(path, "w", encoding="utf-8") as f:
            json.dump(sites, f)
        row = self.listing(SITE_A)
        self.assertEqual(row["upstream"], "changed")
        self.assertEqual(row["shipped"]["name"], "Explorer A (new owner)")
        self.ok("listings/hide", {"key": SITE_A, "hidden": True})  # an unrelated edit keeps the flag
        self.assertEqual(self.listing(SITE_A)["upstream"], "changed")
        self.ok("listings/accept_upstream", {"key": SITE_A})
        self.assertIsNone(self.listing(SITE_A)["upstream"])
        self.assertEqual(len(self.audit_rows("listing.accept_upstream")), 1)
        self.assertEqual(self.post("listings/accept_upstream", {"key": SITE_A})[0], 400)

    def test_revert_drops_local_changes(self):
        self.ok("listings/caution", {"key": SITE_A, "text": "mine"})
        self.ok("listings/revert", {"key": SITE_A})
        self.assertIsNone(self.service(SITE_A)["caution"])
        self.assertEqual(self.post("listings/revert", {"key": SITE_A})[0], 400)

    def test_recheck_checks_one_row_and_keeps_the_full_run_time(self):
        last_run = common.T_NOW - 3600
        check_results.mark_full_run(self.conn, last_run)
        with common.stubbed_checks():
            body = self.ok("listings/recheck", {"key": SITE_A})
        self.assertEqual((body["up"], body["rendered"]), (True, True))
        doc = self.ecosystem()
        self.assertEqual(doc["updated"], last_run)  # the stale banner still sees the old run
        row = self.service(SITE_A)
        self.assertEqual((row["state"], row["checked_ts"]), ("up", common.T_NOW))
        self.assertTrue(self.service(SITE_B)["pending"])  # other rows untouched
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_check").fetchone()[0], 1)
        listing = self.listing(SITE_A)
        self.assertEqual((listing["state"], listing["checked_ts"]), ("up", common.T_NOW))
        self.assertEqual(self.audit_rows(), [])

    def test_recheck_reports_a_row_that_does_not_answer(self):
        with common.stubbed_checks(lambda url, timeout=8: (False, None, 8000)):
            body = self.ok("listings/recheck", {"key": SITE_A})
        self.assertFalse(body["up"])
        self.assertIn("did not answer", body["message"])
        self.assertEqual(self.listing(SITE_A)["state"], "down")

    def test_recheck_of_an_unknown_key_is_404(self):
        status, _body = self.post("listings/recheck", {"key": "https://nope.example"})
        self.assertEqual(status, 404)

    def test_a_failed_render_is_reported_but_the_change_stays(self):
        os.remove(os.path.join(self.sb.bin, "06_dns_seeds.json"))
        body = self.ok("listings/caution", {"key": SITE_A, "text": "kept"})
        self.assertFalse(body["rendered"])
        self.assertIn("not rebuilt", body["render_error"])
        self.assertEqual(self.listing(SITE_A)["caution"], "kept")


class CategoriesTest(RoutesBase):

    def names(self):
        status, body = self.get("categories")
        self.assertEqual(status, 200)
        return body["rows"]

    def test_list_in_listing_order_with_counts(self):
        rows = self.names()
        self.assertEqual([r["name"] for r in rows],
                         ["Explorer", "Exchange", "Wallet", "Shop", "Community",
                          "Development progress"])
        self.assertEqual(next(r for r in rows if r["name"] == "Shop")["count"], 2)
        self.assertTrue(next(r for r in rows if r["name"] == "Exchange")["locked"])

    def test_rename_changes_the_page_not_the_shipped_file(self):
        before = open(os.path.join(self.sb.bin, "06_ecosystem_sites.json"), "rb").read()
        self.ok("categories/rename", {"name": "Wallet", "display": "Wallets"})
        self.assertEqual(self.service("https://wallet-d.example.net")["category"], "Wallets")
        self.assertEqual(open(os.path.join(self.sb.bin, "06_ecosystem_sites.json"), "rb").read(),
                         before)
        self.assertEqual(self.listing("https://wallet-d.example.net")["category"], "Wallet")
        self.assertEqual(self.listing("https://wallet-d.example.net")["category_shown"], "Wallets")
        self.assertEqual(len(self.audit_rows("category.rename")), 1)
        self.ok("categories/rename", {"name": "Wallet", "display": ""})
        self.assertEqual(self.service("https://wallet-d.example.net")["category"], "Wallet")

    def test_rename_refusals(self):
        for body in ({"name": "Exchange", "display": "Markets"},
                     {"name": "Wallet", "display": "shop"},
                     {"name": "Wallet", "display": "x" * 61},
                     {"name": "Nope", "display": "Nope 2"}):
            self.assertEqual(self.post("categories/rename", body)[0], 400, body)

    def test_reorder_changes_the_page_order(self):
        order = ["Community", "Wallet", "Shop", "Exchange", "Explorer", "Development progress"]
        body = self.ok("categories/order", {"order": order})
        self.assertEqual(body["changed"], 6)
        seen = []
        for s in self.ecosystem()["services"]:
            if s["category"] not in seen:
                seen.append(s["category"])
        self.assertEqual(seen[:len(order)], order)  # the env-defined Toolkit group follows
        self.assertEqual([r["name"] for r in self.names()], order)
        self.assertEqual(len(self.audit_rows("category.reorder")), 6)

    def test_reorder_must_name_every_category_once(self):
        for order in (["Wallet"], ["Wallet"] * 6, "Wallet",
                      ["Explorer", "Exchange", "Wallet", "Shop", "Community", "Nope"]):
            self.assertEqual(self.post("categories/order", {"order": order})[0], 409, order)

    def test_reorder_batch_is_undoable(self):
        order = ["Community", "Wallet", "Shop", "Exchange", "Explorer", "Development progress"]
        batch = self.ok("categories/order", {"order": order})["batch_id"]
        self.stepup()
        self.assertEqual(self.ok("audit/undo_batch", {"batch_id": batch})["changed"], 6)
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_category").fetchone()[0], 0)
        self.assertEqual(self.ecosystem()["services"][0]["category"], "Explorer")


if __name__ == "__main__":
    unittest.main()
