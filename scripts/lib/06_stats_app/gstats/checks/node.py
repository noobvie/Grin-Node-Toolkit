"""Wallet-API nodes: reachability, Foreign API tip height, and how far each
node is behind the rest.

A community node is run by whoever submitted it, so with `guarded=True` (every
submitted node) a probe follows the add-node rules: the host must resolve only
to public addresses, a redirect is never followed (a 3xx still shows the server
answered), and at most PUBLIC_READ_MAX bytes of an answer are read. Its tip
height is kept only as a plain non-negative integer: anything else would reach
the public page.

Sync: each node's lag is measured against the network tip, the highest height
that a second healthy node backs up (within LAG_DOWN blocks). One node claiming
a far higher tip, as an unverified submission could, then cannot make every
other node look stuck. Curated and verified nodes set the tip when any of them
is healthy; unverified ones are only measured. When no height is backed by a
second node the tip is unknown and no node gets a sync label.
"""

import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from . import NO_REDIRECT_OPENER, PUBLIC_READ_MAX, TOR_PROXY, USER_AGENT, non_public_address

LAG_AMBER = 10  # more blocks behind than this: shown amber
LAG_DOWN = 60   # more than this: the node is treated as down

_RPC_TIP = json.dumps({"jsonrpc": "2.0", "method": "get_tip", "params": [], "id": 1}).encode()


def _ms(t0):
    return int((time.monotonic() - t0) * 1000)


def height_or_none(tip):
    """The `height` of a get_tip answer when it is a plain non-negative integer.
    A community node is run by whoever submitted it, so its answer is untrusted:
    anything else (text, a list, a bool) would reach the public page."""
    height = tip.get("height") if isinstance(tip, dict) else None
    if isinstance(height, int) and not isinstance(height, bool) and height >= 0:
        return height
    return None


def _guard(url):
    parsed = urllib.parse.urlparse(url)
    return non_public_address(parsed.hostname or "", parsed.port or 443)


def health(url, timeout=8, guarded=False):
    """(ok, status_code, response_ms). Any answer below 500 counts as up."""
    t0 = time.monotonic()
    if guarded and _guard(url):
        return False, None, _ms(t0)
    opener = NO_REDIRECT_OPENER if guarded else urllib.request.build_opener()
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with opener.open(req, timeout=timeout) as resp:
            return True, resp.status, _ms(t0)
    except urllib.error.HTTPError as e:
        e.close()  # an error answer still holds the connection
        return e.code < 500, e.code, _ms(t0)
    except Exception:
        return False, None, _ms(t0)


def _tip_from(data, rpc_url):
    result = data.get("result", {}) if isinstance(data, dict) else None
    if isinstance(result, dict) and "Ok" in result:
        return height_or_none(result["Ok"])
    print(f"[WARN] tip height unexpected response from {rpc_url}: {str(data)[:120]}", file=sys.stderr)
    return None


def tip_height(url, guarded=False, timeout=6):
    """JSON-RPC get_tip on /v2/foreign. Returns int or None."""
    rpc_url = url.rstrip("/") + "/v2/foreign"
    if guarded and _guard(url):
        return None
    opener = NO_REDIRECT_OPENER if guarded else urllib.request.build_opener()
    try:
        req = urllib.request.Request(rpc_url, data=_RPC_TIP, headers={
            "Content-Type": "application/json", "User-Agent": USER_AGENT})
        with opener.open(req, timeout=timeout) as resp:
            body = resp.read(PUBLIC_READ_MAX) if guarded else resp.read()
        return _tip_from(json.loads(body), rpc_url)
    except urllib.error.HTTPError as e:
        e.close()
        print(f"[WARN] tip height HTTP {e.code} from {rpc_url} (node may require auth)", file=sys.stderr)
        return None
    except Exception as e:
        print(f"[WARN] tip height fetch failed for {rpc_url}: {e}", file=sys.stderr)
        return None


def _tor_requests():
    try:
        import requests
    except ImportError:
        return None
    return requests


def health_tor(url, timeout=30, guarded=False):
    """Reachability through the local Tor SOCKS5 proxy: (ok, status_code, ms)."""
    req = _tor_requests()
    if req is None:
        print("[WARN] tor check skipped — python3-requests not installed", file=sys.stderr)
        return False, None, 0
    t0 = time.monotonic()
    try:
        r = req.get(url, proxies={"http": TOR_PROXY, "https": TOR_PROXY}, timeout=timeout,
                    allow_redirects=not guarded, stream=True,
                    headers={"User-Agent": USER_AGENT})
        r.close()
        return r.status_code < 500, r.status_code, _ms(t0)
    except Exception as e:
        print(f"[WARN] tor check failed for {url}: {e}", file=sys.stderr)
        return False, None, _ms(t0)


def tip_height_tor(url, timeout=30, guarded=False):
    """get_tip through the local Tor SOCKS5 proxy. Returns int or None."""
    req = _tor_requests()
    if req is None:
        return None
    rpc_url = url.rstrip("/") + "/v2/foreign"
    try:
        r = req.post(rpc_url, data=_RPC_TIP, proxies={"http": TOR_PROXY, "https": TOR_PROXY},
                     timeout=timeout, allow_redirects=not guarded, stream=True,
                     headers={"Content-Type": "application/json", "User-Agent": USER_AGENT})
        body = r.raw.read(PUBLIC_READ_MAX, decode_content=True)
        r.close()
        return _tip_from(json.loads(body), rpc_url)
    except Exception as e:
        print(f"[WARN] tor tip height failed for {rpc_url}: {e}", file=sys.stderr)
        return None


# ── Sync (no network) ─────────────────────────────────────────────────────────

def _height(row):
    h = row.get("tip_height")
    if row.get("ok") and isinstance(h, int) and not isinstance(h, bool) and h >= 0:
        return h
    return None


def network_tip(rows):
    """The reference tip for one network's node rows, or None (see module doc)."""
    healthy = [(r, _height(r)) for r in rows if _height(r) is not None]
    if not healthy:
        return None
    trusted = [h for r, h in healthy if not r.get("community") or r.get("verified") is True]
    pool = sorted(trusted or [h for _r, h in healthy], reverse=True)
    heights = [h for _r, h in healthy]
    for h in pool:
        if sum(1 for other in heights if h - LAG_DOWN <= other <= h) >= 2:
            return h
    # Nothing is backed by a second node: no tip is known. Taking the highest
    # claim anyway would let one lying node mark every other one stuck, and a
    # lone node measured against itself would read "synced" while others are
    # far ahead.
    return None


def annotate_sync(rows):
    """Add `blocks_behind` (int, None when unknown) and `sync` ('synced' |
    'behind' | 'stuck' | None) to each row of one network. More than LAG_AMBER
    behind is 'behind' (amber), more than LAG_DOWN is 'stuck' (shown as down)."""
    tip = network_tip(rows)
    for r in rows:
        h = _height(r)
        if tip is None or h is None:
            r["blocks_behind"], r["sync"] = None, None
            continue
        lag = max(0, tip - h)
        r["blocks_behind"] = lag
        r["sync"] = "stuck" if lag > LAG_DOWN else "behind" if lag > LAG_AMBER else "synced"
    return rows
