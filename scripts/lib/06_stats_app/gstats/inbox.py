"""Public support messages and problem reports in eco_inbox.

Nothing here reaches the public pages or any off-box channel. Only the salted IP
hash is stored. The rate limit and the duplicate check run in the insert's own
write transaction, so two concurrent posts cannot both slip under them.
The inbox is private to the operator: the public side never learns whether
anyone else sent a message.

Besides the per-sender limit, GLOBAL_PER_HOUR caps what all senders together
can store in an hour. Per-sender limits do not stop many addresses (a botnet)
from filling stats.db, and the admin has no bulk delete; the cap keeps the
worst case small at the price of turning messages away during a flood.
"""

import hashlib
import re
import time

from .db import tx

KINDS = ("support", "report")
MAX_MESSAGE = 2000
MAX_CONTACT = 200
MAX_LISTING = 500
RATE_MAX = 3
RATE_WINDOW = 86400
DUP_WINDOW = 30 * 86400
RATE_KIND = "inbox"
GLOBAL_PER_HOUR = 60


def body_hash(message):
    """Case and whitespace insensitive, so a re-sent message with a changed
    space or capital still counts as the same message."""
    norm = re.sub(r"\s+", " ", message).strip().lower()
    return hashlib.sha256(norm.encode()).hexdigest()


def clean(text):
    """Drop control characters (NUL included) except newline and tab."""
    return "".join(c for c in str(text) if c in "\n\t" or ord(c) >= 32).strip()


def add_public(conn, kind, message, contact, listing_key, ip_hash, now=None):
    """Store one message. Returns 'ok', 'rate', 'busy' (GLOBAL_PER_HOUR reached)
    or 'duplicate' (the same sender repeating a message within DUP_WINDOW).
    `ip_hash` None (no salt configured) skips the stored rate limit and the
    stored duplicate check: the caller limits and de-duplicates in memory."""
    if kind not in KINDS:
        raise ValueError(f"unknown kind {kind!r}")
    now = int(now if now is not None else time.time())
    bh = body_hash(message)
    with tx(conn):
        if ip_hash:
            conn.execute("DELETE FROM eco_rate_event WHERE kind = ? AND ts < ?",
                         (RATE_KIND, now - 2 * RATE_WINDOW))
            n = conn.execute(
                "SELECT COUNT(*) FROM eco_rate_event WHERE ip_hash = ? AND kind = ? AND ts > ?",
                (ip_hash, RATE_KIND, now - RATE_WINDOW)).fetchone()[0]
            if n >= RATE_MAX:
                return "rate"
        recent = conn.execute(
            "SELECT COUNT(*) FROM (SELECT ts FROM eco_inbox WHERE kind != 'system'"
            " ORDER BY id DESC LIMIT ?) WHERE ts > ?",
            (GLOBAL_PER_HOUR, now - 3600)).fetchone()[0]
        if recent >= GLOBAL_PER_HOUR:
            return "busy"
        # Per sender only: another person sending the same words is a separate
        # message, and a refusal must never tell a sender what others have sent.
        if ip_hash and conn.execute(
                "SELECT 1 FROM eco_inbox WHERE body_hash = ? AND ip_hash = ? AND ts > ? LIMIT 1",
                (bh, ip_hash, now - DUP_WINDOW)).fetchone():
            return "duplicate"
        conn.execute(
            "INSERT INTO eco_inbox(ts, kind, status, message, contact, listing_key,"
            " ip_hash, body_hash) VALUES (?, ?, 'new', ?, ?, ?, ?, ?)",
            (now, kind, message, contact or None, listing_key or None, ip_hash, bh))
        if ip_hash:
            conn.execute("INSERT INTO eco_rate_event(ip_hash, kind, ts) VALUES (?, ?, ?)",
                         (ip_hash, RATE_KIND, now))
    return "ok"
