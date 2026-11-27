"""Community and Audit screens over HTTP: verify/remove, the N-hour batch removal
and its undo, domain blocks, the pause switch, step-up gates, audit conflicts,
force, and protected-setting undo."""

import unittest

from tests import common
from tests.routes_base import NOW, RoutesBase, SITE_A

from gstats import audit, blocks, settings

H = 3600


class CommunityTest(RoutesBase):

    def node(self, node_id):
        return audit.fetch_row(self.conn, "eco_community_node", node_id)

    def test_list_shows_nodes_blocks_and_pause_state(self):
        self.submit_node("https://n1.example.net", NOW - 10)
        status, body = self.get("community")
        self.assertEqual(status, 200)
        self.assertEqual([n["url"] for n in body["nodes"] if n["source"] == "submit"],
                         ["https://n1.example.net"])
        self.assertEqual((body["blocks"], body["paused"]), ([], False))
        self.assertTrue(all("ip_hash" not in n for n in body["nodes"]))

    def test_verify_and_unverify_update_the_page(self):
        node_id = self.submit_node("https://n1.example.net", NOW - 10)
        self.ok("community/verify", {"id": node_id, "verified": True})
        self.assertEqual(self.node(node_id)["verified"], 1)
        mainnet = self.ecosystem()["external_nodes"]["mainnet"]
        row = next(n for n in mainnet if n["host"] == "n1.example.net")
        self.assertTrue(row["verified"])
        self.assertTrue(row["pending"])  # not probed yet
        self.ok("community/verify", {"id": node_id, "verified": False})
        self.assertEqual([r["action"] for r in self.audit_rows("community.")],
                         ["community.verify", "community.unverify"])

    def test_remove_one_node(self):
        node_id = self.submit_node("https://n1.example.net", NOW - 10)
        self.ok("community/remove", {"id": node_id})
        self.assertIsNone(self.node(node_id))
        self.assertNotIn("n1.example.net",
                         [n["host"] for n in self.ecosystem()["external_nodes"]["mainnet"]])
        self.assertEqual(self.post("community/remove", {"id": node_id})[0], 404)
        self.assertEqual(self.post("community/verify", {"id": 999, "verified": True})[0], 404)

    def test_remove_recent_needs_a_fresh_step_up(self):
        self.submit_node("https://n1.example.net", NOW - H)
        status, body = self.post("community/remove_recent", {"hours": 2})
        self.assertEqual((status, body["step_up_required"]), (403, True))
        self.assertEqual(self.conn.execute("SELECT COUNT(*) FROM eco_community_node WHERE source='submit'").fetchone()[0], 1)

    def test_remove_recent_removes_only_recent_unverified_submissions_in_one_batch(self):
        recent1 = self.submit_node("https://r1.example.net", NOW - H)
        recent2 = self.submit_node("https://r2.example.net", NOW - 2 * H + 60, net="testnet")
        old = self.submit_node("https://old.example.net", NOW - 5 * H)
        trusted = self.submit_node("https://trusted.example.net", NOW - H)
        self.ok("community/verify", {"id": trusted, "verified": True})
        status, body = self.get("community/preview?hours=2")
        self.assertEqual((status, body["count"]), (200, 2))
        self.stepup()
        body = self.ok("community/remove_recent", {"hours": 2})
        self.assertEqual(body["removed"], 2)
        self.assertIsNone(self.node(recent1))
        self.assertIsNone(self.node(recent2))
        self.assertIsNotNone(self.node(old))
        self.assertIsNotNone(self.node(trusted))
        rows = self.audit_rows("community.remove_recent")
        self.assertEqual(len(rows), 2)
        self.assertEqual({r["batch_id"] for r in rows}, {body["batch_id"]})
        hosts = [n["host"] for n in self.ecosystem()["external_nodes"]["mainnet"]]
        self.assertNotIn("r1.example.net", hosts)

    def test_remove_recent_batch_is_undone_at_once(self):
        a = self.submit_node("https://r1.example.net", NOW - H)
        b = self.submit_node("https://r2.example.net", NOW - H)
        self.stepup()
        batch = self.ok("community/remove_recent", {"hours": 1})["batch_id"]
        self.ok("audit/undo_batch", {"batch_id": batch})
        self.assertIsNotNone(self.node(a))
        self.assertIsNotNone(self.node(b))
        hosts = [n["host"] for n in self.ecosystem()["external_nodes"]["mainnet"]]
        self.assertIn("r1.example.net", hosts)
        self.assertEqual(self.ok("audit/undo_batch", {"batch_id": batch})["changed"], 0)

    def test_remove_recent_with_nothing_to_remove(self):
        self.stepup()
        body = self.ok("community/remove_recent", {"hours": 1})
        self.assertEqual((body["removed"], body["batch_id"]), (0, None))
        for bad in (0, 721, "x"):
            self.assertEqual(self.post("community/remove_recent", {"hours": bad})[0], 400)

    def test_block_domain_covers_subdomains_and_is_audited(self):
        body = self.ok("community/block", {"domain": "HTTPS://Spam.Example/path", "reason": "wave"})
        self.assertEqual(body["block"]["value"], "spam.example")
        self.assertTrue(blocks.domain_blocked(self.conn, "a.b.spam.example"))
        self.assertFalse(blocks.domain_blocked(self.conn, "notspam.example"))
        self.assertEqual(len(self.audit_rows("block.add")), 1)
        self.assertEqual(self.post("community/block", {"domain": "spam.example"})[0], 409)
        for bad in ("", "nodots", "a b.example", "https://"):
            self.assertEqual(self.post("community/block", {"domain": bad})[0], 400, bad)

    def test_block_with_removal_needs_step_up_and_is_one_batch(self):
        self.submit_node("https://x.spam.example", NOW - 10)
        self.submit_node("https://other.example.net", NOW - 10)
        status, body = self.post("community/block", {"domain": "spam.example",
                                                     "remove_existing": True})
        self.assertEqual((status, body["step_up_required"]), (403, True))
        self.assertFalse(blocks.domain_blocked(self.conn, "spam.example"))
        self.stepup()
        body = self.ok("community/block", {"domain": "spam.example", "remove_existing": True})
        self.assertEqual(body["removed"], 1)
        rows = [r for r in self.audit_rows() if r["batch_id"] == body["batch_id"]]
        self.assertEqual(sorted(r["action"] for r in rows),
                         ["block.add", "community.block_remove"])
        self.ok("audit/undo_batch", {"batch_id": body["batch_id"]})
        self.assertFalse(blocks.domain_blocked(self.conn, "spam.example"))
        hosts = [n["host"] for n in self.ecosystem()["external_nodes"]["mainnet"]]
        self.assertIn("x.spam.example", hosts)

    def test_unblock(self):
        block_id = self.ok("community/block", {"domain": "spam.example"})["block"]["id"]
        self.ok("community/unblock", {"id": block_id})
        self.assertFalse(blocks.domain_blocked(self.conn, "spam.example"))
        self.assertEqual(self.post("community/unblock", {"id": block_id})[0], 404)
        self.assertEqual(len(self.audit_rows("block.remove")), 1)

    def test_pause_and_resume(self):
        self.ok("community/pause", {"paused": True})
        self.assertTrue(settings.submissions_paused(self.conn))
        self.assertTrue(self.get("community")[1]["paused"])
        self.ok("community/pause", {"paused": False})
        self.assertFalse(settings.submissions_paused(self.conn))
        self.assertEqual(len(self.audit_rows("setting.submissions_paused")), 2)
        self.assertEqual(self.post("community/pause", {"paused": "yes"})[0], 400)


class AuditTest(RoutesBase):

    def test_list_summarises_each_change(self):
        self.ok("listings/caution", {"key": SITE_A, "text": "careful"})
        status, body = self.get("audit")
        self.assertEqual(status, 200)
        row = body["rows"][0]
        self.assertEqual((row["action"], row["actor"], row["undoable"]),
                         ("listing.caution", "admin:admin", True))
        self.assertIn({"field": "caution", "before": "None", "after": "careful"},
                      [{k: (str(v) if v is None else v) for k, v in c.items()}
                       for c in row["changes"]])
        self.assertTrue(all(c["field"] not in ("updated_ts", "updated_by") for c in row["changes"]))

    def test_list_pages_backwards(self):
        for i in range(3):
            self.ok("listings/caution", {"key": SITE_A, "text": f"c{i}"})
        status, body = self.get("audit?limit=2")
        self.assertEqual(len(body["rows"]), 2)
        status, more = self.get(f"audit?limit=2&before_id={body['rows'][-1]['id']}")
        self.assertEqual(len(more["rows"]), 1)
        self.assertEqual(self.get("audit?limit=abc")[0], 400)

    def test_undo_one_row_updates_the_page(self):
        self.ok("listings/hide", {"key": SITE_A, "hidden": True})
        audit_id = self.audit_rows("listing.hide")[0]["id"]
        body = self.ok("audit/undo", {"id": audit_id})
        self.assertTrue(body["changed"])
        self.assertIsNotNone(self.service(SITE_A))
        row = next(r for r in self.get("audit")[1]["rows"] if r["id"] == audit_id)
        self.assertTrue(row["undone"])
        self.assertEqual(self.ok("audit/undo", {"id": audit_id})["message"], "Already undone.")
        self.assertEqual(self.post("audit/undo", {"id": 99999})[0], 404)

    def test_conflict_is_reported_and_force_needs_a_step_up(self):
        self.ok("listings/caution", {"key": SITE_A, "text": "first"})
        first = self.audit_rows("listing.caution")[0]["id"]
        self.ok("listings/hide", {"key": SITE_A, "hidden": True})
        status, body = self.post("audit/undo", {"id": first})
        self.assertEqual((status, body["conflict"]), (409, True))
        self.assertIn("undo the later change first", body["message"])
        status, body = self.post("audit/undo", {"id": first, "force": True})
        self.assertEqual((status, body["step_up_required"]), (403, True))
        self.stepup()
        self.ok("audit/undo", {"id": first, "force": True})
        self.assertEqual(self.listing(SITE_A)["caution"], "")

    def test_batch_undo_needs_step_up_and_is_all_or_nothing(self):
        order = ["Community", "Wallet", "Shop", "Exchange", "Explorer", "Development progress"]
        batch = self.ok("categories/order", {"order": order})["batch_id"]
        status, body = self.post("audit/undo_batch", {"batch_id": batch})
        self.assertEqual((status, body["step_up_required"]), (403, True))
        self.ok("categories/rename", {"name": "Wallet", "display": "Wallets"})  # later change
        self.stepup()
        status, body = self.post("audit/undo_batch", {"batch_id": batch})
        self.assertEqual((status, body["conflict"]), (409, True))
        self.assertEqual(self.conn.execute(
            "SELECT COUNT(*) FROM eco_audit WHERE batch_id = ? AND undone_ts IS NOT NULL",
            (batch,)).fetchone()[0], 0)

    def test_protected_setting_undo_needs_a_fresh_step_up(self):
        settings.set_audited(self.conn, "admin_allow_cidrs", "198.51.100.0/24", "admin:admin",
                             action="setting.allow_cidrs", now=NOW)
        audit_id = self.audit_rows("setting.allow_cidrs")[0]["id"]
        row = next(r for r in self.get("audit")[1]["rows"] if r["id"] == audit_id)
        self.assertTrue(row["protected"])
        status, body = self.post("audit/undo", {"id": audit_id})
        self.assertEqual((status, body["step_up_required"]), (403, True))
        self.assertEqual(settings.get(self.conn, "admin_allow_cidrs"), "198.51.100.0/24")
        self.stepup()
        self.ok("audit/undo", {"id": audit_id})
        self.assertIsNone(settings.get(self.conn, "admin_allow_cidrs"))

    def test_badges_count_unread_inbox_items(self):
        self.assertEqual(self.get("badges")[1]["inbox_unread"], 0)
        self.conn.execute("INSERT INTO eco_inbox(ts, kind, message) VALUES (?, 'support', 'hi')",
                          (NOW,))
        self.assertEqual(self.get("badges")[1]["inbox_unread"], 1)


if __name__ == "__main__":
    unittest.main()
