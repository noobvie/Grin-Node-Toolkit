"""Content-Security-Policy of the public stats pages, and their Google tag.

The admin lives at /admin/ on the same vhost as index.html, stats.html and
ecosystem.html (operator decision), so any script that runs on a public page
runs on the admin's origin and could drive the admin API with the operator's
session. The policy therefore allows script only from the site itself, plus
Google's tag host when Google Analytics is configured: no inline <script>, no
inline event handlers, no javascript: URLs.

Every page script is an external file under js/ (the pages' own code, the
shared header, support/notices/changelog, and ga.js for the Google tag, which
reads its measurement ID from its data-ga-id attribute). Hashes of inline
blocks were the alternative; they were not chosen because the deploy step
rewrites the pages (the __SITE_URL__ substitution, the Google tag), so a hash
list would have to be recomputed on every deploy and GA change, and a stale
list silently blanks a page. External files keep one fixed policy per GA
setting.

`audit()` is the check that the pages still fit the policy; the installer runs
it on the deployed pages and the tests run it on the repo copies.

Styles keep 'unsafe-inline': the pages carry style attributes and <style>
blocks, and Leaflet positions the map with inline styles. A style cannot run
script, which is what the policy is for.
"""

import fnmatch
import re
import urllib.parse
from html.parser import HTMLParser

GA_ID_RE = re.compile(r"^G-[A-Z0-9]{4,20}$")
GA_MARK = "<!-- Google tag (gtag.js) -->"
GA_SCRIPT_HOST = "https://www.googletagmanager.com"
# Hosts gtag.js loads from and reports to (Google's documented GA4 CSP).
GA_SCRIPT_SRC = ["https://*.googletagmanager.com"]
GA_CONNECT_SRC = ["https://*.google-analytics.com", "https://*.analytics.google.com",
                  "https://*.googletagmanager.com"]
GA_IMG_SRC = ["https://*.google-analytics.com", "https://*.googletagmanager.com"]

PAGES = ("index.html", "stats.html", "ecosystem.html")
HEADER = "_header.html"
# <script> types the browser does not execute, so the policy does not apply.
DATA_SCRIPT_TYPES = {"application/ld+json", "application/json"}


class BadGaId(ValueError):
    pass


def check_ga_id(ga_id):
    ga_id = (ga_id or "").strip()
    if ga_id and not GA_ID_RE.match(ga_id):
        raise BadGaId(f"not a GA4 measurement ID: {ga_id!r} (expected G-XXXXXXXXXX)")
    return ga_id


def ga_snippet(ga_id):
    """One line: the async tag loader plus js/ga.js, which runs the gtag setup
    the inline snippet used to."""
    ga_id = check_ga_id(ga_id)
    return (f'{GA_MARK}<script async src="{GA_SCRIPT_HOST}/gtag/js?id={ga_id}"></script>'
            f'<script src="js/ga.js" data-ga-id="{ga_id}"></script>')


def apply_analytics(html, ga_id):
    """The page with any earlier Google tag line removed (also the old inline
    form) and, when ga_id is set, the current one inserted before </head>."""
    ga_id = check_ga_id(ga_id)
    lines = [ln for ln in html.split("\n") if not ln.startswith(GA_MARK)]
    html = "\n".join(lines)
    if ga_id:
        html = html.replace("</head>", ga_snippet(ga_id) + "\n</head>", 1)
    return html


def policy(ga_id=""):
    """The Content-Security-Policy header value for the public pages."""
    ga = bool(check_ga_id(ga_id))
    script = ["'self'"] + (GA_SCRIPT_SRC if ga else [])
    connect = ["'self'"] + (GA_CONNECT_SRC if ga else [])
    img = ["'self'", "data:"] + (GA_IMG_SRC if ga else [])
    parts = [
        ("default-src", ["'self'"]),
        ("script-src", script),
        ("style-src", ["'self'", "'unsafe-inline'"]),
        ("img-src", img),
        ("font-src", ["'self'"]),
        ("connect-src", connect),
        ("object-src", ["'none'"]),
        ("base-uri", ["'self'"]),
        ("form-action", ["'self'"]),
        ("frame-ancestors", ["'self'"]),
    ]
    return "; ".join(f"{name} {' '.join(values)}" for name, values in parts)


def script_sources(csp):
    for part in csp.split(";"):
        bits = part.split()
        if bits and bits[0] == "script-src":
            return bits[1:]
    return []


def allowed_script(src, sources):
    """True when the script URL `src` (as written in the page) is allowed by the
    script-src source list."""
    url = urllib.parse.urlsplit(src.strip())
    if not url.scheme and not url.netloc:
        return "'self'" in sources  # a relative or root-relative path
    if url.scheme != "https":
        return False
    host = (url.hostname or "").lower()
    for s in sources:
        if s.startswith("https://"):
            pattern = s[len("https://"):].rstrip("/").lower()
            if fnmatch.fnmatchcase(host, pattern):
                return True
    return False


class _Audit(HTMLParser):
    def __init__(self, sources):
        super().__init__(convert_charrefs=True)
        self.sources = sources
        self.problems = []
        self._inline = None

    def _where(self):
        return f"line {self.getpos()[0]}"

    def handle_starttag(self, tag, attrs):
        self._check(tag, attrs)
        if tag == "script":
            a = dict(attrs)
            if a.get("src") is not None:
                if not allowed_script(a["src"], self.sources):
                    self.problems.append(f"{self._where()}: script src not allowed: {a['src']}")
            elif (a.get("type") or "").strip().lower() not in DATA_SCRIPT_TYPES:
                self._inline = self._where()

    def handle_startendtag(self, tag, attrs):
        self._check(tag, attrs)

    def handle_data(self, data):
        if self._inline and data.strip():
            self.problems.append(f"{self._inline}: inline <script> block")
            self._inline = None

    def handle_endtag(self, tag):
        if tag == "script":
            self._inline = None

    def _check(self, tag, attrs):
        for name, value in attrs:
            if name.lower().startswith("on"):
                self.problems.append(f"{self._where()}: inline handler {name}= on <{tag}>")
            if name.lower() in ("href", "src", "action", "formaction") and value \
                    and value.strip().lower().startswith("javascript:"):
                self.problems.append(f"{self._where()}: javascript: URL on <{tag}>")


def audit(html, csp):
    """Every way `html` would break under `csp`: inline script blocks, inline
    event handlers, javascript: URLs, script sources the policy refuses."""
    p = _Audit(script_sources(csp))
    p.feed(html)
    p.close()
    return p.problems
