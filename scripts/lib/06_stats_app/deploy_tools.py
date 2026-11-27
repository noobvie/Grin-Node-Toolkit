#!/usr/bin/env python3
"""Deploy-time helpers for the Script 06 installer (06_lib_stats_admin.sh).

    deploy_tools.py analytics --www DIR [--ga ID]   set or remove the Google tag
    deploy_tools.py csp-snippet --out FILE [--ga ID] [--report-only]
                                                    nginx add_header line for the pages
    deploy_tools.py check --www DIR [--ga ID]       pages vs the policy; exit 1 = a problem
    deploy_tools.py patch-vhost FILE --root DIR     add the locations include (idempotent)

The installer runs this file from the toolkit checkout before (or without)
the package being installed, so it imports nothing beyond gstats.pagecsp and
gstats.vhost and touches no database.
"""

import argparse
import os
import sys
import tempfile

# The package root itself, so this file also runs under `python3 -I`.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from gstats import pagecsp, vhost  # noqa: E402


def _write_atomic(path, text):
    """Replace `path` in place, keeping its mode and owner."""
    d = os.path.dirname(os.path.abspath(path))
    st = os.stat(path) if os.path.exists(path) else None
    fd, tmp = tempfile.mkstemp(prefix=".deploy-", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write(text)
        if st is not None:
            os.chmod(tmp, st.st_mode & 0o7777)
            if hasattr(os, "chown"):
                try:
                    os.chown(tmp, st.st_uid, st.st_gid)
                except PermissionError:
                    pass
        else:
            os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def _read(path):
    with open(path, encoding="utf-8", newline="") as f:
        return f.read()


def cmd_analytics(args):
    changed = []
    for name in pagecsp.PAGES:
        path = os.path.join(args.www, name)
        if not os.path.isfile(path):
            continue
        html = _read(path)
        new = pagecsp.apply_analytics(html, args.ga)
        if new != html:
            _write_atomic(path, new)
            changed.append(name)
    print("updated: " + (", ".join(changed) if changed else "nothing"))
    return 0


def cmd_csp_snippet(args):
    header = ("Content-Security-Policy-Report-Only" if args.report_only
              else "Content-Security-Policy")
    text = ("# Global Grin Health public pages (Script 06): written by the installer from\n"
            "# gstats/pagecsp.py; included by location / of the stats vhost.\n"
            f'add_header {header} "{pagecsp.policy(args.ga)}";\n')
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    _write_atomic(args.out, text)
    return 0


def cmd_check(args):
    csp = pagecsp.policy(args.ga)
    bad = 0
    for name in pagecsp.PAGES + (pagecsp.HEADER,):
        path = os.path.join(args.www, name)
        if not os.path.isfile(path):
            print(f"[WARN] {name}: missing")
            continue
        for problem in pagecsp.audit(_read(path), csp):
            print(f"[ERROR] {name} {problem}")
            bad += 1
    return 1 if bad else 0


def cmd_patch_vhost(args):
    text = _read(args.file)
    replaced = []
    try:
        new, changed = vhost.patch(text, args.root, replaced)
    except vhost.VhostError as exc:
        print(f"[ERROR] {args.file}: {exc}", file=sys.stderr)
        return 2
    if changed:
        _write_atomic(args.file, new)
    for body in replaced:
        print(f"[WARN] {args.file}: a hand-edited `location /` was replaced by the toolkit's"
              f" (grin-stats-locations.conf). Its body was: {body}", file=sys.stderr)
    print("patched" if changed else "unchanged")
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(prog="deploy_tools.py")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("analytics")
    s.add_argument("--www", required=True)
    s.add_argument("--ga", default="")
    s = sub.add_parser("csp-snippet")
    s.add_argument("--out", required=True)
    s.add_argument("--ga", default="")
    s.add_argument("--report-only", action="store_true")
    s = sub.add_parser("check")
    s.add_argument("--www", required=True)
    s.add_argument("--ga", default="")
    s = sub.add_parser("patch-vhost")
    s.add_argument("file")
    s.add_argument("--root", required=True)
    args = p.parse_args(argv)
    try:
        return {"analytics": cmd_analytics, "csp-snippet": cmd_csp_snippet,
                "check": cmd_check, "patch-vhost": cmd_patch_vhost}[args.cmd](args)
    except pagecsp.BadGaId as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
