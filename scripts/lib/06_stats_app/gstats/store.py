"""Merged ecosystem listings: shipped JSON + local overrides + local-only entries.

The effective listing of a URL key is the shipped entry with the override's
non-NULL fields laid over it (hidden, caution, verified, name, category, sort),
followed by the local-only entries. The shipped sidecars stay read-only: a
self-update replaces them and every local choice survives in stats.db.

An override records the hash of the shipped entry it was made against. When an
update changes or drops that entry, the listing carries `upstream` = 'changed' or
'removed' so the admin can show it instead of silently picking a side.
"""

import hashlib
import ipaddress
import json
import os
import re
import sys
import time
import urllib.parse

from . import audit, categories, config
from .db import row_dict, tx
from .urlkey import url_key

OVERRIDE_FIELDS = ("hidden", "caution", "verified", "name", "category", "sort")


class ShippedLoadError(Exception):
    pass


def load_shipped(directory, filename, required=False):
    """Read one shipped sidecar (a JSON array). A failure prints the same
    [ERROR]/[WARN] line the checker has always printed; a required file raises
    ShippedLoadError, an optional one yields []."""
    path = os.path.join(directory, filename)
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, list):
            raise ValueError(f"expected a JSON array, got {type(data).__name__}")
        return data
    except (FileNotFoundError, json.JSONDecodeError, ValueError) as e:
        level = "ERROR" if required else "WARN"
        print(f"[{level}] {filename} load failed: {e}", file=sys.stderr)
        if required:
            raise ShippedLoadError(f"{filename}: {e}") from e
        return []


def load_all_shipped(directory=None):
    """Sites (required) then dev repos (optional), in file order."""
    directory = directory or config.shipped_dir()
    return (load_shipped(directory, config.SITES_FILE, required=True)
            + load_shipped(directory, config.DEV_FILE, required=False))


def entry_hash(entry):
    """Stable hash of a shipped entry: canonical JSON, keys sorted."""
    raw = json.dumps(entry, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def shipped_index(shipped):
    """{url_key: first shipped entry with that key}."""
    out = {}
    for e in shipped:
        if isinstance(e, dict) and isinstance(e.get("url"), str):
            out.setdefault(url_key(e["url"]), e)
    return out


def _apply_override(entry, ov):
    e = dict(entry)
    if ov is None:
        return e
    if ov["caution"] is not None:
        if ov["caution"].strip():
            e["caution"] = ov["caution"]
        else:
            e.pop("caution", None)
    if ov["verified"] is not None:
        if ov["verified"]:
            e["verified"] = True
        else:
            e.pop("verified", None)
    if ov["name"] is not None:
        e["name"] = ov["name"]
    if ov["category"] is not None:
        e["category"] = ov["category"]
    return e


def _local_as_entry(row):
    e = {"category": row["category"], "name": row["name"], "url": row["url"],
         "since": row["since"]}
    if row["type"] and row["type"] != "http":
        e["type"] = row["type"]
    if row["verified"]:
        e["verified"] = True
    if row["caution"]:
        e["caution"] = row["caution"]
    return e


def listings(conn, shipped=None, shipped_dir=None):
    """Every listing with its metadata, in display order:
    [{key, source ('shipped'|'local'), hidden, upstream, sort, entry}]. `entry` is
    the effective dict the page is built from (None for an override whose shipped
    entry is gone; those come last). `sort` is a position in the merged list: an
    override's or local entry's `sort`, else the shipped file position, with local
    entries after the shipped ones. Raises ShippedLoadError when the required
    sites sidecar cannot be read."""
    if shipped is None:
        shipped = load_all_shipped(shipped_dir)
    overrides = {r["url_key"]: r for r in conn.execute("SELECT * FROM eco_override")}
    out = []
    shipped_keys = set()
    for pos, entry in enumerate(shipped):
        if not isinstance(entry, dict):
            continue
        key = url_key(entry.get("url", ""))
        shipped_keys.add(key)
        ov = overrides.get(key)
        upstream = None
        if ov is not None and ov["shipped_hash"] and ov["shipped_hash"] != entry_hash(entry):
            upstream = "changed"
        out.append({
            "key": key, "source": "shipped",
            "hidden": bool(ov is not None and ov["hidden"]),
            "upstream": upstream,
            "sort": ov["sort"] if ov is not None and ov["sort"] is not None else pos,
            "entry": _apply_override(entry, ov),
        })
    for key, ov in overrides.items():
        if ov["shipped_hash"] and key not in shipped_keys:
            # The override outlived its shipped entry; keep it visible to the admin.
            out.append({"key": key, "source": "shipped", "hidden": bool(ov["hidden"]),
                        "upstream": "removed", "sort": None, "entry": None})
    base = len(shipped)
    for i, row in enumerate(conn.execute(
            "SELECT * FROM eco_local_entry ORDER BY COALESCE(sort, 1e18), created_ts, url_key")):
        if row["url_key"] in shipped_keys:
            print(f"[WARN] local entry {row['url']} duplicates a shipped entry — ignored",
                  file=sys.stderr)
            continue
        out.append({"key": row["url_key"], "source": "local", "hidden": bool(row["hidden"]),
                    "upstream": None,
                    "sort": row["sort"] if row["sort"] is not None else base + i,
                    "entry": _local_as_entry(row)})
    placed = [x for x in out if x["entry"] is not None]
    orphans = [x for x in out if x["entry"] is None]
    placed.sort(key=lambda x: x["sort"])  # stable: equal sort keeps file order
    return placed + orphans


def visible_entries(conn, shipped=None, shipped_dir=None):
    """The entry dicts the page shows: every listing that is not hidden."""
    return [x["entry"] for x in listings(conn, shipped, shipped_dir)
            if not x["hidden"] and x["entry"] is not None]


def get_override(conn, key):
    return row_dict(conn.execute("SELECT * FROM eco_override WHERE url_key = ?",
                                 (key,)).fetchone())


def set_override(conn, url, fields, actor, action="override.set", shipped=None,
                 batch_id=None, now=None, in_tx=False, accept_upstream=False):
    """Create or update the override for `url`'s key with `fields` (subset of
    OVERRIDE_FIELDS; a value of None means inherit) and write one audit row.
    Returns the new override row as a dict.

    A new override records the current shipped entry's hash. An existing one
    keeps the hash it has, so an unrelated edit (a hide, a caution) never clears
    an "upstream changed" flag; `accept_upstream=True` is the explicit action that
    takes the current shipped entry as the new base."""
    unknown = set(fields) - set(OVERRIDE_FIELDS)
    if unknown:
        raise ValueError(f"unknown override field(s): {sorted(unknown)}")
    key = url_key(url)
    now = int(now if now is not None else time.time())
    if shipped is None:
        try:
            shipped = load_all_shipped()
        except ShippedLoadError:
            shipped = []
    ship = shipped_index(shipped).get(key)

    def _write():
        before = get_override(conn, key)
        row = dict(before) if before else {
            "url_key": key, "hidden": 0, "caution": None, "verified": None,
            "name": None, "category": None, "sort": None}
        row.update(fields)
        row["hidden"] = 1 if row.get("hidden") else 0
        if before is None or accept_upstream or not before["shipped_hash"]:
            row["shipped_hash"] = entry_hash(ship) if ship is not None else None
        row["updated_ts"] = now
        row["updated_by"] = actor
        cols = list(row.keys())
        conn.execute(
            f"INSERT OR REPLACE INTO eco_override ({', '.join(cols)})"
            f" VALUES ({', '.join('?' for _ in cols)})", [row[c] for c in cols])
        after = get_override(conn, key)
        audit.write(conn, actor, action, "eco_override", key, before, after,
                    batch_id=batch_id, ts=now)
        return after

    if in_tx:
        return _write()
    with tx(conn):
        return _write()


# ── Validation and local entries (shared by the admin and the CLI) ─────────────

LISTING_TYPES = ("http", "github", "gitea", "stock")
URL_MAX = 300
NAME_MAX = 80
CAUTION_MAX = 300
CATEGORY_MAX = 60
CATEGORY_TYPO_DISTANCE = 2

_HOST_RE = re.compile(r"^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
                      r"(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")
_SINCE_RE = re.compile(r"^[A-Z][a-z]{2} (19|20)\d\d$")


class ValidationError(ValueError):
    """A refused input. `extra` carries machine-readable hints (a `suggestion`,
    a `field`) the admin shows next to the message."""

    def __init__(self, message, **extra):
        super().__init__(message)
        self.message = message
        self.extra = extra


def _is_ip(host):
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def normalize_url(raw):
    """The canonical form of a listing address, or ValidationError. https is
    required; http is accepted only for a .onion host. The fragment is dropped,
    credentials are refused, the host is lower-cased, and a bare host gets a
    trailing slash (the shipped sidecars' style; url_key ignores it)."""
    s = str(raw or "").strip()
    if not s:
        raise ValidationError("Enter the site's address.", field="url")
    if len(s) > URL_MAX:
        raise ValidationError(f"The address is at most {URL_MAX} characters.", field="url")
    if any(c.isspace() or ord(c) < 32 for c in s):
        raise ValidationError("The address must not contain spaces.", field="url")
    try:
        p = urllib.parse.urlsplit(s)
        port = p.port
    except ValueError:
        raise ValidationError("That is not a valid address.", field="url")
    scheme = p.scheme.lower()
    host = (p.hostname or "").lower()
    if scheme not in ("http", "https") or not host:
        raise ValidationError("Use a full address starting with https://", field="url")
    if "@" in p.netloc:
        raise ValidationError("The address must not contain a user name or password.",
                              field="url")
    if scheme == "http" and not host.endswith(".onion"):
        raise ValidationError("https is required (http is only accepted for .onion addresses).",
                              field="url")
    if not _HOST_RE.match(host) or _is_ip(host):
        raise ValidationError("Use a domain name, not an IP address.", field="url")
    netloc = host + (f":{port}" if port else "")
    path = p.path or ("/" if not p.query else "")
    return urllib.parse.urlunsplit((scheme, netloc, path, p.query, ""))


def edit_distance(a, b):
    """Levenshtein distance."""
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def suggest_category(name, existing):
    """The existing category that `name` is probably a typo of (distance 1..2,
    case ignored), or None."""
    best = None
    for cat in existing:
        d = edit_distance(name.lower(), cat.lower())
        if 0 < d <= CATEGORY_TYPO_DISTANCE and (best is None or d < best[0]):
            best = (d, cat)
    return best[1] if best else None


def category_aliases(conn):
    """{display name: category key} for every renamed category."""
    return {v["display"]: k for k, v in categories.load(conn).items() if v["display"]}


def resolve_category(name, existing, confirm_new=False, aliases=None):
    """The category to store for typed `name`: an existing one (matched ignoring
    case), the category shown under that name after a rename (`aliases`, from
    category_aliases: the operator types what the page shows), or a new one when
    it is not close to any existing name or the caller confirmed it. A near miss
    raises ValidationError with `suggestion`."""
    name = " ".join(str(name or "").split())
    if not name:
        raise ValidationError("Choose a category.", field="category")
    if len(name) > CATEGORY_MAX:
        raise ValidationError(f"A category name is at most {CATEGORY_MAX} characters.",
                              field="category")
    for cat in existing:
        if cat.lower() == name.lower():
            return cat
    for shown, cat in (aliases or {}).items():
        if shown.lower() == name.lower():
            return cat
    near = suggest_category(name, existing)
    if near and not confirm_new:
        raise ValidationError(f"Did you mean {near!r}? Use it, or confirm a new category.",
                              field="category", suggestion=near)
    return name


def clean_name(raw):
    name = " ".join(str(raw or "").split())
    if not name:
        raise ValidationError("Enter a name.", field="name")
    if len(name) > NAME_MAX:
        raise ValidationError(f"The name is at most {NAME_MAX} characters.", field="name")
    return name


def clean_caution(raw):
    text = " ".join(str(raw or "").split())
    if len(text) > CAUTION_MAX:
        raise ValidationError(f"The caution is at most {CAUTION_MAX} characters.",
                              field="caution")
    return text


def known_categories(conn, shipped=None, shipped_dir=None):
    """Every category in use, in listing order (hidden entries included)."""
    cats = []
    for x in listings(conn, shipped, shipped_dir):
        if x["entry"] is not None and x["entry"].get("category") not in cats:
            cats.append(x["entry"]["category"])
    return cats


def taken_keys(conn, shipped):
    """{url_key: 'shipped'|'local'|'community'} across every source."""
    out = {}
    for key in shipped_index(shipped):
        out[key] = "shipped"
    for r in conn.execute("SELECT url_key FROM eco_local_entry"):
        out.setdefault(r[0], "local")
    for r in conn.execute("SELECT url_key FROM eco_community_node"):
        out.setdefault(r[0], "community")
    return out


def _local_row(conn, key):
    return audit.fetch_row(conn, "eco_local_entry", key)


def add_local(conn, name, url, category, actor, listing_type="http", since="",
              confirm_category=False, shipped=None, shipped_dir=None, now=None):
    """Add a listing that exists only on this box. Every refusal is a
    ValidationError; a duplicate of any source (shipped, local, community) is one.
    Returns the new row."""
    now = int(now if now is not None else time.time())
    name = clean_name(name)
    url = normalize_url(url)
    if listing_type not in LISTING_TYPES:
        raise ValidationError("Unknown listing type.", field="type")
    since = " ".join(str(since or "").split())
    if since and not _SINCE_RE.match(since):
        raise ValidationError("Write the start as 'Jan 2019', or leave it empty.",
                              field="since")
    if shipped is None:
        shipped = load_all_shipped(shipped_dir)
    category = resolve_category(category, known_categories(conn, shipped), confirm_category,
                                aliases=category_aliases(conn))
    key = url_key(url)
    with tx(conn):
        owner = taken_keys(conn, shipped).get(key)
        if owner:
            raise ValidationError(f"That address is already listed ({owner}).",
                                  field="url", duplicate=owner)
        conn.execute(
            "INSERT INTO eco_local_entry(url_key, url, name, category, type, since, verified,"
            " caution, hidden, sort, created_ts, created_by, updated_ts)"
            " VALUES (?, ?, ?, ?, ?, ?, 0, NULL, 0, NULL, ?, ?, ?)",
            (key, url, name, category, listing_type, since or None, now, actor, now))
        after = _local_row(conn, key)
        audit.write(conn, actor, "listing.add", "eco_local_entry", key, None, after, ts=now)
    return after


def update_local(conn, key, fields, actor, action="listing.edit", now=None, in_tx=False):
    """Change name/category/caution/verified/hidden of a local entry; one audit
    row. Returns the new row, or None when `key` is not a local entry."""
    allowed = {"name", "category", "caution", "verified", "hidden"}
    unknown = set(fields) - allowed
    if unknown:
        raise ValueError(f"unknown local field(s): {sorted(unknown)}")
    now = int(now if now is not None else time.time())

    def _write():
        before = _local_row(conn, key)
        if before is None:
            return None
        row = dict(fields)
        for flag in ("verified", "hidden"):
            if flag in row:
                row[flag] = 1 if row[flag] else 0
        if "caution" in row:
            row["caution"] = row["caution"] or None
        row["updated_ts"] = now
        cols = list(row)
        conn.execute(f"UPDATE eco_local_entry SET {', '.join(c + ' = ?' for c in cols)}"
                     " WHERE url_key = ?", [row[c] for c in cols] + [key])
        after = _local_row(conn, key)
        audit.write(conn, actor, action, "eco_local_entry", key, before, after, ts=now)
        return after

    if in_tx:
        return _write()
    with tx(conn):
        return _write()


def delete_local(conn, key, actor, now=None):
    """Remove a local entry (undoable from the audit log). False when absent."""
    now = int(now if now is not None else time.time())
    with tx(conn):
        before = _local_row(conn, key)
        if before is None:
            return False
        conn.execute("DELETE FROM eco_local_entry WHERE url_key = ?", (key,))
        audit.write(conn, actor, "listing.delete", "eco_local_entry", key, before, None, ts=now)
    return True


def delete_override(conn, key, actor, now=None):
    """Drop every local change to a shipped entry (back to the shipped values).
    False when there was none."""
    now = int(now if now is not None else time.time())
    with tx(conn):
        before = get_override(conn, key)
        if before is None:
            return False
        conn.execute("DELETE FROM eco_override WHERE url_key = ?", (key,))
        audit.write(conn, actor, "listing.revert", "eco_override", key, before, None, ts=now)
    return True
