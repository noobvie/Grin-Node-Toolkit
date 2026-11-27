"""Admin authentication: password hashes, TOTP, login lockout, the global brake,
sessions and step-up. Used by admin_server.py and cli.py.

The admin login page is public (behind nginx on the stats vhost), so every rule
here assumes an attacker can call login as often as nginx lets them:

- Passwords: stdlib scrypt with a per-user salt. An unknown or disabled user is
  checked against a dummy hash of the same cost, and every failure answers with
  the same text, so neither the message nor the time taken tells a wrong username
  from a wrong password.
- Lockout is keyed on (username, source hash), never on the username alone: a
  username-only lock would let anyone keep the operator out by failing on purpose.
  A locked pair is refused before any scrypt runs. Each attempt is counted as a
  failure BEFORE its password is checked (in the same transaction as the lock
  check) and the count is cleared on success, so a burst of parallel guesses
  from one source still gets only LOCK_FAILS checks.
- At most SCRYPT_SLOTS password checks run at once (each takes 32 MiB); an
  attempt that cannot get a slot within SCRYPT_WAIT seconds is refused with the
  brake message, so an unauthenticated flood cannot exhaust the box's memory.
- The global brake answers distributed guessing, which a per-source lock cannot
  see: more than BRAKE_FAILS failed logins in BRAKE_WINDOW from all sources
  together, and only one login attempt per BRAKE_SPACING seconds gets through
  until the brake ends. The operator can always recover over SSH (gstats-admin).
- TOTP (RFC 6238, SHA1, 30 s, 6 digits, +-1 step). A code is single-use: the
  accepted step is stored and any step at or below it is refused, so a code seen
  over a shoulder cannot be replayed inside its window.
- Sessions: a random token in an HttpOnly cookie; only its SHA-256 is stored. The
  idle clock is moved only by explicit user activity (login, step-up, a non-GET
  request, the client's activity ping), never by a passive GET, so a dashboard
  polling in a forgotten tab still times out. SESSION_MAX_AGE caps the total age.
- Client addresses are only ever stored as source hashes (config.ip_hash; a
  per-process HMAC when no salt is configured).

Time comes from `clock()` so tests can move it; production uses time.time().
"""

import base64
import hashlib
import hmac
import ipaddress
import re
import secrets
import struct
import threading
import time
import urllib.parse

from . import config, settings
from .db import row_dict, tx

# scrypt N=2**15, r=8, p=1 uses 32 MiB and roughly 50-150 ms on a small VPS.
SCRYPT = {"n": 2 ** 15, "r": 8, "p": 1}
SCRYPT_DKLEN = 32
SCRYPT_MAXMEM = 256 * 1024 * 1024
SCRYPT_SLOTS  = 2     # password checks allowed to run at the same time
SCRYPT_WAIT   = 5     # seconds an attempt waits for a slot before it is refused

LOCK_FAILS    = 5     # failures per (username, source) inside LOCK_WINDOW ...
LOCK_WINDOW   = 900
LOCK_SECONDS  = 900   # ... lock that pair for this long
BRAKE_FAILS   = 50    # more failed logins than this inside BRAKE_WINDOW ...
BRAKE_WINDOW  = 3600
BRAKE_SECONDS = 3600  # ... brake every login for this long
BRAKE_SPACING = 10    # one attempt per this many seconds while braked

TOTP_STEP   = 30
TOTP_DIGITS = 6
TOTP_SKEW   = 1       # steps accepted either side of now

IDLE_DEFAULT_MIN = 30
IDLE_MIN_MIN     = 5
IDLE_MAX_MIN     = 1440
SESSION_MAX_AGE  = 86400
STEPUP_SECONDS   = 300
LOGIN_LOG_KEEP   = 180 * 86400

USERNAME_RE  = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
PASSWORD_MAX = 1024
PASSWORD_MIN = 12

COOKIE_SID  = "__Host-gstats_sid"
COOKIE_CSRF = "__Host-gstats_csrf"

MSG_BAD    = "Invalid username, password or code."
MSG_LOCKED = "Too many failed attempts. Try again later."
MSG_BRAKE  = "Logins are rate limited right now. Try again in a few seconds."

# Reasons that count towards the global brake. 'locked' and 'braked' do not: a
# refused attempt never reached a password check, and counting it would let the
# brake feed itself. Step-up failures need a session and are kept apart.
LOGIN_FAIL_REASONS = ("unknown_user", "bad_password", "disabled", "bad_totp",
                      "totp_replay", "totp_required")

clock = time.time
_EPHEMERAL = secrets.token_bytes(32)
_dummy_hashes = {}
scrypt_slots = threading.BoundedSemaphore(SCRYPT_SLOTS)


class AuthError(Exception):
    def __init__(self, status, message, **extra):
        super().__init__(message)
        self.status = status
        self.message = message
        self.extra = extra


def now_ts():
    return int(clock())


def normalise_username(name):
    return str(name or "").strip().lower()[:64]


def source_hash(ip):
    """The stored form of a client address: the salted ip_hash, or a per-process
    HMAC when no salt is configured (still never the raw address)."""
    h = config.ip_hash(ip)
    if h:
        return h
    return hmac.new(_EPHEMERAL, str(ip or "").encode(), hashlib.sha256).hexdigest()[:32]


# ── Passwords ────────────────────────────────────────────────────────────────

def _b64(raw):
    return base64.b64encode(raw).decode()


def hash_password(password, params=None):
    p = params or SCRYPT
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode(), salt=salt, n=p["n"], r=p["r"], p=p["p"],
                        maxmem=SCRYPT_MAXMEM, dklen=SCRYPT_DKLEN)
    return f"scrypt${p['n']}${p['r']}${p['p']}${_b64(salt)}${_b64(dk)}"


def _dummy_hash():
    key = (SCRYPT["n"], SCRYPT["r"], SCRYPT["p"])
    if key not in _dummy_hashes:
        _dummy_hashes[key] = hash_password(secrets.token_hex(16))
    return _dummy_hashes[key]


def verify_password(password, stored):
    """True when `password` matches `stored`. A missing or malformed `stored`
    still costs one scrypt run (against the dummy hash) and returns False."""
    password = str(password or "")[:PASSWORD_MAX]
    real = stored is not None
    try:
        algo, n, r, p, salt, want = (stored if real else _dummy_hash()).split("$")
        if algo != "scrypt":
            raise ValueError(algo)
        n, r, p = int(n), int(r), int(p)
        salt, want = base64.b64decode(salt), base64.b64decode(want)
    except (ValueError, TypeError):
        real = False
        algo, n, r, p, salt, want = _dummy_hash().split("$")
        n, r, p = int(n), int(r), int(p)
        salt, want = base64.b64decode(salt), base64.b64decode(want)
    got = hashlib.scrypt(password.encode(), salt=salt, n=n, r=r, p=p,
                         maxmem=SCRYPT_MAXMEM, dklen=len(want))
    return hmac.compare_digest(got, want) and real


# ── TOTP (RFC 6238) ──────────────────────────────────────────────────────────

def new_totp_secret():
    return base64.b32encode(secrets.token_bytes(20)).decode().rstrip("=")


def totp_code(secret, step):
    s = secret.strip().replace(" ", "").upper()
    key = base64.b32decode(s + "=" * (-len(s) % 8))
    digest = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    off = digest[-1] & 0x0F
    value = (struct.unpack(">I", digest[off:off + 4])[0] & 0x7FFFFFFF) % (10 ** TOTP_DIGITS)
    return f"{value:0{TOTP_DIGITS}d}"


def totp_match_step(secret, code, now):
    """The time step `code` belongs to (now +-TOTP_SKEW), or None."""
    code = str(code or "").strip().replace(" ", "")
    if not re.fullmatch(r"\d{%d}" % TOTP_DIGITS, code):
        return None
    step = int(now) // TOTP_STEP
    for s in (step - TOTP_SKEW, step, step + TOTP_SKEW):
        if hmac.compare_digest(totp_code(secret, s), code):
            return s
    return None


def totp_uri(username, secret, issuer="Grin Stats Admin"):
    label = urllib.parse.quote(f"{issuer}:{username}")
    query = urllib.parse.urlencode({"secret": secret, "issuer": issuer, "algorithm": "SHA1",
                                    "digits": TOTP_DIGITS, "period": TOTP_STEP})
    return f"otpauth://totp/{label}?{query}"


def consume_totp(conn, user, code, now):
    """None when `code` is valid and unused (its step is then recorded), else the
    failure reason. The conditional UPDATE makes two concurrent uses of one code
    succeed at most once."""
    step = totp_match_step(user["totp_secret"], code, now)
    if step is None:
        return "bad_totp"
    cur = conn.execute(
        "UPDATE adm_user SET totp_last_step = ? WHERE id = ?"
        " AND (totp_last_step IS NULL OR totp_last_step < ?)", (step, user["id"], step))
    return None if cur.rowcount == 1 else "totp_replay"


# ── Lockout, brake, login log ────────────────────────────────────────────────

def _log(conn, username, src, ok, reason, now):
    conn.execute("INSERT INTO adm_login_log(ts, username, ip_hash, ok, reason)"
                 " VALUES (?, ?, ?, ?, ?)", (now, username[:64] or None, src, int(ok), reason))


def pair_locked(conn, username, src, now):
    """Seconds left on the (username, source) lock, 0 when not locked."""
    row = conn.execute("SELECT locked_until FROM adm_lockout WHERE username = ? AND ip_hash = ?",
                       (username, src)).fetchone()
    if row and row[0] and row[0] > now:
        return row[0] - now
    return 0


def _record_pair_failure(conn, username, src, now):
    row = conn.execute("SELECT * FROM adm_lockout WHERE username = ? AND ip_hash = ?",
                       (username, src)).fetchone()
    if (row is None or now - row["first_fail_ts"] >= LOCK_WINDOW
            or (row["locked_until"] and row["locked_until"] <= now)):
        count, first = 1, now
    else:
        count, first = row["fail_count"] + 1, row["first_fail_ts"]
    locked = now + LOCK_SECONDS if count >= LOCK_FAILS else None
    conn.execute("INSERT OR REPLACE INTO adm_lockout(username, ip_hash, fail_count,"
                 " first_fail_ts, locked_until) VALUES (?, ?, ?, ?, ?)",
                 (username, src, count, first, locked))


def brake_until(conn, now):
    row = conn.execute("SELECT until_ts FROM adm_throttle WHERE name = 'global_brake'"
                       ).fetchone()
    return row[0] if row and row[0] and row[0] > now else 0


def _brake_take_slot(conn, now):
    """0 when this attempt may proceed, else seconds to wait. While the brake is
    on, the first attempt of each BRAKE_SPACING slot takes the slot. The caller
    holds the transaction."""
    row = conn.execute("SELECT until_ts, last_ts FROM adm_throttle"
                       " WHERE name = 'global_brake'").fetchone()
    if not row or not row["until_ts"] or row["until_ts"] <= now:
        return 0
    if row["last_ts"] is not None and now - row["last_ts"] < BRAKE_SPACING:
        return BRAKE_SPACING - (now - row["last_ts"])
    conn.execute("UPDATE adm_throttle SET last_ts = ? WHERE name = 'global_brake'", (now,))
    return 0


def _admit(conn, uname, src, now, prefix="", brake=True):
    """Refuse a locked pair (429) or, with `brake`, a braked attempt (429); else
    count the attempt as a failure of the pair now, before its password check,
    all in one transaction. The caller clears the pair on success."""
    with tx(conn):
        wait = pair_locked(conn, uname, src, now)
        if wait:
            _log(conn, uname, src, False, prefix + "locked", now)
            return AuthError(429, MSG_LOCKED, retry_after=wait)
        wait = _brake_take_slot(conn, now) if brake else 0
        if wait:
            _log(conn, uname, src, False, "braked", now)
            return AuthError(429, MSG_BRAKE, retry_after=wait)
        _record_pair_failure(conn, uname, src, now)
    return None


def _scrypt_slot(conn, uname, src, now, prefix=""):
    """Take one of the SCRYPT_SLOTS password-check slots, or log and raise 429."""
    if scrypt_slots.acquire(timeout=SCRYPT_WAIT):
        return
    _log(conn, uname, src, False, prefix + "busy", now)
    raise AuthError(429, MSG_BRAKE, retry_after=BRAKE_SPACING)


def _maybe_trip_brake(conn, now):
    marks = ",".join("?" for _ in LOGIN_FAIL_REASONS)
    n = conn.execute(f"SELECT COUNT(*) FROM adm_login_log WHERE ok = 0 AND ts > ?"
                     f" AND reason IN ({marks})",
                     (now - BRAKE_WINDOW, *LOGIN_FAIL_REASONS)).fetchone()[0]
    if n > BRAKE_FAILS:
        conn.execute("INSERT INTO adm_throttle(name, until_ts, last_ts)"
                     " VALUES ('global_brake', ?, NULL)"
                     " ON CONFLICT(name) DO UPDATE SET until_ts = excluded.until_ts",
                     (now + BRAKE_SECONDS,))


def _prune_log(conn, now):
    conn.execute("DELETE FROM adm_login_log WHERE ts < ?", (now - LOGIN_LOG_KEEP,))
    conn.execute("DELETE FROM adm_lockout WHERE COALESCE(locked_until, 0) < ?"
                 " AND first_fail_ts < ?", (now, now - LOCK_WINDOW))


def get_user(conn, username):
    return row_dict(conn.execute("SELECT * FROM adm_user WHERE username = ?",
                                 (normalise_username(username),)).fetchone())


def get_user_by_id(conn, user_id):
    return row_dict(conn.execute("SELECT * FROM adm_user WHERE id = ?", (user_id,)).fetchone())


def _check_credentials(conn, user, password, code, now):
    """None on success, else the failure reason. Always runs one scrypt."""
    ok_pw = verify_password(password, user["pw_hash"] if user else None)
    if user is None:
        return "unknown_user"
    if not ok_pw:
        return "bad_password"
    if user["disabled"]:
        return "disabled"
    if user["totp_secret"]:
        return consume_totp(conn, user, code, now)
    if settings.is_true(conn, "admin_require_totp"):
        return "totp_required"
    return None


def login(conn, username, password, code, ip, now=None):
    """Check a login attempt; returns the user dict or raises AuthError (401 with
    MSG_BAD for any credential failure, 429 when locked or braked)."""
    now = int(now if now is not None else clock())
    uname = normalise_username(username)
    src = source_hash(ip)
    _prune_log(conn, now)
    _scrypt_slot(conn, uname, src, now)
    try:
        refused = _admit(conn, uname, src, now)
        if refused:
            raise refused
        user = get_user(conn, uname)
        reason = _check_credentials(conn, user, password, code, now)
    finally:
        scrypt_slots.release()
    with tx(conn):
        if reason:
            _log(conn, uname, src, False, reason, now)
            _maybe_trip_brake(conn, now)
        else:
            conn.execute("DELETE FROM adm_lockout WHERE username = ? AND ip_hash = ?",
                         (uname, src))
            _log(conn, uname, src, True, "ok", now)
    if reason:
        raise AuthError(401, MSG_BAD)
    return get_user_by_id(conn, user["id"])


# ── Sessions ─────────────────────────────────────────────────────────────────

def token_hash(token):
    return hashlib.sha256(str(token).encode()).hexdigest()


def idle_seconds(conn):
    try:
        minutes = int(settings.get(conn, "admin_idle_minutes", IDLE_DEFAULT_MIN))
    except (TypeError, ValueError):
        minutes = IDLE_DEFAULT_MIN
    return 60 * max(IDLE_MIN_MIN, min(IDLE_MAX_MIN, minutes))


def create_session(conn, user_id, ip, now=None, replace_token=None):
    """A new session for `user_id`: returns (token, csrf_token). The session the
    request arrived with, if any, is deleted, so a planted session id never
    survives a login."""
    now = int(now if now is not None else clock())
    token = secrets.token_urlsafe(32)
    csrf = secrets.token_urlsafe(32)
    with tx(conn):
        if replace_token:
            conn.execute("DELETE FROM adm_session WHERE id_hash = ?", (token_hash(replace_token),))
        conn.execute("DELETE FROM adm_session WHERE expires_ts <= ?", (now,))
        conn.execute("INSERT INTO adm_session(id_hash, user_id, csrf_token, ip_hash, created_ts,"
                     " last_active_ts, stepup_ts, expires_ts) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
                     (token_hash(token), user_id, csrf, source_hash(ip), now, now,
                      now + SESSION_MAX_AGE))
    return token, csrf


def load_session(conn, token, now=None):
    """(session dict joined with its user, None) or (None, reason) where reason is
    'missing', 'idle' or 'expired'. An idle or expired row is deleted."""
    now = int(now if now is not None else clock())
    if not token:
        return None, "missing"
    row = row_dict(conn.execute(
        "SELECT s.*, u.username, u.disabled, u.totp_secret IS NOT NULL AS totp"
        " FROM adm_session s JOIN adm_user u ON u.id = s.user_id WHERE s.id_hash = ?",
        (token_hash(token),)).fetchone())
    if row is None or row["disabled"]:
        return None, "missing"
    reason = None
    if now >= row["expires_ts"]:
        reason = "expired"
    elif now - row["last_active_ts"] > idle_seconds(conn):
        reason = "idle"
    if reason:
        conn.execute("DELETE FROM adm_session WHERE id_hash = ?", (row["id_hash"],))
        return None, reason
    return row, None


def touch(conn, session, now=None):
    now = int(now if now is not None else clock())
    conn.execute("UPDATE adm_session SET last_active_ts = ? WHERE id_hash = ?",
                 (now, session["id_hash"]))
    session["last_active_ts"] = now


def destroy_session(conn, token):
    if token:
        conn.execute("DELETE FROM adm_session WHERE id_hash = ?", (token_hash(token),))


def revoke_user_sessions(conn, user_id):
    return conn.execute("DELETE FROM adm_session WHERE user_id = ?", (user_id,)).rowcount


def session_info(conn, session, now=None):
    now = int(now if now is not None else clock())
    idle = idle_seconds(conn)
    fresh = session["stepup_ts"] and now - session["stepup_ts"] < STEPUP_SECONDS
    return {
        "username": session["username"],
        "totp": bool(session["totp"]),
        "idle_seconds": idle,
        "idle_remaining": max(0, idle - (now - session["last_active_ts"])),
        "expires_in": max(0, session["expires_ts"] - now),
        "stepup_remaining": max(0, STEPUP_SECONDS - (now - session["stepup_ts"])) if fresh else 0,
    }


def stepup_fresh(session, now=None):
    now = int(now if now is not None else clock())
    return bool(session["stepup_ts"]) and now - session["stepup_ts"] < STEPUP_SECONDS


def stepup(conn, session, password, code, ip, now=None):
    """Re-check the session user's password (and TOTP when enrolled). Success
    marks the session fresh for STEPUP_SECONDS; failures share the login's
    (username, source) lockout. Raises AuthError."""
    now = int(now if now is not None else clock())
    uname = session["username"]
    src = source_hash(ip)
    _scrypt_slot(conn, uname, src, now, prefix="stepup_")
    try:
        refused = _admit(conn, uname, src, now, prefix="stepup_", brake=False)
        if refused:
            raise refused
        user = get_user_by_id(conn, session["user_id"])
        reason = _check_credentials(conn, user, password, code, now)
    finally:
        scrypt_slots.release()
    with tx(conn):
        if reason:
            _log(conn, uname, src, False, "stepup_" + reason, now)
        else:
            conn.execute("DELETE FROM adm_lockout WHERE username = ? AND ip_hash = ?",
                         (uname, src))
            conn.execute("UPDATE adm_session SET stepup_ts = ?, last_active_ts = ?"
                         " WHERE id_hash = ?", (now, now, session["id_hash"]))
            _log(conn, uname, src, True, "stepup_ok", now)
    if reason:
        raise AuthError(401, MSG_BAD)
    session["stepup_ts"] = session["last_active_ts"] = now


# ── Network gate ─────────────────────────────────────────────────────────────

def parse_cidrs(text):
    """(networks, bad entries) from a comma/space separated list."""
    nets, bad = [], []
    for item in re.split(r"[\s,]+", str(text or "").strip()):
        if not item:
            continue
        try:
            nets.append(ipaddress.ip_network(item, strict=False))
        except ValueError:
            bad.append(item)
    return nets, bad


def ip_allowed(conn, ip):
    """True when no allow-list is set or `ip` is inside it. A list that is set but
    has no valid entry admits nobody: the gate fails closed, and the CLI
    (gstats-admin allow --clear) is the way back in."""
    text = settings.get(conn, "admin_allow_cidrs", "") or ""
    if not text.strip():
        return True
    return ip_in(ip, parse_cidrs(text)[0])


def ip_in(ip, nets):
    """True when address `ip` (text) lies inside one of `nets`."""
    try:
        addr = ipaddress.ip_address(str(ip or "").strip())
    except ValueError:
        return False
    if addr.version == 6 and addr.ipv4_mapped:
        addr = addr.ipv4_mapped
    return any(addr.version == n.version and addr in n for n in nets)


# ── Users (CLI) ──────────────────────────────────────────────────────────────

def validate_username(name):
    uname = str(name or "").strip().lower()
    if not USERNAME_RE.match(uname):
        raise ValueError("username: 1-64 chars, a-z 0-9 . _ - (starting with a letter or digit)")
    return uname


def validate_password(password):
    if len(password) < PASSWORD_MIN:
        raise ValueError(f"password: at least {PASSWORD_MIN} characters")
    if len(password) > PASSWORD_MAX:
        raise ValueError(f"password: at most {PASSWORD_MAX} characters")


def set_password(conn, username, password, now=None):
    """Create the user or replace its password; revokes its sessions. Returns
    (user dict, created)."""
    uname = validate_username(username)
    validate_password(password)
    now = int(now if now is not None else clock())
    pw_hash = hash_password(password)
    with tx(conn):
        user = get_user(conn, uname)
        if user is None:
            conn.execute("INSERT INTO adm_user(username, pw_hash, created_ts, updated_ts)"
                         " VALUES (?, ?, ?, ?)", (uname, pw_hash, now, now))
        else:
            conn.execute("UPDATE adm_user SET pw_hash = ?, disabled = 0, updated_ts = ?"
                         " WHERE id = ?", (pw_hash, now, user["id"]))
            revoke_user_sessions(conn, user["id"])
    return get_user(conn, uname), user is None


def set_totp(conn, user_id, secret, last_step=None, now=None):
    """Store (or clear, with secret None) a user's TOTP secret; revokes sessions."""
    now = int(now if now is not None else clock())
    with tx(conn):
        conn.execute("UPDATE adm_user SET totp_secret = ?, totp_last_step = ?, updated_ts = ?"
                     " WHERE id = ?", (secret, last_step, now, user_id))
        revoke_user_sessions(conn, user_id)


def unlock(conn, username=None):
    """Clear lockouts for one user (any source), or every lockout and the global
    brake when username is None. Returns the number of lockout rows removed."""
    with tx(conn):
        if username is None:
            n = conn.execute("DELETE FROM adm_lockout").rowcount
            conn.execute("DELETE FROM adm_throttle WHERE name = 'global_brake'")
        else:
            uname = normalise_username(username)
            # Lockouts only: a disabled account stays disabled (set-password
            # is the deliberate way to re-enable one).
            n = conn.execute("DELETE FROM adm_lockout WHERE username = ?", (uname,)).rowcount
    return n
