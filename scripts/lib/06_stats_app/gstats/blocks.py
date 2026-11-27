"""eco_block checks for the public endpoints.

A `domain` block names a registrable domain and covers every subdomain of it:
blocking `spam.example` refuses `spam.example` and `a.b.spam.example`, never
`notspam.example`. An `ip_hash` block holds the salted sender hash from
gstats.config.ip_hash. Expired blocks (expires_ts in the past) are ignored.
"""

import contextlib
import re
import time
import urllib.parse

from . import audit
from .db import row_dict, tx


def norm_domain(value):
    return str(value or "").strip().lower().strip(".")


def domain_blocked(conn, host, now=None):
    """True when `host` equals a blocked domain or is a subdomain of one."""
    host = norm_domain(host)
    if not host:
        return False
    now = int(now if now is not None else time.time())
    labels = host.split(".")
    candidates = [".".join(labels[i:]) for i in range(len(labels))]
    marks = ",".join("?" * len(candidates))
    row = conn.execute(
        f"SELECT 1 FROM eco_block WHERE kind = 'domain' AND value IN ({marks})"
        " AND (expires_ts IS NULL OR expires_ts > ?) LIMIT 1",
        (*candidates, now)).fetchone()
    return row is not None


def ip_blocked(conn, ip_hash, now=None):
    if not ip_hash:
        return False
    now = int(now if now is not None else time.time())
    return conn.execute(
        "SELECT 1 FROM eco_block WHERE kind = 'ip_hash' AND value = ?"
        " AND (expires_ts IS NULL OR expires_ts > ?) LIMIT 1",
        (ip_hash, now)).fetchone() is not None


_DOMAIN_RE = re.compile(r"^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
                        r"(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")


class BlockError(ValueError):
    pass


def clean_domain(value):
    """The domain to block from typed text: a bare domain, or the host of a
    pasted URL. BlockError when it is not a plausible domain name."""
    text = str(value or "").strip().lower()
    if "://" in text:
        text = urllib.parse.urlsplit(text).hostname or ""
    text = norm_domain(text.split("/")[0])
    if not _DOMAIN_RE.match(text):
        raise BlockError("Enter a domain such as spam.example.")
    return text


def list_blocks(conn):
    return [row_dict(r) for r in conn.execute("SELECT * FROM eco_block ORDER BY id DESC")]


def add_domain(conn, domain, reason, actor, batch_id=None, in_tx=False, now=None):
    """Block `domain` and its subdomains. Returns the row; BlockError when it is
    already blocked."""
    now = int(now if now is not None else time.time())
    with (contextlib.nullcontext() if in_tx else tx(conn)):
        if conn.execute("SELECT 1 FROM eco_block WHERE kind = 'domain' AND value = ?",
                        (domain,)).fetchone():
            raise BlockError("That domain is already blocked.")
        cur = conn.execute(
            "INSERT INTO eco_block(kind, value, reason, created_ts, created_by)"
            " VALUES ('domain', ?, ?, ?, ?)", (domain, (reason or "")[:200] or None, now, actor))
        after = audit.fetch_row(conn, "eco_block", cur.lastrowid)
        audit.write(conn, actor, "block.add", "eco_block", cur.lastrowid, None, after,
                    batch_id=batch_id, ts=now)
    return after


def block_sender(conn, ip_hash, days, reason, actor, now=None):
    """Refuse the public endpoints to `ip_hash` for `days` days. An existing
    block (possibly expired) is re-armed instead of duplicated. Returns the row."""
    if not ip_hash:
        raise BlockError("This message carries no sender hash, so the sender cannot be blocked.")
    now = int(now if now is not None else time.time())
    expires = now + int(days) * 86400
    with tx(conn):
        before = row_dict(conn.execute(
            "SELECT * FROM eco_block WHERE kind = 'ip_hash' AND value = ?", (ip_hash,)).fetchone())
        if before is None:
            cur = conn.execute(
                "INSERT INTO eco_block(kind, value, reason, created_ts, created_by, expires_ts)"
                " VALUES ('ip_hash', ?, ?, ?, ?, ?)",
                (ip_hash, (reason or "")[:200] or None, now, actor, expires))
            block_id = cur.lastrowid
        else:
            block_id = before["id"]
            conn.execute("UPDATE eco_block SET expires_ts = ?, reason = ?, created_by = ?"
                         " WHERE id = ?", (expires, (reason or "")[:200] or before["reason"],
                                           actor, block_id))
        after = audit.fetch_row(conn, "eco_block", block_id)
        audit.write(conn, actor, "block.sender", "eco_block", block_id, before, after, ts=now)
    return after


def remove_block(conn, block_id, actor, now=None):
    """Delete one block. False when it is gone."""
    now = int(now if now is not None else time.time())
    with tx(conn):
        before = audit.fetch_row(conn, "eco_block", block_id)
        if before is None:
            return False
        conn.execute("DELETE FROM eco_block WHERE id = ?", (block_id,))
        audit.write(conn, actor, "block.remove", "eco_block", block_id, before, None, ts=now)
    return True
