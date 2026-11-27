"""Per-URL check results: eco_check (last result) and eco_check_hourly (roll-up).

The checker hands over one record per checked row after its network pass and
they are written in a single short transaction. `result` is the row exactly as
written into ecosystem.json, kept so the page can be rebuilt without a network
call.

The time of the last FULL run (every row probed) is kept apart from the
per-row times: an admin re-check of one row stores that row only, and must not
make the page's "Updated" stamp, or its stale-data banner, look fresher than
the rest of the data. Uptime windows come from eco_check_hourly, kept for
HOURLY_KEEP_DAYS.
"""

import json
import time

from . import settings
from .db import tx

LAST_RUN_KEY = "checker_last_run"
HOURLY_KEEP_DAYS = 35


def record(kind, key, url, ok, result, net=None, status_code=None, response_ms=None):
    """Build one record for store_results()."""
    return {"kind": kind, "url_key": key, "url": url, "net": net, "ok": bool(ok),
            "status_code": status_code, "response_ms": response_ms, "result": result}


def store_results(conn, records, now=None):
    now = int(now if now is not None else time.time())
    hour = now - now % 3600
    # One row per (kind, key) per run: a URL listed twice is still one check.
    unique = {(r["kind"], r["url_key"]): r for r in records}
    with tx(conn):
        for r in unique.values():
            ok = 1 if r["ok"] else 0
            conn.execute(
                """INSERT INTO eco_check(kind, url_key, url, net, checked_ts, ok, status_code,
                       response_ms, consecutive_fail, last_ok_ts, result_json)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(kind, url_key) DO UPDATE SET
                       url = excluded.url, net = excluded.net,
                       checked_ts = excluded.checked_ts, ok = excluded.ok,
                       status_code = excluded.status_code,
                       response_ms = excluded.response_ms,
                       consecutive_fail = CASE WHEN excluded.ok THEN 0
                                          ELSE eco_check.consecutive_fail + 1 END,
                       last_ok_ts = CASE WHEN excluded.ok THEN excluded.checked_ts
                                    ELSE eco_check.last_ok_ts END,
                       result_json = excluded.result_json""",
                (r["kind"], r["url_key"], r["url"], r["net"], now, ok, r["status_code"],
                 r["response_ms"], 0 if ok else 1, now if ok else None,
                 json.dumps(r["result"], separators=(",", ":"))))
            conn.execute(
                """INSERT INTO eco_check_hourly(kind, url_key, hour_ts, checks, fails)
                   VALUES (?, ?, ?, 1, ?)
                   ON CONFLICT(kind, url_key, hour_ts) DO UPDATE SET
                       checks = checks + 1, fails = fails + excluded.fails""",
                (r["kind"], r["url_key"], hour, 1 - ok))
        conn.execute("DELETE FROM eco_check_hourly WHERE hour_ts < ?",
                     (now - HOURLY_KEEP_DAYS * 86400,))


def last_results(conn, kind=None):
    """{(kind, url_key): row dict with `result` decoded}."""
    sql = "SELECT * FROM eco_check"
    args = ()
    if kind is not None:
        sql += " WHERE kind = ?"
        args = (kind,)
    out = {}
    for row in conn.execute(sql, args):
        d = {k: row[k] for k in row.keys()}
        d["result"] = json.loads(d.pop("result_json")) if row["result_json"] else None
        out[(row["kind"], row["url_key"])] = d
    return out


def mark_full_run(conn, now):
    """Record that every row was probed at `now` (the hourly checker only)."""
    settings.set_value(conn, LAST_RUN_KEY, int(now), "system:checker", now=now)


def last_full_run(conn, results=None):
    """Time of the last full run. Before the first run that records it, the
    newest stored probe time stands in (None when nothing was ever checked)."""
    value = settings.get(conn, LAST_RUN_KEY)
    if value is not None:
        try:
            return int(value)
        except ValueError:
            pass
    if results is None:
        results = last_results(conn)
    return max((r["checked_ts"] for r in results.values()), default=None)


def _pct(checks, fails):
    if not checks:
        return None
    return round(100.0 * (checks - fails) / checks, 1)


def uptime(conn, ref_ts):
    """{(kind, url_key): (pct over 7 days, pct over 30 days)} up to `ref_ts`:
    the share of stored checks that succeeded, None for a window with none."""
    w7, w30 = ref_ts - 7 * 86400, ref_ts - 30 * 86400
    out = {}
    for row in conn.execute(
            "SELECT kind, url_key,"
            " SUM(CASE WHEN hour_ts > ? THEN checks ELSE 0 END),"
            " SUM(CASE WHEN hour_ts > ? THEN fails ELSE 0 END),"
            " SUM(checks), SUM(fails)"
            " FROM eco_check_hourly WHERE hour_ts > ? AND hour_ts <= ?"
            " GROUP BY kind, url_key", (w7, w7, w30, ref_ts)):
        out[(row[0], row[1])] = (_pct(row[2], row[3]), _pct(row[4], row[5]))
    return out
