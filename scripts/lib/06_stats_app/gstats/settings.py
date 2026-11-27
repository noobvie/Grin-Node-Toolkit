"""Operator settings in eco_setting (key -> text value)."""

import time

from . import audit
from .db import tx

TRUE = ("1", "true", "yes", "on")


def get(conn, key, default=None):
    row = conn.execute("SELECT value FROM eco_setting WHERE key = ?", (key,)).fetchone()
    return row[0] if row else default


def is_true(conn, key):
    return str(get(conn, key, "")).strip().lower() in TRUE


def set_value(conn, key, value, actor, now=None):
    conn.execute(
        "INSERT INTO eco_setting(key, value, updated_ts, updated_by) VALUES (?, ?, ?, ?)"
        " ON CONFLICT(key) DO UPDATE SET value = excluded.value,"
        " updated_ts = excluded.updated_ts, updated_by = excluded.updated_by",
        (key, str(value), int(now if now is not None else time.time()), actor))


def submissions_paused(conn):
    return is_true(conn, "submissions_paused")


def set_audited(conn, key, value, actor, action="setting.set", now=None):
    """set_value plus its eco_audit row, in one transaction. Every operator change
    (admin UI or CLI) goes through here; set_value alone is for system writes."""
    now = int(now if now is not None else time.time())
    with tx(conn):
        before = audit.fetch_row(conn, "eco_setting", key)
        set_value(conn, key, value, actor, now=now)
        after = audit.fetch_row(conn, "eco_setting", key)
        audit.write(conn, actor, action, "eco_setting", key, before, after, ts=now)
        return after
