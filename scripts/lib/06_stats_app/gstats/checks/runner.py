"""One listing's check from probe to stored result, shared by the hourly run and
the admin's single-row re-check.

probe_service() is network only (the checker runs it in worker threads);
finish_service() and after_store() use the database and run on the thread
that owns the connection. A re-check stores its row like the hourly run does
but never moves the time of the last full run, which is what the page's
"Updated" stamp and its stale-data banner report.
"""

import sys
import time
import urllib.parse
from datetime import datetime, timezone

from .. import alerts, check_results, config, store
from ..urlkey import url_key
from . import domain, http, init_legacy_tables, market, ownership


class RecheckError(Exception):
    pass


def probe_service(svc):
    """{ok, code, ms, extra, fp}: the network part of one listing's check."""
    url = svc["url"]
    svc_type = svc.get("type", "http")
    fp = None
    if svc_type == "github":
        ok, code, ms, extra = http.check_github(url)
    elif svc_type == "gitea":
        ok, code, ms, extra = http.check_gitea(url)
    elif svc_type == "stock":
        ok, code, ms, extra = http.check_stock(url)
        if ok and "in_stock" in svc:  # hardcoded override takes precedence
            extra["in_stock"] = svc["in_stock"]
    else:
        p = http.site_probe(url)
        ok, code, ms, extra = p["ok"], p["status_code"], p["response_ms"], {}
        if ok:
            parsed = urllib.parse.urlparse(url)
            issuer = None
            if parsed.scheme == "https" and parsed.hostname:
                issuer = http.cert_issuer(parsed.hostname, parsed.port or 443)
            fp = ownership.fingerprint(p, issuer)
    return {"ok": ok, "code": code, "ms": ms, "extra": extra, "fp": fp}


def _history(conn, url, ok, now):
    """Whole days since the URL was first seen up (None while it is down)."""
    row = conn.execute("SELECT first_seen_ok FROM ecosystem_service_history WHERE url=?",
                       (url,)).fetchone()
    if not ok:
        return None
    if row:
        conn.execute("UPDATE ecosystem_service_history SET last_seen_ok=? WHERE url=?",
                     (now, url))
        first_seen = row[0]
    else:
        conn.execute("INSERT INTO ecosystem_service_history VALUES (?,?,?)", (url, now, now))
        first_seen = now
    return max(0, (now - first_seen) // 86400)


def finish_service(conn, svc, probe, now, manual):
    """(page row, check_results record, expiry info or None)."""
    ok = probe["ok"]
    row = {
        "category":    svc["category"],
        "name":        svc["name"],
        "url":         svc["url"],
        "type":        svc.get("type", "http"),
        "since":       svc.get("since"),
        "verified":    svc.get("verified") is True,
        "caution":     (svc["caution"].strip()[:300] or None)
                       if isinstance(svc.get("caution"), str) else None,
        "ok":          ok,
        "status_code": probe["code"],
        "response_ms": probe["ms"] if ok else None,
        "uptime_days": _history(conn, svc["url"], ok, now),
    }
    if svc.get("experimental") is True:
        row["experimental"] = True
    row.update(probe["extra"])  # git_tag, git_date, git_kind, activity_date, in_stock
    info = None
    # Registration/expiry dates for every listing on a domain (repos excepted)
    if row.get("category") != "Development progress":
        try:
            reg = domain.registrable_domain(urllib.parse.urlparse(svc["url"]).hostname or "")
            info = domain.lookup(conn, reg, manual, now)
            info["domain"] = reg
            if not row.get("since") and info["registered_ts"]:
                row["registered_str"] = datetime.fromtimestamp(
                    info["registered_ts"], tz=timezone.utc).strftime("%b %Y")
            if info["expiry_ts"]:
                exp_str, exp_days, _ = domain.format_expiry(info["expiry_ts"], None, now)
                row["expiry_str"] = exp_str
                row["expiry_days"] = exp_days
                row["expiry_source"] = info["source"]
        except Exception as exc:
            print(f"[WARN] expiry lookup failed for {svc['url']}: {exc}", file=sys.stderr)
            info = None
    record = check_results.record("service", url_key(svc["url"]), svc["url"], ok, row,
                                  status_code=probe["code"], response_ms=row["response_ms"])
    return row, record, info


def after_store(conn, svc, probe, info, now, item=None, shipped=None):
    """The checks that compare with earlier runs; run once the row's result is
    stored. `item` is the store.listings() item (None for a toolkit service from
    the environment, which has no listing to put a caution on). A failure is
    logged and never stops the run."""
    key = url_key(svc["url"])
    try:
        if probe.get("fp"):
            ownership.evaluate(conn, key, svc["url"], svc["name"], probe["fp"], now=now)
        if info:
            if item is not None and item.get("entry") is not None:
                ownership.expiry(conn, item, info, now=now, shipped=shipped)
                ownership.renewal(conn, item, info, now=now, shipped=shipped)
            ownership.manual_date_due(conn, info["domain"], info, now=now)
    except Exception as exc:
        print(f"[WARN] change checks failed for {svc['url']}: {exc}", file=sys.stderr)


def recheck(conn, key, shipped_dir=None, now=None):
    """Check one listing now, store its result and return its page row. Raises
    RecheckError when `key` is not a live listing."""
    now = int(now if now is not None else time.time())
    shipped_dir = shipped_dir or config.shipped_dir()
    try:
        shipped = store.load_all_shipped(shipped_dir)
    except store.ShippedLoadError as exc:
        raise RecheckError(f"The shipped listings cannot be read: {exc}") from exc
    item = next((x for x in store.listings(conn, shipped) if x["key"] == key), None)
    if item is None or item["entry"] is None:
        raise RecheckError("That listing no longer exists.")
    init_legacy_tables(conn)
    svc = item["entry"]
    probe = probe_service(svc)
    row, record, info = finish_service(conn, svc, probe, now, domain.load_manual(shipped_dir))
    check_results.store_results(conn, [record], now=now)
    after_store(conn, svc, probe, info, now, item=item, shipped=shipped)
    return row


def probe_markets(services, now, fetch=None):
    """{url_key: result} for every Exchange listing with a market adapter: network
    only, one exchange after another (a few small GETs each). An exchange that
    answers nothing is left out, so its stored result stays as it was."""
    out = {}
    for svc in services:
        if svc.get("category") != "Exchange" or market.adapter_for(svc.get("url")) is None:
            continue
        try:
            kwargs = {"fetch": fetch} if fetch else {}
            result = market.check(svc["url"], now, **kwargs)
        except (market.MarketError, OSError, ValueError) as exc:
            print(f"[WARN] market check failed for {svc['url']}: {exc}", file=sys.stderr)
            continue
        if result is not None:
            out[url_key(svc["url"])] = result
    return out


def finish_markets(conn, services, results, now):
    """Store each market result and raise (or clear) the "no trade for 30 days"
    inbox item. The item is raised once per last-trade day; a market seen trading
    again clears it, so a later stall alerts again. A run whose trades call gave
    nothing usable (stale None) neither raises nor clears: it saw nothing."""
    names = {url_key(s["url"]): s for s in services}
    records = [check_results.record("market", key, names[key]["url"], True, result)
               for key, result in results.items() if key in names]
    if records:
        check_results.store_results(conn, records, now=now)
    for key, result in results.items():
        if key not in names:
            continue
        if result["stale"] is None:
            continue
        if result["stale"]:
            last = result.get("last_trade_ts")
            day = (datetime.fromtimestamp(last, tz=timezone.utc).strftime("%Y-%m-%d")
                   if last else None)
            since = f"since {day}" if day else f"in the last {market.STALE_DAYS} days"
            alerts.raise_once(
                conn, "market_stale", key, day or "none",
                f"{names[key]['name']}: no GRIN trade {since}, according to the exchange's "
                "own API. The listing shows an amber badge; check whether the market is dead.",
                listing_key=key, now=now)
        else:
            alerts.clear(conn, "market_stale", key)
