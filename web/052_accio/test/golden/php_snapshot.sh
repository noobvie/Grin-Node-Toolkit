#!/usr/bin/env bash
# Accio golden oracle — snapshot the PHP build (hosted site + standalone page).
#
# The plan's D10 gate: whatever replaces the PHP build must reproduce these bytes
# for the same inputs. This script runs the REAL build functions from
# scripts/lib/052_lib_build.sh against fixed inputs, in a scratch directory, and
# writes two path+sha256 manifests next to it under oracle/.
#
# Run it on Linux with php-cli + php-mbstring + php-intl (on the dev box: WSL
# Ubuntu-24.04). It touches nothing outside the work dir it is given, needs no
# root, makes no network request (the build asserts that itself) and never
# reads /opt/grin.
#
#   bash web/052_accio/test/golden/php_snapshot.sh <workdir> [--keep]
#
# <workdir> must not exist or be empty. The hosted tree ends up in
# <workdir>/site and the standalone page in <workdir>/standalone.html — the
# golden harness serves the first one. Without --keep nothing else is left.
#
# The oracle carries the YEAR: index.html and the error pages print the
# current year in their copyright line. Run in any other UTC year than
# SNAP_YEAR, the script re-runs itself under faketime (apt install faketime),
# or refuses — never a manifest that differs from the oracle for that reason.
#
# Exit 0 = manifests written. Exit 1 = the build failed (its own log says why).
# Exit 2 = refused (bad arguments, or the wrong year and no faketime).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TOOLKIT_ROOT="$(cd "$HERE/../../../.." && pwd)"
ORACLE_DIR="$HERE/oracle"

# Fixed build inputs. Changing any of them changes the oracle, so they are
# written into oracle/inputs.env with the manifests.
SNAP_DOMAIN="accio.example.com"
SNAP_HTTPS="on"
# A syntactically valid v3 onion (56 base32 chars) that is nobody's service.
SNAP_ONION="accioaccioaccioaccioaccioaccioaccioaccioaccioaccioaccio.onion"
SNAP_NETWORK="mainnet"
SNAP_YEAR="2026"

if [[ "$(date -u +%Y)" != "$SNAP_YEAR" ]]; then
    if [[ -n "${ACCIO_SNAP_FAKETIME:-}" ]]; then
        echo "refusing: still not $SNAP_YEAR under faketime" >&2; exit 2
    fi
    if ! command -v faketime >/dev/null 2>&1; then
        echo "refusing: the oracle bakes in the year $SNAP_YEAR; install faketime" >&2; exit 2
    fi
    exec faketime -f "@$SNAP_YEAR-12-31 12:00:00" \
        env ACCIO_SNAP_FAKETIME=1 bash "${BASH_SOURCE[0]}" "$@"
fi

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

mkdir -p "$ORACLE_DIR"
# Manifests: sha256 + path, LC_ALL=C order — the same shape accio_build writes.
( cd "$ACC_SITE_DIR" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum ) \
    > "$ORACLE_DIR/php_hosted.SHA256SUMS"
( cd "$(dirname "$sa")" && sha256sum "$(basename "$sa")" ) \
    > "$ORACLE_DIR/php_standalone.SHA256SUMS"
{
    echo "# Inputs the PHP oracle was built from. A replacement build must use the same."
    echo "SNAP_DOMAIN=$SNAP_DOMAIN"
    echo "SNAP_HTTPS=$SNAP_HTTPS"
    echo "SNAP_ONION=$SNAP_ONION"
    echo "SNAP_NETWORK=$SNAP_NETWORK"
    echo "ACB_BUILD_LANG=$ACB_BUILD_LANG"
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
echo "hosted:     $(wc -l < "$ORACLE_DIR/php_hosted.SHA256SUMS") files → $ORACLE_DIR/php_hosted.SHA256SUMS"
echo "standalone: $(cut -c1-16 "$ORACLE_DIR/php_standalone.SHA256SUMS")… → $ORACLE_DIR/php_standalone.SHA256SUMS"
echo "site tree:  $work/site"
