# =============================================================================
# 06_lib_stats_admin.sh — install / upgrade of the Global Grin Health admin
#                         package, its services, nginx locations and page CSP
# =============================================================================
# Sourced by 06_global_grin_health.sh, never executed (no shebang). Uses the
# caller's colours and info/success/warn/error/log, and its paths: SCRIPT_DIR,
# TOOLKIT_ROOT, DATA_DIR, WWW_DIR, WEB_SRC, LOG_DIR, ECOSYSTEM_CHECKER_BIN,
# SUBMIT_SERVER_PORT, SUBMIT_SERVER_SERVICE, NGINX_STATS_CONF and the cron
# markers. stadm_apply also calls the caller's _deploy_stats_pages.
#
# What it puts on the box:
#   /usr/local/lib/grin-stats/            the Python package (gstats/, admin_routes/,
#                                         public_server.py, admin_server.py, cli.py,
#                                         deploy_tools.py) — never tests/
#   /usr/local/lib/grin-stats/admin_www/  the admin UI (served only by the admin
#                                         server, never copied to /var/www)
#   /usr/local/bin/grin-ecosystem-checker the hourly checker + its shipped sidecars
#   /usr/local/bin/gstats-admin           CLI wrapper (loads config.env first)
#   grin-submit.service                   public server (submit, support, report)
#   grin-stats-admin.service              admin server, 127.0.0.1:5061
#   /etc/nginx/snippets/grin-stats-*.conf locations, admin proxy, page CSP
#
# Upgrades: stadm_auto_upgrade re-applies everything when the toolkit's copy of
# these files changed since the last apply (a stamp in the package dir). The
# toolkit start, Global Grin Health's own start and hub 08 Self-Update call it,
# so a tarball self-update reaches the box with no manual step.
#
# ⚠ ERREXIT: every caller is `fn || …` or `if fn`, so errexit is off in here
# (memory project_lib_errexit_suppression). Every create/copy/move/delete is
# guarded on its own.
# =============================================================================

STADM_SRC="$SCRIPT_DIR/lib/06_stats_app"
STADM_ADMIN_SRC="$TOOLKIT_ROOT/web/06_stats_map/admin"
STADM_LIB_DIR="/usr/local/lib/grin-stats"
STADM_CLI_BIN="/usr/local/bin/gstats-admin"
STADM_ADMIN_SERVICE="grin-stats-admin"
STADM_ADMIN_PORT=5061
STADM_STAMP_FILE="$STADM_LIB_DIR/.toolkit_stamp"
STADM_UNIT_DIR="/etc/systemd/system"
STADM_SNIP_DIR="/etc/nginx/snippets"
STADM_SNIP_LOCATIONS="$STADM_SNIP_DIR/grin-stats-locations.conf"
STADM_SNIP_ADMIN="$STADM_SNIP_DIR/grin-stats-admin-proxy.conf"
STADM_SNIP_CSP="$STADM_SNIP_DIR/grin-stats-page-csp.conf"
STADM_CF_SNIPPET="/etc/nginx/snippets/cloudflare-realip.conf"
# Where nginx_ensure_rate_limit_zone(s) write the zones (script06-*.conf).
STADM_ZONE_DIR="/etc/nginx/conf.d"
# The submit server before the package existed; the rewired unit no longer uses it.
STADM_OLD_SUBMIT_BIN="/usr/local/bin/grin-node-submit"
STADM_SIDECARS=(06_domains_exceptions.json 06_ecosystem_sites.json 06_ecosystem_dev.json
                06_dns_seeds.json 06_external_nodes.json)

# Deploy helpers run from the toolkit checkout: they are needed before the
# package is installed (page deploy, vhost patch) and touch no database.
stadm_py() { python3 -I -B "$STADM_SRC/deploy_tools.py" "$@"; }

# Zones, real-IP, location snippets and the vhost edit (stadm_nginx_*).
# shellcheck source=06_lib_stats_nginx.sh
source "$SCRIPT_DIR/lib/06_lib_stats_nginx.sh"

stadm_config_get() {  # <KEY>  → value from config.env (empty when absent)
    grep -E "^$1=" "$DATA_DIR/config.env" 2>/dev/null | tail -1 | cut -d= -f2- || true
}

stadm_config_set() {  # <KEY> <VALUE>
    local env="$DATA_DIR/config.env"
    if grep -qE "^$1=" "$env" 2>/dev/null; then
        local tmp; tmp=$(mktemp "$DATA_DIR/.config.env.XXXXXX") \
            || { error "Cannot create a temp file in $DATA_DIR."; return 1; }
        awk -v k="$1" -v v="$2" 'BEGIN{FS=OFS="="} $1==k {print k "=" v; next} {print}' "$env" > "$tmp" \
            || { rm -f "$tmp"; error "Cannot rewrite $env."; return 1; }
        chmod 600 "$tmp" || { rm -f "$tmp"; error "Cannot chmod $tmp."; return 1; }
        mv -fT "$tmp" "$env" || { rm -f "$tmp"; error "Cannot replace $env."; return 1; }
    else
        printf '%s=%s\n' "$1" "$2" >> "$env" || { error "Cannot write $env."; return 1; }
    fi
}

# Keys the services need that the stats installer's own config block does not
# write. The salt is generated once and NEVER rotated: every stored sender hash,
# lockout and ip-hash block is keyed by it (gstats.config.ip_hash).
stadm_ensure_config() {
    local env="$DATA_DIR/config.env" v
    [[ -f "$env" ]] || { error "$env not found — run Install (1) first."; return 1; }
    if [[ -z "$(stadm_config_get GRIN_STATS_IP_SALT)" ]]; then
        v=$(python3 -c "import secrets; print(secrets.token_hex(32))") && [[ -n "$v" ]] \
            || { error "Could not generate GRIN_STATS_IP_SALT."; return 1; }
        stadm_config_set GRIN_STATS_IP_SALT "$v" || return 1
        success "Generated GRIN_STATS_IP_SALT in $env (kept across upgrades)."
    fi
    # Keys the challenge tokens of the public forms (and the deprecated remove call).
    if [[ -z "$(stadm_config_get GRIN_SUBMIT_TOKEN)" ]]; then
        v=$(python3 -c "import secrets; print(secrets.token_hex(24))") && [[ -n "$v" ]] \
            || { error "Could not generate GRIN_SUBMIT_TOKEN."; return 1; }
        stadm_config_set GRIN_SUBMIT_TOKEN "$v" || return 1
    fi
    [[ -n "$(stadm_config_get GRIN_SUBMIT_PORT)" ]] \
        || { stadm_config_set GRIN_SUBMIT_PORT "$SUBMIT_SERVER_PORT" || return 1; }
    # The admin answers only to this Host. Setup Nginx writes it; a box set up
    # before that line existed gets it from the vhost.
    if [[ -z "$(stadm_config_get STATS_DOMAIN)" && -f "$NGINX_STATS_CONF" ]]; then
        v=$(awk '$1=="server_name" {gsub(";","",$2); if ($2 != "_") {print $2; exit}}' "$NGINX_STATS_CONF")
        if [[ -n "$v" ]]; then
            stadm_config_set STATS_DOMAIN "$v" || return 1
            info "STATS_DOMAIN set to $v (from $NGINX_STATS_CONF)."
        fi
    fi
    grep -qE "^STATS_DOMAIN=" "$env" || { stadm_config_set STATS_DOMAIN "" || return 1; }
    chmod 600 "$env" || { error "Cannot chmod 600 $env."; return 1; }
}

# Copy the package into a fresh directory beside the live one, check it, then
# swap: a half-copied tree is never the live one.
stadm_install_package() {
    [[ -f "$STADM_SRC/gstats/__init__.py" ]] \
        || { error "Package source not found: $STADM_SRC (toolkit checkout incomplete)."; return 1; }
    [[ -f "$STADM_ADMIN_SRC/index.html" ]] \
        || { error "Admin UI source not found: $STADM_ADMIN_SRC."; return 1; }
    local parent stage old f
    parent="$(dirname "$STADM_LIB_DIR")"
    mkdir -p "$parent" || { error "Cannot create $parent."; return 1; }
    stage=$(mktemp -d "$parent/.grin-stats.new.XXXXXX") \
        || { error "Cannot create a staging dir in $parent."; return 1; }
    cp -r "$STADM_SRC/gstats" "$STADM_SRC/admin_routes" "$stage/" \
        || { rm -rf "$stage"; error "Failed to copy the gstats package."; return 1; }
    for f in "$STADM_SRC"/*.py; do
        cp "$f" "$stage/" || { rm -rf "$stage"; error "Failed to copy $f."; return 1; }
    done
    mkdir -p "$stage/admin_www" \
        && cp -r "$STADM_ADMIN_SRC/." "$stage/admin_www/" \
        || { rm -rf "$stage"; error "Failed to copy the admin UI."; return 1; }
    find "$stage" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true
    # Post-condition: the files each part of the app cannot run without.
    for f in gstats/__init__.py gstats/db.py gstats/checks/runner.py gstats/checks/market.py \
             admin_routes/__init__.py admin_routes/inbox.py admin_routes/notices.py \
             public_server.py admin_server.py cli.py deploy_tools.py \
             admin_www/index.html admin_www/js/app.js admin_www/js/screens/inbox.js; do
        [[ -s "$stage/$f" ]] || { rm -rf "$stage"; error "Package copy is missing $f."; return 1; }
    done
    chmod -R u=rwX,go=rX "$stage" || { rm -rf "$stage"; error "Cannot set modes on $stage."; return 1; }
    if [[ -e "$STADM_LIB_DIR" ]]; then
        old="$parent/.grin-stats.old.$$"
        rm -rf "$old"
        # The stamp belongs to the tree being replaced; the caller writes a new one.
        mv -T "$STADM_LIB_DIR" "$old" || { rm -rf "$stage"; error "Cannot move the old $STADM_LIB_DIR aside."; return 1; }
        if ! mv -T "$stage" "$STADM_LIB_DIR"; then
            mv -T "$old" "$STADM_LIB_DIR" 2>/dev/null || true
            rm -rf "$stage"; error "Cannot move the new package into $STADM_LIB_DIR."; return 1
        fi
        rm -f "$STADM_LIB_DIR/.toolkit_stamp"
        rm -rf "$old" || warn "Could not remove $old."
    else
        mv -T "$stage" "$STADM_LIB_DIR" || { rm -rf "$stage"; error "Cannot create $STADM_LIB_DIR."; return 1; }
    fi
    success "Stats package installed: $STADM_LIB_DIR (admin UI in admin_www/)."
}

# The hourly checker stays a file of its own in /usr/local/bin: it reads the
# shipped sidecars from its own directory, and the package from STADM_LIB_DIR.
stadm_install_checker() {
    local bindir f
    bindir="$(dirname "$ECOSYSTEM_CHECKER_BIN")"
    cp "$SCRIPT_DIR/lib/06_ecosystem_checker.py" "$ECOSYSTEM_CHECKER_BIN" \
        || { error "Failed to install $ECOSYSTEM_CHECKER_BIN."; return 1; }
    chmod 755 "$ECOSYSTEM_CHECKER_BIN" || { error "Cannot chmod $ECOSYSTEM_CHECKER_BIN."; return 1; }
    for f in "${STADM_SIDECARS[@]}"; do
        cp "$SCRIPT_DIR/lib/$f" "$bindir/$f" || { error "Failed to copy $f to $bindir."; return 1; }
    done
}

# Schema migrations + the one-time legacy import. Run after every package copy.
stadm_init_db() {
    ( set -a; . "$DATA_DIR/config.env"; set +a
      python3 "$ECOSYSTEM_CHECKER_BIN" --init-db ) \
        || { error "Database init / migration failed (grin-ecosystem-checker --init-db)."; return 1; }
}

stadm_install_cli() {
    cat > "$STADM_CLI_BIN" <<WRAP || { error "Cannot write $STADM_CLI_BIN."; return 1; }
#!/bin/bash
# gstats-admin — Global Grin Health admin CLI (installed by toolkit Script 06).
# Loads the same config.env the services use, then runs the package's cli.py.
set -a
[ -r "$DATA_DIR/config.env" ] && . "$DATA_DIR/config.env"
set +a
exec /usr/bin/python3 -I $STADM_LIB_DIR/cli.py "\$@"
WRAP
    chmod 755 "$STADM_CLI_BIN" || { error "Cannot chmod $STADM_CLI_BIN."; return 1; }
}

stadm_install_units() {
    cat > "$STADM_UNIT_DIR/${SUBMIT_SERVER_SERVICE}.service" <<UNIT \
        || { error "Cannot write the ${SUBMIT_SERVER_SERVICE} unit."; return 1; }
[Unit]
Description=Global Grin Health public server (node submissions, support, reports)
After=network.target tor.service
Wants=tor.service

[Service]
Type=simple
EnvironmentFile=${DATA_DIR}/config.env
ExecStart=/usr/bin/python3 -I ${STADM_LIB_DIR}/public_server.py
Restart=on-failure
RestartSec=10
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT
    cat > "$STADM_UNIT_DIR/${STADM_ADMIN_SERVICE}.service" <<UNIT \
        || { error "Cannot write the ${STADM_ADMIN_SERVICE} unit."; return 1; }
[Unit]
Description=Global Grin Health admin server (127.0.0.1:${STADM_ADMIN_PORT}, behind nginx /admin/)
After=network.target

[Service]
Type=simple
EnvironmentFile=${DATA_DIR}/config.env
ExecStart=/usr/bin/python3 -I ${STADM_LIB_DIR}/admin_server.py
Restart=on-failure
RestartSec=10
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
UNIT
    systemctl daemon-reload || { error "systemctl daemon-reload failed."; return 1; }
    local svc rc=0
    for svc in "$SUBMIT_SERVER_SERVICE" "$STADM_ADMIN_SERVICE"; do
        systemctl enable "$svc" --quiet 2>/dev/null || warn "Could not enable $svc."
        if systemctl restart "$svc"; then
            success "$svc restarted."
        else
            error "$svc failed to start — see: journalctl -u $svc -n 30"
            rc=1
        fi
    done
    if [[ -f "$STADM_OLD_SUBMIT_BIN" ]]; then
        rm -f "$STADM_OLD_SUBMIT_BIN" || warn "Could not remove the unused $STADM_OLD_SUBMIT_BIN."
    fi
    return $rc
}

# Everything the services run from, in dependency order. Used by Install, Setup
# Nginx and every upgrade.
stadm_install_runtime() {
    stadm_ensure_config   || return 1
    stadm_install_package || return 1
    stadm_install_checker || return 1
    # The submit server of an older install still writes community_nodes.json,
    # which --init-db imports once and the store never reads again: stop it for
    # the import so a submission cannot land in the file after it. The unit
    # step below starts the new server; a failed import restarts the old one.
    local old_submit=0
    if grep -qs "$STADM_OLD_SUBMIT_BIN" "$STADM_UNIT_DIR/${SUBMIT_SERVER_SERVICE}.service" \
            && systemctl is-active --quiet "$SUBMIT_SERVER_SERVICE" 2>/dev/null; then
        systemctl stop "$SUBMIT_SERVER_SERVICE" 2>/dev/null && old_submit=1
    fi
    if ! stadm_init_db; then
        if (( old_submit )); then
            systemctl start "$SUBMIT_SERVER_SERVICE" 2>/dev/null \
                || warn "Could not restart the old $SUBMIT_SERVER_SERVICE."
        fi
        return 1
    fi
    stadm_install_cli     || return 1
    # A service that does not come up is reported; the files above are in place.
    stadm_install_units   || return 2
}

# ── Public pages ─────────────────────────────────────────────────────────────

# Page scripts (the pages' own code, header, support form, notices, changelog,
# Google tag). Without them the pages do nothing under the CSP.
stadm_deploy_public_js() {
    [[ -d "$WEB_SRC/js" ]] || { error "Page scripts not found: $WEB_SRC/js."; return 1; }
    mkdir -p "$WWW_DIR/js" || { error "Cannot create $WWW_DIR/js."; return 1; }
    cp -r "$WEB_SRC/js/." "$WWW_DIR/js/" || { error "Failed to copy page scripts to $WWW_DIR/js."; return 1; }
    local f
    for f in index.js stats.js ecosystem.js header.js support.js notices.js changelog.js ga.js; do
        [[ -s "$WWW_DIR/js/$f" ]] || { error "Page script missing after copy: js/$f"; return 1; }
    done
    chown -R www-data:www-data "$WWW_DIR/js" 2>/dev/null || warn "Could not chown $WWW_DIR/js to www-data."
}

# Stamp each page's script tags with the script's content hash
# (src="js/ecosystem.js?v=<sha1>"). nginx sends no Cache-Control for js/, so
# browsers cache a script heuristically, for days when it had not changed in
# weeks. A deploy then pairs new pages with the old script and the rows render
# broken. A changed hash is a new URL, so a changed script is fetched on the next
# page load. Run on freshly copied pages: only an unstamped src="js/<name>" is
# rewritten, so a second run changes nothing.
stadm_stamp_page_scripts() {
    local js name sum page
    for js in "$WWW_DIR"/js/*.js; do
        [[ -f "$js" ]] || continue
        name="${js##*/}"
        sum=$(sha1sum "$js" | cut -c1-10)
        [[ "$sum" =~ ^[0-9a-f]{10}$ ]] || { error "Could not hash js/$name."; return 1; }
        for page in index.html stats.html ecosystem.html _header.html; do
            [[ -f "$WWW_DIR/$page" ]] || continue
            sed -i "s|src=\"js/${name//./\\.}\"|src=\"js/${name}?v=${sum}\"|g" "$WWW_DIR/$page" \
                || { error "Could not stamp js/$name in $page."; return 1; }
        done
    done
}

# Google tag in the deployed pages + the CSP snippet that matches it. When the
# deployed pages would break under the policy (a page edited by hand), the policy
# is sent Report-Only, so the browser console names the problem and the site keeps
# working. Pass "reload" to reload nginx afterwards.
stadm_apply_page_security() {
    local ga mode=""
    ga=$(stadm_config_get GA_MEASUREMENT_ID)
    ga="${ga//[[:space:]]/}"
    # Same rule as gstats/pagecsp.py. A value it refuses (hand-edited, CRLF,
    # an old UA- ID) must not fail every deploy and upgrade: the pages go out
    # without the tag instead, and the warning says why.
    if [[ -n "$ga" && ! "$ga" =~ ^G-[A-Z0-9]{4,20}$ ]]; then
        warn "GA_MEASUREMENT_ID in $DATA_DIR/config.env is not a GA4 ID (G-XXXXXXXXXX):"
        warn "pages deployed without the Google tag. Set it again under Google Analytics (7)."
        ga=""
    fi
    if [[ -d "$WWW_DIR" ]]; then
        stadm_py analytics --www "$WWW_DIR" --ga "$ga" >/dev/null \
            || { error "Could not apply the Google tag to the pages."; return 1; }
        if ! stadm_py check --www "$WWW_DIR" --ga "$ga"; then
            warn "The deployed pages do not fit the Content-Security-Policy (listed above);"
            warn "it is sent as Report-Only until they do. Re-deploy from the toolkit (Install)."
            mode="--report-only"
        fi
    fi
    if [[ -n "$ga" ]]; then
        info "Google Analytics ($ga) applied to index.html, stats.html and ecosystem.html."
    fi
    if command -v nginx &>/dev/null; then
        stadm_py csp-snippet --out "$STADM_SNIP_CSP" --ga "$ga" $mode \
            || { error "Could not write $STADM_SNIP_CSP."; return 1; }
        if [[ "${1:-}" == "reload" && -f "$NGINX_STATS_CONF" ]]; then
            stadm_nginx_reload || return 1
        fi
    fi
}

# ── cron ─────────────────────────────────────────────────────────────────────

# flock: an overrunning hourly run (slow sites, Tor, RDAP) makes the next one
# skip instead of piling up. The daily whois refresh waits for it instead.
stadm_eco_cron_line() {
    echo "0 * * * * flock -n $DATA_DIR/grin_ecosystem.lock /bin/bash -c 'env \$(cat $DATA_DIR/config.env | tr \"\\n\" \" \") python3 $ECOSYSTEM_CHECKER_BIN --update' >> $LOG_DIR/grin_ecosystem.log 2>&1 $CRON_MARKER_ECOSYSTEM"
}

stadm_whois_cron_line() {
    echo "0 3 * * * flock -w 1800 $DATA_DIR/grin_ecosystem.lock /bin/bash -c 'env \$(cat $DATA_DIR/config.env | tr \"\\n\" \" \") python3 $ECOSYSTEM_CHECKER_BIN --whois' >> $LOG_DIR/grin_ecosystem.log 2>&1 $CRON_MARKER_WHOIS"
}

# Rewrite the ecosystem / whois lines in place when Live Updates are on; never
# adds them (that is Start Updates' job).
stadm_update_crons() {
    local existing new
    existing=$(crontab -l 2>/dev/null || true)
    echo "$existing" | grep -qE "grin_ecosystem_update|grin_whois_update" || return 0
    new=$(echo "$existing" | while IFS= read -r line; do
        case "$line" in
            *grin_ecosystem_update*) stadm_eco_cron_line ;;
            *grin_whois_update*)     stadm_whois_cron_line ;;
            *)                       printf '%s\n' "$line" ;;
        esac
    done)
    [[ "$new" == "$existing" ]] && return 0
    printf '%s\n' "$new" | grep -v '^$' | crontab - \
        || { error "Could not update the ecosystem cron lines."; return 1; }
    success "Ecosystem cron lines updated (flock against overlapping runs)."
}

# ── admin users ──────────────────────────────────────────────────────────────

stadm_status_value() {  # <key> → value from `gstats-admin status`, empty on error
    [[ -x "$STADM_CLI_BIN" ]] || return 0
    "$STADM_CLI_BIN" status 2>/dev/null | awk -F= -v k="$1" '$1==k {print $2}' || true
}

# The first admin login. The TOTP secret and otpauth URI are printed by
# gstats-admin straight to this terminal: nothing here captures or logs them.
stadm_first_password() {
    [[ -x "$STADM_CLI_BIN" ]] || return 0
    if [[ "$(stadm_status_value admin_users)" =~ ^[1-9] ]]; then
        return 0
    fi
    local domain; domain=$(stadm_config_get STATS_DOMAIN)
    if [[ ! -t 0 ]]; then
        info "No admin login yet. Create one over SSH: gstats-admin set-password <user>"
        return 0
    fi
    echo ""
    echo -e "${BOLD}Admin web login${RESET} ${DIM}(https://${domain:-<stats domain>}/admin/)${RESET}"
    echo -e "  No admin user exists yet. Create one now? It can also be done later with"
    echo -e "  ${CYAN}gstats-admin set-password <user>${RESET} or Network Stats → Admin Web."
    echo -ne "${BOLD}Create the admin user now? [Y/n]: ${RESET}"
    local ans; read -r ans || return 0
    [[ "${ans,,}" == "n" ]] && return 0
    stadm_set_password_prompt
}

stadm_set_password_prompt() {
    local user
    echo -ne "${BOLD}Admin username [admin]: ${RESET}"
    read -r user || return 0
    user="${user:-admin}"
    echo ""
    warn "If you enrol TOTP, the secret is shown on this screen only. Add it to your"
    warn "authenticator app, then clear the screen. Do not paste it into chat, tickets"
    warn "or logs: it is the second factor itself."
    echo ""
    "$STADM_CLI_BIN" set-password "$user" \
        || { error "Admin user was not created (see the message above)."; return 1; }
}

# ── orchestration ────────────────────────────────────────────────────────────

# Hash of every toolkit file this product deploys. A change re-runs stadm_apply.
stadm_source_stamp() {
    ( cd "$TOOLKIT_ROOT" || exit 1
      { find scripts/lib/06_stats_app web/06_stats_map -type f \
            ! -path '*/tests/*' ! -path '*/__pycache__/*' -print0
        printf '%s\0' scripts/06_global_grin_health.sh scripts/lib/06_lib_stats_admin.sh \
            scripts/lib/06_lib_stats_nginx.sh \
            scripts/lib/06_ecosystem_checker.py "${STADM_SIDECARS[@]/#/scripts/lib/}"
      } | LC_ALL=C sort -z | xargs -0 sha256sum ) 2>/dev/null | sha256sum | cut -c1-64
}

stadm_is_installed() {
    [[ -f "$DATA_DIR/config.env" && -f "$ECOSYSTEM_CHECKER_BIN" ]]
}

# Every non-interactive step, for Install and for upgrades. Returns 1 when any
# step failed (the box keeps working on what was applied).
stadm_apply() {
    local rc=0
    stadm_install_runtime || rc=$?
    (( rc == 1 )) && return 1
    if [[ -d "$WWW_DIR" ]]; then
        _deploy_stats_pages || rc=1
    fi
    stadm_nginx_apply || rc=1
    stadm_update_crons || rc=1
    stadm_refresh_ecosystem
    chown -R www-data:www-data "$WWW_DIR/data" 2>/dev/null || true
    (( rc == 0 ))
}

# Rebuild ecosystem.json, changelog.json and notices.json from the store. A box
# upgraded from before the check store has no stored results yet: a render then
# would replace the live ecosystem.json (the old checker's real results, which
# the page still reads) with every row "not checked yet" until the next hourly
# run. That file is kept and one check runs now instead.
stadm_refresh_ecosystem() {
    if [[ "$(stadm_status_value check_rows)" == "0" && -s "$WWW_DIR/data/ecosystem.json" ]]; then
        stadm_check_soon
        return 0
    fi
    "$STADM_CLI_BIN" render >/dev/null 2>&1 \
        || warn "Page rebuild skipped (no check results yet?) — the hourly checker writes it."
}

# One ecosystem check in the background (about a minute), under the cron's lock
# so it never overlaps the hourly run. Only while Live Updates are on: with the
# cron off the operator runs checks by hand.
stadm_check_soon() {
    crontab -l 2>/dev/null | grep -q "grin_ecosystem_update" || return 0
    ( set -a; . "$DATA_DIR/config.env"; set +a
      nohup flock -n "$DATA_DIR/grin_ecosystem.lock" python3 "$ECOSYSTEM_CHECKER_BIN" --update \
          >> "$LOG_DIR/grin_ecosystem.log" 2>&1 < /dev/null & ) \
        || { warn "Could not start the first ecosystem check — the hourly run does it."; return 0; }
    info "First ecosystem check started in the background; the page keeps its last results until it ends."
}

stadm_write_stamp() {
    stadm_source_stamp > "$STADM_STAMP_FILE" || warn "Could not write $STADM_STAMP_FILE."
}

# Re-apply when the toolkit's copy changed since the last apply. Quiet and quick
# when nothing changed or the stats site is not installed on this box.
stadm_auto_upgrade() {
    stadm_is_installed || return 0
    [[ $EUID -eq 0 ]] || return 0
    local want have
    want=$(stadm_source_stamp)
    have=$(cat "$STADM_STAMP_FILE" 2>/dev/null || true)
    [[ -n "$want" && "$want" == "$have" ]] && return 0
    echo ""
    info "Global Grin Health: applying the updated toolkit to the installed stats site..."
    if stadm_apply; then
        stadm_write_stamp
        success "Global Grin Health is up to date."
        log "stadm_auto_upgrade applied stamp $want"
        stadm_first_password || true
        return 0
    fi
    warn "Global Grin Health update finished with errors (above); it is retried on the next start."
    return 1
}

# Network Stats → Admin Web: status of the admin and the login tasks that do not
# need the CLI's syntax.
stadm_admin_menu() {
    require_root || return 1
    while true; do
        clear
        echo -e "\n${BOLD}${CYAN}── Admin Web ──${RESET}\n"
        if [[ ! -x "$STADM_CLI_BIN" ]]; then
            warn "The admin is not installed yet — run Install (1)."
            pause; return 0
        fi
        local domain users unread state
        domain=$(stadm_config_get STATS_DOMAIN)
        users=$(stadm_status_value admin_users)
        unread=$(stadm_status_value inbox_new)
        state="${RED}✗ stopped${RESET}"
        systemctl is-active "$STADM_ADMIN_SERVICE" &>/dev/null && state="${GREEN}✓ running${RESET}"
        if [[ -n "$domain" ]]; then
            echo -e "  Login page   https://$domain/admin/"
        else
            echo -e "  Login page   ${YELLOW}set up nginx first (5)${RESET}"
        fi
        echo -e "  Service      $state  ${DIM}($STADM_ADMIN_SERVICE, 127.0.0.1:$STADM_ADMIN_PORT)${RESET}"
        echo -e "  Admin users  ${users:-?}    Inbox unread  ${unread:-?}"
        echo ""
        echo -e "  ${GREEN}1${RESET}) Create user / set password  ${DIM}(TOTP enrolment offered)${RESET}"
        echo -e "  ${GREEN}2${RESET}) Unlock all logins           ${DIM}(clears lockouts and the global brake)${RESET}"
        echo -e "  ${GREEN}3${RESET}) Restart admin service"
        echo -e "  ${DIM}0) Back${RESET}"
        echo ""
        echo -e "  ${DIM}More over SSH: gstats-admin --help (allow-list, TOTP reset, pause submissions)${RESET}"
        echo -ne "${BOLD}Select [0-3]: ${RESET}"
        local c; read -r c || return 0
        case "$c" in
            1) stadm_set_password_prompt || true; pause ;;
            2) "$STADM_CLI_BIN" unlock --all || true; pause ;;
            3) if systemctl restart "$STADM_ADMIN_SERVICE"; then success "Restarted."; else error "Restart failed — journalctl -u $STADM_ADMIN_SERVICE -n 30"; fi; pause ;;
            0|"") return 0 ;;
            *) warn "Invalid option."; sleep 1 ;;
        esac
    done
}
