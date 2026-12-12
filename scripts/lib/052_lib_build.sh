# =============================================================================
# lib/052_lib_build.sh — build the Accio site from web/052_accio/src/
# =============================================================================
# Sourced by 052_grin_accio.sh. Inherits colours, info/warn/error/success/log
# and every ACC_* variable set by acc_set_network. No shebang.
#
#   ⚠ THIS FILE RUNS WITHOUT errexit, WHATEVER THE CALLER SET (R3)
#     The entry script does `set -euo pipefail`, and this lib used to claim it
#     inherited that. It does not. EVERY call site is
#         accio_build … || error …            (052_grin_accio.sh)
#         if accio_build …; then               (052_lib_nginx.sh)
#     and bash disables errexit for the whole dynamic extent of a function
#     called from an ||/&& list or an `if` condition. Re-issuing `set -e` inside
#     the function does not undo that — POSIX ignores it in those contexts. And
#     `error()` only prints; it never exits.
#
#     So NOTHING below is protected by the shell. Every command that creates,
#     copies, moves or deletes a file MUST carry its own
#     `|| { error …; return 1; }`. A bare `cp` here is a silent failure that
#     SHIPS, and both of its worst cases were real before R3:
#       • a patch that failed to overlay still got a valid SRI written for the
#         pristine upstream bytes — a wallet pointed at upstream's nodes, with a
#         green build log and a page that loads perfectly;
#       • `mv "$new" "$outdir"` does NOT fail when $outdir survived the rotate,
#         it moves $new INSIDE it (site/site.new/) — old site still served,
#         `success "Built N files"` still printed.
#     If you add a mutating command without a guard you are re-creating those.
#
#   PUBLIC ENTRY — called from outside this file
#     accio_build [net] [domain] [outdir]   full build, then swap the site in
#     accio_build_standalone [net]          the offline single-HTML artefact
#     accio_verify_deployed [site dir]      re-check the served tree (A-12)
#     accio_verify_standalone [dir]         re-check /standalone.html (A-12)
#
#     The first two are thin wrappers whose only job is to clean up after the run
#     (_acb_build_run / _acb_standalone_run do the work). A build can fail from
#     ~20 places, and every one of them used to leave <outdir>.stage behind — a
#     second complete copy of the wallet tree, build-only inputs and all. On a box
#     that failed the build BECAUSE it ran out of disk, that is the worst
#     possible moment to keep it. One wrapper covers every return path; adding
#     the cleanup to each of them individually is how one gets missed.
#
#     `net` is a GUARD, not a switch: it must equal the already-selected
#     ACC_NETWORK or the build refuses. Calling acc_set_network here would
#     silently re-point every ACC_* global — dirs, ports, conf path, service
#     name — for the rest of the hub session. Mainnet/testnet isolation must not
#     rest on nobody ever passing the documented argument. Select first, build
#     second.
#
#   INTERNAL. Nothing outside this file calls these today; they are listed
#   because a hub pre-flight screen is the obvious next caller.
#     acb_check_deps                        report missing build prerequisites
#     acb_env_report                        print the env contract a build uses
#
#   WHY THIS FILE EXISTS — the reason is one word: OFFLINE
#     Upstream ships a build script (kept as a SPEC at
#     web/052_accio/docs/upstream-standalone-build.sh.reference, never run).
#     Its first act is to fetch an UNPINNED master.zip over the network, then
#     `chmod 777 -R` the result and `rm -rf` its own working files. Running it
#     would mean every build silently takes whatever upstream pushed that
#     morning instead of the tree in this repo.
#
#     So: THIS SCRIPT MAKES NO NETWORK REQUEST OF ANY KIND. It reads
#     web/052_accio/src/ and nothing else. That is not a style preference — it
#     is what makes the committed tree the whole of what ships.
#     `_acb_assert_offline` re-checks it at runtime, so an edit that adds a
#     fetcher fails the build instead of quietly widening what a build trusts.
#
#   WHAT A BUILD IS
#     src/ holds templates ({{source.escape "arg"}}, listed in src/site.json)
#     and plain files. Every per-deployment input is fixed for a box (domain,
#     scheme, onion, year), so the templates are rendered ONCE here and the VPS
#     serves plain static files — the runtime stack is nginx + tor + the Node
#     gateway. The rendering is web/052_accio/build/build.js (Node, zero npm
#     dependencies); this file keeps what is proven in bash: the deps check,
#     staging, the post-conditions, the manifest, BUILD_INFO and the swap.
#
#       web/052_accio/src/   (the wallet source; the build never writes to it)
#            │  copy
#            ▼
#       <outdir>.stage
#            │  node build/build.js --src <stage> --out <new>
#            ▼
#       <outdir>.new  →  swapped in last  →  <outdir>  (old kept as <outdir>.prev)
#
#     Everything is idempotent and the swap is last: this runs against a live
#     box with other vhosts, live certs and a running gateway, all of which must
#     survive a failed build untouched.
#
#     ⚠ "Last" is the guarantee; ATOMIC is not, so never claim it. POSIX
#       cannot rename a directory over a non-empty one, so publishing is TWO
#       renames (rotate the old aside, move the new in) and there is a window
#       between them where the nginx root does not exist and a request 404s. It
#       is sub-millisecond and it is not nothing. A symlink flip would close it
#       and is deliberately not used — see the disable_symlinks note on the
#       standalone artefact for why symlinks are avoided in this product. What
#       IS guaranteed: nothing under <outdir> changes until the build has
#       succeeded and passed its post-conditions, and a failed publish rolls the
#       previous tree back.
#
#   WHAT THE NODE BUILD GUARANTEES (web/052_accio/build/, tests in build/test/)
#     • An unknown tag, a malformed tag or a stray "{{" fails the build — a
#       template never publishes its own markup.
#     • SRI hashes AND the ?N cache-busters are computed from the bytes at
#       build time; site.json says only WHICH files carry one. Assets are
#       served `immutable` for two years, so a hand-kept version that was not
#       bumped meant every returning visitor kept the old bytes against the new
#       hash — a wallet that did not boot. That can no longer happen.
#     • Its output is pinned byte for byte by web/052_accio/test/golden/oracle/
#       (node_snapshot.sh). It reproduced the PHP build it replaced byte for
#       byte; the oracle was re-recorded once, when versions became
#       content-derived (web/052_accio/test/golden/README.md, "Oracle history").
#     • Language order is the UTF-8 byte order of each catalog's language
#       name, the same on every box (no locale is consulted).
#
#   src/ IS OURS AND IS EDITED IN PLACE. It was derived from upstream
#   mwcwallet.com (web/052_accio/PROVENANCE.md); upstream is no longer
#   tracked, so there is no pin to verify before a build. What a build
#   published is recorded in <outdir>.SHA256SUMS, and BUILD_INFO names the src/
#   it came from (source_sha256, see _acb_source_sha256).
# =============================================================================

# ─── Tunables (override before calling if a box needs it) ────────────────────
ACB_NODE_BIN="${ACB_NODE_BIN:-node}"
# The build needs Node ≥ 20 (fs.rmSync, String.matchAll, …).
ACB_NODE_MIN_MAJOR=20

# The copyright line's last year. Empty = the current UTC year, which is what a
# real build wants; the golden snapshot pins it so its output does not move on
# 1 January.
ACB_BUILD_YEAR="${ACB_BUILD_YEAR:-}"

# Where the renderer lives, relative to the product tree.
_acb_build_js() { echo "${ACC_PRODUCT_SRC:-${ACC_SRC%/src}}/build/build.js"; }

# =============================================================================
# Guards
# =============================================================================

# The offline property is load-bearing (see the header), so it is asserted at
# runtime rather than trusted. Only command position matters — an edit that
# introduces a fetcher trips this before it can widen what a build trusts.
_acb_assert_offline() {
    local self="${BASH_SOURCE[0]}" hit pat
    # The fetcher names are split across string concatenations on purpose.
    # S1's stated acceptance check is a plain grep for the two common
    # downloaders over this lib returning NOTHING, so a detector that spelled
    # its own targets out would fail the very check it exists to serve.
    pat="(^|[;&|(]|[[:space:]])(wg""et|cu""rl|nc|scp|sftp|rsync|ftp)[[:space:]]"
    hit=$(grep -nE "$pat" "$self" | grep -vE '^[0-9]+:[[:space:]]*#' || true)
    if [[ -n "$hit" ]]; then
        error "052_lib_build.sh must never fetch anything. Found:"
        echo "$hit" >&2
        return 1
    fi
    return 0
}

# Reports what is missing; returns 1 so callers can stop before touching disk.
acb_check_deps() {
    local missing="" cmd major found
    if ! command -v "$ACB_NODE_BIN" >/dev/null 2>&1; then
        missing="node"
    else
        found=$("$ACB_NODE_BIN" --version 2>/dev/null) || found="?"
        major=$(printf '%s' "$found" | tr -d 'v' | cut -d. -f1)
        if [[ ! "$major" =~ ^[0-9]+$ || "$major" -lt "$ACB_NODE_MIN_MAJOR" ]]; then
            missing="node>=$ACB_NODE_MIN_MAJOR(found $found)"
        fi
    fi
    # Only the commands that can genuinely be absent are listed. The rest of
    # what the build shells out to (sed, grep, tr, head, cut, wc, sort, date,
    # du, mktemp, basename, dirname, chmod) is coreutils and ships with the
    # base system; xargs is findutils and diff is diffutils, and BOTH are
    # separately omittable on a minimal container image. They matter because
    # neither fails loudly here: no xargs means no build manifest (guarded, so
    # the build stops), and no diff makes the reproducibility check report
    # "Differs from the previous build" on two identical trees — a false
    # negative on the one line S2 uses as acceptance evidence.
    for cmd in sha256sum find xargs diff; do
        if ! command -v "$cmd" >/dev/null 2>&1; then missing="$missing $cmd"; fi
    done
    if [[ ! -f "$(_acb_build_js)" ]]; then missing="$missing build.js($(_acb_build_js))"; fi

    if [[ -n "$missing" ]]; then
        error "Build prerequisites missing: ${missing# }"
        echo ""
        echo -e "  ${DIM}Node.js renders the site at build time only; the VPS serves plain${RESET}"
        echo -e "  ${DIM}static files. \"Rebuild site\" and the gateway install both offer${RESET}"
        echo -e "  ${DIM}Node 24 from NodeSource when Node is missing or too old.${RESET}"
        echo -e "  ${DIM}findutils / diffutils cover xargs and diff if those are listed.${RESET}"
        return 1
    fi
    return 0
}

acb_env_report() {
    local domain="$1" https="$2" onion="$3"
    local v_tor v_node
    # Spelled out rather than nested expansions: `${onion:+http://$onion}` and
    # `${onion:-...}` BOTH expand when onion is set, which printed the address
    # twice — exactly the line an operator reads to confirm the onion is right.
    if [[ -n "$onion" ]]; then
        v_tor="http://$onion"
    else
        v_tor="(none → the page uses location.hostname)"
    fi
    v_node=$("$ACB_NODE_BIN" --version 2>/dev/null) || v_node="?"
    echo -e "  ${DIM}domain   = ${domain}${RESET}"
    echo -e "  ${DIM}https    = ${https}${RESET}"
    echo -e "  ${DIM}onion    = ${v_tor}${RESET}"
    echo -e "  ${DIM}year     = ${ACB_BUILD_YEAR:-(current UTC year)}${RESET}"
    echo -e "  ${DIM}renderer = $(_acb_build_js) on node ${v_node}${RESET}"
}

# Runs build.js with this box's inputs plus the given arguments. The renderer's
# own messages go straight to the terminal (stderr). On success its counts line
# ("rendered=N copied=N excluded=N", the last stdout line) is left in
# _ACB_COUNTS as "N N N" — a count the post-conditions compare the tree against.
_ACB_COUNTS=""
_acb_node_run() {
    local domain="$1" https="$2" onion="$3"; shift 3
    local -a inputs=()
    local out
    _ACB_COUNTS=""
    mapfile -t inputs < <(_acb_node_inputs "$domain" "$https" "$onion")
    out=$("$ACB_NODE_BIN" "$(_acb_build_js)" "${inputs[@]}" "$@") || {
        error "The renderer failed (its message is above) — nothing was published."
        return 1
    }
    out="${out##*$'\n'}"
    if [[ ! "$out" =~ ^rendered=([0-9]+)\ copied=([0-9]+)\ excluded=([0-9]+)$ ]]; then
        error "The renderer did not report its counts (last line: ${out:-empty})."
        return 1
    fi
    _ACB_COUNTS="${BASH_REMATCH[1]} ${BASH_REMATCH[2]} ${BASH_REMATCH[3]}"
    return 0
}

# The build.js arguments for this box's inputs, one per line (for mapfile).
_acb_node_inputs() {
    local domain="$1" https="$2" onion="$3"
    printf '%s\n' --domain "$domain"
    if [[ "$https" == "on" ]]; then printf '%s\n' --https; fi
    if [[ -n "$onion" ]]; then printf '%s\n' --onion "$onion"; fi
    if [[ -n "$ACB_BUILD_YEAR" ]]; then printf '%s\n' --year "$ACB_BUILD_YEAR"; fi
}

# One sha256 naming a whole source tree: the sha256 of its `sha256sum` list in
# LC_ALL=C path order — the same shape as site.SHA256SUMS, so two trees with
# equal sums hold equal bytes at equal paths. BUILD_INFO records it for the
# staged copy of src/, i.e. what was actually rendered.
_acb_source_sha256() {
    local dir="$1" out
    # Checked first: a failed cd inside the pipeline still lets the last
    # sha256sum print the hash of EMPTY input, a valid-looking 64-hex value.
    if [[ ! -d "$dir" ]]; then return 1; fi
    out=$( (cd "$dir" && find . -type f -print0 | LC_ALL=C sort -z \
            | xargs -0 sha256sum) | sha256sum ) || return 1
    out="${out%% *}"
    if [[ ! "$out" =~ ^[0-9a-f]{64}$ ]]; then return 1; fi
    echo "$out"
}

# The build-only inputs, one per line, exactly as src/site.json lists them for
# build.js (`build_only`: a path, or a directory when it ends in "/"). Read from
# the STAGED copy, the one build.js was given. Fails on an unreadable file and
# on an empty or malformed list: the post-condition built on it must never pass
# by having nothing to check.
_acb_build_only() {
    local site_json="$1"
    "$ACB_NODE_BIN" -e '
        const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
        const list = s.build_only;
        if (!Array.isArray(list) || list.length === 0) process.exit(1);
        for (const e of list) {
            if (typeof e !== "string" || e === "" || /[\r\n]/.test(e)) process.exit(1);
            console.log(e);
        }' "$site_json" 2>/dev/null
}

# =============================================================================
# Post-conditions
# =============================================================================

# _acb_assert_output <tree> <expected file count> <staged site.json>
#
# Cheap, total, and catches the failure modes that are otherwise invisible:
# an asset that never arrived, and a build-only input (the file table, the
# translation catalogs, the error-page layout) that reached the served tree.
# build.js excludes those itself; this is the second look, against the same
# list it obeyed, so a new build-only input is covered the day site.json
# names it.
_acb_assert_output() {
    local out="$1" expect="${2:-}" site_json="${3:-}" bad=0 rel got f b list
    local -a build_only=()

    if [[ ! -s "$out/index.html" ]]; then
        error "Built tree has no index.html — refusing to publish it."
        return 1
    fi

    # The file COUNT, not just the shape. The renderer reports what it MEANT to
    # write, and the manifest is generated from the tree afterwards — it records
    # damage rather than catching it. Only comparing the two notices that an
    # asset never arrived.
    if [[ -n "$expect" ]]; then
        got=$(find "$out" -type f | wc -l)
        if [[ "$got" -ne "$expect" ]]; then
            error "Built tree holds $got file(s), expected $expect."
            error "A copy or render was lost — refusing to publish it."
            return 1
        fi
    fi

    list=$(_acb_build_only "$site_json") || {
        error "Could not read build_only from ${site_json:-(no site.json given)}."
        error "Refusing to publish a tree that cannot be checked."
        return 1
    }
    mapfile -t build_only <<< "$list"

    while IFS= read -r -d '' f; do
        rel="${f#"$out"/}"
        for b in "${build_only[@]}"; do
            if [[ "$b" == */ ]]; then
                if [[ "$rel" != "$b"* ]]; then continue; fi
            elif [[ "$rel" != "$b" ]]; then
                continue
            fi
            error "Build-only input reached the built tree: $rel"
            bad=$((bad + 1))
            break
        done
    done < <(find "$out" -type f -print0)

    if [[ $bad -gt 0 ]]; then
        error "$bad problem(s) in the built tree — not publishing."
        return 1
    fi
    return 0
}

# =============================================================================
# Public entry
# =============================================================================

# Set by _acb_build_run the moment it knows them; read only by accio_build's
# cleanup. Not a mode flag — written once per run and cleared on both sides of
# it, so no state survives to be inherited by the next call.
_ACB_STAGE=""
_ACB_NEW=""

# accio_build [net] [domain] [outdir]
#
# Every parameter defaults from ACC_* / $ACC_CONF, so a rebuild never
# re-prompts. Nothing under $outdir changes until the build has succeeded and
# passed its post-conditions.
#
# This wrapper exists only so that failure cleanup lives in ONE place. The build
# proper can return non-zero from roughly twenty points, and each of them used to
# leave <outdir>.stage on disk — a second complete copy of the wallet tree,
# build-only inputs included. Cleaning up at each return is how one of them
# gets missed on the next edit.
accio_build() {
    _ACB_STAGE=""; _ACB_NEW=""
    local rc=0
    _acb_build_run "$@" || rc=$?
    if [[ $rc -ne 0 ]]; then
        if [[ -n "$_ACB_STAGE" && -d "$_ACB_STAGE" ]]; then
            rm -rf -- "$_ACB_STAGE" 2>/dev/null \
                || warn "Could not remove the staging dir $_ACB_STAGE"
        fi
        # .new is KEPT deliberately: it is the evidence for whatever failed (a
        # half-rendered tree, a file the post-conditions refused), it is a sibling of the
        # nginx root rather than inside it, and the next run clears it before
        # staging anything. Only the bulk copy goes.
        if [[ -n "$_ACB_NEW" && -d "$_ACB_NEW" ]]; then
            info "Partial build kept at $_ACB_NEW (cleared on the next run)."
        fi
    fi
    _ACB_STAGE=""; _ACB_NEW=""
    return "$rc"
}

_acb_build_run() {
    local net="${1:-$ACC_NETWORK}"
    local domain="${2:-}"
    local outdir="${3:-}"

    _acb_assert_offline || return 1

    if [[ -z "$net" ]]; then error "accio_build: no network selected."; return 1; fi
    # A GUARD, not a switch. Calling acc_set_network here would re-point
    # every ACC_* global — dirs, ports, conf path, service name, nginx vhost —
    # for the whole remaining hub session, with no restore. Mainnet/testnet
    # isolation must not depend on nobody passing the documented argument.
    if [[ "$net" != "$ACC_NETWORK" ]]; then
        error "accio_build: asked for '$net' while '$ACC_NETWORK' is selected."
        error "Call acc_set_network '$net' first — the build never switches it."
        return 1
    fi

    if [[ -z "$domain" ]]; then domain="$(_acc_conf_get ACCIO_DOMAIN "")"; fi
    if [[ -z "$outdir" ]]; then outdir="$ACC_SITE_DIR"; fi
    # Everything below derives .stage/.new/.prev from $outdir and rm -rf's them.
    # The expansions carry a :? too, but a bare :? in a sourced lib EXITS the
    # whole toolkit instead of returning to the menu, so the readable check goes
    # first and the expansion is the net underneath it.
    if [[ -z "$outdir" ]]; then
        error "accio_build: no output directory (was acc_set_network ever run?)."
        return 1
    fi

    local https onion
    https="$(_acc_conf_get ACCIO_HTTPS "off")"
    onion="$(_acc_conf_get ACCIO_ONION "")"

    if [[ -z "$domain" ]]; then
        error "No domain configured. Set ACCIO_DOMAIN= in $ACC_CONF"
        error "(Install / deploy writes it; the build never prompts.)"
        return 1
    fi
    if [[ -z "${ACC_SRC:-}" || ! -s "$ACC_SRC/index.html" ]]; then
        error "Wallet source missing: ${ACC_SRC:-ACC_SRC unset}/index.html"
        error "Nothing was staged, rendered or swapped — $outdir is untouched."
        return 1
    fi

    acb_check_deps || return 1

    local stage="${outdir:?}.stage" new="${outdir:?}.new" prev="${outdir:?}.prev"
    # Published to the wrapper before anything is created, so every return below
    # is covered — including the two failures in the next four lines.
    _ACB_STAGE="$stage"; _ACB_NEW="$new"
    rm -rf -- "$stage" "$new" || {
        error "Could not clear the staging directories."; return 1; }
    mkdir -p -- "$stage" "$new" || {
        error "Could not create the staging directories."; return 1; }

    info "Accio build — $ACC_NET_LABEL"
    acb_env_report "$domain" "$https" "$onion"
    echo ""

    # ── 1. stage a writable copy; src/ is never touched ──────────────────────
    cp -a -- "$ACC_SRC/." "$stage/" || {
        error "Failed to stage the wallet source."; return 1; }

    # ── 2. render templates, copy everything else (build/build.js) ───────────
    local rendered copied skipped
    _acb_node_run "$domain" "$https" "$onion" --src "$stage" --out "$new" || return 1
    read -r rendered copied skipped <<< "$_ACB_COUNTS"

    info "Rendered $rendered, copied $copied, excluded $skipped."

    # Modes reach here from two places, neither of them chosen: `cp -a` carries
    # them over from the git checkout, and rendered files take whatever the
    # caller's umask happens to be. A checkout made under a restrictive umask,
    # or a toolkit run under `umask 077`, produces a tree nginx's worker user
    # cannot read — and the symptom is a 403 on every asset with a completely
    # clean build log, which reads as an nginx misconfiguration and is not one.
    # Normalising is one line and removes the whole class.
    # (Note what this is NOT: upstream's build.sh does `chmod 777 -R`. Nothing
    # in a served tree should be writable by anyone but root.)
    find "$new" -type d -exec chmod 755 {} + \
        || warn "Could not normalise directory modes under $new"
    find "$new" -type f -exec chmod 644 {} + \
        || warn "Could not normalise file modes under $new"

    # ── 3. post-conditions ───────────────────────────────────────────────────
    _acb_assert_output "$new" "$((rendered + copied))" "$stage/site.json" || return 1

    # ── 4. manifest, written OUTSIDE the served root ─────────────────────────
    # Deterministic ordering so two runs diff cleanly. The previous manifest is
    # kept so S2 step 1 ("run it twice, diff the SHA256SUMS") is one command:
    #   diff <outdir>.SHA256SUMS.prev <outdir>.SHA256SUMS
    # Written to .tmp now and installed only after the swap (step 6): a manifest
    # installed before a swap that then fails and rolls back describes a tree
    # nobody serves, and accio_verify_deployed would report the live site as
    # tampered.
    local manifest="${outdir}.SHA256SUMS" msum
    ( cd "$new" && find . -type f -print0 | LC_ALL=C sort -z \
        | xargs -0 sha256sum ) > "${manifest}.tmp" || {
        error "Failed to write the build manifest."
        _acb_drop_manifest_tmp "$manifest"; return 1; }
    msum=$(sha256sum "${manifest}.tmp" | cut -d' ' -f1) && [[ -n "$msum" ]] || {
        error "Failed to hash the build manifest."
        _acb_drop_manifest_tmp "$manifest"; return 1; }
    local srcsum
    srcsum="$(_acb_source_sha256 "$stage")" || srcsum="unknown"

    # ── 5. swap last ─────────────────────────────────────────────────────────
    # ⚠ GUARDED END TO END, because the failure here is invisible otherwise.
    #   `mv "$new" "$outdir"` does NOT fail when $outdir is still present — it
    #   moves $new INSIDE it, producing site/site.new/ while the OLD tree keeps
    #   being served and every line below reports success. The manifest and
    #   BUILD_INFO then describe a tree nobody serves, so after a security
    #   rebuild the operator holds written evidence that the fix shipped.
    #   Therefore: prove the rotate before publishing, and put the old tree back
    #   if the publish fails.
    rm -rf -- "${prev:?}" || {
        error "Could not clear $prev — not swapping. The old site is untouched."
        _acb_drop_manifest_tmp "$manifest"
        return 1
    }
    if [[ -d "$outdir" ]]; then
        mv -- "$outdir" "$prev" || {
            error "Could not rotate $outdir aside — not swapping."
            error "The previous site is untouched and still served."
            _acb_drop_manifest_tmp "$manifest"
            return 1
        }
    fi
    if ! mv -- "$new" "$outdir"; then
        error "Failed to publish the new tree into $outdir."
        if [[ -d "$prev" && ! -e "$outdir" ]]; then
            if mv -- "$prev" "$outdir"; then
                error "Rolled back — the previous site is serving again."
            else
                error "ROLLBACK FAILED. The previous tree is at: $prev"
            fi
        fi
        _acb_drop_manifest_tmp "$manifest"
        return 1
    fi
    rm -rf -- "${stage:?}" || warn "Could not remove the staging dir $stage"

    # ── 6. the manifest and BUILD_INFO, for the tree now served ──────────────
    # The new site is live from here on. Each failure below leaves it served
    # with records that no longer describe it, and Verify (Status) fails
    # closed on every one of them, never open:
    #   • the old manifest cannot be rotated aside → it stays, beside the new
    #     tree, and Verify names the files that differ;
    #   • the new manifest cannot be installed → there is none ("No manifest");
    #   • BUILD_INFO cannot be written → it keeps the previous build's hash, or
    #     loses it, and Verify reports the manifest as changed or unrecorded.
    # The .tmp stays in the first two cases: it is the true manifest of the
    # served tree. A rebuild repairs all three.
    if [[ -f "$manifest" ]]; then
        mv -f "$manifest" "${manifest}.prev" || {
            error "The new site is live, but the previous manifest could not be rotated aside."
            return 1; }
    fi
    mv -f "${manifest}.tmp" "$manifest" || {
        error "The new site is live, but its manifest could not be installed."
        return 1; }
    {
        echo "# Accio build info — NOT byte-stable (it carries a timestamp)."
        echo "# Compare ${manifest##*/} between runs, not this file."
        echo "built_utc=$(date -u '+%Y-%m-%d %H:%M:%S UTC')"
        echo "network=$ACC_NETWORK"
        echo "domain=$domain"
        echo "https=$https"
        echo "onion=${onion:-}"
        echo "source_sha256=$srcsum"
        echo "manifest_sha256=$msum"
        echo "node=$("$ACB_NODE_BIN" --version 2>/dev/null || echo unknown)"
        echo "files_rendered=$rendered"
        echo "files_copied=$copied"
        echo "files_excluded=$skipped"
    } > "${outdir}.BUILD_INFO" || {
        error "The new site is live, but ${outdir}.BUILD_INFO could not be written."
        return 1; }

    success "Built $((rendered + copied)) files → $outdir"
    info "Manifest: $manifest"
    if [[ -f "${manifest}.prev" ]]; then
        if diff -q "${manifest}.prev" "$manifest" >/dev/null 2>&1; then
            success "Byte-identical to the previous build (reproducible)."
        else
            info "Differs from the previous build:"
            info "  diff ${manifest}.prev $manifest"
        fi
    fi
    if [[ -d "$prev" ]]; then info "Previous tree kept at: $prev"; fi
    echo ""
    _acb_offbox_hash "$msum" "$manifest"
    log "accio_build: net=$ACC_NETWORK domain=$domain rendered=$rendered copied=$copied" \
        "manifest=$msum"
    return 0
}

# _acb_drop_manifest_tmp <manifest path> — every failure BEFORE the swap removes
# the manifest it had started, so a failed build leaves nothing beside the site
# that looks like a manifest. (Failures after the swap keep it on purpose: see
# step 6.) Called only on a path that is already returning 1.
_acb_drop_manifest_tmp() {
    rm -f -- "$1.tmp" \
        || warn "Could not remove $1.tmp (nothing reads it; the next build replaces it)."
}

# =============================================================================
# Verify the deployed site and the standalone download (audit A-12)
# =============================================================================
# Whatever $ACC_SITE_DIR serves is what signs a visitor's transactions, so the
# served tree is re-checked against the manifest the build wrote beside it. The
# page at /standalone.html signs them too, once downloaded, so it is re-checked
# against the hash its build recorded (accio_verify_standalone).

# _acb_offbox_hash <manifest sha256> <manifest path> — the one value that
# resists someone with root on this box, printed in Provider Access Watch's
# (082) words so an operator who runs both reads the same instruction.
_acb_offbox_hash() {
    echo -e "${BOLD}${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
    echo -e "${BOLD}  COPY THIS HASH OFF THE SERVER (paste it somewhere safe):${RESET}"
    echo -e "  ${BOLD}${YELLOW}$1${RESET}"
    echo -e "  ${DIM}sha256 of $2${RESET}"
    echo -e "${BOLD}${GREEN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
    echo -e "  ${DIM}Status (menu 6) prints it again. If it ever differs from your${RESET}"
    echo -e "  ${DIM}saved copy without a rebuild you ran, the wallet this box serves${RESET}"
    echo -e "  ${DIM}is not the one you built.${RESET}"
}

# accio_verify_deployed [site dir] — 0 when the served tree is exactly what the
# last build published, 1 otherwise (including "cannot tell").
#
#   1. The manifest's own sha256 against the one BUILD_INFO recorded when the
#      build wrote it. Without this the manifest certifies only itself: a
#      regenerated one agrees with a tampered tree.
#   2. Every listed file's sha256 (sha256sum -c).
#   3. The file set, both ways, and nothing but regular files. sha256sum -c
#      cannot see an ADDED file, and an added .js the page loads is the most
#      direct way to take a seed.
#
# All three compare files on this box with files on this box: they catch an
# accident, a half-finished copy and a careless tamperer, but root can rewrite
# the manifest and BUILD_INFO together and pass them. The hash the operator
# copied off the server after the build is what root cannot rewrite; it is
# printed here for that comparison. Nothing else writes under the site dir
# (certbot uses the nginx plugin, not a webroot), so no path is exempt.
#
# The site dir is made absolute first. The manifest is found by appending to
# the path ("site" → "site.SHA256SUMS") and read from inside the tree, so a
# relative path, "./site/" or a trailing slash would otherwise read as a site
# with no manifest, or with every file missing: a false alarm.
accio_verify_deployed() {
    local site="${1:-${ACC_SITE_DIR:-}}" manifest info want got fails listed actual odd diffs
    local bad=0
    if [[ -z "$site" || ! -d "$site" ]]; then
        error "No built site at ${site:-(unset)} — nothing to verify."; return 1
    fi
    site=$(CDPATH= cd -- "$site" && pwd) && [[ -n "$site" ]] || {
        error "Cannot resolve the site directory — nothing was verified."; return 1; }
    manifest="${site}.SHA256SUMS"; info="${site}.BUILD_INFO"
    if [[ ! -s "$manifest" ]]; then
        error "No manifest at $manifest — the site cannot be verified."; return 1
    fi
    # sha256sum starts a line with "\" when a name holds a newline or a
    # backslash, and such a name cannot be compared as text below. The build
    # never publishes one, so a manifest holding one is itself the anomaly.
    if grep -q '^\\' "$manifest"; then
        error "The manifest lists an escaped file name — refusing to verify by text."; return 1
    fi

    got=$(sha256sum "$manifest" | cut -d' ' -f1) || got=""
    if [[ -z "$got" ]]; then error "Cannot hash $manifest."; return 1; fi
    want=$(grep -E '^manifest_sha256=' "$info" 2>/dev/null | tail -n 1 | cut -d= -f2-) || want=""
    if [[ -z "$want" ]]; then
        error "BUILD_INFO records no manifest hash (built before this check existed) — rebuild."
        bad=$((bad + 1))
    elif [[ "$want" != "$got" ]]; then
        error "The manifest changed after the build wrote it" \
            "(built: ${want:0:16}…, now: ${got:0:16}…)."
        bad=$((bad + 1))
    fi

    fails=$(cd "$site" && sha256sum -c --quiet "$manifest" 2>&1) || {
        error "Files that differ from the manifest, or are missing:"
        printf '%s\n' "$fails" | head -n 20 | sed 's/^/      /' >&2
        bad=$((bad + 1))
    }

    # A listing that fails is "cannot tell", never an empty tree: an empty
    # listing compares clean and would hide an added file.
    if ! listed=$(sed -E 's/^[0-9a-f]{64} [ *]//' "$manifest" | LC_ALL=C sort) \
        || ! actual=$(cd "$site" && find . ! -type d -print | LC_ALL=C sort) \
        || ! odd=$(cd "$site" && find . ! -type d ! -type f -print); then
        error "Could not list the served tree or its manifest — the file set is unchecked."
        bad=$((bad + 1))
    else
        diffs=$(LC_ALL=C comm -13 <(printf '%s\n' "$listed") <(printf '%s\n' "$actual")) \
            || diffs="(comm failed)"
        if [[ -n "$diffs" ]]; then
            error "Files in the served tree that the build never published:"
            printf '%s\n' "$diffs" | head -n 20 | sed 's/^/      /' >&2
            bad=$((bad + 1))
        fi
        if [[ -n "$odd" ]]; then
            error "Entries in the served tree that are not regular files:"
            printf '%s\n' "$odd" | head -n 20 | sed 's/^/      /' >&2
            bad=$((bad + 1))
        fi
    fi

    echo -e "    Manifest    ${DIM}sha256 ${got} — compare with your off-box copy${RESET}"
    if [[ $bad -gt 0 ]]; then
        error "The served site does NOT match its build ($bad check(s) failed)."
        return 1
    fi
    success "The served site matches its build:" \
        "$(printf '%s\n' "$listed" | grep -c .) files, none added, none changed."
    return 0
}

# accio_verify_standalone [standalone dir] — 0 when the page nginx serves at
# /standalone.html is the one its build published, or when none is published;
# 1 otherwise (including "cannot tell").
#
# The standalone build records current.html's sha256 in current.html.sha256
# once the page is published, and prints it for an off-box copy, as the site
# build does with its manifest. The same limit holds: root can rewrite the page
# and the record together, and only that off-box copy catches it. A symlink is
# refused even when its target matches: nginx serves whatever it points at next.
accio_verify_standalone() {
    local dir="${1:-${ACC_DIR:+$ACC_DIR/standalone}}" page rec want got
    if [[ -z "$dir" ]]; then
        error "accio_verify_standalone: no directory (was acc_set_network run?)."; return 1
    fi
    page="$dir/current.html"; rec="$page.sha256"
    if [[ ! -e "$page" && ! -L "$page" ]]; then
        info "No standalone page published — nothing to verify."; return 0
    fi
    if [[ -L "$page" || ! -f "$page" ]]; then
        error "$page is not a regular file — refusing to verify it."; return 1
    fi
    if [[ ! -s "$rec" ]]; then
        error "No hash record at $rec — /standalone.html cannot be verified (rebuild it: menu 5)."
        return 1
    fi
    want=$(sed -nE '1s/^([0-9a-f]{64})  current\.html$/\1/p' "$rec") || want=""
    if [[ -z "$want" || "$(wc -l < "$rec")" -ne 1 ]]; then
        error "The hash record $rec is malformed — refusing to verify."; return 1
    fi
    got=$(sha256sum "$page" | cut -d' ' -f1) || got=""
    if [[ -z "$got" ]]; then error "Cannot hash $page."; return 1; fi
    echo -e "    Download    ${DIM}sha256 ${got} — compare with your off-box copy${RESET}"
    if [[ "$got" != "$want" ]]; then
        error "/standalone.html does NOT match its build (built: ${want:0:16}…, now: ${got:0:16}…)."
        return 1
    fi
    success "/standalone.html matches its build."
    return 0
}

# =============================================================================
# THE STANDALONE ARTEFACT
# =============================================================================
#   accio_build_standalone [net]
#
#   One self-contained index.html: every image, font, WASM blob, stylesheet,
#   web worker and script folded into the page as a data: URI or an inline
#   tag. Open it from a USB stick with no server and no network and the
#   wallet works.
#
#   ⚠ IT CAN SEND BUT IT CANNOT RECEIVE. Receiving needs a listening socket, a
#     browser tab has none, and the thing that lends it one is the gateway —
#     which is a server. A standalone user can still receive by running their
#     own gateway and pointing the wallet at it; with nothing, they can build,
#     sign and broadcast payments, and that is all.
#
#   The folding itself — eight phases, A to H, each DISCOVERING its asset list
#   from the rendered files rather than listing it, in the one order that
#   works — is web/052_accio/build/lib/standalone.js, whose header explains
#   the order. It renders with versions and SRI off and otherwise exactly as
#   the hosted build does, so the same src/ bytes produce the same artefact.

# =============================================================================
# Public entry — the standalone artefact
# =============================================================================
# Set by _acb_standalone_run once it knows it; read only by the wrapper.
_ACB_WORK=""

# Same wrapper, same reason as accio_build: one cleanup covering every return
# path instead of a cleanup per return that the next edit forgets.
accio_build_standalone() {
    _ACB_WORK=""
    local rc=0
    _acb_standalone_run "$@" || rc=$?
    if [[ $rc -ne 0 && -n "$_ACB_WORK" && -d "$_ACB_WORK" ]]; then
        # Only the staged source copy goes — the same split the hosted build
        # makes. $work/render is what the folding phases were operating on when
        # it failed, and inspecting it is the only way to tell a missing asset
        # from a markup change in src/.
        if [[ -d "$_ACB_WORK/stage" ]]; then
            rm -rf -- "$_ACB_WORK/stage" 2>/dev/null \
                || warn "Could not remove $_ACB_WORK/stage"
        fi
        if [[ -d "$_ACB_WORK/render" ]]; then
            info "Partial render kept at $_ACB_WORK/render (cleared on the next run)."
        fi
    fi
    _ACB_WORK=""
    return "$rc"
}

_acb_standalone_run() {
    local net="${1:-$ACC_NETWORK}"

    _acb_assert_offline || return 1

    if [[ -z "$net" ]]; then error "accio_build_standalone: no network selected."; return 1; fi
    # Same guard as accio_build, same reason: never re-point the hub's globals.
    if [[ "$net" != "$ACC_NETWORK" ]]; then
        error "accio_build_standalone: asked for '$net' while '$ACC_NETWORK' is selected."
        error "Call acc_set_network '$net' first — the build never switches it."
        return 1
    fi
    if [[ -z "$ACC_DIR" ]]; then
        error "accio_build_standalone: ACC_DIR unset (was acc_set_network run?)."
        return 1
    fi

    local domain https onion
    domain="$(_acc_conf_get ACCIO_DOMAIN "")"
    https="$(_acc_conf_get ACCIO_HTTPS "off")"
    onion="$(_acc_conf_get ACCIO_ONION "")"
    if [[ -z "$domain" ]]; then
        error "No domain configured. Set ACCIO_DOMAIN= in $ACC_CONF"
        error "(It is baked into the artefact's own About page and links.)"
        return 1
    fi
    if [[ -z "${ACC_SRC:-}" || ! -s "$ACC_SRC/index.html" ]]; then
        error "Wallet source missing: ${ACC_SRC:-ACC_SRC unset}/index.html"
        return 1
    fi

    acb_check_deps || return 1

    local work stage rend outdir
    work="${ACC_DIR:?}/standalone.work"
    stage="$work/stage"; rend="$work/render"
    outdir="${ACC_DIR:?}/standalone"
    _ACB_WORK="$work"   # before it exists, so the clear below is covered too
    rm -rf -- "$work"    || { error "Could not clear $work"; return 1; }
    mkdir -p -- "$stage" "$rend" "$outdir" || {
        error "Could not create the standalone work directories."; return 1; }

    info "Accio standalone artefact — $ACC_NET_LABEL"
    acb_env_report "$domain" "$https" "$onion"
    echo -e "  ${DIM}versions + SRI = off — they mean nothing once nothing is fetched${RESET}"
    echo ""

    # ── 1. stage, exactly as the hosted build does ───────────────────────────
    cp -a -- "$ACC_SRC/." "$stage/" || {
        error "Failed to stage the wallet source."; return 1; }

    local version
    version=$("$ACB_NODE_BIN" "$(_acb_build_js)" --src "$stage" --print-version 2>/dev/null) \
        || version=""
    version="${version:-unknown}"
    # It lands in a filename. Refuse anything that could climb out of $outdir.
    case "$version" in
        *[!A-Za-z0-9._-]*|*..*) version="unknown" ;;
    esac

    # ── 2. render with versions and SRI off, then fold into one page ─────────
    # build.js renders into a scratch tree beside $index, runs the eight
    # folding phases (build/lib/standalone.js) and keeps only the page.
    info "Rendering and folding the site into a single page..."
    local index="$rend/index.html"
    _acb_node_run "$domain" "$https" "$onion" --src "$stage" --standalone "$index" || return 1
    if [[ ! -s "$index" ]]; then
        error "The renderer reported success but wrote no page."
        return 1
    fi

    # ── 3. post-conditions ───────────────────────────────────────────────────
    # A warning, never a failure: the artefact keeps a handful of
    # runtime-constructed paths behind, and they belong to features that simply
    # do not work offline. The count is printed so a jump in it gets noticed.
    local leftovers
    # `|| true`: ZERO leftovers is the GOOD outcome, and it is the one that makes
    # grep exit 1 — i.e. the success case is the failing pipeline under pipefail.
    leftovers=$(grep -oE '(src|href)="\./[^"]+"' "$index" 2>/dev/null | wc -l || true)
    if [[ "$leftovers" -gt 0 ]]; then
        warn "$leftovers relative reference(s) remain — those features need a server."
    fi

    # ── 4. publish ───────────────────────────────────────────────────────────
    # A name we chose, in our own vocabulary (naming policy layer 1): nothing
    # about a file an operator hands out should say MWC.
    local final="$outdir/accio-wallet-${ACC_NET_SHORT}-v${version}.html"
    # Guarded: unguarded, a failed mv left the PREVIOUS build's $final of the
    # same version in place, and every line below then republished, hashed and
    # announced that stale artefact — after `rm -rf "$work"` had destroyed the
    # fresh one. Someone downloads a wallet built before the fix.
    mv -f "$index" "$final" || {
        error "Could not publish the artefact to $final"
        error "Nothing was replaced; $outdir is unchanged."
        return 1
    }
    chmod 644 "$final" || warn "Could not chmod 644 $final"

    # current.html is what nginx serves at /standalone.html. A copy, not a
    # symlink: nginx can be configured with disable_symlinks on, and a download
    # that 403s on some boxes and not others is worse than 10 MB of disk.
    #
    # Written aside then renamed. cp'ing ~10 MB straight over the live file
    # hands a concurrent download a truncated wallet; the rename is atomic.
    cp -f "$final" "$outdir/current.html.new" || {
        error "Could not stage current.html"; return 1; }
    chmod 644 "$outdir/current.html.new" || warn "Could not chmod 644 current.html.new"
    mv -f "$outdir/current.html.new" "$outdir/current.html" || {
        error "Could not publish current.html — /standalone.html still serves the old one."
        rm -f "$outdir/current.html.new"
        return 1
    }
    chmod 755 "$outdir" || warn "Could not chmod 755 $outdir"

    # The record accio_verify_standalone checks the served page against.
    # Written after the page is published, for the reason the site build
    # installs its manifest after the swap: a record written first names a page
    # nobody serves if the publish then fails. A failure here leaves the new page
    # live beside the previous record (or none), which Status refuses until a
    # rebuild: it fails closed.
    local sasum
    sasum=$(sha256sum "$outdir/current.html" | cut -d' ' -f1) && [[ -n "$sasum" ]] || {
        error "/standalone.html is live, but it could not be hashed — Status will refuse it."
        return 1; }
    { printf '%s  current.html\n' "$sasum" > "$outdir/current.html.sha256.tmp" \
        && mv -f "$outdir/current.html.sha256.tmp" "$outdir/current.html.sha256"; } || {
        error "/standalone.html is live, but its hash record could not be written" \
            "— Status will refuse it."
        rm -f -- "$outdir/current.html.sha256.tmp" \
            || warn "Could not remove current.html.sha256.tmp"
        return 1; }

    # Hashed by BASENAME from inside $outdir: `sha256sum "$final"` records the
    # absolute path, so `sha256sum -c` on the operator's machine only verifies
    # if run from / with the same directory layout.
    ( cd "$outdir" && sha256sum "${final##*/}" > "${final##*/}.sha256" ) \
        || warn "Could not write ${final##*/}.sha256"
    rm -rf -- "$work" || warn "Could not remove the work dir $work"

    echo ""
    success "Standalone artefact: $final"
    info "Size: $(du -h "$final" 2>/dev/null | cut -f1)   version: $version"
    info "Served as: https://${domain}/standalone.html  (as a download)"
    echo ""
    echo -e "  ${YELLOW}⚠ It can SEND but it cannot RECEIVE.${RESET}"
    echo -e "  ${DIM}Receiving needs a listening socket; a browser tab has none, and the${RESET}"
    echo -e "  ${DIM}thing that lends it one is this box's gateway. Offline it can still${RESET}"
    echo -e "  ${DIM}build, sign and broadcast payments — that is the whole of it.${RESET}"
    echo ""
    _acb_offbox_hash "$sasum" "$outdir/current.html"
    log "accio_build_standalone: net=$ACC_NETWORK version=$version file=$final"
    return 0
}
