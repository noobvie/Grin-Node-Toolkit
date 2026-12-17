# =============================================================================
# Shared Nginx Library — Grin Node Toolkit
# Part of: https://github.com/noobvie/grin-node-toolkit
# =============================================================================
#
# PURPOSE
#   Central nginx helpers used by every script that manages nginx vhosts/sites:
#     · Script 02  — Nginx File Server Manager
#     · Script 04  — Grin Node Foreign API
#     · Script 06  — Global Grin Health
#     · Script 07  — Mining Services (solo + public pool)
#     · Script 051 / 051x — Fidelius + XP wallet
#     · Script 052 — Accio (also lib/052_lib_gateway.sh, lib/052_lib_nginx.sh)
#     · Script 059 — Grin Drop
#     · Script 084 — Nginx Extended Features
#     · Script 093 — Transporter (also lib/093_lib_server.sh)
#     · lib/nostr_relay_deploy.sh (Script 091 Floonet relay)
#
#   Lib files are sourced, not executed — no shebang. Functions are prefixed
#   `nginx_` to avoid collisions with script-specific helpers. The historical
#   name `_ensure_sites_enabled_include` is kept as a wrapper so existing
#   call sites don't need to change.
#
# CONVENTIONS
#   · Logging functions (info, warn, error, success) are expected to be defined
#     by the caller BEFORE sourcing this file. Fallbacks are provided below in
#     case the caller hasn't defined them yet.
#   · No `set -e` here — caller controls error semantics. Each function
#     returns 0 on success, non-zero on failure.
# =============================================================================

# Guard against double-sourcing
[[ -n "${_NGINX_SHARED_HELPERS_LOADED:-}" ]] && return 0
_NGINX_SHARED_HELPERS_LOADED=1

# ─── Fallback logging (only defined if caller hasn't already) ────────────────
type info    >/dev/null 2>&1 || info()    { echo "[INFO]  $*"; }
type warn    >/dev/null 2>&1 || warn()    { echo "[WARN]  $*" >&2; }
type error   >/dev/null 2>&1 || error()   { echo "[ERROR] $*" >&2; }
type success >/dev/null 2>&1 || success() { echo "[OK]    $*"; }

# ═════════════════════════════════════════════════════════════════════════════
# CORE: ensure include /etc/nginx/sites-enabled/*; is inside the http {} block
# ═════════════════════════════════════════════════════════════════════════════
# Required on:
#   · RHEL/Rocky/Alma — their default nginx.conf has no sites-enabled at all
#   · After any nginx package upgrade that resets /etc/nginx/nginx.conf
# Idempotent — safe to call on every setup. If the include is already correctly
# placed inside http {}, this is a no-op.
nginx_ensure_sites_enabled_include() {
    local nginx_conf="/etc/nginx/nginx.conf"
    mkdir -p /etc/nginx/sites-available /etc/nginx/sites-enabled

    # Skip silently if nginx isn't installed yet — caller may be running us
    # before the install step (e.g. Script 02 calls this in ensure_nginx_certbot
    # before installing nginx). Once nginx is installed, a later call will fix it.
    [[ -f "$nginx_conf" ]] || return 0

    if grep -q "sites-enabled" "$nginx_conf" 2>/dev/null; then
        # Include exists somewhere — verify it's inside http {}, not at top level
        python3 - "$nginx_conf" << 'PYEOF'
import sys, re
with open(sys.argv[1]) as fh:
    txt = fh.read()
m = re.search(r'\bhttp\s*\{', txt)
if not m:
    sys.exit(0)  # malformed — let nginx -t catch it
http_start = m.end()
depth = 1; i = http_start
while i < len(txt) and depth > 0:
    if txt[i] == '{': depth += 1
    elif txt[i] == '}': depth -= 1
    i += 1
if 'sites-enabled' in txt[http_start:i-1]:
    sys.exit(0)  # already correctly inside http {}
# Include exists but OUTSIDE http {} — strip it and re-insert inside
txt2 = re.sub(r'[ \t]*include[^;]*sites-enabled[^;]*;\n?', '', txt)
nl = txt2.find('\n', txt2.find('http {') if 'http {' in txt2 else txt2.find('http{'))
if nl != -1:
    txt2 = txt2[:nl] + '\n    include /etc/nginx/sites-enabled/*;\n' + txt2[nl:]
    with open(sys.argv[1], 'w') as fh:
        fh.write(txt2)
    print('[INFO]  Moved sites-enabled include inside http {} in nginx.conf')
PYEOF
        return 0
    fi

    # Include missing entirely — insert it inside http {}
    python3 - "$nginx_conf" << 'PYEOF'
import sys
conf_file = sys.argv[1]
with open(conf_file) as fh:
    txt = fh.read()
if 'sites-enabled' in txt:
    sys.exit(0)
idx = txt.find('http {')
if idx == -1: idx = txt.find('http{')
if idx == -1:
    print('ERROR: http { block not found in ' + conf_file, file=sys.stderr); sys.exit(1)
nl = txt.find('\n', idx)
txt = txt[:nl] + '\n    include /etc/nginx/sites-enabled/*;\n' + txt[nl:]
with open(conf_file, 'w') as fh:
    fh.write(txt)
print('[INFO]  Added include /etc/nginx/sites-enabled/*; inside http {} in nginx.conf')
PYEOF
}

# Backward-compatible alias — scripts 02/04/06 historically call this name
_ensure_sites_enabled_include() { nginx_ensure_sites_enabled_include "$@"; }

# ═════════════════════════════════════════════════════════════════════════════
# server_names_hash_bucket_size — prevent "could not build server_names_hash"
# ═════════════════════════════════════════════════════════════════════════════
# nginx's default bucket size is the processor cache-line size (32 bytes on many
# VPS CPUs). A server_name longer than that (e.g. a multi-label subdomain like
# solo-mining-stats.example.com) overflows it and `nginx -t` fails with:
#   [emerg] could not build server_names_hash, you should increase
#           server_names_hash_bucket_size: 32
# Writing the directive to a conf.d snippet (loaded into the http context) raises
# the bucket to 128 bytes, comfortably covering any realistic FQDN.
#
# Grep-guard: skip if an UNcommented server_names_hash_bucket_size already exists
# anywhere under /etc/nginx (defining it twice in the http context is an error).
nginx_ensure_server_names_hash() {
    local conf_file="/etc/nginx/conf.d/00-server-names-hash.conf"

    # Our own snippet already present — no-op.
    [[ -f "$conf_file" ]] && return 0

    # An uncommented definition exists elsewhere (e.g. baked into nginx.conf) —
    # don't add a duplicate; the operator/distro already manages it.
    if grep -rqsE '^[[:space:]]*server_names_hash_bucket_size' /etc/nginx 2>/dev/null; then
        return 0
    fi

    mkdir -p /etc/nginx/conf.d
    cat > "$conf_file" << 'SNHEOF'
# Grin Node Toolkit — raise server_names_hash bucket so long FQDN server_names
# (multi-label subdomains) don't overflow the default 32-byte bucket.
# Helper: nginx_ensure_server_names_hash (scripts/lib/nginx_shared_helpers.sh)
server_names_hash_bucket_size 128;
SNHEOF
}

# ═════════════════════════════════════════════════════════════════════════════
# TEST + RELOAD nginx
# ═════════════════════════════════════════════════════════════════════════════
# Usage: nginx_test_reload "context message (optional)"
# Returns 0 if nginx -t passes and reload succeeds; 1 otherwise.
# Shows last few lines of nginx -t output on failure so the caller can diagnose.
nginx_test_reload() {
    local ctx="${1:-nginx config change}"
    if nginx -t >/dev/null 2>&1; then
        systemctl reload nginx 2>/dev/null || nginx -s reload 2>/dev/null || true
        return 0
    fi
    error "$ctx — nginx -t failed:"
    nginx -t 2>&1 | tail -5 >&2
    return 1
}

# ═════════════════════════════════════════════════════════════════════════════
# HTTP/2 listen lines, spelled the way THIS box's nginx understands
# ═════════════════════════════════════════════════════════════════════════════
# Usage: nginx_http2_listen [indent]   → prints the 443 listen lines
# `http2 on;` only exists from nginx 1.25.1; before that it is an "unknown
# directive" and nginx -t fails (Ubuntu 24.04 ships 1.24, Debian 12 1.22).
# From 1.25.1 the old `listen … ssl http2` still works but warns on every
# reload. So ask the binary rather than guess. `|| true` on the substitution:
# with nginx absent the pipeline exits 127 under the caller's pipefail.
nginx_http2_listen() {
    local ind="${1:-    }" v major minor patch _rest
    v=$( { nginx -v 2>&1 || true; } | sed -n 's|.*nginx/\([0-9.]*\).*|\1|p' ) || true
    # _rest soaks up a 4th part (1.25.3.1) so `patch` stays a plain number;
    # anything non-numeric reads as 0 → the old spelling, which every version accepts.
    IFS=. read -r major minor patch _rest <<< "${v:-0.0.0}"
    [[ "$major" =~ ^[0-9]+$ ]] || major=0
    [[ "$minor" =~ ^[0-9]+$ ]] || minor=0
    [[ "$patch" =~ ^[0-9]+$ ]] || patch=0
    if (( major > 1 )) || (( major == 1 && minor > 25 )) \
       || (( major == 1 && minor == 25 && patch >= 1 )); then
        printf '%slisten 443 ssl;\n%slisten [::]:443 ssl;\n%shttp2 on;\n' "$ind" "$ind" "$ind"
    else
        printf '%slisten 443 ssl http2;\n%slisten [::]:443 ssl http2;\n' "$ind" "$ind"
    fi
}

# ═════════════════════════════════════════════════════════════════════════════
# ENABLE / DISABLE a site
# ═════════════════════════════════════════════════════════════════════════════
# Usage: nginx_enable_site <conf_path> <symlink_name>
# Ensures sites-enabled include, creates symlink, tests + reloads.
nginx_enable_site() {
    local conf="$1" name="$2"
    if [[ -z "$conf" || -z "$name" ]]; then
        error "nginx_enable_site: usage: <conf_path> <symlink_name>"; return 1
    fi
    if [[ ! -f "$conf" ]]; then
        error "nginx_enable_site: config not found: $conf"; return 1
    fi
    nginx_ensure_sites_enabled_include
    nginx_ensure_server_names_hash
    ln -sf "$conf" "/etc/nginx/sites-enabled/$name"
    nginx_test_reload "enabling site $name"
}

# Usage: nginx_disable_site <symlink_name>
# Removes the symlink and reloads. Does NOT delete the underlying conf file.
nginx_disable_site() {
    local name="$1"
    [[ -z "$name" ]] && { error "nginx_disable_site: name required"; return 1; }
    rm -f "/etc/nginx/sites-enabled/$name"
    nginx_test_reload "disabling site $name" \
        || warn "nginx reload skipped after disabling $name — fix config manually."
}

# ═════════════════════════════════════════════════════════════════════════════
# INSTALL nginx + certbot (distro-aware)
# ═════════════════════════════════════════════════════════════════════════════
# Installs whatever is missing. Safe to call every time — no-op if both present.
# Calls nginx_evict_apache2 first to avoid port-80 conflicts.
# Always calls nginx_ensure_sites_enabled_include at the end.
nginx_install_with_certbot() {
    local need_nginx=false need_certbot=false
    command -v nginx   >/dev/null 2>&1 || need_nginx=true
    command -v certbot >/dev/null 2>&1 || need_certbot=true

    if ! $need_nginx && ! $need_certbot; then
        nginx_ensure_sites_enabled_include
        nginx_ensure_server_names_hash
        return 0
    fi

    nginx_evict_apache2

    if [[ -f /etc/debian_version ]]; then
        local pkgs=""
        $need_nginx   && pkgs+=" nginx"
        $need_certbot && pkgs+=" certbot python3-certbot-nginx"
        info "Installing:$pkgs"
        apt-get update && apt-get install -y $pkgs || { error "apt install failed"; return 1; }
    elif [[ -f /etc/redhat-release ]]; then
        # EPEL first, in its own transaction: certbot lives there, and one yum
        # call naming both fails whole because certbot is not known yet.
        rpm -q epel-release >/dev/null 2>&1 || yum install -y epel-release \
            || warn "Could not install epel-release — certbot may not be found."
        local pkgs=""
        $need_nginx   && pkgs+=" nginx"
        $need_certbot && pkgs+=" certbot python3-certbot-nginx"
        info "Installing:$pkgs"
        yum install -y $pkgs || { error "yum install failed"; return 1; }
    else
        error "Unsupported OS — install nginx and certbot manually."; return 1
    fi

    if $need_nginx; then
        systemctl enable nginx 2>/dev/null || true
        systemctl start nginx 2>/dev/null || true
        success "Nginx installed and started."
    fi
    $need_certbot && success "Certbot installed."

    nginx_ensure_sites_enabled_include
    nginx_ensure_server_names_hash
}

# ═════════════════════════════════════════════════════════════════════════════
# ENSURE certbot only (nginx assumed already present)
# ═════════════════════════════════════════════════════════════════════════════
# For deploy flows that already guarantee nginx and only need the Let's Encrypt
# client + nginx plugin. No-op if certbot is already installed. Distro-aware.
# (Use nginx_install_with_certbot instead when nginx itself may be missing.)
nginx_ensure_certbot() {
    command -v certbot >/dev/null 2>&1 && return 0
    if [[ -f /etc/debian_version ]]; then
        info "Installing certbot..."
        apt-get install -y -qq certbot python3-certbot-nginx || { error "certbot install failed"; return 1; }
    elif [[ -f /etc/redhat-release ]]; then
        info "Installing certbot..."
        rpm -q epel-release >/dev/null 2>&1 || yum install -y epel-release
        yum install -y certbot python3-certbot-nginx || { error "certbot install failed"; return 1; }
    else
        error "Unsupported OS — install certbot manually."; return 1
    fi
    success "Certbot installed."
}

# ═════════════════════════════════════════════════════════════════════════════
# EVICT apache2 if it's blocking ports 80/443
# ═════════════════════════════════════════════════════════════════════════════
# Apache and nginx can't both bind port 80. Non-interactive — just stops it.
nginx_evict_apache2() {
    if systemctl is-active --quiet apache2 2>/dev/null; then
        warn "apache2 is running — stopping it to free port 80 for nginx"
        systemctl stop    apache2 2>/dev/null || true
        systemctl disable apache2 2>/dev/null || true
    elif systemctl is-enabled --quiet apache2 2>/dev/null; then
        systemctl disable apache2 2>/dev/null || true
    fi
}

# ═════════════════════════════════════════════════════════════════════════════
# WEB USER — the user nginx workers actually run as (distro/repo independent)
# ═════════════════════════════════════════════════════════════════════════════
# The correct web user is NOT constant across our supported targets:
#   · Debian/Ubuntu distro nginx     → www-data
#   · RHEL/Rocky/Alma distro nginx   → nginx
#   · official nginx.org stable repo → nginx  (on ALL distros, incl. Debian)
# Hardcoding either name silently breaks on the others: `chown www-data … || true`
# no-ops into root:root (→ nginx workers get 403), and a cron line naming a
# non-existent user is rejected so collectors never run.
#
# So DETECT it. Resolution order:
#   1. The `user` directive from the fully-resolved running config (`nginx -T`) —
#      authoritative: it is exactly what the master sets its worker processes to.
#   2. Distro fallback (www-data then nginx) if the directive is absent/unreadable
#      or nginx isn't installed/valid yet.
#   3. root as a last resort, so a chown NEVER silently no-ops into root:root.
# Cached after first lookup (the value can't change without an nginx restart).
nginx_web_user() {
    [[ -n "${_NGINX_WEB_USER:-}" ]] && { printf '%s\n' "$_NGINX_WEB_USER"; return 0; }
    local u=""
    # 1. Authoritative: only the main-context `user` directive starts a line with
    #    `user ` (auth_basic_user_file / userid_* don't), so this can't false-match.
    if command -v nginx >/dev/null 2>&1; then
        u=$(nginx -T 2>/dev/null \
            | sed -n 's/^[[:space:]]*user[[:space:]]\{1,\}\([^;[:space:]]\{1,\}\).*/\1/p' \
            | head -n1)
    fi
    # 2. Distro fallback.
    if [[ -z "$u" ]]; then
        if   id -u www-data >/dev/null 2>&1; then u=www-data
        elif id -u nginx    >/dev/null 2>&1; then u=nginx
        fi
    fi
    # 3. The resolved user must actually exist — otherwise chown is a silent no-op.
    if [[ -z "$u" ]] || ! id -u "$u" >/dev/null 2>&1; then
        u=root
    fi
    _NGINX_WEB_USER="$u"
    printf '%s\n' "$u"
}

# Convenience: "user:group" for `chown`. nginx's primary group name matches its user
# name on every target we support (www-data:www-data, nginx:nginx), so user==group.
nginx_web_owner() {
    local u; u=$(nginx_web_user)
    printf '%s:%s\n' "$u" "$u"
}

# ═════════════════════════════════════════════════════════════════════════════
# RATE-LIMIT ZONE primitive + named wrappers
# ═════════════════════════════════════════════════════════════════════════════
# Generic primitive for defining nginx `limit_req_zone` directives in conf.d/.
# Use directly for script-specific zones, or wrap in a named helper for zones
# shared across multiple scripts (see nginx_ensure_grin_api_zone below).
#
# Behaviour (default, idempotent mode):
#   · No-op if the conf file already exists (lets ops hand-tune the rate)
#   · Grep-guard: skips if the zone is already defined anywhere under /etc/nginx
#     (avoids a duplicate definition in the http context)
#   · Writes /etc/nginx/conf.d/<conf_basename>.conf with a comment header
#   · For SHARED zones: callers must pass identical args so every overwrite is
#     byte-identical (last-write-wins is then safe)
#
# Force mode (pass a non-empty 5th arg):
#   · Re-asserts the rate from the toolkit source on EVERY setup run — so editing
#     the value in this lib (or the calling wrapper) and re-running the product's
#     setup actually applies it, matching first-install behaviour. Without this,
#     the on-disk file wins forever after the first write and source edits never
#     reach an already-deployed box.
#   · Still refuses to write if the SAME zone is defined in a DIFFERENT file
#     (excluding our own conf_file) — two definitions of one zone is a fatal error.
#
# Usage:
#   nginx_ensure_rate_limit_zone <zone_name> <rate> [size=10m] [conf_basename] [force]
#     · zone_name      e.g. "grin_api", "pool_api_main"
#     · rate           nginx rate string, e.g. "30r/m", "10r/s"
#     · size           shared memory zone size, default "10m" (~160k IPs)
#     · conf_basename  filename under /etc/nginx/conf.d/ WITHOUT .conf suffix,
#                      default "<zone_name>-rate-limit"
#     · force          non-empty → re-assert the source rate even if the file exists
nginx_ensure_rate_limit_zone() {
    local zone="$1" rate="$2" size="${3:-10m}" basename="${4:-${1}-rate-limit}" force="${5:-}"
    if [[ -z "$zone" || -z "$rate" ]]; then
        error "nginx_ensure_rate_limit_zone: usage: <zone_name> <rate> [size] [conf_basename] [force]"
        return 1
    fi
    local conf_file="/etc/nginx/conf.d/${basename}.conf"

    if [[ -z "$force" ]]; then
        # Idempotent mode (default): once we've written the file, re-running is a
        # no-op, and we never touch a definition an operator may have hand-tuned.
        [[ -f "$conf_file" ]] && return 0
        # Also skip if this zone is defined anywhere under /etc/nginx (duplicate guard).
        grep -rqsE "limit_req_zone[^;]*zone=${zone}[: ]" /etc/nginx 2>/dev/null && return 0
    else
        # Force mode: re-assert on every run. Still refuse to write if the zone is
        # defined in a DIFFERENT file (exclude our own conf_file) — a duplicate zone
        # in the http context is a fatal nginx error.
        if grep -rlsE "limit_req_zone[^;]*zone=${zone}[: ]" /etc/nginx 2>/dev/null \
             | grep -qvFx "$conf_file"; then
            warn "nginx_ensure_rate_limit_zone: zone '${zone}' also defined outside ${conf_file} — not overwriting to avoid a duplicate."
            return 0
        fi
    fi

    mkdir -p /etc/nginx/conf.d
    local custom_note
    if [[ -n "$force" ]]; then
        custom_note="# Managed from the toolkit source and re-asserted on every setup run — change the
# rate in scripts/lib/nginx_shared_helpers.sh (or the calling wrapper), not here."
    else
        custom_note="# To customise, edit this file directly — the helper will detect the existing
# zone and not overwrite it on subsequent runs."
    fi
    cat > "$conf_file" << RATELIMIT
# Grin Node Toolkit — managed rate-limit zone: ${zone}
# Rate ${rate} per IP, ${size} shared memory zone.
# Helper: nginx_ensure_rate_limit_zone (scripts/lib/nginx_shared_helpers.sh)
${custom_note}
limit_req_zone \$binary_remote_addr zone=${zone}:${size} rate=${rate};
RATELIMIT
}

# Generic primitive for defining nginx `limit_conn_zone` directives in conf.d/.
# Companion to nginx_ensure_rate_limit_zone — a connection zone caps the number
# of *concurrent* connections per key (blunts slowloris / connection floods),
# whereas a rate zone caps request *rate*. The per-connection cap itself is set
# by a `limit_conn <zone> <n>;` directive in the server/location block, NOT here;
# this only declares the shared-memory zone.
#
# Behaviour mirrors nginx_ensure_rate_limit_zone:
#   · No-op if the conf file already exists (lets ops customise it)
#   · Grep-guard: skips if the zone is already defined anywhere under /etc/nginx
#   · Writes /etc/nginx/conf.d/<conf_basename>.conf with a comment header
#
# Usage:
#   nginx_ensure_conn_limit_zone <zone_name> [size=10m] [conf_basename]
nginx_ensure_conn_limit_zone() {
    local zone="$1" size="${2:-10m}" basename="${3:-${1}-conn-limit}"
    if [[ -z "$zone" ]]; then
        error "nginx_ensure_conn_limit_zone: usage: <zone_name> [size] [conf_basename]"
        return 1
    fi
    local conf_file="/etc/nginx/conf.d/${basename}.conf"

    # Skip if the target file already exists — re-running should be a no-op.
    [[ -f "$conf_file" ]] && return 0

    # Skip if this zone is already defined anywhere under /etc/nginx (avoids a
    # duplicate definition → nginx "zone already bound" fatal error).
    grep -rqsE "limit_conn_zone[^;]*zone=${zone}[: ]" /etc/nginx 2>/dev/null && return 0

    mkdir -p /etc/nginx/conf.d
    cat > "$conf_file" << CONNLIMIT
# Grin Node Toolkit — managed connection-limit zone: ${zone}
# Caps concurrent connections per IP (the cap value is set by a limit_conn
# directive in the vhost, not here). ${size} shared memory zone.
# Helper: nginx_ensure_conn_limit_zone (scripts/lib/nginx_shared_helpers.sh)
# To customise, edit this file directly — the helper detects the existing zone
# and will not overwrite it on subsequent runs.
limit_conn_zone \$binary_remote_addr zone=${zone}:${size};
CONNLIMIT
}

# ── Multi-zone variant: write several related zones to ONE conf.d file ──────
# Use when a single service (e.g. pool, wallet, drop) needs multiple rate limits.
#
# Usage:
#   nginx_ensure_rate_limit_zones <conf_basename> <zone:rate[:size]> [<zone:rate[:size]> ...]
#
#   · conf_basename     filename under /etc/nginx/conf.d/ WITHOUT .conf
#   · zone:rate[:size]  zone spec, e.g. "pool_api:30r/m" or "pool_api:30r/m:20m"
#                       size defaults to 10m if omitted
#
# Idempotent: skips entirely if ALL zones already defined anywhere under /etc/nginx.
# If any zone is missing, rewrites the file with all specified zones.
#
# Example:
#   nginx_ensure_rate_limit_zones "script07-pool-main" \
#       "pool_auth:3r/m"   \
#       "pool_api:30r/m"   \
#       "pool_static:60r/m"
nginx_ensure_rate_limit_zones() {
    local basename="$1"; shift
    if [[ -z "$basename" || $# -eq 0 ]]; then
        error "nginx_ensure_rate_limit_zones: usage: <conf_basename> <zone:rate[:size]> ..."
        return 1
    fi
    local conf_file="/etc/nginx/conf.d/${basename}.conf"

    # 1. Skip if the target file already exists — the helper wrote it before, or
    #    an operator has customised it. Re-running should be a no-op; deleting
    #    the file is the explicit signal to regenerate.
    [[ -f "$conf_file" ]] && return 0

    # 2. Skip if ANY of these zones is already defined elsewhere under /etc/nginx —
    #    writing them again would produce a duplicate "zone already bound" nginx error.
    #    This catches manual customisations and cross-script collisions.
    local spec zone
    for spec in "$@"; do
        zone="${spec%%:*}"
        if grep -rqsE "limit_req_zone[^;]*zone=${zone}[: ]" /etc/nginx 2>/dev/null; then
            warn "nginx_ensure_rate_limit_zones: zone '${zone}' already defined elsewhere — skipping ${conf_file} to avoid duplicate."
            return 0
        fi
    done

    mkdir -p /etc/nginx/conf.d
    {
        echo "# Grin Node Toolkit — managed rate-limit zones: ${basename}"
        echo "# Helper: nginx_ensure_rate_limit_zones (scripts/lib/nginx_shared_helpers.sh)"
        echo "# To customise, edit this file directly — the helper will detect existing"
        echo "# zones and not overwrite the file on subsequent runs."
        for spec in "$@"; do
            zone="${spec%%:*}"
            local rest="${spec#*:}"
            local rate size
            if [[ "$rest" == *:* ]]; then
                rate="${rest%%:*}"
                size="${rest#*:}"
            else
                rate="$rest"
                size="10m"
            fi
            echo "limit_req_zone \$binary_remote_addr zone=${zone}:${size} rate=${rate};"
        done
    } > "$conf_file"
}

# ═════════════════════════════════════════════════════════════════════════════
# CLOUDFLARE — restore the real visitor IP behind the orange-cloud proxy
# ═════════════════════════════════════════════════════════════════════════════
# When a site is proxied by Cloudflare, the origin's $remote_addr is a Cloudflare
# edge IP, NOT the visitor. Every per-IP feature then collapses onto that shared
# edge IP: rate-limit zones throttle ALL users together, fail2ban bans Cloudflare,
# and the app's req.ip is wrong. This writes an nginx snippet that lists Cloudflare's
# published edge ranges and restores the true client from the CF-Connecting-IP header.
#
# Spoof-safe: real_ip only rewrites the address for connections whose ACTUAL source
# ($remote_addr) is in set_real_ip_from (i.e. genuinely from Cloudflare). A direct
# hit on the origin from any other IP keeps its own address, so the header can't be
# forged by bypassing Cloudflare. (To make the CF protection unbypassable, also
# firewall 80/443 to Cloudflare ranges only — see the caller's guidance.)
#
# The snippet is written to /etc/nginx/snippets/ (NOT conf.d, which auto-loads into
# the http context) so the caller `include`s it ONLY inside the proxied server{}
# block — keeping CF trust scoped to that vhost. set_real_ip_from is valid in the
# server context.
#
# Usage: nginx_ensure_cloudflare_realip   → writes the snippet, returns 0 on success.
#        Snippet path: /etc/nginx/snippets/cloudflare-realip.conf
# Re-run to refresh after Cloudflare changes its ranges (rare).
NGINX_CLOUDFLARE_REALIP_SNIPPET="/etc/nginx/snippets/cloudflare-realip.conf"
nginx_ensure_cloudflare_realip() {
    local snip="$NGINX_CLOUDFLARE_REALIP_SNIPPET"
    mkdir -p /etc/nginx/snippets

    local v4 v6
    v4=$(curl -fsS --max-time 10 https://www.cloudflare.com/ips-v4 2>/dev/null)
    v6=$(curl -fsS --max-time 10 https://www.cloudflare.com/ips-v6 2>/dev/null)

    if [[ -z "$v4" || -z "$v6" ]]; then
        if [[ -f "$snip" ]]; then
            warn "Could not refresh Cloudflare IP ranges — keeping existing $snip"
            return 0
        fi
        error "Could not fetch Cloudflare IP ranges (network?) and no cached snippet exists."
        return 1
    fi

    {
        echo "# Managed by Grin Node Toolkit — Cloudflare real client IP restoration"
        echo "# Refreshed $(date -u +%FT%TZ) from https://www.cloudflare.com/ips-v4 + ips-v6"
        echo "# Helper: nginx_ensure_cloudflare_realip (scripts/lib/nginx_shared_helpers.sh)"
        echo "# Re-run the caller's 'Setup nginx' step to refresh if Cloudflare changes ranges."
        local cidr
        while IFS= read -r cidr; do
            [[ -n "$cidr" ]] && echo "set_real_ip_from $cidr;"
        done <<< "$v4"
        while IFS= read -r cidr; do
            [[ -n "$cidr" ]] && echo "set_real_ip_from $cidr;"
        done <<< "$v6"
        echo "real_ip_header CF-Connecting-IP;"
    } > "$snip"
    success "Cloudflare real-IP snippet written: $snip"
}

# ── Named wrapper: grin_api zone (shared by Scripts 04, 06) ──────────────────
# Both scripts call this, both pass identical args → byte-identical output → safe
# co-writes regardless of which script runs first. Uses FORCE so re-running either
# script's setup re-asserts the rate below onto an already-deployed box (edit the
# rate here, re-run option 4 / Script 06 setup, done — no manual conf.d rm needed).
nginx_ensure_grin_api_zone() {
    nginx_ensure_rate_limit_zone "grin_api" "300r/m" "10m" "grin-rate-limit" "force"
}

# ═════════════════════════════════════════════════════════════════════════════
# WRITE a standard logrotate config for a service
# ═════════════════════════════════════════════════════════════════════════════
# Usage: nginx_write_logrotate <service_name> [rotate_count=5] [size=5M]
# Writes /etc/logrotate.d/<service_name>. Expects logs at:
#   /var/log/nginx/<service_name>.access.log
#   /var/log/nginx/<service_name>.error.log
nginx_write_logrotate() {
    local svc="$1" days="${2:-5}" size="${3:-5M}"
    [[ -z "$svc" ]] && { error "nginx_write_logrotate: service name required"; return 1; }
    cat > "/etc/logrotate.d/$svc" << LROEOF
/var/log/nginx/${svc}.access.log /var/log/nginx/${svc}.error.log {
    daily
    rotate $days
    size $size
    compress
    delaycompress
    missingok
    notifempty
    sharedscripts
    postrotate
        nginx -s reopen 2>/dev/null || true
    endscript
}
LROEOF
}

# ═════════════════════════════════════════════════════════════════════════════
# CERTBOT helpers (Let's Encrypt)
# ═════════════════════════════════════════════════════════════════════════════
# Usage: nginx_run_certbot <domain> <email> [--redirect|--no-redirect]
# Default: --redirect (force HTTPS). Pass --no-redirect to keep HTTP working.
nginx_run_certbot() {
    local domain="$1" email="$2" redirect_flag="${3:---redirect}"
    if [[ -z "$domain" || -z "$email" ]]; then
        error "nginx_run_certbot: usage: <domain> <email> [--redirect|--no-redirect]"
        return 1
    fi
    if ! command -v certbot >/dev/null 2>&1; then
        warn "certbot not installed — skipping SSL for $domain"; return 1
    fi
    local extra=""
    [[ "$redirect_flag" == "--redirect" ]] && extra="--redirect"
    info "Requesting Let's Encrypt cert for $domain..."
    certbot --nginx -d "$domain" --non-interactive --agree-tos -m "$email" $extra \
        || { warn "certbot failed for $domain — verify DNS and port 80"; return 1; }
}

# Usage: nginx_delete_certbot_cert <domain>
nginx_delete_certbot_cert() {
    local domain="$1"
    [[ -z "$domain" ]] && return 0
    command -v certbot >/dev/null 2>&1 || return 0
    certbot delete --cert-name "$domain" --non-interactive 2>/dev/null \
        || warn "certbot delete failed for $domain — may need manual cleanup at /etc/letsencrypt/"
}

# ═════════════════════════════════════════════════════════════════════════════
# INSPECTION helpers
# ═════════════════════════════════════════════════════════════════════════════
# Extract `server_name` value from a nginx config file. Returns first match.
nginx_extract_server_name() {
    grep -m1 'server_name' "$1" 2>/dev/null | awk '{print $2}' | tr -d ';'
}

# Returns 0 if site symlink exists in sites-enabled, non-zero otherwise.
nginx_site_is_enabled() {
    [[ -L "/etc/nginx/sites-enabled/$1" ]]
}

# ═════════════════════════════════════════════════════════════════════════════
# DOMAIN validation
# ═════════════════════════════════════════════════════════════════════════════
# Usage: nginx_validate_domain <domain>
# Returns 0 if domain matches basic DNS hostname rules, 1 otherwise.
nginx_validate_domain() {
    local d="$1"
    [[ "$d" =~ ^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$ ]]
}
