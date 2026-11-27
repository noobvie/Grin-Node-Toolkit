"""Admin API route modules, one per screen.

Each module exports ROUTES = [(method, path, fn, flags)]. `fn(ctx)` gets an
admin_server.Ctx and returns (status, body dict). Flags:
    auth    'session' (default) | 'optional' | 'none'
    stepup  True = the session must have re-entered its password within
            gstats.auth.STEPUP_SECONDS
CSRF is checked by admin_server for every non-GET route, whatever the flags.
"""

from gstats import auth, render
from gstats.web import HttpError


def require_stepup(ctx):
    """For a route whose need for a step-up depends on the request body."""
    if not auth.stepup_fresh(ctx.session, ctx.now):
        raise HttpError(403, "Confirm your password to continue.", step_up_required=True)


def rendered(ctx, body):
    """Rebuild ecosystem.json after a change and return `body` with the outcome.
    The change is already committed; a failed render is reported, not hidden, and
    the next hourly run retries it."""
    try:
        render.render_now(ctx.conn, now=ctx.now)
        return dict(body, ok=True, rendered=True)
    except (render.RenderError, OSError) as exc:
        return dict(body, ok=True, rendered=False,
                    render_error=f"The change is saved but the page was not rebuilt: {exc}")


def int_field(ctx, name, lo, hi):
    try:
        value = int(ctx.field(name, 20))
    except ValueError:
        raise HttpError(400, f"Bad field: {name}.")
    if not lo <= value <= hi:
        raise HttpError(400, f"{name} must be between {lo} and {hi}.")
    return value


def bool_field(ctx, name):
    value = ctx.json().get(name)
    if not isinstance(value, bool):
        raise HttpError(400, f"Bad field: {name}.")
    return value
