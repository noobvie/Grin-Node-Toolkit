"""Categories screen: rename (display only) and reorder.

The shipped JSON is never touched. A rename or an order is stored in
eco_category and applied when ecosystem.json is built (gstats.render).
"""

from gstats import categories, store
from gstats.web import HttpError

from . import rendered


def _known(ctx):
    try:
        return store.known_categories(ctx.conn)
    except store.ShippedLoadError as exc:
        raise HttpError(503, f"The shipped listings cannot be read: {exc}")


def _counts(ctx):
    out = {}
    for item in store.listings(ctx.conn):
        if item["entry"] is not None:
            cat = item["entry"].get("category")
            out[cat] = out.get(cat, 0) + 1
    return out


def _list(ctx):
    rows = categories.effective(ctx.conn, _known(ctx))
    counts = _counts(ctx)
    for r in rows:
        r["count"] = counts.get(r["name"], 0)
    return 200, {"ok": True, "rows": rows}


def _rename(ctx):
    try:
        categories.rename(ctx.conn, ctx.field("name", 200), ctx.field("display", 200),
                          ctx.actor, _known(ctx), now=ctx.now)
    except categories.CategoryError as exc:
        raise HttpError(400, str(exc))
    return 200, rendered(ctx, {})


def _order(ctx):
    order = ctx.json().get("order")
    try:
        changed, batch = categories.reorder(ctx.conn, order, ctx.actor, _known(ctx),
                                            now=ctx.now)
    except categories.CategoryError as exc:
        raise HttpError(409, str(exc))
    return 200, rendered(ctx, {"changed": changed, "batch_id": batch if changed else None})


ROUTES = [
    ("GET", "/admin/api/categories", _list, {}),
    ("POST", "/admin/api/categories/rename", _rename, {}),
    ("POST", "/admin/api/categories/order", _order, {}),
]
