"""Community screen: wallet-API nodes submitted through the public form.

Verify/unverify and remove one node, remove everything submitted in the last N
hours (one undoable batch, step-up), block a domain (optionally removing what it
already submitted, in the same batch), unblock, and pause or resume submissions.
Verified nodes are never part of the N-hour clean-up.
"""


from gstats import audit, blocks, community, settings
from gstats.db import tx
from gstats.web import HttpError

from . import bool_field, int_field, rendered, require_stepup

HOURS_MAX = 24 * 30
HASH_SHOWN = 10
NODE_REASON_MAX = 200


def _node_view(r):
    return {"id": r["id"], "url": r["url"], "host": r["host"], "net": r["net"],
            "submitted_ts": r["submitted_ts"], "verified": bool(r["verified"]),
            "fail_count": r["fail_count"], "last_check_ts": r["last_check_ts"],
            "source": r["source"], "sender": (r["ip_hash"] or "")[:HASH_SHOWN]}


def _list(ctx):
    nodes = [_node_view(r) for rows in community.list_nodes(ctx.conn).values() for r in rows]
    nodes.sort(key=lambda n: n["id"], reverse=True)
    return 200, {"ok": True, "nodes": nodes,
                 "blocks": [b for b in blocks.list_blocks(ctx.conn) if b["kind"] == "domain"],
                 "paused": settings.submissions_paused(ctx.conn)}


def _verify(ctx):
    verified = bool_field(ctx, "verified")
    row = community.set_verified(ctx.conn, int_field(ctx, "id", 1, 2 ** 62), verified,
                                 ctx.actor, now=ctx.now)
    if row is None:
        raise HttpError(404, "That node no longer exists. Reload the page.")
    return 200, rendered(ctx, {"verified": verified})


def _remove(ctx):
    node_id = int_field(ctx, "id", 1, 2 ** 62)
    removed = community.remove_ids(ctx.conn, [node_id], ctx.actor, "community.remove")
    if not sum(removed.values()):
        raise HttpError(404, "That node no longer exists. Reload the page.")
    return 200, rendered(ctx, {})


def _recent_ids(ctx, hours):
    return community.recent_unverified_ids(ctx.conn, ctx.now - hours * 3600)


def _preview(ctx):
    try:
        hours = max(1, min(HOURS_MAX, int(ctx.req.query.get("hours", 24))))
    except ValueError:
        raise HttpError(400, "Bad parameter: hours.")
    return 200, {"ok": True, "hours": hours, "count": len(_recent_ids(ctx, hours))}


def _remove_recent(ctx):
    hours = int_field(ctx, "hours", 1, HOURS_MAX)
    batch = audit.new_batch_id()
    with tx(ctx.conn):
        ids = _recent_ids(ctx, hours)
        removed = community.remove_ids(ctx.conn, ids, ctx.actor, "community.remove_recent",
                                       batch_id=batch, in_tx=True)
    total = sum(removed.values())
    return 200, rendered(ctx, {"removed": total, "batch_id": batch if total else None})


def _block(ctx):
    try:
        domain = blocks.clean_domain(ctx.field("domain", 300))
    except blocks.BlockError as exc:
        raise HttpError(400, str(exc))
    remove_existing = ctx.json().get("remove_existing") is True
    if remove_existing:
        require_stepup(ctx)
    reason = " ".join(ctx.field("reason", 400).split())[:NODE_REASON_MAX]
    batch = audit.new_batch_id()
    removed = {}
    try:
        with tx(ctx.conn):
            block = blocks.add_domain(ctx.conn, domain, reason, ctx.actor, batch_id=batch,
                                      in_tx=True, now=ctx.now)
            if remove_existing:
                ids = [r["id"] for rows in community.list_nodes(ctx.conn).values()
                       for r in rows if _under(r["host"], domain)]
                removed = community.remove_ids(ctx.conn, ids, ctx.actor, "community.block_remove",
                                               batch_id=batch, in_tx=True)
    except blocks.BlockError as exc:
        raise HttpError(409, str(exc))
    return 200, rendered(ctx, {"block": block, "removed": sum(removed.values()),
                               "batch_id": batch})


def _under(host, domain):
    host = (host or "").lower().strip(".")
    return host == domain or host.endswith("." + domain)


def _unblock(ctx):
    if not blocks.remove_block(ctx.conn, int_field(ctx, "id", 1, 2 ** 62), ctx.actor,
                               now=ctx.now):
        raise HttpError(404, "That block no longer exists. Reload the page.")
    return 200, {"ok": True}


def _pause(ctx):
    paused = bool_field(ctx, "paused")
    settings.set_audited(ctx.conn, "submissions_paused", "1" if paused else "0", ctx.actor,
                         action="setting.submissions_paused", now=ctx.now)
    return 200, {"ok": True, "paused": paused}


ROUTES = [
    ("GET", "/admin/api/community", _list, {}),
    ("GET", "/admin/api/community/preview", _preview, {}),
    ("POST", "/admin/api/community/verify", _verify, {}),
    ("POST", "/admin/api/community/remove", _remove, {}),
    ("POST", "/admin/api/community/remove_recent", _remove_recent, {"stepup": True}),
    ("POST", "/admin/api/community/block", _block, {}),
    ("POST", "/admin/api/community/unblock", _unblock, {}),
    ("POST", "/admin/api/community/pause", _pause, {}),
]
