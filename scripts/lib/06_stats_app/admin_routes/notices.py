"""Notices screen: scheduled banners for the public pages.

The text is plain text everywhere: stored as typed (whitespace collapsed),
returned as data, shown by the admin with textContent and by the public pages
with textContent. Every change is audited (so it can be undone from the Audit
screen) and rebuilds notices.json at once.
"""

from gstats import notices
from gstats.web import HttpError

from . import int_field, rendered


def _list(ctx):
    return 200, {"ok": True, "now": ctx.now, "rows": notices.list_all(ctx.conn, ctx.now)}


def _fields(ctx):
    body = ctx.json()
    return {"pages": body.get("pages"), "level": body.get("level"),
            "text": body.get("text"), "start": body.get("start"), "end": body.get("end")}


def _save(ctx):
    fields = _fields(ctx)
    raw_id = ctx.json().get("id")
    try:
        if raw_id in (None, ""):
            notice_id = notices.create(ctx.conn, fields, ctx.actor, now=ctx.now)
        else:
            notice_id = int_field(ctx, "id", 1, 2 ** 62)
            notices.update(ctx.conn, notice_id, fields, ctx.actor, now=ctx.now)
    except notices.NoticeError as exc:
        raise HttpError(400, str(exc))
    return 200, rendered(ctx, {"id": notice_id})


def _delete(ctx):
    notice_id = int_field(ctx, "id", 1, 2 ** 62)
    try:
        notices.delete(ctx.conn, notice_id, ctx.actor, now=ctx.now)
    except notices.NoticeError as exc:
        raise HttpError(404, str(exc))
    return 200, rendered(ctx, {})


ROUTES = [
    ("GET", "/admin/api/notices", _list, {}),
    ("POST", "/admin/api/notices/save", _save, {}),
    ("POST", "/admin/api/notices/delete", _delete, {}),
]
