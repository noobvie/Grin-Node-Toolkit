#!/bin/bash
# =============================================================================
# Grin Node Toolkit - Main Menu
# =============================================================================
# A unified toolkit for managing Grin cryptocurrency nodes and infrastructure.
# =============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS_DIR="$SCRIPT_DIR/scripts"

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
BOLD='\033[1m'
DIM='\033[2m'
RESET='\033[0m'

# ─── Root guard ───────────────────────────────────────────────────────────────
# Every script in this toolkit writes under /opt/grin, /etc/nginx, /etc/cron.d or
# /etc/systemd — all root-only. Catching it here means one clear message at the
# front door instead of each script failing its own way further in (Script 07
# used to die on a bare `mkdir: Permission denied` with no other output).
if [[ $EUID -ne 0 ]]; then
    echo -e "${RED}${BOLD}[ERROR]${RESET} The Grin Node Toolkit must be run as root."
    echo -e "  Re-run with sudo:  ${BOLD}sudo $0${RESET}"
    echo -e "  ${DIM}Every script here writes to /opt/grin, /etc/nginx or /etc/cron.d.${RESET}"
    echo -e "  ${DIM}Nothing was changed.${RESET}"
    exit 1
fi

# Shared handler for Rocky Linux and AlmaLinux older than version 10.
# $1 = os_id (rocky|almalinux)  $2 = os_name (pretty name)
upgrade_rhel_clone_elevate() {
    local os_id="$1"
    local os_name="$2"
    local log_dir="$SCRIPT_DIR/log"
    local log_file="$log_dir/non_debian_upgrade_instructions.log"

    local download_url
    if [[ "$os_id" == "almalinux" ]]; then
        download_url="https://almalinux.org/get-almalinux/"
    else
        download_url="https://rockylinux.org/download"
    fi

    mkdir -p "$log_dir"

    cat > "$log_file" <<EOF
================================================================================
 Non-Debian OS Upgrade Instructions
 Generated : $(date)
 Detected  : $os_name
================================================================================

Version 10+ is required. The pre-built Grin binary requires glibc 2.38+
which is only available on $os_id 10+.

In-place upgrades from version 9 to 10 are not yet supported by the ELevate
tool for $os_id. A fresh install of version 10 is required.

Option A — Fresh reinstall (recommended):
  1. Download $os_id 10 from: $download_url
  2. Reinstall your VPS with the new image
  3. Re-run this toolkit after the install

Option B — Check if ELevate support has been added since this message:
  See: https://wiki.almalinux.org/elevate/

================================================================================
EOF

    echo ""
    echo -e "${RED}${BOLD}╔══════════════════════════════════════════════════════════╗${RESET}"
    echo -e "${RED}${BOLD}║   OS VERSION TOO OLD — CANNOT CONTINUE                  ║${RESET}"
    echo -e "${RED}${BOLD}╚══════════════════════════════════════════════════════════╝${RESET}"
    echo ""
    echo -e "  Detected OS  : ${BOLD}${os_name}${RESET}"
    echo ""
    echo -e "  ${RED}Version 10+ is required.${RESET} The pre-built Grin binary"
    echo -e "  requires glibc 2.38+ which is only available on ${os_id} 10+."
    echo ""
    echo -e "  ${YELLOW}In-place upgrade (ELevate) from version 9 → 10 is not yet${RESET}"
    echo -e "  ${YELLOW}available for ${os_id}. A fresh install is required.${RESET}"
    echo ""
    echo -e "  ${CYAN}Option A${RESET} — Fresh reinstall ${DIM}(recommended)${RESET}:"
    echo -e "    Reinstall your VPS with ${BOLD}${os_id} 10${RESET} from your hosting panel."
    echo -e "    ${DIM}${download_url}${RESET}"
    echo ""
    echo -e "  ${CYAN}Option B${RESET} — Check if ELevate support has been added since:"
    echo -e "    ${DIM}https://wiki.almalinux.org/elevate/${RESET}"
    echo ""
    echo -e "${GREEN}[INFO]${RESET}  These instructions have been saved to:"
    echo -e "         ${BOLD}${log_file}${RESET}"
    echo -e "         ${DIM}cat ${log_file}${RESET}"
    echo ""
    echo -e "${DIM}  Other toolkit features may still be usable on this OS version.${RESET}"
    echo ""
    echo -ne "${BOLD}  Press Enter to return to the main menu...${RESET}"
    read -r
}

check_os() {
    # Must be Linux
    if [[ "$(uname -s)" != "Linux" ]]; then
        echo -e "${RED}${BOLD}[ERROR]${RESET} This toolkit only runs on Linux."
        exit 1
    fi

    if [[ ! -f /etc/os-release ]]; then
        echo -e "${YELLOW}[WARN]${RESET}  Cannot detect OS (/etc/os-release not found). Proceeding with caution."
        sleep 2
        return
    fi

    local os_id os_id_like os_version_id os_name
    os_id="$(grep '^ID=' /etc/os-release | cut -d= -f2 | tr -d '"')"
    os_id_like="$(grep '^ID_LIKE=' /etc/os-release | cut -d= -f2- | tr -d '"' || true)"
    os_version_id="$(grep '^VERSION_ID=' /etc/os-release | cut -d= -f2 | tr -d '"' || true)"
    os_name="$(grep '^PRETTY_NAME=' /etc/os-release | cut -d= -f2- | tr -d '"' || true)"
    os_name="${os_name:-$os_id}"

    # Rocky Linux / AlmaLinux — supported on version 10+, show upgrade instructions on older versions
    if [[ "$os_id" == "rocky" || "$os_id" == "almalinux" ]]; then
        local major_ver
        major_ver="$(echo "$os_version_id" | cut -d. -f1)"
        if (( major_ver >= 10 )); then
            echo -e "${GREEN}[OK]${RESET}    OS detected: ${BOLD}${os_name}${RESET} — supported."
            return
        else
            upgrade_rhel_clone_elevate "$os_id" "$os_name"
            return
        fi
    fi

    # Hard-stop for known non-Debian families (RHEL, Fedora, Arch, etc.)
    local non_debian_ids="rhel fedora centos ol amzn sles opensuse arch manjaro gentoo void slackware"
    local blocked=0
    local matched_id=""
    for non_deb_id in $non_debian_ids; do
        if [[ "$os_id" == "$non_deb_id" ]]; then
            blocked=1
            matched_id="$os_id"
            break
        fi
        # ID_LIKE contains a non-Debian family AND does NOT claim Debian heritage
        if [[ "$os_id_like" == *"$non_deb_id"* ]] && [[ "$os_id_like" != *"debian"* ]]; then
            blocked=1
            matched_id="$non_deb_id (via ID_LIKE)"
            break
        fi
    done

    if [[ $blocked -eq 1 ]]; then
        echo ""
        echo -e "${RED}${BOLD}╔══════════════════════════════════════════════════════════╗${RESET}"
        echo -e "${RED}${BOLD}║   UNSUPPORTED OPERATING SYSTEM — CANNOT CONTINUE        ║${RESET}"
        echo -e "${RED}${BOLD}╚══════════════════════════════════════════════════════════╝${RESET}"
        echo ""
        echo -e "  Detected OS  : ${BOLD}${os_name}${RESET}"
        echo -e "  Detected ID  : ${os_id}  (ID_LIKE: ${os_id_like:-none})"
        echo -e "  Matched rule : ${matched_id}"
        echo ""
        echo -e "  ${RED}This toolkit requires a Debian-based or supported Linux distribution.${RESET}"
        echo -e "  Non-Debian systems (RHEL, Fedora, AlmaLinux, Arch, etc.)"
        echo -e "  are NOT supported and this toolkit will not run on them."
        echo ""
        echo -e "  ${GREEN}Supported systems:${RESET}"
        echo -e "    ${GREEN}✓${RESET}  Ubuntu 22.04 LTS or later    ${DIM}(fully tested)${RESET}"
        echo -e "    ${GREEN}✓${RESET}  Rocky Linux 10 or later      ${DIM}(fully tested)${RESET}"
        echo -e "    ${GREEN}✓${RESET}  AlmaLinux 10 or later        ${DIM}(fully tested)${RESET}"
        echo -e "    ${YELLOW}~${RESET}  Other Debian-based distros   ${DIM}(best effort, not guaranteed)${RESET}"
        echo ""
        exit 1
    fi

    # Ubuntu — version check
    if [[ "$os_id" == "ubuntu" ]]; then
        local major_version
        major_version="$(echo "$os_version_id" | cut -d. -f1)"
        if (( major_version >= 22 )); then
            echo -e "${GREEN}[OK]${RESET}    OS detected: ${BOLD}${os_name}${RESET} — fully supported."
        else
            echo ""
            echo -e "${YELLOW}[WARN]${RESET}  OS detected: ${BOLD}${os_name}${RESET}"
            echo -e "         Ubuntu 22.04 LTS or later is recommended."
            echo -e "         This older Ubuntu version may work but is not fully tested."
            echo ""
            sleep 3
        fi
        return
    fi

    # Other Debian-based distros (Debian, Mint, Pop!_OS, Kali, etc.)
    if [[ "$os_id" == "debian" ]] || [[ "$os_id_like" == *"debian"* ]]; then
        echo ""
        echo -e "${YELLOW}[WARN]${RESET}  OS detected: ${BOLD}${os_name}${RESET}"
        echo -e "         This toolkit is fully tested on Ubuntu 22.04 LTS or later."
        echo -e "         Your Debian-based distro may work but is not fully guaranteed."
        echo ""
        sleep 3
        return
    fi

    # Unknown / unrecognised distro — warn and continue
    echo ""
    echo -e "${YELLOW}[WARN]${RESET}  OS detected: ${BOLD}${os_name}${RESET} — unrecognised distribution."
    echo -e "         This toolkit targets Debian-based Linux only."
    echo -e "         Proceeding anyway — errors are expected."
    echo ""
    sleep 3
}

check_scripts() {
    local missing=0
    local required_scripts=(
        "01_build_new_grin_node.sh"
        "02_nginx_fileserver_manager.sh"
        "03_grin_share_chain_data.sh"
        "04_grin_node_foreign_api.sh"
        "05_grin_wallet_service.sh"
        "06_global_grin_health.sh"
        "07_grin_mining_hub_services.sh"
        "08_grin_node_admin.sh"
        "09_grin_comms_hub.sh"
    )
    for script in "${required_scripts[@]}"; do
        if [[ ! -f "$SCRIPTS_DIR/$script" ]]; then
            echo -e "${RED}[MISSING]${RESET} $SCRIPTS_DIR/$script"
            missing=1
        fi
    done
    if [[ $missing -eq 1 ]]; then
        echo -e "${YELLOW}Warning: Some scripts are missing. Corresponding menu options will be disabled.${RESET}"
        sleep 2
    fi
}

run_script() {
    local script_name="$1"
    local script_path="$SCRIPTS_DIR/$script_name"
    if [[ ! -f "$script_path" ]]; then
        echo -e "${RED}Error: Script not found: $script_path${RESET}"
        echo "Press Enter to return to main menu..."
        read -r
        return 0
    fi
    bash "$script_path"
    local rc=$?
    # Exit code 100 means the subscript requested a full exit (e.g. after self-update)
    [[ $rc -eq 100 ]] && exit 0
    return 0
}

show_header() {
    clear
    echo -e "${YELLOW}${BOLD}"
    echo "     ╭─────────────────────────╮"
    echo "    ╱ /\/\ /\/\   \/\/  \/\/    ╲"
    echo "   │   M     W      M    W        │"
    echo "   │                              │"
    echo "   │        ╰────────╯            │"
    echo "    ╲                            ╱"
    echo "     ╰─────────────────────────╯"
    echo -e "${RESET}${CYAN}${BOLD}"
    echo "  ██████╗ ██████╗ ██╗███╗   ██╗"
    echo " ██╔════╝ ██╔══██╗██║████╗  ██║"
    echo " ██║  ███╗██████╔╝██║██╔██╗ ██║"
    echo " ██║   ██║██╔══██╗██║██║╚██╗██║"
    echo " ╚██████╔╝██║  ██║██║██║ ╚████║"
    echo "  ╚═════╝ ╚═╝  ╚═╝╚═╝╚═╝  ╚═══╝"
    echo -e "${RESET}"
    echo -e "${BOLD} Grin Node Toolkit v2026.12.20${RESET}"
    echo -e "${YELLOW} Keeping Grin shining bright...${RESET}"
    echo ""
    echo -e "${DIM}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
}

show_main_menu() {
    show_header
    echo -e "${BOLD}  Core Features${RESET}"
    echo ""
    echo -e "  ${GREEN}1${RESET}) Build/Control Grin Node"
    echo -e "  ${GREEN}2${RESET}) Manage Nginx Server"
    echo -e "  ${GREEN}3${RESET}) Share Grin Chain Data / Schedule"
    echo ""
    echo -e "${DIM}  ─────────────────────────────────────────${RESET}"
    echo -e "${BOLD}  Addons${RESET} "
    echo ""
    echo -e "  ${GREEN}4${RESET}) Publish Grin Node API" 
    echo -e "  ${GREEN}5${RESET}) Grin Wallet & Payment Services ${YELLOW}(DEV)${RESET}"
    echo -e "  ${GREEN}6${RESET}) Global Grin Health"
    echo -e "  ${GREEN}7${RESET}) Grin Mining Pool Deployment"
    echo -e "  ${GREEN}9${RESET}) Grin Connectivity Hub ${YELLOW}(DEV)${RESET}"
    echo ""
    echo -e "${DIM}  ─────────────────────────────────────────${RESET}"
    echo -e "  ${GREEN}8${RESET}) Admin & Maintenance"
    echo ""
    echo -e "${DIM}  ─────────────────────────────────────────${RESET}"
    echo -e "  ${RED}0${RESET}) Exit"
    echo ""
    echo -e "${DIM}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
}

main() {
    check_os
    check_scripts
    # A self-update only replaces the toolkit files; Global Grin Health runs from
    # installed copies (package, services, nginx snippets), so it re-applies them
    # here when its files changed. A quick no-op otherwise, and when it is not
    # installed on this box.
    if [[ -f /opt/grin/grin-stats/config.env && -f "$SCRIPTS_DIR/06_global_grin_health.sh" ]]; then
        bash "$SCRIPTS_DIR/06_global_grin_health.sh" --apply-upgrade || sleep 3
    fi

    while true; do
        show_main_menu
        echo -ne "${BOLD}Select an option [0-9]: ${RESET}"
        read -r choice

        case "$choice" in
            1)
                echo -e "\n${CYAN}Starting: Build/Control Grin Node...${RESET}\n"
                run_script "01_build_new_grin_node.sh"
                ;;
            2)
                echo -e "\n${CYAN}Starting: Nginx Server Manager...${RESET}\n"
                run_script "02_nginx_fileserver_manager.sh"
                ;;
            3)
                echo -e "\n${CYAN}Starting: Share Grin Chain Data...${RESET}\n"
                run_script "03_grin_share_chain_data.sh"
                ;;
            4)
                echo -e "\n${CYAN}Starting: Publish Grin Node Services...${RESET}\n"
                run_script "04_grin_node_foreign_api.sh"
                ;;
            5)
                echo -e "\n${CYAN}Starting: Grin Wallet Service...${RESET}\n"
                run_script "05_grin_wallet_service.sh"
                ;;
            6)
                echo -e "\n${CYAN}Starting: Global Grin Health...${RESET}\n"
                run_script "06_global_grin_health.sh"
                ;;
            7)
                echo -e "\n${CYAN}Starting: Grin Mining Services...${RESET}\n"
                run_script "07_grin_mining_hub_services.sh"
                ;;
            8)
                echo -e "\n${CYAN}Starting: Admin & Maintenance...${RESET}\n"
                run_script "08_grin_node_admin.sh"
                ;;
            9)
                echo -e "\n${CYAN}Starting: Grin Connectivity Hub...${RESET}\n"
                run_script "09_grin_comms_hub.sh"
                ;;
            0)
                echo -e "\n${GREEN}Goodbye!${RESET}\n"
                exit 0
                ;;
            *)
                echo -e "\n${RED}Invalid option. Please enter a number between 0 and 9.${RESET}"
                sleep 1
                ;;
        esac
    done
}

main "$@"
