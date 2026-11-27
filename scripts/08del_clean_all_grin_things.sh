#!/bin/bash
# =============================================================================
# 08del_clean_all_grin_things.sh - Full Grin Node Cleanup (Nuclear Option)
# =============================================================================
# Removes EVERYTHING Grin-related from this server:
#   · Running Grin node/wallet processes and tmux sessions
#   · nginx web root directories referenced by Grin configs
#   · nginx domain and reverse-proxy configuration files
#   · Grin binary install directories (/grin*, /usr/local/bin/grin*)
#   · Chain data and wallet files ($HOME/.grin/)
#   · Grin toolkit log files
#   · The node event recorder — its evidence bundles only after a separate
#     question (No = moved to /root/grin-node-events-saved_<UTC>/ first)
#
# Each step requires individual confirmation before executing.
# This script CANNOT be undone. Back up wallet seeds before running.
# =============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ─── Colors ───────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; DIM='\033[2m'; RESET='\033[0m'

# ─── Logging ──────────────────────────────────────────────────────────────────
LOG_DIR="/opt/grin/logs"
LOG_FILE="$LOG_DIR/grin_full_cleanup_$(date +%Y%m%d_%H%M%S).log"
mkdir -p "$LOG_DIR"

log()     { echo "[$(date -u '+%Y-%m-%d %H:%M:%S UTC')] $*" >> "$LOG_FILE" 2>/dev/null || true; }
info()    { echo -e "${CYAN}[INFO]${RESET}  $*"; log "[INFO]  $*"; }
success() { echo -e "${GREEN}[OK]${RESET}    $*"; log "[OK]    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${RESET}  $*"; log "[WARN]  $*"; }
error()   { echo -e "${RED}[ERROR]${RESET} $*"; log "[ERROR] $*"; }

# ─── Helpers ──────────────────────────────────────────────────────────────────
confirm_step() {
    # Returns 0 (true) if user types exactly 'y', else 1 (false)
    local prompt="$1"
    echo ""
    echo -ne "${BOLD}${YELLOW}▶ $prompt [y/N]: ${RESET}"
    read -r ans
    [[ "${ans,,}" == "y" ]]
}

section() {
    echo ""
    echo -e "${BOLD}${CYAN}── $* ──${RESET}"
    echo ""
}

# ─── Process guard ────────────────────────────────────────────────────────────
# Returns 0 if no grin/grin-wallet processes are running, 1 otherwise.
# Prints a warning with the surviving PIDs when returning 1.
_require_grin_stopped() {
    local survivors
    survivors=$(pgrep -f 'grin server run\|grin-wallet' 2>/dev/null || true)
    if [[ -n "$survivors" ]]; then
        warn "Grin processes are still running (PIDs: $(echo "$survivors" | tr '\n' ' '))."
        warn "Complete STEP 1 (stop all Grin processes) before this step."
        log "[GUARD] Blocked — surviving PIDs: $survivors"
        return 1
    fi
    return 0
}

# =============================================================================
# STEP 1 — Stop all Grin processes
# =============================================================================
step_stop_processes() {
    section "STEP 1: Stop All Grin Processes"

    # ── Detect by port (node + wallet ports) ──────────────────────────────────
    local found_ports=()
    for port in 3414 13414 3415 13415; do
        local pid
        pid=$(ss -tlnp "sport = :$port" 2>/dev/null | grep -oP 'pid=\K[0-9]+' | head -1 || true)
        [[ -n "$pid" ]] && found_ports+=("$port:$pid")
    done

    # ── Detect by process name (catches orphans + wallet processes off-port) ──
    local named_pids=()
    while IFS= read -r pid; do
        # Skip if already captured via port scan
        local already=false
        for entry in "${found_ports[@]}"; do
            [[ "${entry##*:}" == "$pid" ]] && already=true && break
        done
        $already || named_pids+=("$pid")
    done < <(pgrep -f 'grin server run\|grin-wallet' 2>/dev/null || true)

    # ── Detect tmux sessions — on BOTH tmux servers ────────────────────────────
    # Nodes run grin-owned on the grin user's tmux socket (the gtmux socket);
    # wallets and legacy sessions live on root's default socket. A session
    # missed on either server would keep its process alive past this step.
    local grin_sock=""
    local _guid; _guid=$(id -u grin 2>/dev/null || true)
    if [[ -n "$_guid" && -S "/tmp/tmux-${_guid}/default" ]]; then grin_sock="/tmp/tmux-${_guid}/default"; fi
    local tmux_sessions=""
    tmux_sessions=$( { tmux ls -F '#{session_name}' 2>/dev/null || true
                       [[ -n "$grin_sock" ]] && tmux -S "$grin_sock" ls -F '#{session_name}' 2>/dev/null || true
                     } | grep '^grin_' | sort -u || true)

    if [[ ${#found_ports[@]} -eq 0 && ${#named_pids[@]} -eq 0 && -z "$tmux_sessions" ]]; then
        success "No Grin processes or tmux sessions running. Skipping."
        log "[STEP 1] Nothing to stop."
        return
    fi

    info "Detected running Grin processes:"
    for entry in "${found_ports[@]}"; do
        local port="${entry%%:*}" pid="${entry##*:}"
        local cmd; cmd=$(ps -p "$pid" -o comm= 2>/dev/null || echo "?")
        echo -e "  ${YELLOW}→${RESET} Port $port  PID $pid  ($cmd)"
    done
    for pid in "${named_pids[@]}"; do
        local cmd; cmd=$(ps -p "$pid" -o comm= 2>/dev/null || echo "?")
        echo -e "  ${YELLOW}→${RESET} Orphan / wallet  PID $pid  ($cmd)"
    done
    if [[ -n "$tmux_sessions" ]]; then
        while IFS= read -r sess; do
            echo -e "  ${YELLOW}→${RESET} tmux session: $sess"
        done <<< "$tmux_sessions"
    fi

    if confirm_step "Kill all Grin processes and close Grin tmux sessions?"; then
        local stop_timeout=30

        # ── Planned-stop markers for the node event recorder ──────────────────
        # Written BEFORE any signal (a marker must name the live pid), so the
        # recorder, if installed, logs this wipe as planned and not an outage.
        # Best-effort: the stop proceeds whatever happens here.
        if [[ -f "$SCRIPT_DIR/lib/grin_node_control.sh" ]]; then
            # shellcheck source=lib/grin_node_control.sh
            if source "$SCRIPT_DIR/lib/grin_node_control.sh"; then
                gnc_mark_all_planned_stops "full cleanup" || true
            fi
        fi

        # ── Graceful SIGTERM → SIGKILL on port-bound processes ────────────────
        for entry in "${found_ports[@]}"; do
            local port="${entry%%:*}" pid="${entry##*:}"
            info "PID $pid on port $port — sending SIGTERM..."
            kill -TERM "$pid" 2>/dev/null || true
            local elapsed=0
            while ps -p "$pid" >/dev/null 2>&1 && [[ $elapsed -lt $stop_timeout ]]; do
                sleep 2; elapsed=$((elapsed + 2))
                [[ $((elapsed % 10)) -eq 0 ]] && info "Waiting for PID $pid... (${elapsed}s)"
            done
            if ps -p "$pid" >/dev/null 2>&1; then
                warn "PID $pid still alive after ${stop_timeout}s — sending SIGKILL..."
                kill -KILL "$pid" 2>/dev/null || true
                sleep 1
            fi
            success "Process on port $port stopped."
            log "[STEP 1] Stopped port $port PID $pid"
        done

        # ── Kill tmux sessions — on BOTH tmux servers ─────────────────────────
        if [[ -n "$tmux_sessions" ]]; then
            while IFS= read -r sess; do
                local killed=false
                if tmux kill-session -t "$sess" 2>/dev/null; then killed=true; fi
                if [[ -n "$grin_sock" ]] && tmux -S "$grin_sock" kill-session -t "$sess" 2>/dev/null; then killed=true; fi
                if $killed; then
                    success "tmux session '$sess' closed."
                else
                    warn "Could not close tmux session '$sess'."
                fi
                log "[STEP 1] Killed tmux session: $sess"
            done <<< "$tmux_sessions"
        fi

        # ── Final sweep — SIGKILL any surviving grin* processes by name ───────
        # Catches orphaned children that survived after their tmux parent died.
        sleep 1
        local survivors
        survivors=$(pgrep -f 'grin server run\|grin-wallet' 2>/dev/null || true)
        if [[ -n "$survivors" ]]; then
            warn "Orphaned process(es) still alive — sending SIGKILL (PIDs: $(echo "$survivors" | tr '\n' ' '))..."
            echo "$survivors" | xargs -r kill -KILL 2>/dev/null || true
            sleep 1
            log "[STEP 1] SIGKILL sweep: $survivors"
        fi

        # ── Verify ────────────────────────────────────────────────────────────
        local remaining
        remaining=$(pgrep -f 'grin server run\|grin-wallet' 2>/dev/null || true)
        if [[ -n "$remaining" ]]; then
            warn "Could not kill all Grin processes (PIDs: $(echo "$remaining" | tr '\n' ' '))."
            warn "Later steps that delete install directories may fail or leave partial files."
            log "[STEP 1] Remaining after kill: $remaining"
        else
            success "All Grin processes stopped."
            log "[STEP 1] All processes cleared."
        fi
    else
        info "Skipped — processes still running. Deletion steps will be blocked."
        log "[STEP 1] SKIPPED by user."
    fi
}

# =============================================================================
# STEP 2 — Remove nginx web directories
# =============================================================================
step_remove_web_dirs() {
    section "STEP 2: Remove Grin Web and Data Directories (/var/www, /var/lib)"

    if [[ ! -d /etc/nginx/sites-available ]]; then
        info "nginx not installed. Skipping."
        log "[STEP 2] nginx not found. Skipped."
        return
    fi

    # Collect unique Grin web/data dirs from three sources:
    #   A) nginx configs named *grin* or whose root path contains 'grin'
    #   B) any directory under /var/www/ whose name contains 'grin'
    #      (also catches fullmain/prunemain/prunetest and any custom api dirs)
    #   C) any directory under /var/lib/ whose name contains 'grin'
    local -a web_dirs=()
    local seen=""

    # Source A — scan nginx configs
    while IFS= read -r conf; do
        local root_dir
        root_dir=$(grep -oP '(?<=root\s)[^;]+' "$conf" 2>/dev/null | head -1 | xargs 2>/dev/null || true)
        [[ -z "$root_dir" || ! -d "$root_dir" ]] && continue
        if [[ "$root_dir" == *grin* || "$conf" == *grin* ]]; then
            [[ "$seen" == *"|$root_dir|"* ]] && continue
            seen+="|$root_dir|"
            web_dirs+=("$root_dir")
        fi
    done < <(find /etc/nginx/sites-available -type f 2>/dev/null || true)

    # Source B — any dir under /var/www/ whose name contains 'grin'
    #   Depth 1 only — catches fullmain/prunemain/prunetest and grin-api/* dirs
    while IFS= read -r _d; do
        [[ "$seen" == *"|$_d|"* ]] && continue
        seen+="|$_d|"
        web_dirs+=("$_d")
    done < <(find /var/www -mindepth 1 -maxdepth 1 -type d -iname '*grin*' 2>/dev/null || true)

    # Also catch the fixed Grin node-type dirs (fullmain/prunemain/prunetest)
    # which don't have 'grin' in the name but are exclusively used by Grin
    for _d in /var/www/fullmain /var/www/prunemain /var/www/prunetest; do
        [[ -d "$_d" ]] || continue
        [[ "$seen" == *"|$_d|"* ]] && continue
        seen+="|$_d|"
        web_dirs+=("$_d")
    done

    # Source C — any dir under /var/lib/ whose name contains 'grin'
    while IFS= read -r _d; do
        [[ "$seen" == *"|$_d|"* ]] && continue
        seen+="|$_d|"
        web_dirs+=("$_d")
    done < <(find /var/lib -mindepth 1 -maxdepth 1 -type d -iname '*grin*' 2>/dev/null || true)

    if [[ ${#web_dirs[@]} -eq 0 ]]; then
        info "No Grin web/data directories found. Skipping."
        log "[STEP 2] No web/data dirs found. Skipped."
        return
    fi

    info "Found Grin web/data directories:"
    for d in "${web_dirs[@]}"; do
        local sz
        sz=$(du -sh "$d" 2>/dev/null | awk '{print $1}' || echo "?")
        echo -e "  ${YELLOW}→${RESET} $d  ${DIM}($sz)${RESET}"
    done

    if confirm_step "Permanently delete all Grin directories listed above?"; then
        for d in "${web_dirs[@]}"; do
            info "Removing $d ..."
            rm -rf "${d:?}"
            success "Removed: $d"
            log "[STEP 2] DELETED web dir: $d"
        done
    else
        info "Skipped — web directories kept."
        log "[STEP 2] SKIPPED by user."
    fi
}

# =============================================================================
# STEP 3 — Remove all Grin nginx configs (fileserver + reverse proxy)
# =============================================================================
step_remove_nginx_configs() {
    section "STEP 3: Remove Grin nginx Configuration Files"

    if [[ ! -d /etc/nginx/sites-available ]]; then
        info "nginx not installed. Skipping."
        log "[STEP 3] nginx not found. Skipped."
        return
    fi

    # Known config names that the *grin* scan below would MISS because the
    # toolkit does not put "grin" in every filename it writes.
    local -a known_proxy=(
        "grin-node-api"
        "grin-node-api-testnet"
        "grin-wallet"
        "grin-wallet-testnet"
        "floonet-relay"          # script 091 — upstream naming, no "grin"
    )

    local -a found_confs=()
    local seen=""

    # Scan sites-available for anything named *grin*
    while IFS= read -r conf; do
        [[ "$seen" == *"|$conf|"* ]] && continue
        seen+="|$conf|"
        found_confs+=("$conf")
    done < <(find /etc/nginx/sites-available -name '*grin*' -type f 2>/dev/null || true)

    # Also check the known proxy names even if not named *grin* (shouldn't happen, but safe)
    for name in "${known_proxy[@]}"; do
        local path="/etc/nginx/sites-available/$name"
        [[ -f "$path" && "$seen" != *"|$path|"* ]] && found_confs+=("$path") && seen+="|$path|"
    done

    # Check conf.d for bandwidth maps AND the rate-limit zone files.
    #
    # Zone confs are named by CONVENTION as script<NN>-<thing>.conf (CLAUDE.md),
    # e.g. script09-transporter-testnet.conf — none of them contain "grin", so
    # the *grin* glob alone left every zone file behind. An orphaned
    # limit_req_zone is not harmless: nginx loads every conf.d file into the http
    # context, so a leftover zone can collide with a later reinstall.
    local -a confds=()
    local cseen=""
    local pat
    for pat in '*grin*' 'script[0-9][0-9]-*.conf'; do
        while IFS= read -r f; do
            [[ -n "$f" ]] || continue
            [[ "$cseen" == *"|$f|"* ]] && continue
            cseen+="|$f|"
            confds+=("$f")
        done < <(find /etc/nginx/conf.d -maxdepth 1 -name "$pat" -type f 2>/dev/null || true)
    done

    # And /etc/nginx/snippets/ — the third place the toolkit writes nginx files, and the
    # one nothing else swept. Snippets are only ever reached via "include", so a leftover
    # is inert rather than a boot failure (unlike a conf.d zone) — but it is still a stale
    # CSP/HSTS the next install silently inherits if the filename happens to match.
    # Three naming families are in play and none is covered by the *grin* glob alone:
    # script07-<svc>-headers.conf / -page-headers.conf (pool), accio-<net>-*.conf (052),
    # and grin-api.conf (06). Swept LAST so the vhosts that include them are already gone.
    local -a snippets=()
    local sseen=""
    for pat in '*grin*' 'script[0-9][0-9]-*.conf' 'accio-*.conf'; do
        while IFS= read -r f; do
            [[ -n "$f" ]] || continue
            [[ "$sseen" == *"|$f|"* ]] && continue
            sseen+="|$f|"
            snippets+=("$f")
        done < <(find /etc/nginx/snippets -maxdepth 1 -name "$pat" -type f 2>/dev/null || true)
    done

    if [[ ${#found_confs[@]} -eq 0 && ${#confds[@]} -eq 0 && ${#snippets[@]} -eq 0 ]]; then
        info "No Grin nginx configs found. Skipping."
        log "[STEP 3] No nginx configs found. Skipped."
        return
    fi

    info "Found Grin nginx config files:"
    for c in "${found_confs[@]}"; do
        local symlink="/etc/nginx/sites-enabled/$(basename "$c")"
        local enabled_label="${DIM}disabled${RESET}"
        [[ -L "$symlink" ]] && enabled_label="${GREEN}enabled${RESET}"
        echo -e "  ${YELLOW}→${RESET} $c  ($enabled_label)"
    done
    for c in "${confds[@]}"; do
        echo -e "  ${YELLOW}→${RESET} $c  ${DIM}(conf.d)${RESET}"
    done
    for c in "${snippets[@]}"; do
        echo -e "  ${YELLOW}→${RESET} $c  ${DIM}(snippets)${RESET}"
    done

    if confirm_step "Remove all Grin nginx configs and reload nginx?"; then
        for c in "${found_confs[@]}"; do
            local name
            name="$(basename "$c")"
            rm -f "/etc/nginx/sites-enabled/$name"
            rm -f "$c"
            success "Removed nginx config: $name"
            log "[STEP 3] DELETED nginx config: $c"
        done
        for c in "${confds[@]}"; do
            rm -f "$c"
            info "Removed conf.d file: $(basename "$c")"
            log "[STEP 3] DELETED conf.d: $c"
        done
        for c in "${snippets[@]}"; do
            rm -f "$c"
            info "Removed snippet: $(basename "$c")"
            log "[STEP 3] DELETED snippet: $c"
        done

        if nginx -t 2>/dev/null; then
            systemctl reload nginx 2>/dev/null \
                && success "nginx reloaded." \
                || warn "nginx reload failed — check manually."
            log "[STEP 3] nginx reloaded."
        else
            warn "nginx config test failed — check /etc/nginx manually before reloading."
            log "[STEP 3] nginx -t failed after removal."
        fi
    else
        info "Skipped — nginx configs kept."
        log "[STEP 3] SKIPPED by user."
    fi
}

# =============================================================================
# STEP 4 — Remove Grin binary / install directories
# =============================================================================
# =============================================================================
# STEP 3b — Remove systemd units the toolkit installs
# =============================================================================
# Without this, a full cleanup deletes /opt/grin while leaving ~15 enabled units
# behind. Most of them carry Restart=always, so each one respawns every 15 s
# against a binary that no longer exists — a permanent journal flood plus a boot
# that is slower and noisier than before the "cleanup". Units must go BEFORE the
# install dirs (step 4), or the services fight the deletion as it happens.
#
# Matching is by NAME, deliberately: rate-limit confs and units introduced later
# do not all contain "grin" (floonet-rs is the standing example), so a bare
# *grin* glob silently misses whole products.
step_remove_systemd_services() {
    section "STEP 3b: Remove Grin systemd Services"

    [[ -d /etc/systemd/system ]] || { info "No systemd unit dir. Skipping."; return; }

    local -a patterns=(
        'grin-*.service'          # transporter, fidelius, secret-sync, access-watch, wallet-bridge
        'grinscan-*.service'      # 06b explorer
        'floonet-rs.service'      # 091 — no "grin" in the name
        'grin-*.timer'            # grin-secret-sync.timer
    )

    local -a found=()
    local seen="" p f
    for p in "${patterns[@]}"; do
        while IFS= read -r f; do
            [[ -n "$f" ]] || continue
            [[ "$seen" == *"|$f|"* ]] && continue
            seen+="|$f|"
            found+=("$f")
        done < <(find /etc/systemd/system -maxdepth 1 -name "$p" 2>/dev/null || true)
    done

    if [[ ${#found[@]} -eq 0 ]]; then
        info "No Grin systemd units found. Skipping."
        log "[STEP 3b] No systemd units found."
        return
    fi

    info "Found Grin systemd units:"
    for f in "${found[@]}"; do
        local name state
        name="$(basename "$f")"
        state=$(systemctl is-active "$name" 2>/dev/null || echo "inactive")
        echo -e "  ${YELLOW}→${RESET} $name  ${DIM}($state)${RESET}"
    done

    if confirm_step "Stop, disable and remove these systemd units?"; then
        for f in "${found[@]}"; do
            local name; name="$(basename "$f")"
            systemctl stop "$name" 2>/dev/null || true
            systemctl disable "$name" 2>/dev/null || true
            rm -f "$f"
            # Drop-ins live beside the unit and survive its removal.
            rm -rf "/etc/systemd/system/${name}.d"
            success "Removed unit: $name"
            log "[STEP 3b] DELETED unit: $f"
        done
        systemctl daemon-reload 2>/dev/null || true
        systemctl reset-failed 2>/dev/null || true
        success "systemd reloaded."
        log "[STEP 3b] daemon-reload done."
    else
        info "Skipped — systemd units kept."
        log "[STEP 3b] SKIPPED by user."
    fi
}

# =============================================================================
# STEP 3c — Node event recorder (086 design §8.12)
# =============================================================================
# 3b already took its units if confirmed (grin-node-events.* match grin-*).
# This step removes the rest — worker, logrotate stanza, lib copies, config —
# and its state dir. The EVIDENCE BUNDLES are the one part an operator may still
# want (an upstream grin report), and step 4 deletes them with /opt/grin, so the
# question is asked HERE: keeping them means moving them out of /opt/grin first.
# Every test is in if-form: main() calls the steps unguarded, so errexit is live
# and a false `[[ … ]] && x` ending a loop would abort the whole cleanup.
step_remove_event_recorder() {
    section "STEP 3c: Remove the Node Event Recorder"

    local ev_root="/opt/grin/node-events" conf_dir="/opt/grin/conf/node-events"
    local -a files=(
        /usr/local/bin/grin-node-events
        /etc/systemd/system/grin-node-events.service
        /etc/systemd/system/grin-node-events.timer
        /etc/logrotate.d/grin-node-events
        # lib copies only the recorder runs from (grin_node_control.sh is
        # shared with other installs; step 4 takes it with /opt/grin).
        /opt/grin/lib/grin_node_events.sh
        /opt/grin/lib/grin_log_signatures.sh
        /opt/grin/lib/grin_alert_send.sh
        # the public status page libs, plus the recorder lib they source
        /opt/grin/lib/grin_node_public.sh
        /opt/grin/lib/grin_node_public_compact.sh
        /opt/grin/lib/grin_node_public_run.sh
        /opt/grin/lib/086_lib_recorder.sh
    )
    local -a found=() bundles=()
    local f kb keep_dir="" net ok=1

    for f in "${files[@]}" "$conf_dir" "$ev_root"; do
        if [[ -e "$f" ]]; then found+=("$f"); fi
    done
    if [[ ${#found[@]} -eq 0 ]]; then
        info "Node event recorder not installed. Skipping."
        log "[STEP 3c] Nothing found."
        return 0
    fi
    for f in "$ev_root"/*/evidence/*; do
        if [[ -d "$f" && ! -L "$f" ]]; then bundles+=("$f"); fi
    done

    info "Found the node event recorder:"
    for f in "${found[@]}"; do echo -e "  ${YELLOW}→${RESET} $f"; done
    if [[ ${#bundles[@]} -gt 0 ]]; then
        kb=$(du -sk "$ev_root" 2>/dev/null | cut -f1 || true)
        echo ""
        echo -e "  ${BOLD}${#bundles[@]} evidence bundle(s)${RESET} ${DIM}(${kb:-?} KB)${RESET} — the node console, logs and kernel"
        echo -e "  lines saved at past failures. You may want them for an upstream grin report."
    fi

    if ! confirm_step "Remove the node event recorder (timer, worker, config, ledger, status, public status history)?"; then
        info "Skipped — recorder kept."
        if [[ ${#bundles[@]} -gt 0 ]]; then
            warn "STEP 4 removes /opt/grin, which holds $ev_root — decline STEP 4 to keep the evidence."
        fi
        log "[STEP 3c] SKIPPED by user."
        return 0
    fi

    if [[ ${#bundles[@]} -gt 0 ]]; then
        if confirm_step "Delete the ${#bundles[@]} evidence bundle(s) too? (No = move them, with the ledger, out of /opt/grin)"; then
            log "[STEP 3c] evidence: delete"
        else
            keep_dir="/root/grin-node-events-saved_$(date -u +%Y%m%dT%H%M%SZ)"
            if mkdir -m 700 "$keep_dir" 2>/dev/null; then
                for net in mainnet testnet; do
                    [[ -d "$ev_root/$net" ]] || continue
                    if ! mkdir -m 700 "$keep_dir/$net" 2>/dev/null; then ok=0; continue; fi
                    if [[ -d "$ev_root/$net/evidence" ]]; then
                        mv -- "$ev_root/$net/evidence" "$keep_dir/$net/evidence" 2>/dev/null || ok=0
                    fi
                    for f in "$ev_root/$net"/ledger.jsonl* "$ev_root/$net/status.json"; do
                        if [[ -f "$f" ]]; then cp -p -- "$f" "$keep_dir/$net/" 2>/dev/null || ok=0; fi
                    done
                    # The public chain and its secret salt travel together; the
                    # salt keeps 0600 root (keep_dir is already 700), the history 0644.
                    f="$ev_root/$net/public/history.jsonl"
                    if [[ -f "$f" && ! -L "$f" ]]; then
                        if install -m 644 -- "$f" "$keep_dir/$net/history.jsonl" 2>/dev/null; then :; else ok=0; fi
                    fi
                    f="$ev_root/$net/.public_salt"
                    if [[ -f "$f" && ! -L "$f" ]]; then
                        if install -m 600 -- "$f" "$keep_dir/$net/.public_salt" 2>/dev/null; then :; else ok=0; fi
                    fi
                done
            else
                ok=0
            fi
            if [[ $ok -eq 1 ]]; then
                success "Evidence + ledger moved to $keep_dir (root-only; RAW — IPs and hostnames are not masked)."
                log "[STEP 3c] evidence moved to $keep_dir"
            else
                error "Could not move every bundle to ${keep_dir:-/root}. $ev_root is KEPT for now —"
                error "decline STEP 4 (it removes /opt/grin), copy what you need, then delete it by hand."
                log "[STEP 3c] evidence move FAILED — $ev_root kept"
            fi
        fi
    fi

    systemctl disable --now grin-node-events.timer >/dev/null 2>&1 || true
    systemctl stop grin-node-events.service >/dev/null 2>&1 || true
    for f in "${files[@]}"; do
        if [[ -e "$f" ]]; then
            if rm -f -- "$f"; then log "[STEP 3c] DELETED: $f"; else warn "Could not remove $f"; fi
        fi
    done
    systemctl daemon-reload 2>/dev/null || true
    # recorder.conf holds the alert channel tokens — never left behind.
    if [[ -d "$conf_dir" ]]; then
        if rm -rf -- "$conf_dir"; then log "[STEP 3c] DELETED: $conf_dir"; else warn "Could not remove $conf_dir"; fi
    fi
    # The public status chain and its secret salt go too: disabling publishing
    # keeps them on purpose, so only a full wipe removes them. Skipped when an
    # evidence move failed (ok=0): the dir is then kept whole for a manual copy.
    if [[ $ok -eq 1 ]]; then
        for net in mainnet testnet; do
            if [[ -e "$ev_root/$net/public" || -L "$ev_root/$net/public" ]]; then
                if rm -rf -- "$ev_root/$net/public"; then log "[STEP 3c] DELETED: $ev_root/$net/public"; else warn "Could not remove $ev_root/$net/public"; fi
            fi
            if [[ -e "$ev_root/$net/.public_salt" || -L "$ev_root/$net/.public_salt" ]]; then
                if rm -f -- "$ev_root/$net/.public_salt"; then log "[STEP 3c] DELETED: $ev_root/$net/.public_salt"; else warn "Could not remove $ev_root/$net/.public_salt"; fi
            fi
        done
    fi
    if [[ $ok -eq 1 && -d "$ev_root" ]]; then
        if rm -rf -- "$ev_root"; then log "[STEP 3c] DELETED: $ev_root"; else warn "Could not remove $ev_root"; fi
    fi
    success "Node event recorder removed."
    return 0
}

step_remove_install_dirs() {
    section "STEP 4: Remove Grin Binary and Install Directories"

    _require_grin_stopped || return

    # Known locations script 01 creates
    local -a candidates=(
        "/opt/grin/wallet/testnet"
        "/opt/grin/wallet/mainnet"
        "/opt/grin/pubpool/mainnet"
        "/opt/grin/pubpoolwallet/mainnet"
        "/opt/grin/pool/mainnet"
        "/opt/grin/node/mainnet-prune"
        "/opt/grin/node/testnet-prune"
        "/opt/grin/node/mainnet-full"
        "/opt/grin"
        "/grin"
        "/grin-wallet"
        "/usr/local/bin/grin"
        "/usr/local/bin/grin-wallet"
        "/opt/grin"
        "/opt/grin-wallet"
        # Script 091 (Floonet relay) follows UPSTREAM's layout, which has no
        # "grin" anywhere in it — the /opt scan below would never see these.
        "/usr/local/bin/floonet-rs"
        # 091 no longer offers the Nym mixnet exit (upstream archived it), but
        # an older box still has the binary — keep removing it or full cleanup
        # would leave it behind forever.
        "/usr/local/bin/floonet-mixexit"
        "/etc/floonet-rs"
        "/var/lib/floonet-rs"
        # Global Grin Health (06): the admin package and its CLI, and the shipped
        # sidecars beside the ecosystem checker — none of them starts with "grin".
        # Its units (grin-submit, grin-stats-admin) go in step 3b, its nginx
        # snippets (grin-stats-*.conf) and zone file (script06-*.conf) in step 3.
        "/usr/local/lib/grin-stats"
        "/usr/local/bin/gstats-admin"
        "/usr/local/bin/06_domains_exceptions.json"
        "/usr/local/bin/06_ecosystem_sites.json"
        "/usr/local/bin/06_ecosystem_dev.json"
        "/usr/local/bin/06_dns_seeds.json"
        "/usr/local/bin/06_external_nodes.json"
    )

    local -a found=()
    for c in "${candidates[@]}"; do
        [[ -e "$c" ]] && found+=("$c")
    done

    # Shallow scan of common install roots for anything named grin* not already found
    local seen="|${found[*]:-}|"
    while IFS= read -r d; do
        [[ "$seen" == *"|$d|"* ]] && continue
        found+=("$d")
        seen+="|$d|"
    done < <(
        find /opt /usr/local/bin /usr/bin -maxdepth 1 -name 'grin*' 2>/dev/null \
        | grep -v -E '(sites-available|nginx|log)' || true
    )

    if [[ ${#found[@]} -eq 0 ]]; then
        info "No Grin install paths found. Skipping."
        log "[STEP 4] Nothing found. Skipped."
        return
    fi

    # The toolkit running this cleanup can match the /opt scan itself (a checkout at
    # /opt/grin-node-toolkit, still found on servers set up with an earlier Mass
    # Deploy default), so that exact path is kept.
    # A found path that only CONTAINS the toolkit (a checkout under /opt/grin) is still
    # deleted, because keeping it would keep the Grin data in it; a warning naming it
    # is printed before the confirm. Paths compare after readlink -f on both sides.
    local self_path toolkit_root=""
    self_path="$(readlink -f -- "${BASH_SOURCE[0]}" 2>/dev/null || true)"
    if [[ -n "$self_path" ]]; then
        toolkit_root="$(dirname "$(dirname "$self_path")")"
    fi

    local -a targets=() kept=() holders=()
    local -A listed=()
    local f rf
    for f in "${found[@]}"; do
        # The candidate list and the scan can both yield a path (e.g. /opt/grin).
        [[ -n "${listed[$f]:-}" ]] && continue
        listed[$f]=1
        rf="$(readlink -f -- "$f" 2>/dev/null || true)"
        [[ -z "$rf" ]] && rf="$f"
        if [[ -n "$toolkit_root" && "$rf" == "$toolkit_root" ]]; then
            kept+=("$f")
            continue
        fi
        if [[ -n "$toolkit_root" && "$toolkit_root" == "$rf"/* ]]; then
            holders+=("$f")
        fi
        targets+=("$f")
    done

    for f in "${kept[@]+"${kept[@]}"}"; do
        echo -e "  ${GREEN}Kept:${RESET} $f  ${DIM}(the toolkit running this cleanup)${RESET}"
        log "[STEP 4] KEPT: $f (the toolkit running this cleanup)"
    done

    if [[ ${#targets[@]} -eq 0 ]]; then
        info "No other Grin install paths found. Skipping."
        log "[STEP 4] Nothing to delete besides the kept toolkit. Skipped."
        return
    fi

    info "Found Grin installation paths:"
    for f in "${targets[@]}"; do
        local sz
        sz=$(du -sh "$f" 2>/dev/null | awk '{print $1}' || echo "?")
        echo -e "  ${YELLOW}→${RESET} $f  ${DIM}($sz)${RESET}"
    done

    for f in "${holders[@]+"${holders[@]}"}"; do
        echo ""
        warn "$f contains the toolkit running this cleanup ($toolkit_root)."
        warn "Answering y deletes the toolkit too. To keep it: answer N, move it out of $f, and run the cleanup again."
    done

    if confirm_step "Remove all Grin install directories and binaries?"; then
        for f in "${targets[@]}"; do
            rm -rf "${f:?}"
            success "Removed: $f"
            log "[STEP 4] DELETED: $f"
        done
    else
        info "Skipped — install directories kept."
        log "[STEP 4] SKIPPED by user."
    fi
}

# =============================================================================
# STEP 5 — Remove $HOME/.grin (chain data + wallets)
# =============================================================================
step_remove_home_grin() {
    section "STEP 5: Remove \$HOME/.grin  (chain data and wallet files)"

    _require_grin_stopped || return

    local grin_home="$HOME/.grin"

    if [[ ! -d "$grin_home" ]]; then
        info "\$HOME/.grin not found. Skipping."
        log "[STEP 5] $grin_home not found. Skipped."
        return
    fi

    local sz
    sz=$(du -sh "$grin_home" 2>/dev/null | awk '{print $1}' || echo "?")

    echo -e "  ${RED}${BOLD}WARNING: This deletes all chain data, wallet files, and API secrets.${RESET}"
    echo -e "  ${RED}         Wallet seed phrases will be PERMANENTLY LOST if not backed up.${RESET}"
    echo ""
    echo -e "  ${YELLOW}→${RESET} $grin_home  ${DIM}($sz)${RESET}"

    if confirm_step "Permanently delete \$HOME/.grin? (wallets WILL be lost)"; then
        rm -rf "${grin_home:?}"
        success "Removed: $grin_home"
        log "[STEP 5] DELETED: $grin_home"
    else
        info "Skipped — \$HOME/.grin kept."
        log "[STEP 5] SKIPPED by user."
    fi
}

# =============================================================================
# STEP 6 — Remove toolkit log files
# =============================================================================
step_remove_logs() {
    section "STEP 6: Remove Grin Toolkit Log Files"

    local -a log_files=()

    # System-level logs
    while IFS= read -r f; do
        log_files+=("$f")
    done < <(find /var/log -maxdepth 1 \( -name 'grin*.log' -o -name 'grin_*.log' \) -type f 2>/dev/null || true)

    # Toolkit log directory
    local toolkit_logs="$SCRIPT_DIR/../log"
    if [[ -d "$toolkit_logs" ]]; then
        while IFS= read -r f; do
            # Skip the current run's log
            [[ "$f" == "$LOG_FILE" ]] && continue
            log_files+=("$f")
        done < <(find "$toolkit_logs" -type f -name '*.log' 2>/dev/null || true)
    fi

    if [[ ${#log_files[@]} -eq 0 ]]; then
        info "No Grin log files found. Skipping."
        log "[STEP 6] Nothing found. Skipped."
        return
    fi

    local total_sz
    total_sz=$(du -shc "${log_files[@]}" 2>/dev/null | tail -1 | awk '{print $1}' || echo "?")
    info "${#log_files[@]} log file(s) found, total: $total_sz"
    for f in "${log_files[@]}"; do
        echo -e "  ${DIM}→ $f${RESET}"
    done

    if confirm_step "Delete all Grin log files?"; then
        for f in "${log_files[@]}"; do
            rm -f "$f"
        done
        success "${#log_files[@]} log file(s) removed."
        log "[STEP 6] DELETED ${#log_files[@]} log files."
    else
        info "Skipped — logs kept."
        log "[STEP 6] SKIPPED by user."
    fi
}

# =============================================================================
# STEP 7 — Remove Grin crontab entries
# =============================================================================
step_remove_crontab() {
    section "STEP 7: Remove Grin Crontab and /etc/cron.d Entries"

    # ── 7a) User crontab ────────────────────────────────────────────────────────
    local existing grin_lines
    existing=$(crontab -l 2>/dev/null || true)
    grin_lines=$(echo "$existing" | grep -i 'grin' || true)

    if [[ -n "$grin_lines" ]]; then
        info "Found Grin entries in the user crontab:"
        while IFS= read -r line; do
            echo -e "  ${YELLOW}→${RESET} $line"
        done <<< "$grin_lines"
        if confirm_step "Remove all Grin entries from the user crontab?"; then
            local cleaned
            cleaned=$(echo "$existing" | grep -iv 'grin' || true)
            # Write back — if nothing remains, install an empty crontab
            if [[ -n "$cleaned" ]]; then
                echo "$cleaned" | crontab -
            else
                crontab -r 2>/dev/null || true
            fi
            success "User crontab Grin entries removed."
            log "[STEP 7] Removed user crontab entries: $grin_lines"
        else
            info "Skipped — user crontab entries kept."
            log "[STEP 7] User crontab SKIPPED by user."
        fi
    else
        info "No Grin entries in the user crontab."
        log "[STEP 7] No user crontab Grin entries."
    fi

    # ── 7a2) /etc/logrotate.d/grin* configs ─────────────────────────────────────
    # Scripts 04/06/07/08 install logrotate drop-ins (grin-pool, grin-explorer,
    # grin-toolkit-logs, …). Removed here so a full nuke leaves no orphan configs.
    local -a lrot=()
    while IFS= read -r f; do
        [[ -n "$f" ]] && lrot+=("$f")
    done < <(find /etc/logrotate.d -maxdepth 1 -type f -iname 'grin*' 2>/dev/null || true)
    if [[ ${#lrot[@]} -gt 0 ]]; then
        info "Found Grin logrotate configs:"
        for f in "${lrot[@]}"; do echo -e "  ${YELLOW}→${RESET} $f"; done
        if confirm_step "Remove these /etc/logrotate.d Grin configs?"; then
            for f in "${lrot[@]}"; do
                rm -f "$f"; success "Removed: $f"; log "[STEP 7] DELETED logrotate: $f"
            done
        else
            info "Skipped — logrotate configs kept."; log "[STEP 7] logrotate SKIPPED by user."
        fi
    fi

    # ── 7b) /etc/cron.d drop-ins (stats collector, stratum watchdog, …) ─────────
    # Scripts 06/07 install cron.d files (e.g. grin-solo-mining-collector,
    # grin-stratum-watchdog) — these are NOT in the user crontab above.
    local -a crond=()
    while IFS= read -r f; do
        [[ -n "$f" ]] && crond+=("$f")
    done < <(find /etc/cron.d -maxdepth 1 -type f -iname 'grin*' 2>/dev/null || true)

    if [[ ${#crond[@]} -eq 0 ]]; then
        info "No Grin /etc/cron.d drop-ins found."
        log "[STEP 7] No /etc/cron.d grin files."
        return
    fi

    info "Found Grin /etc/cron.d drop-ins:"
    for f in "${crond[@]}"; do
        echo -e "  ${YELLOW}→${RESET} $f"
    done
    if confirm_step "Remove these /etc/cron.d Grin files?"; then
        for f in "${crond[@]}"; do
            rm -f "$f"
            success "Removed: $f"
            log "[STEP 7] DELETED cron.d: $f"
        done
    else
        info "Skipped — /etc/cron.d files kept."
        log "[STEP 7] /etc/cron.d SKIPPED by user."
    fi
}

# =============================================================================
# STEP 8 — Remove Tor HiddenService entries written by Script 01
# =============================================================================
# Strips marker-bounded stanzas from /etc/tor/torrc and removes the matching
# /var/lib/tor/grin-<network>/ key directories. Only touches blocks Script 01
# itself wrote (delimited by # >>> grin-toolkit:<net> >>>  ...  # <<< grin-toolkit:<net> <<<);
# any other HiddenService entries the operator added are untouched.
#
# WARNING: removing /var/lib/tor/grin-<network>/ destroys the .onion identity.
# Anyone bookmarking your URL won't be able to reach you again, even if you
# rebuild later — a fresh build generates a fresh keypair.
# =============================================================================
step_remove_tor_hidden_services() {
    section "STEP 8: Remove Tor HiddenService Entries"

    local torrc="/etc/tor/torrc"
    local found=0
    local -a found_networks=()

    if [[ -f "$torrc" ]]; then
        for net in mainnet testnet; do
            if grep -qF "# >>> grin-toolkit:${net} >>>" "$torrc"; then
                found=1
                found_networks+=("$net")
            fi
        done
    fi
    # Any /var/lib/tor/grin-* directory, not just grin-{mainnet,testnet}: other
    # products name their own hidden services (script 093 uses
    # grin-transporter-<net>); leaving those running keeps a live .onion
    # pointing at a deleted service.
    local hs
    while IFS= read -r hs; do
        [[ -n "$hs" ]] || continue
        local suffix="${hs#/var/lib/tor/grin-}"
        local already=0 n
        for n in "${found_networks[@]+"${found_networks[@]}"}"; do
            [[ "$n" == "$suffix" ]] && already=1
        done
        if [[ $already -eq 0 ]]; then
            found=1
            found_networks+=("$suffix")
        fi
    done < <(find /var/lib/tor -maxdepth 1 -type d -name 'grin-*' 2>/dev/null || true)

    if [[ $found -eq 0 ]]; then
        info "No Tor HiddenService entries found. Skipping."
        log "[STEP 8] No Tor HiddenService entries — skipped."
        return
    fi

    info "Found toolkit-marked Tor HiddenServices for: ${found_networks[*]}"
    warn "Removing these will destroy the .onion identity (the Ed25519 keypair)."
    warn "If you want to preserve the .onion for migration, back up first via Script 089."

    if ! confirm_step "Remove Tor HiddenService entries and key directories?"; then
        info "Skipped — Tor HiddenService entries kept."
        log "[STEP 8] SKIPPED by user."
        return
    fi

    # Strip marker-bounded blocks from torrc (literal-string awk, no regex escaping)
    if [[ -f "$torrc" ]]; then
        for net in "${found_networks[@]}"; do
            local begin="# >>> grin-toolkit:${net} >>>"
            local end="# <<< grin-toolkit:${net} <<<"
            if grep -qF "$begin" "$torrc"; then
                local tmp="${torrc}.toolkit.tmp"
                awk -v b="$begin" -v e="$end" '
                    $0 == b { in_block=1; next }
                    $0 == e { in_block=0; next }
                    !in_block
                ' "$torrc" > "$tmp" && mv "$tmp" "$torrc"
                success "Stripped torrc block for ${net}."
                log "[STEP 8] torrc block removed: ${net}"
            fi

            # Script 093 writes a single-marker block instead of a bounded pair:
            #   # grin-transporter-<net> (script 093)
            #   HiddenServiceDir …
            #   HiddenServicePort …
            # found_networks holds it as "transporter-<net>" (the grin- prefix is
            # already stripped), so rebuild the marker from that.
            if [[ "$net" == transporter-* ]]; then
                local tmarker="# grin-${net} (script 093)"
                if grep -qF "$tmarker" "$torrc"; then
                    local tmp2="${torrc}.toolkit.tmp"
                    awk -v m="$tmarker" '
                        $0 == m  { skip = 2; next }
                        skip > 0 { skip--; next }
                        { print }
                    ' "$torrc" > "$tmp2" && mv "$tmp2" "$torrc"
                    success "Stripped Transporter torrc block for ${net}."
                    log "[STEP 8] torrc block removed: grin-${net}"
                fi
            fi
        done
    fi

    # Remove key directories (the .onion identity).
    # Defensive: only touch /var/lib/tor/grin-* — never anything else.
    # ${hs_dir:?} guards against an empty variable resolving to "rm -rf /".
    for net in "${found_networks[@]}"; do
        local hs_dir="/var/lib/tor/grin-${net}"
        if [[ "$hs_dir" != /var/lib/tor/grin-* ]]; then
            warn "Refusing to remove '$hs_dir' — not under /var/lib/tor/grin-*. Skipping."
            continue
        fi
        if [[ -d "$hs_dir" ]]; then
            rm -rf "${hs_dir:?}"
            success "Removed: $hs_dir"
            log "[STEP 8] Removed HiddenServiceDir: $hs_dir"
        fi
    done

    # Reload tor so it drops the now-orphaned hidden services
    if systemctl reload tor 2>/dev/null; then
        success "tor reloaded."
    elif systemctl restart tor 2>/dev/null; then
        success "tor restarted."
    else
        warn "tor reload/restart failed — restart manually if it remains running."
    fi
    log "[STEP 8] Tor HiddenService cleanup complete."
}

# =============================================================================
# Main
# =============================================================================
main() {
    clear
    echo ""
    echo -e "${BOLD}${RED}╔══════════════════════════════════════════════════════════════════════╗${RESET}"
    echo -e "${BOLD}${RED}║                                                                      ║${RESET}"
    echo -e "${BOLD}${RED}║        FULL GRIN CLEANUP  —  THIS CANNOT BE UNDONE                  ║${RESET}"
    echo -e "${BOLD}${RED}║                                                                      ║${RESET}"
    echo -e "${BOLD}${RED}╠══════════════════════════════════════════════════════════════════════╣${RESET}"
    echo -e "${BOLD}${RED}║                                                                      ║${RESET}"
    echo -e "${BOLD}${RED}║  This script will PERMANENTLY remove:                               ║${RESET}"
    echo -e "${BOLD}${RED}║                                                                      ║${RESET}"
    echo -e "${BOLD}${RED}║    1.  All running Grin node / wallet processes                      ║${RESET}"
    echo -e "${BOLD}${RED}║    2.  Grin directories in /var/www/ and /var/lib/                  ║${RESET}"
    echo -e "${BOLD}${RED}║    3.  All Grin nginx configs + rate-limit zone files               ║${RESET}"
    echo -e "${BOLD}${RED}║   3b.  Grin systemd units (transporter, floonet, grinscan, …)       ║${RESET}"
    echo -e "${BOLD}${RED}║   3c.  Node event recorder  (asks before deleting its evidence)     ║${RESET}"
    echo -e "${BOLD}${RED}║    4.  Grin binary and install directories (/grin*, /opt/grin*)     ║${RESET}"
    echo -e "${BOLD}${RED}║    5.  Chain data and wallet files  (\$HOME/.grin/)                  ║${RESET}"
    echo -e "${BOLD}${RED}║    6.  Grin toolkit log files                                       ║${RESET}"
    echo -e "${BOLD}${RED}║    7.  Grin crontab + cron.d entries                                ║${RESET}"
    echo -e "${BOLD}${RED}║    8.  Tor HiddenService entries + .onion identity keys             ║${RESET}"
    echo -e "${BOLD}${RED}║                                                                      ║${RESET}"
    echo -e "${BOLD}${RED}║  Wallet seed phrases AND .onion identity keys will be LOST          ║${RESET}"
    echo -e "${BOLD}${RED}║  if not backed up beforehand (use Script 089 to back up first).     ║${RESET}"
    echo -e "${BOLD}${RED}║                                                                      ║${RESET}"
    echo -e "${BOLD}${RED}╚══════════════════════════════════════════════════════════════════════╝${RESET}"
    echo ""
    echo -ne "${BOLD}${RED}Type exactly  DESTROY  to begin, or press Enter to abort: ${RESET}"
    read -r gate

    if [[ "$gate" != "DESTROY" ]]; then
        echo ""
        info "Aborted. No changes made."
        echo ""
        return
    fi

    log "=== FULL GRIN CLEANUP STARTED by $(whoami) ==="

    step_stop_processes
    step_remove_web_dirs
    step_remove_nginx_configs
    step_remove_systemd_services
    step_remove_event_recorder
    step_remove_install_dirs
    step_remove_home_grin
    step_remove_logs
    step_remove_crontab
    step_remove_tor_hidden_services

    echo ""
    echo -e "${BOLD}${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
    echo -e "${BOLD}${GREEN}  Cleanup complete.${RESET}"
    echo -e "${BOLD}${GREEN}  Review log: $LOG_FILE${RESET}"
    echo -e "${BOLD}${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
    echo ""
    # Host-wide OS security policy (lib/08_lib_host_updates.sh) is deliberately
    # left in place: it protects the box whether or not Grin stays on it.
    # Test the policy files and the state file, not the directory: a host that
    # only ever had a patch run from 081 has the dir (run-now/) but no policy.
    if [[ -e /etc/apt/apt.conf.d/52grin-unattended-upgrades || -e /var/lib/grin-toolkit/host-updates/state ]] \
        || grep -qsF "Written by Grin Node Toolkit (host updates)" /etc/dnf/automatic.conf; then
        echo -e "  ${DIM}Kept: the OS automatic security-update policy. To turn it off, run${RESET}"
        echo -e "  ${DIM}Host Optimization (hub 08) → 9) Automatic Security Updates → Disable before cleanup.${RESET}"
        echo ""
        log "Kept: OS automatic security-update policy (host-wide, not Grin data)."
    fi

    log "=== FULL GRIN CLEANUP COMPLETE ==="

    echo "Press Enter to return..."
    read -r
}

main "$@"
