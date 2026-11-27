"""gstats-admin against a temp stats.db: set-password (with and without TOTP),
totp-reset, unlock, allow, require-totp, pause/resume, hide/unhide/list, render,
status.

stdin is a StringIO (not a terminal), so passwords and codes are read as lines,
exactly as a script piping into the CLI would send them.
"""

import contextlib
import io
import json
import os
import sys
import unittest
from unittest import mock

from tests import common

import cli
from gstats import auth, db as gdb, settings, store

PW = "correct horse battery"
SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"


class CliBase(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        os.environ["GRIN_STATS_IP_SALT"] = "salt-cli"
        os.environ["SUDO_USER"] = "operator"
        self._saved = (auth.SCRYPT, auth.clock)
        auth.SCRYPT = {"n": 2 ** 10, "r": 8, "p": 1}
        auth.clock = lambda: common.T_NOW
        self.conn = gdb.connect()

    def tearDown(self):
        auth.SCRYPT, auth.clock = self._saved
        self.conn.close()
        self.sb.close()

    def run_cli(self, *argv, stdin=""):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO(stdin)), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def audit_rows(self):
        return self.conn.execute("SELECT actor, action, target FROM eco_audit ORDER BY id"
                                 ).fetchall()


class SetPasswordTest(CliBase):

    def test_creates_first_user_from_stdin(self):
        code, out, _ = self.run_cli("set-password", "Admin", "--no-totp", stdin=PW + "\n")
        self.assertEqual(code, 0)
        self.assertIn("Created admin user 'admin'", out)
        user = auth.get_user(self.conn, "admin")
        self.assertTrue(auth.verify_password(PW, user["pw_hash"]))
        self.assertIsNone(user["totp_secret"])
        self.assertNotIn(PW, out)

    def test_short_password_refused(self):
        code, _, err = self.run_cli("set-password", "admin", stdin="short\n")
        self.assertEqual(code, 1)
        self.assertIn("at least", err)
        self.assertIsNone(auth.get_user(self.conn, "admin"))

    def test_bad_username_refused(self):
        self.assertEqual(self.run_cli("set-password", "bad name", stdin=PW + "\n")[0], 1)

    def test_update_revokes_sessions(self):
        self.run_cli("set-password", "admin", stdin=PW + "\n")
        user = auth.get_user(self.conn, "admin")
        token, _ = auth.create_session(self.conn, user["id"], "x")
        code, out, _ = self.run_cli("set-password", "admin", stdin="another long password\n")
        self.assertEqual(code, 0)
        self.assertIn("signed out", out)
        self.assertIsNone(auth.load_session(self.conn, token)[0])

    def test_totp_enrol_needs_a_valid_code(self):
        step = common.T_NOW // auth.TOTP_STEP
        good = auth.totp_code(SECRET, step)
        with mock.patch.object(auth, "new_totp_secret", return_value=SECRET):
            code, out, _ = self.run_cli("set-password", "admin", "--totp",
                                        stdin=f"{PW}\n000000\n{good}\n")
        self.assertEqual(code, 0)
        self.assertIn("otpauth://totp/", out)
        self.assertIn(SECRET, out)
        user = auth.get_user(self.conn, "admin")
        self.assertEqual((user["totp_secret"], user["totp_last_step"]), (SECRET, step))

    def test_totp_skipped_on_empty_code(self):
        with mock.patch.object(auth, "new_totp_secret", return_value=SECRET):
            code, out, _ = self.run_cli("set-password", "admin", "--totp", stdin=f"{PW}\n\n")
        self.assertEqual(code, 0)
        self.assertIsNone(auth.get_user(self.conn, "admin")["totp_secret"])

    def test_totp_reset(self):
        self.run_cli("set-password", "admin", stdin=PW + "\n")
        user = auth.get_user(self.conn, "admin")
        auth.set_totp(self.conn, user["id"], SECRET)
        self.assertEqual(self.run_cli("totp-reset", "admin")[0], 0)
        self.assertIsNone(auth.get_user(self.conn, "admin")["totp_secret"])
        self.assertEqual(self.run_cli("totp-reset", "ghost")[0], 1)

    def test_require_totp(self):
        self.run_cli("set-password", "admin", stdin=PW + "\n")
        code, out, _ = self.run_cli("require-totp", "on")
        self.assertEqual(code, 0)
        self.assertIn("admin", out)  # warned: this user cannot log in yet
        self.assertTrue(settings.is_true(self.conn, "admin_require_totp"))
        self.assertEqual(self.audit_rows()[-1]["action"], "setting.require_totp")


class UnlockTest(CliBase):

    def setUp(self):
        super().setUp()
        auth.set_password(self.conn, "admin", PW)

    def _lock(self, ip):
        for _ in range(auth.LOCK_FAILS):
            with self.assertRaises(auth.AuthError):
                auth.login(self.conn, "admin", "wrong", "", ip)

    def test_unlock_user(self):
        self._lock("198.51.100.7")
        self._lock("203.0.113.5")
        code, out, _ = self.run_cli("unlock", "ADMIN")
        self.assertEqual(code, 0)
        self.assertIn("Cleared 2", out)
        self.assertTrue(auth.login(self.conn, "admin", PW, "", "198.51.100.7"))

    def test_unlock_all_clears_brake(self):
        for i in range(auth.BRAKE_FAILS + 1):
            with self.assertRaises(auth.AuthError):
                auth.login(self.conn, f"u{i}", "x", "", f"10.0.0.{i}")
        self.assertTrue(auth.brake_until(self.conn, common.T_NOW))
        self.assertEqual(self.run_cli("unlock", "--all")[0], 0)
        self.assertEqual(auth.brake_until(self.conn, common.T_NOW), 0)

    def test_unlock_needs_a_target(self):
        self.assertEqual(self.run_cli("unlock")[0], 1)


class AllowTest(CliBase):

    def test_add_show_clear(self):
        code, out, _ = self.run_cli("allow", "10.0.0.0/8", "192.0.2.7")
        self.assertEqual(code, 0)
        self.assertEqual(settings.get(self.conn, "admin_allow_cidrs"), "10.0.0.0/8 192.0.2.7/32")
        self.run_cli("allow", "10.0.0.0/8", "2001:db8::/32")
        self.assertEqual(settings.get(self.conn, "admin_allow_cidrs"),
                         "10.0.0.0/8 192.0.2.7/32 2001:db8::/32")
        self.assertIn("2001:db8::/32", self.run_cli("allow", "--show")[1])
        self.run_cli("allow", "--clear")
        self.assertEqual(settings.get(self.conn, "admin_allow_cidrs"), "")
        self.assertIn("off", self.run_cli("allow", "--show")[1])
        rows = self.audit_rows()
        self.assertEqual(len(rows), 3)
        self.assertTrue(all(r["actor"] == "cli:operator" for r in rows))
        self.assertEqual(rows[0]["target"], "eco_setting:admin_allow_cidrs")

    def test_invalid_cidr_refused(self):
        code, _, err = self.run_cli("allow", "10.0.0.0/33")
        self.assertEqual(code, 1)
        self.assertIsNone(settings.get(self.conn, "admin_allow_cidrs"))


class SubmissionsAndListingsTest(CliBase):

    def first_shipped_url(self):
        with open(os.path.join(self.sb.bin, "06_ecosystem_sites.json"), encoding="utf-8") as f:
            return json.load(f)[0]["url"]

    def test_pause_resume(self):
        self.run_cli("pause")
        self.assertTrue(settings.submissions_paused(self.conn))
        self.run_cli("resume")
        self.assertFalse(settings.submissions_paused(self.conn))
        self.assertEqual([r["action"] for r in self.audit_rows()],
                         ["setting.submissions_paused"] * 2)

    def test_hide_unhide_list(self):
        url = self.first_shipped_url()
        code, out, _ = self.run_cli("hide", url)
        self.assertEqual(code, 0)
        line = [x for x in self.run_cli("list")[1].splitlines() if x.endswith(url)][0]
        self.assertEqual(line.split("\t")[1], "H")
        self.assertEqual(self.run_cli("list", "--hidden")[1].count("\n"), 1)
        visible = [e["url"] for e in store.visible_entries(self.conn)]
        self.assertNotIn(url, visible)
        self.run_cli("unhide", url)
        self.assertIn(url, [e["url"] for e in store.visible_entries(self.conn)])
        self.assertEqual([r["action"] for r in self.audit_rows()],
                         ["override.hide", "override.unhide"])
        self.assertTrue(all(r["actor"] == "cli:operator" for r in self.audit_rows()))

    def test_hide_unknown_url_warns(self):
        code, _, err = self.run_cli("hide", "https://not-listed.example.net/")
        self.assertEqual(code, 0)
        self.assertIn("matches no listing", err)

    def test_render_writes_the_page_without_the_hidden_listing(self):
        url = self.first_shipped_url()
        self.run_cli("hide", url)
        code, out, _ = self.run_cli("render")
        self.assertEqual(code, 0, out)
        with open(os.path.join(os.environ["GRIN_WWW_DATA"], "ecosystem.json"),
                  encoding="utf-8") as f:
            doc = json.load(f)
        self.assertNotIn(url, [s["url"] for s in doc["services"]])
        for name in ("changelog.json", "notices.json"):
            self.assertTrue(os.path.isfile(os.path.join(os.environ["GRIN_WWW_DATA"], name)))

    def test_status_counts(self):
        self.run_cli("hide", self.first_shipped_url())
        self.run_cli("pause")
        self.run_cli("set-password", "admin", "--no-totp", stdin=PW + "\n")
        self.conn.execute("INSERT INTO eco_community_node(url, url_key, host, net, verified)"
                          " VALUES ('https://n.example.org', 'https://n.example.org', "
                          "'n.example.org', 'mainnet', 0)")
        code, out, _ = self.run_cli("status")
        self.assertEqual(code, 0)
        got = dict(line.split("=", 1) for line in out.splitlines())
        self.assertEqual(got, {"community_mainnet": "1", "community_testnet": "0",
                               "community_unverified": "1", "listings_hidden": "1",
                               "listings_local": "0", "inbox_new": "0", "admin_users": "1",
                               "check_rows": "0", "submissions_paused": "1"})

    def test_status_counts_stored_check_results(self):
        url = "https://a.example.org"
        # The installer reads check_rows to decide whether a render would blank
        # a live page on an upgraded box (06_lib_stats_admin.sh stadm_refresh_ecosystem).
        self.conn.execute("INSERT INTO eco_check(kind, url_key, url, ok, checked_ts, result_json)"
                          " VALUES ('service', ?, ?, 1, 1, '{}')", (url, url))
        code, out, _ = self.run_cli("status")
        self.assertEqual(code, 0)
        self.assertIn("check_rows=1", out.splitlines())


if __name__ == "__main__":
    unittest.main()
