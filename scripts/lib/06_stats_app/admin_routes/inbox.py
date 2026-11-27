"""Inbox screen: support messages, problem reports and system items.

Message and contact text come from the public and are attacker-controlled: this
module returns them verbatim as data and the UI renders them with textContent.
A sender is shown only as a short hash. Deleting a message is audited without
keeping its text. Blocking a sender refuses the public endpoints to that hash
for N days; a message stored without a salt has no hash and cannot be blocked.
"""

from gstats import audit, blocks
from gstats.db import tx
from gstats.web import HttpError

from . import int_field

STATUSES = ("new", "read", "archived")
KINDS = ("support", "report", "system")
PAGE_DEFAULT = 50
PAGE_MAX = 100
HASH_SHOWN = 10
DAYS_MAX = 365
REASON_MAX = 200


def _item(r, blocked):
    sender = r["ip_hash"] or ""
    return {"id": r["id"], "ts": r["ts"], "kind": r["kind"], "status": r["status"],
            "message": r["message"], "contact": r["contact"] or "",
            "listing_key": r["listing_key"] or "", "sender": sender[:HASH_SHOWN],
            "blockable": bool(sender), "blocked": sender in blocked}


def _active_sender_blocks(conn, now):
    return {r["value"]: r["id"] for r in conn.execute(
        "SELECT id, value FROM eco_block WHERE kind = 'ip_hash'"
        " AND (expires_ts IS NULL OR expires_ts > ?)", (now,))}


def _list(ctx):
    q = ctx.req.query
    status, kind = q.get("status", "new"), q.get("kind", "all")
    if status != "all" and status not in STATUSES:
        raise HttpError(400, "Bad parameter: status.")
    if kind != "all" and kind not in KINDS:
        raise HttpError(400, "Bad parameter: kind.")
    try:
        limit = max(1, min(PAGE_MAX, int(q.get("limit", PAGE_DEFAULT))))
        before_id = max(1, int(q.get("before_id", 2 ** 62)))
    except ValueError:
        raise HttpError(400, "Bad parameter.")
    where, args = ["id < ?"], [before_id]
    if status != "all":
        where.append("status = ?")
        args.append(status)
    if kind != "all":
        where.append("kind = ?")
        args.append(kind)
    rows = ctx.conn.execute(
        f"SELECT * FROM eco_inbox WHERE {' AND '.join(where)} ORDER BY id DESC LIMIT ?",
        (*args, limit + 1)).fetchall()
    held = _active_sender_blocks(ctx.conn, ctx.now)
    counts = {s: 0 for s in STATUSES}
    kinds = {k: 0 for k in KINDS}
    for r in ctx.conn.execute("SELECT status, kind, COUNT(*) AS n FROM eco_inbox"
                              " GROUP BY status, kind"):
        counts[r["status"]] += r["n"]
        if status == "all" or r["status"] == status:
            kinds[r["kind"]] += r["n"]
    return 200, {"ok": True, "items": [_item(r, held) for r in rows[:limit]],
                 "has_more": len(rows) > limit, "counts": counts, "kinds": kinds,
                 "blocks": [{"id": b["id"], "sender": b["value"][:HASH_SHOWN],
                             "expires_ts": b["expires_ts"], "reason": b["reason"] or ""}
                            for b in blocks.list_blocks(ctx.conn)
                            if b["kind"] == "ip_hash" and b["value"] in held]}


def _get(ctx):
    item_id = int_field(ctx, "id", 1, 2 ** 62)
    row = ctx.conn.execute("SELECT * FROM eco_inbox WHERE id = ?", (item_id,)).fetchone()
    if row is None:
        raise HttpError(404, "That message no longer exists. Reload the page.")
    return row


def _set_status(ctx):
    status = ctx.field("status", 20)
    if status not in STATUSES:
        raise HttpError(400, "Bad field: status.")
    row = _get(ctx)
    ctx.conn.execute("UPDATE eco_inbox SET status = ? WHERE id = ?", (status, row["id"]))
    return 200, {"ok": True}


def _delete(ctx):
    row = _get(ctx)
    with tx(ctx.conn):
        ctx.conn.execute("DELETE FROM eco_inbox WHERE id = ?", (row["id"],))
        audit.write_note(ctx.conn, ctx.actor, "inbox.delete", f"eco_inbox:{row['id']}",
                         {"kind": row["kind"], "status": row["status"], "ts": row["ts"],
                          "sender": (row["ip_hash"] or "")[:HASH_SHOWN],
                          "listing_key": row["listing_key"]}, ts=ctx.now)
    return 200, {"ok": True}


def _block(ctx):
    days = int_field(ctx, "days", 1, DAYS_MAX)
    row = _get(ctx)
    if not row["ip_hash"]:
        raise HttpError(400, "This message has no sender hash (the server has no IP salt "
                             "configured), so the sender cannot be blocked.")
    reason = " ".join(ctx.field("reason", REASON_MAX * 2).split())[:REASON_MAX]
    block = blocks.block_sender(ctx.conn, row["ip_hash"], days, reason, ctx.actor, now=ctx.now)
    return 200, {"ok": True, "block_id": block["id"], "expires_ts": block["expires_ts"]}


def _unblock(ctx):
    block_id = int_field(ctx, "id", 1, 2 ** 62)
    row = ctx.conn.execute("SELECT kind FROM eco_block WHERE id = ?", (block_id,)).fetchone()
    if row is None or row["kind"] != "ip_hash":
        raise HttpError(404, "That block no longer exists. Reload the page.")
    blocks.remove_block(ctx.conn, block_id, ctx.actor, now=ctx.now)
    return 200, {"ok": True}


ROUTES = [
    ("GET", "/admin/api/inbox", _list, {}),
    ("POST", "/admin/api/inbox/status", _set_status, {}),
    ("POST", "/admin/api/inbox/delete", _delete, {}),
    ("POST", "/admin/api/inbox/block", _block, {}),
    ("POST", "/admin/api/inbox/unblock", _unblock, {}),
]
