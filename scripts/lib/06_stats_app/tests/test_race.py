"""Race tests: community writes made while the checker is probing survive.

The original checker loaded community_nodes.json, probed for up to ~30 s and
then rewrote the whole file, so a submission or removal in that window was lost.
Here the probe stub itself performs the concurrent write through a second
connection, exactly as the submit server would, in the middle of the run.
"""

import os
import threading
import unittest

from tests import common

from gstats import community, db as gdb

CHECKER = os.path.join(common.LIB_DIR, "06_ecosystem_checker.py")


def _rows(db_path):
    conn = gdb.connect(db_path)
    try:
        return {r["url"]: dict(r) for r in conn.execute("SELECT * FROM eco_community_node")}
    finally:
        conn.close()


class CheckerRaceTest(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox()

    def tearDown(self):
        self.sb.close()

    def _run_with_concurrent_write(self, write):
        done = []

        def probe(url, timeout=8):
            if not done and "comm1.example.net" in url:
                done.append(True)
                conn = gdb.connect(self.sb.db_path)
                try:
                    write(conn)
                finally:
                    conn.close()
            return common.stub_http_check(url, timeout)

        doc = common.run_checker(CHECKER, self.sb, http_check=probe)
        self.assertTrue(done, "the concurrent write never ran")
        return doc

    def test_submission_during_run_survives(self):
        def write(conn):
            self.assertEqual(community.add_submission(
                conn, "https://late.example.net", "mainnet", set(), 50, now=common.T_NOW), "ok")

        self._run_with_concurrent_write(write)
        rows = _rows(self.sb.db_path)
        self.assertIn("https://late.example.net", rows)
        late = rows["https://late.example.net"]
        self.assertEqual(late["fail_count"], 0)
        self.assertIsNone(late["last_check_ts"])  # not probed this run, checked next hour
        # The checker's own results still landed for the rows it probed.
        self.assertEqual(rows["https://comm2.example.net/"]["fail_count"], 0)
        self.assertEqual(rows["http://xyz.onion"]["fail_count"], 1)

    def test_removal_during_run_stays_removed(self):
        def write(conn):
            self.assertEqual(community.remove_by_url(conn, "https://comm2.example.net", "test"), 1)
            self.assertEqual(community.remove_by_url(conn, "http://xyz.onion", "test"), 1)

        self._run_with_concurrent_write(write)
        rows = _rows(self.sb.db_path)
        # comm2 passed its probe and xyz.onion failed it; neither write-back may
        # bring the row back.
        self.assertNotIn("https://comm2.example.net/", rows)
        self.assertNotIn("http://xyz.onion", rows)
        self.assertIn("https://comm1.example.net", rows)

    def test_verify_during_run_is_kept(self):
        def write(conn):
            conn.execute("UPDATE eco_community_node SET verified = 1 WHERE url = ?",
                         ("https://tcomm.example.net",))

        self._run_with_concurrent_write(write)
        self.assertEqual(_rows(self.sb.db_path)["https://tcomm.example.net"]["verified"], 1)


class SubmissionConcurrencyTest(unittest.TestCase):

    def setUp(self):
        self.sb = common.Sandbox(with_legacy=False).env()
        gdb.connect().close()

    def tearDown(self):
        self.sb.close()

    def _hammer(self, urls):
        results = []
        lock = threading.Lock()
        start = threading.Barrier(len(urls))

        def worker(u):
            conn = gdb.connect()
            try:
                start.wait()
                r = community.add_submission(conn, u, "mainnet", set(), 5)
            finally:
                conn.close()
            with lock:
                results.append(r)

        threads = [threading.Thread(target=worker, args=(u,)) for u in urls]
        for t in threads:
            t.start()
        for t in threads:
            t.join(60)
        return results

    def test_same_host_submitted_concurrently_is_listed_once(self):
        urls = ["https://same.example.net", "https://SAME.example.net/",
                "https://same.example.net/"] * 3
        results = self._hammer(urls)
        self.assertEqual(results.count("ok"), 1)
        self.assertEqual(results.count("dup_community"), len(urls) - 1)

    def test_cap_holds_under_concurrency(self):
        results = self._hammer([f"https://n{i}.example.net" for i in range(12)])
        self.assertEqual(results.count("ok"), 5)
        self.assertEqual(results.count("full"), 7)

    def test_curated_duplicate_is_refused(self):
        conn = gdb.connect()
        try:
            self.assertEqual(community.add_submission(
                conn, "https://api.example.com", "mainnet", {"api.example.com"}, 50),
                "dup_curated")
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
