"""Community wallet-API nodes in eco_community_node.

One writer per field: the submit path inserts rows, the admin (and the legacy
token removal) deletes them or sets `verified`, and the checker owns fail_count
and last_check_ts. Every write is a short SQLite transaction that touches only
the rows it means to, so a submission or a removal made while the checker is
probing is never overwritten by the checker's results.
"""

import contextlib
import json
import time

from . import audit
from .db import row_dict, tx
from .urlkey import host_of, url_key

NETS = ("mainnet", "testnet")


def list_nodes(conn):
    """{net: [row dict, ...]} in submission order."""
    out = {net: [] for net in NETS}
    for row in conn.execute("SELECT * FROM eco_community_node ORDER BY id"):
        out[row["net"]].append(row_dict(row))
    return out


def add_submission(conn, url, net, curated_hosts, max_per_net, ip_hash=None, now=None):
    """Insert a public submission. Returns 'ok', 'dup_community', 'dup_curated' or
    'full'. The duplicate and cap checks run inside the same write transaction as
    the insert, so two concurrent submits cannot both pass them."""
    if net not in NETS:
        raise ValueError(f"unknown net {net!r}")
    host = host_of(url)
    now = int(now if now is not None else time.time())
    with tx(conn):
        # Dedup by hostname across both networks: a node belongs to one network.
        if conn.execute("SELECT 1 FROM eco_community_node WHERE host = ?",
                        (host,)).fetchone():
            return "dup_community"
        if conn.execute("SELECT 1 FROM eco_community_node WHERE url_key = ?",
                        (url_key(url),)).fetchone():
            return "dup_community"
        if host in curated_hosts:
            return "dup_curated"
        n = conn.execute("SELECT COUNT(*) FROM eco_community_node WHERE net = ?",
                         (net,)).fetchone()[0]
        if n >= max_per_net:
            return "full"
        conn.execute(
            "INSERT INTO eco_community_node(url, url_key, host, net, submitted_ts,"
            " fail_count, verified, ip_hash, source) VALUES (?, ?, ?, ?, ?, 0, 0, ?, 'submit')",
            (url, url_key(url), host, net, now, ip_hash))
    return "ok"


def remove_by_url(conn, url, actor, action="community.remove"):
    """Delete every row whose URL (trailing slash ignored) equals `url`.
    Returns the number removed; one audit row each, sharing a batch id."""
    want = url.strip().rstrip("/")
    batch = audit.new_batch_id()
    with tx(conn):
        rows = [row_dict(r) for r in conn.execute("SELECT * FROM eco_community_node")
                if r["url"].rstrip("/") == want]
        for r in rows:
            conn.execute("DELETE FROM eco_community_node WHERE id = ?", (r["id"],))
            audit.write(conn, actor, action, "eco_community_node", r["id"], r, None,
                        batch_id=batch)
    return len(rows)


def remove_ids(conn, ids, actor, action, batch_id=None, in_tx=False):
    """Delete the given rows (ids that no longer exist are skipped). Returns
    {net: count}. `batch_id` joins the audit rows to a caller's batch; with
    `in_tx` the caller already holds the write transaction."""
    removed = {net: 0 for net in NETS}
    if not ids:
        return removed
    batch = batch_id or audit.new_batch_id()
    with (contextlib.nullcontext() if in_tx else tx(conn)):
        for node_id in ids:
            r = row_dict(conn.execute("SELECT * FROM eco_community_node WHERE id = ?",
                                      (node_id,)).fetchone())
            if r is None:
                continue
            conn.execute("DELETE FROM eco_community_node WHERE id = ?", (node_id,))
            audit.write(conn, actor, action, "eco_community_node", node_id, r, None,
                        batch_id=batch)
            removed[r["net"]] += 1
    return removed


def record_checks(conn, outcomes, fail_threshold, actor, now=None):
    """Apply one checker run: `outcomes` = {node id: ok}. A pass resets
    fail_count, a fail adds one; rows deleted since the probe started are simply
    not found. Then every row at or over `fail_threshold` is removed.
    Returns {net: removed count}."""
    now = int(now if now is not None else time.time())
    removed = {net: 0 for net in NETS}
    batch = audit.new_batch_id()
    with tx(conn):
        for node_id, ok in outcomes.items():
            conn.execute(
                "UPDATE eco_community_node SET fail_count = CASE WHEN ? THEN 0"
                " ELSE fail_count + 1 END, last_check_ts = ? WHERE id = ?",
                (1 if ok else 0, now, node_id))
        dead = [row_dict(r) for r in conn.execute(
            "SELECT * FROM eco_community_node WHERE fail_count >= ? ORDER BY id",
            (fail_threshold,))]
        for r in dead:
            conn.execute("DELETE FROM eco_community_node WHERE id = ?", (r["id"],))
            audit.write(conn, actor, "community.auto_remove_dead", "eco_community_node",
                        r["id"], r, None, batch_id=batch, ts=now)
            removed[r["net"]] += 1
    return removed


def import_rows(conn, data, now):
    """Insert the nodes of a legacy community_nodes.json dict; the caller holds
    the transaction. Rows whose URL key already exists are skipped. Returns
    (inserted, skipped_messages)."""
    inserted = 0
    skipped = []
    for net in NETS:
        items = data.get(net, [])
        if not isinstance(items, list):
            skipped.append(f"{net}: not a list")
            continue
        for n in items:
            if not isinstance(n, dict) or not isinstance(n.get("url"), str) \
                    or not n["url"].strip():
                skipped.append(f"{net}: entry without a url")
                continue
            url = n["url"]
            if conn.execute("SELECT 1 FROM eco_community_node WHERE url_key = ?",
                            (url_key(url),)).fetchone():
                skipped.append(f"{net}: {url} already in the store")
                continue
            fail = n.get("fail_count", 0)
            sub = n.get("submitted_ts")
            extra = {k: v for k, v in n.items()
                     if k not in ("url", "submitted_ts", "fail_count", "verified")}
            conn.execute(
                "INSERT INTO eco_community_node(url, url_key, host, net, submitted_ts,"
                " fail_count, verified, source, extra_json)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, 'import', ?)",
                (url, url_key(url), host_of(url), net,
                 sub if isinstance(sub, int) and not isinstance(sub, bool) else None,
                 fail if isinstance(fail, int) and not isinstance(fail, bool) else 0,
                 1 if n.get("verified") is True else 0,
                 json.dumps(extra, sort_keys=True) if extra else None))
            inserted += 1
    return inserted, skipped


def set_verified(conn, node_id, verified, actor, now=None):
    """Mark a node verified or not. Returns the new row, or None when it is gone."""
    now = int(now if now is not None else time.time())
    with tx(conn):
        before = audit.fetch_row(conn, "eco_community_node", node_id)
        if before is None:
            return None
        conn.execute("UPDATE eco_community_node SET verified = ? WHERE id = ?",
                     (1 if verified else 0, node_id))
        after = audit.fetch_row(conn, "eco_community_node", node_id)
        audit.write(conn, actor, "community.verify" if verified else "community.unverify",
                    "eco_community_node", node_id, before, after, ts=now)
    return after


def recent_unverified_ids(conn, since_ts):
    """Ids of nodes submitted at or after `since_ts` through the public form
    that nobody verified, newest first: the set a spam clean-up removes."""
    return [r[0] for r in conn.execute(
        "SELECT id FROM eco_community_node WHERE source = 'submit' AND verified = 0"
        " AND submitted_ts >= ? ORDER BY id DESC", (since_ts,))]
