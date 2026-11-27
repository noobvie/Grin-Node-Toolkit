"""URL key: the one comparison key for listings, overrides and check results.

Scheme and host are lower-cased and a trailing slash on the path is stripped;
path, query and fragment otherwise stay as typed. hub 08's hide menu
(lib/08_lib_ecosystem_hide.sh) still carries an inline copy of the same rule
until it is rewired to the CLI; the two must agree.
"""

import urllib.parse


def url_key(url):
    s = str(url).strip()
    try:
        p = urllib.parse.urlsplit(s)
    except ValueError:
        return s.rstrip("/").lower()
    return urllib.parse.urlunsplit(
        (p.scheme.lower(), p.netloc.lower(), p.path.rstrip("/"), p.query, p.fragment)
    )


def host_of(entry):
    """Lower-cased hostname of a node entry, which may be a bare domain (curated,
    e.g. 'api.grinily.com') or a full URL (community submission)."""
    entry = (entry or "").strip().rstrip("/")
    if "://" in entry:
        return (urllib.parse.urlparse(entry).hostname or "").lower()
    return entry.lower()
