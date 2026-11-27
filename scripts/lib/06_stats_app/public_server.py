#!/usr/bin/env python3
"""
Public server for Global Grin Health (127.0.0.1:5060, systemd `grin-submit`).

nginx proxies these routes from the stats domain:
    GET  /submit-token  challenge token (required by every POST)
    POST /add-node      community node submission (probed, network auto-detected)
    POST /support       message to the site operator  -> eco_inbox
    POST /report        problem report on a listing   -> eco_inbox
Local only, deprecated (the gstats-admin CLI replaces it):
    DELETE /remove-node?token=&url=

Everything public goes live or lands in the inbox without a human step: a node
shows "user submitted, not verified" until an admin verifies it, a message never
reaches a page and is never emailed. The operator can pause all three POST routes
(eco_setting submissions_paused) and block a domain or a sender (eco_block).

IP privacy: only a salted HMAC of the client IP is ever stored (never the raw
address, never in the journal). GRIN_STATS_IP_SALT is written to config.env by
the installer. When it is missing the server still works: stored ip_hash stays
NULL, ip-hash blocks cannot match, and the per-sender limits fall back to an
in-memory counter keyed by a per-process random HMAC (lost on restart).

Config (env vars, loaded from /opt/grin/grin-stats/config.env by systemd):
    GRIN_DB_PATH          stats.db (default: /opt/grin/grin-stats/stats.db)
    GRIN_EXTERNAL_NODES   curated node list (default: <shipped dir>/06_external_nodes.json)
    GRIN_SUBMIT_PORT      listening port  (default: 5060)
    GRIN_SUBMIT_TOKEN     admin token for the deprecated DELETE /remove-node, and the
                          key of the challenge tokens
    GRIN_STATS_IP_SALT    secret for the IP hash (see above)
"""

import hashlib
import hmac
import json
import os
import re
import secrets as _secrets
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

# The package root itself, so systemd can run this file under `python3 -I`
# (isolated mode leaves the script directory off sys.path).
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from gstats import blocks, community, config as gconfig, db as gdb, inbox, legacy_import
from gstats import settings
from gstats.checks import NO_REDIRECT_OPENER, non_public_address
from gstats.urlkey import host_of as _host_of, url_key
from gstats.web import HttpError, Router, ThreadedServer  # noqa: F401  (re-exported)

PORT        = int(os.environ.get("GRIN_SUBMIT_PORT", "5060"))
ADMIN_TOKEN = os.environ.get("GRIN_SUBMIT_TOKEN", "")
EXTERNAL_NODES_PATH = os.environ.get(
    "GRIN_EXTERNAL_NODES",
    os.path.join(gconfig.shipped_dir(), "06_external_nodes.json"),
)

MAX_NODES_PER_NET  = 50   # hard cap per network
RATE_LIMIT_MAX     = 2    # node submissions per sender per window
RATE_LIMIT_WINDOW  = 3600 # seconds (1 hour)
ADD_NODE_BODY_MAX  = 2048
MESSAGE_BODY_MAX   = 4096  # matches client_max_body_size in the nginx location

MSG_PAUSED  = "Submissions are temporarily closed. Please try again later."
MSG_BLOCKED = "Submissions from this sender are not accepted."
MSG_DUPLICATE = "You already sent this message."
MSG_BUSY    = "The site is receiving too many messages right now. Please try again in an hour."
MSG_TOKEN   = "Invalid or expired submission token — please try again."

# Genesis (height-0) header hash → network. This is the only reliable, permanent
# way to tell mainnet from testnet: both networks serve a fixed genesis block whose
# header hash never changes. Values from mimblewimble/grin core/src/genesis.rs.
# Headers are never pruned, so get_header(0) works even on pruned community nodes.
GENESIS_HASHES = {
    "40adad0aec27797b48840aa9e00472015c21baea118ce7a2ff1a82c0f8f5bf82": "mainnet",
    "edc758c1370d43e1d733f70f58cf187c3be8242830429b1676b89fd91ccf2dab": "testnet",
}

# Local Tor SOCKS5 proxy — used to reach .onion nodes (their Foreign API is not
# directly routable). Matches the ecosystem checker's proxy convention.
TOR_SOCKS_PROXY = "socks5h://127.0.0.1:9050"

# Challenge tokens — HMAC-SHA256 over a 15-min time window; no state needed.
# Key = ADMIN_TOKEN (set at install time). Falls back to a per-process random
# key so the endpoint still works even if the env var is missing at startup.
_CHALLENGE_KEY = (ADMIN_TOKEN or _secrets.token_hex(32)).encode()
_CHALLENGE_WINDOW = 900  # seconds per window (~15 min)

# ── State (thread-safe, in memory) ────────────────────────────────────────────

_lock         = threading.Lock()
_rate_tracker = {}  # (bucket, sender key) → [timestamp, ...]
_EPHEMERAL    = _secrets.token_bytes(32)


def _db():
    """One connection per request: sqlite3 connections are not shared across the
    handler threads, and opening stats.db is cheap."""
    return gdb.connect()


def _sender(ip):
    """(ip_hash for storage or None, key for the in-memory limiter). With a salt
    both are the stored hash; without one the key is a per-process HMAC."""
    stored = gconfig.ip_hash(ip)
    if stored:
        return stored, stored
    return None, hmac.new(_EPHEMERAL, str(ip).encode(), hashlib.sha256).hexdigest()


def _rate_check(bucket, key, limit, window, record):
    """True when `key` is already at `limit` events inside `window` seconds;
    otherwise records an event when `record` and returns False."""
    now = time.time()
    with _lock:
        if len(_rate_tracker) > 20000:
            for k in [k for k, v in _rate_tracker.items() if not v or now - v[-1] > 86400]:
                del _rate_tracker[k]
        ts = [t for t in _rate_tracker.get((bucket, key), []) if now - t < window]
        if len(ts) >= limit:
            _rate_tracker[(bucket, key)] = ts
            return True
        if record:
            ts.append(now)
        _rate_tracker[(bucket, key)] = ts
    return False


def _curated_hosts():
    """Set of lowercased hostnames already in the curated 06_external_nodes.json,
    across both networks and all protocols. Empty set if the file is missing."""
    try:
        with open(EXTERNAL_NODES_PATH, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return set()
    hosts = set()
    if isinstance(data, dict):
        for protos in data.values():
            if not isinstance(protos, dict):
                continue
            for entries in protos.values():
                if isinstance(entries, list):
                    for e in entries:
                        h = _host_of(e)
                        if h:
                            hosts.add(h)
    return hosts

# ── Challenge tokens ──────────────────────────────────────────────────────────

def _make_challenge():
    """Return a 24-char HMAC token valid for the current 15-min window."""
    window = str(int(time.time()) // _CHALLENGE_WINDOW).encode()
    return hmac.digest(_CHALLENGE_KEY, window, hashlib.sha256).hex()[:24]


def _valid_challenge(tok):
    """Accept tokens from the current and the previous window (~30 min total)."""
    if not tok or len(tok) != 24:
        return False
    now = int(time.time())
    for w in (now // _CHALLENGE_WINDOW, now // _CHALLENGE_WINDOW - 1):
        expected = hmac.digest(_CHALLENGE_KEY, str(w).encode(), hashlib.sha256).hex()[:24]
        if hmac.compare_digest(tok, expected):
            return True
    return False

# ── Node validation and probe ─────────────────────────────────────────────────

def _validate_url(url):
    if not url:
        return "URL is required."
    try:
        parsed = urllib.parse.urlparse(url)
    except Exception:
        return "Invalid URL."
    host = (parsed.hostname or "").lower()
    is_onion = host.endswith(".onion")
    if is_onion:
        if not url.startswith("http://"):
            return "Tor (.onion) nodes must use http://"
    else:
        if not url.startswith("https://"):
            return "URL must start with https://"
        if re.match(r"^\d{1,3}(\.\d{1,3}){3}$", host):
            return "IP addresses are not allowed — use a domain name."
        if not re.match(r"^[a-zA-Z0-9._-]+\.[a-zA-Z]{2,}$", host):
            return "Invalid domain name."
    if not host or host in ("localhost", "127.0.0.1", "::1"):
        return "Local addresses are not allowed."
    return None


# A node's Foreign API answers in place: the probe refuses redirects and every
# host that does not resolve only to public addresses (gstats.checks, shared
# with the hourly checker's community-node probes).
_PROBE_OPENER = NO_REDIRECT_OPENER
_non_public_address = non_public_address


def _rpc_via_tor(rpc_url, payload):
    """POST a Foreign API call to an .onion node through the local Tor SOCKS5 proxy.
    Returns (data_dict_or_None, error_str_or_None)."""
    try:
        import requests as _req
    except ImportError:
        return None, "Tor support unavailable on the server."
    proxies = {"http": TOR_SOCKS_PROXY, "https": TOR_SOCKS_PROXY}
    try:
        resp = _req.post(
            rpc_url, data=payload, proxies=proxies, timeout=20,
            headers={
                "Content-Type": "application/json",
                "User-Agent": "grin-node-submit/1.0",
            },
        )
        return resp.json(), None
    except Exception as exc:
        return None, f"Could not reach Tor node: {exc}"


def _probe_node(url):
    """Return (ok, detected_net_or_None, error_str_or_None).

    Detects the network by reading the genesis (height-0) header hash and matching
    it against GENESIS_HASHES — so the submitter never has to pick a network and can
    never pick the wrong one. .onion nodes are reached through the local Tor proxy."""
    parsed  = urllib.parse.urlparse(url)
    host    = (parsed.hostname or "").lower()
    rpc_url = url.rstrip("/") + "/v2/foreign"
    payload = json.dumps(
        {"jsonrpc": "2.0", "method": "get_header", "params": [0, None, None], "id": 1}
    ).encode()
    try:
        if host.endswith(".onion"):
            data, err = _rpc_via_tor(rpc_url, payload)
            if err:
                return False, None, err
        else:
            bad = _non_public_address(host, parsed.port or 443)
            if bad:
                return False, None, bad
            req = urllib.request.Request(
                rpc_url, data=payload,
                headers={
                    "Content-Type": "application/json",
                    "User-Agent": "grin-node-submit/1.0",
                },
            )
            with _PROBE_OPENER.open(req, timeout=8) as resp:
                data = json.loads(resp.read(65536))
    except urllib.error.HTTPError as exc:
        return False, None, f"Node returned HTTP {exc.code}."
    except Exception as exc:
        return False, None, f"Could not reach node: {exc}"

    r = data.get("result", {}) if isinstance(data, dict) else None
    if isinstance(r, dict) and isinstance(r.get("Ok"), dict):
        genesis_hash = str(r["Ok"].get("hash") or "").lower()
        net = GENESIS_HASHES.get(genesis_hash)
        if net:
            return True, net, None
        return False, None, "Reachable, but not a recognised Grin mainnet or testnet node."
    return False, None, "Node responded but returned unexpected data."

# ── Shared gate for the three public POST routes ──────────────────────────────

def _gate(ip_hash):
    """Pause and sender-block checks, in one short connection."""
    conn = _db()
    try:
        if settings.submissions_paused(conn):
            raise HttpError(503, MSG_PAUSED, paused=True)
        if blocks.ip_blocked(conn, ip_hash):
            raise HttpError(403, MSG_BLOCKED)
    finally:
        conn.close()

# ── Routes ────────────────────────────────────────────────────────────────────

def _submit_token(req):
    return 200, {"token": _make_challenge()}


def _add_node(req):
    stored_hash, key = _sender(req.ip)
    _gate(stored_hash)
    if _rate_check("add-node", key, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW, True):
        raise HttpError(429, "Too many submissions — try again in an hour.")

    params = req.read_form(ADD_NODE_BODY_MAX)

    # Honeypot — bots often fill every field; humans never see this one.
    # Return a fake success so bots don't know they were filtered.
    if params.get("website", ""):
        return 200, {"ok": True,
            "message": "Node submitted! It will appear after the next hourly ecosystem check."}

    if not _valid_challenge(params.get("submit_token", "")):
        raise HttpError(400, MSG_TOKEN)

    url = params.get("node_url", "").strip().rstrip("/")
    err = _validate_url(url)
    if err:
        raise HttpError(400, err)

    conn = _db()
    try:
        domain_is_blocked = blocks.domain_blocked(conn, _host_of(url))
    finally:
        conn.close()
    if domain_is_blocked:
        raise HttpError(403, "Submissions from this domain are not accepted.")

    # Probe before taking any lock (network I/O can be slow). The probe also
    # determines the network from the genesis hash — the submitter does not choose.
    ok, net, probe_err = _probe_node(url)
    if not ok:
        raise HttpError(400, f"Node rejected — {probe_err}")

    # Dedup by hostname (not full URL) so 'api.grinnode.org' and
    # 'https://api.grinnode.org' are treated as the same node. Check both the
    # community list AND the curated 06_external_nodes.json — a node belongs to
    # exactly one network and must not double up across either source.
    conn = _db()
    try:
        outcome = community.add_submission(conn, url, net, _curated_hosts(),
                                           MAX_NODES_PER_NET, ip_hash=stored_hash)
    finally:
        conn.close()
    if outcome == "dup_community":
        raise HttpError(409, "This node is already listed on the community list.")
    if outcome == "dup_curated":
        raise HttpError(409, "This node is already on the curated node list.")
    if outcome == "full":
        raise HttpError(429,
            f"Community list is full ({MAX_NODES_PER_NET} nodes). Contact the admin.")

    print(f"[SUBMIT] {net} (auto-detected) {url}", flush=True)
    return 200, {"ok": True,
        "message": f"Node submitted as {net} (detected automatically). "
                   "It will appear after the next hourly ecosystem check."}


def _message_route(kind):
    def route(req):
        stored_hash, key = _sender(req.ip)
        _gate(stored_hash)
        memory_limited = stored_hash is None
        if memory_limited and _rate_check("inbox", key, inbox.RATE_MAX,
                                          inbox.RATE_WINDOW, False):
            raise HttpError(429, "Too many messages — try again tomorrow.")

        params = req.read_form(MESSAGE_BODY_MAX)

        # Same honeypot behaviour as /add-node: a fake success, nothing stored.
        if params.get("website", ""):
            return 200, {"ok": True, "message": "Thank you — your message was received."}
        if not _valid_challenge(params.get("submit_token", "")):
            raise HttpError(400, MSG_TOKEN)

        message = inbox.clean(params.get("message", ""))
        contact = inbox.clean(params.get("contact", ""))
        listing = ""
        if kind == "report":
            listing = inbox.clean(params.get("url_key", ""))
            if len(listing) > inbox.MAX_LISTING:
                raise HttpError(400, f"Listing is too long (max {inbox.MAX_LISTING} characters).")
            listing = url_key(listing) if listing else ""
        if not message:
            raise HttpError(400, "Please write a message.")
        if len(message) > inbox.MAX_MESSAGE:
            raise HttpError(400, f"Message is too long (max {inbox.MAX_MESSAGE} characters).")
        if len(contact) > inbox.MAX_CONTACT:
            raise HttpError(400, f"Contact is too long (max {inbox.MAX_CONTACT} characters).")

        # Without a salt nothing identifying is stored, so a sender repeating a
        # message is caught from this process's memory (per-sender key, one day).
        if memory_limited and _rate_check("dup:" + inbox.body_hash(message), key, 1,
                                          inbox.RATE_WINDOW, True):
            raise HttpError(409, MSG_DUPLICATE)

        conn = _db()
        try:
            outcome = inbox.add_public(conn, kind, message, contact, listing, stored_hash)
        finally:
            conn.close()
        if outcome == "rate":
            raise HttpError(429, "Too many messages — try again tomorrow.")
        if outcome == "busy":
            raise HttpError(429, MSG_BUSY, busy=True)
        if outcome == "duplicate":
            raise HttpError(409, MSG_DUPLICATE)
        if memory_limited:
            _rate_check("inbox", key, inbox.RATE_MAX, inbox.RATE_WINDOW, True)
        print(f"[INBOX] {kind} received", flush=True)
        return 200, {"ok": True, "message": "Thank you — your message was received."}
    return route


def _remove_node(req):
    """Deprecated local removal; the gstats-admin CLI replaces it."""
    token = req.query.get("token", "")
    url   = req.query.get("url", "").strip().rstrip("/")
    if not ADMIN_TOKEN or not hmac.compare_digest(token.encode(), ADMIN_TOKEN.encode()):
        raise HttpError(403, "Forbidden.")
    if not url:
        raise HttpError(400, "url param required.")
    print("[WARN] DELETE /remove-node is deprecated and will be removed in the next "
          "release; use the gstats-admin CLI.", file=sys.stderr, flush=True)
    conn = _db()
    try:
        removed = community.remove_by_url(conn, url, actor="token:remove-node")
    finally:
        conn.close()
    if removed:
        print(f"[REMOVE] {url}", flush=True)
        return 200, {"ok": True, "message": "Node removed."}
    raise HttpError(404, "Node not found in community list.")


ROUTER = Router(allow_methods="GET, POST, DELETE, OPTIONS")
ROUTER.add("GET", "/submit-token", _submit_token)
ROUTER.add("POST", "/add-node", _add_node)
ROUTER.add("POST", "/support", _message_route("support"))
ROUTER.add("POST", "/report", _message_route("report"))
ROUTER.add("DELETE", "/remove-node", _remove_node)
Handler = ROUTER.handler_class()


def main():
    if not ADMIN_TOKEN:
        print("[WARN] GRIN_SUBMIT_TOKEN not set — DELETE /remove-node is disabled.",
              file=sys.stderr)
    if not os.environ.get("GRIN_STATS_IP_SALT"):
        print("[WARN] GRIN_STATS_IP_SALT not set — no sender hash is stored and "
              "ip-hash blocks cannot match; limits are in memory only.", file=sys.stderr)
    # Schema + one-time import before the first request, so the store holds the
    # legacy nodes before any new submission is checked against it.
    conn = _db()
    try:
        legacy_import.ensure_imported(conn, shipped_dir=os.path.dirname(EXTERNAL_NODES_PATH))
    finally:
        conn.close()
    server = ThreadedServer(("127.0.0.1", PORT), Handler)
    print(f"[OK] grin-node-submit listening on 127.0.0.1:{PORT}", flush=True)
    print(f"[OK] stores → {gconfig.db_path()}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[OK] Stopped.", flush=True)


if __name__ == "__main__":
    main()
