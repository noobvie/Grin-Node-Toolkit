"""Bring an existing stats nginx vhost up to the current layout, idempotently.

The vhost file is generated once, by Script 06 "Setup Nginx", and certbot then
edits it (adds the 443 listener and a port-80 redirect block), so an upgrade
cannot regenerate it without losing the certificate wiring. Instead every
location the toolkit may change lives in a snippet that each stats server
block includes (LOCATIONS_INCLUDE), and the installer rewrites that snippet
on every install and upgrade. This module does the one-time edit of an older
vhost: in each server block that serves the stats web root it removes the
location blocks the snippet now owns and adds the include line.

A server block that does not serve the web root (certbot's port-80 redirect)
is left alone. Running it again changes nothing.
"""

import re

LOCATIONS_SNIPPET = "/etc/nginx/snippets/grin-stats-locations.conf"
LOCATIONS_INCLUDE = f"include {LOCATIONS_SNIPPET};"
# (modifier, uri) of every location the snippet defines.
OWNED = {("", "/"), ("", "/js/"), ("=", "/support"), ("=", "/report"), ("=", "/admin"),
         ("=", "/admin/api/login"), ("", "/admin/"), ("", "@admin_404")}
# Bodies of `location /` the generator has written. Any other body was edited
# by hand; patch() still replaces it (the snippet owns the location) but
# reports it, so the installer can say what to carry over.
STOCK_ROOT_BODIES = {"try_files $uri $uri/ =404;"}

_INCLUDE_RE = re.compile(r"(?m)^[ \t]*include\s+" + re.escape(LOCATIONS_SNIPPET) + r"\s*;")
_LOCATION_RE = re.compile(r"location\s+(?:(=|~\*|~|\^~)\s*)?(\S+)\s*\{")


class VhostError(ValueError):
    pass


def _blocks(text, start, end):
    """(header_start, open_brace, close_brace) of each brace block directly
    inside text[start:end]. Quotes, ${variables} and # comments are skipped."""
    out = []
    depth = 0
    stmt_start = start
    open_at = None
    i = start
    while i < end:
        c = text[i]
        if c == "#" and (i == start or text[i - 1] in " \t\r\n;{}"):
            # A comment starts a token; a # inside one (a URL fragment) does not.
            nl = text.find("\n", i)
            i = end if nl < 0 or nl > end else nl
            continue
        if c in "\"'":
            # A backslash escapes the next character inside a quoted string.
            close = i + 1
            while close < end and text[close] != c:
                close += 2 if text[close] == "\\" else 1
            if close >= end:
                raise VhostError("unterminated quote")
            i = close + 1
            continue
        if c == "$" and text[i + 1:i + 2] == "{":
            # ${name}: a variable, not a block (nginx reads it as one token).
            close = text.find("}", i, end)
            if close < 0:
                raise VhostError("unterminated ${variable}")
            i = close + 1
            continue
        if c == "{":
            if depth == 0:
                open_at = i
            depth += 1
        elif c == "}":
            depth -= 1
            if depth < 0:
                raise VhostError("unbalanced braces")
            if depth == 0:
                out.append((stmt_start, open_at, i))
                stmt_start = i + 1
        elif c == ";" and depth == 0:
            stmt_start = i + 1
        i += 1
    if depth:
        raise VhostError("unbalanced braces")
    return out


def _stmt_begin(text, start, brace):
    """Where the statement that opens the block at `brace` begins: past the
    blank and comment lines that _blocks() counts into the gap before it."""
    i = start
    while i < brace:
        nl = text.find("\n", i, brace)
        line = text[i:nl if nl >= 0 else brace]
        if line.strip() and not line.strip().startswith("#"):
            return i + len(line) - len(line.lstrip())
        if nl < 0:
            break
        i = nl + 1
    return brace


def _header(text, start, brace):
    return text[_stmt_begin(text, start, brace):brace + 1].strip()


def _line_start(text, i):
    return text.rfind("\n", 0, i) + 1


def _serves_root(body, root):
    pattern = r"(?m)^\s*root\s+" + re.escape(root.rstrip("/")) + r"/?\s*;"
    return re.search(pattern, body) is not None


def _custom_body(text, open_brace, close_brace):
    """The block's body when it is not a stock `location /` body, else None."""
    body = " ".join(text[open_brace + 1:close_brace].split())
    return None if body in STOCK_ROOT_BODIES else body


def patch(text, root, replaced=None):
    """Return (new_text, changed). `root` is the stats web root
    (/var/www/grin-stats). Raises VhostError on a file it cannot parse.
    `replaced`, a list, receives the body of each hand-edited `location /`
    that the snippet's own `location /` replaces."""
    edits = []  # (start, end, replacement), applied back to front
    for s_start, s_open, s_close in _blocks(text, 0, len(text)):
        if not re.match(r"(?s)^\s*server\s*\{$", _header(text, s_start, s_open)):
            continue
        # Directives at depth 1 only: nested blocks are blanked before matching.
        inner = list(_blocks(text, s_open + 1, s_close))
        flat = list(text[s_open + 1:s_close])
        for b_start, _b_open, b_close in inner:
            for k in range(b_start - s_open - 1, b_close - s_open):
                if flat[k] != "\n":
                    flat[k] = " "
        if not _serves_root("".join(flat), root):
            continue
        for b_start, b_open, b_close in inner:
            m = _LOCATION_RE.fullmatch(_header(text, b_start, b_open))
            if m and ((m.group(1) or ""), m.group(2)) in OWNED:
                if replaced is not None and m.group(2) == "/" and not m.group(1):
                    custom = _custom_body(text, b_open, b_close)
                    if custom:
                        replaced.append(custom)
                head = _line_start(text, _stmt_begin(text, b_start, b_open))
                tail = b_close + 1
                if text[tail:tail + 1] == "\n":
                    tail += 1
                edits.append((head, tail, ""))
        # A commented-out include line does not count.
        if not _INCLUDE_RE.search("".join(flat)):
            close_line = _line_start(text, s_close)
            insert = ("    # Locations the toolkit maintains (Script 06): rewritten on every\n"
                      "    # install and upgrade.\n"
                      f"    {LOCATIONS_INCLUDE}\n")
            if text[close_line:s_close].strip():
                insert = "\n" + insert
                close_line = s_close
            edits.append((close_line, close_line, insert))
    if not edits:
        return text, False
    for start, end, repl in sorted(edits, key=lambda e: e[0], reverse=True):
        text = text[:start] + repl + text[end:]
    return text, True
