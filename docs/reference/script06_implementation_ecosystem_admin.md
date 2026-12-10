# Script 06 — Global Grin Health: ecosystem admin, support inbox and accuracy checks (implementation)

> **Covers code as of:** 2026-11-24 — the uncommitted working tree on `add-ons` (base `09bc73d`)
> **Last verified:** 2026-11-24, PARTIAL — written against that working tree the same day: the constants, routes,
> CLI commands, nginx snippet text, systemd units, install/upgrade functions and cron lines quoted here were read
> from the source (`scripts/lib/06_stats_app/`, `06_lib_stats_admin.sh`, `06_lib_stats_nginx.sh`,
> `06_ecosystem_checker.py`, `08_lib_ecosystem_hide.sh`, `089_backup_restore.sh`). Nothing here has been run on a
> VPS. The package's suite (440 tests, 12 POSIX-only skipped) passed on Windows Python 3.14 the same day; that
> verifies the code, not this page
> **Product code last changed:** 2026-11-24 — `scripts/lib/06_stats_app/`, `scripts/lib/06_lib_stats_admin.sh`,
> `scripts/lib/06_lib_stats_nginx.sh`, `scripts/lib/06_ecosystem_checker.py`, `scripts/06_global_grin_health.sh`,
> `scripts/lib/08_lib_ecosystem_hide.sh`, `scripts/089_backup_restore.sh`, `scripts/08del_clean_all_grin_things.sh`,
> `grin-node-toolkit.sh`, `web/06_stats_map/` (uncommitted); `scripts/lib/06_node_submit_server.py` deleted
> **Scope:** the web admin of the Global Grin Health site (world stats vhost: `index.html`, `stats.html`,
> `ecosystem.html`), its public submit / support / report server, the hourly accuracy checks behind
> `ecosystem.html`, the public changelog and page notices, and how all of it is installed and upgraded. The
> collector, peer map, price feed and 06d Tiny Explorer are in [script06_implementation.md](script06_implementation.md).

**Status:** built, not VPS-tested. Owed: the VPS acceptance run in *Runbook → VPS acceptance* (an upgrade over a
live box and a fresh install).

Why it exists: the operator runs the content of the ecosystem page from one web screen instead of SSH menus —
hide, caution, verify, add and re-categorise listings (shipped ones included) so that the choice survives a
toolkit self-update; clean up a spam wave fast; read support messages without any email; and have checks catch a
listing that went bad (ownership change, dead market, stuck node) before a wrong fact stays on the page. It is not
a money path; the goal is that the page is accurate and consistent.

---

## 1. Architecture

### 1.1 Package layout

Everything is stdlib Python (no framework, no pip package; `requests` stays optional, for Tor checks only). Repo
source → deployed path:

| Repo | On the box | What |
|---|---|---|
| `scripts/lib/06_stats_app/gstats/` | `/usr/local/lib/grin-stats/gstats/` | the library: `config` (every path and env var, read per call), `db` (connect + numbered migrations), `urlkey`, `store`, `categories`, `community`, `blocks`, `inbox`, `audit`, `settings`, `auth`, `render`, `check_results`, `alerts`, `changelog`, `notices`, `publish`, `jsonfile`, `legacy_import`, `pagecsp`, `vhost`, `web` (router + threaded server shared by both servers) |
| `…/gstats/checks/` | same, subpackage | network checks: `http` (site probe, certificate issuer, title, parking, GitHub/Gitea/stock), `domain` (RDAP / whois / manual dates), `node` (tip + sync), `market`, `ownership` (detectors), `runner` (probe → store → alerts) |
| `…/admin_routes/` | same | one module per admin screen: `session`, `security`, `listings`, `categories`, `community`, `inbox`, `audit`, `notices`. Each exports `ROUTES = [(method, path, fn, flags)]` and is registered in `admin_server.py` |
| `…/public_server.py` | same | public server (systemd `grin-submit`) |
| `…/admin_server.py` | same | admin server (systemd `grin-stats-admin`) |
| `…/cli.py` | same, wrapper `/usr/local/bin/gstats-admin` | SSH administration + break-glass |
| `…/deploy_tools.py` | run from the toolkit checkout | `analytics`, `csp-snippet`, `check`, `patch-vhost` (page deploy and the one-time vhost edit; needs no database) |
| `…/tests/` | never deployed | unittest, stdlib only |
| `web/06_stats_map/admin/` | `/usr/local/lib/grin-stats/admin_www/` | the admin UI: `index.html`, `admin.css`, `js/{app,api,ui,table}.js`, `js/screens/<screen>.js`. Served only by the admin server, never copied to `/var/www` |
| `web/06_stats_map/stats/js/` | `/var/www/grin-stats/js/` | every public page script (see §3.5) |
| `scripts/lib/06_ecosystem_checker.py` | `/usr/local/bin/grin-ecosystem-checker` + the five shipped sidecars beside it | hourly cron entry; orchestration only (`--update`, `--init-db`, `--whois`, `--check-url URL`) |
| `scripts/lib/06_lib_stats_admin.sh` + `06_lib_stats_nginx.sh` | sourced by `06_global_grin_health.sh` | install / upgrade, units, config, crons, nginx (§6) |

A file outside the package root (the checker) finds the package through `_load_stats_package()`: the first of
`$GRIN_STATS_LIB`, `<own dir>/06_stats_app` (repo) and `/usr/local/lib/grin-stats` (box) that holds
`gstats/__init__.py`. `admin_server.py`, `public_server.py` and `cli.py` put their own directory on `sys.path`, so
they run under `python3 -I`.

### 1.2 Two servers, one database

| | Public server | Admin server |
|---|---|---|
| Unit | `grin-submit` (name kept from the old submit server) | `grin-stats-admin` |
| Listens | `127.0.0.1:5060` (`GRIN_SUBMIT_PORT`) | `127.0.0.1:5061` (`GRIN_ADMIN_PORT`); refuses to start on any address that is not a literal loopback (`localhost` included) |
| Reached through | nginx exact locations `/submit-token`, `/add-node`, `/support`, `/report` | nginx `/admin/` |
| Unit hardening | none (runs as root) | `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=full`, `ProtectHome` (runs as root) |

Both load `/opt/grin/grin-stats/config.env` through `EnvironmentFile` and share `/opt/grin/grin-stats/stats.db`
(WAL, `busy_timeout` 30 s) with the collector and the checker. Connections are autocommit; every multi-statement
write is one `BEGIN IMMEDIATE` transaction (`db.tx()`), so no checker run holds the write lock for its length and a
submission made while the checker probes is never lost (the old checker rewrote `community_nodes.json` after a
~30 s probe and dropped anything submitted meanwhile).

Both take the client address from `X-Real-IP` only. The peer is always nginx on loopback, and nginx sets the header
after the Cloudflare real-IP step (§3.2); `X-Forwarded-For` is ignored and blanked by nginx on the new locations.

### 1.3 Check and render are separate

- **Check** (`grin-ecosystem-checker --update`, hourly cron): DNS-seed TCP checks, node API probes, site / repo
  probes, certificate issuers, RDAP refresh, market probes. Results are stored per URL key in `eco_check` (last
  result; `kind` = service | node | seed | market) and `eco_check_hourly` (one row per hour, kept 35 days, used for
  uptime). Only the full run writes `eco_setting checker_last_run`.
- **Render** (`gstats.render.render_now`): builds `ecosystem.json`, `changelog.json` and `notices.json` in the page
  data dir (`/var/www/grin-stats/data`) from the store and the last stored results, with no network call. Every
  admin mutation renders at once, so a change shows on the page in well under a second; the checker writes its
  output through the same code, so the two can never disagree.
- **Re-check one row** (admin button or `--check-url URL`): site + certificate + cached expiry (no RDAP call), store,
  render. It moves that row's `checked_ts`, never `checker_last_run`.
- Every JSON file is written atomically: a per-writer `mkstemp` in the target dir, mode 0644 (nginx reads it),
  `os.replace`, unlink on failure — concurrent renders never publish a torn file.

### 1.4 Data model

All mutable state is in `stats.db`. Schema version lives in `eco_schema_version` (not `PRAGMA user_version`,
because the file is shared with the collector). A new column or table is a new numbered migration in
`db.MIGRATIONS`; migration 1 is never edited. Migrations run on first connect.

| Table | Holds |
|---|---|
| `eco_override` | per shipped URL key: `hidden`, `caution`, `verified`, `name`, `category`, `sort` (NULL = inherit), plus `shipped_hash` of the entry it was made against |
| `eco_local_entry` | listings added in the admin (not in the shipped JSON) |
| `eco_category` | per category: display name (rename) and sort order |
| `eco_community_node` | submitted / imported community nodes: url, net, verified, fail_count, ip_hash, source |
| `eco_block` | domain blocks (registrable domain + subdomains) and sender blocks (`kind=ip_hash`), with expiry |
| `eco_setting` | key/value: `submissions_paused`, `admin_allow_cidrs`, `admin_require_totp`, `admin_idle_minutes`, `checker_last_run`, … |
| `eco_audit` | every operator / system change: ts, actor, action, target, before JSON, after JSON, batch id |
| `eco_inbox` | support messages, reports, system review items |
| `eco_rate_event` | per-sender-hash events for the public limits |
| `eco_check`, `eco_check_hourly` | check results (§1.3); `eco_check` also keeps `final_host`, `cert_issuer`, `seen_issuers`, `title_hash`, `title_text` |
| `eco_alert` | dedup of system alerts: (kind, subject, signature) |
| `eco_notice` | page banners |
| `eco_import` | one row per imported legacy file |
| `adm_user`, `adm_session`, `adm_login_log`, `adm_lockout`, `adm_throttle` | admin accounts (scrypt hash, TOTP secret), sessions (only a hash of the id is stored), every login attempt, per-(user, source) lockouts, the global brake |

**Legacy files, imported once.** `community_nodes.json` → `eco_community_node` and `ecosystem_hidden.json` →
`eco_override (hidden = 1)`, each in one transaction with its `eco_import` row; then the file is renamed
`<name>.imported` and never read again. A file that cannot be read or parsed stays where it is, un-renamed, with a
WARN on every run, and is imported once fixed. A file that reappears after its import is WARNed and ignored. The
import runs from `--init-db`, every checker run and public-server start, whichever comes first.

### 1.5 Shipped vs local: the merge

- The shipped sidecars (`06_ecosystem_sites.json`, `06_ecosystem_dev.json`, beside the checker in `/usr/local/bin`)
  stay the read-only upstream default; a self-update replaces them. Removing a site for every operator stays a git
  edit of those files.
- Effective listing of a URL key = shipped entry with the override's non-NULL fields laid over it, then every local
  entry. `caution ''` means "cleared"; `verified 0` drops a shipped verified flag.
- The URL key is scheme + host lower-cased, trailing slash stripped (`gstats/urlkey.py`, the one copy).
- **Upstream changed.** An override keeps the hash of the shipped entry it was first made against; later edits do
  not recompute it. When an update changes that entry the listing carries `upstream = 'changed'` (or `'removed'`
  when the entry is gone) and the admin shows it, instead of silently picking a side. *Accept upstream* re-bases the
  override on the new entry; *Reset* drops the override.
- Category rename changes only the display name (entries keep their key); typing the shown name of a renamed
  category files under its key. `Exchange` and `Development progress` cannot be renamed (the page script keys on
  them). The env-defined Toolkit group is not an admin category and sorts last.

### 1.6 Audit and undo

- Every admin, CLI and system change writes an `eco_audit` row with the whole row before and after. Actors:
  `admin:<user>`, `cli:<login user>`, `system:checker`, `system:import`, `token:remove-node`.
- **Undo** writes `before` back, and refuses (409, conflict) unless the row still equals the audited `after`, so it
  never discards a later edit; *Force undo* overrides that and needs step-up. A restore is an UPDATE when the row
  exists, else a plain INSERT, so undo can never delete a newer row through a unique key (a node re-submitted after
  its removal stays a conflict even with force). Checker-owned columns (`fail_count`, `last_check_ts`) are neither
  compared nor rolled back. An undo is itself audited and can be undone (redo).
- Bulk actions write one row per target plus a batch id; **undo batch** is all-or-nothing and needs step-up.
- Undo of a security setting (`admin_allow_cidrs`, `admin_require_totp`) needs a fresh step-up.
- Not undoable: `system:import` rows, and inbox deletions (the audit row deliberately keeps no message text or
  contact: deleting is how abusive text is purged).
- Not audited: mark read / archived / unread, CLI `unlock` / `set-password` (`adm_*` tables are not audited).

---

## 2. Public endpoints and limits

Server `public_server.py`; nginx zone `grin_submit` (10 r/m per address) on all of them.

| Route | Purpose | Limits |
|---|---|---|
| `GET /submit-token` | HMAC challenge token (15-minute windows), required by every POST | burst 5 |
| `POST /add-node` | community node submission; probed, network detected by genesis hash | body ≤ 2 KiB; 2 per sender per hour; 50 nodes per network; honeypot; duplicate of a curated or existing node refused; domain block → 403 |
| `POST /support` | message to the operator → inbox | body ≤ 4 KiB; message ≤ 2,000 chars, contact ≤ 200; honeypot field `website` (fake 200) |
| `POST /report` | Support dialog with a listing picked in "About" → inbox (kind `report`) | as `/support`, plus `url_key` ≤ 500, normalised |
| `DELETE /remove-node?token=&url=` | deprecated, not proxied by nginx (local only); constant-time token compare, logs a WARN on use | needs `GRIN_SUBMIT_TOKEN` |

- **Submit is instant.** A new node shows on the next render (seconds) with **⚠ user submitted · not verified**
  until an admin verifies it. Messages never reach a page and nothing is ever emailed; there is no off-box ping
  either — the admin header's unread count is the only notice (operator decisions).
- **Support / report limits:** 3 stored messages per sender per 24 h across both kinds; the same message from the
  same sender within 30 days → 409 "You already sent this message." (another sender with the same text is stored);
  60 stored messages per hour from all senders together → 429 `busy`.
- **Pause** (`eco_setting submissions_paused`; admin Community screen or `gstats-admin pause`): all three POSTs answer
  503 with "Submissions are temporarily closed…", checked before the rate limit; `/submit-token` stays up.
- **Blocks:** a sender block (`ip_hash`, 1–365 days) refuses all three POSTs with 403; a domain block refuses
  `/add-node` for that registrable domain and its subdomains.
- **Node probe safety:** a non-onion host must resolve only to globally routable addresses (IPv4-mapped unwrapped),
  no redirect is followed, the answer is read up to 64 KiB, a non-object JSON answer is a rejection. DNS rebinding
  between the check and the connect remains possible.
- **IP privacy:** only a salted HMAC of the address is stored (`GRIN_STATS_IP_SALT` in config.env; the admin shows
  its first 10 characters). Without the salt nothing identifying is stored, sender blocks cannot match and the
  per-sender limits run in memory with a per-process key (lost on restart). The journal never prints the address.

The public form (`js/support.js`, a native `<dialog>` opened from the header's Support button and from each row's
report button) fetches `/submit-token` right before the POST, says plainly that messages go to the site operator,
that there is no email reply, and to leave a contact to be answered; a paused 503 shows the server's text.

---

## 3. Admin access and security

The admin is a **public login page at `https://<stats domain>/admin/`** on the same vhost as the pages (operator
decision: no separate hostname). Because anyone can reach it, it is hardened in layers, in request order.

### 3.1 nginx

| Location | Rule |
|---|---|
| `= /admin` | `return 404` (else nginx's 301 to `/admin/` would reveal the admin to a gated source) |
| `= /admin/api/login` | zone `grin_admin_login` 5 r/m, burst 3 |
| `/admin/` | zone `grin_admin` 60 r/m, burst 30 |
| both | proxy to 5061, `Host $host`, `X-Real-IP $remote_addr`, `X-Forwarded-For ""`, body ≤ 8 KiB, `ssi off` (the server block has `ssi on` and SSI also parses proxied HTML), `proxy_intercept_errors on` + `error_page 404 = @admin_404` (nginx serves its own plain 404) |

Zones are created only through `nginx_ensure_rate_limit_zone(s)` (`script06-submit.conf`, `script06-admin.conf`).
nginx adds no `X-Robots-Tag` / `Cache-Control` of its own: an `add_header` without `always` covers 2xx/3xx only and,
paired with `proxy_hide_header`, would strip the app's copy from 4xx answers. `robots.txt` does **not** name
`/admin/` (it is public and would name the path the allow-list gate hides); nothing links to it and every admin
answer carries `X-Robots-Tag: noindex, nofollow`.

### 3.2 Real client IP behind Cloudflare

The live stats site is behind Cloudflare (seen 2026-11-22: `Server: cloudflare`, `CF-RAY` on `/` and
`/ecosystem.html`). Without a real-IP step every visitor would share a few edge addresses, so per-IP limits,
lockouts, sender hashes and *Block sender* would hit everyone behind that edge. The installer calls
`nginx_ensure_cloudflare_realip` (writes `set_real_ip_from` for each published CF range + `real_ip_header
CF-Connecting-IP`) and includes `cloudflare-realip.conf` at server level from the locations snippet, unless the
vhost already includes it. The header is trusted only when the TCP peer is a Cloudflare range; a direct hit keeps
its own address. No `real_ip_recursive`, no trust in `X-Forwarded-For`. If the range list cannot be fetched the
apply WARNs and per-IP controls key on the proxy until it is.

A Cloudflare range is not proof of origin: anyone can send through Cloudflare with any `CF-Connecting-IP` it
accepts. The per-IP lockout and the allow-list are only as strong as that header; the global brake and TOTP are what
bound a distributed attacker. Further hardening, not built: firewall 80/443 to the CF ranges and/or Cloudflare
Authenticated Origin Pulls.

### 3.3 Admin server gates and login

1. **Network gate** — `eco_setting admin_allow_cidrs` (space-separated CIDRs; empty = off). Any other source gets
   nginx's own 404 for every path, the login page included, byte-identical to a missing page; unknown HTTP methods
   and built-in errors get the same 404. A non-empty list with no valid entry admits nobody (fails closed). IPv4-
   mapped IPv6 is unwrapped. Set only by `gstats-admin allow` or `POST /admin/api/security/allow` (step-up; refuses a
   list that excludes the caller's own address).
2. **Path** must start `/admin/`.
3. **Host** must equal `STATS_DOMAIN` (port stripped, case-folded, constant-time); otherwise 421. With
   `STATS_DOMAIN` unset every request is refused.
4. **API**: session cookie, CSRF, step-up where flagged.

**Login** (`gstats/auth.py`):
- scrypt (n = 2^15, r = 8, p = 1); password 12–1,024 characters; at most 2 password checks run at once, an attempt
  that waits more than 5 s for a slot gets 429 and is logged `busy` (bounds memory under a burst).
- Lockout per (typed username, source): 5 failures in 15 min → 429 for 15 min. The lock check, the brake slot and a
  provisional failure are taken in one transaction before scrypt, so a parallel burst gets exactly 5 password checks.
- **Global brake:** more than 50 credential failures in an hour from all sources → for an hour, one login attempt
  per 10 s for everyone (re-armed by further failures over the threshold). It makes distributed guessing useless;
  a sustained attack also starves the operator's web login, by design — recovery is SSH (`unlock --all`).
- Every credential failure answers the same 401 "Invalid username, password or code." with matching timing (a dummy
  scrypt for an unknown user): unknown user, wrong password, disabled user, missing / wrong / replayed TOTP.
- **TOTP** (RFC 6238, SHA1, 6 digits, 30 s, ±1 step): sent in the same request as the password (no two-step
  oracle); each code is single-use within its window, shared with step-up. Enrolled through the CLI, which prints an
  `otpauth://` URI and the text secret (no QR) and stores the secret only after a valid confirming code. **Strongly
  recommended**: `set-password` offers it on a terminal. `gstats-admin require-totp on` makes it mandatory (a user
  without TOTP is then refused until enrolled). Recovery is the CLI over SSH, never email.
- Every attempt, failed or not, is one `adm_login_log` row (source hash, reason), kept 180 days, readable at
  `GET /admin/api/security/logins`.

**Sessions:** cookies `__Host-gstats_sid` (HttpOnly) and `__Host-gstats_csrf` (readable by the UI), both
`Path=/; Secure; SameSite=Strict`. Idle timeout `admin_idle_minutes` (default 30, clamped 5–1,440), cap 24 h from
login. The idle clock moves on login, step-up and every non-GET API call, and on the UI's activity ping, which is
sent only on real input (pointer, key, touch, wheel) — never on background requests. Login deletes the session the
request carried and issues a new id and CSRF token. A password change, TOTP change or reset signs that user out.

**CSRF:** every non-GET needs header `X-CSRF-Token` equal to the cookie (and to the session's token when logged in)
and `Content-Type: application/json` (else 415), which forces a preflight; the admin sends no CORS headers.

**Step-up** (password + TOTP if enrolled, valid 300 s, failures share the login lockout): remove all submitted in the
last N hours, undo batch, block a domain *and* remove its nodes, force undo, undo of a security setting, allow-list
change.

**Response headers** on every admin answer except its 404: CSP `default-src 'self'; script-src 'self'; object-src
'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`, `X-Robots-Tag: noindex, nofollow`,
`Cache-Control: no-store`, `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`. The UI has no inline
script or handler and builds DOM with `textContent` / attributes only; links are `#/listings?q=` +
`encodeURIComponent` or a URL tested against `^https?:`.

### 3.4 Same-origin risk and the page CSP

The admin shares its origin with the public pages, which render submitted data (node hosts, listing names) and load
Google Analytics. Any script that runs on a public page runs on the admin's origin: it can read the CSRF cookie and
drive every admin API while the operator is logged in — `SameSite`, CSRF and the admin CSP do not help against a
same-origin script. The operator kept the admin on the stats vhost, so the public pages now carry a CSP with no
inline script, and every rendered field was audited for escaping (two stored XSS paths were found and closed, see
Build notes).

### 3.5 Page CSP: external files, not hashes

Every inline `<script>` and all inline event handlers were moved out of the pages into `js/`: `index.js`,
`stats.js`, `ecosystem.js` (the pages' own code), `header.js` (nav, broken-logo hide), `support.js`, `notices.js`,
`changelog.js`, and `ga.js` (gtag setup; reads its measurement ID from its `data-ga-id` attribute, so the tag line is
the async loader + `<script src="js/ga.js" data-ga-id=…>`).

**Why not hashes:** the deploy rewrites the pages (the `__SITE_URL__` substitution, the Google tag), so a hash list
would have to be recomputed on every deploy and GA change, and a stale list blanks a page silently. External files
keep one fixed policy per GA setting.

Policy (`gstats/pagecsp.py`, sent from `location /` through `grin-stats-page-csp.conf`):
`default-src 'self'; script-src 'self' [https://*.googletagmanager.com]; style-src 'self' 'unsafe-inline';
img-src 'self' data: [GA hosts]; font-src 'self'; connect-src 'self' [GA hosts]; object-src 'none';
base-uri 'self'; form-action 'self'; frame-ancestors 'self'` — the bracketed hosts only when a GA ID is configured.
Styles keep `'unsafe-inline'` (style attributes, `<style>` blocks, Leaflet's inline positioning; a style cannot run
script). The GA ID must match `^G-[A-Z0-9]{4,20}$`; any other value (hand-edited, CRLF, an old `UA-` ID) WARNs and the
pages deploy without the tag rather than failing every apply.

`deploy_tools.py check` audits the deployed pages against the policy; if they ever fail it (a page edited by hand),
the policy is sent **Report-Only** with a WARN, so the console names the problem and the site keeps working.

`location /js/` sends `Cache-Control: no-cache`: Cloudflare caches `.js` by default and would serve an old script
beside a new page for hours after an update; with `no-cache` Cloudflare does not cache it and browsers revalidate by
ETag (a cheap 304).

**Cloudflare Rocket Loader** is on for the live site (seen by `curl`: every `<script>` retyped and re-executed by
`/cdn-cgi/…/rocket-loader.min.js`). The loader re-creates each script from its attributes (no `eval`, no
`new Function`), so same-origin files pass `script-src 'self'`: a local walk with the pages rewritten as Rocket
Loader does, served with the real GA policy, showed 0 CSP violations and every script working. If Cloudflare's Bot
Fight Mode / JS detections is turned on later, its inline script is blocked: that blinds the bot detection only
(console error); the pages keep working.

---

## 4. Admin screens

Nav: Listings · Categories · Community · Notices · Audit · Inbox (with unread count). Every list fits a phone without
sideways scroll (cells wrap inside `.table-wrap`).

| Screen | Does |
|---|---|
| Listings | one table of shipped + local listings: status, name, category, source (`shipped` / `local`), badges, checked time + uptime. Row actions: hide/show, caution (text ≤ 300), verified, edit (name / category), re-check, Reset (drop the override), Accept upstream, delete (local only). *+ Add site*: https required (http only for `.onion`), duplicate across all sources refused, category typo suggestion (edit distance ≤ 2). A local listing's address cannot be edited (delete + re-add). Filter *Needs review*: parked, redirects away, unmaintained, manual date due |
| Categories | rename (display only), reorder with up/down + Save order |
| Community | verify / unverify, remove; **Remove all submitted in the last N hours** (N 1–720, Count previews; removes only submitted *unverified* nodes; one batch, undoable; step-up); block domain (URL or bare domain, optionally removing its nodes — step-up); unblock; pause / resume submissions |
| Notices | page banners (§5.6) |
| Audit | every change, per-row Undo / Force undo, per-batch undo; hashes cut to 10 characters |
| Inbox | filters new / read / archived × support / report / system; mark read, archive, delete; *Open listing* for reports and system items (links `#/listings?q=<host>`; community-node reports live on the Community screen); *Block sender* (1–365 days; refused for a message stored without a sender hash) |

The login log and the allow-list have API routes but no screen yet (§9).

---

## 5. Accuracy checks: what each state, badge and alert means

### 5.1 Row state and freshness

- `ok` stays the raw last probe; `state` is what the page shows: **up**; **unstable** (amber `~`: it was up before
  and fewer than 3 consecutive checks failed); **down** (3 in a row, or never seen up); **pending** (neutral `·`
  "Not checked yet": never probed, or its stored result is more than 2 h older than the last full run — it was
  hidden or removed and is shown again). The summary counts unstable as up and leaves pending out. Seeds have no
  damping (per-IP ✓/✗).
- `updated` = `checker_last_run` (the last full hourly run); empty before the first run, never "now", never a
  single-row re-check. The page shows a **stale banner** when it is more than 2 h old by the visitor's clock.
- Uptime = successful / stored checks over the last 7 d and 30 d before `updated`; the page shows the 7 d figure
  (both on hover).
- Expiry dates carry their source (`rdap` | `whois` | `manual`); manual dates show "(manual)". A passed manual date
  is dropped (shown "—"), never reported as expired.

### 5.2 Ownership-change detectors (http listings; repos and shops skipped)

Each raises one `system` item in the inbox, deduplicated through `eco_alert`. A failed probe or an unreadable field
keeps the stored baseline, so a site that is merely down never looks changed.

| Alert | Fires when | Notes |
|---|---|---|
| redirect | the final host's registrable domain differs | www → apex, http → https or a path change is not one; co.uk-style and github.io-style suffixes handled; clears when gone |
| title | the normalised new title shares no word of ≥ 3 characters with the old one | non-Latin titles compared letter by letter; a side with nothing comparable never alerts |
| parked | for-sale / parking phrases, or the site lands on a known parking host | phrases count in the body only when the whole page fit in 64 KiB (parking pages are small); on larger pages only the title is searched; clears when gone |
| expired | a **live** RDAP/whois answer gave an expiry at or before its own time | also sets the caution **"Domain expired — under review"** (actor `system:checker`, audited, undoable), once per expiry date; never replaces an existing caution; once the admin clears it the same date never sets it again. Manual dates never trigger it |
| renewed | the listing still carries the checker's own caution and a **live RDAP** answer gives an expiry after the lapsed date with a registration date at or before it | removes the caution (actor `system:checker`, action `listing.auto_caution_clear`, audited, undoable, public changelog "caution cleared"), restoring the value the listing had before; one item per new expiry date. A caution the admin rewrote is never touched; a whois answer never clears it (whois gives no registration date) |
| reregistered | as *renewed*, but the registration date is after the lapse or missing | the domain may have been dropped and caught by someone else: the caution **stays**, one item per new expiry date asks the admin to check who runs the site |
| manual date due | a hand-typed expiry is ≤ 30 days away and not passed | one item per (domain, date), seeds included; Listings badge "manual date in N d" |

**Certificate issuer change raises no alert of its own** (operator decision): a CA switch alone is mostly a hosting
or CDN move (Cloudflare Universal SSL rotates across several CAs, ACME clients fall back to ZeroSSL), while a new
owner usually keeps Let's Encrypt. The issuer organisation is still recorded per site (last 6 kept, legal-form words
dropped, so renewals and intermediate rotations are not changes) and shown on the Listings row, and any redirect /
title / parked / expired item raised within 14 days of a change names it ("The HTTPS certificate issuer also changed
on <day>, from X to Y.").

### 5.3 Node sync

The tip per network is the highest healthy height that a **second** healthy node backs within 60 blocks, taken from
curated + verified nodes when any of them is healthy. Nothing backed → no sync label on any row (unknown, never a
claim; trade-off: two curated nodes > 60 apart with no third healthy node get no label). `blocks_behind` 0 →
"synced"; > 10 → amber "N blocks behind"; > 60 → `sync: stuck` and shown down. Display only: community auto-removal
counts raw probe failures (168 consecutive failed hourly checks ≈ 7 days).

Community nodes are probed with the same guard as submissions (public addresses only, no redirect, ≤ 64 KiB, tip
height integer-only). Curated nodes use the plain opener.

### 5.4 Unmaintained

`github` / `gitea` rows whose newest of last release and last commit is more than 365 days before `updated` get an
**unmaintained** badge. The commit is fetched only when the release is older than that (≤ 1 extra API call per such
repo). A needed commit lookup that failed (GitHub's unauthenticated 60/h limit shared by the box; Gitea's fixed
`sha=main` on a `master` repo) is unknown → no badge. `GITHUB_TOKEN` in config.env raises the GitHub limit.

### 5.5 Markets

One adapter per exchange with a documented public API, keyed by registrable domain (`market.ADAPTERS`). Today only
**Gate.io** (`gate.com`, `gate.io`; pair `GRIN_USDT`): 24 h volume, last trade time (`limit=1`; Gate's default window
is 30 days, so an empty list means no trade in 30 days), deposit status per chain. Every other exchange shows
**"market not checked"** — never a guess. No trade for 30 days → amber "⚠ no trade in 30 d" badge + one inbox item,
cleared when it trades again. A failed trades call is *unknown* ("last trade unknown"): it neither raises nor clears.
A run where every call failed stores nothing, so the last result and its time stay. Hourly only, not part of the
single-row re-check. Adding an exchange = one function in `checks/market.py` + an `ADAPTERS` entry.

### 5.6 Network politeness

Per hourly run: one GET (≤ 64 KiB, ≤ 20 s total read budget, redirects followed only to public addresses — a refused
target is reported as the landing host and trips the redirect alert) + one TLS handshake per https listing; ≤ 2
GitHub/Gitea calls per repo; 3 Gate.io GETs (10 s, ≤ 256 KiB, no redirects); RDAP at most once a day per domain with
1 s spacing. User-Agent `grin-ecosystem-checker/1.0` (RDAP: the urllib default) — nothing about the operator.

### 5.7 Changelog and notices

**Public changelog** (`changelog.json`, collapsed card on `ecosystem.html`, 10 per page + Show more, hidden while
empty): newest first, 100 kept, written from `eco_audit`. Events: added, removed, hidden, shown, **caution set**,
caution cleared, verified, unverified — for listings (admin and CLI hide/unhide) and verify/unverify of community
nodes. A caution appears as "caution set" **only, never its text** (operator decision; the text stays on the listing
row itself). A Reset publishes what it visibly undid; an undone action drops out, a redo counts. Never published:
actor, ids, hashes, inbox, settings, blocks, edits, community removals. A community node appears by host only.

**Notices** (`notices.json`, banner on `stats` / `index` / `ecosystem`, per notice any subset): level info | warn,
text ≤ 300 (plain text everywhere, control characters refused), start (default now) and a required end (≤ 1 year
span), time input UTC `YYYY-MM-DD HH:MM`, at most 50 notices kept. Only notices with `end > now` and `start ≤ now + 2 h` are
published; the page repeats `start ≤ now < end` against the visitor's clock every minute and re-fetches the file
every 10 minutes (a deleted notice leaves open pages within 10 min). Add / edit / delete are audited and undoable;
no step-up.

---

## 6. Install, upgrade and self-apply

### 6.1 What the apply does (`stadm_apply`)

1. `stadm_ensure_config` — config.env must exist. Generates `GRIN_STATS_IP_SALT` once (never rotated: rotating
   orphans every stored hash and sender block), ensures `GRIN_SUBMIT_TOKEN` (keys the challenge tokens) and
   `GRIN_SUBMIT_PORT`, fills `STATS_DOMAIN` from the vhost's `server_name` when empty, `chmod 600`.
2. Package: copied into a fresh directory beside the live one, checked, then swapped (never `tests/`, no
   `__pycache__`); admin UI to `admin_www/`.
3. Checker + the five sidecars to `/usr/local/bin`.
4. If `grin-submit` still runs the old `/usr/local/bin/grin-node-submit`, it is stopped for the import (restarted if
   the import fails), so no submission lands in `community_nodes.json` after it is imported.
5. `grin-ecosystem-checker --init-db` — migrations + the one-time import.
6. `/usr/local/bin/gstats-admin` wrapper (loads config.env, then `python3 -I cli.py`).
7. Units `grin-submit` (`python3 -I …/public_server.py`) and `grin-stats-admin` written, enabled, restarted; the old
   `grin-node-submit` binary removed.
8. Page deploy (`_deploy_stats_pages`, the one path used by Install, Setup Nginx, the GA re-deploy and upgrades):
   pages + every `js/*.js`, Google tag via `deploy_tools analytics`, CSP snippet.
9. nginx (`stadm_nginx_apply`): `nginx -t` pre-check (an already-failing config is left untouched and its error
   shown); every file the apply may write is saved (vhost, `grin-stats-locations.conf`, `grin-stats-admin-proxy.conf`,
   `grin-stats-page-csp.conf`, `cloudflare-realip.conf`, both zone files); zones, real-IP list and snippets written;
   one-time vhost edit; `nginx -t`; reload. Any failure puts **every** file back (or removes it if it did not exist)
   and nginx is not reloaded. A copy of the pre-edit vhost stays at
   `/opt/grin/grin-stats/nginx-grin-stats.before-upgrade`.
10. Cron lines rewritten in place when Live Updates are on: ecosystem `flock -n <data>/grin_ecosystem.lock` (an
    overrunning run makes the next skip), daily whois `flock -w 1800` on the same lock.
11. Render — except on a box upgraded from before the check store (`gstats-admin status` → `check_rows=0`) that
    already has an `ecosystem.json`: that live file is kept (the new page reads the old format) and one checker run
    starts in the background under the cron lock, only while Live Updates are on. A fresh install renders.

**The one-time vhost edit** (`gstats/vhost.py`, `deploy_tools patch-vhost`): in each server block serving the web
root it removes `location /`, `= /support`, `= /report` and adds `include /etc/nginx/snippets/grin-stats-locations.conf;`;
certbot's redirect block and `/submit-token` / `/add-node` / `/api/*` are untouched; idempotent. A hand-edited
`location /` body is reported on stderr (`[WARN] … Its body was: …`) and replaced by the snippet's. The parser
honours escaped quotes, skips `${var}`, treats `#` as a comment only at a token start, and counts only a live include
line. The vhost generator for new installs writes the include itself. Every owned location then lives in the
snippet, rewritten on every apply — edit the generator in `06_lib_stats_nginx.sh`, not the file on the box.

### 6.2 When it runs

- **Install (1)** and **Setup Nginx (5)** in Global Grin Health (Network Stats). Setup Nginx writes its stamp only
  when the runtime install succeeded.
- **Automatically after any toolkit update** (`stadm_auto_upgrade`): it hashes every file this product deploys
  (package, `web/06_stats_map/`, the 06 script + both libs, checker, sidecars) and runs the apply when the hash
  differs from `/usr/local/lib/grin-stats/.toolkit_stamp`. Called from the toolkit start (`06 --apply-upgrade`,
  before the main menu — this covers the first update, which the old self-update installs), Global Grin Health's
  own start, and hub 08 Self-Update after the copy. Quiet when nothing changed, the site is not installed, or not
  root. A failed apply writes no stamp and retries on the next start.
- **First admin user:** after an apply with no admin user, on a terminal, it asks once (`n` skips; never without a
  tty). The TOTP secret goes straight to the terminal — nothing logs it; clear the screen afterwards and never paste
  it anywhere.

### 6.3 Menus

- **Global Grin Health (Network Stats) → `8) Admin Web`**: login URL, service state, admin users, unread inbox;
  `1` create user / set password (TOTP offered), `2` unlock all logins (lockouts + brake), `3` restart the admin
  service. Everything else: `gstats-admin` over SSH.
- **Status (6)** shows both service lines and the community / hidden / inbox / admin-user counts from
  `gstats-admin status`.
- **Hub 08 → `E` Ecosystem Page Entries** (`scripts/lib/08_lib_ecosystem_hide.sh`): same menu as before, now a front
  end to `gstats-admin list|hide|unhide` followed by `gstats-admin render`, so a change shows at once and lands in
  the audit (and the changelog) like a web change. `r` runs the checker under the cron's lock (a running hourly
  check is reported, not an error). A clear message when the CLI is not installed. It no longer writes
  `ecosystem_hidden.json`.

---

## 7. CLI reference (`gstats-admin`, as root)

| Command | Does |
|---|---|
| `set-password <user> [--totp\|--no-totp]` | create a user or set a new password (getpass on a terminal, else one line of stdin; never argv). Offers TOTP on a terminal; re-enables a disabled user; signs the user out on change |
| `totp-reset <user> [--enrol]` | remove (and re-enrol) TOTP |
| `unlock <user>` \| `--all` | clear that user's lockouts \| every lockout and the global brake. Never re-enables a disabled account |
| `allow <cidr…>` \| `--clear` \| `--show` | add to the admin allow-list (break-glass: never drops the others) \| empty it (gate off) \| show it |
| `require-totp on\|off\|show` | make TOTP mandatory for every login; `on` lists users who would be locked out |
| `pause` \| `resume` | close / reopen `/add-node`, `/support`, `/report` |
| `hide <url>` \| `unhide <url>` | hide / show a listing (override, or a local entry's flag); audited; run `render` to show it now |
| `list [--hidden]` | `idx<TAB>H\|-<TAB>category<TAB>name<TAB>url` (overrides with no shipped entry last) |
| `render` | rebuild `ecosystem.json`, `changelog.json`, `notices.json` now |
| `status` | `key=value`: `community_mainnet`, `community_testnet`, `community_unverified`, `listings_hidden`, `listings_local`, `inbox_new`, `admin_users`, `check_rows`, `submissions_paused` |

Settings, listing changes, `allow`, `require-totp` and `pause` write an audit row with actor `cli:<login user>`
(`SUDO_USER` first). There is no CLI for removing a community node — use the Community screen (the deprecated local
`DELETE /remove-node` still works for now).

---

## 8. Backup, restore and cleanup

- **089 Backup:** `stats.db` holds the stats **and every admin choice** (overrides, local entries, categories,
  community nodes, blocks, inbox, audit, users). It is snapshotted with the sqlite3 CLI's online backup, falling back
  to `gbe_snapshot_db` (python3's online backup) when the CLI is absent — a plain copy would miss the WAL. The hidden
  list is therefore archived now (it used to be a separate JSON file 089 did not take).
- **089 Restore** of `stats.db` stops `grin-submit` and `grin-stats-admin`, removes the live `-wal` / `-shm`,
  replaces the file, restarts both.
- **08del** removes `/usr/local/lib/grin-stats`, `/usr/local/bin/gstats-admin` and the five sidecars; the units,
  `grin-stats-*.conf` snippets and `script06-admin.conf` are caught by its existing globs.
- A self-update keeps every local change: they live in `stats.db`, the shipped JSON is only the default.

---

## Runbook

### Tests

```
<python> -I -B -m unittest discover -s scripts/lib/06_stats_app/tests -t scripts/lib/06_stats_app
```
On this Windows box `<python>` is the pythoncore-3.14 interpreter (memory `reference_local_python_path`); the 12
`test_stadm_shell.py` tests (real shell functions against a sandbox with stubbed nginx / systemctl / crontab) run
only on POSIX — use WSL. `test_golden.py` re-runs the original checker from git `09bc73d` each time and requires
the output to be byte-identical apart from the known added fields; node-based page tests skip without `node`.
Also: `bash -n scripts/06_global_grin_health.sh scripts/lib/06_lib_stats_*.sh scripts/lib/08_lib_ecosystem_hide.sh`,
`node --check` on every `web/06_stats_map/**/js/*.js`.

### Troubleshooting

- Locked out of the web admin: `gstats-admin unlock <user>` or `--all`; a gate that shuts you out:
  `gstats-admin allow <your CIDR>` or `--clear`; lost authenticator: `gstats-admin totp-reset <user> --enrol`.
- Every admin request 421 / refused: `STATS_DOMAIN` in config.env is empty or differs from the Host.
- Service logs: `journalctl -u grin-stats-admin -n 50`, `journalctl -u grin-submit -n 50`; checker:
  `/opt/grin/logs/grin_ecosystem.log`.
- A page "Not checked yet" everywhere after an install: no full run yet — Import Data → ecosystem run, or wait for
  the hourly cron.

### VPS acceptance (not yet run)

Nothing here has been run on a VPS. The first real `nginx -t`, the first Python 3.11 run (Debian 12) and the first
SQLite 3.37–3.40 run happen here (the suite is green on 3.12 and 3.14; static scans for newer syntax are clean).

1. **Before the update, as root:** take a rollback set —
   `B=/root/rr-rollback; mkdir -p $B && cp -a /opt/grin/grin-stats $B/opt-grin-stats && cp -a /var/www/grin-stats $B/www-grin-stats && cp -a /etc/nginx/sites-available/grin-stats $B/vhost && cp -a /etc/systemd/system/grin-submit.service /usr/local/bin/grin-node-submit /usr/local/bin/grin-ecosystem-checker $B/ && crontab -l > $B/crontab`
   (stop `grin-submit` for the copy if `stats.db` must be exact, or use 089 Backup). Confirm `nginx -t` passes now.
2. Commit + push, hub 08 → Self-Update on the box, then **restart the toolkit**: the apply runs before the main menu.
   Expect `Generated GRIN_STATS_IP_SALT`, `Imported N row(s)` for both legacy files, both services restarted,
   `nginx: /admin/, … applied`, `First ecosystem check started in the background`. Answer the first-admin prompt
   (enrol TOTP; clear the screen after).
3. **Check:** `nginx -t`; `systemctl status grin-submit grin-stats-admin`; `gstats-admin status` (community / hidden
   counts as before; `check_rows` > 0 after 1–2 min); `ls /opt/grin/grin-stats/*.imported`; `curl -sI https://<domain>/`
   shows `Content-Security-Policy`; `curl -sI https://<domain>/js/index.js` shows `Cache-Control: no-cache`; in a
   browser (Rocket Loader on) open all three pages with the console open: no CSP violation, charts / map / ecosystem
   rows / Support dialog work; ecosystem page unchanged at first, fresh states after the background check;
   `robots.txt` has no `/admin/`; `crontab -l` shows `flock`. Re-open the toolkit: no apply runs (stamp current).
4. **Admin:** log in at `https://<domain>/admin/` (or through an SSH tunnel). Hide / caution / add / category each
   show on the page at once. Spam drill: submit 5 nodes from a test domain → Remove recent + Block domain → undo the
   batch. Support message round trip. Optionally `gstats-admin allow <your CIDR>` and confirm another address gets a
   plain 404 on `/admin/` and `/admin`.
5. **Self-update keeps local changes:** Self-Update again; overrides and inbox survive.
6. **Fresh install** on a scratch box (Install → Setup Nginx): same checks.

### Rollback

- **Quick, nginx only:** `cp /opt/grin/grin-stats/nginx-grin-stats.before-upgrade /etc/nginx/sites-available/grin-stats && nginx -t && systemctl reload nginx`
  (old `location /`, no CSP, no admin) and `systemctl disable --now grin-stats-admin`.
- **Full:** check out the previous toolkit commit; restore from `$B` the vhost, `grin-submit.service`,
  `/usr/local/bin/grin-node-submit` and the checker; `crontab $B/crontab`; the pages
  (`cp -a $B/www-grin-stats/. /var/www/grin-stats/`); rename `community_nodes.json.imported` and
  `ecosystem_hidden.json.imported` back; `systemctl daemon-reload && systemctl restart grin-submit`;
  `nginx -t && systemctl reload nginx`; then remove `/usr/local/lib/grin-stats`, `/usr/local/bin/gstats-admin`, the
  `grin-stats-admin` unit and `/etc/nginx/snippets/grin-stats-*.conf`. The old checker runs on the migrated
  `stats.db` (named-column inserts; the new tables are ignored). Nodes submitted after the upgrade live only in
  `stats.db` and are not in the old JSON.

---

## Build notes — obstacles & lessons

All found by cold reviews and local rehearsals before any VPS run; none is committed yet, so no hashes.

### Data integrity

#### The checker's read-probe-rewrite lost submissions
**Symptom:** a node submitted or removed during an hourly run vanished. **Cause:** the checker loaded
`community_nodes.json`, probed for ~30 s, then rewrote the whole file; the submit server only had an in-process lock.
**Fix:** one store in SQLite, per-row transactions, the checker writes back by id. **Lesson:** a file with two
writers needs a real lock or a database; an in-process lock protects nothing across processes.

#### Undo discarded later edits and could delete a newer row
**Symptom:** undoing a caution also removed a later hide; undoing a node removal deleted a re-submitted node.
**Cause:** undo did a whole-row `INSERT OR REPLACE` of `before`. **Fix:** refuse unless the row still equals
`after` (force needs step-up); UPDATE or plain INSERT, never REPLACE. **Lesson:** generic undo must compare before it
writes, and `REPLACE` is a delete in disguise when a unique key collides.

#### Any edit silently cleared "upstream changed"
**Cause:** every override write recomputed the shipped hash. **Fix:** the hash is kept; re-basing is an explicit
*Accept upstream*. **Lesson:** a staleness marker must only move on the action that resolves it.

#### Concurrent renders tore ecosystem.json
**Symptom:** a WSL demo with 4 writers saw failed renders and hundreds of invalid-JSON reads. **Cause:** every
writer used the same `.tmp` name. **Fix:** per-writer `mkstemp`, `chmod 0644`, `os.replace`. **Lesson:** an atomic
rename is only atomic if the temp file is private to its writer.

### Login and access

#### A parallel burst got 20 password guesses past a 5-try lockout
**Cause:** check-lock, scrypt, record-failure in separate steps. **Fix:** lock check, brake slot and a provisional
failure in one `BEGIN IMMEDIATE` before scrypt. **Lesson:** a limiter is check-then-act; count the attempt before the
expensive work.

#### Unbounded scrypt was an unauthenticated OOM
**Cause:** 32 MiB per attempt, one thread per connection, brake counted only completed failures. **Fix:** 2 slots,
5 s wait, then 429. **Lesson:** a deliberately expensive hash needs a concurrency cap, not only a rate cap.

#### Behind Cloudflare every per-IP control keyed on the edge
**Symptom:** `$remote_addr` was a CF edge on the live site. **Fix:** CF real-IP list at server level, shipped in the
same apply as the admin. **Lesson:** check for a proxy before building per-IP controls; the real-IP list must arrive
no later than the features that key on it.

#### nginx and robots.txt revealed the gated admin
**Cause:** `GET /admin` got nginx's 301 to `/admin/`; `robots.txt` named `/admin/`; unknown methods got Python's 501
page. **Fix:** `location = /admin { return 404; }`, path removed from robots, nginx's own 404 bytes for every
built-in error. **Lesson:** a 404 gate must be byte-identical on every path a scanner can try, the public files
included.

### Public pages

#### Stored XSS through a community node's tip height
**Cause:** the node's own `/v2/foreign` answer reached `innerHTML` (`height.toLocaleString()` of a string is the
string); the page shares the admin's origin. **Fix:** integer-only in the checker, render and page. **Lesson:** data
from a third-party server is user input even when it "should" be a number.

#### Stored XSS through a peer's user agent on stats.html
**Cause:** the version legend wrote the announced user agent unescaped. **Fix:** `esc()`. **Lesson:** once an admin
shares the origin, every pre-existing page sink is in its threat model.

#### Page scripts cached by Cloudflare would break pages after an update
**Cause:** moving inline code to `js/*.js` made it cacheable by extension. **Fix:** `location /js/` →
`Cache-Control: no-cache`. **Lesson:** moving code out of HTML changes its caching; set the header in the same change.

#### The `__SITE_URL__` sed corrupted inline page code
**Symptom:** after SEO was finalized, a page script died with a ReferenceError. **Cause:** the sed rewrote a regex
literal inside the inline fallback. **Fix:** scripts are external and never sed-processed. **Lesson:** never run
text substitution over code.

### Checks

#### Probes followed redirects into loopback and metadata addresses
**Cause:** plain `urlopen` in the add-node probe and the hourly site probe; a lapsed domain can redirect to
`127.0.0.1:5061`. **Fix:** public-address check before connecting, redirects only to public hosts, reads capped.
**Lesson:** the listings this feature watches are exactly the ones that may turn hostile.

#### One lying node could mark an honest one stuck
**Cause:** with nothing backed, the tip fell back to the single highest claim. **Fix:** no backed tip → no label.
**Lesson:** a consensus value from untrusted reporters needs a second witness or no answer.

#### A failed API call read as a fact
**Symptom:** a failed Gate.io trades call cleared the "no trade" alert and re-raised it next hour; a failed commit
lookup made a repo "unmaintained". **Fix:** tri-state (unknown neither raises nor clears; no badge). **Lesson:** a
badge must say only what was observed.

#### CA-switch alerts were noise
**Cause:** Cloudflare and ACME fallbacks rotate CAs with no owner change. **Fix:** recorded, shown, and mentioned only
inside another alert. **Lesson:** weigh a detector by the case it exists for, not by what it can observe.

### Install and upgrade

#### A refused nginx apply left broken snippets for the next restart
**Cause:** snippets were written before the backup, and only the vhost was restored after a failed `nginx -t`;
nginx kept running, so it would surface at a reboot or certbot reload and take every vhost down. **Fix:** pre-check,
save every file, restore all. **Lesson:** nginx's "still running" hides a broken disk config; roll back every file
you wrote.

#### The upgrade would have blanked the live ecosystem page for an hour
**Cause:** the first render ran with no stored results (the old checker never stored them). **Fix:** keep the live
file, start one background check. **Lesson:** rehearse the upgrade from the old version's real state, not a fresh
install.

#### The old submit server kept accepting into a file already imported
**Fix:** stop it across the import. **Lesson:** a one-time import must freeze the old writer first.

#### A bad GA ID failed every apply at every start
**Fix:** WARN and deploy without the tag. **Lesson:** an optional setting must never be able to block a mandatory
deploy.

---

## Open items, known limits and deferred decisions

- **Not VPS-tested** — see *Runbook → VPS acceptance*. First real `nginx -t`, Python 3.11 and SQLite 3.37–3.40 run
  there.
- **Both services run as root.** A dedicated user needs `stats.db` (+ `-wal` / `-shm`) and the page data dir shared
  with the root crons (checker, collector) — a permissions change across products; post-launch.
- **Cron lines pass config.env through `env $(cat …)`**, so its values (now including the IP salt) are briefly in the
  argv of `env`. Same pattern as the stats / price crons on a root-only box; later, one `set -a; . config.env` form
  for every toolkit cron.
- **The login zone's 429 tells a flooding gated source that the admin exists** (a missing path answers 404).
  Accepted: nothing public names `/admin/`, it needs a guess plus a flood, and a 404 would confuse an operator who
  mistypes a few times. Same for the `grin_admin` zone.
- **A persistently failing apply re-runs in full at every toolkit start** (e.g. another site's broken nginx): the
  package is re-swapped and both services restarted (seconds of downtime) before it fails again with the same
  message. Bounded and visible; a per-step stamp would avoid it.
- **Cloudflare is not proof of origin:** per-IP lockout and the allow-list trust `CF-Connecting-IP` from any CF
  range; a distributed attacker can keep the global brake armed and starve web logins (recovery is SSH). Hardening
  not built: firewall 80/443 to CF ranges, Authenticated Origin Pulls. Recommended: set `admin_allow_cidrs` once
  real-IP is live.
- **DNS rebinding** between the public-address check and the connect remains possible in the node and site probes.
- **Admin same-origin with the public pages** (operator decision to keep `/admin/` on the stats vhost): mitigated by
  the page CSP and the escaping audit; a separate admin hostname would remove the class.
- **No admin screen** for the login log, the allow-list, `admin_idle_minutes` or `admin_require_totp`: the API routes
  exist (`security/logins`, `security/allow`); the others are set by the CLI (`allow`, `require-totp`) or, for the
  idle timeout, only by editing `eco_setting`.
- **No CLI to remove a community node**; the deprecated local `DELETE /remove-node` remains until removed.
- **`unblock-all` is not built** (nothing to gate); blocks are lifted one by one.
- **Markets:** only Gate.io has an adapter; NoirTrade, CexSwap, AnonKYC, OrkoSwap and nonlogs.io show "market not
  checked" (no public API documentation found).
- **The checker is not in the package**: `06_ecosystem_checker.py` is the orchestrator beside its sidecars in
  `/usr/local/bin`; moving it into the package is a later refactor.
- **Two curated nodes > 60 blocks apart with no third healthy node** get no sync label (the cost of never trusting
  an unbacked tip).
- **Bot Fight Mode / JS detections** on Cloudflare would be blocked by the page CSP (bot detection blinded; pages
  work).
