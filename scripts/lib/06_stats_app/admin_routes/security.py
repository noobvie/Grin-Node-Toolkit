"""Security screen: the login log and the network allow-list.

The log shows a short prefix of each source hash, enough to spot one sender
behind many attempts; the raw address is never stored. Changing the allow-list
needs a fresh step-up and is refused when the new list would shut out the
address making the change.
"""

from gstats import auth, settings
from gstats.web import HttpError

LOG_PAGE_MAX = 500
HASH_SHOWN = 10


def _int_arg(ctx, name, default, lo, hi):
    try:
        return max(lo, min(hi, int(ctx.req.query.get(name, default))))
    except ValueError:
        raise HttpError(400, f"Bad parameter: {name}.")


def _logins(ctx):
    limit = _int_arg(ctx, "limit", 100, 1, LOG_PAGE_MAX)
    before = _int_arg(ctx, "before_id", 2 ** 62, 1, 2 ** 62)
    rows = ctx.conn.execute(
        "SELECT id, ts, username, ip_hash, ok, reason FROM adm_login_log"
        " WHERE id < ? ORDER BY id DESC LIMIT ?", (before, limit)).fetchall()
    locked = ctx.conn.execute("SELECT COUNT(*) FROM adm_lockout WHERE locked_until > ?",
                              (ctx.now,)).fetchone()[0]
    return 200, {
        "ok": True,
        "rows": [{"id": r["id"], "ts": r["ts"], "username": r["username"],
                  "source": (r["ip_hash"] or "")[:HASH_SHOWN], "ok": bool(r["ok"]),
                  "reason": r["reason"]} for r in rows],
        "locked_pairs": locked,
        "brake_until": auth.brake_until(ctx.conn, ctx.now) or None,
    }


def _allow_get(ctx):
    text = settings.get(ctx.conn, "admin_allow_cidrs", "") or ""
    nets, bad = auth.parse_cidrs(text)
    return 200, {"ok": True, "cidrs": [str(n) for n in nets], "invalid": bad,
                 "your_ip": ctx.ip}


def _allow_set(ctx):
    raw = ctx.field("cidrs", 2000)
    nets, bad = auth.parse_cidrs(raw)
    if bad:
        raise HttpError(400, "Not a valid address or CIDR: " + ", ".join(bad[:5]))
    if nets and not auth.ip_in(ctx.ip, nets):
        raise HttpError(400, "This list does not include your own address; "
                             "saving it would lock you out.")
    value = " ".join(dict.fromkeys(str(n) for n in nets))
    settings.set_audited(ctx.conn, "admin_allow_cidrs", value, ctx.actor,
                         action="setting.allow_cidrs", now=ctx.now)
    return 200, {"ok": True, "cidrs": value.split() if value else []}


ROUTES = [
    ("GET", "/admin/api/security/logins", _logins, {}),
    ("GET", "/admin/api/security/allow", _allow_get, {}),
    ("POST", "/admin/api/security/allow", _allow_set, {"stepup": True}),
]
