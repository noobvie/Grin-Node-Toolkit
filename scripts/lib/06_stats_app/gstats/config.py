"""Paths and environment for the stats app: the one place they are read.

Every value is read from the environment on each call. Cron and systemd load
/opt/grin/grin-stats/config.env into the environment, and tests or a CLI run can
point a value elsewhere without re-importing the package.
"""

import hashlib
import hmac
import os

DEFAULT_DB_PATH     = "/opt/grin/grin-stats/stats.db"
DEFAULT_WWW_DATA    = "/var/www/grin-stats/data"
# The shipped sidecars (06_ecosystem_sites.json, ...) are installed beside the
# checker binary in /usr/local/bin.
DEFAULT_SHIPPED_DIR = "/usr/local/bin"

SITES_FILE = "06_ecosystem_sites.json"
DEV_FILE   = "06_ecosystem_dev.json"


def db_path():
    return os.environ.get("GRIN_DB_PATH", DEFAULT_DB_PATH)


def data_dir():
    """Directory that holds stats.db, config.env and the legacy JSON files."""
    return os.path.dirname(db_path())


def www_data():
    return os.environ.get("GRIN_WWW_DATA", DEFAULT_WWW_DATA)


def shipped_dir():
    return os.environ.get("GRIN_SHIPPED_DIR", DEFAULT_SHIPPED_DIR)


def community_nodes_path():
    """Legacy community_nodes.json: read once by the import, never written."""
    return os.environ.get("GRIN_COMMUNITY_NODES",
                          os.path.join(data_dir(), "community_nodes.json"))


def hidden_path():
    """Legacy ecosystem_hidden.json: read once by the import, never written."""
    return os.environ.get("GRIN_ECOSYSTEM_HIDDEN",
                          os.path.join(data_dir(), "ecosystem_hidden.json"))


def ip_hash(ip):
    """Salted HMAC of a client IP, so rate limits and bans never need the raw
    address. None when no salt is configured (GRIN_STATS_IP_SALT) or no IP given:
    storing nothing is safer than storing an unsalted, reversible hash."""
    salt = os.environ.get("GRIN_STATS_IP_SALT", "")
    if not salt or not ip:
        return None
    return hmac.new(salt.encode(), str(ip).encode(), hashlib.sha256).hexdigest()[:32]


# The admin UI's static files. The deployed copy sits beside the package; a repo
# checkout serves web/06_stats_map/admin/ directly.
DEFAULT_ADMIN_WWW = "/usr/local/lib/grin-stats/admin_www"
_REPO_ADMIN_WWW = os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..", "..", "..",
    "web", "06_stats_map", "admin"))


def admin_www():
    env = os.environ.get("GRIN_ADMIN_WWW")
    if env:
        return env
    if os.path.isdir(DEFAULT_ADMIN_WWW) or not os.path.isdir(_REPO_ADMIN_WWW):
        return DEFAULT_ADMIN_WWW
    return _REPO_ADMIN_WWW


def admin_port():
    return int(os.environ.get("GRIN_ADMIN_PORT", "5061"))


def stats_domain():
    """The stats vhost's domain (STATS_DOMAIN in config.env, written by the Script
    06 installer). The admin server refuses every request whose Host differs."""
    return os.environ.get("STATS_DOMAIN", "").strip().lower().rstrip(".")
