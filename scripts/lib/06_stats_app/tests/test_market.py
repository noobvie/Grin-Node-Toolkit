"""Exchange market checks (gstats.checks.market) on recorded API answers: what
each field means, malformed and missing fields, the 30-day rule and its inbox
item, the validated copy that reaches ecosystem.json, and that an exchange with
no confirmed API is never probed. No test touches the network.

The fixtures under fixtures/market/ are answers recorded from api.gateio.ws on
2026-11-23 (only the trade time was moved next to the frozen test clock).
"""

import contextlib
import io
import json
import os
import unittest
import urllib.error

from tests import common

from gstats import check_results, db as gdb, render, store
from gstats.checks import init_legacy_tables, market, runner
from gstats.urlkey import url_key

NOW = common.T_NOW
DAY = 86400
GATE_URL = "https://www.gate.com/trade/GRIN_USDT"
GATE_KEY = url_key(GATE_URL)
FIX = os.path.join(os.path.dirname(__file__), "fixtures", "market")


def fixture(name):
    with open(os.path.join(FIX, name), encoding="utf-8") as f:
        return json.load(f)


class FakeApi:
    """A fetch() that answers from a dict keyed by URL path; records every call.
    A value that is an Exception instance is raised instead."""

    def __init__(self, answers):
        self.answers = answers
        self.calls = []

    def __call__(self, url, timeout=None):
        self.calls.append(url)
        for path, value in self.answers.items():
            if url.startswith("https://api.gateio.ws/api/v4" + path):
                if isinstance(value, Exception):
                    raise value
                return value
        raise AssertionError(f"unexpected request {url}")


def gate_answers(**over):
    answers = {"/spot/tickers": fixture("gate_tickers.json"),
               "/spot/trades": fixture("gate_trades.json"),
               "/spot/currencies/GRIN": fixture("gate_currency.json")}
    answers.update(over)
    return answers


def probe(**over):
    return market.check(GATE_URL, NOW, fetch=FakeApi(gate_answers(**over)))


class GateAdapterTest(unittest.TestCase):

    def test_recorded_answers(self):
        r = probe()
        self.assertEqual(r["pair"], "GRIN_USDT")
        self.assertEqual(r["last_trade_ts"], 1794999000)
        self.assertEqual(r["volume_base"], 162077.72)
        self.assertEqual(r["volume_quote"], 1874.1446488)
        self.assertEqual((r["base_unit"], r["quote_unit"]), ("GRIN", "USDT"))
        self.assertEqual(r["deposit"], "open")
        self.assertIs(r["no_trade_30d"], False)
        self.assertIs(r["stale"], False)
        self.assertEqual(r["checked_ts"], NOW)

    def test_three_public_gets_only(self):
        api = FakeApi(gate_answers())
        market.check(GATE_URL, NOW, fetch=api)
        self.assertEqual(len(api.calls), 3)
        self.assertTrue(all(c.startswith("https://api.gateio.ws/api/v4/spot/") for c in api.calls))

    def test_gate_io_domain_matches_too(self):
        self.assertIs(market.adapter_for("https://www.gate.io/trade/GRIN_USDT"), market.gate)
        self.assertIs(market.adapter_for("https://gate.com/"), market.gate)

    def test_deposit_closed_when_every_chain_is_closed(self):
        cur = fixture("gate_currency.json")
        cur["chains"][0]["deposit_disabled"] = True
        self.assertEqual(probe(**{"/spot/currencies/GRIN": cur})["deposit"], "closed")

    def test_deposit_open_when_any_chain_is_open(self):
        cur = fixture("gate_currency.json")
        cur["chains"] = [{"name": "A", "deposit_disabled": True},
                         {"name": "B", "deposit_disabled": False}]
        self.assertEqual(probe(**{"/spot/currencies/GRIN": cur})["deposit"], "open")

    def test_deposit_unknown_when_flags_are_not_booleans(self):
        for chains in ([{"name": "A", "deposit_disabled": "false"}],
                       [{"name": "A"}], ["x"], [{"deposit_disabled": None}]):
            cur = {"currency": "GRIN", "chains": chains}
            self.assertIsNone(probe(**{"/spot/currencies/GRIN": cur})["deposit"], chains)

    def test_deposit_falls_back_to_the_coin_flag_without_chains(self):
        cur = {"currency": "GRIN", "deposit_disabled": True}
        self.assertEqual(probe(**{"/spot/currencies/GRIN": cur})["deposit"], "closed")
        self.assertIsNone(probe(**{"/spot/currencies/GRIN": {"currency": "GRIN"}})["deposit"])

    def test_missing_ticker_fields_stay_none(self):
        r = probe(**{"/spot/tickers": [{"currency_pair": "GRIN_USDT", "last": "0.01"}]})
        self.assertIsNone(r["volume_base"])
        self.assertIsNone(r["volume_quote"])
        self.assertEqual(r["last_trade_ts"], 1794999000)  # the other calls still count

    def test_ticker_for_another_pair_is_ignored(self):
        other = [{"currency_pair": "BTC_USDT", "base_volume": "9", "quote_volume": "9"}]
        self.assertIsNone(probe(**{"/spot/tickers": other})["volume_base"])

    def test_malformed_numbers_become_none(self):
        for bad in ("abc", "NaN", "inf", "-5", None, True, [], {}, ""):
            t = [{"currency_pair": "GRIN_USDT", "base_volume": bad, "quote_volume": bad}]
            r = probe(**{"/spot/tickers": t})
            self.assertIsNone(r["volume_base"], bad)
            self.assertIsNone(r["volume_quote"], bad)

    def test_malformed_trade_time_is_unknown_not_stale(self):
        for bad in (None, "x", "0", "-4", True, [], str(NOW + 10 * DAY)):
            r = probe(**{"/spot/trades": [{"create_time": bad}]})
            self.assertIsNone(r["last_trade_ts"], bad)
            self.assertIsNone(r["no_trade_30d"], bad)
            self.assertIsNone(r["stale"], bad)

    def test_a_failed_call_leaves_only_its_fields_empty(self):
        r = probe(**{"/spot/trades": urllib.error.URLError("down")})
        self.assertIsNone(r["last_trade_ts"])
        self.assertEqual(r["volume_base"], 162077.72)
        self.assertEqual(r["deposit"], "open")
        self.assertIsNone(r["stale"])  # unknown, never "trading" or "no trade"

    def test_wrong_shape_answers_count_as_failed_calls(self):
        r = probe(**{"/spot/tickers": {"label": "INVALID"}, "/spot/trades": "nope"})
        self.assertIsNone(r["volume_base"])
        self.assertIsNone(r["last_trade_ts"])
        self.assertEqual(r["deposit"], "open")

    def test_nothing_answered_raises(self):
        err = OSError("unreachable")
        with self.assertRaises(market.MarketError):
            probe(**{"/spot/tickers": err, "/spot/trades": err, "/spot/currencies/GRIN": err})
        with self.assertRaises(market.MarketError):
            probe(**{"/spot/tickers": "x", "/spot/trades": 3, "/spot/currencies/GRIN": []})

    def test_bad_json_is_a_failed_call(self):
        err = ValueError("bad json")
        r = probe(**{"/spot/tickers": err})
        self.assertIsNone(r["volume_base"])


class ThirtyDayRuleTest(unittest.TestCase):

    def test_empty_trade_list_means_no_trade_in_30_days(self):
        r = probe(**{"/spot/trades": []})
        self.assertIs(r["no_trade_30d"], True)
        self.assertIsNone(r["last_trade_ts"])
        self.assertIs(r["stale"], True)

    def test_old_last_trade_is_stale_at_exactly_30_days(self):
        for age, stale in ((30 * DAY - 1, False), (30 * DAY, True), (90 * DAY, True)):
            r = probe(**{"/spot/trades": [{"create_time": str(NOW - age)}]})
            self.assertIs(r["stale"], stale, age)

    def test_recent_trade_is_not_stale(self):
        self.assertIs(probe(**{"/spot/trades": [{"create_time": str(NOW - 60)}]})["stale"], False)

    def test_is_stale_ignores_missing_data(self):
        self.assertIsNone(market.is_stale({}, NOW))
        self.assertIsNone(market.is_stale({"last_trade_ts": None, "no_trade_30d": None}, NOW))


class NoAdapterTest(unittest.TestCase):

    def test_exchanges_without_a_confirmed_api_are_not_probed(self):
        for url in ("https://noirtrade.com/trade?pair=GRIN_BTC", "https://cexswap.cc/trade/GRIN-USDT",
                    "https://anonkyc.com/trade/GRIN_USDT", "https://orkoswap.io/#trade/GRIN-USDT",
                    "https://nonlogs.io/", "https://evilgate.com.example.org/", "", None):
            self.assertIsNone(market.adapter_for(url), url)
            api = FakeApi({})
            self.assertIsNone(market.check(url, NOW, fetch=api))
            self.assertEqual(api.calls, [])


class FetchTest(unittest.TestCase):

    def test_generic_user_agent_and_size_cap(self):
        from unittest import mock
        seen = {}

        class Resp:
            def __init__(self, body):
                self.body = body

            def read(self, n=-1):
                return self.body[:n]

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def fake_open(req, timeout=None):
            seen["ua"] = req.get_header("User-agent")
            seen["timeout"] = timeout
            return Resp(seen["body"])

        with mock.patch.object(market.NO_REDIRECT_OPENER, "open", fake_open):
            seen["body"] = b'{"a": 1}'
            self.assertEqual(market.fetch_json("https://api.gateio.ws/api/v4/x"), {"a": 1})
            self.assertEqual(seen["ua"], "grin-ecosystem-checker/1.0")
            self.assertEqual(seen["timeout"], market.TIMEOUT)
            seen["body"] = b"x" * (market.READ_MAX + 5)
            with self.assertRaises(market.MarketError):
                market.fetch_json("https://api.gateio.ws/api/v4/x")


class PublicViewTest(unittest.TestCase):

    def stored(self, **over):
        result = probe()
        result.update(over)
        return {"result": result}

    def test_clean_result_passes_through(self):
        v = market.public_view(self.stored())
        self.assertEqual(v["last_trade_ts"], 1794999000)
        self.assertEqual(v["deposit"], "open")
        self.assertEqual(v["base_unit"], "GRIN")
        self.assertIs(v["stale"], False)

    def test_hostile_fields_never_pass(self):
        evil = "<img src=x onerror=alert(1)>"
        v = market.public_view(self.stored(
            last_trade_ts=evil, volume_base=evil, volume_quote=[evil], base_unit=evil,
            quote_unit="grin; drop", deposit=evil, stale=evil))
        self.assertIsNone(v["last_trade_ts"])
        self.assertIsNone(v["volume_base"])
        self.assertIsNone(v["volume_quote"])
        self.assertIsNone(v["base_unit"])
        self.assertIsNone(v["quote_unit"])
        self.assertIsNone(v["deposit"])
        self.assertIsNone(v["stale"])
        self.assertNotIn("<", json.dumps(v))

    def test_unusable_rows_give_none(self):
        for stored in (None, {}, {"result": None}, {"result": "x"}, {"result": {}},
                       {"result": {"checked_ts": "x"}}):
            self.assertIsNone(market.public_view(stored), stored)


class StoreAndRenderTest(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        self._quiet = contextlib.ExitStack()
        self._quiet.enter_context(contextlib.redirect_stderr(io.StringIO()))
        self._quiet.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.conn = gdb.connect()
        init_legacy_tables(self.conn)
        store.add_local(self.conn, "Gate.io", GATE_URL, "Exchange", "admin:t",
                        confirm_category=True, now=NOW - DAY)
        self.svc = [{"category": "Exchange", "name": "Gate.io", "url": GATE_URL},
                    {"category": "Exchange", "name": "NoirTrade",
                     "url": "https://noirtrade.com/trade?pair=GRIN_BTC"},
                    {"category": "Wallet", "name": "W", "url": "https://gate.com/wallet"}]

    def tearDown(self):
        self._quiet.close()
        self.conn.close()
        self.sb.close()

    def inbox(self):
        return [dict(r) for r in self.conn.execute(
            "SELECT * FROM eco_inbox WHERE kind = 'system' ORDER BY id")]

    def run_hour(self, now, **over):
        found = runner.probe_markets(self.svc, now, fetch=FakeApi(gate_answers(**over)))
        runner.finish_markets(self.conn, self.svc, found, now)
        return found

    def test_only_exchanges_with_an_adapter_are_probed(self):
        found = self.run_hour(NOW)
        self.assertEqual(list(found), [GATE_KEY])
        self.assertEqual(self.conn.execute(
            "SELECT COUNT(*) FROM eco_check WHERE kind = 'market'").fetchone()[0], 1)

    def test_probe_failure_is_soft_and_keeps_the_stored_result(self):
        self.run_hour(NOW)
        err = OSError("down")
        found = runner.probe_markets(self.svc, NOW + 3600, fetch=FakeApi(
            gate_answers(**{"/spot/tickers": err, "/spot/trades": err,
                            "/spot/currencies/GRIN": err})))
        self.assertEqual(found, {})
        runner.finish_markets(self.conn, self.svc, found, NOW + 3600)
        row = check_results.last_results(self.conn, "market")[("market", GATE_KEY)]
        self.assertEqual(row["checked_ts"], NOW)

    def test_no_trade_for_30_days_raises_one_inbox_item_once(self):
        old = [{"create_time": str(NOW - 45 * DAY)}]
        self.run_hour(NOW, **{"/spot/trades": old})
        self.run_hour(NOW + 3600, **{"/spot/trades": old})
        items = self.inbox()
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["listing_key"], GATE_KEY)
        self.assertIn("no GRIN trade since", items[0]["message"])
        self.assertIn("Gate.io", items[0]["message"])

    def test_an_empty_trade_list_alerts_too(self):
        self.run_hour(NOW, **{"/spot/trades": []})
        items = self.inbox()
        self.assertEqual(len(items), 1)
        self.assertIn("in the last 30 days", items[0]["message"])

    def test_healthy_market_raises_nothing_and_a_recovery_re_arms(self):
        self.run_hour(NOW)
        self.assertEqual(self.inbox(), [])
        dead = [{"create_time": str(NOW - 50 * DAY)}]
        self.run_hour(NOW + 3600, **{"/spot/trades": dead})
        self.assertEqual(len(self.inbox()), 1)
        self.run_hour(NOW + 7200)  # trades again: cleared
        self.run_hour(NOW + 10800, **{"/spot/trades": dead})
        self.assertEqual(len(self.inbox()), 2)

    def test_a_failed_trades_call_never_raises_the_alert(self):
        self.run_hour(NOW, **{"/spot/trades": OSError("x")})
        self.assertEqual(self.inbox(), [])

    def test_a_failed_trades_call_between_two_stale_hours_neither_clears_nor_repeats(self):
        # The other two calls answer, so a result is stored; the trades part is
        # unknown, which must not read as "trading again" (badge gone, alert
        # cleared, then a second inbox item for the same stall).
        dead = [{"create_time": str(NOW - 50 * DAY)}]
        self.run_hour(NOW, **{"/spot/trades": dead})
        self.run_hour(NOW + 3600, **{"/spot/trades": OSError("x")})
        doc = render.build(self.conn, shipped_dir=self.sb.bin, updated=NOW + 3600)
        row = [s for s in doc["services"] if s["name"] == "Gate.io"][0]
        self.assertIsNone(row["market"]["stale"])
        self.run_hour(NOW + 7200, **{"/spot/trades": dead})
        self.assertEqual(len(self.inbox()), 1)

    def test_render_carries_a_validated_market_block(self):
        self.run_hour(NOW)
        doc = render.build(self.conn, shipped_dir=self.sb.bin, updated=NOW)
        by_url = {s["url"]: s for s in doc["services"]}
        m = by_url[store.normalize_url(GATE_URL)]["market"]
        self.assertEqual(m["last_trade_ts"], 1794999000)
        self.assertEqual(m["volume_base"], 162077.72)
        self.assertEqual(m["deposit"], "open")
        self.assertIs(m["stale"], False)
        self.assertNotIn("market", [s for s in doc["services"] if s["category"] == "Wallet"][0])

    def test_render_marks_a_stale_market(self):
        self.run_hour(NOW, **{"/spot/trades": []})
        doc = render.build(self.conn, shipped_dir=self.sb.bin, updated=NOW)
        row = [s for s in doc["services"] if s["name"] == "Gate.io"][0]
        self.assertIs(row["market"]["stale"], True)

    def test_exchange_without_a_result_has_no_market_key(self):
        doc = render.build(self.conn, shipped_dir=self.sb.bin, updated=NOW)
        for s in doc["services"]:
            self.assertNotIn("market", s)

    def test_corrupt_stored_result_is_dropped_by_render(self):
        self.run_hour(NOW)
        self.conn.execute("UPDATE eco_check SET result_json = ? WHERE kind = 'market'",
                          (json.dumps({"checked_ts": "x", "volume_base": "<b>"}),))
        doc = render.build(self.conn, shipped_dir=self.sb.bin, updated=NOW)
        row = [s for s in doc["services"] if s["name"] == "Gate.io"][0]
        self.assertNotIn("market", row)


if __name__ == "__main__":
    unittest.main()
