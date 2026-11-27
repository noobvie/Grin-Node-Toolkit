"""Domain registration and expiry: RDAP, then the system whois, then the
hand-typed dates in 06_domains_exceptions.json, cached in dns_seed_whois.

Every cached expiry carries its source ('rdap' | 'whois' | 'manual') and, for a
live answer, when the lookup ran (`live_ts`). A hand-typed date only proves what
was true when someone typed it: a manual expiry that has already passed is never
shown as "expired" (manual_fallback drops it, the page shows "—" and a WARN asks
for the file to be updated), and only a live answer that itself reported a past
date may mark a domain expired (expired_live).
"""

import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

RDAP_TTL_HOURS = 24  # re-fetch only when the cached value is older than this
MANUAL_FILE = "06_domains_exceptions.json"
LIVE_SOURCES = ("rdap", "whois")

# TLDs whose registries have their own RDAP servers that rdap.org fails to
# bootstrap correctly. Queried directly when rdap.org returns an error.
# Donuts manages .live/.money/.fail/.stream/.vip and many others.
RDAP_DIRECT = {
    "live":   "https://rdap.donuts.co/rdap",
    "money":  "https://rdap.donuts.co/rdap",
    "fail":   "https://rdap.donuts.co/rdap",
    "stream": "https://rdap.donuts.co/rdap",
    "vip":    "https://rdap.donuts.co/rdap",
}

# The bare "expire:" alternative is the CZ.NIC FRED layout used by the .mw
# registry (whois.nic.mw: "expire:       13.11.2027").
_EXPIRY_RE = re.compile(
    r"(?:registry expiry date|expir(?:y|ation|es?|ed) date"
    r"|paid-till|renewal(?:\s+date)?|valid(?:\s+until)?"
    r"|^\s*expire(?=\s*:))\s*[:\s]\s*(\S+)",
    re.IGNORECASE | re.MULTILINE,
)

_STALE_WARNED = set()


def registrable_domain(host):
    """Strip subdomains — RDAP only holds records for the registrable domain.
    e.g. mainnet-seed.grinnode.live → grinnode.live  |  grincoin.org → grincoin.org"""
    parts = host.split(".")
    return ".".join(parts[-2:]) if len(parts) >= 2 else host


def date_to_ts(s):
    """Convert YYYY-MM-DD string to UTC midnight timestamp."""
    return int(datetime.strptime(s, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp())


def load_manual(directory):
    """{registrable: {registered_ts, expiry_ts}} from 06_domains_exceptions.json."""
    path = os.path.join(directory, MANUAL_FILE)
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
        return {
            domain: {
                "registered_ts": date_to_ts(v["registered"]) if v.get("registered") else None,
                "expiry_ts":     date_to_ts(v["expires"])    if v.get("expires")    else None,
            }
            for domain, v in raw.items()
        }
    except (FileNotFoundError, json.JSONDecodeError, ValueError, KeyError, AttributeError) as e:
        print(f"[WARN] {MANUAL_FILE} load failed: {e} — RDAP fallback disabled", file=sys.stderr)
        return {}


def manual_fallback(manual, reg, now):
    """(expiry_ts, registered_ts) from the manual dates; expiry_ts is None when
    the domain is not listed or its hand-typed expiry is already in the past."""
    fb = manual.get(reg)
    if not fb:
        return None, None
    expiry_ts = fb.get("expiry_ts")
    if expiry_ts is not None and expiry_ts <= now:
        if reg not in _STALE_WARNED:
            _STALE_WARNED.add(reg)
            print(f"[WARN] {MANUAL_FILE}: {reg} expiry "
                  f"{datetime.fromtimestamp(expiry_ts, tz=timezone.utc):%Y-%m-%d} has passed — "
                  f"ignored; check the registry and update the file", file=sys.stderr)
        expiry_ts = None
    return expiry_ts, fb.get("registered_ts")


def format_expiry(expiry_ts, registered_ts, now):
    expiry_str = expiry_days = registered_str = None
    if expiry_ts is not None:
        days = (expiry_ts - now) // 86400
        expiry_str  = datetime.fromtimestamp(expiry_ts,     tz=timezone.utc).strftime("%b %Y")
        expiry_days = int(days)
    if registered_ts is not None:
        registered_str = datetime.fromtimestamp(registered_ts, tz=timezone.utc).strftime("%b %Y")
    return expiry_str, expiry_days, registered_str


def lookup(conn, host, manual, now):
    """The cached expiry of `host` (a seed host or a registrable domain), else
    its manual date: {expiry_ts, registered_ts, source, live_ts}."""
    row = conn.execute(
        "SELECT expiry_ts, registered_ts, source, live_ts FROM dns_seed_whois WHERE host=?",
        (host,)).fetchone()
    out = {"expiry_ts": None, "registered_ts": None, "source": None, "live_ts": None}
    if row:
        out.update(expiry_ts=row[0], registered_ts=row[1], source=row[2], live_ts=row[3])
    # A manual date cached while it was still ahead is kept by refresh() when
    # later lookups fail; once it has passed it is dropped here like any other.
    if out["source"] == "manual" and out["expiry_ts"] is not None and out["expiry_ts"] <= now:
        out.update(expiry_ts=None, source=None)
    if out["expiry_ts"] is None:
        fb_exp, fb_reg = manual_fallback(manual, registrable_domain(host), now)
        out.update(expiry_ts=fb_exp, source="manual" if fb_exp is not None else None,
                   live_ts=None, registered_ts=out["registered_ts"] or fb_reg)
    return out


def expired_live(info):
    """True only when a live lookup itself answered with a date at or before the
    moment it ran. A cached date that has since passed without a fresh answer, or
    any manual date, never counts: neither shows what the registry says now."""
    return (info.get("source") in LIVE_SOURCES and info.get("live_ts") is not None
            and info.get("expiry_ts") is not None and info["expiry_ts"] <= info["live_ts"])


# ── Lookups (network) ─────────────────────────────────────────────────────────

def parse_rdap_date(s):
    """Parse ISO 8601 date from RDAP eventDate. Returns UTC timestamp or None."""
    if not s:
        return None
    try:
        # Normalize timezone suffix and truncate fractional seconds to 6 digits
        # (microseconds) so Python < 3.11 fromisoformat doesn't reject 7+ digit
        # precision returned by some RDAP servers (e.g. ".0000000").
        s = s.strip().replace("Z", "+00:00")
        s = re.sub(r"(\.\d{6})\d+", r"\1", s)
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp())
    except ValueError:
        return None


def parse_whois_date(s):
    """Parse a date string from raw WHOIS output. Returns UTC timestamp or None."""
    s = s.strip().split("T")[0].split(" ")[0]
    for fmt in ("%Y-%m-%d", "%d-%b-%Y", "%Y/%m/%d", "%d.%m.%Y", "%d-%m-%Y"):
        try:
            return int(datetime.strptime(s, fmt).replace(tzinfo=timezone.utc).timestamp())
        except ValueError:
            pass
    return None


def fetch_whois_expiry_raw(registrable):
    """Fallback: run system `whois` binary and parse expiry with a broad regex.
    Used when RDAP is unavailable. Returns (expiry_ts, reason)."""
    try:
        result = subprocess.run(
            ["whois", registrable], capture_output=True, text=True, timeout=20
        )
        for m in _EXPIRY_RE.finditer(result.stdout):
            ts = parse_whois_date(m.group(1))
            if ts:
                return ts, None
        return None, "no expiry pattern matched in whois output"
    except FileNotFoundError:
        return None, "whois binary not found (apt install whois)"
    except subprocess.TimeoutExpired:
        return None, "whois timed out"
    except Exception as exc:
        return None, f"whois error: {exc}"


def parse_rdap_response(data, registrable):
    """Extract (expiry_ts, registered_ts, reason) from a parsed RDAP JSON dict."""
    expiry_ts = registered_ts = None
    for event in data.get("events", []):
        action = event.get("eventAction", "").lower()
        ts = parse_rdap_date(event.get("eventDate", ""))
        # RFC 7483 uses "expiration"; some registrars (e.g. Donuts) use "expiry"
        if action in ("expiration", "expiry"):
            if ts is not None and (expiry_ts is None or ts > expiry_ts):
                expiry_ts = ts
        elif action == "registration":
            if ts is not None and (registered_ts is None or ts < registered_ts):
                registered_ts = ts
    if expiry_ts is None:
        return None, registered_ts, "RDAP returned no expiration event"
    return expiry_ts, registered_ts, None


def rdap_fetch(url):
    """Fetch and parse an RDAP URL. Returns (data_dict, error_str)."""
    try:
        req = urllib.request.Request(url, headers={"Accept": "application/rdap+json"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode()), None
    except urllib.error.HTTPError as exc:
        return None, f"RDAP HTTP {exc.code}"
    except Exception as exc:
        return None, f"RDAP error: {exc}"


def fetch_rdap_expiry(registrable):
    """Return (expiry_ts, registered_ts, reason) via RDAP.
    Tries rdap.org first; if that fails, falls back to the registry's own RDAP
    server for TLDs known not to be bootstrapped correctly by rdap.org (e.g.
    Donuts TLDs: .live .money .fail .stream .vip).
    Returns (None, None, reason) on failure so the caller can fall back to the
    whois binary or the manual dates."""
    tld = registrable.rsplit(".", 1)[-1].lower()

    # Tier 1: rdap.org (covers most gTLDs)
    data, err = rdap_fetch(f"https://rdap.org/domain/{registrable}")
    if data is not None:
        return parse_rdap_response(data, registrable)

    # Tier 2: direct registry RDAP for TLDs rdap.org can't bootstrap
    direct_base = RDAP_DIRECT.get(tld)
    if direct_base:
        data, err2 = rdap_fetch(f"{direct_base}/domain/{registrable}")
        if data is not None:
            return parse_rdap_response(data, registrable)
        err = err2  # report the direct-registry error if both fail

    return None, None, err or "RDAP unavailable"


def _lookup_registrable(conn, host, reg, manual, now):
    """One live lookup chain for `reg`: (expiry_ts, registered_ts, reason, source)."""
    expiry_ts, registered_ts, reason = fetch_rdap_expiry(reg)
    source = "rdap" if expiry_ts is not None else None
    if expiry_ts is None:
        whois_ts, whois_reason = fetch_whois_expiry_raw(reg)
        if whois_ts is not None:
            expiry_ts, reason, source = whois_ts, None, "whois"
            print("(whois fallback)", end=" ")
        else:
            reason = whois_reason
    # Last resort: the manual date, unless it has passed or a live lookup
    # already stored a later one.
    fb_exp, fb_reg = manual_fallback(manual, reg, now)
    if expiry_ts is None and fb_exp is not None:
        stored = conn.execute(
            "SELECT expiry_ts FROM dns_seed_whois WHERE host=?", (host,)).fetchone()
        if not (stored and stored[0] is not None and stored[0] >= fb_exp):
            expiry_ts, reason, source = fb_exp, None, "manual"
            print("(manual fallback)", end=" ")
    elif expiry_ts is None and manual.get(reg, {}).get("expiry_ts") is not None:
        reason = f"{reason}; manual date in {MANUAL_FILE} has passed"
    if registered_ts is None:
        registered_ts = fb_reg
    return expiry_ts, registered_ts, reason, source


def refresh(conn, hosts, manual, force=False, now=None):
    """Refresh the cached expiry of every host whose row is older than
    RDAP_TTL_HOURS (all of them with force). Hosts sharing a registrable domain
    (main.gri.mw + test.gri.mw → gri.mw) are looked up once."""
    now = int(now if now is not None else time.time())
    ttl = RDAP_TTL_HOURS * 3600
    cache = {}  # registrable → (expiry_ts, registered_ts, reason, source)
    for host in dict.fromkeys(hosts):
        row = conn.execute("SELECT fetched_ts FROM dns_seed_whois WHERE host=?",
                           (host,)).fetchone()
        if not force and row and (now - row[0]) < ttl:
            continue
        reg = registrable_domain(host)
        print(f"[RDAP] {host} ({reg}) ...", end=" ", flush=True)
        if reg in cache:
            print("(cached from registrable domain)", end=" ")
        else:
            cache[reg] = _lookup_registrable(conn, host, reg, manual, now)
            time.sleep(1)  # be polite to rdap.org between unique queries
        expiry_ts, registered_ts, reason, source = cache[reg]
        live_ts = now if source in LIVE_SOURCES else None
        if expiry_ts is not None:
            conn.execute(
                "INSERT OR REPLACE INTO dns_seed_whois(host, expiry_ts, registered_ts,"
                " fetched_ts, source, live_ts) VALUES(?,?,?,?,?,?)",
                (host, expiry_ts, registered_ts, now, source, live_ts))
        else:
            # Every lookup failed: the last good expiry stays, with its source and
            # live time, so the page does not show "—" until the next refresh.
            existing = conn.execute(
                "SELECT expiry_ts FROM dns_seed_whois WHERE host=?", (host,)).fetchone()
            if existing and existing[0] is not None:
                conn.execute("UPDATE dns_seed_whois SET fetched_ts=? WHERE host=?", (now, host))
            else:
                conn.execute(
                    "INSERT OR REPLACE INTO dns_seed_whois(host, expiry_ts, registered_ts,"
                    " fetched_ts, source, live_ts) VALUES(?,?,?,?,NULL,NULL)",
                    (host, None, None, now))
        if expiry_ts:
            print(f"expires {datetime.fromtimestamp(expiry_ts, tz=timezone.utc):%b %Y}")
        else:
            print(f"— ({reason})")
