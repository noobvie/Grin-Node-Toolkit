# =============================================================================
# 06_lib_stats_nginx.sh — nginx side of the Global Grin Health admin install:
#                         rate-limit zones, Cloudflare real-IP, the location
#                         snippets and the one-time vhost edit
# =============================================================================
# Sourced by 06_lib_stats_admin.sh (never executed, no shebang), which defines
# the STADM_* paths used here and stadm_py / stadm_apply_page_security.
#
# ⚠ ERREXIT: every caller is `fn || …` or `if fn`, so errexit is off in here
# (memory project_lib_errexit_suppression). Every write is guarded on its own.
# =============================================================================

# ── nginx ────────────────────────────────────────────────────────────────────

stadm_nginx_reload() {
    nginx -t || { error "nginx -t failed — nginx was NOT reloaded."; return 1; }
    systemctl reload nginx 2>/dev/null || nginx -s reload \
        || { error "nginx reload failed."; return 1; }
}

# Zones, the Cloudflare real-IP list, and the three snippets every stats server
# block reaches through its one include line. Safe to run before certbot: no
# certificate path is referenced here.
stadm_nginx_write_snippets() {
    command -v nginx &>/dev/null || { info "nginx not installed — nginx locations skipped."; return 0; }
    mkdir -p "$STADM_SNIP_DIR" || { error "Cannot create $STADM_SNIP_DIR."; return 1; }
    nginx_ensure_rate_limit_zone "grin_submit" "10r/m" "10m" "script06-submit" \
        || { error "Could not define the grin_submit zone."; return 1; }
    nginx_ensure_rate_limit_zones "script06-admin" "grin_admin_login:5r/m" "grin_admin:60r/m" \
        || { error "Could not define the admin rate-limit zones."; return 1; }

    # The stats site sits behind Cloudflare: without the real-IP list every
    # visitor shares a few edge addresses, so per-IP limits, lockouts, sender
    # hashes and "Block sender" hit everyone behind that edge. The header is
    # trusted only from Cloudflare's published ranges.
    nginx_ensure_cloudflare_realip \
        || warn "No Cloudflare real-IP list — per-IP limits key on the proxy address until it is fetched."
    local realip=""
    if [[ -f "$STADM_CF_SNIPPET" ]] && ! grep -q "cloudflare-realip.conf" "$NGINX_STATS_CONF" 2>/dev/null; then
        realip="include $STADM_CF_SNIPPET;"
    fi

    [[ -f "$STADM_SNIP_CSP" ]] || stadm_apply_page_security \
        || { error "Could not write $STADM_SNIP_CSP."; return 1; }

    # No add_header here: the app sends X-Robots-Tag: noindex, Cache-Control:
    # no-store and its CSP on every answer except its 404, 4xx included, while
    # an nginx add_header (without `always`) would cover only 2xx/3xx and, paired
    # with proxy_hide_header, strip the app's copy from the rest. A gated source
    # gets nginx's plain 404 (@admin_404), exactly like any missing path's.
    cat > "$STADM_SNIP_ADMIN" <<SNIP || { error "Cannot write $STADM_SNIP_ADMIN."; return 1; }
# Global Grin Health admin (Script 06): proxy settings shared by the /admin/
# locations in grin-stats-locations.conf. Rewritten on every install/upgrade.
proxy_pass         http://127.0.0.1:${STADM_ADMIN_PORT};
proxy_set_header   Host            \$host;
proxy_set_header   X-Real-IP       \$remote_addr;
proxy_set_header   X-Forwarded-For "";
proxy_read_timeout 30s;
client_max_body_size 8k;
# The server block has ssi on, and SSI also parses proxied text/html.
ssi off;
# The app answers a refused source (allow-list) with 404; nginx then serves its
# own 404 page, byte-identical to any missing path.
proxy_intercept_errors on;
error_page 404 = @admin_404;
SNIP

    cat > "$STADM_SNIP_LOCATIONS" <<SNIP || { error "Cannot write $STADM_SNIP_LOCATIONS."; return 1; }
# Global Grin Health (Script 06): the stats vhost locations the toolkit
# maintains. Included once in each server block that serves ${WWW_DIR};
# rewritten on every install and upgrade (06_lib_stats_admin.sh), so edit the
# generator, not this file.
${realip}

# The pages, with their Content-Security-Policy (no inline script).
location / {
    include ${STADM_SNIP_CSP};
    try_files \$uri \$uri/ =404;
}

# Page scripts, revalidated on every load (ETag) so a page never runs beside a
# script from another release: Cloudflare caches .js by default and would keep
# serving the old one for hours after an update.
location /js/ {
    add_header Cache-Control "no-cache";
    try_files \$uri =404;
}

# Support form and "Report a problem" (public server, never emailed).
location = /support {
    limit_req        zone=grin_submit burst=3 nodelay;
    limit_req_status 429;
    proxy_pass         http://127.0.0.1:${SUBMIT_SERVER_PORT};
    proxy_set_header   X-Real-IP       \$remote_addr;
    proxy_set_header   X-Forwarded-For "";
    proxy_read_timeout 15s;
    client_max_body_size 4k;
}

location = /report {
    limit_req        zone=grin_submit burst=3 nodelay;
    limit_req_status 429;
    proxy_pass         http://127.0.0.1:${SUBMIT_SERVER_PORT};
    proxy_set_header   X-Real-IP       \$remote_addr;
    proxy_set_header   X-Forwarded-For "";
    proxy_read_timeout 15s;
    client_max_body_size 4k;
}

# Admin (admin server on 127.0.0.1:${STADM_ADMIN_PORT}). /admin without the slash
# would get nginx's 301 to /admin/, which tells a gated source the admin exists.
location = /admin { return 404; }

location = /admin/api/login {
    limit_req        zone=grin_admin_login burst=3 nodelay;
    limit_req_status 429;
    include ${STADM_SNIP_ADMIN};
}

location /admin/ {
    limit_req        zone=grin_admin burst=30 nodelay;
    limit_req_status 429;
    include ${STADM_SNIP_ADMIN};
}

location @admin_404 { return 404; }
SNIP
}

# Every file stadm_nginx_apply may write. A file that fails nginx -t is never
# left behind: nginx keeps running its loaded config, so a broken file would
# only show at the next restart or reboot, and take every site on the box down.
stadm_nginx_files() {
    printf '%s\n' "$NGINX_STATS_CONF" "$STADM_SNIP_LOCATIONS" "$STADM_SNIP_ADMIN" \
        "$STADM_SNIP_CSP" "$STADM_CF_SNIPPET" \
        "$STADM_ZONE_DIR/script06-admin.conf" "$STADM_ZONE_DIR/script06-submit.conf"
}

stadm_nginx_save() {  # <dir>  copy each existing file to <dir>/<n>
    local f i=0
    while IFS= read -r f; do
        i=$((i + 1))
        if [[ -e "$f" ]]; then
            cp -p "$f" "$1/$i" || { error "Cannot back up $f."; return 1; }
        fi
    done < <(stadm_nginx_files)
}

stadm_nginx_restore() {  # <dir>  put each file back; remove the ones that did not exist
    local f i=0 rc=0
    while IFS= read -r f; do
        i=$((i + 1))
        if [[ -e "$1/$i" ]]; then
            cp -p "$1/$i" "$f" || { error "Could not restore $f."; rc=1; }
        elif [[ -e "$f" ]]; then
            rm -f "$f" || { error "Could not remove $f."; rc=1; }
        fi
    done < <(stadm_nginx_files)
    return $rc
}

# Snippets + the one-time vhost edit, then nginx -t and reload. When any step
# fails, every file it may have written is put back as it was and nginx is not
# reloaded.
stadm_nginx_apply() {
    command -v nginx &>/dev/null || return 0
    [[ -f "$NGINX_STATS_CONF" ]] || { info "Stats nginx vhost not set up yet — locations are added by Setup Nginx (5)."; return 0; }
    # A config that already fails would make the check below blame this update.
    if ! nginx -t >/dev/null 2>&1; then
        error "nginx -t already fails before the stats update — nothing changed in nginx:"
        nginx -t 2>&1 | tail -n 5 || true
        return 1
    fi
    local saved backup="$DATA_DIR/nginx-grin-stats.before-upgrade" out ok=1
    saved=$(mktemp -d "$DATA_DIR/.nginx-apply.XXXXXX") \
        || { error "Cannot create a backup dir in $DATA_DIR."; return 1; }
    stadm_nginx_save "$saved" || { rm -rf "$saved"; return 1; }
    cp -p "$NGINX_STATS_CONF" "$backup" || warn "Could not keep a copy of the vhost at $backup."
    stadm_nginx_write_snippets || ok=0
    if (( ok )); then
        if out=$(stadm_py patch-vhost "$NGINX_STATS_CONF" --root "$WWW_DIR"); then
            if [[ "$out" == "patched" ]]; then
                info "Stats vhost now includes $STADM_SNIP_LOCATIONS (copy of the old one: $backup)."
            fi
        else
            error "Could not update $NGINX_STATS_CONF: $out"
            ok=0
        fi
    fi
    if (( ok )) && ! nginx -t; then
        error "nginx -t failed after the stats update."
        ok=0
    fi
    if (( ! ok )); then
        if stadm_nginx_restore "$saved"; then
            rm -rf "$saved"
            warn "nginx files put back as they were; nginx was not reloaded."
        else
            error "Some nginx files could not be put back — the originals are in $saved."
        fi
        return 1
    fi
    rm -rf "$saved"
    systemctl reload nginx 2>/dev/null || nginx -s reload || { error "nginx reload failed."; return 1; }
    success "nginx: /admin/, /support, /report, page CSP and real-IP applied."
}
