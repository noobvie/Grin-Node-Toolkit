"""The installer's shell functions (06_lib_stats_admin.sh, 06_lib_stats_nginx.sh)
run for real against a sandbox, with nginx, systemctl, crontab and the admin
CLI replaced by stubs that log their calls.

These cover what reading the heredocs cannot: that a refused nginx apply puts
back every file it wrote, that a config already failing nginx -t is left alone,
that a bad Google Analytics ID does not fail the deploy, that an upgraded box
keeps its live ecosystem.json until a first check has run, and that the old
submit server is stopped across the one-time import.

POSIX only (bash, flock, a Linux python3 on PATH); skipped elsewhere.
"""

import os
import shutil
import subprocess
import tempfile
import textwrap
import unittest

from tests import common
from tests.test_vhost import OLD_VHOST

SCRIPTS = os.path.dirname(common.LIB_DIR)
REPO = os.path.dirname(SCRIPTS)
POSIX = os.name == "posix" and shutil.which("bash") and shutil.which("python3")

STUBS = {
    # nginx -t fails when $T/nginx_fail names a file whose content matches
    # $T/nginx_fail_pattern (or always, when that pattern file is empty).
    "nginx": """\
        #!/bin/bash
        echo "nginx $*" >> "$T/calls"
        if [[ "$1" == "-t" && -f "$T/nginx_fail" ]]; then
            f=$(cat "$T/nginx_fail"); pat=$(cat "$T/nginx_fail_pattern" 2>/dev/null)
            if [[ -z "$pat" ]] || grep -q -- "$pat" "$f" 2>/dev/null; then
                echo "nginx: [emerg] stub failure" >&2; exit 1
            fi
        fi
        exit 0
        """,
    "systemctl": """\
        #!/bin/bash
        echo "systemctl $*" >> "$T/calls"
        if [[ "$1" == "is-active" ]]; then [[ -f "$T/active" ]]; exit; fi
        exit 0
        """,
    "crontab": """\
        #!/bin/bash
        if [[ "$1" == "-l" ]]; then cat "$T/crontab" 2>/dev/null; exit 0; fi
        cat > "$T/crontab"
        """,
    "gstats-admin": """\
        #!/bin/bash
        echo "cli $*" >> "$T/calls"
        if [[ "$1" == "status" ]]; then echo "check_rows=$(cat "$T/check_rows")"; fi
        exit 0
        """,
}

PRELUDE = """\
set -euo pipefail
T="$1"
SCRIPT_DIR="{scripts}"; TOOLKIT_ROOT="{repo}"
DATA_DIR="$T/data"; WWW_DIR="$T/www"; WEB_SRC="{repo}/web/06_stats_map/stats"
LOG_DIR="$T/log"; ECOSYSTEM_CHECKER_BIN="$T/bin/grin-ecosystem-checker"
SUBMIT_SERVER_PORT=5060; SUBMIT_SERVER_SERVICE="grin-submit"
NGINX_STATS_CONF="$T/etc/nginx/sites-available/grin-stats"
CRON_MARKER_ECOSYSTEM="# grin-node-toolkit: grin_ecosystem_update"
CRON_MARKER_WHOIS="# grin-node-toolkit: grin_whois_update"
BOLD=""; DIM=""; CYAN=""; RESET=""
info()    {{ echo "INFO $*"; }}
success() {{ echo "OK $*"; }}
warn()    {{ echo "WARN $*"; }}
error()   {{ echo "ERROR $*"; }}
log()     {{ :; }}
source "$SCRIPT_DIR/lib/06_lib_stats_admin.sh"
STADM_SNIP_DIR="$T/etc/nginx/snippets"
STADM_SNIP_LOCATIONS="$STADM_SNIP_DIR/grin-stats-locations.conf"
STADM_SNIP_ADMIN="$STADM_SNIP_DIR/grin-stats-admin-proxy.conf"
STADM_SNIP_CSP="$STADM_SNIP_DIR/grin-stats-page-csp.conf"
STADM_CF_SNIPPET="$STADM_SNIP_DIR/cloudflare-realip.conf"
STADM_ZONE_DIR="$T/etc/nginx/conf.d"
STADM_CLI_BIN="$T/bin/gstats-admin"
STADM_OLD_SUBMIT_BIN="/usr/local/bin/grin-node-submit"
nginx_ensure_rate_limit_zone()  {{ echo "zone $1" > "$STADM_ZONE_DIR/$4.conf"; }}
nginx_ensure_rate_limit_zones() {{ echo "zones $1" > "$STADM_ZONE_DIR/$1.conf"; }}
nginx_ensure_cloudflare_realip() {{ echo "real_ip_header CF-Connecting-IP;" > "$STADM_CF_SNIPPET"; }}
"""


@unittest.skipUnless(POSIX, "needs bash and a POSIX python3")
class ShellTest(unittest.TestCase):

    def setUp(self):
        self.t = tempfile.mkdtemp(prefix="stadm-")
        self.addCleanup(shutil.rmtree, self.t, True)
        for d in ("bin", "data", "www/data", "log", "etc/nginx/sites-available",
                  "etc/nginx/snippets", "etc/nginx/conf.d", "etc/systemd/system"):
            os.makedirs(os.path.join(self.t, d), exist_ok=True)
        for name, body in STUBS.items():
            path = os.path.join(self.t, "bin", name)
            with open(path, "w", encoding="utf-8") as f:
                f.write(textwrap.dedent(body))
            os.chmod(path, 0o755)
        self.write("check_rows", "5")
        self.write("data/config.env", "STATS_DOMAIN=world.example.org\n")
        self.vhost = OLD_VHOST.replace("/var/www/grin-stats", os.path.join(self.t, "www"))
        self.write("etc/nginx/sites-available/grin-stats", self.vhost)

    def write(self, rel, text):
        with open(os.path.join(self.t, rel), "w", encoding="utf-8") as f:
            f.write(text)

    def read(self, rel):
        with open(os.path.join(self.t, rel), encoding="utf-8") as f:
            return f.read()

    def exists(self, rel):
        return os.path.exists(os.path.join(self.t, rel))

    def run_sh(self, body):
        script = PRELUDE.format(scripts=SCRIPTS, repo=REPO) + body
        env = dict(os.environ, T=self.t, PATH=os.path.join(self.t, "bin") + os.pathsep
                   + os.environ.get("PATH", ""))
        p = subprocess.run(["bash", "-c", script, "bash", self.t], env=env,
                           capture_output=True, text=True, timeout=60)
        return p.returncode, p.stdout + p.stderr

    def calls(self):
        return self.read("calls").splitlines() if self.exists("calls") else []

    # ── nginx apply ──────────────────────────────────────────────────────────

    def test_a_refused_first_apply_puts_every_file_back(self):
        # nginx -t fails only once the vhost includes the snippet.
        self.write("nginx_fail", os.path.join(self.t, "etc/nginx/sites-available/grin-stats"))
        self.write("nginx_fail_pattern", "grin-stats-locations.conf")
        self.write("etc/nginx/snippets/grin-stats-page-csp.conf", "csp before\n")
        rc, out = self.run_sh("stadm_nginx_apply || echo APPLY_RC=$?\n")
        self.assertIn("APPLY_RC=1", out, out)
        self.assertEqual(self.read("etc/nginx/sites-available/grin-stats"), self.vhost)
        self.assertEqual(self.read("etc/nginx/snippets/grin-stats-page-csp.conf"), "csp before\n")
        for created in ("etc/nginx/snippets/grin-stats-locations.conf",
                        "etc/nginx/snippets/grin-stats-admin-proxy.conf",
                        "etc/nginx/snippets/cloudflare-realip.conf",
                        "etc/nginx/conf.d/script06-admin.conf",
                        "etc/nginx/conf.d/script06-submit.conf"):
            self.assertFalse(self.exists(created), created)
        self.assertFalse([c for c in self.calls() if "reload" in c], out)
        self.assertFalse([n for n in os.listdir(os.path.join(self.t, "data"))
                          if n.startswith(".nginx-apply.")])

    def test_a_refused_later_apply_restores_the_old_snippets(self):
        # The vhost already includes the snippet (an earlier upgrade); the new
        # snippet text is what nginx refuses.
        patched = self.run_sh("stadm_nginx_apply\n")
        self.assertEqual(patched[0], 0, patched[1])
        self.write("etc/nginx/snippets/grin-stats-locations.conf", "old locations\n")
        self.write("etc/nginx/snippets/grin-stats-admin-proxy.conf", "old admin\n")
        vhost_now = self.read("etc/nginx/sites-available/grin-stats")
        self.write("nginx_fail", os.path.join(self.t, "etc/nginx/snippets/grin-stats-locations.conf"))
        self.write("nginx_fail_pattern", "location /js/")
        rc, out = self.run_sh("stadm_nginx_apply || echo APPLY_RC=$?\n")
        self.assertIn("APPLY_RC=1", out, out)
        self.assertEqual(self.read("etc/nginx/snippets/grin-stats-locations.conf"), "old locations\n")
        self.assertEqual(self.read("etc/nginx/snippets/grin-stats-admin-proxy.conf"), "old admin\n")
        self.assertEqual(self.read("etc/nginx/sites-available/grin-stats"), vhost_now)

    def test_a_config_that_already_fails_is_not_touched(self):
        self.write("nginx_fail", os.path.join(self.t, "etc/nginx/sites-available/grin-stats"))
        self.write("nginx_fail_pattern", "")
        rc, out = self.run_sh("stadm_nginx_apply || echo APPLY_RC=$?\n")
        self.assertIn("APPLY_RC=1", out, out)
        self.assertIn("already fails", out)
        self.assertEqual(self.read("etc/nginx/sites-available/grin-stats"), self.vhost)
        self.assertFalse(self.exists("etc/nginx/snippets/grin-stats-locations.conf"))
        self.assertFalse(self.exists("data/nginx-grin-stats.before-upgrade"))

    def test_a_good_apply_patches_reloads_and_cleans_up(self):
        rc, out = self.run_sh("stadm_nginx_apply\n")
        self.assertEqual(rc, 0, out)
        self.assertIn("include /etc/nginx/snippets/grin-stats-locations.conf;",
                      self.read("etc/nginx/sites-available/grin-stats"))
        self.assertIn("location /js/", self.read("etc/nginx/snippets/grin-stats-locations.conf"))
        self.assertTrue([c for c in self.calls() if c == "systemctl reload nginx"], out)
        self.assertEqual(self.read("data/nginx-grin-stats.before-upgrade"), self.vhost)
        self.assertFalse([n for n in os.listdir(os.path.join(self.t, "data"))
                          if n.startswith(".nginx-apply.")])

    # ── Google tag ───────────────────────────────────────────────────────────

    def test_a_bad_measurement_id_deploys_the_pages_without_the_tag(self):
        self.write("data/config.env", "GA_MEASUREMENT_ID=G-ABC\r\n")
        for page in ("index.html", "stats.html", "ecosystem.html", "_header.html"):
            shutil.copy(os.path.join(REPO, "web/06_stats_map/stats", page),
                        os.path.join(self.t, "www", page))
        rc, out = self.run_sh("stadm_apply_page_security\n")
        self.assertEqual(rc, 0, out)
        self.assertIn("not a GA4 ID", out)
        self.assertNotIn("googletagmanager", self.read("www/stats.html"))
        csp = self.read("etc/nginx/snippets/grin-stats-page-csp.conf")
        self.assertIn("add_header Content-Security-Policy ", csp)
        self.assertNotIn("googletagmanager", csp)

    def test_a_good_measurement_id_with_a_trailing_cr_is_used(self):
        self.write("data/config.env", "GA_MEASUREMENT_ID=G-ABCDEF1234\r\n")
        shutil.copy(os.path.join(REPO, "web/06_stats_map/stats/stats.html"),
                    os.path.join(self.t, "www/stats.html"))
        rc, out = self.run_sh("stadm_apply_page_security\n")
        self.assertEqual(rc, 0, out)
        self.assertIn('data-ga-id="G-ABCDEF1234"', self.read("www/stats.html"))

    # ── ecosystem.json on an upgraded box ────────────────────────────────────

    def test_no_stored_results_keeps_the_live_page_and_starts_one_check(self):
        self.write("check_rows", "0")
        self.write("www/data/ecosystem.json", '{"services": []}')
        self.write("crontab", "0 * * * * x # grin-node-toolkit: grin_ecosystem_update\n")
        # The background check: a stub checker that records its arguments.
        self.write("bin/grin-ecosystem-checker", 'import sys, os\n'
                   'open(os.environ["T"] + "/checked", "w").write(" ".join(sys.argv[1:]))\n')
        rc, out = self.run_sh("stadm_refresh_ecosystem\nfor i in $(seq 50); do "
                              '[[ -s "$T/checked" ]] && break; sleep 0.1; done\n')
        self.assertEqual(rc, 0, out)
        self.assertNotIn("cli render", self.calls())
        self.assertEqual(self.read("checked"), "--update")
        self.assertEqual(self.read("www/data/ecosystem.json"), '{"services": []}')

    def test_no_check_is_started_while_live_updates_are_off(self):
        self.write("check_rows", "0")
        self.write("www/data/ecosystem.json", '{"services": []}')
        rc, out = self.run_sh("stadm_refresh_ecosystem\nsleep 0.5\n")
        self.assertEqual(rc, 0, out)
        self.assertNotIn("cli render", self.calls())
        self.assertFalse(self.exists("checked"))

    def test_stored_results_render(self):
        self.write("www/data/ecosystem.json", '{"services": []}')
        rc, out = self.run_sh("stadm_refresh_ecosystem\n")
        self.assertEqual(rc, 0, out)
        self.assertIn("cli render", self.calls())

    def test_a_fresh_install_renders_even_with_no_results(self):
        self.write("check_rows", "0")
        rc, out = self.run_sh("stadm_refresh_ecosystem\n")
        self.assertEqual(rc, 0, out)
        self.assertIn("cli render", self.calls())

    # ── old submit server across the import ──────────────────────────────────

    def runtime(self, init_rc):
        self.write("etc/systemd/system/grin-submit.service",
                   "[Service]\nExecStart=/usr/bin/python3 /usr/local/bin/grin-node-submit\n")
        self.write("active", "")
        body = textwrap.dedent(f"""\
            stadm_ensure_config()   {{ :; }}
            stadm_install_package() {{ :; }}
            stadm_install_checker() {{ :; }}
            stadm_init_db()         {{ echo "systemctl INIT" >> "$T/calls"; return {init_rc}; }}
            stadm_install_cli()     {{ :; }}
            stadm_install_units()   {{ echo "systemctl UNITS" >> "$T/calls"; }}
            STADM_UNIT_DIR="$T/etc/systemd/system"
            stadm_install_runtime || echo RUNTIME_RC=$?
            """)
        return self.run_sh(body)

    def test_the_old_submit_server_is_stopped_for_the_import(self):
        rc, out = self.runtime(0)
        self.assertEqual(rc, 0, out)
        self.assertEqual([c for c in self.calls() if c.startswith("systemctl ") and "is-active" not in c],
                         ["systemctl stop grin-submit", "systemctl INIT", "systemctl UNITS"])

    def test_a_failed_import_restarts_the_old_submit_server(self):
        rc, out = self.runtime(1)
        self.assertIn("RUNTIME_RC=1", out, out)
        self.assertEqual([c for c in self.calls() if c.startswith("systemctl ") and "is-active" not in c],
                         ["systemctl stop grin-submit", "systemctl INIT", "systemctl start grin-submit"])


if __name__ == "__main__":
    unittest.main()
