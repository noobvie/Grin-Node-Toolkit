"""One-time import of the legacy JSON stores into stats.db.

  community_nodes.json   → eco_community_node
  ecosystem_hidden.json  → eco_override (hidden = 1)

Each file is imported in one transaction that also writes its eco_import row;
that row is what makes the import run once. After the commit the file is renamed
to <name>.imported and never read again. A file that cannot be read or parsed is
left exactly where it is, un-renamed, with a WARN on every run, so nothing it
holds is lost and the operator can fix it; the next run then imports it.

Both the checker and the submit server call ensure_imported() at start, so the
import happens on whichever runs first after an upgrade.
"""

import hashlib
import json
import os
import sys
import time

from . import audit, community, config, store
from .db import tx
from .urlkey import url_key

SOURCE_COMMUNITY = "community_nodes.json"
SOURCE_HIDDEN    = "ecosystem_hidden.json"


def _warn(msg):
    print(f"[WARN] {msg}", file=sys.stderr)


def _read(path):
    """(raw bytes, parsed JSON) or raises OSError / ValueError."""
    with open(path, "rb") as f:
        raw = f.read()
    return raw, json.loads(raw.decode("utf-8"))


def _already(conn, source):
    return conn.execute("SELECT 1 FROM eco_import WHERE source = ?",
                        (source,)).fetchone() is not None


def _finish(path):
    try:
        os.replace(path, path + ".imported")
    except FileNotFoundError:
        pass  # a concurrent import renamed it first
    except OSError as e:
        _warn(f"{path} imported but could not be renamed to .imported: {e} — "
              "it is ignored from now on")


def _import_one(conn, source, path, validate, apply_rows):
    """Shared flow: returns the number of rows imported, or None when nothing was
    imported (already done, no file, or a malformed file)."""
    if _already(conn, source):
        if os.path.exists(path):
            _warn(f"{path} exists but was already imported into stats.db — "
                  "it is ignored; make changes through gstats-admin")
        return None
    if not os.path.exists(path):
        return None
    try:
        raw, data = _read(path)
        validate(data)
    except (OSError, ValueError) as e:
        _warn(f"{path} not imported: {e} — fix or remove the file; it was left unchanged")
        return None
    now = int(time.time())
    with tx(conn):
        if _already(conn, source):
            return None
        rows = apply_rows(data, now)
        conn.execute(
            "INSERT INTO eco_import(source, path, sha256, rows, imported_ts) VALUES (?, ?, ?, ?, ?)",
            (source, path, hashlib.sha256(raw).hexdigest(), rows, now))
    _finish(path)
    print(f"[INFO] Imported {rows} row(s) from {path} into stats.db")
    return rows


def _validate_community(data):
    if not isinstance(data, dict):
        raise ValueError(f"expected a JSON object, got {type(data).__name__}")


def _validate_hidden(data):
    if not isinstance(data, list):
        raise ValueError(f"expected a JSON array, got {type(data).__name__}")


def import_community(conn, path=None):
    path = path or config.community_nodes_path()

    def apply_rows(data, now):
        inserted, skipped = community.import_rows(conn, data, now)
        for msg in skipped:
            _warn(f"{path}: skipped {msg}")
        return inserted

    return _import_one(conn, SOURCE_COMMUNITY, path, _validate_community, apply_rows)


def import_hidden(conn, path=None, shipped_dir=None):
    path = path or config.hidden_path()
    try:
        shipped = store.load_all_shipped(shipped_dir)
    except store.ShippedLoadError:
        shipped = []  # hashes are then NULL; the hide itself still imports

    def apply_rows(data, now):
        batch = audit.new_batch_id()
        n = 0
        seen = set()
        for u in data:
            if not isinstance(u, str) or not u.strip():
                continue
            key = url_key(u)
            if key in seen:
                continue
            seen.add(key)
            store.set_override(conn, u, {"hidden": 1}, actor="system:import",
                               action="override.import_hidden", shipped=shipped,
                               batch_id=batch, now=now, in_tx=True)
            n += 1
        return n

    return _import_one(conn, SOURCE_HIDDEN, path, _validate_hidden, apply_rows)


def ensure_imported(conn, shipped_dir=None):
    """Run both imports if they have not run yet. Never raises for a bad file."""
    return {
        SOURCE_COMMUNITY: import_community(conn),
        SOURCE_HIDDEN:    import_hidden(conn, shipped_dir=shipped_dir),
    }
