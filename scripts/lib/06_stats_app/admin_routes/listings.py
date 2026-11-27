"""Listings screen: every ecosystem listing, shipped or local, with its actions.

A shipped listing is never edited: hide, caution, verified and edits are stored
as an override laid over it (gstats.store). A local listing is a row of its own.
Every change is audited, then the page is rebuilt (gstats.render) so it shows at
once. Validation lives in gstats.store and is shared with the CLI.

Each row also carries what the checks know: state and uptime (as the page shows
them), where the expiry date came from, a warning when a hand-typed date is
near, and the redirect / parking / issuer facts behind ownership alerts.
Re-check probes the one row now, stores it, and rebuilds the page without
moving the page's "Updated" time (gstats.checks.runner).
"""

import urllib.parse

from gstats import categories, check_results, render, store
from gstats.checks import http as http_checks, ownership, runner
from gstats.web import HttpError

from . import bool_field, rendered

KEY_MAX = 400


def _validation(fn):
    def wrapped(ctx):
        try:
            return fn(ctx)
        except store.ValidationError as exc:
            raise HttpError(400, exc.message, **exc.extra)
        except categories.CategoryError as exc:
            raise HttpError(400, str(exc), field="category")
    wrapped.__name__ = fn.__name__
    return wrapped


def _shipped(ctx):
    try:
        return store.load_all_shipped()
    except store.ShippedLoadError as exc:
        raise HttpError(503, f"The shipped listings cannot be read: {exc}")


def _find(ctx, shipped):
    key = ctx.field("key", KEY_MAX)
    for item in store.listings(ctx.conn, shipped):
        if item["key"] == key:
            return item
    raise HttpError(404, "That listing no longer exists. Reload the page.")


def _live(item):
    if item["entry"] is None:
        raise HttpError(400, "The shipped entry is gone; remove the leftover change instead.")
    return item["entry"]


def _check_facts(row, chk, res, uptimes, ref):
    """State, uptime, expiry source and the ownership facts of one listing."""
    health = render.apply_health({"ok": res.get("ok")}, "service", chk, uptimes)
    row.update(state=health["state"], uptime_7d=health["uptime_7d"],
               uptime_30d=health["uptime_30d"])
    source = res.get("expiry_source")
    days = res.get("expiry_days")
    row["expiry_source"] = source if source in ("rdap", "whois", "manual") else None
    row["expiry_days"] = days if isinstance(days, int) and not isinstance(days, bool) else None
    row["manual_expiry_soon"] = (row["expiry_source"] == "manual" and row["expiry_days"] is not None
                                 and row["expiry_days"] <= ownership.MANUAL_WARN_DAYS)
    row["unmaintained"] = render.apply_unmaintained(dict(res), ref).get("unmaintained") is True
    final = (chk or {}).get("final_host")
    listed = (urllib.parse.urlparse(row["url"]).hostname or "").lower()
    row["redirects_to"] = (final if final and http_checks.site_domain(final)
                           != http_checks.site_domain(listed) else None)
    row["parked"] = bool((chk or {}).get("parked"))
    row["cert_issuer"] = (chk or {}).get("cert_issuer")
    return row


def _row(item, checks, shipped_by_key, uptimes=None, ref=None):
    e = item["entry"] or {}
    chk = checks.get(("service", item["key"]))
    res = (chk or {}).get("result") or {}
    row = {
        "key": item["key"], "source": item["source"], "hidden": item["hidden"],
        "upstream": item["upstream"], "name": e.get("name") or item["key"],
        "url": e.get("url") or item["key"], "category": e.get("category", ""),
        "type": e.get("type", "http"), "since": e.get("since"),
        "verified": e.get("verified") is True, "caution": e.get("caution") or "",
        "orphan": item["entry"] is None,
        "checked_ts": chk["checked_ts"] if chk else None,
        "ok": res.get("ok") if chk else None,
        "status_code": chk["status_code"] if chk else None,
        "consecutive_fail": chk["consecutive_fail"] if chk else 0,
    }
    if item["upstream"] == "changed":
        s = shipped_by_key.get(item["key"]) or {}
        row["shipped"] = {k: s.get(k) for k in ("name", "category", "caution", "verified", "since")}
    return _check_facts(row, chk, res, uptimes or {}, ref)


def _list(ctx):
    shipped = _shipped(ctx)
    items = store.listings(ctx.conn, shipped)
    checks = check_results.last_results(ctx.conn, "service")
    ref = check_results.last_full_run(ctx.conn, checks)
    uptimes = check_results.uptime(ctx.conn, ref) if ref is not None else {}
    by_key = store.shipped_index(shipped)
    cats = store.known_categories(ctx.conn, shipped)
    shown = {c["name"]: c["shown"] for c in categories.effective(ctx.conn, cats)}
    rows = []
    for item in items:
        row = _row(item, checks, by_key, uptimes, ref)
        row["category_shown"] = shown.get(row["category"], row["category"])
        rows.append(row)
    return 200, {"ok": True, "rows": rows, "categories": [
        {"name": c, "shown": shown.get(c, c)} for c in cats]}


def _change(ctx, item, shipped_fields, local_fields, action):
    """Apply one field change to a shipped (override) or local listing."""
    entry = _live(item)
    if item["source"] == "local":
        store.update_local(ctx.conn, item["key"], local_fields, ctx.actor, action=action,
                           now=ctx.now)
    else:
        store.set_override(ctx.conn, entry["url"], shipped_fields, ctx.actor, action=action,
                           now=ctx.now)


def _hide(ctx):
    item = _find(ctx, _shipped(ctx))
    hidden = bool_field(ctx, "hidden")
    _change(ctx, item, {"hidden": int(hidden)}, {"hidden": hidden},
            "listing.hide" if hidden else "listing.show")
    return 200, rendered(ctx, {"key": item["key"], "hidden": hidden})


def _caution(ctx):
    item = _find(ctx, _shipped(ctx))
    text = store.clean_caution(ctx.field("text", 1000))
    _change(ctx, item, {"caution": text}, {"caution": text},
            "listing.caution" if text else "listing.caution_clear")
    return 200, rendered(ctx, {"key": item["key"], "caution": text})


def _verified(ctx):
    item = _find(ctx, _shipped(ctx))
    value = bool_field(ctx, "verified")
    _change(ctx, item, {"verified": int(value)}, {"verified": value},
            "listing.verify" if value else "listing.unverify")
    return 200, rendered(ctx, {"key": item["key"], "verified": value})


def _edit(ctx):
    shipped = _shipped(ctx)
    item = _find(ctx, shipped)
    entry = _live(item)
    name = store.clean_name(ctx.field("name", 500))
    category = store.resolve_category(
        ctx.field("category", 500), store.known_categories(ctx.conn, shipped),
        ctx.json().get("confirm_category") is True, aliases=store.category_aliases(ctx.conn))
    fields = {}
    if name != entry.get("name"):
        fields["name"] = name
    if category != entry.get("category"):
        fields["category"] = category
    if not fields:
        return 200, {"ok": True, "rendered": False, "unchanged": True}
    _change(ctx, item, fields, fields, "listing.edit")
    return 200, rendered(ctx, {"key": item["key"]})


def _add(ctx):
    row = store.add_local(
        ctx.conn, ctx.field("name", 500), ctx.field("url", 1000), ctx.field("category", 500),
        ctx.actor, listing_type=ctx.field("type", 20) or "http", since=ctx.field("since", 40),
        confirm_category=ctx.json().get("confirm_category") is True, now=ctx.now)
    return 200, rendered(ctx, {"key": row["url_key"]})


def _delete(ctx):
    item = _find(ctx, _shipped(ctx))
    if item["source"] != "local":
        raise HttpError(400, "A shipped listing cannot be deleted here. Hide it instead; "
                             "removing it for everyone is an edit of the shipped list.")
    store.delete_local(ctx.conn, item["key"], ctx.actor, now=ctx.now)
    return 200, rendered(ctx, {"key": item["key"]})


def _revert(ctx):
    item = _find(ctx, _shipped(ctx))
    if item["source"] != "shipped" or not store.delete_override(
            ctx.conn, item["key"], ctx.actor, now=ctx.now):
        raise HttpError(400, "This listing has no local changes to remove.")
    return 200, rendered(ctx, {"key": item["key"]})


def _accept_upstream(ctx):
    item = _find(ctx, _shipped(ctx))
    if item["upstream"] != "changed":
        raise HttpError(400, "The shipped entry has not changed since your edit.")
    entry = _live(item)
    store.set_override(ctx.conn, entry["url"], {}, ctx.actor,
                       action="listing.accept_upstream", accept_upstream=True, now=ctx.now)
    return 200, rendered(ctx, {"key": item["key"]})


def _recheck(ctx):
    item = _find(ctx, _shipped(ctx))
    _live(item)
    try:
        row = runner.recheck(ctx.conn, item["key"], now=ctx.now)
    except runner.RecheckError as exc:
        raise HttpError(404, str(exc))
    up = row["ok"] is True
    return 200, rendered(ctx, {"key": item["key"], "up": up, "message":
                               "Checked now: it answers." if up
                               else "Checked now: it did not answer."})


ROUTES = [
    ("GET", "/admin/api/listings", _list, {}),
    ("POST", "/admin/api/listings/hide", _validation(_hide), {}),
    ("POST", "/admin/api/listings/caution", _validation(_caution), {}),
    ("POST", "/admin/api/listings/verified", _validation(_verified), {}),
    ("POST", "/admin/api/listings/edit", _validation(_edit), {}),
    ("POST", "/admin/api/listings/add", _validation(_add), {}),
    ("POST", "/admin/api/listings/delete", _validation(_delete), {}),
    ("POST", "/admin/api/listings/revert", _validation(_revert), {}),
    ("POST", "/admin/api/listings/accept_upstream", _validation(_accept_upstream), {}),
    ("POST", "/admin/api/listings/recheck", _validation(_recheck), {}),
]
