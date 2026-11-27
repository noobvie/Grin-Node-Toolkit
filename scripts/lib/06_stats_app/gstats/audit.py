"""Audit trail: one eco_audit row per change to one row of a known table.

A target names the row as "<table>:<primary key>", and before/after hold the
whole row as JSON (NULL = the row did not exist). Undo therefore needs no
per-action code: it writes `before` back (or deletes the row when `before` is
NULL) and records the undo as an audit row of its own.

Undo refuses (AuditConflict) when the row is no longer what the change left
(`after`): writing a whole old row back would silently discard every later edit
of that row. Columns owned by another writer (VOLATILE, e.g. the checker's
fail_count) are neither compared nor rolled back. A row that comes back by
INSERT is refused when it would collide with a newer row's unique key, instead
of replacing (deleting) that row. Undo of a PROTECTED target (a security
setting the admin changes only after a step-up) needs allow_protected=True,
which the caller passes only when it has checked a fresh step-up.

Callers write the audit row inside the same transaction as the change, so a
change never lands without its audit row or the other way round.
"""

import json
import secrets
import sqlite3
import time

from .db import row_dict, tx

# Tables whose rows can be audited and restored, with their primary key column.
TABLES = {
    "eco_override":       "url_key",
    "eco_local_entry":    "url_key",
    "eco_category":       "name",
    "eco_community_node": "id",
    "eco_block":          "id",
    "eco_setting":        "key",
    "eco_notice":         "id",
}

VOLATILE = {"eco_community_node": ("fail_count", "last_check_ts")}

PROTECTED = frozenset({"eco_setting:admin_allow_cidrs", "eco_setting:admin_require_totp"})


class AuditError(Exception):
    pass


class AuditConflict(AuditError):
    pass


def new_batch_id():
    return secrets.token_hex(8)


def target(table, pk):
    if table not in TABLES:
        raise AuditError(f"table {table!r} is not auditable")
    return f"{table}:{pk}"


def write_note(conn, actor, action, target_name, detail, ts=None):
    """Record a change that cannot be undone and whose row is deliberately not
    kept (e.g. a deleted inbox message: the text is the thing being purged).
    `detail` holds only non-sensitive facts. The target's table is not in TABLES,
    so undo refuses it."""
    cur = conn.execute(
        "INSERT INTO eco_audit(ts, actor, action, target, before_json, after_json, batch_id)"
        " VALUES (?, ?, ?, ?, ?, NULL, NULL)",
        (int(ts if ts is not None else time.time()), actor, action, target_name,
         json.dumps(detail, sort_keys=True)))
    return cur.lastrowid


def fetch_row(conn, table, pk):
    if table not in TABLES:
        raise AuditError(f"table {table!r} is not auditable")
    return row_dict(conn.execute(
        f"SELECT * FROM {table} WHERE {TABLES[table]} = ?", (pk,)).fetchone())


def write(conn, actor, action, table, pk, before, after, batch_id=None, ts=None):
    """Record one change. `before`/`after` are row dicts or None."""
    cur = conn.execute(
        "INSERT INTO eco_audit(ts, actor, action, target, before_json, after_json, batch_id)"
        " VALUES (?, ?, ?, ?, ?, ?, ?)",
        (int(ts if ts is not None else time.time()), actor, action, target(table, pk),
         None if before is None else json.dumps(before, sort_keys=True),
         None if after is None else json.dumps(after, sort_keys=True),
         batch_id),
    )
    return cur.lastrowid


def _split_target(tgt):
    table, _, pk = tgt.partition(":")
    if table not in TABLES or not pk:
        raise AuditError(f"cannot undo target {tgt!r}")
    if TABLES[table] == "id":
        pk = int(pk)
    return table, pk


def _comparable(table, row):
    if row is None:
        return None
    skip = VOLATILE.get(table, ())
    return {k: v for k, v in row.items() if k not in skip}


def _restore(conn, table, pk, row, current):
    pk_col = TABLES[table]
    if row is None:
        conn.execute(f"DELETE FROM {table} WHERE {pk_col} = ?", (pk,))
        return
    row = dict(row)
    if current is not None:
        for col in VOLATILE.get(table, ()):
            if col in current:
                row[col] = current[col]
    cols = list(row.keys())
    known = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
    unknown = [c for c in cols if c not in known]
    if unknown:
        raise AuditError(f"{table}: unknown column(s) {unknown} in audit row")
    if current is not None:
        conn.execute(f"UPDATE {table} SET {', '.join(c + ' = ?' for c in cols)}"
                     f" WHERE {pk_col} = ?", [row[c] for c in cols] + [pk])
        return
    try:
        conn.execute(f"INSERT INTO {table} ({', '.join(cols)})"
                     f" VALUES ({', '.join('?' for _ in cols)})", [row[c] for c in cols])
    except sqlite3.IntegrityError as exc:
        raise AuditConflict(f"{table}:{pk} cannot come back: {exc}") from exc


def _undo_one(conn, audit_row, actor, batch_id, now, force, allow_protected):
    if audit_row["undone_ts"] is not None:
        return False
    if audit_row["target"] in PROTECTED and not allow_protected:
        raise AuditError(f"undo of {audit_row['target']} needs a fresh step-up")
    table, pk = _split_target(audit_row["target"])
    before = None if audit_row["before_json"] is None else json.loads(audit_row["before_json"])
    after = None if audit_row["after_json"] is None else json.loads(audit_row["after_json"])
    current = fetch_row(conn, table, pk)
    if not force and _comparable(table, current) != _comparable(table, after):
        raise AuditConflict(f"{audit_row['target']} changed after audit row "
                            f"{audit_row['id']}; undo the later change first")
    _restore(conn, table, pk, before, current)
    conn.execute("UPDATE eco_audit SET undone_ts = ?, undone_by = ? WHERE id = ?",
                 (now, actor, audit_row["id"]))
    write(conn, actor, f"undo:{audit_row['action']}", table, pk, current,
          fetch_row(conn, table, pk), batch_id=batch_id, ts=now)
    return True


def undo(conn, audit_id, actor, force=False, allow_protected=False):
    """Undo one audit row. Returns False when it was already undone; raises
    AuditConflict when the row changed since (unless `force`)."""
    now = int(time.time())
    with tx(conn):
        row = conn.execute("SELECT * FROM eco_audit WHERE id = ?", (audit_id,)).fetchone()
        if row is None:
            raise AuditError(f"no audit row {audit_id}")
        return _undo_one(conn, row, actor, None, now, force, allow_protected)


def undo_batch(conn, batch_id, actor, force=False, allow_protected=False):
    """Undo every not-yet-undone row of a batch, newest first, all or nothing:
    one conflicting row rolls the whole batch back. Returns the count."""
    now = int(time.time())
    undo_batch_id = new_batch_id()
    n = 0
    with tx(conn):
        rows = conn.execute(
            "SELECT * FROM eco_audit WHERE batch_id = ? AND undone_ts IS NULL ORDER BY id DESC",
            (batch_id,)).fetchall()
        for row in rows:
            if _undo_one(conn, row, actor, undo_batch_id, now, force, allow_protected):
                n += 1
    return n
