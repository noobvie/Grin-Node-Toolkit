# =============================================================================
# 08_lib_ecosystem_hide.sh — Hide / un-hide entries of the ecosystem status page
#                            (Global Grin Health, ecosystem.html) from hub 08.
# =============================================================================
# Sourced, not executed — no shebang (see CLAUDE.md). Uses the caller's colours
# and info/success/warn/error/pause.
#
# The page's entries come from 06_ecosystem_sites.json + 06_ecosystem_dev.json,
# which ship with the toolkit (a self-update overwrites them), plus entries the
# operator added in the admin. The operator's choices live in stats.db, so they
# survive updates. This menu is the SSH way to the same hide / un-hide the web
# admin offers: it calls the gstats-admin CLI (installed by Global Grin Health),
# which writes the change with an audit row, then rebuilds the page at once.
#
# ⚠ ERREXIT: dispatched as `ecohide_menu || true`, so errexit is off for the
# whole body. Every command whose failure matters is checked explicitly.
# =============================================================================

ECOHIDE_STATS_DIR="/opt/grin/grin-stats"
ECOHIDE_CONFIG_ENV="$ECOHIDE_STATS_DIR/config.env"
ECOHIDE_CLI="/usr/local/bin/gstats-admin"
ECOHIDE_CHECKER_BIN="/usr/local/bin/grin-ecosystem-checker"
ECOHIDE_WWW_DATA="/var/www/grin-stats/data"

ecohide_cron_active() {
    crontab -l 2>/dev/null | grep -q "grin_ecosystem_update"
}

# Rebuild ecosystem.json from the store (no network): the change shows at once.
ecohide_render() {
    if "$ECOHIDE_CLI" render >/dev/null; then
        chown -R www-data:www-data "$ECOHIDE_WWW_DATA" 2>/dev/null || true
        return 0
    fi
    warn "The change is saved, but the page was not rebuilt; the next hourly check rebuilds it."
    return 1
}

# Same invocation as Global Grin Health → Import Data → "Run ecosystem check now".
ecohide_run_checker() {
    if [[ ! -f "$ECOHIDE_CHECKER_BIN" ]]; then
        warn "Ecosystem checker not installed — install Global Grin Health stats first."
        return 1
    fi
    if [[ ! -r "$ECOHIDE_CONFIG_ENV" ]]; then
        error "Cannot read $ECOHIDE_CONFIG_ENV (run as root?)."
        return 1
    fi
    info "Running the ecosystem checker (HTTP + TCP checks — can take a minute or two)..."
    local rc=0
    # The hourly cron's lock (06_lib_stats_admin.sh): never two runs at once.
    # shellcheck disable=SC2046
    flock -n -E 75 "$ECOHIDE_STATS_DIR/grin_ecosystem.lock" \
        env $(tr '\n' ' ' < "$ECOHIDE_CONFIG_ENV") python3 "$ECOHIDE_CHECKER_BIN" --update || rc=$?
    if (( rc == 75 )); then
        warn "A check is already running (the hourly run); its result shows when it ends."
        return 0
    fi
    if (( rc == 0 )); then
        chown -R www-data:www-data "$ECOHIDE_WWW_DATA" 2>/dev/null || true
        success "Ecosystem check done."
    else
        error "Ecosystem checker failed (exit $rc)."
        return 1
    fi
}

ecohide_menu() {
    while true; do
        clear
        echo -e "${BOLD}${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
        echo -e "${BOLD}${CYAN}  Ecosystem Page Entries  ${DIM}(hide / un-hide rows on ecosystem.html)${RESET}"
        echo -e "${BOLD}${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
        echo ""
        if [[ ! -d "$ECOHIDE_STATS_DIR" ]]; then
            warn "$ECOHIDE_STATS_DIR not found — Global Grin Health stats are not installed here."
            pause; return 0
        fi
        if [[ ! -x "$ECOHIDE_CLI" ]]; then
            warn "The Global Grin Health admin package is not installed yet ($ECOHIDE_CLI missing)."
            echo -e "  Open Global Grin Health (main menu 6) once: it applies the toolkit update,"
            echo -e "  or run Network Stats → Install there."
            pause; return 0
        fi

        local out rc=0
        out="$("$ECOHIDE_CLI" list)" || rc=$?
        if (( rc != 0 )); then
            error "Could not read the entry list (gstats-admin list exit $rc)."
            pause; return 1
        fi

        local -a urls=() flags=()
        local idx flag cat name url last_cat="" hidden_n=0
        while IFS=$'\t' read -r idx flag cat name url; do
            [[ -n "$idx" ]] || continue
            urls+=("$url"); flags+=("$flag")
            # gstats-admin lists an override whose entry left the shipped list as "-".
            [[ "$cat" == "-" ]] && cat="(no longer listed)"
            [[ -n "$cat" ]] || cat="Other"
            if [[ "$cat" != "$last_cat" ]]; then
                echo -e "  ${BOLD}${cat}${RESET}"
                last_cat="$cat"
            fi
            if [[ "$flag" == "H" ]]; then
                hidden_n=$(( hidden_n + 1 ))
                printf "  ${YELLOW}%3s${RESET}) ${RED}[hidden]${RESET} ${DIM}%-30s %s${RESET}\n" "$idx" "$name" "$url"
            else
                printf "  ${GREEN}%3s${RESET})          %-30s ${DIM}%s${RESET}\n" "$idx" "$name" "$url"
            fi
        done <<< "$out"

        echo ""
        echo -e "  ${DIM}${#urls[@]} entries, $hidden_n hidden. Stored in stats.db; the web admin (/admin/) shows the same list.${RESET}"
        echo -e "  ${DIM}A change rebuilds the page at once; r runs the full network check.${RESET}"
        if ! ecohide_cron_active; then
            echo -e "  ${YELLOW}Ecosystem cron is not active — site status only updates when you press r.${RESET}"
        fi
        echo ""
        echo -e "  ${GREEN}<number>${RESET}) Hide / un-hide that entry"
        echo -e "  ${GREEN}r${RESET})        Run the ecosystem checker now"
        echo -e "  ${DIM}0${RESET})        Back"
        echo ""
        echo -ne "${BOLD}Select: ${RESET}"
        local c; read -r c || return 0
        case "${c,,}" in
            0|"") break ;;
            r)
                ecohide_run_checker || true
                pause
                ;;
            *)
                # 10# — a leading zero ("08") would otherwise be read as octal.
                if [[ "$c" =~ ^[0-9]+$ ]] && (( ${#c} <= 4 )) && (( 10#$c >= 1 && 10#$c <= ${#urls[@]} )); then
                    local n=$(( 10#$c - 1 )) action="hide"
                    [[ "${flags[$n]}" == "H" ]] && action="unhide"
                    if "$ECOHIDE_CLI" "$action" "${urls[$n]}" >/dev/null; then
                        if [[ "$action" == "unhide" ]]; then
                            success "Un-hidden: ${urls[$n]}"
                        else
                            success "Hidden: ${urls[$n]}"
                        fi
                        ecohide_render || true
                        sleep 1
                    else
                        error "gstats-admin $action failed (message above)."
                        pause
                    fi
                else
                    warn "Invalid selection."; sleep 1
                fi
                ;;
        esac
    done
}
