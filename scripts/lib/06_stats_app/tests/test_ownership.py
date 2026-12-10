"""Ownership-change detection, the system inbox it writes to, and the automatic
"Domain expired" caution: what raises an item, what must not (renewals, CDN
rotation, cosmetic title edits, same-domain redirects, a failed probe), and
that each item is raised once."""

import contextlib
import io
import json
import unittest
from unittest import mock

from tests import common

from gstats import alerts, check_results, db as gdb, store
from gstats.checks import init_legacy_tables, ownership, runner

NOW = common.T_NOW
DAY = 86400
SITE = "https://explorer.example.org/"
KEY = "https://explorer.example.org"


def probe(title=None, final="https://explorer.example.org/", parked=False, ok=True):
    return {"ok": ok, "status_code": 200 if ok else None, "response_ms": 10,
            "final_url": final if ok else None, "title": title, "parked": parked if ok else None}


class Base(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        self._quiet = contextlib.ExitStack()
        self._quiet.enter_context(contextlib.redirect_stderr(io.StringIO()))
        self._quiet.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.conn = gdb.connect()
        init_legacy_tables(self.conn)
        self.shipped = store.load_all_shipped(self.sb.bin)

    def tearDown(self):
        self._quiet.close()
        self.conn.close()
        self.sb.close()

    def item(self, key=KEY):
        return next(x for x in store.listings(self.conn, self.shipped) if x["key"] == key)

    def check(self, p, issuer="Let's Encrypt", now=NOW):
        """One stubbed run of the listing: probe, store, compare. Returns the new
        inbox kinds raised by this run."""
        before = self.inbox_count()
        with mock.patch("gstats.checks.http.site_probe", return_value=p), \
             mock.patch("gstats.checks.http.cert_issuer", return_value=issuer):
            svc = self.item()["entry"]
            pr = runner.probe_service(svc)
            _row, rec, info = runner.finish_service(self.conn, svc, pr, now, {})
            check_results.store_results(self.conn, [rec], now=now)
            runner.after_store(self.conn, svc, pr, info, now, item=self.item(),
                               shipped=self.shipped)
        rows = self.conn.execute("SELECT meta_json FROM eco_inbox ORDER BY id").fetchall()
        return [json.loads(r[0])["alert"] for r in rows[before:]]

    def inbox_count(self):
        return self.conn.execute("SELECT COUNT(*) FROM eco_inbox").fetchone()[0]


class DetectorTest(Base):

    def test_first_sight_is_only_a_baseline(self):
        self.assertEqual(self.check(probe("Grin Explorer")), [])

    def test_certificate_renewal_by_the_same_ca_is_quiet(self):
        self.check(probe("Grin Explorer"), issuer="Let's Encrypt")
        self.assertEqual(self.check(probe("Grin Explorer"), issuer="Let's Encrypt"), [])

    def test_cdn_rotation_within_one_issuer_family_is_quiet(self):
        self.check(probe("Grin Explorer"), issuer="Google Trust Services LLC")
        self.assertEqual(self.check(probe("Grin Explorer"), issuer="Google Trust Services"), [])

    def test_a_new_issuer_alone_raises_nothing_but_is_recorded(self):
        self.check(probe("t"), issuer="Let's Encrypt")
        self.assertEqual(self.check(probe("t"), issuer="Sectigo Limited"), [])
        self.assertEqual(self.check(probe("t"), issuer="Let's Encrypt"), [])
        row = self.conn.execute("SELECT cert_issuer, seen_issuers FROM eco_check"
                                " WHERE url_key = ?", (KEY,)).fetchone()
        self.assertEqual(row["cert_issuer"], "lets encrypt")
        self.assertEqual(json.loads(row["seen_issuers"]), ["sectigo", "lets encrypt"])
        self.assertEqual(self.inbox_count(), 0)

    def last_message(self):
        return self.conn.execute("SELECT message FROM eco_inbox ORDER BY id DESC").fetchone()[0]

    def test_an_issuer_change_is_named_inside_a_title_item_of_the_same_run(self):
        self.check(probe("grin explorer"), issuer="Let's Encrypt")
        self.assertEqual(self.check(probe("best casino bonus"), issuer="Sectigo Limited"),
                         ["title"])
        self.assertIn("certificate issuer also changed", self.last_message())
        self.assertIn("from lets encrypt to sectigo", self.last_message())

    def test_a_recent_issuer_change_is_named_in_a_later_redirect_item(self):
        self.check(probe("t"), issuer="Let's Encrypt")
        self.check(probe("t"), issuer="Sectigo", now=NOW + 3600)
        away = probe("t", final="https://other-owner.example.net/")
        self.assertEqual(self.check(away, issuer="Sectigo", now=NOW + 2 * DAY), ["redirect"])
        self.assertIn("certificate issuer also changed", self.last_message())

    def test_an_old_issuer_change_is_not_named(self):
        self.check(probe("grin explorer"), issuer="Let's Encrypt")
        self.check(probe("grin explorer"), issuer="Sectigo")
        later = NOW + (ownership.ISSUER_NOTE_DAYS + 1) * DAY
        self.assertEqual(self.check(probe("best casino bonus"), issuer="Sectigo", now=later),
                         ["title"])
        self.assertNotIn("issuer", self.last_message())

    def test_a_title_item_without_an_issuer_change_does_not_mention_one(self):
        self.check(probe("grin explorer"), issuer="Let's Encrypt")
        self.assertEqual(self.check(probe("best casino bonus"), issuer="Let's Encrypt"), ["title"])
        self.assertNotIn("issuer", self.last_message())

    def test_unreadable_issuer_keeps_the_baseline(self):
        self.check(probe("t"), issuer="Let's Encrypt")
        self.assertEqual(self.check(probe("t"), issuer=None), [])
        self.assertEqual(self.check(probe("t"), issuer="Let's Encrypt"), [])

    def test_title_whitespace_case_and_small_edits_are_quiet(self):
        self.check(probe("grin explorer"))
        self.assertEqual(self.check(probe("grin  explorer")), [])
        self.assertEqual(self.check(probe("grin explorer | blocks")), [])

    def test_a_completely_new_title_alerts_once(self):
        self.check(probe("grin explorer"))
        self.assertEqual(self.check(probe("best casino bonus")), ["title"])
        self.assertEqual(self.check(probe("best casino bonus")), [])

    def test_redirect_within_the_same_domain_is_quiet(self):
        self.assertEqual(self.check(probe("t", final="https://www.example.org/home")), [])

    def test_redirect_to_another_domain_alerts_once_and_again_after_it_cleared(self):
        away = probe("t", final="https://other-owner.example.net/")
        self.assertEqual(self.check(away), ["redirect"])
        self.assertEqual(self.check(away), [])
        self.check(probe("t"))  # back home: the condition clears
        self.assertEqual(self.check(away), ["redirect"])
        msg = self.conn.execute("SELECT message, kind, listing_key FROM eco_inbox"
                                " ORDER BY id DESC").fetchone()
        self.assertEqual((msg["kind"], msg["listing_key"]), ("system", KEY))
        self.assertIn("other-owner.example.net", msg["message"])

    def test_parked_page_alerts_once(self):
        self.check(probe("grin explorer"))
        self.assertEqual(self.check(probe("buy this domain", parked=True)), ["title", "parked"])
        self.assertEqual(self.check(probe("buy this domain", parked=True)), [])
        # Back from parking: the title changed completely again, parking cleared.
        self.assertEqual(self.check(probe("grin explorer", parked=False)), ["title"])
        self.assertEqual(self.check(probe("grin explorer", parked=True)), ["parked"])

    def test_a_temporary_failure_raises_nothing_and_keeps_the_baseline(self):
        self.check(probe("grin explorer"), issuer="Let's Encrypt")
        self.assertEqual(self.check(probe(ok=False), issuer=None), [])
        self.assertEqual(self.check(probe(ok=False), issuer=None), [])
        self.assertEqual(self.check(probe("grin explorer"), issuer="Let's Encrypt"), [])
        row = self.conn.execute("SELECT title_text, cert_issuer FROM eco_check WHERE url_key = ?",
                                (KEY,)).fetchone()
        self.assertEqual(tuple(row), ("grin explorer", "lets encrypt"))


class AlertsTest(Base):

    def test_raise_once_dedupes_and_clear_rearms(self):
        a = alerts.raise_once(self.conn, "parked", KEY, "parked", "m", listing_key=KEY, now=NOW)
        self.assertIsNotNone(a)
        self.assertIsNone(alerts.raise_once(self.conn, "parked", KEY, "parked", "m", now=NOW + 3600))
        self.assertEqual(self.inbox_count(), 1)
        row = self.conn.execute("SELECT first_ts, last_ts, inbox_id FROM eco_alert").fetchone()
        self.assertEqual(tuple(row), (NOW, NOW + 3600, a))
        alerts.clear(self.conn, "parked", KEY)
        self.assertIsNotNone(alerts.raise_once(self.conn, "parked", KEY, "parked", "m", now=NOW))
        self.assertEqual(self.inbox_count(), 2)

    def test_system_items_carry_no_sender_and_do_not_use_the_public_quota(self):
        for i in range(70):
            alerts.raise_once(self.conn, "title", f"k{i}", "s", "m", now=NOW)
        r = self.conn.execute("SELECT kind, ip_hash, body_hash FROM eco_inbox LIMIT 1").fetchone()
        self.assertEqual(tuple(r), ("system", None, None))
        from gstats import inbox
        self.assertEqual(inbox.add_public(self.conn, "support", "hi", "", None, "h1", now=NOW), "ok")


class ExpiryTest(Base):

    def whois(self, expiry_ts, source, live_ts):
        self.conn.execute(
            "INSERT OR REPLACE INTO dns_seed_whois(host, expiry_ts, registered_ts, fetched_ts,"
            " source, live_ts) VALUES ('example.org', ?, NULL, ?, ?, ?)",
            (expiry_ts, NOW, source, live_ts))

    def caution(self, key=KEY):
        return self.item(key)["entry"].get("caution")

    def test_live_expiry_sets_an_audited_removable_caution_once(self):
        self.whois(NOW - DAY, "rdap", NOW - 60)
        self.assertEqual(self.check(probe("t")), ["expired"])
        self.assertEqual(self.caution(), ownership.AUTO_CAUTION)
        audit = self.conn.execute("SELECT actor, action, target FROM eco_audit").fetchall()
        self.assertEqual([tuple(a) for a in audit],
                         [("system:checker", "listing.auto_caution", "eco_override:" + KEY)])
        self.assertEqual(self.check(probe("t")), [])
        # The admin removes it; the next run does not put it back.
        store.set_override(self.conn, SITE, {"caution": ""}, "admin:t", shipped=self.shipped)
        self.check(probe("t"))
        self.assertIsNone(self.caution())

    def test_the_expired_item_names_a_coinciding_issuer_change(self):
        self.check(probe("t"), issuer="Let's Encrypt")
        self.whois(NOW - DAY, "rdap", NOW - 60)
        self.assertEqual(self.check(probe("t"), issuer="Sectigo"), ["expired"])
        msg = self.conn.execute("SELECT message FROM eco_inbox ORDER BY id DESC").fetchone()[0]
        self.assertIn("certificate issuer also changed", msg)

    def test_the_caution_reaches_the_page(self):
        self.whois(NOW - DAY, "whois", NOW)
        self.check(probe("t"))
        from gstats import render
        row = next(s for s in render.build(self.conn, shipped_dir=self.sb.bin)["services"]
                   if s["url"] == SITE)
        self.assertEqual(row["caution"], ownership.AUTO_CAUTION)

    def test_a_manual_date_never_sets_it(self):
        self.whois(NOW - DAY, "manual", None)
        self.assertEqual(self.check(probe("t")), [])
        self.assertIsNone(self.caution())
        stored = self.conn.execute("SELECT result_json FROM eco_check WHERE url_key = ?",
                                   (KEY,)).fetchone()[0]
        self.assertNotIn("expiry_str", json.loads(stored))  # a passed manual date is not shown

    def test_a_cached_date_that_passed_without_a_fresh_answer_never_sets_it(self):
        self.whois(NOW - DAY, "rdap", NOW - 30 * DAY)
        self.assertEqual(self.check(probe("t")), [])
        self.assertIsNone(self.caution())

    def test_the_operators_own_caution_is_kept(self):
        store.set_override(self.conn, SITE, {"caution": "Mine."}, "admin:t", shipped=self.shipped)
        self.whois(NOW - DAY, "rdap", NOW)
        self.assertEqual(self.check(probe("t")), ["expired"])
        self.assertEqual(self.caution(), "Mine.")

    def test_a_local_listing_gets_it_on_its_own_row(self):
        row = store.add_local(self.conn, "Local", "https://local.example.org", "Wallet",
                              "admin:t", shipped_dir=self.sb.bin)
        self.whois(NOW - DAY, "rdap", NOW)
        item = self.item(row["url_key"])
        info = {"expiry_ts": NOW - DAY, "source": "rdap", "live_ts": NOW, "domain": "example.org"}
        self.assertTrue(ownership.expiry(self.conn, item, info, now=NOW))
        self.assertEqual(self.caution(row["url_key"]), ownership.AUTO_CAUTION)

    def lapse_then_renew(self, registered, source="rdap", later=NOW + DAY):
        """The domain lapses (caution set), then a later live lookup reports it
        paid for another year with `registered` as its registration date."""
        self.whois(NOW - DAY, "rdap", NOW)
        self.assertEqual(self.check(probe("t")), ["expired"])
        self.conn.execute(
            "INSERT OR REPLACE INTO dns_seed_whois(host, expiry_ts, registered_ts, fetched_ts,"
            " source, live_ts) VALUES ('example.org', ?, ?, ?, ?, ?)",
            (later + 365 * DAY, registered, later, source, later if source != "manual" else None))
        return self.check(probe("t"), now=later)

    def test_a_renewal_by_the_same_registration_removes_the_caution(self):
        self.assertEqual(self.lapse_then_renew(NOW - 900 * DAY), ["renewed"])
        self.assertIsNone(self.caution())
        actions = [r[0] for r in self.conn.execute("SELECT action FROM eco_audit ORDER BY id")]
        self.assertEqual(actions, ["listing.auto_caution", "listing.auto_caution_clear"])
        self.assertEqual(self.check(probe("t"), now=NOW + 2 * DAY), [])  # once

    def test_a_registration_after_the_lapse_keeps_the_caution(self):
        self.assertEqual(self.lapse_then_renew(NOW + DAY // 2), ["reregistered"])
        self.assertEqual(self.caution(), ownership.AUTO_CAUTION)

    def test_an_unknown_registration_date_keeps_the_caution(self):
        self.assertEqual(self.lapse_then_renew(None), ["reregistered"])
        self.assertEqual(self.caution(), ownership.AUTO_CAUTION)

    def test_a_whois_renewal_keeps_the_caution(self):
        self.assertEqual(self.lapse_then_renew(NOW - 900 * DAY, source="whois"), [])
        self.assertEqual(self.caution(), ownership.AUTO_CAUTION)

    def test_a_caution_the_operator_rewrote_is_never_removed(self):
        self.whois(NOW - DAY, "rdap", NOW)
        self.check(probe("t"))
        store.set_override(self.conn, SITE, {"caution": "Sold, ask first."}, "admin:t",
                           shipped=self.shipped)
        self.conn.execute(
            "UPDATE dns_seed_whois SET expiry_ts = ?, registered_ts = ?, live_ts = ?",
            (NOW + 366 * DAY, NOW - 900 * DAY, NOW + DAY))
        self.assertEqual(self.check(probe("t"), now=NOW + DAY), [])
        self.assertEqual(self.caution(), "Sold, ask first.")

    def test_a_local_listing_gets_its_own_value_back(self):
        row = store.add_local(self.conn, "Local", "https://local.example.org", "Wallet",
                              "admin:t", shipped_dir=self.sb.bin)
        lapsed = {"expiry_ts": NOW - DAY, "source": "rdap", "live_ts": NOW,
                  "registered_ts": NOW - 900 * DAY, "domain": "example.org"}
        self.assertTrue(ownership.expiry(self.conn, self.item(row["url_key"]), lapsed, now=NOW))
        renewed = dict(lapsed, expiry_ts=NOW + 365 * DAY, live_ts=NOW + DAY)
        self.assertTrue(ownership.renewal(self.conn, self.item(row["url_key"]), renewed,
                                          now=NOW + DAY))
        self.assertIsNone(self.caution(row["url_key"]))

    def test_a_near_manual_date_is_raised_once_per_date(self):
        info = {"expiry_ts": NOW + 10 * DAY, "source": "manual"}
        self.assertIsNotNone(ownership.manual_date_due(self.conn, "gri.mw", info, now=NOW))
        self.assertIsNone(ownership.manual_date_due(self.conn, "gri.mw", info, now=NOW + 3600))
        far = {"expiry_ts": NOW + 31 * DAY, "source": "manual"}
        self.assertIsNone(ownership.manual_date_due(self.conn, "x.mw", far, now=NOW))
        live = {"expiry_ts": NOW + 10 * DAY, "source": "rdap"}
        self.assertIsNone(ownership.manual_date_due(self.conn, "y.org", live, now=NOW))
        self.assertEqual(self.inbox_count(), 1)


if __name__ == "__main__":
    unittest.main()
