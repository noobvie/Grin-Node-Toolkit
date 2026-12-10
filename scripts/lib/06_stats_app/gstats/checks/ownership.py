"""Signs that a listed site changed hands, turned into a parking page, or let
its domain lapse. Each raises one system item in the admin inbox
(gstats.alerts, deduplicated); none of them changes the page by itself except a
domain expiry seen by a live lookup, which also sets the caution
AUTO_CAUTION on the listing (audited like any change, removable by the admin),
and the renewal of that domain under the same registration, which takes it off
again (renewal()).
A certificate issuer change is recorded but raises nothing by itself.

What counts, and what deliberately does not:
- redirect: the site ends up on a different owner's domain (site_domain).
  www. → apex, http → https or a path change on the same domain is not one.
- issuer (no item of its own): the certificate comes from an issuer
  organisation never seen for this site before. A CA switch alone is mostly a
  hosting or CDN move (Cloudflare, an ACME fallback) and a new owner usually
  keeps Let's Encrypt, so it only adds a sentence to a redirect, title, parked
  or expired item raised within ISSUER_NOTE_DAYS of it. Renewals and
  intermediate rotations keep the organisation, so they are not changes. The
  issuer stays on the eco_check row, where the admin Listings screen shows it.
- title: the new title shares no word with the old one. Case, spacing and
  small edits do not count.
- parked: the page shows for-sale / parking markers, or lands on a parking host.
- expired: a live RDAP/whois answer gave an expiry at or before its own time.
  A manual date never does (gstats.checks.domain.expired_live).
- manual date due: a hand-typed expiry is less than MANUAL_WARN_DAYS away, so
  the operator should check the registry before the page shows a stale date.

A probe that failed, or a field it could not read, leaves the stored baseline
alone: a site that is merely down never looks like a changed one.
"""

import hashlib
import json
import time
import urllib.parse

from .. import alerts, store
from ..db import tx
from . import domain, http

AUTO_CAUTION = "Domain expired — under review"
MANUAL_WARN_DAYS = 30
ISSUERS_KEPT = 6
ISSUER_NOTE_DAYS = 14
# eco_alert rows of this kind carry no inbox item: they only date the change
# for the sentence other items add (signature = "<old org> -> <new org>").
ISSUER_CHANGE = "issuer_change"


def fingerprint(probe, issuer_org):
    """The comparable parts of one site_probe() result plus its issuer."""
    final_host = None
    if probe.get("final_url"):
        final_host = (urllib.parse.urlparse(probe["final_url"]).hostname or "").lower() or None
    title = probe.get("title")
    return {
        "final_host": final_host,
        "issuer": http.issuer_family(issuer_org),
        "issuer_org": issuer_org,
        "title": title,
        "title_hash": hashlib.sha256(title.encode()).hexdigest()[:32] if title else None,
        "parked": probe.get("parked"),
    }


def _previous(conn, key):
    row = conn.execute("SELECT title_hash, title_text, seen_issuers FROM eco_check"
                       " WHERE kind = 'service' AND url_key = ?", (key,)).fetchone()
    if row is None:
        return None, None, []
    try:
        seen = json.loads(row["seen_issuers"] or "[]")
    except ValueError:
        seen = []
    return row["title_hash"], row["title_text"], seen if isinstance(seen, list) else []


def _record_issuer_change(conn, key, previous, new, now):
    signature = f"{previous} -> {new}"[:200]
    conn.execute("INSERT OR IGNORE INTO eco_alert(kind, subject, signature, first_ts, last_ts)"
                 " VALUES (?, ?, ?, ?, ?)", (ISSUER_CHANGE, key, signature, now, now))


def issuer_note(conn, key, now):
    """The sentence naming a certificate issuer change seen for this listing in
    the last ISSUER_NOTE_DAYS, or '' when there was none."""
    row = conn.execute(
        "SELECT signature, first_ts FROM eco_alert WHERE kind = ? AND subject = ?"
        " AND first_ts >= ? ORDER BY first_ts DESC LIMIT 1",
        (ISSUER_CHANGE, key, int(now) - ISSUER_NOTE_DAYS * 86400)).fetchone()
    if row is None:
        return ""
    old, _, new = row["signature"].partition(" -> ")
    day = time.strftime("%Y-%m-%d", time.gmtime(row["first_ts"]))
    return f" The HTTPS certificate issuer also changed on {day}, from {old} to {new}."


def evaluate(conn, key, url, name, fp, now=None):
    """Compare a fresh fingerprint with the stored one, raise what changed, store
    the new baseline. Call after the row's eco_check result is stored. Returns
    the alert kinds raised this time."""
    now = int(now if now is not None else time.time())
    raised = []
    listed_host = (urllib.parse.urlparse(url).hostname or "").lower()
    old_hash, old_title, seen = _previous(conn, key)

    def alert(kind, signature, message, meta=None):
        message += issuer_note(conn, key, now)
        if alerts.raise_once(conn, kind, key, signature, f"{name}: {message}",
                             listing_key=key, meta=dict(meta or {}, url=url), now=now,
                             in_tx=True):
            raised.append(kind)

    with tx(conn):
        # The issuer goes first so that an item raised by this same run names it.
        if fp["issuer"]:
            if seen and fp["issuer"] not in seen:
                _record_issuer_change(conn, key, seen[-1], fp["issuer"], now)
            if fp["issuer"] in seen:
                seen.remove(fp["issuer"])
            seen = (seen + [fp["issuer"]])[-ISSUERS_KEPT:]
        if fp["final_host"]:
            target = http.site_domain(fp["final_host"])
            if target != http.site_domain(listed_host):
                alert("redirect", target,
                      f"{listed_host} now redirects to {fp['final_host']}, another domain. "
                      "Check who runs the site before keeping the listing.",
                      {"final_host": fp["final_host"]})
            else:
                alerts.clear(conn, "redirect", key)
        if fp["title_hash"] and old_hash and fp["title_hash"] != old_hash \
                and http.titles_unrelated(old_title, fp["title"]):
            alert("title", fp["title_hash"],
                  "the page title changed completely. Check the site is still the listed project.")
        if fp["parked"] is True:
            alert("parked", "parked",
                  "the site shows a parked or for-sale page. The domain may have lapsed or been sold.")
        elif fp["parked"] is False:
            alerts.clear(conn, "parked", key)
        conn.execute(
            "UPDATE eco_check SET final_host = COALESCE(?, final_host),"
            " cert_issuer = COALESCE(?, cert_issuer), title_hash = COALESCE(?, title_hash),"
            " title_text = COALESCE(?, title_text), parked = COALESCE(?, parked),"
            " seen_issuers = ? WHERE kind = 'service' AND url_key = ?",
            (fp["final_host"], fp["issuer"], fp["title_hash"], fp["title"],
             None if fp["parked"] is None else int(fp["parked"]),
             json.dumps(seen) if seen else None, key))
    return raised


def expiry(conn, item, info, now=None, shipped=None):
    """A live lookup says the listing's domain has expired: raise it once per
    expiry date and, the first time, set AUTO_CAUTION unless the listing already
    carries a caution (the operator's own words are never replaced). `item` is a
    store.listings() item. Returns True when the caution was set."""
    now = int(now if now is not None else time.time())
    if not domain.expired_live(info):
        return False
    entry = item["entry"]
    host = (urllib.parse.urlparse(entry["url"]).hostname or "").lower()
    with tx(conn):
        new = alerts.raise_once(
            conn, "expired", item["key"], str(info["expiry_ts"]),
            f"{entry['name']}: a live registry lookup says {domain.registrable_domain(host)} "
            "expired. The listing now shows the caution “" + AUTO_CAUTION + "”. It comes "
            "off by itself once a live lookup shows the domain renewed under the same "
            "registration; remove it sooner if the listing is dealt with."
            + issuer_note(conn, item["key"], now),
            listing_key=item["key"], meta={"url": entry["url"], "source": info["source"]},
            now=now, in_tx=True)
        if not new or entry.get("caution"):
            return False
        if item["source"] == "local":
            store.update_local(conn, item["key"], {"caution": AUTO_CAUTION}, "system:checker",
                               action="listing.auto_caution", now=now, in_tx=True)
        else:
            store.set_override(conn, entry["url"], {"caution": AUTO_CAUTION}, "system:checker",
                               action="listing.auto_caution", shipped=shipped, now=now,
                               in_tx=True)
    return True


def renewal(conn, item, info, now=None, shipped=None):
    """Take AUTO_CAUTION off again once a live RDAP lookup shows the lapsed
    domain renewed by the same registration: an expiry after the lapsed date and
    a registration date at or before it. A registration date after the lapse, or
    none at all, may be a new registrant who caught the dropped domain, so the
    caution stays and the inbox says why. Only the checker's own caution is
    removed, never one the operator wrote or edited, and the listing gets back
    the caution value it had before (audited, undoable). Returns True when the
    caution was removed."""
    now = int(now if now is not None else time.time())
    entry = item["entry"]
    if entry.get("caution") != AUTO_CAUTION:
        return False
    # RDAP only: the whois fallback reads no registration date, so the date in
    # the cache would be a hand-typed one that proves nothing about the lapse.
    if not (info.get("source") == "rdap" and info.get("live_ts") is not None
            and info.get("expiry_ts") is not None and info["expiry_ts"] > info["live_ts"]):
        return False
    lapse = conn.execute("SELECT MAX(CAST(signature AS INTEGER)) FROM eco_alert"
                         " WHERE kind = 'expired' AND subject = ?", (item["key"],)).fetchone()[0]
    if lapse is None or info["expiry_ts"] <= lapse:
        return False
    host = (urllib.parse.urlparse(entry["url"]).hostname or "").lower()
    reg = domain.registrable_domain(host)
    until = time.strftime("%Y-%m-%d", time.gmtime(info["expiry_ts"]))
    registered = info.get("registered_ts")
    if registered is None or registered > lapse:
        seen = ("no registration date" if registered is None else "a registration date of "
                + time.strftime("%Y-%m-%d", time.gmtime(registered)))
        alerts.raise_once(
            conn, "reregistered", item["key"], str(info["expiry_ts"]),
            f"{entry['name']}: {reg} is paid until {until} again, but the registry gives "
            f"{seen}, so it may have been registered anew by someone else. The caution "
            "“" + AUTO_CAUTION + "” stays; remove it once you know who runs the site.",
            listing_key=item["key"], meta={"url": entry["url"]}, now=now)
        return False
    target = ("eco_local_entry:" if item["source"] == "local" else "eco_override:") + item["key"]
    with tx(conn):
        row = conn.execute(
            "SELECT before_json FROM eco_audit WHERE action = 'listing.auto_caution'"
            " AND target = ? AND undone_ts IS NULL ORDER BY id DESC LIMIT 1",
            (target,)).fetchone()
        before = json.loads(row[0]) if row is not None and row[0] else None
        previous = (before or {}).get("caution")
        if item["source"] == "local":
            store.update_local(conn, item["key"], {"caution": previous or ""}, "system:checker",
                               action="listing.auto_caution_clear", now=now, in_tx=True)
        else:
            store.set_override(conn, entry["url"], {"caution": previous}, "system:checker",
                               action="listing.auto_caution_clear", shipped=shipped, now=now,
                               in_tx=True)
        alerts.raise_once(
            conn, "renewed", item["key"], str(info["expiry_ts"]),
            f"{entry['name']}: a live registry lookup says {reg} was renewed until {until} "
            "under the same registration. The caution “" + AUTO_CAUTION + "” was removed.",
            listing_key=item["key"], meta={"url": entry["url"], "source": info["source"]},
            now=now, in_tx=True)
    return True


def manual_date_due(conn, reg, info, now=None):
    """Raise once per (domain, date) when a manual expiry is near."""
    now = int(now if now is not None else time.time())
    if info.get("source") != "manual" or info.get("expiry_ts") is None:
        return None
    days = (info["expiry_ts"] - now) // 86400
    if days < 0 or days > MANUAL_WARN_DAYS:
        return None
    day = time.strftime("%Y-%m-%d", time.gmtime(info["expiry_ts"]))
    return alerts.raise_once(
        conn, "manual_expiry", f"domain:{reg}", day,
        f"{reg}: the hand-typed expiry {day} in {domain.MANUAL_FILE} is {max(0, days)} day(s) "
        "away. Check the registry and update the file; once the date passes the page shows "
        "no expiry for this domain.", meta={"domain": reg}, now=now)
