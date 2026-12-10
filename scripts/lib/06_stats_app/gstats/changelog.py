"""The public changelog, written from eco_audit.

Only changes a visitor can already see on the page are published: a listing
added, removed, hidden or shown again, a caution set or cleared, verified or
unverified. A caution appears as "caution_set" with NO text (the text stays on
the listing row). Nothing else leaves this module: no actor, batch id, audit id,
inbox item, sender hash, setting, block or community-node removal. A community
node is named by its host only, as on the page (the submitted URL can carry a
path or query the page never shows). Rows that were undone are left out, and a
revert to the shipped values publishes what it visibly undid (shown again,
caution cleared, verification changed), so the log shows what stands.
"""

import json
import time
import urllib.parse

from . import store

KEEP = 100
SCAN = 600  # newest audit rows looked at; most are not public actions

# audit action -> public event
EVENTS = {
    "listing.add":            "added",
    "listing.delete":         "removed",
    "listing.hide":           "hidden",
    "listing.show":           "shown",
    "override.hide":          "hidden",   # gstats-admin hide (CLI, hub 08)
    "override.unhide":        "shown",
    "listing.caution":        "caution_set",
    "listing.auto_caution":   "caution_set",
    "listing.caution_clear":  "caution_cleared",
    "listing.auto_caution_clear": "caution_cleared",
    "listing.verify":         "verified",
    "listing.unverify":       "unverified",
    "community.verify":       "verified",
    "community.unverify":     "unverified",
}
PUBLIC_TABLES = ("eco_local_entry", "eco_override", "eco_community_node")


REVERT = "listing.revert"


def _action(row):
    """The action that stands for one audit row, or None. An "undo:<action>" row
    counts only when it was itself undone (a redo: the original action stands
    again)."""
    action = row["action"]
    if action.startswith("undo:"):
        return action[5:] if row["undone_ts"] is not None else None
    return action if row["undone_ts"] is None else None


def _revert_events(row, names):
    """What a revert to the shipped values visibly changed: the override it
    dropped (before_json) against the listing as it shows now."""
    before = _json(row["before_json"]) or {}
    now = names.get(row["target"].partition(":")[2]) or {}
    out = []
    if before.get("hidden") and not now.get("hidden"):
        out.append("shown")
    if isinstance(before.get("caution"), str) and before["caution"].strip() \
            and not now.get("caution"):
        out.append("caution_cleared")
    if before.get("verified") is not None and bool(before["verified"]) != bool(now.get("verified")):
        out.append("verified" if now.get("verified") else "unverified")
    return out


def _events(row, names):
    action = _action(row)
    if action == REVERT:
        return _revert_events(row, names)
    event = EVENTS.get(action)
    return [event] if event else []


def _json(text):
    try:
        value = json.loads(text) if text else None
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


def _label(row, names):
    """(name, url, category) for the row's listing; any may be None."""
    table, _, pk = row["target"].partition(":")
    if table not in PUBLIC_TABLES:
        return None
    data = _json(row["after_json"]) or _json(row["before_json"]) or {}
    url = data.get("url") if table != "eco_override" else None
    name = data.get("name") if isinstance(data.get("name"), str) else None
    if table == "eco_community_node":
        host = urllib.parse.urlparse(url or "").hostname
        return (host, None, None) if host else None
    known = names.get(pk)
    if known:
        return (known["name"], known["url"], known["category"])
    return (name or pk.split("://", 1)[-1], url or (pk if "://" in pk else None), None)


def _names(conn, shipped, shipped_dir):
    try:
        items = store.listings(conn, shipped, shipped_dir=shipped_dir)
    except store.ShippedLoadError:
        return {}
    out = {}
    for it in items:
        e = it["entry"]
        if e is not None:
            out[it["key"]] = {"name": e.get("name"), "url": e.get("url"),
                              "category": e.get("category"), "hidden": it["hidden"],
                              "caution": e.get("caution"), "verified": e.get("verified") is True}
    return out


def _text(value, limit):
    return value[:limit] if isinstance(value, str) and value else None


def build(conn, shipped=None, shipped_dir=None, now=None, keep=KEEP):
    names = _names(conn, shipped, shipped_dir)
    out = []
    for row in conn.execute("SELECT * FROM eco_audit ORDER BY id DESC LIMIT ?", (SCAN,)):
        events = _events(row, names)
        if not events:
            continue
        label = _label(row, names)
        if label is None or not label[0]:
            continue
        name, url, category = label
        for event in events:
            out.append({"ts": int(row["ts"]), "event": event, "name": _text(name, 120),
                        "url": _text(url, 300), "category": _text(category, 60)})
        if len(out) >= keep:
            break
    return {"generated": int(now if now is not None else time.time()), "entries": out[:keep]}
