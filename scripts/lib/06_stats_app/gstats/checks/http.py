"""Site and repository checks.

site_probe() answers "is it up" the way the page always has (any answer below
500 counts as up) and also keeps what the answer says about who runs the site:
the host it finally landed on after redirects, the page title, and whether it
looks like a parked or for-sale domain. cert_issuer() reads the organisation
that issued the site's HTTPS certificate. gstats.checks.ownership compares
these between runs.

A listed domain can change hands, so where it redirects is not the operator's
choice: a redirect is followed only to a host that resolves to public
addresses (the refused target is still reported as where the site landed), the
page is read for at most BODY_READ_MAX bytes and PROBE_BUDGET seconds, and the
same redirect rule covers the repository and shop APIs.

Repository checks (GitHub, Gitea) report the latest release, else the latest
commit, plus `activity_date`: the newer of the two, so a project that last
tagged a release long ago but still commits is not called unmaintained.
"""

import html
import json
import os
import re
import socket
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

from . import USER_AGENT, non_public_address

GITHUB_TOKEN_ENV = "GITHUB_TOKEN"
# Enough for the <head> of a real page. A parking page is far smaller, so the
# for-sale phrases are looked for in the body only when the whole page fit
# (a forum or blog front page quoting such a phrase is larger); on a bigger
# page only the title is searched.
BODY_READ_MAX = 65536
PROBE_BUDGET = 20  # seconds for the whole page read, however slowly it trickles
ACTIVITY_RECHECK_DAYS = 365

# Labels under which separate people get separate names, so the owner is the
# label to their left (a.github.io and b.github.io are different owners). Used
# only to compare where a redirect lands; RDAP lookups keep the plain rule.
SHARED_SUFFIXES = frozenset({
    "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "co.kr",
    "com.br", "com.cn", "com.hk", "com.sg", "com.tw", "com.vn", "co.in", "co.za",
    "github.io", "gitlab.io", "netlify.app", "vercel.app", "pages.dev", "herokuapp.com",
    "web.app", "firebaseapp.com", "blogspot.com", "wordpress.com", "substack.com",
})

# Hosts that serve parked / for-sale pages. A redirect there, or the page
# loading from there, is a parking page whatever the text says.
PARKING_HOSTS = frozenset({
    "sedo.com", "sedoparking.com", "dan.com", "afternic.com", "hugedomains.com",
    "bodis.com", "parkingcrew.net", "above.com", "undeveloped.com", "domainmarket.com",
    "atom.com", "squadhelp.com", "parklogic.com", "domainlore.com", "efty.com",
    "namebright.com", "perfectdomain.com", "brandbucket.com", "uniregistry.com",
})
PARKED_PHRASES = (
    "domain is for sale", "domain may be for sale", "this domain is for sale",
    "buy this domain", "domain name is for sale", "the domain name has expired",
    "this domain has expired", "domain has been parked", "parked free",
    "parked domain", "make an offer on this domain", "inquire about this domain",
)
_TITLE_RE = re.compile(rb"<title[^>]*>(.*?)</title\s*>", re.IGNORECASE | re.DOTALL)
_WORD_RE = re.compile(r"[a-z0-9]{3,}")
_LETTER_RE = re.compile(r"[^\W\d_]")
# Organisation words that do not tell two issuers apart.
_ORG_NOISE = frozenset({"inc", "llc", "ltd", "limited", "gmbh", "corp", "corporation",
                        "co", "sa", "ag", "bv", "plc", "the"})


def _ms(t0):
    return int((time.monotonic() - t0) * 1000)


def site_domain(host):
    """The part of a host name one owner controls (example.org for
    www.example.org; alice.github.io for alice.github.io)."""
    labels = (host or "").lower().rstrip(".").split(".")
    if len(labels) >= 3 and ".".join(labels[-2:]) in SHARED_SUFFIXES:
        return ".".join(labels[-3:])
    return ".".join(labels[-2:]) if len(labels) >= 2 else (host or "").lower()


def normalise_title(raw):
    """Title text as compared between runs: entities decoded, case and runs of
    whitespace ignored, capped at 200 characters."""
    if raw is None:
        return None
    text = html.unescape(raw if isinstance(raw, str) else raw.decode("utf-8", "replace"))
    text = re.sub(r"\s+", " ", text).strip().lower()
    return text[:200] or None


def extract_title(body):
    m = _TITLE_RE.search(body or b"")
    return normalise_title(m.group(1)) if m else None


def _title_tokens(title):
    """Latin words of three or more characters, plus every letter outside ASCII
    one by one (a CJK title has no spaces to split words on)."""
    return set(_WORD_RE.findall(title)) | {c for c in _LETTER_RE.findall(title) if ord(c) > 127}


def titles_unrelated(old, new):
    """True when two normalised titles share no word of three or more letters
    (or, in other scripts, no letter): "Grin Explorer" → "Grin Explorer | Home"
    is an edit, "Grin Explorer" → "Best Casino Bonus" is a different site. A
    title with nothing comparable in it is never called unrelated."""
    if not old or not new or old == new:
        return False
    a, b = _title_tokens(old), _title_tokens(new)
    if not a or not b:
        return False
    return not (a & b)


def is_parked(body_text, final_host):
    if site_domain(final_host) in PARKING_HOSTS:
        return True
    text = (body_text or "").lower()
    if any(p in text for p in PARKED_PHRASES):
        return True
    return any(h in text for h in ("sedoparking.com", "parkingcrew.net", "bodis.com/",
                                   "dan.com/buy-domain"))


def issuer_family(org):
    """Issuer organisation with legal-form words and punctuation dropped, so
    "Google Trust Services LLC" and "Google Trust Services" compare equal."""
    if not org:
        return None
    words = re.findall(r"[a-z0-9]+", org.lower().replace("'", ""))
    words = [w for w in words if w not in _ORG_NOISE]
    return " ".join(words)[:80] or None


class PublicRedirects(urllib.request.HTTPRedirectHandler):
    """Follow a redirect only to a host that resolves to public addresses. A
    refused one ends the request with its 3xx (the server did answer) and is
    kept in `refused`, so the caller can report where the site tried to go."""

    def __init__(self):
        super().__init__()
        self.refused = None

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urlparse(newurl)
        port = target.port or (443 if target.scheme == "https" else 80)
        if non_public_address(target.hostname or "", port):
            self.refused = newurl
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _opener():
    guard = PublicRedirects()
    return urllib.request.build_opener(guard), guard


def _read_body(resp, limit, deadline):
    """Up to `limit` bytes, giving up at `deadline` (monotonic). read1 returns
    after one receive, so a server sending a byte every few seconds cannot hold
    the probe past the deadline. Returns (bytes, whole page read)."""
    read = getattr(resp, "read1", None) or resp.read
    chunks, total = [], 0
    while total <= limit:
        if time.monotonic() > deadline:
            return b"".join(chunks)[:limit], False
        chunk = read(min(16384, limit + 1 - total))
        if not chunk:
            return b"".join(chunks), True
        chunks.append(chunk)
        total += len(chunk)
    return b"".join(chunks)[:limit], False


def site_probe(url, timeout=8):
    """{ok, status_code, response_ms, final_url, title, parked}. Redirects are
    followed to public hosts (sites move to www. or to https). title / parked
    are None when the page was not read (an error status or not HTML)."""
    out = {"ok": False, "status_code": None, "response_ms": None, "final_url": None,
           "title": None, "parked": None}
    t0 = time.monotonic()
    opener, guard = _opener()
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with opener.open(req, timeout=timeout) as resp:
            out.update(ok=True, status_code=resp.status, response_ms=_ms(t0),
                       final_url=resp.geturl())
            ctype = resp.headers.get("Content-Type", "") or ""
            if "html" in ctype.lower():
                body, whole = _read_body(resp, BODY_READ_MAX, t0 + PROBE_BUDGET)
                out["title"] = extract_title(body)
                text = body.decode("utf-8", "replace") if whole else (out["title"] or "")
                out["parked"] = is_parked(text, urllib.parse.urlparse(out["final_url"]).hostname)
    except urllib.error.HTTPError as e:
        e.close()  # an error answer still holds the connection
        # Any answer below 500 means the server is up.
        out.update(ok=e.code < 500, status_code=e.code, response_ms=_ms(t0),
                   final_url=guard.refused or e.geturl() or url)
    except Exception:
        out["response_ms"] = _ms(t0)
    if out["final_url"] and out["parked"] is None:
        host = urllib.parse.urlparse(out["final_url"]).hostname
        if site_domain(host) in PARKING_HOSTS:
            out["parked"] = True
    return out


def cert_issuer(host, port=443, timeout=6):
    """The organisation (else common name) of the issuer of `host`'s verified
    certificate, or None when it cannot be read."""
    try:
        ctx = ssl.create_default_context()
        with socket.create_connection((host, port), timeout=timeout) as sock:
            with ctx.wrap_socket(sock, server_hostname=host) as tls:
                cert = tls.getpeercert()
    except (OSError, ValueError, ssl.SSLError):
        return None
    fields = {}
    for rdn in (cert or {}).get("issuer", ()):
        for k, v in rdn:
            fields.setdefault(k, v)
    return (fields.get("organizationName") or fields.get("commonName") or None)


# ── Repositories ──────────────────────────────────────────────────────────────

def _gh_headers():
    h = {"User-Agent": USER_AGENT, "Accept": "application/vnd.github.v3+json"}
    token = os.environ.get(GITHUB_TOKEN_ENV, "")
    if token:
        h["Authorization"] = f"Bearer {token}"
    return h


def _get_json(url, headers, timeout=10):
    req = urllib.request.Request(url, headers=headers)
    with _opener()[0].open(req, timeout=timeout) as resp:
        return json.loads(resp.read())


def _old(date_str, now):
    try:
        ts = datetime.strptime(date_str, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp()
    except (TypeError, ValueError):
        return False
    return now - ts > ACTIVITY_RECHECK_DAYS * 86400


def _with_activity(extra, commit_date, commit_looked_up=False):
    """Set activity_date, the newer of the release and the last commit. When the
    release is old and the commit lookup gave no date (an API error, a rate
    limit, a branch that does not exist), activity is unknown: activity_date is
    None and no "unmaintained" badge may follow from the old release alone."""
    if commit_looked_up and not commit_date:
        extra["activity_date"] = None
        return extra
    dates = [d for d in (extra.get("git_date"), commit_date) if d]
    if dates:
        extra["activity_date"] = max(dates)
    return extra


def check_github(url, now=None):
    """Latest release (tag + date) from the GitHub API, else the latest commit.
    Returns (ok, status_code, response_ms, extra) with extra keys git_tag,
    git_date, git_kind ('release' | 'commit') and activity_date."""
    now = now if now is not None else time.time()
    after = url.rstrip("/").split("github.com/")
    if len(after) < 2:
        return False, None, 0, {}
    parts = after[1].split("/")
    if len(parts) < 2:
        return False, None, 0, {}
    api = f"https://api.github.com/repos/{parts[0]}/{parts[1]}"
    headers = _gh_headers()

    t0 = time.monotonic()
    try:
        data = _get_json(f"{api}/releases/latest", headers)
        extra = {"git_tag": data.get("tag_name", ""),
                 "git_date": (data.get("published_at") or "")[:10], "git_kind": "release"}
        commit_date = None
        looked_up = _old(extra["git_date"], now)
        if looked_up:
            commit_date = _github_commit(api, headers)[1]
        return True, 200, _ms(t0), _with_activity(extra, commit_date, looked_up)
    except urllib.error.HTTPError as exc:
        exc.close()
        if exc.code != 404:
            return False, exc.code, _ms(t0), {}
        # 404 = repo has no releases — fall through to commits
    except Exception:
        return False, None, _ms(t0), {}

    t0 = time.monotonic()
    try:
        sha, date = _github_commit(api, headers, raise_errors=True)
        if sha is None:
            return True, 200, _ms(t0), {}
        return True, 200, _ms(t0), _with_activity(
            {"git_tag": sha, "git_date": date, "git_kind": "commit"}, None)
    except Exception:
        return False, None, _ms(t0), {}


def _github_commit(api, headers, raise_errors=False):
    try:
        data = _get_json(f"{api}/commits?per_page=1", headers)
    except Exception as exc:
        if raise_errors:
            raise
        if isinstance(exc, urllib.error.HTTPError):
            exc.close()  # an error answer still holds the connection
        return None, None
    if not data:
        return None, None
    return ((data[0].get("sha") or "")[:7],
            (data[0].get("commit", {}).get("committer", {}).get("date") or "")[:10])


def check_gitea(url, now=None):
    """Latest release or commit from a Gitea instance API.
    Returns (ok, status_code, response_ms, extra)."""
    now = now if now is not None else time.time()
    parsed = urllib.parse.urlparse(url)
    parts = parsed.path.strip("/").split("/")
    if len(parts) < 2:
        return False, None, 0, {}
    api = f"{parsed.scheme}://{parsed.netloc}/api/v1/repos/{parts[0]}/{parts[1]}"
    headers = {"User-Agent": USER_AGENT}

    t0 = time.monotonic()
    try:
        data = _get_json(f"{api}/releases?limit=1&page=1", headers)
        if data:
            extra = {"git_tag": data[0].get("tag_name", ""),
                     "git_date": (data[0].get("published_at") or "")[:10], "git_kind": "release"}
            commit_date = None
            looked_up = _old(extra["git_date"], now)
            if looked_up:
                commit_date = _gitea_commit(api, headers)[1]
            return True, 200, _ms(t0), _with_activity(extra, commit_date, looked_up)
    except urllib.error.HTTPError as exc:
        exc.close()
        if exc.code not in (404, 403):
            return False, exc.code, _ms(t0), {}
    except Exception:
        return False, None, _ms(t0), {}

    t0 = time.monotonic()
    try:
        sha, date = _gitea_commit(api, headers, raise_errors=True)
        if sha is None:
            return True, 200, _ms(t0), {}
        return True, 200, _ms(t0), _with_activity(
            {"git_tag": sha, "git_date": date, "git_kind": "commit"}, None)
    except Exception:
        return False, None, _ms(t0), {}


def _gitea_commit(api, headers, raise_errors=False):
    try:
        data = _get_json(f"{api}/commits?sha=main&limit=1", headers)
    except Exception as exc:
        if raise_errors:
            raise
        if isinstance(exc, urllib.error.HTTPError):
            exc.close()  # an error answer still holds the connection
        return None, None
    if not data:
        return None, None
    return (data[0].get("sha") or "")[:7], (data[0].get("created") or "")[:10]


def check_stock(url):
    """Shopify product availability via the /products/{handle}.json endpoint.
    Returns (ok, status_code, response_ms, extra); extra in_stock is None when
    no variant data came back."""
    t0 = time.monotonic()
    try:
        data = _get_json(url.rstrip("/") + ".json", {"User-Agent": USER_AGENT})
        variants = data.get("product", {}).get("variants", [])
        if not variants:
            return True, 200, _ms(t0), {"in_stock": None}
        # available=True OR inventory_policy="continue" (pre-order / backorder)
        in_stock = any(v.get("available", False) or v.get("inventory_policy") == "continue"
                       for v in variants)
        return True, 200, _ms(t0), {"in_stock": in_stock}
    except Exception:
        return False, None, _ms(t0), {}

