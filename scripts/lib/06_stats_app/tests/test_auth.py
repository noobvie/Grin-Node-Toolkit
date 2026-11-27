"""gstats.auth on its own: password hashes, lockout, the global brake, equal
answers for unknown user and wrong password, TOTP window and replay, the idle
timeout and the 24 h cap, step-up, and the network gate.

scrypt runs at a reduced cost here (SCRYPT is a module setting) and auth.clock is
replaced by a settable clock, so nothing sleeps.
"""

import base64
import os
import statistics
import threading
import time
import unittest
from unittest import mock

from tests import common

from gstats import auth, db as gdb, settings

FAST = {"n": 2 ** 10, "r": 8, "p": 1}
PW = "correct horse battery"
SALT = "salt-for-auth-tests"


class Clock:
    def __init__(self, t):
        self.t = t

    def __call__(self):
        return self.t


class AuthBase(unittest.TestCase):
    params = FAST

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        os.environ["GRIN_STATS_IP_SALT"] = SALT
        self._saved = (auth.SCRYPT, auth.clock)
        auth.SCRYPT = dict(self.params)
        self.clock = Clock(common.T_NOW)
        auth.clock = self.clock
        self.conn = gdb.connect()
        self.user, _ = auth.set_password(self.conn, "admin", PW)

    def tearDown(self):
        auth.SCRYPT, auth.clock = self._saved
        self.conn.close()
        self.sb.close()

    def login(self, user="admin", pw=PW, code="", ip="198.51.100.7"):
        return auth.login(self.conn, user, pw, code, ip)

    def fail(self, **kw):
        with self.assertRaises(auth.AuthError) as cm:
            self.login(**kw)
        return cm.exception


class PasswordTest(AuthBase):

    def test_hash_format_and_verify(self):
        h = auth.hash_password("pw-1234567890")
        self.assertTrue(h.startswith("scrypt$1024$8$1$"))
        self.assertTrue(auth.verify_password("pw-1234567890", h))
        self.assertFalse(auth.verify_password("pw-1234567891", h))
        self.assertNotEqual(h, auth.hash_password("pw-1234567890"))  # per-hash salt

    def test_missing_or_malformed_hash_is_false(self):
        self.assertFalse(auth.verify_password("x", None))
        self.assertFalse(auth.verify_password("x", "garbage"))

    def test_production_cost_is_strong(self):
        self.assertGreaterEqual(self._saved[0]["n"], 2 ** 15)


class LockoutTest(AuthBase):

    def test_five_failures_lock_the_pair(self):
        for _ in range(auth.LOCK_FAILS):
            self.assertEqual(self.fail(pw="wrong").status, 401)
        e = self.fail()  # right password, still locked
        self.assertEqual(e.status, 429)
        self.assertEqual(e.message, auth.MSG_LOCKED)
        self.assertTrue(self.login(ip="203.0.113.5"))  # another source is not locked
        self.clock.t += auth.LOCK_SECONDS
        self.assertEqual(self.login()["username"], "admin")

    def test_locked_pair_runs_no_scrypt(self):
        for _ in range(auth.LOCK_FAILS):
            self.fail(pw="wrong")
        with mock.patch.object(auth.hashlib, "scrypt") as s:
            self.assertEqual(self.fail().status, 429)
            s.assert_not_called()

    def test_unknown_usernames_count_for_the_pair(self):
        for _ in range(auth.LOCK_FAILS):
            self.fail(user="nobody")
        self.assertEqual(self.fail(user="nobody").status, 429)

    def test_failures_outside_window_do_not_add_up(self):
        for _ in range(auth.LOCK_FAILS - 1):
            self.fail(pw="wrong")
        self.clock.t += auth.LOCK_WINDOW
        self.fail(pw="wrong")
        self.assertEqual(self.login()["username"], "admin")

    def test_success_clears_the_pair(self):
        for _ in range(auth.LOCK_FAILS - 1):
            self.fail(pw="wrong")
        self.login()
        for _ in range(auth.LOCK_FAILS - 1):
            self.fail(pw="wrong")
        self.assertEqual(self.login()["username"], "admin")

    def test_every_attempt_is_logged_with_hash_only(self):
        self.fail(pw="wrong")
        self.fail(user="nobody")
        self.login()
        rows = self.conn.execute("SELECT username, ip_hash, ok, reason FROM adm_login_log"
                                 " ORDER BY id").fetchall()
        self.assertEqual([(r["ok"], r["reason"]) for r in rows],
                         [(0, "bad_password"), (0, "unknown_user"), (1, "ok")])
        for r in rows:
            self.assertEqual(len(r["ip_hash"]), 32)
            self.assertNotIn("198.51", r["ip_hash"])


class SameAnswerTest(AuthBase):

    def test_unknown_user_and_bad_password_same_text(self):
        a, b = self.fail(user="nobody"), self.fail(pw="wrong", ip="203.0.113.9")
        self.assertEqual((a.status, a.message, a.extra), (b.status, b.message, b.extra))
        self.assertEqual(a.message, auth.MSG_BAD)

    def test_disabled_user_same_text(self):
        self.conn.execute("UPDATE adm_user SET disabled = 1")
        self.assertEqual(self.fail().message, auth.MSG_BAD)


class TimingTest(AuthBase):
    params = {"n": 2 ** 13, "r": 8, "p": 1}

    def _time(self, **kw):
        t0 = time.perf_counter()
        self.fail(**kw)
        return time.perf_counter() - t0

    def test_unknown_user_costs_like_wrong_password(self):
        self._time(user="warmup", ip="192.0.2.250")  # builds the dummy hash once
        unknown, wrong = [], []
        for i in range(6):
            unknown.append(self._time(user=f"nobody{i}", ip=f"192.0.2.{i}"))
            wrong.append(self._time(pw="wrong", ip=f"192.0.2.{100 + i}"))
        ratio = statistics.median(unknown) / statistics.median(wrong)
        self.assertGreater(ratio, 0.5, (unknown, wrong))
        self.assertLess(ratio, 2.0, (unknown, wrong))


class BrakeTest(AuthBase):

    def _spray(self, n):
        for i in range(n):
            self.fail(user=f"u{i}", ip=f"10.0.{i // 250}.{i % 250}")

    def test_brake_trips_above_threshold_and_spaces_logins(self):
        self._spray(auth.BRAKE_FAILS)
        self.assertEqual(auth.brake_until(self.conn, self.clock.t), 0)
        self._spray(1)
        self.assertGreater(auth.brake_until(self.conn, self.clock.t), self.clock.t)
        self.assertEqual(self.login(ip="203.0.113.1")["username"], "admin")  # takes the slot
        e = self.fail(ip="203.0.113.2")
        self.assertEqual((e.status, e.message), (429, auth.MSG_BRAKE))
        self.clock.t += auth.BRAKE_SPACING
        self.assertEqual(self.login(ip="203.0.113.2")["username"], "admin")

    def test_braked_attempts_are_logged_but_not_counted(self):
        self._spray(auth.BRAKE_FAILS + 1)
        self.login(ip="203.0.113.1")
        for _ in range(5):
            self.fail(ip="203.0.113.3")
        n = self.conn.execute("SELECT COUNT(*) FROM adm_login_log WHERE reason = 'braked'"
                              ).fetchone()[0]
        self.assertEqual(n, 5)

    def test_brake_ends(self):
        self._spray(auth.BRAKE_FAILS + 1)
        self.clock.t += auth.BRAKE_SECONDS
        self.login(ip="203.0.113.1")
        self.login(ip="203.0.113.2")

    def test_unlock_all_releases_brake(self):
        self._spray(auth.BRAKE_FAILS + 1)
        auth.unlock(self.conn, None)
        self.login(ip="203.0.113.1")
        self.login(ip="203.0.113.2")


class TotpTest(AuthBase):
    SECRET = base64.b32encode(b"12345678901234567890").decode()

    def setUp(self):
        super().setUp()
        auth.set_totp(self.conn, self.user["id"], self.SECRET)
        self.step = self.clock.t // auth.TOTP_STEP

    def code(self, offset):
        return auth.totp_code(self.SECRET, self.step + offset)

    def test_rfc6238_vector(self):
        self.assertEqual(auth.totp_code(self.SECRET, 59 // 30), "287082")
        self.assertEqual(auth.totp_code(self.SECRET, 1111111109 // 30), "081804")

    def test_window_is_plus_minus_one_step(self):
        self.assertEqual(self.fail(code=self.code(-2)).message, auth.MSG_BAD)
        self.assertEqual(self.fail(code=self.code(2), ip="203.0.113.4").message, auth.MSG_BAD)
        self.assertTrue(self.login(code=self.code(-1)))

    def test_code_is_single_use(self):
        c = self.code(0)
        self.login(code=c)
        e = self.fail(code=c, ip="203.0.113.6")
        self.assertEqual(e.message, auth.MSG_BAD)
        reason = self.conn.execute("SELECT reason FROM adm_login_log ORDER BY id DESC LIMIT 1"
                                   ).fetchone()[0]
        self.assertEqual(reason, "totp_replay")
        self.assertTrue(self.fail(code=self.code(-1), ip="203.0.113.7"))  # older step too
        self.login(code=self.code(1))

    def test_missing_code_is_the_same_failure(self):
        self.assertEqual(self.fail(code="").message, auth.MSG_BAD)

    def test_require_totp_refuses_unenrolled(self):
        auth.set_totp(self.conn, self.user["id"], None)
        settings.set_value(self.conn, "admin_require_totp", "1", "test")
        self.assertEqual(self.fail().message, auth.MSG_BAD)

    def test_uri(self):
        uri = auth.totp_uri("admin", self.SECRET)
        self.assertTrue(uri.startswith("otpauth://totp/"))
        self.assertIn("secret=" + self.SECRET, uri)
        self.assertIn("period=30", uri)


class SessionTest(AuthBase):

    def new(self):
        token, _csrf = auth.create_session(self.conn, self.user["id"], "198.51.100.7")
        return token

    def load(self, token):
        return auth.load_session(self.conn, token)

    def test_only_hash_stored(self):
        token = self.new()
        row = self.conn.execute("SELECT id_hash FROM adm_session").fetchone()
        self.assertEqual(row[0], auth.token_hash(token))
        self.assertNotEqual(row[0], token)

    def test_idle_timeout_default_30_min(self):
        token = self.new()
        self.clock.t += 30 * 60
        self.assertIsNotNone(self.load(token)[0])
        self.clock.t += 1
        self.assertEqual(self.load(token), (None, "idle"))
        self.assertEqual(self.load(token), (None, "missing"))  # row deleted

    def test_touch_extends_and_load_does_not(self):
        token = self.new()
        self.clock.t += 20 * 60
        sess, _ = self.load(token)
        auth.touch(self.conn, sess)
        self.clock.t += 25 * 60
        self.assertIsNotNone(self.load(token)[0])  # 45 min after login, 25 after touch
        self.clock.t += 6 * 60
        self.assertEqual(self.load(token)[1], "idle")  # loads alone never extended it

    def test_cap_24h_even_when_active(self):
        token = self.new()
        for _ in range(int(auth.SESSION_MAX_AGE / 1200) - 1):
            self.clock.t += 1200
            sess, why = self.load(token)
            self.assertIsNotNone(sess, why)
            auth.touch(self.conn, sess)
        self.clock.t = common.T_NOW + auth.SESSION_MAX_AGE
        self.assertEqual(self.load(token)[1], "expired")

    def test_idle_setting_clamped(self):
        settings.set_value(self.conn, "admin_idle_minutes", "99999", "test")
        self.assertEqual(auth.idle_seconds(self.conn), auth.IDLE_MAX_MIN * 60)
        settings.set_value(self.conn, "admin_idle_minutes", "0", "test")
        self.assertEqual(auth.idle_seconds(self.conn), auth.IDLE_MIN_MIN * 60)
        settings.set_value(self.conn, "admin_idle_minutes", "junk", "test")
        self.assertEqual(auth.idle_seconds(self.conn), auth.IDLE_DEFAULT_MIN * 60)

    def test_rotation_deletes_the_old_session(self):
        old = self.new()
        new, _ = auth.create_session(self.conn, self.user["id"], "x", replace_token=old)
        self.assertNotEqual(old, new)
        self.assertIsNone(self.load(old)[0])
        self.assertIsNotNone(self.load(new)[0])

    def test_password_change_revokes(self):
        token = self.new()
        auth.set_password(self.conn, "admin", "another long password")
        self.assertIsNone(self.load(token)[0])

    def test_stepup_required_then_expires(self):
        sess, _ = self.load(self.new())
        self.assertFalse(auth.stepup_fresh(sess))
        with self.assertRaises(auth.AuthError) as cm:
            auth.stepup(self.conn, sess, "wrong", "", "198.51.100.7")
        self.assertEqual(cm.exception.status, 401)
        auth.stepup(self.conn, sess, PW, "", "198.51.100.7")
        self.assertTrue(auth.stepup_fresh(sess))
        self.clock.t += auth.STEPUP_SECONDS
        self.assertFalse(auth.stepup_fresh(sess))

    def test_stepup_shares_the_lockout(self):
        sess, _ = self.load(self.new())
        for _ in range(auth.LOCK_FAILS):
            with self.assertRaises(auth.AuthError):
                auth.stepup(self.conn, sess, "wrong", "", "198.51.100.7")
        with self.assertRaises(auth.AuthError) as cm:
            auth.stepup(self.conn, sess, PW, "", "198.51.100.7")
        self.assertEqual(cm.exception.status, 429)


class ConcurrencyTest(AuthBase):
    """Parallel attempts: the pair count is taken before the password check, and
    only SCRYPT_SLOTS checks run at once."""

    def test_parallel_burst_gets_only_lock_fails_checks(self):
        auth.scrypt_slots, saved = threading.BoundedSemaphore(50), auth.scrypt_slots
        real = auth.verify_password
        gate = threading.Barrier(20)

        def slow(pw, stored):
            time.sleep(0.2)  # every thread is inside its check at the same time
            return real(pw, stored)

        statuses = []

        def attempt():
            conn = gdb.connect()
            try:
                gate.wait()
                auth.login(conn, "admin", "wrong", "", "198.51.100.7")
            except auth.AuthError as e:
                statuses.append(e.status)
            finally:
                conn.close()

        try:
            with mock.patch.object(auth, "verify_password", side_effect=slow):
                threads = [threading.Thread(target=attempt) for _ in range(20)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(30)
        finally:
            auth.scrypt_slots = saved
        self.assertEqual(statuses.count(401), auth.LOCK_FAILS)
        self.assertEqual(statuses.count(429), 20 - auth.LOCK_FAILS)
        checked = self.conn.execute("SELECT COUNT(*) FROM adm_login_log"
                                    " WHERE reason = 'bad_password'").fetchone()[0]
        self.assertEqual(checked, auth.LOCK_FAILS)

    def test_no_free_slot_is_refused_without_scrypt(self):
        held = [auth.scrypt_slots.acquire(timeout=1) for _ in range(auth.SCRYPT_SLOTS)]
        self.assertTrue(all(held))
        try:
            with mock.patch.object(auth, "SCRYPT_WAIT", 0.05),                     mock.patch.object(auth.hashlib, "scrypt") as s:
                e = self.fail()
                s.assert_not_called()
        finally:
            for _ in held:
                auth.scrypt_slots.release()
        self.assertEqual((e.status, e.message), (429, auth.MSG_BRAKE))
        row = self.conn.execute("SELECT reason FROM adm_login_log").fetchone()
        self.assertEqual(row["reason"], "busy")
        self.assertEqual(auth.pair_locked(self.conn, "admin",
                                          auth.source_hash("198.51.100.7"), self.clock.t), 0)
        self.assertEqual(self.login()["username"], "admin")  # slots free again

    def test_successful_stepups_never_lock(self):
        token, _ = auth.create_session(self.conn, self.user["id"], "198.51.100.7")
        sess, _ = auth.load_session(self.conn, token)
        for _ in range(auth.LOCK_FAILS + 2):
            auth.stepup(self.conn, sess, PW, "", "198.51.100.7")
        self.assertEqual(self.login()["username"], "admin")

    def test_unlock_keeps_a_disabled_account_disabled(self):
        self.conn.execute("UPDATE adm_user SET disabled = 1")
        auth.unlock(self.conn, "admin")
        self.assertEqual(auth.get_user(self.conn, "admin")["disabled"], 1)


class GateTest(AuthBase):

    def test_empty_list_is_off(self):
        self.assertTrue(auth.ip_allowed(self.conn, "198.51.100.7"))

    def test_list_admits_only_members(self):
        settings.set_value(self.conn, "admin_allow_cidrs", "10.0.0.0/8, 2001:db8::/32", "t")
        self.assertTrue(auth.ip_allowed(self.conn, "10.9.8.7"))
        self.assertTrue(auth.ip_allowed(self.conn, "2001:db8::1"))
        self.assertTrue(auth.ip_allowed(self.conn, "::ffff:10.1.1.1"))
        self.assertFalse(auth.ip_allowed(self.conn, "198.51.100.7"))
        self.assertFalse(auth.ip_allowed(self.conn, ""))
        self.assertFalse(auth.ip_allowed(self.conn, "not-an-ip"))

    def test_list_with_no_valid_entry_fails_closed(self):
        settings.set_value(self.conn, "admin_allow_cidrs", "nonsense", "t")
        self.assertFalse(auth.ip_allowed(self.conn, "10.0.0.1"))


if __name__ == "__main__":
    unittest.main()
