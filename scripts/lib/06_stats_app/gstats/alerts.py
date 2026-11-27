"""System review items in the admin inbox, raised by the checker.

Each condition is raised once: eco_alert remembers (kind, subject, signature)
and a later run that sees the same thing only moves its last_ts. A condition
that goes away (a redirect removed, a parking page replaced) is cleared, so it
alerts again if it comes back. Nothing here reaches the public page or any
off-box channel; the operator sees the unread count in the admin header.
"""

import json
import time

from .db import tx

MESSAGE_MAX = 1000


def raise_once(conn, kind, subject, signature, message, listing_key=None, meta=None,
               now=None, in_tx=False):
    """Add one inbox item (kind 'system') the first time this condition is seen.
    Returns the new inbox id, or None when it was already raised."""
    now = int(now if now is not None else time.time())
    signature = str(signature)[:200]

    def _write():
        cur = conn.execute(
            "INSERT OR IGNORE INTO eco_alert(kind, subject, signature, first_ts, last_ts)"
            " VALUES (?, ?, ?, ?, ?)", (kind, subject, signature, now, now))
        if cur.rowcount == 0:
            conn.execute("UPDATE eco_alert SET last_ts = ? WHERE kind = ? AND subject = ?"
                         " AND signature = ?", (now, kind, subject, signature))
            return None
        body = dict(meta or {}, alert=kind)
        inbox_id = conn.execute(
            "INSERT INTO eco_inbox(ts, kind, status, message, listing_key, meta_json)"
            " VALUES (?, 'system', 'new', ?, ?, ?)",
            (now, str(message)[:MESSAGE_MAX], listing_key,
             json.dumps(body, sort_keys=True))).lastrowid
        conn.execute("UPDATE eco_alert SET inbox_id = ? WHERE kind = ? AND subject = ?"
                     " AND signature = ?", (inbox_id, kind, subject, signature))
        return inbox_id

    if in_tx:
        return _write()
    with tx(conn):
        return _write()


def clear(conn, kind, subject):
    """Forget a condition that is no longer seen."""
    conn.execute("DELETE FROM eco_alert WHERE kind = ? AND subject = ?", (kind, subject))

