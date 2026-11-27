#!/usr/bin/env python3
"""gstats-admin: SSH administration and break-glass recovery for the stats admin.

There is no email path anywhere, so this CLI (run as root on the box) is how the
first admin user is created and how a locked-out operator gets back in:

    gstats-admin set-password <user> [--totp|--no-totp]   create user / new password
    gstats-admin totp-reset <user> [--enrol]               remove (and re-enrol) TOTP
    gstats-admin unlock <user> | --all                     clear login lockouts
    gstats-admin allow <cidr...> | --clear | --show        admin network allow-list
    gstats-admin require-totp on|off|show                  make TOTP mandatory
    gstats-admin pause | resume                            public submissions
    gstats-admin hide <url> | unhide <url> | list          ecosystem listings
    gstats-admin render                                    rebuild ecosystem.json now
    gstats-admin status                                    counts, as key=value lines

Passwords are read with getpass on a terminal, else one line from stdin; never
from argv, where `ps` would show them. Setting and listing changes write an
eco_audit row with actor "cli:<login user>". A hide/unhide shows on the page
after the next render (`render`, any admin change, or the hourly checker run).
"""

import argparse
import getpass
import os
import sys

# The package root itself, so this file also runs under `python3 -I` (isolated
# mode leaves the script directory off sys.path).
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from gstats import auth, db as gdb, render, settings, store
from gstats import audit
from gstats.db import tx
from gstats.urlkey import url_key

TOTP_TRIES = 3


def _actor():
    who = os.environ.get("SUDO_USER")
    if not who:
        try:
            who = getpass.getuser()
        except Exception:
            who = "root"
    return f"cli:{who}"


def _err(msg):
    print(f"[ERROR] {msg}", file=sys.stderr)
    return 1


def _read_line(prompt):
    print(prompt, end="", file=sys.stderr, flush=True)
    line = sys.stdin.readline()
    return line.rstrip("\r\n")


def _read_password():
    if sys.stdin.isatty():
        first = getpass.getpass("New password: ")
        if getpass.getpass("Repeat password: ") != first:
            raise ValueError("passwords do not match")
        return first
    return sys.stdin.readline().rstrip("\r\n")


def _enrol_totp(conn, user):
    """Show a new secret, then store it only after the operator types a valid
    code from their app. Returns True when TOTP is now on."""
    secret = auth.new_totp_secret()
    print("Add this account to your authenticator app (TOTP, SHA1, 6 digits, 30 s):")
    print(f"  URI:    {auth.totp_uri(user['username'], secret)}")
    print(f"  Secret: {secret}")
    for _ in range(TOTP_TRIES):
        code = _read_line("Code from the app to confirm (empty = skip TOTP): ").strip()
        if not code:
            print("[WARN] TOTP not enabled.")
            return False
        step = auth.totp_match_step(secret, code, auth.now_ts())
        if step is not None:
            auth.set_totp(conn, user["id"], secret, last_step=step)
            print("[OK] TOTP enabled. Its codes are now required at login and step-up.")
            return True
        print("[WARN] That code does not match; check the phone's clock and try again.",
              file=sys.stderr)
    print("[WARN] TOTP not enabled.")
    return False


def cmd_set_password(conn, args):
    try:
        auth.validate_username(args.user)
        password = _read_password()
        user, created = auth.set_password(conn, args.user, password)
    except ValueError as exc:
        return _err(str(exc))
    print(f"[OK] {'Created' if created else 'Updated'} admin user '{user['username']}'"
          + ("" if created else "; its sessions were signed out") + ".")
    want = args.totp
    if want is None and not user["totp_secret"] and sys.stdin.isatty():
        want = _read_line("Enrol TOTP now (strongly recommended)? [Y/n] ").strip().lower() \
            in ("", "y", "yes")
    if want:
        if user["totp_secret"]:
            print("[OK] TOTP is already enrolled; use totp-reset to replace it.")
        else:
            _enrol_totp(conn, user)
    user = auth.get_user(conn, user["username"])
    if not user["totp_secret"] and settings.is_true(conn, "admin_require_totp"):
        print("[WARN] admin_require_totp is on and this user has no TOTP: its login is "
              "refused until it enrols (gstats-admin totp-reset <user> --enrol).")
    return 0


def cmd_totp_reset(conn, args):
    user = auth.get_user(conn, args.user)
    if user is None:
        return _err(f"no admin user '{args.user}'")
    auth.set_totp(conn, user["id"], None)
    print(f"[OK] TOTP removed for '{user['username']}'; its sessions were signed out.")
    if args.enrol:
        _enrol_totp(conn, auth.get_user(conn, user["username"]))
    return 0


def cmd_unlock(conn, args):
    if args.all:
        n = auth.unlock(conn, None)
        print(f"[OK] Cleared {n} lockout(s) and the global login brake.")
        return 0
    if not args.user:
        return _err("give a username or --all")
    n = auth.unlock(conn, args.user)
    print(f"[OK] Cleared {n} lockout(s) for '{auth.normalise_username(args.user)}'.")
    return 0


def _show_allow(conn):
    text = settings.get(conn, "admin_allow_cidrs", "") or ""
    nets, bad = auth.parse_cidrs(text)
    if not nets and not bad:
        print("Allow-list: off (the admin login is reachable from any address).")
    else:
        print("Allow-list: " + " ".join(str(n) for n in nets))
        for b in bad:
            print(f"[WARN] invalid entry ignored: {b}")


def cmd_allow(conn, args):
    if args.show:
        _show_allow(conn)
        return 0
    if args.clear:
        value = ""
    else:
        if not args.cidrs:
            return _err("give one or more CIDRs, --clear or --show")
        nets, bad = auth.parse_cidrs(" ".join(args.cidrs))
        if bad:
            return _err("not a valid address or CIDR: " + ", ".join(bad))
        current, _ = auth.parse_cidrs(settings.get(conn, "admin_allow_cidrs", "") or "")
        value = " ".join(dict.fromkeys(str(n) for n in current + nets))
    settings.set_audited(conn, "admin_allow_cidrs", value, _actor(),
                         action="setting.allow_cidrs")
    _show_allow(conn)
    return 0


def cmd_require_totp(conn, args):
    if args.state == "show":
        print("require TOTP: " + ("on" if settings.is_true(conn, "admin_require_totp") else "off"))
        return 0
    settings.set_audited(conn, "admin_require_totp", "1" if args.state == "on" else "0",
                         _actor(), action="setting.require_totp")
    print(f"[OK] require TOTP: {args.state}")
    if args.state == "on":
        missing = [r[0] for r in conn.execute(
            "SELECT username FROM adm_user WHERE totp_secret IS NULL AND disabled = 0")]
        if missing:
            print("[WARN] these users have no TOTP and cannot log in until they enrol: "
                  + ", ".join(missing))
    return 0


def cmd_pause(conn, args):
    paused = args.cmd == "pause"
    settings.set_audited(conn, "submissions_paused", "1" if paused else "0", _actor(),
                         action="setting.submissions_paused")
    print("[OK] Public submissions " + ("paused." if paused else "open."))
    return 0


def _set_hidden(conn, url, hidden):
    key = url_key(url)
    actor = _actor()
    action = "override.hide" if hidden else "override.unhide"
    with tx(conn):
        local = audit.fetch_row(conn, "eco_local_entry", key)
        if local is not None:
            conn.execute("UPDATE eco_local_entry SET hidden = ?, updated_ts = ? WHERE url_key = ?",
                         (int(hidden), auth.now_ts(), key))
            audit.write(conn, actor, action, "eco_local_entry", key, local,
                        audit.fetch_row(conn, "eco_local_entry", key))
        else:
            store.set_override(conn, url, {"hidden": int(hidden)}, actor, action=action,
                               in_tx=True)
    return key


def cmd_hide(conn, args):
    hidden = args.cmd == "hide"
    try:
        shipped = store.load_all_shipped()
    except store.ShippedLoadError:
        shipped = []
    key = url_key(args.url)
    known = {x["key"] for x in store.listings(conn, shipped=shipped)}
    if key not in known:
        print(f"[WARN] {key} matches no listing; recorded anyway.", file=sys.stderr)
    _set_hidden(conn, args.url, hidden)
    print(f"[OK] {'Hidden' if hidden else 'Shown'}: {key} (applies on the next render)")
    return 0


def cmd_list(conn, args):
    """One line per listing: idx<TAB>H|-<TAB>category<TAB>name<TAB>url. An
    override whose shipped entry is gone is listed last with its key as url."""
    try:
        rows = store.listings(conn)
    except store.ShippedLoadError as exc:
        return _err(str(exc))
    for i, x in enumerate(rows, 1):
        flag = "H" if x["hidden"] else "-"
        if args.hidden and not x["hidden"]:
            continue
        e = x["entry"]
        if e is None:
            print(f"{i}\t{flag}\t-\t-\t{x['key']}")
        else:
            print(f"{i}\t{flag}\t{e.get('category', '')}\t{e.get('name', '')}\t{e.get('url', '')}")
    return 0


def cmd_render(conn, args):
    try:
        render.render_now(conn)
    except (render.RenderError, store.ShippedLoadError, OSError) as exc:
        return _err(f"render failed: {exc}")
    print("[OK] ecosystem.json, changelog.json and notices.json rebuilt.")
    return 0


def cmd_status(conn, args):
    """key=value lines for the Script 06 status screen; read-only."""
    queries = [
        ("community_mainnet", "SELECT COUNT(*) FROM eco_community_node WHERE net = 'mainnet'"),
        ("community_testnet", "SELECT COUNT(*) FROM eco_community_node WHERE net = 'testnet'"),
        ("community_unverified", "SELECT COUNT(*) FROM eco_community_node WHERE verified = 0"),
        ("listings_hidden", "SELECT (SELECT COUNT(*) FROM eco_override WHERE hidden = 1)"
                            " + (SELECT COUNT(*) FROM eco_local_entry WHERE hidden = 1)"),
        ("listings_local", "SELECT COUNT(*) FROM eco_local_entry"),
        ("inbox_new", "SELECT COUNT(*) FROM eco_inbox WHERE status = 'new'"),
        ("admin_users", "SELECT COUNT(*) FROM adm_user WHERE disabled = 0"),
        # 0 = nothing checked since the check store exists (the installer then
        # keeps the live ecosystem.json instead of rendering every row pending).
        ("check_rows", "SELECT COUNT(*) FROM eco_check"),
    ]
    for name, sql in queries:
        print(f"{name}={conn.execute(sql).fetchone()[0]}")
    print("submissions_paused=" + ("1" if settings.is_true(conn, "submissions_paused") else "0"))
    return 0


def build_parser():
    p = argparse.ArgumentParser(prog="gstats-admin",
                                description="Global Grin Health admin: users and break-glass.")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("set-password", help="create an admin user or set a new password")
    s.add_argument("user")
    g = s.add_mutually_exclusive_group()
    g.add_argument("--totp", dest="totp", action="store_true", default=None,
                   help="enrol TOTP (asks for a code to confirm)")
    g.add_argument("--no-totp", dest="totp", action="store_false")
    s = sub.add_parser("totp-reset", help="remove a user's TOTP")
    s.add_argument("user")
    s.add_argument("--enrol", action="store_true", help="enrol a new secret right away")
    s = sub.add_parser("unlock", help="clear login lockouts")
    s.add_argument("user", nargs="?")
    s.add_argument("--all", action="store_true", help="every lockout and the global brake")
    s = sub.add_parser("allow", help="admin network allow-list (empty = off)")
    s.add_argument("cidrs", nargs="*")
    g = s.add_mutually_exclusive_group()
    g.add_argument("--clear", action="store_true")
    g.add_argument("--show", action="store_true")
    s = sub.add_parser("require-totp", help="make TOTP mandatory for every admin login")
    s.add_argument("state", choices=("on", "off", "show"))
    sub.add_parser("pause", help="pause public submissions, support and reports")
    sub.add_parser("resume", help="reopen public submissions")
    for name in ("hide", "unhide"):
        s = sub.add_parser(name, help=f"{name} an ecosystem listing")
        s.add_argument("url")
    s = sub.add_parser("list", help="list ecosystem listings (H = hidden)")
    s.add_argument("--hidden", action="store_true", help="hidden listings only")
    sub.add_parser("render", help="rebuild ecosystem.json, changelog.json, notices.json")
    sub.add_parser("status", help="counts for the Script 06 status screen")
    return p


COMMANDS = {
    "set-password": cmd_set_password, "totp-reset": cmd_totp_reset, "unlock": cmd_unlock,
    "allow": cmd_allow, "require-totp": cmd_require_totp, "pause": cmd_pause,
    "resume": cmd_pause, "hide": cmd_hide, "unhide": cmd_hide, "list": cmd_list,
    "render": cmd_render, "status": cmd_status,
}


def main(argv=None):
    args = build_parser().parse_args(argv)
    conn = gdb.connect()
    try:
        return COMMANDS[args.cmd](conn, args)
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
