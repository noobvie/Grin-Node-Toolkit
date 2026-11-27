"""Login, logout, step-up, the activity ping and "who am I".

The idle clock moves only on user intent: login, step-up, any non-GET request
(admin_server touches the session after the CSRF check) and the activity ping the
UI sends on pointer/key input. GET /admin/api/me is read-only, so a page polling
it in a background tab never keeps a session alive.
"""

from gstats import auth

LOGIN_FIELD_MAX = 200


def _login(ctx):
    username = ctx.field("username", LOGIN_FIELD_MAX)
    password = ctx.field("password", auth.PASSWORD_MAX)
    code = ctx.field("totp", 16)
    user = auth.login(ctx.conn, username, password, code, ctx.ip, now=ctx.now)
    token, csrf = auth.create_session(ctx.conn, user["id"], ctx.ip, now=ctx.now,
                                      replace_token=ctx.cookies.get(auth.COOKIE_SID))
    ctx.start_session(token, csrf)
    sess, _ = auth.load_session(ctx.conn, token, ctx.now)
    return 200, {"ok": True, "session": auth.session_info(ctx.conn, sess, ctx.now)}


def _logout(ctx):
    auth.destroy_session(ctx.conn, ctx.cookies.get(auth.COOKIE_SID))
    ctx.clear_session_cookie()
    return 200, {"ok": True}


def _stepup(ctx):
    password = ctx.field("password", auth.PASSWORD_MAX)
    code = ctx.field("totp", 16)
    auth.stepup(ctx.conn, ctx.session, password, code, ctx.ip, now=ctx.now)
    return 200, {"ok": True, "session": auth.session_info(ctx.conn, ctx.session, ctx.now)}


def _activity(ctx):
    return 200, {"ok": True, "session": auth.session_info(ctx.conn, ctx.session, ctx.now)}


def _me(ctx):
    if ctx.session is None:
        ctx.ensure_csrf_cookie()
        return 401, {"ok": False, "logged_in": False,
                     "session_expired": ctx.session_reason in ("idle", "expired"),
                     "reason": ctx.session_reason}
    return 200, {"ok": True, "logged_in": True,
                 "session": auth.session_info(ctx.conn, ctx.session, ctx.now)}


def _badges(ctx):
    """Counts for the header: unread (status 'new') inbox items."""
    unread = ctx.conn.execute("SELECT COUNT(*) FROM eco_inbox WHERE status = 'new'").fetchone()[0]
    return 200, {"ok": True, "inbox_unread": unread}


ROUTES = [
    ("POST", "/admin/api/login", _login, {"auth": "none"}),
    ("POST", "/admin/api/logout", _logout, {"auth": "optional"}),
    ("POST", "/admin/api/stepup", _stepup, {}),
    ("POST", "/admin/api/activity", _activity, {}),
    ("GET", "/admin/api/me", _me, {"auth": "optional"}),
    ("GET", "/admin/api/badges", _badges, {}),
]
