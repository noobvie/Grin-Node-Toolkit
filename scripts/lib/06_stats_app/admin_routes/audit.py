"""Audit screen: the change log, with undo per row and per batch.

Undo writes the old row back and logs the undo as a change of its own. It refuses
when the row changed since (a conflict the screen shows, with a force option that
discards the later change and needs a fresh step-up). Undoing a security setting
or a whole batch needs a fresh step-up too.
"""

import json

from gstats import audit as gaudit
from gstats.web import HttpError

from . import int_field, rendered, require_stepup

PAGE_MAX = 200
VALUE_SHOWN = 120
HASH_SHOWN = 10
HIDDEN_FIELDS = ("updated_ts", "updated_by", "shipped_hash", "created_ts", "created_by", "url_key")


def _short(value):
    text = value if isinstance(value, str) else json.dumps(value)
    return text if len(text) <= VALUE_SHOWN else text[:VALUE_SHOWN - 1] + "…"


def _shown(row, field):
    """A value as the screen shows it: sender hashes are cut to the short form
    used everywhere in the admin."""
    value = row.get(field)
    if isinstance(value, str) and (field == "ip_hash"
                                   or (field == "value" and row.get("kind") == "ip_hash")):
        return value[:HASH_SHOWN]
    return _short(value)


def _changes(before, after):
    """[{field, before, after}] for the fields that differ; a created or deleted
    row lists its main fields once."""
    b = json.loads(before) if before else None
    a = json.loads(after) if after else None
    if b is None or a is None:
        row = a or b or {}
        return [{"field": k, "before": None if a else _shown(row, k),
                 "after": _shown(row, k) if a else None}
                for k, v in row.items() if k not in HIDDEN_FIELDS and v not in (None, "")][:8]
    return [{"field": k, "before": _shown(b, k), "after": _shown(a, k)}
            for k in a if k not in HIDDEN_FIELDS and a.get(k) != b.get(k)]


def _list(ctx):
    try:
        limit = max(1, min(PAGE_MAX, int(ctx.req.query.get("limit", 50))))
        before_id = max(1, int(ctx.req.query.get("before_id", 2 ** 62)))
    except ValueError:
        raise HttpError(400, "Bad parameter.")
    rows = ctx.conn.execute(
        "SELECT a.*, (SELECT COUNT(*) FROM eco_audit b WHERE b.batch_id = a.batch_id)"
        " AS batch_size FROM eco_audit a WHERE a.id < ? ORDER BY a.id DESC LIMIT ?",
        (before_id, limit)).fetchall()
    return 200, {"ok": True, "rows": [{
        "id": r["id"], "ts": r["ts"], "actor": r["actor"], "action": r["action"],
        "target": r["target"], "batch_id": r["batch_id"],
        "batch_size": r["batch_size"] if r["batch_id"] else 0,
        "undone": r["undone_ts"] is not None, "undone_by": r["undone_by"],
        "protected": r["target"] in gaudit.PROTECTED,
        "undoable": (r["undone_ts"] is None and r["actor"] != "system:import"
                     and r["target"].partition(":")[0] in gaudit.TABLES),
        "changes": _changes(r["before_json"], r["after_json"]),
    } for r in rows]}


def _undo_args(ctx):
    force = ctx.json().get("force") is True
    if force:
        require_stepup(ctx)
    return force


def _guarded(ctx, call):
    try:
        return call()
    except gaudit.AuditConflict as exc:
        raise HttpError(409, str(exc), conflict=True)
    except gaudit.AuditError as exc:
        raise HttpError(400, str(exc))


def _undo(ctx):
    audit_id = int_field(ctx, "id", 1, 2 ** 62)
    force = _undo_args(ctx)
    row = ctx.conn.execute("SELECT target FROM eco_audit WHERE id = ?", (audit_id,)).fetchone()
    if row is None:
        raise HttpError(404, "That log entry does not exist.")
    protected = row["target"] in gaudit.PROTECTED
    if protected:
        require_stepup(ctx)
    done = _guarded(ctx, lambda: gaudit.undo(ctx.conn, audit_id, ctx.actor, force=force,
                                             allow_protected=protected))
    if not done:
        return 200, {"ok": True, "changed": False, "rendered": False,
                     "message": "Already undone."}
    return 200, rendered(ctx, {"changed": True})


def _undo_batch(ctx):
    batch_id = ctx.field("batch_id", 64)
    if not batch_id:
        raise HttpError(400, "Bad field: batch_id.")
    force = _undo_args(ctx)
    count = _guarded(ctx, lambda: gaudit.undo_batch(ctx.conn, batch_id, ctx.actor, force=force,
                                                    allow_protected=True))
    if not count:
        return 200, {"ok": True, "changed": 0, "rendered": False,
                     "message": "Nothing left to undo in that batch."}
    return 200, rendered(ctx, {"changed": count})


ROUTES = [
    ("GET", "/admin/api/audit", _list, {}),
    ("POST", "/admin/api/audit/undo", _undo, {}),
    ("POST", "/admin/api/audit/undo_batch", _undo_batch, {"stepup": True}),
]
