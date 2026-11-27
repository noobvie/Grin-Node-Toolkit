"""Category order and display names (eco_category).

An entry carries its category under the name the shipped JSON (or the admin form)
gave it. eco_category rows only decide how that name is shown: `display` renames
it, `sort` fixes its position. With no rows the page keeps the order the
listings come in, exactly as before. Once the order is saved every category has a
row; a category that appears later (a new shipped entry) goes after them.

Two names are keyed in the page's own script (the exchange warning and the
repo-date layout), so they cannot be renamed.
"""

import time

from . import audit
from .db import tx

LOCKED = ("Exchange", "Development progress")
NAME_MAX = 60


class CategoryError(ValueError):
    pass


def load(conn):
    """{name: {sort, display}} for every stored row."""
    return {r["name"]: {"sort": r["sort"], "display": r["display"]}
            for r in conn.execute("SELECT name, sort, display FROM eco_category")}


def apply(conn, services):
    """Reorder and rename the category of each service row (a list of dicts,
    each with `category` = its key). No stored rows = unchanged."""
    cfg = load(conn)
    if not cfg:
        return services
    seen = []
    for s in services:
        if s["category"] not in seen:
            seen.append(s["category"])
    rank = {c: (cfg[c]["sort"] if c in cfg else 10000 + i) for i, c in enumerate(seen)}
    ordered = sorted(services, key=lambda s: rank[s["category"]])  # stable
    for s in ordered:
        shown = (cfg.get(s["category"]) or {}).get("display")
        if shown:
            s["category"] = shown
    return ordered


def effective(conn, keys_in_order):
    """Rows for the admin: [{name, display, shown, sort}] in page order. `keys_in_order`
    = every category currently in use, in listing order."""
    cfg = load(conn)
    names = list(dict.fromkeys(keys_in_order))
    for n in cfg:
        if n not in names:
            names.append(n)
    rank = {n: (cfg[n]["sort"] if n in cfg else 10000 + i) for i, n in enumerate(names)}
    names.sort(key=lambda n: rank[n])
    return [{"name": n, "display": (cfg.get(n) or {}).get("display") or "",
             "shown": (cfg.get(n) or {}).get("display") or n,
             "locked": n in LOCKED} for n in names]


def _clean(value):
    value = " ".join(str(value or "").split())
    if len(value) > NAME_MAX:
        raise CategoryError(f"A category name is at most {NAME_MAX} characters.")
    return value


def rename(conn, name, display, actor, known, now=None):
    """Show category `name` as `display` ('' restores its own name). `known` =
    the keys in use, in listing order. Refuses a locked name and a display that is already another
    category's name."""
    now = int(now if now is not None else time.time())
    display = _clean(display)
    if name not in known and name not in load(conn):
        raise CategoryError("Unknown category.")
    if name in LOCKED:
        raise CategoryError(f"{name!r} cannot be renamed: the page's own script keys on it.")
    if display and display != name:
        taken = {c.lower() for c in known if c != name}
        taken |= {(v["display"] or "").lower() for k, v in load(conn).items() if k != name}
        if display.lower() in taken or display in LOCKED:
            raise CategoryError("Another category already uses that name.")
    with tx(conn):
        before = audit.fetch_row(conn, "eco_category", name)
        # A new row keeps the position the category has without one.
        known = list(known)
        sort = before["sort"] if before else 10000 + (
            known.index(name) if name in known else len(known))
        conn.execute(
            "INSERT INTO eco_category(name, sort, updated_ts, display) VALUES (?, ?, ?, ?)"
            " ON CONFLICT(name) DO UPDATE SET display = excluded.display,"
            " updated_ts = excluded.updated_ts",
            (name, sort, now, display if display and display != name else None))
        after = audit.fetch_row(conn, "eco_category", name)
        audit.write(conn, actor, "category.rename", "eco_category", name, before, after, ts=now)
    return after


def reorder(conn, order, actor, known, now=None):
    """Save the full order. `order` must list each key in use exactly once.
    One audit row per category whose row changes, sharing a batch id."""
    now = int(now if now is not None else time.time())
    if not isinstance(order, list) or not all(isinstance(n, str) for n in order):
        raise CategoryError("Bad order.")
    wanted = set(known) | set(load(conn))
    if len(set(order)) != len(order) or set(order) != wanted:
        raise CategoryError("The order must list every category exactly once. Reload the page.")
    batch = audit.new_batch_id()
    changed = 0
    with tx(conn):
        for pos, name in enumerate(order):
            before = audit.fetch_row(conn, "eco_category", name)
            if before is not None and before["sort"] == pos:
                continue
            conn.execute(
                "INSERT INTO eco_category(name, sort, updated_ts) VALUES (?, ?, ?)"
                " ON CONFLICT(name) DO UPDATE SET sort = excluded.sort,"
                " updated_ts = excluded.updated_ts", (name, pos, now))
            audit.write(conn, actor, "category.reorder", "eco_category", name, before,
                        audit.fetch_row(conn, "eco_category", name), batch_id=batch, ts=now)
            changed += 1
    return changed, batch
