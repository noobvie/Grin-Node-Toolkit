"""Network checks behind ecosystem.json: sites and repos (http), domain expiry
(domain), wallet-API nodes (node), and what a site's answer says about who runs
it (ownership). The hourly checker and the admin's single-row re-check (runner)
both go through these modules, so the two can never check a row differently.

Probe functions do network I/O only and never touch the database: the checker
runs them in worker threads, and a sqlite3 connection belongs to the thread
that opened it.

Shared here: the User-Agent, the no-redirect opener and the public-address test
used for every URL a member of the public chose (submitted community nodes),
and the checker's legacy tables.
"""

import contextlib
import ipaddress
import socket
import sqlite3
import urllib.request

USER_AGENT = "grin-ecosystem-checker/1.0"
TOR_PROXY = "socks5h://127.0.0.1:9050"
# The most a probe reads from a URL the public chose. A Foreign API answer is a
# few hundred bytes; anything larger is not a node.
PUBLIC_READ_MAX = 65536


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse every redirect (urllib then raises HTTPError with the 3xx code), so
    a URL the public chose cannot bounce a probe to another host, such as a
    service on this box's loopback."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


NO_REDIRECT_OPENER = urllib.request.build_opener(NoRedirect)


def non_public_address(host, port):
    """An error string when `host` does not resolve, or resolves to any address
    that is not globally routable (loopback, private, link-local, ...), else
    None. The probe connects by name again afterwards, so a DNS answer that
    changes in between is not covered; refusing redirects and internal answers
    closes the plain cases."""
    try:
        infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
    except (OSError, UnicodeError):
        return "Could not resolve the node's hostname."
    for info in infos:
        try:
            addr = ipaddress.ip_address(str(info[4][0]).split("%")[0])
        except ValueError:
            return "Could not resolve the node's hostname."
        if addr.version == 6 and addr.ipv4_mapped:
            addr = addr.ipv4_mapped
        if not addr.is_global:
            return "The hostname points to a private or local address."
    return None


def init_legacy_tables(conn):
    """The checker's own tables in stats.db (no eco_ prefix: they predate the
    store). `source` and `live_ts` of dns_seed_whois say where an expiry came
    from ('rdap' | 'whois' | 'manual') and when a live lookup last returned it.
    The first run that adds them marks every cached row stale, so each domain is
    looked up again and gets a source instead of an untagged old date."""
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS dns_seed_history (
            host          TEXT    NOT NULL,
            ip            TEXT    NOT NULL,
            first_seen_ok INTEGER NOT NULL,
            last_seen_ok  INTEGER NOT NULL,
            PRIMARY KEY (host, ip)
        );

        CREATE TABLE IF NOT EXISTS dns_seed_whois (
            host          TEXT    PRIMARY KEY,
            expiry_ts     INTEGER,
            registered_ts INTEGER,
            fetched_ts    INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ecosystem_service_history (
            url           TEXT    PRIMARY KEY,
            first_seen_ok INTEGER NOT NULL,
            last_seen_ok  INTEGER NOT NULL
        );
    """)
    # The checker and an admin re-check can both get here first; a column the
    # other process added a moment ago is not an error.
    with contextlib.suppress(sqlite3.OperationalError):
        conn.execute("ALTER TABLE dns_seed_whois ADD COLUMN registered_ts INTEGER")
    with contextlib.suppress(sqlite3.OperationalError):
        conn.execute("ALTER TABLE dns_seed_whois ADD COLUMN live_ts INTEGER")
    try:
        conn.execute("ALTER TABLE dns_seed_whois ADD COLUMN source TEXT")
    except sqlite3.OperationalError:
        return
    conn.execute("UPDATE dns_seed_whois SET fetched_ts = 0")
