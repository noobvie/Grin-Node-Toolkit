"""stats.db connection, schema and numbered migrations for the eco_* / adm_* tables.

stats.db is shared with the stats collector and the checker's own tables
(dns_seed_*, ecosystem_service_history), so this module only ever creates tables
with the eco_ / adm_ prefix and tracks its version in eco_schema_version, never in
PRAGMA user_version.

Connections run in autocommit mode (isolation_level=None): a write takes the lock
only for its own statement or for an explicit tx() block. A long-held implicit
write transaction in the hourly checker would otherwise block the submit server
for the whole run.

Adding a migration: append (N, (statement, ...)) to MIGRATIONS with N one higher
than the last. A shipped migration is never edited, because a box that already
applied it would never see the change.
"""

import contextlib
import os
import sqlite3
import time

from . import config

BUSY_TIMEOUT_MS = 30000

_SCHEMA_V1 = (
    # Local overrides laid over a shipped listing, keyed by URL key. NULL in a
    # field means "inherit the shipped value"; caution '' means "cleared".
    # shipped_hash = the shipped entry's hash when the override was made, so an
    # upstream change can be flagged instead of silently picking a side.
    """CREATE TABLE IF NOT EXISTS eco_override (
        url_key       TEXT PRIMARY KEY,
        hidden        INTEGER NOT NULL DEFAULT 0,
        caution       TEXT,
        verified      INTEGER,
        name          TEXT,
        category      TEXT,
        sort          INTEGER,
        shipped_hash  TEXT,
        updated_ts    INTEGER NOT NULL,
        updated_by    TEXT NOT NULL
    )""",
    # Listings that exist only on this box (added in the admin, never shipped).
    """CREATE TABLE IF NOT EXISTS eco_local_entry (
        url_key       TEXT PRIMARY KEY,
        url           TEXT NOT NULL,
        name          TEXT NOT NULL,
        category      TEXT NOT NULL,
        type          TEXT NOT NULL DEFAULT 'http',
        since         TEXT,
        verified      INTEGER NOT NULL DEFAULT 0,
        caution       TEXT,
        hidden        INTEGER NOT NULL DEFAULT 0,
        sort          INTEGER,
        created_ts    INTEGER NOT NULL,
        created_by    TEXT NOT NULL,
        updated_ts    INTEGER NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS eco_category (
        name          TEXT PRIMARY KEY,
        sort          INTEGER NOT NULL DEFAULT 0,
        updated_ts    INTEGER NOT NULL
    )""",
    # Community wallet-API nodes. url is kept exactly as submitted; url_key is
    # the dedup key. fail_count is owned by the checker, everything else by the
    # submit path and the admin.
    """CREATE TABLE IF NOT EXISTS eco_community_node (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        url           TEXT NOT NULL,
        url_key       TEXT NOT NULL UNIQUE,
        host          TEXT NOT NULL,
        net           TEXT NOT NULL CHECK (net IN ('mainnet', 'testnet')),
        submitted_ts  INTEGER,
        fail_count    INTEGER NOT NULL DEFAULT 0,
        verified      INTEGER NOT NULL DEFAULT 0,
        ip_hash       TEXT,
        source        TEXT NOT NULL DEFAULT 'submit',
        last_check_ts INTEGER,
        extra_json    TEXT
    )""",
    "CREATE INDEX IF NOT EXISTS eco_community_node_host ON eco_community_node(host)",
    # Blocks: kind 'domain' (registrable domain and its subdomains) or 'ip_hash'.
    """CREATE TABLE IF NOT EXISTS eco_block (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        kind          TEXT NOT NULL CHECK (kind IN ('domain', 'ip_hash')),
        value         TEXT NOT NULL,
        reason        TEXT,
        created_ts    INTEGER NOT NULL,
        created_by    TEXT NOT NULL,
        expires_ts    INTEGER,
        UNIQUE (kind, value)
    )""",
    """CREATE TABLE IF NOT EXISTS eco_setting (
        key           TEXT PRIMARY KEY,
        value         TEXT NOT NULL,
        updated_ts    INTEGER NOT NULL,
        updated_by    TEXT NOT NULL
    )""",
    # One row per change to one target. before/after are row JSON (NULL = no row),
    # so undo is "write `before` back". A bulk action shares one batch_id.
    """CREATE TABLE IF NOT EXISTS eco_audit (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        ts            INTEGER NOT NULL,
        actor         TEXT NOT NULL,
        action        TEXT NOT NULL,
        target        TEXT NOT NULL,
        before_json   TEXT,
        after_json    TEXT,
        batch_id      TEXT,
        undone_ts     INTEGER,
        undone_by     TEXT
    )""",
    "CREATE INDEX IF NOT EXISTS eco_audit_ts ON eco_audit(ts)",
    "CREATE INDEX IF NOT EXISTS eco_audit_batch ON eco_audit(batch_id)",
    # Support messages, listing reports and system review items.
    """CREATE TABLE IF NOT EXISTS eco_inbox (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        ts            INTEGER NOT NULL,
        kind          TEXT NOT NULL CHECK (kind IN ('support', 'report', 'system')),
        status        TEXT NOT NULL DEFAULT 'new'
                      CHECK (status IN ('new', 'read', 'archived')),
        message       TEXT NOT NULL,
        contact       TEXT,
        listing_key   TEXT,
        ip_hash       TEXT,
        body_hash     TEXT,
        meta_json     TEXT
    )""",
    "CREATE INDEX IF NOT EXISTS eco_inbox_status ON eco_inbox(status, ts)",
    # Public-endpoint rate limiting by salted IP hash (submit, support, report).
    """CREATE TABLE IF NOT EXISTS eco_rate_event (
        ip_hash       TEXT NOT NULL,
        kind          TEXT NOT NULL,
        ts            INTEGER NOT NULL
    )""",
    "CREATE INDEX IF NOT EXISTS eco_rate_event_lookup ON eco_rate_event(ip_hash, kind, ts)",
    # Last check result per (kind, URL key). kind: 'service' | 'node' | 'seed' |
    # 'market'. result_json is the row exactly as written into ecosystem.json, so
    # a render can rebuild the page without a network call.
    """CREATE TABLE IF NOT EXISTS eco_check (
        kind             TEXT NOT NULL,
        url_key          TEXT NOT NULL,
        url              TEXT NOT NULL,
        net              TEXT,
        checked_ts       INTEGER NOT NULL,
        ok               INTEGER NOT NULL,
        status_code      INTEGER,
        response_ms      INTEGER,
        consecutive_fail INTEGER NOT NULL DEFAULT 0,
        last_ok_ts       INTEGER,
        final_host       TEXT,
        cert_issuer      TEXT,
        title_hash       TEXT,
        parked           INTEGER,
        result_json      TEXT,
        PRIMARY KEY (kind, url_key)
    )""",
    # Hourly roll-up for uptime windows: one row per (kind, URL key, hour).
    """CREATE TABLE IF NOT EXISTS eco_check_hourly (
        kind          TEXT NOT NULL,
        url_key       TEXT NOT NULL,
        hour_ts       INTEGER NOT NULL,
        checks        INTEGER NOT NULL DEFAULT 0,
        fails         INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (kind, url_key, hour_ts)
    )""",
    # Scheduled page banners (stats.html, index.html, ecosystem.html).
    """CREATE TABLE IF NOT EXISTS eco_notice (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        page          TEXT NOT NULL,
        level         TEXT NOT NULL CHECK (level IN ('info', 'warn')),
        text          TEXT NOT NULL,
        start_ts      INTEGER,
        end_ts        INTEGER,
        created_ts    INTEGER NOT NULL,
        created_by    TEXT NOT NULL
    )""",
    # One row per legacy JSON file imported into the store; its presence is what
    # makes the import run once.
    """CREATE TABLE IF NOT EXISTS eco_import (
        source        TEXT PRIMARY KEY,
        path          TEXT NOT NULL,
        sha256        TEXT NOT NULL,
        rows          INTEGER NOT NULL,
        imported_ts   INTEGER NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS adm_user (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        username         TEXT NOT NULL UNIQUE,
        pw_hash          TEXT NOT NULL,
        totp_secret      TEXT,
        totp_last_step   INTEGER,
        disabled         INTEGER NOT NULL DEFAULT 0,
        created_ts       INTEGER NOT NULL,
        updated_ts       INTEGER NOT NULL
    )""",
    # Only a hash of the session id is stored, so a DB read does not yield a
    # usable cookie.
    """CREATE TABLE IF NOT EXISTS adm_session (
        id_hash          TEXT PRIMARY KEY,
        user_id          INTEGER NOT NULL,
        csrf_token       TEXT NOT NULL,
        ip_hash          TEXT,
        created_ts       INTEGER NOT NULL,
        last_active_ts   INTEGER NOT NULL,
        stepup_ts        INTEGER,
        expires_ts       INTEGER NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS adm_login_log (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        ts            INTEGER NOT NULL,
        username      TEXT,
        ip_hash       TEXT,
        ok            INTEGER NOT NULL,
        reason        TEXT
    )""",
    "CREATE INDEX IF NOT EXISTS adm_login_log_ts ON adm_login_log(ts)",
    """CREATE TABLE IF NOT EXISTS adm_lockout (
        username      TEXT NOT NULL,
        ip_hash       TEXT NOT NULL,
        fail_count    INTEGER NOT NULL DEFAULT 0,
        first_fail_ts INTEGER NOT NULL,
        locked_until  INTEGER,
        PRIMARY KEY (username, ip_hash)
    )""",
)

_SCHEMA_V2 = (
    # Login throttles that span every source, one row per name. 'global_brake':
    # until_ts = end of the brake, last_ts = the last login attempt let through
    # while it is on (one per BRAKE_SPACING seconds, see auth.py).
    """CREATE TABLE IF NOT EXISTS adm_throttle (
        name          TEXT PRIMARY KEY,
        until_ts      INTEGER,
        last_ts       INTEGER
    )""",
    "CREATE INDEX IF NOT EXISTS adm_session_user ON adm_session(user_id)",
    "CREATE INDEX IF NOT EXISTS adm_login_log_ok_ts ON adm_login_log(ok, ts)",
)

_SCHEMA_V3 = (
    # A renamed category: `name` stays the key entries carry, `display` is what
    # the page shows. Renaming never touches the shipped JSON or any entry.
    "ALTER TABLE eco_category ADD COLUMN display TEXT",
)

_SCHEMA_V4 = (
    # One row per condition the checker has raised to the inbox, so an hourly
    # run that sees the same thing again adds nothing. subject = the listing's
    # URL key (or "domain:<name>"); signature = what was seen (the new issuer,
    # the redirect target, the expiry date, ...).
    """CREATE TABLE IF NOT EXISTS eco_alert (
        kind          TEXT NOT NULL,
        subject       TEXT NOT NULL,
        signature     TEXT NOT NULL,
        first_ts      INTEGER NOT NULL,
        last_ts       INTEGER NOT NULL,
        inbox_id      INTEGER,
        PRIMARY KEY (kind, subject, signature)
    )""",
    # Issuer organisations seen for a site (JSON list, newest last), so a CDN
    # that alternates between two CAs alerts once, not on every rotation; and
    # the normalised title, so only a title with no word in common alerts.
    "ALTER TABLE eco_check ADD COLUMN seen_issuers TEXT",
    "ALTER TABLE eco_check ADD COLUMN title_text TEXT",
)

MIGRATIONS = (
    (1, _SCHEMA_V1),
    (2, _SCHEMA_V2),
    (3, _SCHEMA_V3),
    (4, _SCHEMA_V4),
)


def connect(path=None):
    """Open stats.db (WAL, busy timeout, autocommit) and bring the schema up to date."""
    path = path or config.db_path()
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    conn = sqlite3.connect(path, timeout=BUSY_TIMEOUT_MS / 1000, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
    migrate(conn)
    return conn


@contextlib.contextmanager
def tx(conn):
    """BEGIN IMMEDIATE ... COMMIT, rolled back on any exception. IMMEDIATE takes
    the write lock up front, so a read-then-write inside the block cannot be
    overtaken by another writer between the read and the write."""
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    conn.execute("COMMIT")


def schema_version(conn):
    conn.execute("""CREATE TABLE IF NOT EXISTS eco_schema_version (
        version    INTEGER PRIMARY KEY,
        applied_ts INTEGER NOT NULL
    )""")
    row = conn.execute("SELECT MAX(version) FROM eco_schema_version").fetchone()
    return row[0] or 0


def migrate(conn):
    """Apply every migration newer than the recorded version, each in its own
    transaction. Two processes starting together serialise on BEGIN IMMEDIATE and
    the second re-reads the version inside its transaction, so nothing runs twice."""
    if schema_version(conn) >= MIGRATIONS[-1][0]:
        return
    for version, statements in MIGRATIONS:
        with tx(conn):
            if schema_version(conn) >= version:
                continue
            for stmt in statements:
                conn.execute(stmt)
            conn.execute("INSERT INTO eco_schema_version(version, applied_ts) VALUES (?, ?)",
                         (version, int(time.time())))


def row_dict(row):
    return None if row is None else {k: row[k] for k in row.keys()}
