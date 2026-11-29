#!/usr/bin/env python3
"""
grin-ecosystem-checker
======================
Hourly run of the Global Grin Health ecosystem checks: DNS seeds (TCP),
wallet-API nodes, and every listed site and repository. Writes ecosystem.json
for the ecosystem.html status page.

This file is orchestration only. The checks live in the gstats package
(gstats.checks: http, domain, node, ownership, runner) and are shared with the
admin's single-row re-check. Listings (shipped sidecars + operator overrides +
local entries) and community nodes come from the gstats store in stats.db;
per-URL results go to eco_check / eco_check_hourly, and the page is built from
them by gstats.render. The legacy community_nodes.json and ecosystem_hidden.json
are imported into the store once, on the first run, and renamed to *.imported.

Usage:
    python3 06_ecosystem_checker.py --update          every check + stale RDAP refresh  [default]
    python3 06_ecosystem_checker.py --init-db         create DB tables + run the one-time import
    python3 06_ecosystem_checker.py --whois           force RDAP refresh for all domains
    python3 06_ecosystem_checker.py --check-url URL   check one listing now and rebuild the page

Config (env vars — loaded from config.env by cron):
    GRIN_WWW_DATA   default: /var/www/grin-stats/data
    GRIN_DB_PATH    default: /opt/grin/grin-stats/stats.db
    GRIN_STATS_LIB  directory holding the gstats package (see _load_stats_package)
    GITHUB_TOKEN    optional — raises the GitHub API limit from 60 to 5000 an hour
"""

import argparse
import json
import os
import socket
import sqlite3
import sys
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor, as_completed

# ── gstats package ────────────────────────────────────────────────────────────
# The package lives in 06_stats_app/ beside this file in the repo, and in
# /usr/local/lib/grin-stats on the VPS (this file is deployed as
# /usr/local/bin/grin-ecosystem-checker). $GRIN_STATS_LIB overrides both.
# sys.path is set here rather than through PYTHONPATH because cron and systemd
# start python3 without one.

HERE = os.path.dirname(os.path.abspath(__file__))


def _load_stats_package():
    for root in (os.environ.get("GRIN_STATS_LIB", ""),
                 os.path.join(HERE, "06_stats_app"),
                 "/usr/local/lib/grin-stats"):
        if root and os.path.isfile(os.path.join(root, "gstats", "__init__.py")):
            if root not in sys.path:
                sys.path.insert(0, root)
            return
    print("[ERROR] gstats package not found (set GRIN_STATS_LIB or reinstall "
          "Global Grin Health)", file=sys.stderr)
    sys.exit(1)


_load_stats_package()
from gstats import check_results, db as gdb, legacy_import, publish, render, store  # noqa: E402
from gstats import community as community_store  # noqa: E402
from gstats.checks import domain, init_legacy_tables, node, ownership, runner  # noqa: E402
from gstats.urlkey import url_key  # noqa: E402

# ── Config ────────────────────────────────────────────────────────────────────

WWW_DATA = os.environ.get("GRIN_WWW_DATA", "/var/www/grin-stats/data")
DB_PATH  = os.environ.get("GRIN_DB_PATH",  "/opt/grin/grin-stats/stats.db")

FAIL_THRESHOLD = 168  # consecutive failed hourly checks before auto-removing a
                      # community node (168 = 7 days). Tolerates reboots/flaky uplinks.

# ── Shipped config ────────────────────────────────────────────────────────────
# Edit 06_dns_seeds.json to add/remove seeds or update pending-DNS notes.
# Edit 06_external_nodes.json to add/remove wallet-API nodes.
# Edit 06_domains_exceptions.json to update hand-typed domain dates on renewal
# (used only when RDAP and whois both fail, e.g. the .mw ccTLD).
# Edit 06_ecosystem_sites.json / 06_ecosystem_dev.json to add/remove listings.
#   type: "http" (default) | "github" | "gitea" | "stock"
#   since: "Mon YYYY" string shown in UI, or null to omit
#   verified: true marks a service Grin forum members have traded on with real
#             funds (UI shows a "Verified" badge); omit it for everything else
#   caution: "<one sentence>" marks an entry the community has raised concerns
#            about; the UI shows a "Caution" badge and prints the sentence
#   experimental: true marks software still in early testing (UI shows an
#             "Experimental" badge); omit it once the project has stable releases
# The sidecars ship with the toolkit (beside this file) and a self-update
# overwrites them, so the operator's choices (hide, caution, verified, local
# entries) live in stats.db; gstats.store lays them over the shipped entries.

def _load_json_config(filename):
    path = os.path.join(HERE, filename)
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError, ValueError) as e:
        print(f"[ERROR] {filename} load failed: {e}", file=sys.stderr)
        sys.exit(1)

_dns_seeds_cfg = _load_json_config("06_dns_seeds.json")
DNS_SEEDS      = {k: v for k, v in _dns_seeds_cfg.items() if k in ("mainnet", "testnet")}
DNS_SEED_NOTES = _dns_seeds_cfg.get("notes", {})
EXTERNAL_NODES = _load_json_config("06_external_nodes.json")
MANUAL_DATES   = domain.load_manual(HERE)

SEED_PORTS = {"mainnet": 3414, "testnet": 13414}


def _listings(conn):
    """(visible service dicts incl. toolkit services from env, {key: listing item},
    shipped entries). Exits when the required sites sidecar cannot be read."""
    try:
        shipped = store.load_all_shipped(HERE)
        items = store.listings(conn, shipped)
    except store.ShippedLoadError:
        sys.exit(1)
    visible = [x for x in items if not x["hidden"] and x["entry"] is not None]
    svcs = [x["entry"] for x in visible] + render.toolkit_services()
    return svcs, {x["key"]: x for x in visible}, shipped

# ── Database ──────────────────────────────────────────────────────────────────

def open_db():
    """stats.db through gstats: WAL, busy timeout, autocommit, eco_* schema current.
    Autocommit matters: each write below holds the lock only for its own statement,
    so the submit server is never blocked for the length of a checker run."""
    return gdb.connect(DB_PATH)

# ── DNS seed TCP checks ───────────────────────────────────────────────────────

def _tcp_ok(ip, port, timeout=5):
    try:
        with socket.create_connection((ip, port), timeout=timeout):
            return True
    except OSError:
        return False

def _check_seed_host(host, port, now, conn):
    # Expiry first — needed even when DNS resolution fails (e.g. pending seeds)
    info = domain.lookup(conn, host, MANUAL_DATES, now)
    expiry_ts = info["expiry_ts"]
    expiry_str, expiry_days, registered_str = domain.format_expiry(
        expiry_ts, info["registered_ts"], now)
    base = {
        "host":           host,
        "port":           port,
        "expiry_ts":      expiry_ts,
        "expiry_str":     expiry_str,
        "expiry_days":    expiry_days,
        "registered_str": registered_str,
    }
    ownership.manual_date_due(conn, domain.registrable_domain(host), info, now=now)

    try:
        addrs = socket.getaddrinfo(host, port, socket.AF_UNSPEC)
        ips = sorted({a[4][0] for a in addrs if a[0] in (socket.AF_INET, socket.AF_INET6)})
    except OSError:
        ips = []

    if not ips:
        return dict(base, note=DNS_SEED_NOTES.get(host), ips=[],
                    expiry_source=info["source"] if expiry_ts else None)

    with ThreadPoolExecutor(max_workers=8) as ex:
        futures = {ex.submit(_tcp_ok, ip, port): ip for ip in ips}
        results = {futures[f]: f.result() for f in as_completed(futures)}

    ip_entries = []
    for ip in ips:
        ok = results.get(ip, False)
        row = conn.execute(
            "SELECT first_seen_ok FROM dns_seed_history WHERE host=? AND ip=?",
            (host, ip),
        ).fetchone()
        if ok:
            if row:
                conn.execute(
                    "UPDATE dns_seed_history SET last_seen_ok=? WHERE host=? AND ip=?",
                    (now, host, ip),
                )
                first_seen = row[0]
            else:
                conn.execute(
                    "INSERT INTO dns_seed_history VALUES (?,?,?,?)",
                    (host, ip, now, now),
                )
                first_seen = now
            uptime_days = max(0, (now - first_seen) // 86400)
        else:
            uptime_days = None
        ip_entries.append({"ip": ip, "ok": ok, "uptime_days": uptime_days})

    return dict(base, note=None, ips=ip_entries,
                expiry_source=info["source"] if expiry_ts else None)

# ── Domain expiry refresh ─────────────────────────────────────────────────────

def cmd_whois(conn, force=False):
    """Refresh the cached expiry of every seed host and every listed domain
    (gstats.checks.domain.refresh; fresh rows are skipped unless forced)."""
    hosts = [h for hosts in DNS_SEEDS.values() for h in hosts]
    for svc in _listings(conn)[0]:
        try:
            reg = domain.registrable_domain(urllib.parse.urlparse(svc["url"]).hostname or "")
        except ValueError:
            continue
        if reg and reg not in hosts:
            hosts.append(reg)
    domain.refresh(conn, hosts, MANUAL_DATES, force=force)

# ── External node checks ──────────────────────────────────────────────────────

def _check_external_nodes(conn, now):
    """Check curated + community wallet-API nodes.
    Returns ({mainnet:[…], testnet:[…]}, [check_results records])."""
    result    = {net: [] for net in EXTERNAL_NODES}
    # A snapshot: rows submitted while the probes run are checked next hour, and
    # the write-back below touches only the rows probed here, by id.
    community = community_store.list_nodes(conn)

    def check_one(order, net, protocol, entry, n=None):
        if entry.startswith("http://") or entry.startswith("https://"):
            url  = entry
            host = urllib.parse.urlparse(entry).hostname or entry
        else:
            url  = f"https://{entry}/"
            host = entry
        # A submitted node's URL was chosen by the public: public addresses only,
        # no redirects, bounded reads (gstats.checks.node).
        guarded = n is not None
        if protocol == "tor":
            ok, code, ms = node.health_tor(url, timeout=30, guarded=guarded)
            height = node.tip_height_tor(url, timeout=30, guarded=guarded) if ok else None
        else:
            ok, code, ms = node.health(url, timeout=8, guarded=guarded)
            height = node.tip_height(url, guarded=guarded) if ok else None
        entry_dict = {
            "host": host, "protocol": protocol, "ok": ok,
            "response_ms": ms if ok else None, "tip_height": height,
        }
        if n is not None:
            entry_dict["community"] = True
            # Only the operator sets "verified"; the submit form never writes it,
            # so every new submission starts unverified.
            entry_dict["verified"]  = bool(n["verified"])
        # Internal fields, stripped before return: probe order (a stable tie-break
        # for the sort below), the community row, the URL and status code checked.
        entry_dict["_order"] = order
        entry_dict["_node"]  = n
        entry_dict["_url"]   = url
        entry_dict["_code"]  = code
        return net, entry_dict

    # Curated items (from 06_external_nodes.json)
    items = [
        (net, proto, entry, None)
        for net, protos in EXTERNAL_NODES.items()
        for proto, entries in protos.items()
        for entry in entries
    ]
    # Community items — .onion nodes are checked over Tor, the rest over https.
    for net, nodes in community.items():
        for n in nodes:
            host  = (urllib.parse.urlparse(n["url"]).hostname or "").lower()
            proto = "tor" if host.endswith(".onion") else "https"
            items.append((net, proto, n["url"], n))

    with ThreadPoolExecutor(max_workers=10) as ex:
        futures = [ex.submit(check_one, i, net, proto, e, n)
                   for i, (net, proto, e, n) in enumerate(items)]
        for f in as_completed(futures):
            net, entry = f.result()
            result[net].append(entry)

    # Self-heal: drop any community node that duplicates a curated node (same host).
    # Curated entries may be bare domains ("api.grinily.com") or full URLs; community
    # submissions are always full URLs — so compare by hostname, not raw string.
    curated_hosts = set()
    for protos in EXTERNAL_NODES.values():
        for entries in protos.values():
            for e in entries:
                h = (urllib.parse.urlparse(e).hostname if e.startswith("http") else e).lower()
                if h:
                    curated_hosts.add(h)

    def _is_curated_dup(n):
        return (urllib.parse.urlparse(n["url"]).hostname or "").lower() in curated_hosts

    dup_ids = {n["id"] for nodes in community.values() for n in nodes if _is_curated_dup(n)}
    if dup_ids:
        removed = community_store.remove_ids(conn, sorted(dup_ids), actor="system:checker",
                                             action="community.auto_remove_duplicate")
        for net in community:
            # Also drop them from this run's output so they vanish immediately, not next hour.
            result[net] = [r for r in result[net]
                           if r["_node"] is None or r["_node"]["id"] not in dup_ids]
            if removed.get(net):
                print(f"[INFO] Auto-removed {removed[net]} community node(s) from {net} "
                      f"that duplicate a curated node.")

    # Update community fail_counts and auto-remove dead nodes, in one transaction
    # that touches only the rows probed above.
    outcomes = {r["_node"]["id"]: r["ok"] for net in result for r in result[net]
                if r["_node"] is not None}
    removed = community_store.record_checks(conn, outcomes, FAIL_THRESHOLD,
                                            actor="system:checker", now=now)
    for net in community:
        if removed.get(net):
            print(f"[INFO] Auto-removed {removed[net]} dead community node(s) from {net}.")

    # Sort: curated nodes first (by original order), community nodes at end of each group
    for net in result:
        protos      = EXTERNAL_NODES[net]
        proto_order = {p: i for i, p in enumerate(protos)}
        entry_order = {
            (proto, urllib.parse.urlparse(e).hostname if e.startswith("http") else e): i
            for proto, entries in protos.items()
            for i, e in enumerate(entries)
        }
        result[net].sort(key=lambda e: (
            proto_order.get(e["protocol"], 999),
            entry_order.get((e["protocol"], e["host"]), 999),
            e["_order"],
        ))

    # Per-URL records for eco_check, then strip the internal fields. `_key` stays
    # for render, which looks the row's stored history up by it and drops it.
    records = []
    for net in result:
        for entry in result[net]:
            n    = entry.pop("_node")
            url  = n["url"] if n is not None else entry["_url"]
            entry.pop("_order")
            entry.pop("_url")
            code = entry.pop("_code")
            records.append(check_results.record(
                "node", url_key(url), url, entry["ok"], dict(entry), net=net,
                status_code=code, response_ms=entry["response_ms"]))
            entry["_key"] = url_key(url)
    return result, records

# ── Service checks ────────────────────────────────────────────────────────────

def _check_services(services, now, conn):
    """Probe every listing in worker threads, build each page row on this thread
    (the DB connection's). Returns [(svc, probe, row, record, expiry info)] in
    listing order."""
    done = []
    with ThreadPoolExecutor(max_workers=10) as ex:
        futures = {ex.submit(runner.probe_service, s): s for s in services}
        for f in as_completed(futures):
            svc   = futures[f]
            probe = f.result()
            row, record, info = runner.finish_service(conn, svc, probe, now, MANUAL_DATES)
            done.append((svc, probe, row, record, info))
    url_order = {s["url"]: i for i, s in enumerate(services)}
    done.sort(key=lambda d: url_order.get(d[0]["url"], 999))
    return done

# ── Commands ──────────────────────────────────────────────────────────────────

def _open_store():
    """Open stats.db with every table in place and the legacy JSON imported, so
    hidden entries and community nodes are in the store before anything reads it."""
    conn = open_db()
    init_legacy_tables(conn)
    legacy_import.ensure_imported(conn, shipped_dir=HERE)
    return conn

def cmd_init_db():
    conn = _open_store()
    conn.close()
    print("[OK] Ecosystem DB tables created.")

def _render(updated=None, external_nodes=None):
    """Build and write ecosystem.json from the store (gstats.render)."""
    conn = open_db()
    try:
        doc = render.build(conn, shipped_dir=HERE, updated=updated,
                           external_nodes=external_nodes)
    except render.RenderError as exc:
        print(f"[ERROR] ecosystem.json not written: {exc}", file=sys.stderr)
        sys.exit(1)
    finally:
        conn.close()
    render.write_ecosystem(doc, WWW_DATA)
    print(f"[OK] ecosystem.json written to {WWW_DATA}")
    _write_extras()

def _write_extras():
    """changelog.json and notices.json; the pages work without them, so a
    failure is reported and the run goes on."""
    conn = open_db()
    try:
        publish.write_extras(conn, shipped_dir=HERE, www_data=WWW_DATA)
        print(f"[OK] changelog.json and notices.json written to {WWW_DATA}")
    except (OSError, sqlite3.Error) as exc:
        print(f"[WARN] changelog / notices not written: {exc}", file=sys.stderr)
    finally:
        conn.close()

def cmd_update():
    now  = int(time.time())
    conn = _open_store()

    # Refresh stale WHOIS entries quietly (no force)
    cmd_whois(conn, force=False)

    print("[INFO] Checking DNS seeds...")
    dns_result = {"mainnet": [], "testnet": []}
    for net, hosts in DNS_SEEDS.items():
        port = SEED_PORTS[net]
        for host in hosts:
            entry = _check_seed_host(host, port, now, conn)
            dns_result[net].append(entry)
            status = f"{sum(1 for ip in entry['ips'] if ip['ok'])}/{len(entry['ips'])} IPs ok"
            print(f"  {host}: {status}")

    print("[INFO] Checking external nodes...")
    ext_result, records = _check_external_nodes(conn, now)
    for net, nodes in ext_result.items():
        for n in nodes:
            icon = "✓" if n["ok"] else "✗"
            ms   = f"{n['response_ms']}ms" if n["response_ms"] is not None else "—"
            print(f"  {icon} [{net}] {n['host']} {ms}")

    print("[INFO] Checking ecosystem services...")
    services, items, shipped = _listings(conn)
    checked = _check_services(services, now, conn)
    for _svc, _probe, r, _rec, _info in checked:
        print(f"  {'✓' if r['ok'] else '✗'} {r['name']} ({r['url']})")

    # Per-URL results for the store (eco_check / eco_check_hourly).
    for net, entries in dns_result.items():
        for e in entries:
            records.append(check_results.record(
                "seed", f"tcp://{e['host'].lower()}:{e['port']}", e["host"],
                any(ip["ok"] for ip in e["ips"]), e, net=net))
    records.extend(rec for _s, _p, _r, rec, _i in checked)
    check_results.store_results(conn, records, now=now)

    # Changes since earlier runs (ownership, expiry) need the stored rows.
    for svc, probe, _row, _rec, info in checked:
        runner.after_store(conn, svc, probe, info, now, item=items.get(url_key(svc["url"])),
                           shipped=shipped)
    # Market data comes from each exchange's own API; a failure here never
    # stops the run.
    print("[INFO] Checking exchange markets...")
    try:
        runner.finish_markets(conn, services, runner.probe_markets(services, now), now)
    except Exception as exc:
        print(f"[WARN] market checks failed: {exc}", file=sys.stderr)
    check_results.mark_full_run(conn, now)
    conn.close()

    # The page is built by the same code the admin uses after each change. The
    # probe's own node list is passed so a node removed in this very run is still
    # shown once, as the page always did.
    _render(updated=now, external_nodes=ext_result)

def cmd_check_url(url):
    """One listing, checked now; the full-run time is left as it is."""
    conn = _open_store()
    try:
        row = runner.recheck(conn, url_key(url), shipped_dir=HERE)
    except runner.RecheckError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        sys.exit(1)
    finally:
        conn.close()
    print(f"  {'✓' if row['ok'] else '✗'} {row['name']} ({row['url']})")
    _render()

# ── Entry point ───────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(description="Grin Ecosystem Checker")
    group  = parser.add_mutually_exclusive_group()
    group.add_argument("--update",  action="store_true",
                       help="TCP + HTTP checks + stale WHOIS refresh (default)")
    group.add_argument("--init-db", action="store_true",
                       help="Create DB tables + run the one-time JSON import")
    group.add_argument("--whois",   action="store_true",
                       help="Force WHOIS refresh for all seed domains")
    group.add_argument("--check-url", metavar="URL",
                       help="Check one listing now and rebuild ecosystem.json")
    args = parser.parse_args()

    if args.init_db:
        cmd_init_db()
    elif args.check_url:
        cmd_check_url(args.check_url)
    elif args.whois:
        conn = _open_store()
        cmd_whois(conn, force=True)
        conn.close()
        # Regenerate ecosystem.json so the page reflects the new expiry dates.
        # cmd_update() calls cmd_whois(force=False) internally — it will skip all
        # entries we just refreshed (they're fresh in the cache) and just re-run
        # the TCP/HTTP checks before writing the JSON.
        print("[INFO] Regenerating ecosystem.json with updated WHOIS data...")
        cmd_update()
    else:
        cmd_update()

if __name__ == "__main__":
    main()
