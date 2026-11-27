"""Scheduled banners for the public pages (eco_notice), written to notices.json.

A notice has plain text (never HTML), a level (info | warn), the pages it shows
on and a UTC window [start, end). `page` holds the page names joined by commas.
Times are stored as epoch seconds; the admin enters "YYYY-MM-DD HH:MM" in UTC.

notices.json carries only notices whose end is still ahead and whose start is no
more than LOOKAHEAD away, so an expired or far-future notice is not published at
all. The pages check start and end again against the visitor's clock, which
makes a notice begin and end on time between two renders (a render happens
after every admin change and at the top of each hour).
"""

import time
from datetime import datetime, timezone

from . import audit
from .db import tx

PAGES = ("stats", "index", "ecosystem")
LEVELS = ("info", "warn")
TEXT_MAX = 300
MAX_ROWS = 50
MAX_SPAN = 366 * 86400
LOOKAHEAD = 2 * 3600
TIME_MAX = 2 ** 40  # far past any real date; keeps a typed number inside SQLite's range


class NoticeError(Exception):
    pass


def parse_time(value, field):
    """Epoch seconds from an int or a UTC 'YYYY-MM-DD HH:MM' / '...THH:MM' string."""
    if isinstance(value, bool):
        raise NoticeError(f"Bad {field}.")
    if isinstance(value, int):
        if not 0 < value < TIME_MAX:
            raise NoticeError(f"Bad {field}.")
        return value
    if not isinstance(value, str):
        raise NoticeError(f"Bad {field}.")
    text = value.strip().replace("T", " ")
    for fmt in ("%Y-%m-%d %H:%M", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            return int(datetime.strptime(text, fmt).replace(tzinfo=timezone.utc).timestamp())
        except ValueError:
            continue
    raise NoticeError(f"The {field} must look like 2026-12-01 09:00 (UTC).")


def clean_text(value):
    if not isinstance(value, str):
        raise NoticeError("Text is required.")
    text = " ".join(value.split())
    if not text:
        raise NoticeError("Text is required.")
    if len(text) > TEXT_MAX:
        raise NoticeError(f"Text is limited to {TEXT_MAX} characters.")
    if any(ord(c) < 32 or ord(c) == 127 for c in text):
        raise NoticeError("Text cannot contain control characters.")
    return text


def validate(fields, now):
    """The cleaned {pages, level, text, start_ts, end_ts}; raises NoticeError."""
    pages = fields.get("pages")
    if not isinstance(pages, list) or not all(isinstance(p, str) for p in pages):
        raise NoticeError("Choose at least one page.")
    if any(p not in PAGES for p in pages):
        raise NoticeError("Unknown page.")
    pages = [p for p in PAGES if p in pages]
    if not pages:
        raise NoticeError("Choose at least one page.")
    level = fields.get("level")
    if level not in LEVELS:
        raise NoticeError("Level must be info or warn.")
    start = fields.get("start")
    start_ts = now if start in (None, "") else parse_time(start, "start")
    if fields.get("end") in (None, ""):
        raise NoticeError("An end time is required, so a notice cannot stay up forever.")
    end_ts = parse_time(fields.get("end"), "end")
    if end_ts <= start_ts:
        raise NoticeError("The end must be after the start.")
    if end_ts - start_ts > MAX_SPAN:
        raise NoticeError("A notice can run for at most a year.")
    return {"pages": pages, "level": level, "text": clean_text(fields.get("text")),
            "start_ts": start_ts, "end_ts": end_ts}


def _row(r, now):
    if r["end_ts"] is not None and r["end_ts"] <= now:
        status = "expired"
    elif r["start_ts"] is not None and r["start_ts"] > now:
        status = "scheduled"
    else:
        status = "active"
    return {"id": r["id"], "pages": [p for p in (r["page"] or "").split(",") if p in PAGES],
            "level": r["level"], "text": r["text"], "start_ts": r["start_ts"],
            "end_ts": r["end_ts"], "status": status}


def list_all(conn, now=None):
    now = int(now if now is not None else time.time())
    return [_row(r, now) for r in conn.execute(
        "SELECT * FROM eco_notice ORDER BY COALESCE(end_ts, 1e18) DESC, id DESC")]


def _values(clean):
    return (",".join(clean["pages"]), clean["level"], clean["text"],
            clean["start_ts"], clean["end_ts"])


def create(conn, fields, actor, now=None):
    now = int(now if now is not None else time.time())
    clean = validate(fields, now)
    with tx(conn):
        count = conn.execute("SELECT COUNT(*) FROM eco_notice").fetchone()[0]
        if count >= MAX_ROWS:
            raise NoticeError(f"At most {MAX_ROWS} notices are kept; delete an old one.")
        cur = conn.execute(
            "INSERT INTO eco_notice(page, level, text, start_ts, end_ts, created_ts, created_by)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)", (*_values(clean), now, actor))
        audit.write(conn, actor, "notice.add", "eco_notice", cur.lastrowid, None,
                    audit.fetch_row(conn, "eco_notice", cur.lastrowid), ts=now)
    return cur.lastrowid


def update(conn, notice_id, fields, actor, now=None):
    now = int(now if now is not None else time.time())
    clean = validate(fields, now)
    with tx(conn):
        before = audit.fetch_row(conn, "eco_notice", notice_id)
        if before is None:
            raise NoticeError("That notice no longer exists.")
        conn.execute("UPDATE eco_notice SET page = ?, level = ?, text = ?, start_ts = ?,"
                     " end_ts = ? WHERE id = ?", (*_values(clean), notice_id))
        audit.write(conn, actor, "notice.edit", "eco_notice", notice_id, before,
                    audit.fetch_row(conn, "eco_notice", notice_id), ts=now)


def delete(conn, notice_id, actor, now=None):
    now = int(now if now is not None else time.time())
    with tx(conn):
        before = audit.fetch_row(conn, "eco_notice", notice_id)
        if before is None:
            raise NoticeError("That notice no longer exists.")
        conn.execute("DELETE FROM eco_notice WHERE id = ?", (notice_id,))
        audit.write(conn, actor, "notice.delete", "eco_notice", notice_id, before, None, ts=now)


def document(conn, now=None):
    """The notices.json document: what the pages may show at `now` or within
    LOOKAHEAD. Nothing about who wrote a notice is published."""
    now = int(now if now is not None else time.time())
    out = []
    for r in conn.execute("SELECT * FROM eco_notice WHERE end_ts > ? AND start_ts <= ?"
                          " ORDER BY start_ts, id", (now, now + LOOKAHEAD)):
        row = _row(r, now)
        if row["pages"]:
            out.append({"id": row["id"], "pages": row["pages"], "level": row["level"],
                        "text": row["text"], "start_ts": row["start_ts"],
                        "end_ts": row["end_ts"]})
    return {"generated": now, "notices": out}
