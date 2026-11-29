"""ecosystem.json from the store and the last stored check results: no network.

The checker probes and stores one result per URL (gstats.check_results); this
module lays the operator's current choices over those results and writes the
page's data file. An admin change therefore shows on the page at once, in well
under a second, and the hourly run goes through the same code, so the two can
never disagree about what the page holds.

What is laid over a stored result: name, category, since, type, verified and
caution of the listing (the checker's last probe may predate the edit), the
verified flag of a community node, and the category display names and order.
A listing or node that has never been probed (just added), or whose stored
result is more than STALE_AFTER older than the newest probe (it was hidden or
removed, so the hourly run skipped it, then shown again), is emitted with `ok`
false and `pending` true until the next run. `updated` is the newest stored
full-run time (gstats.check_results.last_full_run), never "now" and never a
single-row re-check (None before the first run): the page's stale-data banner
must report when the network was last asked about every row, not when the admin
last clicked.

An Exchange row with a stored market result (gstats.checks.market) carries it as
`market`, validated field by field; an exchange without one has no key and the
page says "market not checked".

Derived per row at render time (never stored, so a re-render can recompute
them): `state` ('up' | 'unstable' | 'down' | 'pending'), where a row that was up
before is 'unstable', not 'down', until FLAP_FAILS checks in a row failed;
`checked_ts`; `uptime_7d` / `uptime_30d` (percent of stored checks that
succeeded); `unmaintained` for repositories with no release or commit for
UNMAINTAINED_DAYS; and for nodes `blocks_behind` / `sync` against the network
tip (gstats.checks.node), a 'stuck' node being 'down'. `ok` stays the raw
result of the last probe.

A stored node result holds what a community node's own API answered: the
numbers the page writes into HTML (tip height, response time) are passed only
when they are plain non-negative integers, on every path into the document.
"""

import json
import os
import re
import sqlite3
import urllib.parse
from datetime import datetime, timezone

from . import categories, check_results, community, config, jsonfile, publish, store
from .checks import market, node as node_checks
from .urlkey import url_key

SEED_PORTS = {"mainnet": 3414, "testnet": 13414}
STALE_AFTER = 2 * 3600
FLAP_FAILS = 3
UNMAINTAINED_DAYS = 365
NUMERIC_FIELDS = ("tip_height", "response_ms", "status_code", "expiry_days", "uptime_days",
                  "checked_ts", "blocks_behind")
REPO_TYPES = ("github", "gitea")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

TOOLKIT_SERVICES = (
    ("GRIN_DROP_URL",        "Grin Drop"),
    ("GRIN_WASM_URL",        "WASM Wallet"),
    ("GRIN_WOOCOMMERCE_URL", "WooCommerce Gateway"),
)


class RenderError(Exception):
    pass


def toolkit_services():
    """Operator-deployed toolkit services named in the environment."""
    out = []
    for env_var, label in TOOLKIT_SERVICES:
        url = os.environ.get(env_var, "").strip()
        if url:
            out.append({"category": "Toolkit", "name": label, "url": url, "since": None})
    return out


def _load_object(directory, filename):
    try:
        with open(os.path.join(directory, filename), encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as exc:
        raise RenderError(f"{filename}: {exc}") from exc
    if not isinstance(data, dict):
        raise RenderError(f"{filename}: expected a JSON object")
    return data


def _caution_text(svc):
    if isinstance(svc.get("caution"), str):
        return svc["caution"].strip()[:300] or None
    return None


def _count(value):
    """A plain non-negative integer, else None (bool and text are refused)."""
    if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
        return value
    return None


def _clean_numbers(row):
    for key in NUMERIC_FIELDS:
        if key in row:
            row[key] = _count(row[key])
    return row


def _percent(value):
    if isinstance(value, (int, float)) and not isinstance(value, bool) and 0 <= value <= 100:
        return round(float(value), 1)
    return None


def apply_health(row, kind, stored, uptimes, row_is_fresh=False):
    """Lay state, checked_ts and the uptime windows over one row. A row with no
    stored record is pending unless the caller vouches for it (`row_is_fresh`:
    the checker's own result of this very run)."""
    pending = bool(row.get("pending")) or (stored is None and not row_is_fresh)
    stored = stored or {}
    if pending:
        state = "pending"
    elif row.get("ok"):
        state = "up"
    elif stored.get("last_ok_ts") and (stored.get("consecutive_fail") or 0) < FLAP_FAILS:
        state = "unstable"
    else:
        state = "down"
    pct7 = pct30 = None
    if not pending:
        pct7, pct30 = uptimes.get((kind, stored.get("url_key")), (None, None))
    row["state"] = state
    row["checked_ts"] = None if pending else _count(stored.get("checked_ts"))
    row["uptime_7d"] = _percent(pct7)
    row["uptime_30d"] = _percent(pct30)
    return row


def apply_unmaintained(row, ref):
    """True / False for a repository row with a readable date, else no key."""
    if row.get("type") not in REPO_TYPES or row.get("pending") or ref is None:
        row.pop("activity_date", None)
        return row
    # activity_date present but None: the commit lookup behind an old release
    # failed, so activity is unknown. A row stored before the field existed
    # falls back to its release / commit date.
    date = row["activity_date"] if "activity_date" in row else row.get("git_date")
    if not isinstance(date, str) or not _DATE_RE.match(date):
        row.pop("activity_date", None)
        return row
    try:
        ts = datetime.strptime(date, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp()
    except ValueError:
        return row
    row["unmaintained"] = ref - ts > UNMAINTAINED_DAYS * 86400
    return row


def _fresh(stored, fresh_since):
    """The stored record when its result can stand for the current state."""
    if stored is None or not isinstance(stored.get("result"), dict):
        return None
    if fresh_since is not None and (stored.get("checked_ts") or 0) < fresh_since:
        return None
    return stored


def _service_row(svc, stored):
    fields = {
        "category": svc["category"], "name": svc["name"], "url": svc["url"],
        "type": svc.get("type", "http"), "since": svc.get("since"),
        "verified": svc.get("verified") is True, "caution": _caution_text(svc),
    }
    if stored is None or not isinstance(stored.get("result"), dict):
        row = dict(fields)
        row.update(ok=False, status_code=None, response_ms=None, uptime_days=None,
                   pending=True)
        return _experimental(row, svc)
    row = _clean_numbers(dict(stored["result"]))
    row.update(fields)  # existing keys keep their position
    return _experimental(row, svc)


def _experimental(row, svc):
    """`experimental` comes from the listing, never from a stored result, so
    removing it from the sites JSON clears the badge without a re-check. The
    key is present only when true."""
    row.pop("experimental", None)
    if svc.get("experimental") is True:
        row["experimental"] = True
    return row


def _node_url(entry):
    if entry.startswith(("http://", "https://")):
        return entry, urllib.parse.urlparse(entry).hostname or entry
    return f"https://{entry}/", entry


def _external_nodes(conn, ext_cfg, results, fresh_since=None):
    out = {net: [] for net in ext_cfg}
    seq = 0
    pending = []
    for net, protos in ext_cfg.items():
        for proto, entries in protos.items():
            for entry in entries:
                url, host = _node_url(entry)
                pending.append((seq, net, proto, url, host, None))
                seq += 1
    for net, rows in community.list_nodes(conn).items():
        for node in rows:
            host = (urllib.parse.urlparse(node["url"]).hostname or "").lower()
            proto = "tor" if host.endswith(".onion") else "https"
            pending.append((seq, net, proto, node["url"], host, node))
            seq += 1
    for seq, net, proto, url, host, node in pending:
        if net not in out:
            continue
        stored = _fresh(results.get(("node", url_key(url))), fresh_since)
        if stored is not None:
            entry = _clean_numbers(dict(stored["result"]))
        else:
            entry = {"host": host, "protocol": proto, "ok": False, "response_ms": None,
                     "tip_height": None, "pending": True}
        if node is not None:
            entry["community"] = True
            entry["verified"] = bool(node["verified"])
        entry["_seq"] = seq
        entry["_key"] = url_key(url)
        out[net].append(entry)
    for net, protos in ext_cfg.items():
        proto_order = {p: i for i, p in enumerate(protos)}
        entry_order = {
            (proto, urllib.parse.urlparse(e).hostname if e.startswith("http") else e): i
            for proto, entries in protos.items() for i, e in enumerate(entries)}
        out[net].sort(key=lambda e: (proto_order.get(e["protocol"], 999),
                                     entry_order.get((e["protocol"], e["host"]), 999),
                                     e["_seq"]))
        for e in out[net]:
            del e["_seq"]
    return out


def _annotate_nodes(nodes, results, fresh_since, uptimes, rows_are_fresh):
    """State, uptime and sync for every node row; `_key` (the row's URL key, set
    by _external_nodes or the checker) is dropped from the output."""
    for rows in nodes.values():
        for r in rows:
            key = r.pop("_key", None)
            stored = _fresh(results.get(("node", key)), fresh_since) if key else None
            apply_health(r, "node", stored, uptimes, row_is_fresh=rows_are_fresh)
        node_checks.annotate_sync(rows)
        for r in rows:
            if r.get("sync") == "stuck":
                r["state"] = "down"
    return nodes


def _dns_seeds(seeds_cfg, results):
    notes = seeds_cfg.get("notes", {})
    out = {"mainnet": [], "testnet": []}
    for net in [n for n in seeds_cfg if n in SEED_PORTS]:
        for host in seeds_cfg[net]:
            port = SEED_PORTS[net]
            stored = results.get(("seed", f"tcp://{host.lower()}:{port}"))
            if stored is not None and isinstance(stored.get("result"), dict):
                out[net].append(stored["result"])
            else:
                out[net].append({"host": host, "port": port, "expiry_ts": None,
                                 "expiry_str": None, "expiry_days": None,
                                 "registered_str": None, "note": notes.get(host),
                                 "ips": [], "pending": True})
    return out


def build(conn, shipped_dir=None, updated=None, external_nodes=None):
    """The ecosystem.json document. `external_nodes` replaces the node lists when
    the caller has a fresher view than the store (the checker, whose own probe
    result still shows a node it removed in that very run)."""
    shipped_dir = shipped_dir or config.shipped_dir()
    seeds_cfg = _load_object(shipped_dir, "06_dns_seeds.json")
    ext_cfg = _load_object(shipped_dir, "06_external_nodes.json")
    try:
        entries = store.visible_entries(conn, shipped_dir=shipped_dir)
    except store.ShippedLoadError as exc:
        raise RenderError(str(exc)) from exc
    entries += toolkit_services()
    results = check_results.last_results(conn)
    last_run = check_results.last_full_run(conn, results)
    fresh_since = last_run - STALE_AFTER if last_run is not None else None
    updated = updated if updated is not None else last_run
    uptimes = check_results.uptime(conn, updated) if updated is not None else {}
    services = []
    for e in entries:
        stored = _fresh(results.get(("service", url_key(e["url"]))), fresh_since)
        row = apply_health(_service_row(e, stored), "service", stored, uptimes)
        if e.get("category") == "Exchange":
            view = market.public_view(results.get(("market", url_key(e["url"]))))
            if view is not None:
                row["market"] = view
        services.append(apply_unmaintained(row, updated))
    services = categories.apply(conn, services)
    if external_nodes is not None:
        nodes = {net: [_clean_numbers(dict(n)) for n in rows]
                 for net, rows in external_nodes.items()}
    else:
        nodes = _external_nodes(conn, ext_cfg, results, fresh_since)
    nodes = _annotate_nodes(nodes, results, fresh_since, uptimes,
                            rows_are_fresh=external_nodes is not None)
    return {
        "updated": updated,
        "dns_seeds": _dns_seeds(seeds_cfg, results),
        "external_nodes": nodes,
        "services": services,
    }


def write_ecosystem(doc, www_data=None):
    """Write ecosystem.json atomically (see jsonfile.write_json)."""
    return jsonfile.write_json("ecosystem.json", doc, www_data)


def render_now(conn, shipped_dir=None, now=None):
    """Rebuild and write ecosystem.json, changelog.json and notices.json; returns
    the ecosystem document. `now` is the clock the notice window is judged by."""
    doc = build(conn, shipped_dir=shipped_dir)
    write_ecosystem(doc)
    try:
        publish.write_extras(conn, shipped_dir=shipped_dir, now=now)
    except sqlite3.Error as exc:
        raise RenderError(f"changelog / notices: {exc}") from exc
    return doc
