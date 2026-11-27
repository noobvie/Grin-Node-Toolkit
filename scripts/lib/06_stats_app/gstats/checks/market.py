"""Exchange market checks: when did the GRIN pair last trade, how much traded in
24 hours, and are deposits open, read from the exchange's own public API.

One small adapter per exchange, and only for an exchange whose public API was
confirmed in its own documentation. A listed exchange with no adapter is shown
as "market not checked": nothing is guessed, and a field an API does not expose
stays None (the page then leaves it out).

Adapters:
- Gate.io (gate.com / gate.io). API reference: https://www.gate.com/docs/developers/apiv4/
  (the same schemas are in github.com/gateio/gateapi-python docs/). Base URL
  https://api.gateio.ws/api/v4, all three calls public ("No authorization required"):
    GET /spot/tickers?currency_pair=GRIN_USDT   -> [{currency_pair, last, base_volume,
        quote_volume, ...}]; base_volume / quote_volume = 24 h volume in GRIN / USDT.
    GET /spot/trades?currency_pair=GRIN_USDT&limit=1 -> [{create_time (epoch s), ...}];
        the docs say it queries the last 30 days by default, so an empty list
        means no trade in the last 30 days.
    GET /spot/currencies/GRIN -> {delisted, trade_disabled, chains: [{name,
        deposit_disabled}], ...}; deposits are open when a chain accepts them.
- NoirTrade, CexSwap, AnonKYC, OrkoSwap, nonlogs.io: no public API documentation
  could be confirmed, so they are not checked.

Probing is network only (no database), runs once an hour, makes three small GET
requests per adapter with the shared generic User-Agent, and reads at most
READ_MAX bytes of each answer. A failed call leaves that field None (a failed
trades call makes `stale` None: unknown, never "no trade"); when every call
fails, MarketError is raised and the stored result stays as it was.
"""

import json
import math
import re
import time
import urllib.parse
import urllib.request

from . import NO_REDIRECT_OPENER, USER_AGENT
from .http import site_domain

STALE_DAYS = 30
READ_MAX = 262144
TIMEOUT = 10
_UNIT_RE = re.compile(r"^[A-Z0-9]{1,10}$")
_FUTURE_SLACK = 86400


class MarketError(Exception):
    pass


def fetch_json(url, timeout=TIMEOUT):
    """GET `url` and decode the JSON answer. The URLs are fixed constants of an
    adapter, never operator or visitor input."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT,
                                               "Accept": "application/json"})
    with NO_REDIRECT_OPENER.open(req, timeout=timeout) as resp:
        raw = resp.read(READ_MAX + 1)
    if len(raw) > READ_MAX:
        raise MarketError("answer too large")
    return json.loads(raw.decode("utf-8"))


def _number(value):
    """A finite non-negative float from a JSON number or numeric string, else None."""
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        out = float(value)
    except ValueError:
        return None
    return out if math.isfinite(out) and out >= 0 else None


def _epoch(value, now):
    """A positive integer time that is not in the future, else None."""
    if isinstance(value, bool) or not isinstance(value, (int, str)):
        return None
    try:
        out = int(value)
    except ValueError:
        return None
    return out if 0 < out <= now + _FUTURE_SLACK else None


# ── Gate.io ───────────────────────────────────────────────────────────────────

GATE_API = "https://api.gateio.ws/api/v4"
GATE_PAIR = "GRIN_USDT"
GATE_COIN = "GRIN"


def _gate_ticker(data):
    rows = data if isinstance(data, list) else None
    if rows is None:
        raise MarketError("ticker answer is not a list")
    for r in rows:
        if isinstance(r, dict) and r.get("currency_pair") == GATE_PAIR:
            return _number(r.get("base_volume")), _number(r.get("quote_volume"))
    return None, None


def _gate_trades(data, now):
    """(last trade time or None, True when the answer proves no trade in 30 days)."""
    if not isinstance(data, list):
        raise MarketError("trades answer is not a list")
    if not data:
        return None, True
    times = [_epoch(r.get("create_time"), now) for r in data if isinstance(r, dict)]
    times = [t for t in times if t is not None]
    return (max(times), False) if times else (None, None)


def _gate_deposit(data):
    """'open' / 'closed' / None. Per chain when the answer lists chains, else the
    coin's own deposit_disabled flag; anything not a plain boolean is unknown."""
    if not isinstance(data, dict):
        raise MarketError("currency answer is not an object")
    chains = data.get("chains")
    if isinstance(chains, list) and chains:
        flags = [c.get("deposit_disabled") if isinstance(c, dict) else None for c in chains]
        if not all(isinstance(f, bool) for f in flags):
            return None
        return "closed" if all(flags) else "open"
    flag = data.get("deposit_disabled")
    if isinstance(flag, bool):
        return "closed" if flag else "open"
    return None


def gate(fetch, now):
    out = {"pair": GATE_PAIR, "base_unit": GATE_COIN, "quote_unit": "USDT",
           "last_trade_ts": None, "no_trade_30d": None, "volume_base": None,
           "volume_quote": None, "deposit": None}
    answered = 0
    try:
        out["volume_base"], out["volume_quote"] = _gate_ticker(
            fetch(f"{GATE_API}/spot/tickers?currency_pair={GATE_PAIR}"))
        answered += 1
    except (MarketError, OSError, ValueError):
        pass
    try:
        out["last_trade_ts"], out["no_trade_30d"] = _gate_trades(
            fetch(f"{GATE_API}/spot/trades?currency_pair={GATE_PAIR}&limit=1"), now)
        answered += 1
    except (MarketError, OSError, ValueError):
        pass
    try:
        out["deposit"] = _gate_deposit(fetch(f"{GATE_API}/spot/currencies/{GATE_COIN}"))
        answered += 1
    except (MarketError, OSError, ValueError):
        pass
    if not answered:
        raise MarketError("no answer from the exchange API")
    return out


# Registrable domain of the listing's address -> adapter.
ADAPTERS = {"gate.com": gate, "gate.io": gate}


def adapter_for(url):
    host = urllib.parse.urlparse(url or "").hostname
    return ADAPTERS.get(site_domain(host)) if host else None


def is_stale(result, now):
    """True when the exchange's own data shows no trade for STALE_DAYS, False
    when it shows a trade inside them, None when the trades call gave nothing
    usable: a failed call says nothing about trading either way."""
    if result.get("no_trade_30d") is True:
        return True
    last = result.get("last_trade_ts")
    if isinstance(last, int) and not isinstance(last, bool):
        return now - last >= STALE_DAYS * 86400
    return None


def check(url, now=None, fetch=fetch_json):
    """The stored market result for a listing, None when it has no adapter.
    Raises MarketError when the exchange answered nothing usable."""
    adapter = adapter_for(url)
    if adapter is None:
        return None
    now = int(now if now is not None else time.time())
    result = adapter(fetch, now)
    result["checked_ts"] = now
    result["stale"] = is_stale(result, now)
    return result


def public_view(stored):
    """What ecosystem.json carries for a listing: only validated values, so a
    hand-edited or corrupt stored row cannot put text where the page expects a
    number. None when there is no usable stored result."""
    r = stored.get("result") if isinstance(stored, dict) else None
    if not isinstance(r, dict):
        return None
    now = _epoch(r.get("checked_ts"), 2 ** 40)
    if now is None:
        return None
    last = _epoch(r.get("last_trade_ts"), now)
    units = [u if isinstance(u, str) and _UNIT_RE.match(u) else None
             for u in (r.get("base_unit"), r.get("quote_unit"))]
    deposit = r.get("deposit") if r.get("deposit") in ("open", "closed") else None
    stale = r.get("stale") if isinstance(r.get("stale"), bool) else None
    return {"checked_ts": now, "last_trade_ts": last, "stale": stale,
            "volume_base": _number(r.get("volume_base")), "base_unit": units[0],
            "volume_quote": _number(r.get("volume_quote")), "quote_unit": units[1],
            "deposit": deposit}
