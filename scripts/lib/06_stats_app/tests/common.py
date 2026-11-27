"""Shared test harness: fixture copies, environment, and network stubs.

Every network call the checker makes is replaced by a deterministic stub and
time.time() is frozen, so a checker run over the fixtures always produces the
same ecosystem.json. Run from the repo root:

    python -I -B -m unittest discover -s scripts/lib/06_stats_app/tests -t scripts/lib/06_stats_app
"""

import contextlib
import importlib.util
import json
import os
import shutil
import socket
import sys
import tempfile
from unittest import mock

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
PKG_ROOT  = os.path.dirname(TESTS_DIR)
LIB_DIR   = os.path.dirname(PKG_ROOT)
FIXTURES  = os.path.join(TESTS_DIR, "fixtures")

if PKG_ROOT not in sys.path:
    sys.path.insert(0, PKG_ROOT)

T_NOW = 1795000000  # frozen "now"; every fixture date is relative to it
DAY   = 86400

SIDECARS = ("06_ecosystem_sites.json", "06_ecosystem_dev.json", "06_dns_seeds.json",
            "06_external_nodes.json", "06_domains_exceptions.json")
LEGACY   = ("community_nodes.json", "ecosystem_hidden.json")

ENV_KEYS = ("GRIN_WWW_DATA", "GRIN_DB_PATH", "GRIN_COMMUNITY_NODES", "GRIN_ECOSYSTEM_HIDDEN",
            "GRIN_SHIPPED_DIR", "GRIN_STATS_LIB", "GRIN_DROP_URL", "GRIN_WASM_URL",
            "GRIN_WOOCOMMERCE_URL", "GITHUB_TOKEN", "GRIN_STATS_IP_SALT",
            "GRIN_SUBMIT_TOKEN", "GRIN_SUBMIT_PORT", "GRIN_EXTERNAL_NODES", "STATS_DOMAIN",
            "GRIN_ADMIN_WWW", "GRIN_ADMIN_BIND", "GRIN_ADMIN_PORT", "SUDO_USER")


class Sandbox:
    """A temp tree: bin/ (checker + sidecars), data/ (stats.db + legacy JSON),
    www/ (ecosystem.json). Sets the environment for it and restores it on exit."""

    def __init__(self, with_legacy=True):
        self.root = tempfile.mkdtemp(prefix="gstats-test-")
        self.bin  = os.path.join(self.root, "bin")
        self.data = os.path.join(self.root, "data")
        self.www  = os.path.join(self.root, "www")
        for d in (self.bin, self.data, self.www):
            os.makedirs(d)
        for name in SIDECARS:
            shutil.copy(os.path.join(FIXTURES, name), self.bin)
        if with_legacy:
            for name in LEGACY:
                shutil.copy(os.path.join(FIXTURES, name), self.data)
        self.db_path = os.path.join(self.data, "stats.db")
        self._saved = {k: os.environ.get(k) for k in ENV_KEYS}

    def env(self):
        for k in ENV_KEYS:
            os.environ.pop(k, None)
        os.environ.update({
            "GRIN_WWW_DATA":         self.www,
            "GRIN_DB_PATH":          self.db_path,
            "GRIN_COMMUNITY_NODES":  os.path.join(self.data, "community_nodes.json"),
            "GRIN_ECOSYSTEM_HIDDEN": os.path.join(self.data, "ecosystem_hidden.json"),
            "GRIN_SHIPPED_DIR":      self.bin,
            "GRIN_STATS_LIB":        PKG_ROOT,
            "GRIN_DROP_URL":         "https://drop.example.org",
        })
        return self

    def path(self, *parts):
        return os.path.join(self.root, *parts)

    def close(self):
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.root, ignore_errors=True)


_n_loaded = 0


def load_script(src_path, dest_dir, dest_name):
    """Copy a script into dest_dir and import it under a unique module name.
    Module-level config is read at import, so call after Sandbox.env()."""
    global _n_loaded
    _n_loaded += 1
    dest = os.path.join(dest_dir, dest_name)
    shutil.copy(src_path, dest)
    name = f"_gstats_test_mod_{_n_loaded}"
    spec = importlib.util.spec_from_file_location(name, dest)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# ── Network stubs ─────────────────────────────────────────────────────────────

def _host(url):
    from urllib.parse import urlparse
    return (urlparse(url).hostname or "").lower()


def stub_http_check(url, timeout=8):
    h = _host(url)
    if h == "down.example.org":
        return False, 503, 120
    if h == "dying.example.net":
        return False, None, 8000
    if h == "comm2.example.net":
        return True, 200, 40
    return True, 200, 42


def stub_http_check_tor(url, timeout=30):
    if _host(url) == "xyz.onion":
        return False, None, 30000
    return True, 200, 900


def stub_tip_tor(base_url, timeout=30):
    return 2900001


def stub_github(url):
    return True, 200, 100, {"git_tag": "v5.4.0", "git_date": "2025-01-01", "git_kind": "release"}


def stub_gitea(url):
    return True, 200, 150, {"git_tag": "abc1234", "git_date": "2025-02-02", "git_kind": "commit"}


def stub_stock(url):
    if _host(url) == "shop.example.com":
        return True, 200, 60, {"in_stock": False}
    return True, 200, 61, {"in_stock": None}


def stub_tcp_ok(ip, port, timeout=5):
    return ip.endswith(".1")


def stub_rdap(registrable):
    table = {
        "example.live": (T_NOW + 400 * DAY, T_NOW - 3000 * DAY, None),
        "example.org":  (T_NOW + 100 * DAY, None, None),
        "github.com":   (T_NOW + 1000 * DAY, T_NOW - 6000 * DAY, None),
        "example.io":   (T_NOW + 20 * DAY, T_NOW - 200 * DAY, None),
    }
    return table.get(registrable, (None, None, "RDAP HTTP 404"))


def stub_whois(registrable):
    return None, "whois binary not found (apt install whois)"


_ADDRS = {
    "seed1.example.live": ["10.0.0.1", "10.0.0.2"],
    "seed2.example.mw":   ["10.0.1.1"],
}


def stub_getaddrinfo(host, port, family=0, *args, **kwargs):
    ips = _ADDRS.get(host)
    if not ips:
        raise socket.gaierror("stub: no such host")
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)) for ip in ips]


class _FakeResp:
    def __init__(self, body):
        self._body = body
        self.status = 200

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def stub_urlopen(req, timeout=None, *a, **kw):
    url = req.full_url if hasattr(req, "full_url") else str(req)
    height = 2900000 + len(_host(url))
    return _FakeResp(json.dumps({"result": {"Ok": {"height": height}}}).encode())


def stub_module(mod, http_check=None):
    """Replace a checker module's own network functions with the stubs above
    (the original checker from git kept them in the module)."""
    mod._http_check            = http_check or stub_http_check
    mod._http_check_tor        = stub_http_check_tor
    mod._fetch_tip_height_tor  = stub_tip_tor
    mod._check_github          = stub_github
    mod._check_gitea           = stub_gitea
    mod._check_stock           = stub_stock
    mod._tcp_ok                = stub_tcp_ok
    mod._fetch_rdap_expiry     = stub_rdap
    mod._fetch_whois_expiry_raw = stub_whois


def stub_tip(url, guarded=False, timeout=6):
    return 2900000 + len(_host(url))


@contextlib.contextmanager
def stubbed_checks(http_check=None):
    """The same stubs for the gstats.checks modules the current checker and the
    admin re-check call. A site probe answers like stub_http_check, with no
    title, no parking markers and no certificate."""
    from gstats.checks import domain, http, node
    probe = http_check or stub_http_check

    def site_probe(url, timeout=8):
        ok, code, ms = probe(url, timeout)
        return {"ok": ok, "status_code": code, "response_ms": ms, "final_url": url,
                "title": None, "parked": None}

    def health(url, timeout=8, guarded=False):
        return probe(url, timeout)

    def health_tor(url, timeout=30, guarded=False):
        return stub_http_check_tor(url, timeout)

    def tip_tor(url, timeout=30, guarded=False):
        return stub_tip_tor(url, timeout)

    with mock.patch.object(http, "site_probe", site_probe),          mock.patch.object(http, "cert_issuer", lambda host, port=443, timeout=6: None),          mock.patch.object(http, "check_github", stub_github),          mock.patch.object(http, "check_gitea", stub_gitea),          mock.patch.object(http, "check_stock", stub_stock),          mock.patch.object(node, "health", health),          mock.patch.object(node, "health_tor", health_tor),          mock.patch.object(node, "tip_height", stub_tip),          mock.patch.object(node, "tip_height_tor", tip_tor),          mock.patch.object(domain, "fetch_rdap_expiry", stub_rdap),          mock.patch.object(domain, "fetch_whois_expiry_raw", stub_whois):
        yield


@contextlib.contextmanager
def frozen_world():
    """Freeze time and stub the process-wide network entry points."""
    with mock.patch("time.time", return_value=float(T_NOW)), \
         mock.patch("time.sleep", return_value=None), \
         mock.patch("socket.getaddrinfo", side_effect=stub_getaddrinfo), \
         mock.patch("urllib.request.urlopen", side_effect=stub_urlopen), \
         contextlib.redirect_stdout(open(os.devnull, "w", encoding="utf-8")) as out, \
         contextlib.redirect_stderr(open(os.devnull, "w", encoding="utf-8")) as err:
        try:
            yield
        finally:
            out.close()
            err.close()


def run_checker(src_path, sandbox, http_check=None):
    """Run cmd_update of the checker at src_path inside sandbox; return the
    parsed ecosystem.json with key order kept (object_pairs_hook)."""
    sandbox.env()
    with frozen_world(), stubbed_checks(http_check):
        mod = load_script(src_path, sandbox.bin, "grin-ecosystem-checker.py")
        stub_module(mod, http_check)
        mod.cmd_update()
    with open(os.path.join(sandbox.www, "ecosystem.json"), encoding="utf-8") as f:
        return json.load(f, object_pairs_hook=Ordered)


class Ordered(list):
    """A JSON object as an ordered list of (key, value) pairs, so comparisons see
    key order as well as content."""

    def __init__(self, pairs):
        super().__init__(pairs)

    def get(self, key, default=None):
        for k, v in self:
            if k == key:
                return v
        return default


def canonical(doc):
    """Order-stable form of an ecosystem.json document. Community nodes sit after
    the curated ones in each network, and the original checker appended them in
    thread-completion order, so that tail is sorted by host before comparing."""
    ext = doc.get("external_nodes")
    for net, nodes in ext:
        curated = [n for n in nodes if not n.get("community")]
        comm = sorted((n for n in nodes if n.get("community")), key=lambda n: n.get("host"))
        nodes[:] = curated + comm
    return doc


def to_plain(obj):
    if isinstance(obj, Ordered):
        return {k: to_plain(v) for k, v in obj}
    if isinstance(obj, list):
        return [to_plain(v) for v in obj]
    return obj


def diff_apart_from_added(before, after, path="$"):
    """List of differences where `after` is not `before` plus added fields.
    Objects: every key of `before` must be in `after`, with an equal value, and
    those keys keep their relative order. Arrays: same length, item by item."""
    problems = []
    if isinstance(before, Ordered):
        if not isinstance(after, Ordered):
            return [f"{path}: object became {type(after).__name__}"]
        after_keys = [k for k, _ in after]
        kept = [k for k in after_keys if k in {k2 for k2, _ in before}]
        if kept != [k for k, _ in before]:
            problems.append(f"{path}: key order/presence {[k for k, _ in before]} → {kept}")
        for k, v in before:
            if k in after_keys:
                problems += diff_apart_from_added(v, after.get(k), f"{path}.{k}")
        return problems
    if isinstance(before, list):
        if not isinstance(after, list) or len(after) != len(before):
            return [f"{path}: array length {len(before)} → "
                    f"{len(after) if isinstance(after, list) else type(after).__name__}"]
        for i, (b, a) in enumerate(zip(before, after)):
            problems += diff_apart_from_added(b, a, f"{path}[{i}]")
        return problems
    if before != after or type(before) is not type(after):
        problems.append(f"{path}: {before!r} → {after!r}")
    return problems
