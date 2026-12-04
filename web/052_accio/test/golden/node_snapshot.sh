#!/usr/bin/env bash
# Accio golden oracle — snapshot the build (hosted site + standalone page).
#
# Runs the REAL build functions from scripts/lib/052_lib_build.sh (which render
# with web/052_accio/build/build.js) against fixed inputs, in a scratch
# directory, and writes two path+sha256 manifests under oracle/. Whatever
# changes the build must reproduce these bytes for the same inputs, unless the
# change is meant to alter them (then re-record and say why in README.md).
#
# Needs Node >= 20 and bash with coreutils/findutils: Linux, or Git Bash on the
# Windows dev box. It touches nothing outside the work dir it is given, needs no
# root, makes no network request and never reads /opt/grin.
#
#   bash web/052_accio/test/golden/node_snapshot.sh <workdir> [--keep]
#
# <workdir> must not exist or be empty. The hosted tree ends up in
# <workdir>/site and the standalone page in <workdir>/standalone.html — the
# golden harness serves the first one. Without --keep nothing else is left.
#
# The copyright line prints a year, so the year is an INPUT (SNAP_YEAR), passed
# to the build as ACB_BUILD_YEAR: the oracle does not move on 1 January.
#
# Exit 0 = manifests written. Exit 1 = the build failed (its own log says why).
# Exit 2 = refused (bad arguments).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOLKIT_ROOT="$(cd "$HERE/../../../.." && pwd)"
ORACLE_DIR="$HERE/oracle"

# Fixed build inputs. Changing any of them changes the oracle, so they are
# written into oracle/inputs.env with the manifests.
SNAP_DOMAIN="accio.example.com"
SNAP_HTTPS="on"
# Nobody's service. 55 characters, one short of a real v3 address: the build
# only needs an onion-shaped hostname, and the full v3 rule is enforced where
# an address is minted and served (052_lib_nginx.sh, 052_lib_gateway.sh).
SNAP_ONION="accioaccioaccioaccioaccioaccioaccioaccioaccioaccioaccio.onion"
SNAP_NETWORK="mainnet"
SNAP_YEAR="2026"

work="${1:-}"
keep="${2:-}"
if [[ -z "$work" ]]; then
    echo "usage: $0 <workdir> [--keep]" >&2; exit 2
fi
if [[ -e "$work" && -n "$(ls -A "$work" 2>/dev/null)" ]]; then
    echo "refusing: $work exists and is not empty" >&2; exit 2
fi
mkdir -p "$work"
work="$(cd "$work" && pwd)"

# ── The globals the libs read; normally set by 052_grin_accio.sh ─────────────
RED=""; GREEN=""; YELLOW=""; CYAN=""; BOLD=""; DIM=""; RESET=""
info()    { echo "  [info] $*"; }
warn()    { echo "  [warn] $*" >&2; }
error()   { echo "  [ERR ] $*" >&2; }
success() { echo "  [ ok ] $*"; }
log()     { :; }
LOG_DIR="$work/log"; mkdir -p "$LOG_DIR"

ACC_PRODUCT_SRC="$TOOLKIT_ROOT/web/052_accio"
ACC_SRC="$ACC_PRODUCT_SRC/src"
ACC_NETWORK="$SNAP_NETWORK"; ACC_NET_SHORT="main"; ACC_NET_LABEL="MAINNET (golden snapshot)"
ACC_DIR="$work/accio"
ACC_SITE_DIR="$ACC_DIR/site"
ACC_CONF="$ACC_DIR/grin_accio.conf"
ACB_BUILD_YEAR="$SNAP_YEAR"
mkdir -p "$ACC_DIR"
printf 'ACCIO_DOMAIN=%s\nACCIO_HTTPS=%s\nACCIO_ONION=%s\n' \
    "$SNAP_DOMAIN" "$SNAP_HTTPS" "$SNAP_ONION" > "$ACC_CONF"

_acc_conf_get() {
    local key="$1" default="${2:-}" v
    v=$(grep -E "^${key}=" "$ACC_CONF" 2>/dev/null | tail -1 | cut -d= -f2-) || true
    if [[ -n "$v" ]]; then echo "$v"; else echo "$default"; fi
}

# shellcheck source=../../../../scripts/lib/052_lib_build.sh
source "$TOOLKIT_ROOT/scripts/lib/052_lib_build.sh"

# The libs are written to run with errexit suppressed (they are always called
# as `fn || …`), so call them the same way here.
set +e
accio_build "$SNAP_NETWORK" || { error "hosted build failed"; exit 1; }
accio_build_standalone "$SNAP_NETWORK" || { error "standalone build failed"; exit 1; }
set -e

sa="$(ls "$ACC_DIR"/standalone/accio-wallet-main-v*.html | head -n1)"
[[ -f "$sa" ]] || { error "no standalone artefact found"; exit 1; }

# sha256 + two spaces + path, LC_ALL=C order — the shape accio_build writes on
# Linux. Git Bash's sha256sum marks binary mode with "*" instead of the second
# space; normalised so the manifests compare across the two.
manifest() { xargs -0 sha256sum | sed -E 's/^([0-9a-f]{64}) \*/\1  /'; }
mkdir -p "$ORACLE_DIR"
( cd "$ACC_SITE_DIR" && find . -type f -print0 | LC_ALL=C sort -z | manifest ) \
    > "$ORACLE_DIR/node_hosted.SHA256SUMS"
( cd "$(dirname "$sa")" && printf '%s\0' "$(basename "$sa")" | manifest ) \
    > "$ORACLE_DIR/node_standalone.SHA256SUMS"
{
    echo "# Inputs the oracle was built from. Any build must use the same to compare."
    echo "SNAP_DOMAIN=$SNAP_DOMAIN"
    echo "SNAP_HTTPS=$SNAP_HTTPS"
    echo "SNAP_ONION=$SNAP_ONION"
    echo "SNAP_NETWORK=$SNAP_NETWORK"
    echo "BUILD_YEAR=$SNAP_YEAR"
    echo "# History, not inputs: the oracle was first recorded from upstream at"
    echo "# UPSTREAM_SHA plus the patches/ overlay (sha256 of its file list), which is"
    echo "# the tree web/052_accio/src/ was made from."
    echo "UPSTREAM_SHA=adef11daadf04e4ec259d6febcc720da3daaa6c7"
    echo "PATCHES_SHA256=77233c756924571e7df7c36a63eb85c948614401fbe1f5de6925c378aea62a7f"
} > "$ORACLE_DIR/inputs.env"

rm -rf -- "${work:?}/site" "${work:?}/standalone.html"
cp -a -- "$ACC_SITE_DIR" "$work/site"
cp -- "$sa" "$work/standalone.html"
if [[ "$keep" != "--keep" ]]; then
    rm -rf -- "${ACC_DIR:?}"
fi

echo ""
hosted_sums="$ORACLE_DIR/node_hosted.SHA256SUMS"
standalone_sums="$ORACLE_DIR/node_standalone.SHA256SUMS"
echo "hosted:     $(wc -l < "$hosted_sums") files → $hosted_sums"
echo "standalone: $(cut -c1-16 "$standalone_sums")… → $standalone_sums"
echo "site tree:  $work/site"
