# 052_lib_nginx.sh — Accio (script 052): the web front. Stock nginx vhost,
# Let's Encrypt, the Tor hidden service, and the download route for the
# standalone artefact.
#
# Sourced by 052_grin_accio.sh — inherits its colors, info/warn/error/success,
# pause, log, and the ACC_* variables set by acc_set_network.
#
#   Public entries
#     acn_nginx_menu       the "4) Nginx, SSL & onion" screen
#     acn_deploy_web       domain → HTTP vhost → certbot → SSL vhost (idempotent)
#     acn_onion_enable     mint/keep the onion, open the onion front, rebuild
#     acn_onion_disable    close the onion front (the KEY is kept — see below)
#     acn_status           vhost, cert expiry, onion, headers, front ports
#     acn_remove_web       vhosts + snippets (the built site and cert survive)
#
#   Also called from OUTSIDE this file — treat these as public too:
#     acn_refresh_vhost        rewrite whatever vhosts exist, no prompts.
#                              Called by 052_lib_gateway.sh (acg_nginx_glue)
#                              and by 052_grin_accio.sh (acc_install).
#     acn_write_headers_snippet  the shared header set. Called by both actions
#                              here, and safe to call before anything else.
#
# ─── STOCK nginx, and why that is the whole point ────────────────────────────
# Upstream fronts this wallet with FOUR custom nginx C modules (SOCKS-Proxy,
# Block-Access, Allow-Headers and — undocumented in its own README —
# headers-more). Each is an .so built against the exact installed nginx, so an
# `apt upgrade nginx` breaks `load_module` and nginx then REFUSES TO START AT
# ALL, taking Fidelius, GrinScan, the pool, Drop and the node API down with it.
# The first three are replaced by the Node gateway (052_lib_gateway.sh). The
# fourth is replaced right here, by plain `add_header`.
#
# ⚠ THE ONE TRAP IN DOING THAT — `add_header` IN A CHILD BLOCK DISCARDS EVERY
#   `add_header` INHERITED FROM ITS PARENT. Not "merges with": discards. So a
#   `location` that adds one Cache-Control silently loses Content-Security-
#   Policy, Referrer-Policy and the rest, with no error and nothing visible in
#   the response but their absence. That is how a CSP goes missing from exactly
#   the routes that matter.
#
#   The rule this file follows, without exception:
#     • the shared header set lives in ONE snippet (accio-<net>-headers.conf);
#     • EVERY block that emits any add_header of its own `include`s it first;
#     • blocks that add nothing simply inherit, and are left alone.
#   Grep discipline: if you add an `add_header` anywhere below, the block it
#   lands in must already carry that include, or you have just deleted the
#   site's security headers for that route.
#
#   Two smaller differences from headers-more, both already handled:
#     • `more_set_headers -s 200` is status-filtered; plain add_header applies
#       to a fixed status list, so every header below carries `always`.
#     • `more_clear_headers Server` has NO stock equivalent. `server_tokens off`
#       shortens the value to "nginx" and that is as far as nginx will go.
#
# ─── What is served, and what is proxied ─────────────────────────────────────
#   /                       $ACC_SITE_DIR — prerendered static files, no PHP
#   /standalone.html        the offline artefact, as a DOWNLOAD (see below)
#   /tor/<url>              ┐
#   /listen (WebSocket)     ├ the gateway, via 052_lib_gateway.sh's snippet
#   /wallet/<suffix>/…      ┘
#
# ⚠ THE GATEWAY INCLUDE IS PLACED BY THIS FILE, AND ITS POSITION IS LOAD-BEARING.
#   nginx matches regex locations in the order they appear. The static-asset
#   location below is `location ~* \.(?:js|css|…)$` — unanchored, so it would
#   also match a /tor/ destination path ending in one of those extensions and
#   answer it as a missing file. Putting the gateway include FIRST settles it.
#   (acg_nginx_glue appends the include at the end of the server block when it
#   has to add one itself. Deploying through this file means it never has to.)
#
# ─── The onion: THREE listeners, THREE ports ─────────────────────────────────
# tor does not talk to the gateway. It talks to a SECOND nginx server block —
# the wallet is ~7 MB of WASM and static assets that nginx should serve over the
# onion exactly as it does over TLS — and that block proxies only /tor/, /listen
# and /wallet/ through. So the chain has three hops and needs three ports:
#
#   tor ──→ 127.0.0.1:$ACC_TOR_FRONT_PORT ──→ [nginx onion server block]
#                                                    │
#                                          proxy_pass ▼
#                                        127.0.0.1:$ACC_TOR_PORT ──→ [gateway]
#
# Both fronts arrive at the gateway on 127.0.0.1, so it cannot tell them apart
# by peer address — but it can by `socket.localPort`, and that is the only
# reason a Tor visitor cannot forge X-Forwarded-For and mint a fresh identity
# per request. Never point the hidden service at $ACC_PORT.
#
# ⚠ AND NEVER AT $ACC_TOR_PORT EITHER — THAT IS THE GATEWAY'S OWN SOCKET.
#   Collapsing the front onto it looks like one fewer port and is in fact a
#   bind collision. nginx reloads first and takes the port; the gateway's next
#   restart gets EADDRINUSE and server.js calls process.exit(1), so the whole
#   service dies and the CLEARNET /tor/, /listen and /wallet/ rails go with it
#   — enabling the onion breaks the site that was working. (`nginx -t` cannot
#   see it: it never binds. `systemctl reload` returns 0 either way. Which is
#   why _acn_reload now checks the listener actually appeared.) And even past
#   the race, the onion snippet's proxy_pass would point at the very block that
#   includes it.
#
# ─── Two rules for editing the vhost heredocs below ──────────────────────────
# They are UNQUOTED heredocs, because they interpolate $domain, $ACC_SITE_DIR
# and the rest. That means the shell reads their contents, comments included:
#   1. NO BACKTICKS, not even inside a comment. `foo` is command substitution
#      and the word simply vanishes from the generated config — verified, not
#      theorised: an early draft of this file lost two words from the HSTS
#      comment exactly this way, and a backticked word that happened to name a
#      real command would have injected its OUTPUT into an nginx config.
#      Use "double quotes" for emphasis in here.
#   2. Escape every nginx variable as \$host, \$uri, \$request_uri. An
#      unescaped one expands to empty at generation time, which is not a syntax
#      error — it is a vhost that quietly redirects to https:// with no host.
# The same applies to Content-Disposition: nginx accepts \" inside a quoted
# string, but three levels of backslash through a heredoc is how you end up
# with three arguments where nginx wants one, so the filename is an unquoted
# RFC 6266 token instead.
#
# ⚠ MINTING THE ONION IS NOT ENOUGH — THE SITE MUST BE REBUILT AFTERWARDS.
#   TOR_SERVER_ADDRESS is baked into the built files at build time (it is what
#   the wallet's "Onion Service" address type hands out). An onion that exists
#   but was never built in means the page advertises a CLEARNET host to someone
#   who chose the onion. acn_onion_enable therefore offers the rebuild itself
#   and says so loudly if it is declined. The same is true of HTTPS: the first
#   successful certbot run flips ACCIO_HTTPS=on and the site needs a rebuild.

# ─── Paths ───────────────────────────────────────────────────────────────────
# The clearnet vhost name matches _acg_find_vhost's FIRST candidate on purpose:
# the gateway lib looks for /etc/nginx/sites-available/accio-<net> before it
# tries anything else, so the two libs agree without either importing the other.
_acn_vhost()          { echo "/etc/nginx/sites-available/accio-${ACC_NET_SHORT}"; }
_acn_link()           { echo "/etc/nginx/sites-enabled/accio-${ACC_NET_SHORT}"; }
_acn_onion_vhost()    { echo "/etc/nginx/sites-available/accio-${ACC_NET_SHORT}-onion"; }
_acn_onion_link()     { echo "/etc/nginx/sites-enabled/accio-${ACC_NET_SHORT}-onion"; }
_acn_headers()        { echo "/etc/nginx/snippets/accio-${ACC_NET_SHORT}-headers.conf"; }
# The headers that belong to the TLS front ONLY (HSTS, Onion-Location). A second
# snippet rather than more lines in the first, because the onion front must not
# emit either — and rather than a literal repeated in three blocks, because a
# repeated literal is how the three come to disagree. See the writer below.
_acn_tls_headers()    { echo "/etc/nginx/snippets/accio-${ACC_NET_SHORT}-tls-headers.conf"; }
_acn_gw_snippet()     { echo "/etc/nginx/snippets/accio-${ACC_NET_SHORT}-gateway.conf"; }
_acn_gw_onion_snip()  { echo "/etc/nginx/snippets/accio-${ACC_NET_SHORT}-gateway-onion.conf"; }
_acn_hs_dir()         { echo "/var/lib/tor/grin-accio-${ACC_NET_SHORT}"; }
_acn_torrc_marker()   { echo "# grin-accio-${ACC_NET_SHORT} (script 052)"; }
_acn_standalone_dir() { echo "$ACC_DIR/standalone"; }

# =============================================================================
# HEADERS SNIPPET
# =============================================================================
# Everything upstream sets with more_set_headers, MINUS the three that are
# per-front and therefore belong to the block that includes this file:
#   Cache-Control            static assets want the opposite value
#   Strict-Transport-Security  meaningless on a plain-HTTP onion front
#   Onion-Location           points AT the onion; never emitted BY it
#
# The Content-Security-Policy's reasoning is written ONCE, inside the snippet
# below, so an operator reading the generated file on the box sees it too. Read
# it there before changing a token. What it does not repeat, the source checks
# behind the four added directives: no <object>/<embed> in the tree, both
# <form>s post to themselves, the three blob: URLs are anchor downloads (which
# CSP does not gate), and every Worker is built from a same-origin file path,
# not a blob. The live-browser half of the evidence is in
# docs/reference/script052_security_audit.md.
acn_write_headers_snippet() {
    local f; f="$(_acn_headers)"
    mkdir -p /etc/nginx/snippets || { error "Cannot create /etc/nginx/snippets"; return 1; }
    cat > "$f" << 'HDRS' || { error "Cannot write $f"; return 1; }
# Grin Node Toolkit — Accio (script 052) security headers.
# Generated by scripts/lib/052_lib_nginx.sh. Do not edit by hand; re-run
# "Nginx, SSL & onion → Deploy / update the web front" to regenerate.
#
# ⚠ INCLUDE THIS IN EVERY BLOCK THAT SETS ANY add_header OF ITS OWN.
#   nginx does not merge a location's add_header set with its server's — it
#   REPLACES it. A location that adds one header and forgets this include has
#   silently dropped the Content-Security-Policy for that route.
#
# Cache-Control, Strict-Transport-Security and Onion-Location are deliberately
# NOT here: each differs per block or per front, so each block sets its own.

add_header X-Frame-Options           "SAMEORIGIN"                       always;
add_header X-Content-Type-Options    "nosniff"                          always;
add_header Referrer-Policy           "same-origin"                      always;

# Cross-origin isolation. NOT load-bearing: scripts/common.js only reaches for
# SharedArrayBuffer when crossOriginIsolated is true and defines a fallback, so
# losing these degrades the wallet rather than breaking it.
add_header Cross-Origin-Opener-Policy   "same-origin"                   always;
add_header Cross-Origin-Embedder-Policy "require-corp"                  always;

# Upstream's policy, plus four directives this toolkit adds, minus
# 'unsafe-eval' and 'unsafe-inline'. Every loose-looking directive here is
# required by the page as built, or by the visitor's right to point this wallet
# at their own node. Each was measured on the built site (2026-12-10), not
# judged on how it reads:
#   no 'unsafe-inline'  no page carries an inline <script>, an on*= handler, a
#                   <style> block or a style= attribute, and no script writes
#                   one into markup (colours are set as style properties).
#                   Their code and styles are files under scripts/ and styles/;
#                   index.html checks each asset's loading with one listener
#                   (scripts/loading_check.js). An error page's texts travel in
#                   a <script type="application/json"> block, which is data,
#                   not script.
#   'wasm-unsafe-eval'  the WASM crypto (WebAssembly.instantiate in the four
#                   emscripten wrappers). There is no eval() and no Function()
#                   in the tree, so 'unsafe-eval' is not listed. A browser too
#                   old to know 'wasm-unsafe-eval' (before Chrome 97, Firefox
#                   102, Safari 16) cannot start the wallet.
#   connect-src *   REQUIRED. The visitor chooses their own Grin node URL. It
#                   is also what this policy leaves open: code running in the
#                   page may send what it reads to any host, so the page's
#                   integrity rests on script-src 'self' (only this host's
#                   files run) and on those files.
# The golden harness (web/052_accio/test/golden/run.js) serves this exact
# policy, boots the wallet and signs slates under it, loads every error page
# under it, and fails on any violation: in the page, a web worker, the service
# worker or an error page.
# The four additions cost nothing and close what default-src cannot:
# object-src, base-uri, form-action and frame-ancestors do NOT fall back to
# default-src, so without them they would be unrestricted. base-uri is 'self'
# rather than 'none' because the rendered error pages legitimately carry a
# <base href> pointing at this host (web/052_accio/src/errors/_layout.html).
add_header Content-Security-Policy "default-src 'self'; connect-src *; style-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'" always;

# Everything this wallet legitimately asks for, and nothing else. `camera` is
# the QR scanner; `clipboard-write` is how an address or a slatepack leaves the
# page. `usb` and `bluetooth` are denied: they were the hardware-wallet paths,
# and no hardware wallet code is left in the tree.
add_header Permissions-Policy "camera=(self), clipboard-write=(self), usb=(), bluetooth=(), cross-origin-isolated=(self), screen-wake-lock=(self), fullscreen=(self), autoplay=(), display-capture=(), encrypted-media=(), geolocation=(), gyroscope=(), accelerometer=(), magnetometer=(), microphone=(), midi=(), payment=(), serial=(), hid=(), idle-detection=(), interest-cohort=(), browsing-topics=(), clipboard-read=(), local-fonts=(), otp-credentials=(), picture-in-picture=(), publickey-credentials-get=(), xr-spatial-tracking=()" always;
HDRS
    success "Header snippet: $f"
    return 0
}

# The TLS front's own two headers. Written by _acn_write_ssl_vhost, included by
# every TLS block that sets any add_header of its own — exactly like the shared
# snippet above, and for the same reason.
#
# WHY THESE TWO ARE NOT IN THAT SNIPPET: the onion front includes it, and must
# emit neither. HSTS on a plain-HTTP response is ignored, and Onion-Location
# points AT the onion so the onion may never emit it.
#
# WHY THEY ARE A SNIPPET AND NOT THREE COPIES OF A LITERAL: they were, and the
# `always` HSTS line appeared three times in one heredoc. A max-age changed in
# one of the three is a difference nothing reports — and R4 found the same shape
# had already cost the site Onion-Location on two routes, because those two
# blocks re-included the shared snippet, re-stated HSTS, and simply forgot this.
# One file that every TLS block includes cannot drift out of step with itself.
_acn_write_tls_headers() {
    local onion="$1" f; f="$(_acn_tls_headers)"
    # The onion comes from the config, i.e. from whatever last wrote it. A value
    # that is not a v3 address is left OUT of the header rather than failing the
    # vhost: a quote or a semicolon in it would fail `nginx -t`, and that costs
    # HTTPS for the whole site over a header that only offers a shortcut.
    if [[ -n "$onion" ]] && ! _acn_valid_onion "$onion"; then
        warn "ACCIO_ONION '$onion' is not a v3 onion address — Onion-Location left out."
        onion=""
    fi
    mkdir -p /etc/nginx/snippets || { error "Cannot create /etc/nginx/snippets"; return 1; }
    {
        echo "# Grin Node Toolkit — Accio (script 052) TLS-front headers."
        echo "# Generated by scripts/lib/052_lib_nginx.sh. Do not edit by hand."
        echo "#"
        echo "# ⚠ INCLUDE THIS, AND accio-${ACC_NET_SHORT}-headers.conf, IN EVERY TLS BLOCK"
        echo "#   THAT SETS ANY add_header OF ITS OWN. A location's add_header set"
        echo "#   REPLACES its server's — it does not merge with it."
        echo "#"
        echo "# NOT included by the onion front: HSTS is ignored on a plain-HTTP"
        echo "# response, and Onion-Location points AT the onion."
        echo ""
        # No "includeSubDomains", unlike upstream. Upstream owns its whole apex
        # and every host under it; this toolkit does not — the same box commonly
        # serves api., testapi., scan. and a pool vhost, and an operator who
        # deploys Accio at an apex domain would be forcing HTTPS onto every
        # sibling host that exists now or ever will, from one wallet's vhost.
        # "preload" is left off for the same reason, and because it is close to
        # irreversible.
        echo 'add_header Strict-Transport-Security "max-age=63072000" always;'
        if [[ -n "$onion" ]]; then
            echo ""
            echo "# What makes Tor Browser offer the .onion automatically."
            echo "add_header Onion-Location \"http://${onion}\$request_uri\" always;"
        fi
    } > "$f" || { error "Cannot write $f"; return 1; }
    return 0
}

# =============================================================================
# VHOSTS
# =============================================================================

# The HTTP-only bootstrap. Written FIRST, reloaded, and only then does certbot
# run: an nginx config that names /etc/letsencrypt/live/<domain>/ before the
# cert exists hard-fails `nginx -t`, and a failed `nginx -t` is a box where
# nginx will not start — every other vhost included (CLAUDE.md, LE bootstrap).
_acn_write_http_vhost() {
    local domain="$1" vhost; vhost="$(_acn_vhost)"
    cat > "$vhost" << HTTPCONF || { error "Cannot write $vhost"; return 1; }
# Grin Node Toolkit — Accio [$ACC_NET_LABEL], HTTP bootstrap.
# Generated by scripts/lib/052_lib_nginx.sh. This file is REPLACED by the full
# TLS vhost as soon as certbot has issued a certificate.
server {
    listen 80;
    listen [::]:80;
    server_name $domain;
    server_tokens off;

    # No /.well-known/acme-challenge/ location on purpose. certbot --nginx
    # inserts its own for the duration of a challenge, and a webroot fallback
    # rooted at the site directory would be a trap: every build REPLACES that
    # directory by an atomic rename, so a challenge file written into it can be
    # swapped out from under certbot between the write and the fetch.
    location / { return 301 https://\$host\$request_uri; }
}
HTTPCONF
    ln -sf "$vhost" "$(_acn_link)" || { error "Cannot enable $vhost"; return 1; }
    return 0
}

# The real vhost. Only ever written when the certificate already exists.
_acn_write_ssl_vhost() {
    local domain="$1" onion="$2"
    local vhost gw hdrs tls_hdrs ssl_extra="" standalone_dir listen443
    vhost="$(_acn_vhost)"; gw="$(_acn_gw_snippet)"; hdrs="$(_acn_headers)"
    standalone_dir="$(_acn_standalone_dir)"
    listen443="$(_acn_http2_listen)"

    # HSTS and Onion-Location, in one file the three TLS blocks below include.
    tls_hdrs="$(_acn_tls_headers)"
    _acn_write_tls_headers "$onion" || return 1

    # Include the LE snippets only when they exist — naming a missing include
    # is the same hard `nginx -t` failure as naming a missing cert.
    #
    # ⚠ THE `else` IS NOT OPTIONAL. options-ssl-nginx.conf is where the TLS
    #   floor lives, so a box without it does not fall back to "certbot's
    #   defaults" — it falls back to NGINX's, which on anything before 1.23 is
    #   `ssl_protocols TLSv1 TLSv1.1 TLSv1.2`. That is TLS 1.0 on a wallet page,
    #   arrived at by omission. python3-certbot-nginx normally ships the file,
    #   so this branch is the unlucky path, not the usual one — which is exactly
    #   why it would never have been noticed in testing.
    if [[ -f /etc/letsencrypt/options-ssl-nginx.conf ]]; then
        ssl_extra="    include /etc/letsencrypt/options-ssl-nginx.conf;"
    else
        ssl_extra="    # certbot's options-ssl-nginx.conf is absent on this box, so the TLS
    # floor is set here instead of inherited from nginx's (pre-1.23 that
    # would include TLSv1 and TLSv1.1).
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:AccioSSL:10m;
    ssl_session_timeout 1d;
    ssl_session_tickets off;"
    fi
    if [[ -f /etc/letsencrypt/ssl-dhparams.pem ]]; then
        ssl_extra+=$'\n'"    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;"
    fi

    # The gateway include may legitimately not exist yet (the gateway is
    # installed separately). Referencing a missing include is fatal to nginx, so
    # it is emitted only when the file is there; "Gateway service → nginx glue"
    # writes the snippet and adds the include itself if this ran first.
    local gw_include=""
    if [[ -f "$gw" ]]; then
        gw_include="    include $gw;"
    fi

    cat > "$vhost" << SSLCONF || { error "Cannot write $vhost"; return 1; }
# Grin Node Toolkit — Accio [$ACC_NET_LABEL] — self-custodial Grin web wallet.
# Generated by scripts/lib/052_lib_nginx.sh — re-run "Nginx, SSL & onion" to
# regenerate. STOCK nginx: no load_module, no php-fpm, no custom modules.
#
# Header rule: any block below that sets an add_header of its own MUST include
# BOTH of these first, or it silently drops the site's CSP, its HSTS, or its
# Onion-Location. Two files, both required, no exceptions on this front:
#   $hdrs
#   $tls_hdrs

server {
    listen 80;
    listen [::]:80;
    server_name $domain;
    server_tokens off;

    # No /.well-known/acme-challenge/ location here either, for the reason the
    # HTTP bootstrap gives: a webroot rooted at the site directory is a trap,
    # because every build REPLACES that directory by an atomic rename and a
    # challenge file can be swapped out from under certbot between the write and
    # the fetch. Renewal does not need one — certbot renews with the authenticator
    # recorded at issue time (--nginx), which inserts its own exact-match location
    # for the life of the challenge and takes it out again afterwards.
    location / { return 301 https://\$host\$request_uri; }
}

server {
$listen443
    server_name $domain;
    server_tokens off;

    ssl_certificate     /etc/letsencrypt/live/$domain/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$domain/privkey.pem;
$ssl_extra

    root $ACC_SITE_DIR;
    index index.html;
    charset utf-8;
    autoindex off;

    access_log /var/log/nginx/accio-${ACC_NET_SHORT}-access.log;
    error_log  /var/log/nginx/accio-${ACC_NET_SHORT}-error.log;

    # The wallet holds its own seed; nothing it POSTs to this box is large.
    # The /tor/ location raises this to 10m for itself.
    client_max_body_size 1m;

    include $hdrs;
    include $tls_hdrs;
    add_header Cache-Control "no-store, no-transform" always;

    gzip on;
    gzip_vary on;
    gzip_proxied any;
    gzip_min_length 1000;
    gzip_comp_level 6;
    gzip_types text/plain text/css text/xml application/javascript application/json application/manifest+json application/wasm image/svg+xml font/woff font/woff2;

    error_page 401 /errors/401.html;
    error_page 403 /errors/403.html;
    error_page 404 /errors/404.html;
    error_page 500 /errors/500.html;
    error_page 502 /errors/502.html;
    error_page 503 /errors/503.html;
    error_page 504 /errors/504.html;

    # ⚠ ORDER IS LOAD-BEARING. nginx tries regex locations in source order, and
    # the static-asset regex below is not anchored — it would otherwise match a
    # /tor/ destination path ending in .js and answer it as a missing file.
$gw_include

    # The offline artefact, served as a DOWNLOAD rather than a page. That is not
    # decoration: the file inlines its fonts, WASM and scripts as data: URIs,
    # which this site's own Content-Security-Policy forbids. Rendered here it
    # would half-load and look broken; saved to disk and opened from file:// it
    # works, which is the entire point of it.
    # ⚠ BOTH SNIPPETS, IN EVERY BLOCK BELOW THAT SETS ANY add_header. Neither is
    # optional and neither substitutes for the other: the shared one carries CSP
    # and friends, the TLS one carries HSTS and Onion-Location. S8 caught these
    # two blocks answering with no Strict-Transport-Security; R4 then caught the
    # replacement — a repeated HSTS literal — still missing Onion-Location here.
    # Same trap as the one this whole file warns about, one level further in,
    # twice. An include cannot be half-remembered the way a literal can.
    location = /standalone.html {
        alias $standalone_dir/current.html;
        include $hdrs;
        include $tls_hdrs;
        add_header Cache-Control "no-store, no-transform" always;
        add_header Content-Disposition "attachment; filename=accio-wallet-${ACC_NET_SHORT}.html" always;
        default_type "text/html";
    }

    # ⚠ WITHOUT THIS BLOCK THE WALLET NEVER BOOTS. The service worker lives in
    # /scripts/ but registers for scope "/", and a browser refuses a scope above
    # the script's own folder unless the response says Service-Worker-Allowed.
    # Upstream sent it from PHP at request time; the build publishes static
    # files, so the header has to come from here. Without it the install throws a
    # SecurityError and the page stops on "Failed to install or update the
    # service worker" before any crypto loads (verified in Chromium).
    # An exact match beats the asset regex below, so this block replaces that
    # one for this file and restates BOTH snippets. Its Cache-Control is the
    # opposite of the regex's: the page registers the worker at this fixed URL
    # (no ?v=), so a copy any cache keeps is the old wallet's worker. A browser
    # skips its own HTTP cache for a worker update check, but a shared cache in
    # front of this box (a CDN) does not; no-cache makes every check revalidate.
    location = /scripts/service_worker.js {
        include $hdrs;
        include $tls_hdrs;
        add_header Cache-Control "no-cache, no-transform" always;
        add_header Service-Worker-Allowed "/" always;
    }

    # Files reached at a URL that never changes, so they REVALIDATE instead of
    # taking the immutable rule below (which would match them by extension).
    # robots.txt, favicon.ico and apple-touch-icon.png are asked for by name
    # (crawlers, browsers, iOS), privacy_policy.txt is the policy's address, and
    # every licence is linked from About by its bare path (the attribution
    # table), without the ?<version> the build stamps. Under a two-year immutable
    # lifetime a browser keeps the copy it has after the file changes, and the
    # service worker would cache that stale copy again at every update: it
    # fetches an unversioned file through the browser's HTTP cache. A regex, so
    # it must stay ABOVE that rule: regex locations match in source order.
    location ~ ^/(?:robots\.txt|privacy_policy\.txt|favicon\.ico|apple-touch-icon\.png|.*license\.txt)\$ {
        include $hdrs;
        include $tls_hdrs;
        add_header Cache-Control "no-cache, no-transform" always;
    }

    # Content-addressed by the ?<version> query the build stamps on every
    # reference (site.json "versioned"), so a two-year immutable lifetime is
    # safe: a changed file gets a new URL. The files above are the exceptions.
    #
    # max-age is written into this one header rather than left to an "expires"
    # directive. Both would emit a Cache-Control, and nginx does not merge them
    # — the response would carry the header TWICE, which is legal but is read
    # differently by intermediaries and is not what anyone reviewing this file
    # would expect to see on the wire.
    location ~* \.(?:js|css|json|wasm|png|ico|svg|txt|woff|woff2|vert|frag)\$ {
        include $hdrs;
        include $tls_hdrs;
        add_header Cache-Control "public, max-age=63072000, no-transform, immutable" always;
    }

    # nginx's mime.types has no entry for .webmanifest. No add_header here, so the
    # server block's whole header set is inherited.
    location = /site.webmanifest {
        default_type application/manifest+json;
    }

    # ⚠ try_files belongs HERE, never in the server block. At server level it is
    # inherited by every location that does not define its own — including the
    # proxied gateway ones — and would 404 each of them looking for a file that
    # was never going to exist.
    location / {
        try_files \$uri \$uri/ =404;
    }
}
SSLCONF
    ln -sf "$vhost" "$(_acn_link)" || { error "Cannot enable $vhost"; return 1; }
    return 0
}

# The onion front: same document root, its own local port, no TLS, no HSTS, no
# Onion-Location. Bound to 127.0.0.1 — tor is the only thing that may reach it.
#
# It listens on $ACC_TOR_FRONT_PORT and proxies to $ACC_TOR_PORT. Those are two
# different numbers on purpose; the file header says what happens when they are
# not. The caller is expected to have warned if $gw_onion is missing.
_acn_write_onion_vhost() {
    local vhost hdrs gw_onion standalone_dir
    vhost="$(_acn_onion_vhost)"; hdrs="$(_acn_headers)"
    gw_onion="$(_acn_gw_onion_snip)"; standalone_dir="$(_acn_standalone_dir)"

    local gw_include=""
    if [[ -f "$gw_onion" ]]; then
        gw_include="    include $gw_onion;"
    fi

    cat > "$vhost" << ONIONCONF || { error "Cannot write $vhost"; return 1; }
# Grin Node Toolkit — Accio [$ACC_NET_LABEL] — Tor hidden service front.
# Generated by scripts/lib/052_lib_nginx.sh.
#
# tor forwards the hidden service's port 80 to 127.0.0.1:$ACC_TOR_FRONT_PORT,
# and THIS block answers it. It then proxies the three gateway routes on to
# 127.0.0.1:$ACC_TOR_PORT, which is the gateway's second listener — a different
# process on a different port, not this one.
#
# The gateway having its own port per front is a security control: it classifies
# a request by socket.localPort, which is the only reason a Tor visitor cannot
# forge X-Forwarded-For and mint a fresh identity per request. Never point the
# hidden service at $ACC_PORT, and never at $ACC_TOR_PORT either — that is the
# gateway's socket, and two processes cannot bind it.
#
# No Strict-Transport-Security (the onion is plain HTTP by design — Tor already
# authenticates and encrypts the connection, and an HSTS header on a non-HTTPS
# response is ignored anyway) and no Onion-Location (this IS the onion). That is
# the whole reason those two live in their own snippet, which this never includes.
server {
    listen 127.0.0.1:$ACC_TOR_FRONT_PORT;
    server_name _;
    server_tokens off;

    root $ACC_SITE_DIR;
    index index.html;
    charset utf-8;
    autoindex off;

    access_log /var/log/nginx/accio-${ACC_NET_SHORT}-onion-access.log;
    error_log  /var/log/nginx/accio-${ACC_NET_SHORT}-onion-error.log;

    client_max_body_size 1m;

    include $hdrs;
    add_header Cache-Control "no-store, no-transform" always;

    gzip on;
    gzip_vary on;
    gzip_proxied any;
    gzip_min_length 1000;
    gzip_comp_level 6;
    gzip_types text/plain text/css text/xml application/javascript application/json application/manifest+json application/wasm image/svg+xml font/woff font/woff2;

    error_page 401 /errors/401.html;
    error_page 403 /errors/403.html;
    error_page 404 /errors/404.html;
    error_page 500 /errors/500.html;
    error_page 502 /errors/502.html;
    error_page 503 /errors/503.html;
    error_page 504 /errors/504.html;

    # Same ordering rule as the clearnet vhost: gateway first.
$gw_include

    location = /standalone.html {
        alias $standalone_dir/current.html;
        include $hdrs;
        add_header Cache-Control "no-store, no-transform" always;
        add_header Content-Disposition "attachment; filename=accio-wallet-${ACC_NET_SHORT}.html" always;
        default_type "text/html";
    }

    # Same reason as the clearnet vhost: without it the wallet never boots.
    location = /scripts/service_worker.js {
        include $hdrs;
        add_header Cache-Control "no-cache, no-transform" always;
        add_header Service-Worker-Allowed "/" always;
    }

    # Same as the clearnet vhost: fixed URLs revalidate, and stay above the
    # immutable rule.
    location ~ ^/(?:robots\.txt|privacy_policy\.txt|favicon\.ico|apple-touch-icon\.png|.*license\.txt)\$ {
        include $hdrs;
        add_header Cache-Control "no-cache, no-transform" always;
    }

    location ~* \.(?:js|css|json|wasm|png|ico|svg|txt|woff|woff2|vert|frag)\$ {
        include $hdrs;
        add_header Cache-Control "public, max-age=63072000, no-transform, immutable" always;
    }

    # Same as the clearnet vhost.
    location = /site.webmanifest {
        default_type application/manifest+json;
    }

    location / {
        try_files \$uri \$uri/ =404;
    }
}
ONIONCONF
    ln -sf "$vhost" "$(_acn_onion_link)" || { error "Cannot enable $vhost"; return 1; }
    return 0
}

# =============================================================================
# HELPERS
# =============================================================================

# Ask tor to re-read torrc, and only fall back to a restart if it will not.
#
# ⚠ THIS BOX IS NOT TOR'S ONLY TENANT. Script 04 publishes the node's onion,
#   Fidelius has one, the Transporter has one, and the pool's payouts ride
#   outbound SOCKS circuits through the same daemon. `systemctl restart tor`
#   drops all of that for a torrc change that belongs to Accio alone. tor adds
#   and removes hidden services on SIGHUP, so the restart is a fallback, not
#   the method. Scripts 01, 04 and 08del already do it this way.
#
# `tor@default` first, then `tor`: on Debian `tor.service` is a oneshot wrapper
# (ExecStart=/bin/true) and acting on it does nothing to the running instance,
# while on RHEL `tor.service` IS the instance and `tor@default` does not exist.
#
# ⚠ NEVER RESTART ON AN INVALID torrc. Both distros' units run
#   `tor --verify-config` before a reload AND before a start. A torrc that fails
#   it refuses the reload, the restart fallback then stops tor and fails the
#   same check on the way back up, and every onion on the box stays DOWN. The
#   torrc may be broken by any product, not only this one, so check first and
#   leave the running tor alone if the file is bad.
_acn_tor_reload() {
    if ! _acn_tor_verify; then
        error "/etc/tor/torrc fails tor --verify-config — tor NOT reloaded or restarted."
        echo -e "  ${DIM}A restart now would fail the same check and leave tor stopped for${RESET}"
        echo -e "  ${DIM}every onion on this box. The running tor keeps its old config.${RESET}"
        echo -e "  ${DIM}See why: tor --verify-config -f /etc/tor/torrc${RESET}"
        return 1
    fi
    systemctl reload  tor@default 2>/dev/null && return 0
    systemctl reload  tor         2>/dev/null && return 0
    warn "tor would not reload — falling back to a restart (other onions on this"
    warn "box will blink: the node API's, Fidelius's, the Transporter's)."
    systemctl restart tor@default 2>/dev/null && return 0
    systemctl restart tor         2>/dev/null && return 0
    return 1
}

# The same check the units run, with the same defaults file: Debian's
# tor-service-defaults-torrc sets User and DataDirectory, and without it a valid
# torrc can fail here, or an invalid one pass. No tor binary means there is no
# tor to take down, so that case passes.
_acn_tor_verify() {
    command -v tor &>/dev/null || return 0
    [[ -f /etc/tor/torrc ]] || return 0
    local -a args=()
    local d
    for d in /usr/share/tor/tor-service-defaults-torrc /usr/share/tor/defaults-torrc; do
        if [[ -f "$d" ]]; then args=(--defaults-torrc "$d"); break; fi
    done
    tor "${args[@]+"${args[@]}"}" -f /etc/tor/torrc --RunAsDaemon 0 --verify-config >/dev/null 2>&1
}

_acn_load_shared() {
    local helper="$SCRIPT_DIR/lib/nginx_shared_helpers.sh"
    if [[ ! -f "$helper" ]]; then
        error "Missing $helper"
        return 1
    fi
    # shellcheck disable=SC1090
    source "$helper"
}

# _acn_reload [expected_listen_addr ...]
#
# ⚠ A CLEAN `nginx -t` AND A ZERO-EXIT RELOAD DO NOT MEAN THE CONFIG IS LIVE.
#   `nginx -t` parses; it never opens a socket, so it cannot see a `listen` on
#   an address something else already holds. `systemctl reload` signals the
#   master and returns 0 immediately, long before the master tries to bind. A
#   vhost that cannot claim its port therefore reports "nginx reloaded." and
#   serves nothing — which is how R4's port collision would have looked on
#   screen: entirely successful. So every caller that adds a `listen` passes the
#   address here and we go and look.
#
# A failed check is a WARNING, not an error return: the reload itself did
# succeed, the rest of the config is live, and there is nothing to roll back.
# What the operator needs is the port number and where to look.
_acn_reload() {
    if ! nginx -t 2>/dev/null; then
        error "nginx -t FAILED — not reloading:"
        nginx -t 2>&1 | sed 's/^/    /' || true
        return 1
    fi
    if ! systemctl reload nginx 2>/dev/null; then
        warn "nginx -t passed but reload failed — systemctl status nginx"
        return 1
    fi
    success "nginx reloaded."

    local addr missing=""
    for addr in "$@"; do
        [[ -n "$addr" ]] || continue
        command -v ss &>/dev/null || break
        # The master binds during the reload, not before it returns. One short
        # settle beats a false alarm on a busy box.
        local i=0
        while (( i < 5 )); do
            if ss -ltn 2>/dev/null | grep -qF "$addr "; then break; fi
            sleep 1; i=$(( i + 1 ))
        done
        if (( i >= 5 )); then missing="$missing $addr"; fi
    done

    if [[ -n "$missing" ]]; then
        missing="${missing# }"
        warn "nginx reloaded, but is NOT listening on: $missing"
        warn "Almost always a port already held by another process. Check with:"
        echo -e "  ${DIM}ss -ltnp | grep -E '${missing// /|}'${RESET}"
        echo -e "  ${DIM}journalctl -u nginx -n 20   (look for 'Address already in use')${RESET}"
        return 0
    fi
    return 0
}

# nginx runs as www-data/nginx and must be able to traverse /opt/grin/accio-<net>
# to reach site/. Only the site tree and that one directory are opened up:
# gateway.json is 640 root:grinaccio and gateway-state is 700, and both keep
# their own modes because `chmod` here is targeted, never recursive from $ACC_DIR.
_acn_fix_site_perms() {
    [[ -d "$ACC_SITE_DIR" ]] || return 0
    # Traverse on the parent too: a 077 umask leaves /opt/grin itself 700.
    chmod a+x "$(dirname "$ACC_DIR")" 2>/dev/null || true
    chmod 755 "$ACC_DIR" 2>/dev/null || true
    chmod -R a+rX "$ACC_SITE_DIR" 2>/dev/null || true
    if [[ -d "$(_acn_standalone_dir)" ]]; then
        chmod 755 "$(_acn_standalone_dir)" 2>/dev/null || true
        chmod -R a+rX "$(_acn_standalone_dir)" 2>/dev/null || true
    fi
    return 0
}

# HTTP/2, spelled the way THIS box's nginx understands it.
#
# nginx 1.25.1 deprecated `listen … http2` in favour of a separate `http2 on;`
# directive. Neither spelling is universal: `http2 on;` is an "unknown
# directive" on Debian 12's 1.22, and the old form warns (but works) on 1.25+.
# Guessing either way costs a failed `nginx -t` — which on this box does not
# mean "Accio is misconfigured", it means nginx does not start and every other
# vhost goes with it. So ask the binary.
#
# `|| true` on the substitution, not decoration: the entry script runs under
# `set -o pipefail`, so with nginx absent this pipeline exits 127 and the bare
# assignment `v=$(…)` would take the script down. Every caller today happens to
# sit inside an `|| true` chain that suppresses errexit, which is luck rather
# than a guarantee (see CLAUDE.md on libs running without errexit).
_acn_http2_listen() {
    local v major minor patch
    v=$( { nginx -v 2>&1 || true; } | sed -n 's|.*nginx/\([0-9.]*\).*|\1|p' ) || true
    IFS=. read -r major minor patch <<< "${v:-0.0.0}"
    major=${major:-0}; minor=${minor:-0}; patch=${patch:-0}
    if (( major > 1 )) || (( major == 1 && minor > 25 )) \
       || (( major == 1 && minor == 25 && patch >= 1 )); then
        printf '    listen 443 ssl;\n    listen [::]:443 ssl;\n    http2 on;\n'
    else
        printf '    listen 443 ssl http2;\n    listen [::]:443 ssl http2;\n'
    fi
}

# Where else this domain is already claimed: every loaded nginx file whose
# server_name lists it (other than this network's own vhost), and the OTHER
# network's Accio config. Prints one line per claim; prints nothing when free.
#
# ⚠ nginx DOES NOT REFUSE A DUPLICATE server_name. It logs "conflicting server
#   name … ignored" and answers every request with whichever block it loaded
#   first, so the testnet wallet can silently serve on the mainnet hostname (or
#   Fidelius's, or the pool's), with real GRIN on one side of the mix-up.
#   `nginx -t` passes. Nothing on screen says so. Hence the check before deploy.
# Exact names only: a wildcard such as *.example.com loses to an exact name in
# nginx's own matching, so it cannot capture this vhost's traffic.
_acn_domain_claims() {
    local domain="${1,,}" own other_short other_conf other_domain f
    own="$(basename "$(_acn_link)")"
    local -a files=()
    for f in /etc/nginx/sites-enabled/* /etc/nginx/conf.d/*.conf; do
        [[ -f "$f" ]] || continue
        [[ "$(basename "$f")" == "$own" ]] && continue
        files+=( "$f" )
    done
    if (( ${#files[@]} > 0 )); then
        awk -v d="$domain" '
            $1 == "server_name" {
                for (i = 2; i <= NF; i++) {
                    t = tolower($i); sub(/;$/, "", t)
                    if (t == d) { print "nginx: " FILENAME; break }
                }
            }
        ' "${files[@]}" 2>/dev/null | sort -u
    fi

    if [[ "$ACC_NET_SHORT" == "main" ]]; then other_short="test"; else other_short="main"; fi
    other_conf="/opt/grin/accio-${other_short}/grin_accio.conf"
    if [[ -f "$other_conf" ]]; then
        other_domain=$(grep -E '^ACCIO_DOMAIN=' "$other_conf" 2>/dev/null | tail -1 | cut -d= -f2-) || other_domain=""
        if [[ -n "$other_domain" && "${other_domain,,}" == "$domain" ]]; then
            echo "Accio ${other_short}net: $other_conf"
        fi
    fi
    return 0
}

# A v3 onion: 56 base32 characters and ".onion". v2 (16 characters) was retired
# by tor in 0.4.6, and nothing on this box can mint one.
_acn_valid_onion() {
    [[ "$1" =~ ^[a-z2-7]{56}\.onion$ ]]
}

# A cert can exist from an earlier run, from another product, or not at all.
_acn_cert_exists() {
    [[ -f "/etc/letsencrypt/live/$1/fullchain.pem" ]]
}

_acn_cert_expiry() {
    local domain="$1" pem="/etc/letsencrypt/live/$1/fullchain.pem"
    [[ -f "$pem" ]] || return 1
    openssl x509 -enddate -noout -in "$pem" 2>/dev/null | cut -d= -f2
}

# The rebuild that HTTPS and the onion both require. Offered, never silent: the
# built tree is what carries HTTPS_SERVER_ADDRESS and TOR_SERVER_ADDRESS, and a
# site built before either existed advertises the wrong one forever.
_acn_offer_rebuild() {
    local why="$1"
    echo ""
    echo -e "  ${YELLOW}The built site is now out of date: $why${RESET}"
    echo -e "  ${DIM}Those values are baked in at BUILD time, not read at runtime.${RESET}"
    echo -ne "  Rebuild the site now? [Y/n]: "
    local yn; read -r yn || true
    if [[ "${yn,,}" == "n" ]]; then
        warn "Not rebuilt — the live site still advertises the OLD values."
        warn "Run \"2) Rebuild site\" before telling anyone the address."
        return 0
    fi
    if ! declare -F accio_build >/dev/null 2>&1; then
        local lib="$SCRIPT_DIR/lib/052_lib_build.sh"
        if [[ ! -f "$lib" ]]; then
            error "Missing $lib — rebuild by hand with \"2) Rebuild site\"."
            return 0
        fi
        # shellcheck disable=SC1090
        source "$lib" || {
            error "Could not load $lib — rebuild by hand with \"2) Rebuild site\"."
            return 0
        }
    fi
    _acc_ensure_node "$ACB_NODE_MIN_MAJOR" || {
        warn "Not rebuilt — the build needs Node.js. Run \"2) Rebuild site\" once it is installed."
        return 0
    }
    local domain; domain="$(_acc_conf_get ACCIO_DOMAIN "")"
    if accio_build "$ACC_NETWORK" "$domain" "$ACC_SITE_DIR"; then
        _acn_fix_site_perms
        success "Site rebuilt."
        _acc_refresh_standalone || true
    else
        error "Rebuild failed — the previous site is still live and untouched."
    fi
    return 0
}

# Is nginx's config accepted with this vhost disabled? `nginx -t` reads every file
# on the box, so a failure may belong to another product. Returns 0 when the config
# is fine without $1 (the fault is in our file), 1 when it fails either way. The
# link is put back in both cases.
_acn_fault_is_ours() {
    local link="$1" target rc=0
    target="$(readlink "$link" 2>/dev/null)" || return 0
    rm -f "$link" || return 0
    nginx -t &>/dev/null || rc=1
    ln -sf "$target" "$link" || error "Could not enable $target again. Run: ln -s $target $link"
    return "$rc"
}

# Write the TLS vhost and load it. If either step fails, returns 1 with a config
# nginx accepts back on disk: the TLS vhost that was there before, when it was
# for this domain and still loads, otherwise the HTTP bootstrap. When the config
# is accepted and only the reload fails, or when another file on the box is the
# broken one, replacing ours cures nothing: the working vhost stays.
#
# ⚠ A FAILED `nginx -t` LEAVES THE RUNNING CONFIG ALONE BUT NOT THE FILE. Left
#   on disk, the broken vhost fails the next reload by any other product, or the
#   next boot, and nginx stops for the whole box. So a known-good file replaces
#   it. The bootstrap is the last resort because it only redirects to https://,
#   which nothing answers once the TLS block is gone: the site is down. Only then
#   does ACCIO_HTTPS go off, the key the install summary and the next build read.
_acn_apply_ssl_vhost() {
    local domain="$1" onion="$2" vhost prev=""
    vhost="$(_acn_vhost)"
    # Kept outside /etc/nginx: a copy beside loaded config can be loaded too.
    if grep -qE '^[[:space:]]*listen 443 ssl' "$vhost" 2>/dev/null \
       && grep -qF "server_name $domain;" "$vhost" 2>/dev/null; then
        prev=$(mktemp) && cat "$vhost" > "$prev" || { rm -f "$prev"; prev=""; }
    fi
    if _acn_write_ssl_vhost "$domain" "$onion" && _acn_reload; then
        if [[ -n "$prev" ]]; then rm -f "$prev"; fi
        return 0
    fi
    if nginx -t &>/dev/null; then
        if [[ -n "$prev" ]]; then rm -f "$prev"; fi
        error "The new vhost is valid, but nginx did not reload. It takes effect once"
        error "nginx runs again: systemctl status nginx"
        return 1
    fi
    if [[ -n "$prev" ]]; then
        error "The new TLS vhost failed to load. Putting the previous one back."
        if cat "$prev" > "$vhost"; then
            rm -f "$prev"
            if _acn_reload; then
                warn "https://$domain still answers, with its previous config."
                return 1
            fi
            if ! _acn_fault_is_ours "$(_acn_link)"; then
                error "Another nginx file on this box is broken (see above), not Accio's."
                error "Nothing of Accio was changed. Fix that file, then re-run this."
                return 1
            fi
        fi
        rm -f "$prev"
    fi
    error "The TLS vhost failed to load. Writing the HTTP bootstrap instead:"
    error "https://$domain is DOWN until the cause is fixed and this is re-run."
    if ! { _acn_write_http_vhost "$domain" && _acn_reload; }; then
        error "The bootstrap did not load either. Fix $(_acn_vhost) by hand, or"
        error "remove it, before nginx is next reloaded or the box rebooted."
    fi
    _acc_conf_set ACCIO_HTTPS off || true
    return 1
}

# After a domain change whose certificate did not arrive: the vhost now names the new
# domain only. Say so, and how to go back. $1 the old domain, $2 the new one.
_acn_say_old_site() {
    if [[ -n "$1" && "$1" != "$2" ]]; then
        warn "https://$1 no longer answers: this site has one domain at a time."
        warn "To go back, re-run this and enter $1 (its certificate is kept)."
    fi
    return 0
}

# Write the onion front and load it, checking that nginx really holds its port
# (see _acn_reload). Returns 1, with the onion vhost removed, if either step
# fails, for the same reason as above: a broken file on disk stops nginx at the
# next reload. Nothing else includes that file, so removing it cannot dangle.
_acn_apply_onion_vhost() {
    if _acn_write_onion_vhost && _acn_reload "127.0.0.1:$ACC_TOR_FRONT_PORT"; then
        return 0
    fi
    if nginx -t &>/dev/null || ! _acn_fault_is_ours "$(_acn_onion_link)"; then
        error "The onion vhost is kept: the fault is not in it. Once nginx reloads"
        error "cleanly (see above), re-run this."
        return 1
    fi
    error "The onion vhost failed to load. Removing it: the onion front is CLOSED"
    error "until \"Tor hidden service\" is re-run with the error above fixed."
    rm -f "$(_acn_onion_link)" "$(_acn_onion_vhost)" \
        || error "Could not remove $(_acn_onion_vhost). Remove it by hand."
    _acn_reload || true
    return 1
}

# _acn_gateway_sync key=value ...
#
# Write domain, onion or tor_port into gateway.json and restart a running gateway
# if that changed anything. The gateway builds its Origin allowlist from domain
# and onion at startup, so a name recorded only in $ACC_CONF leaves every request
# from that origin answered 403: the page loads and can neither send nor receive.
# Returns 0 with nothing to do when the gateway is not installed (its installer
# reads the same values from $ACC_CONF), 1 when the file could not be updated.
_acn_gateway_sync() {
    local conf_json="$ACC_DIR/gateway.json" out
    [[ -f "$conf_json" ]] || return 0
    command -v node &>/dev/null || { warn "node not found — $conf_json was not updated ($*)."; return 1; }
    out=$(node -e '
        const fs = require("node:fs");
        const [file, ...pairs] = process.argv.slice(1);
        const d = JSON.parse(fs.readFileSync(file, "utf8"));
        let changed = false;
        for (const p of pairs) {
            const i = p.indexOf("="), k = p.slice(0, i), raw = p.slice(i + 1);
            const v = k === "tor_port" ? Number(raw) : raw;
            if (d[k] !== v) { d[k] = v; changed = true; }
        }
        if (changed) fs.writeFileSync(file, JSON.stringify(d, null, 2) + "\n");
        console.log(changed ? "changed" : "same");
    ' "$conf_json" "$@" 2>/dev/null) || {
        warn "Could not update $conf_json ($*). Run \"3) Gateway service → Install / update\"."
        return 1
    }
    if [[ "$out" == "changed" ]] && systemctl is-active --quiet "$ACC_SERVICE" 2>/dev/null; then
        if systemctl restart "$ACC_SERVICE" 2>/dev/null; then
            success "Gateway restarted with: $*"
        else
            warn "Gateway restart failed — journalctl -u $ACC_SERVICE -n 40"
            return 1
        fi
    fi
    return 0
}

# Forget the onion everywhere this product records it: ACCIO_ONION, which the
# TLS vhost turns into Onion-Location and the build bakes in, and the gateway's
# onion listener and allowed Origin (tor_port and onion in gateway.json). Used when the hidden service is
# closed. ACCIO_ONION left set would make the NEXT deploy advertise the closed
# onion and send every Tor Browser visitor to an address that does not answer.
# The KEY in $(_acn_hs_dir) is not touched.
_acn_onion_forget() {
    _acc_conf_set ACCIO_ONION "" || warn "Could not clear ACCIO_ONION in $ACC_CONF."
    _acn_gateway_sync tor_port=0 onion= || true
    return 0
}

# One key from the built site's BUILD_INFO (empty if the key is absent).
# Returns 1 when there is no BUILD_INFO at all: every build writes one, so that
# means the site has never been built here.
_acn_build_info() {
    local f="${ACC_SITE_DIR}.BUILD_INFO" v
    [[ -f "$f" ]] || return 1
    v=$(grep -E "^$1=" "$f" 2>/dev/null | tail -1 | cut -d= -f2-) || v=""
    echo "$v"
}

# Rewrite whichever vhosts already exist, from the current config, and reload.
# No prompts, no certbot, no install — safe to call after anything that changes
# what the vhost should contain.
#
# ⚠ THIS IS WHAT KEEPS THE GATEWAY INCLUDE IN THE RIGHT PLACE. The include is
#   only written by _acn_write_ssl_vhost when the snippet file already exists,
#   and on a first deploy it does not: the gateway is installed after the web
#   front. acg_nginx_glue then appends the include at the END of the server
#   block — after the static-asset regex location, which is the one ordering
#   this file says must not happen. Calling this afterwards regenerates the
#   vhost wholesale, so the appended copy disappears and the properly placed
#   one takes over. Returns 0 when there was nothing to do.
acn_refresh_vhost() {
    local domain onion did=0 rc=0
    domain="$(_acc_conf_get ACCIO_DOMAIN "")"
    onion="$(_acc_conf_get ACCIO_ONION "")"

    # Each vhost is applied, and on failure rolled back, on its own, so a fault
    # in one cannot cost the other its working config.
    if [[ -n "$domain" ]] && _acn_cert_exists "$domain" && [[ -f "$(_acn_vhost)" ]]; then
        did=1
        _acn_apply_ssl_vhost "$domain" "$onion" || rc=1
    fi
    if [[ -f "$(_acn_onion_vhost)" ]]; then
        did=1
        _acn_apply_onion_vhost || rc=1
    fi
    if [[ "$did" -eq 0 ]]; then return 0; fi

    if [[ "$rc" -eq 0 ]]; then
        success "Vhosts refreshed — gateway routes are ahead of the static ones."
    fi
    return "$rc"
}

# Rocky/Alma only, a no-op elsewhere: firewalld closes 80/443 by default, which
# fails certbot and every visitor, and an enforcing SELinux stops nginx from
# connecting to the gateway (502 on /tor/, /listen and /wallet/) and from binding
# the onion port. 80/443 are opened, as Script 02 does. The SELinux settings are
# box-wide policy, so they are printed for the operator and not applied.
_acn_rhel_network_check() {
    if command -v firewall-cmd &>/dev/null && firewall-cmd --state &>/dev/null; then
        if ! firewall-cmd --query-service=http &>/dev/null \
            || ! firewall-cmd --query-service=https &>/dev/null; then
            if firewall-cmd --permanent --add-service=http --add-service=https &>/dev/null \
                && firewall-cmd --reload &>/dev/null; then
                success "firewalld: opened HTTP/HTTPS (80/443)."
            else
                warn "firewalld: could not open 80/443 — certbot will fail until they are open."
            fi
        fi
    fi
    if command -v getenforce &>/dev/null && [[ "$(getenforce 2>/dev/null)" == "Enforcing" ]]; then
        if [[ "$(getsebool httpd_can_network_connect 2>/dev/null)" != *"--> on" ]]; then
            warn "SELinux is enforcing and nginx may not connect to the gateway. Run once:"
            echo -e "  ${CYAN}setsebool -P httpd_can_network_connect on${RESET}"
        fi
        warn "SELinux: before enabling the onion (package policycoreutils-python-utils):"
        echo -e "  ${CYAN}semanage port -a -t http_port_t -p tcp $ACC_TOR_FRONT_PORT${RESET}"
        echo ""
    fi
    return 0
}

# =============================================================================
# 1) DEPLOY / UPDATE THE WEB FRONT
# =============================================================================
acn_deploy_web() {
    clear
    echo -e "\n${BOLD}${CYAN}── Accio [$ACC_NET_LABEL] — web front ──${RESET}\n"
    echo -e "  ${DIM}Stock nginx: static files plus three proxied routes. No custom${RESET}"
    echo -e "  ${DIM}modules, no php-fpm, no version hold — an nginx upgrade on this${RESET}"
    echo -e "  ${DIM}box can never stop nginx from starting on Accio's account.${RESET}\n"

    if [[ "$ACC_NETWORK" == "mainnet" ]]; then
        echo -e "  ${YELLOW}⚠ MAINNET — real GRIN.${RESET}"
        echo -e "  ${DIM}Start with amounts you can afford to lose, and watch both rails:${RESET}"
        echo -e "  ${DIM}a send out through /tor/ AND a payment in through /listen.${RESET}"
        echo -e "  ${DIM}Custody is still zero — no seed exists on this box either way —${RESET}"
        echo -e "  ${DIM}but a broken inbound rail loses a stranger's real payment.${RESET}"
        echo ""
        echo -ne "  Continue? [y/N]: "
        local go; read -r go || true
        if [[ "${go,,}" != "y" ]]; then info "Cancelled."; pause; return 0; fi
        echo ""
    fi

    _acn_load_shared || { pause; return 0; }

    # ── domain ───────────────────────────────────────────────────────────────
    local cur domain
    cur="$(_acc_conf_get ACCIO_DOMAIN "")"
    echo -e "  ${DIM}Example: wallet.grin.money  (testnet: testwallet.grin.money)${RESET}"
    echo -ne "  Domain${cur:+ [current: $cur]} (q = cancel): "
    read -r domain || true
    domain="${domain// /}"
    if [[ "${domain,,}" == "q" ]]; then info "Cancelled."; pause; return 0; fi
    # Lowercase, as a browser sends it: the gateway compares the Origin exactly.
    domain="${domain:-$cur}"; domain="${domain,,}"
    if [[ "$domain" != *.* ]] || ! nginx_validate_domain "$domain"; then
        error "Not a usable domain name."
        pause; return 0
    fi
    # Refused, not warned: see _acn_domain_claims for why nginx would accept it.
    local claims; claims="$(_acn_domain_claims "$domain")"
    if [[ -n "$claims" ]]; then
        error "$domain is already claimed elsewhere — nginx would serve only one of the two:"
        echo -e "${DIM}$(sed 's/^/    /' <<< "$claims")${RESET}"
        echo -e "  ${DIM}Use a different name for this network, or free that one first.${RESET}"
        pause; return 0
    fi
    if [[ "$domain" != "$cur" && -n "$cur" ]]; then
        warn "Domain changed: $cur → $domain"
        echo -e "  ${DIM}The site must be rebuilt afterwards — the old name is baked into${RESET}"
        echo -e "  ${DIM}canonical URLs, hreflang and the web manifest.${RESET}"
    fi
    _acc_conf_set ACCIO_DOMAIN "$domain"
    _acc_conf_set ACCIO_NETWORK "$ACC_NETWORK"
    _acc_conf_set ACCIO_NODE_URL   "$(_acc_conf_get ACCIO_NODE_URL "$ACC_NODE_URL")"
    _acc_conf_set ACCIO_GATEWAY_PORT "$(_acc_conf_get ACCIO_GATEWAY_PORT "$ACC_PORT")"
    _acc_conf_set ACCIO_TOR_PORT     "$(_acc_conf_get ACCIO_TOR_PORT "$ACC_TOR_PORT")"
    _acc_conf_set ACCIO_TOR_FRONT_PORT "$(_acc_conf_get ACCIO_TOR_FRONT_PORT "$ACC_TOR_FRONT_PORT")"

    if [[ ! -s "$ACC_SITE_DIR/index.html" ]]; then
        warn "No built site at $ACC_SITE_DIR yet."
        echo -e "  ${DIM}The vhost is written anyway; run \"2) Rebuild site\" and the${RESET}"
        echo -e "  ${DIM}files appear underneath it. Nothing here depends on build order.${RESET}"
        echo ""
    fi

    nginx_install_with_certbot || { pause; return 0; }
    _acn_rhel_network_check
    acn_write_headers_snippet || { pause; return 0; }

    mkdir -p "$ACC_SITE_DIR" || { error "Cannot create $ACC_SITE_DIR"; pause; return 0; }
    _acn_fix_site_perms

    # ── certificate ──────────────────────────────────────────────────────────
    # The HTTP-only bootstrap is written ONLY when there is no certificate yet.
    # Writing it unconditionally would be tidier to read and worse to run: this
    # action is re-run to pick up a new onion, a moved gateway or a header
    # change, and on every one of those the bootstrap vhost — which has no
    # `listen 443` at all — would take HTTPS down between the two reloads. On a
    # live wallet that is a real outage for the sake of a step that has nothing
    # left to do, now that no ACME webroot location is written (see the vhost).
    local had_cert=0
    if _acn_cert_exists "$domain"; then
        had_cert=1
        success "Certificate already present for $domain (expires $(_acn_cert_expiry "$domain"))."
        info "Keeping the current vhost live until the new one passes nginx -t."
    else
        if ! { _acn_write_http_vhost "$domain" && _acn_reload; }; then
            error "The HTTP bootstrap vhost did not load — stopping before certbot."
            pause; return 0
        fi
        success "HTTP vhost live: $(_acn_vhost)"
        # True until the TLS vhost loads: the summary and the next build read it.
        _acc_conf_set ACCIO_HTTPS off || true

        local email; email="$(_acc_conf_get ACCIO_LE_EMAIL "")"
        echo ""
        echo -ne "  Let's Encrypt email${email:+ [current: $email]}: "
        local em; read -r em || true
        email="${em:-$email}"
        if [[ -z "$email" ]]; then
            error "certbot needs an email address. No certificate was requested."
            _acn_say_old_site "$cur" "$domain"
            pause; return 0
        fi
        _acc_conf_set ACCIO_LE_EMAIL "$email"

        # --no-redirect: we write our own 301 in the vhost below, and letting
        # certbot rewrite this file would fight the next deploy.
        if ! certbot --nginx -d "$domain" --non-interactive --agree-tos -m "$email" --no-redirect; then
            error "certbot failed. Only the plain-HTTP vhost for $domain is live."
            _acn_say_old_site "$cur" "$domain"
            echo -e "  ${DIM}Check: DNS for $domain points at this box, and port 80 is open.${RESET}"
            echo -e "  ${DIM}Cloudflare? Set the record to 'DNS only' (grey cloud) and retry.${RESET}"
            pause; return 0
        fi
        success "Certificate issued for $domain."
    fi

    # ── the real vhost ───────────────────────────────────────────────────────
    local onion; onion="$(_acc_conf_get ACCIO_ONION "")"
    # On failure this has already put the HTTP bootstrap back and set
    # ACCIO_HTTPS off; see _acn_apply_ssl_vhost.
    if ! _acn_apply_ssl_vhost "$domain" "$onion"; then
        pause; return 0
    fi
    success "Accio is live at https://$domain"

    local was_https; was_https="$(_acc_conf_get ACCIO_HTTPS "off")"
    _acc_conf_set ACCIO_HTTPS on
    _acn_gateway_sync "domain=$domain" || true

    if [[ -f "$(_acn_gw_snippet)" ]]; then
        success "Gateway routes included (/tor/, /listen, /wallet/<suffix>)."
    else
        warn "The gateway snippet does not exist yet — /tor/, /listen and"
        warn "/wallet/ are NOT routed. Run \"3) Gateway service → nginx glue\"."
        echo -e "  ${DIM}Until then the wallet page loads and syncs, but cannot send${RESET}"
        echo -e "  ${DIM}to an onion address or receive a payment.${RESET}"
    fi

    # The onion is compared against what the BUILD recorded, not against the
    # last deploy: it can change between deploys (enabled, disabled, removed),
    # and a site built with a closed onion keeps handing that address out.
    local built_onion
    if [[ "$was_https" != "on" || "$domain" != "$cur" || "$had_cert" -eq 0 ]]; then
        _acn_offer_rebuild "HTTPS and the canonical domain are baked into the build"
    elif built_onion="$(_acn_build_info onion)" && [[ "$built_onion" != "$onion" ]]; then
        _acn_offer_rebuild "it was built with onion '${built_onion:-none}', and the configured one is '${onion:-none}'"
    fi

    log "[acn_deploy_web] net=$ACC_NETWORK domain=$domain cert=$had_cert"
    pause
    return 0
}

# =============================================================================
# 2) TOR HIDDEN SERVICE
# =============================================================================

# Remove our marked torrc block: the marker line plus the two directives under
# it. Used to rewrite (a port change) and to clean up — a stale HiddenServicePort
# silently points the onion at the wrong local port, which is the one failure
# mode that looks like it works.
_acn_torrc_strip() {
    local marker; marker="$(_acn_torrc_marker)"
    [[ -f /etc/tor/torrc ]] || return 0
    grep -qF "$marker" /etc/tor/torrc 2>/dev/null || return 0
    local tmp rc=0; tmp=$(mktemp) || { error "_acn_torrc_strip: mktemp failed"; return 1; }
    if ! awk -v m="$marker" '
        $0 == m  { skip = 2; next }
        skip > 0 { skip--; next }
        { print }
    ' /etc/tor/torrc > "$tmp" || ! cat "$tmp" > /etc/tor/torrc; then
        error "Could not rewrite /etc/tor/torrc to remove the Accio block."
        rc=1
    fi
    rm -f "$tmp"
    return "$rc"
}

acn_onion_enable() {
    clear
    echo -e "\n${BOLD}${CYAN}── Accio [$ACC_NET_LABEL] — Tor hidden service ──${RESET}\n"
    echo -e "  ${DIM}Serves the SAME wallet over a .onion address, from a second nginx${RESET}"
    echo -e "  ${DIM}block on 127.0.0.1:$ACC_TOR_FRONT_PORT, which proxies the three gateway${RESET}"
    echo -e "  ${DIM}routes on to 127.0.0.1:$ACC_TOR_PORT. Visitors reach the wallet without${RESET}"
    echo -e "  ${DIM}a DNS lookup, a certificate authority, or an exit node.${RESET}\n"
    echo -e "  ${DIM}This is a DIFFERENT thing from the gateway's outbound Tor client:${RESET}"
    echo -e "  ${DIM}that dials OUT to a payee's onion; this one lets visitors dial IN.${RESET}\n"

    if [[ ! -s "$ACC_SITE_DIR/index.html" ]]; then
        error "No built site at $ACC_SITE_DIR — build and deploy first."
        pause; return 0
    fi
    if ! command -v nginx &>/dev/null; then
        error "nginx is not installed — deploy the web front first."
        pause; return 0
    fi

    if ! command -v tor &>/dev/null; then
        echo -ne "  tor is not installed — install it now? [Y/n]: "
        local yn; read -r yn || true
        if [[ "${yn,,}" == "n" ]]; then info "Cancelled."; pause; return 0; fi
        if command -v apt-get &>/dev/null; then
            # `update` first: on a box whose package lists are stale (a fresh
            # image, or one that has only ever had certbot installed by another
            # product), `install` fails on a 404 for a version that has moved.
            apt-get update 2>/dev/null || warn "apt-get update failed — trying the install anyway."
            apt-get install -y tor || { error "apt-get install tor failed."; pause; return 0; }
        else
            # tor is NOT in the RHEL/Rocky/Alma base repos — it comes from EPEL,
            # which may or may not already be here depending on which product
            # installed certbot first. Asking for it is idempotent.
            rpm -q epel-release >/dev/null 2>&1 || yum install -y epel-release \
                || warn "Could not install epel-release — tor may not be found."
            yum install -y tor || { error "yum install tor failed."; pause; return 0; }
        fi
    fi

    # Written by the gateway lib, included by the onion vhost below. It is NOT
    # written here and its absence is not fatal — but an onion that serves the
    # wallet page and 404s every send, every listener handshake and every
    # inbound payment is the kind of half-working that costs an afternoon, so
    # it gets said before anything is changed rather than discovered after.
    if [[ ! -f "$(_acn_gw_onion_snip)" ]]; then
        warn "No onion gateway snippet at $(_acn_gw_onion_snip)."
        echo -e "  ${DIM}The onion will serve the wallet page but /tor/, /listen and${RESET}"
        echo -e "  ${DIM}/wallet/ will 404 over it: no sending, no receiving. Run${RESET}"
        echo -e "  ${DIM}\"3) Gateway service → nginx glue\" first, or re-run this after.${RESET}"
        echo ""
    fi

    local hs_dir marker
    hs_dir="$(_acn_hs_dir)"; marker="$(_acn_torrc_marker)"

    # Always rewritten rather than skipped-if-present: a block written by an
    # earlier version could name the wrong port, and that failure is invisible.
    # The KEY is untouched — tor reuses $hs_dir/hs_ed25519_secret_key, so the
    # onion address survives this and every later re-run.
    #
    # torrc is verified BEFORE it is touched and again AFTER: a file that is
    # already invalid is not this product's to fix, and adding to it would make
    # the failure look like ours; a block of ours that makes it invalid comes
    # straight back out, so the next start of tor (a reboot, another product's
    # restart) does not fail on it and take every onion on the box down.
    if ! _acn_tor_verify; then
        error "/etc/tor/torrc already fails tor --verify-config. Nothing was changed."
        echo -e "  ${DIM}See why: tor --verify-config -f /etc/tor/torrc${RESET}"
        pause; return 0
    fi
    _acn_torrc_strip || { pause; return 0; }
    # → $ACC_TOR_FRONT_PORT, which is NGINX's. Not $ACC_TOR_PORT: that is the
    # gateway's own socket, and pointing tor at it would put two processes on
    # one port. The nginx block below is what forwards on to the gateway.
    if ! cat >> /etc/tor/torrc << TORRC
$marker
HiddenServiceDir $hs_dir/
HiddenServicePort 80 127.0.0.1:$ACC_TOR_FRONT_PORT
TORRC
    then
        error "Could not append to /etc/tor/torrc."
        _acn_torrc_strip || true
        pause; return 0
    fi
    if ! _acn_tor_verify; then
        error "torrc fails tor --verify-config with the Accio block in it — removed it again."
        echo -e "  ${DIM}See why: tor --verify-config -f /etc/tor/torrc${RESET}"
        _acn_torrc_strip || true
        pause; return 0
    fi
    success "torrc block written (hidden service → 127.0.0.1:$ACC_TOR_FRONT_PORT)"

    # Every failure from here to the nginx reload takes the torrc block back
    # out: an onion published by tor with no nginx front behind it answers
    # nothing.
    if ! acn_write_headers_snippet; then
        _acn_torrc_strip || true
        pause; return 0
    fi
    # _acn_apply_onion_vhost checks the listen address too, so a bind failure is
    # reported rather than celebrated: `nginx -t` cannot tell whether it got it.
    if ! _acn_apply_onion_vhost; then
        _acn_torrc_strip || true
        pause; return 0
    fi
    success "Onion nginx front: 127.0.0.1:$ACC_TOR_FRONT_PORT → gateway :$ACC_TOR_PORT"

    # The gateway opens its onion listener only when tor_port is non-zero.
    local conf_json="$ACC_DIR/gateway.json"
    if [[ -f "$conf_json" ]]; then
        if _acn_gateway_sync "tor_port=$ACC_TOR_PORT"; then
            success "Gateway onion listener enabled (tor_port=$ACC_TOR_PORT)."
        fi
    else
        warn "No $conf_json — install the gateway, then re-run this action so"
        warn "its onion listener opens. Until then /tor/, /listen and /wallet/"
        warn "answer 502 over the onion while the static page still loads."
    fi

    # RELOAD before restart, the same order Scripts 01, 04 and 08del use. tor
    # re-reads torrc on SIGHUP and adds or drops hidden services without
    # dropping the process — and this box is not tor's only tenant. A restart
    # takes down the node's onion (Script 04), Fidelius's, the Transporter's,
    # and every in-flight SOCKS circuit the pool's payouts are riding on, for a
    # config change that belongs to Accio alone.
    if ! _acn_tor_reload; then
        error "tor reload and restart both failed — systemctl status tor"
        pause; return 0
    fi

    # tor writes the hostname on first start of a new service; give it a moment.
    local onion="" i
    for i in 1 2 3 4 5 6; do
        if [[ -f "$hs_dir/hostname" ]]; then
            onion=$(tr -d '[:space:]' < "$hs_dir/hostname")
            [[ -n "$onion" ]] && break
        fi
        sleep 2
    done

    if [[ -z "$onion" ]]; then
        warn "tor has not published the hostname yet."
        echo -e "  ${DIM}Check shortly: cat $hs_dir/hostname${RESET}"
        echo -e "  ${DIM}Then re-run this action so the address is recorded and built in.${RESET}"
        pause; return 0
    fi
    # Checked before it is recorded: this value goes into an nginx header and
    # into every build, and a malformed one would fail `nginx -t` on the next
    # TLS vhost write.
    if ! _acn_valid_onion "$onion"; then
        error "$hs_dir/hostname does not hold a v3 onion address: '$onion'"
        echo -e "  ${DIM}Not recorded. Check $hs_dir/ — it holds the onion's SECRET KEY,${RESET}"
        echo -e "  ${DIM}so do not delete it to get a fresh address without a backup.${RESET}"
        pause; return 0
    fi

    local prev; prev="$(_acc_conf_get ACCIO_ONION "")"
    _acc_conf_set ACCIO_ONION "$onion"
    # Known only now that tor has minted it; the listener was opened above.
    _acn_gateway_sync "onion=$onion" || true
    echo ""
    success "Onion address: ${BOLD}$onion${RESET}"
    echo ""
    echo -e "  ${DIM}⚠ BACK UP $hs_dir/ — it holds the SECRET KEY,${RESET}"
    echo -e "  ${DIM}  not just the address. Lose it and the address is gone forever;${RESET}"
    echo -e "  ${DIM}  a new one is a different site to everyone who bookmarked it.${RESET}"

    # The clearnet vhost now has an onion to advertise via Onion-Location.
    local domain; domain="$(_acc_conf_get ACCIO_DOMAIN "")"
    if [[ -n "$domain" ]] && _acn_cert_exists "$domain" && [[ -f "$(_acn_vhost)" ]]; then
        if _acn_apply_ssl_vhost "$domain" "$onion"; then
            success "Onion-Location header added to https://$domain"
        else
            warn "The onion itself is up. Once the error above is fixed, re-run"
            warn "\"Deploy / update the web front\" so the site advertises it."
        fi
    fi

    if [[ "$onion" != "$prev" ]]; then
        _acn_offer_rebuild "TOR_SERVER_ADDRESS is now http://$onion"
    fi

    log "[acn_onion_enable] net=$ACC_NETWORK onion=$onion port=$ACC_TOR_PORT"
    pause
    return 0
}

acn_onion_disable() {
    clear
    echo -e "\n${BOLD}${CYAN}── Accio [$ACC_NET_LABEL] — disable the onion ──${RESET}\n"
    echo -e "  ${DIM}Closes the hidden service and the onion nginx front.${RESET}"
    echo -e "  ${BOLD}The key is KEPT${RESET} ${DIM}($(_acn_hs_dir)) so re-enabling${RESET}"
    echo -e "  ${DIM}gives back the SAME address. Delete that directory only if you${RESET}"
    echo -e "  ${DIM}mean to abandon the address permanently.${RESET}\n"
    echo -ne "  Disable it? [y/N]: "
    local yn; read -r yn || true
    if [[ "${yn,,}" != "y" ]]; then info "Cancelled."; pause; return 0; fi

    _acn_torrc_strip || warn "The Accio block may still be in /etc/tor/torrc. Remove it by hand."
    rm -f "$(_acn_onion_link)" "$(_acn_onion_vhost)" \
        || warn "Could not remove $(_acn_onion_vhost). Remove it by hand."

    # ⚠ THE GATEWAY'S ONION SNIPPET IS DELIBERATELY KEPT. Deleting it here
    #   would buy nothing — the only thing that ever includes it is the
    #   onion vhost, and that is gone one line above, so it cannot dangle — and
    #   cost something real: _acn_write_onion_vhost only emits the include when
    #   the file exists, so the NEXT enable would silently produce an onion that
    #   serves the wallet page and 404s every send, every listener handshake and
    #   every inbound payment, with nothing on screen to say why. The file is
    #   inert while the onion is off. Leave it where the gateway lib put it.

    _acn_onion_forget

    # Drop Onion-Location from the clearnet vhost — advertising an onion that
    # no longer answers sends every Tor Browser visitor to a dead address. Only
    # when that vhost exists: after "Remove the web front" the cert is still
    # here, and this must not bring a removed site back.
    local domain; domain="$(_acc_conf_get ACCIO_DOMAIN "")"
    if [[ -n "$domain" ]] && _acn_cert_exists "$domain" && [[ -f "$(_acn_vhost)" ]]; then
        _acn_apply_ssl_vhost "$domain" "" || true
    else
        _acn_reload || true
    fi
    _acn_tor_reload || warn "tor did not reload — the hidden service may still be published."

    success "Onion front disabled. The key is still at $(_acn_hs_dir)."
    _acn_offer_rebuild "the built site still advertises the old onion address"
    pause
    return 0
}

# =============================================================================
# 3) STATUS
# =============================================================================
acn_status() {
    clear
    echo -e "\n${BOLD}${CYAN}── Accio [$ACC_NET_LABEL] — web front status ──${RESET}\n"

    local domain onion vhost
    domain="$(_acc_conf_get ACCIO_DOMAIN "")"
    onion="$(_acc_conf_get ACCIO_ONION "")"
    vhost="$(_acn_vhost)"

    echo -e "  Domain        ${BOLD}${domain:-—}${RESET}"
    if [[ -f "$vhost" ]]; then
        if [[ -L "$(_acn_link)" ]]; then
            echo -e "  Clearnet vhost ${GREEN}$vhost${RESET} ${DIM}(enabled)${RESET}"
        else
            echo -e "  Clearnet vhost ${YELLOW}$vhost — NOT enabled${RESET}"
        fi
        if grep -q 'listen 443' "$vhost" 2>/dev/null; then
            echo -e "  TLS           ${GREEN}yes${RESET}"
        else
            echo -e "  TLS           ${YELLOW}HTTP bootstrap only — certbot has not run${RESET}"
        fi
    else
        echo -e "  Clearnet vhost ${DIM}not deployed${RESET}"
    fi

    if [[ -n "$domain" ]] && _acn_cert_exists "$domain"; then
        echo -e "  Certificate   ${GREEN}expires $(_acn_cert_expiry "$domain")${RESET}"
    else
        echo -e "  Certificate   ${DIM}none${RESET}"
    fi

    echo ""
    if [[ -f "$(_acn_onion_vhost)" ]]; then
        echo -e "  Onion vhost   ${GREEN}$(_acn_onion_vhost)${RESET}"
    else
        echo -e "  Onion vhost   ${DIM}not deployed${RESET}"
    fi
    if [[ -n "$onion" ]]; then
        echo -e "  Onion address ${GREEN}$onion${RESET}"
    elif [[ -f "$(_acn_hs_dir)/hostname" ]]; then
        echo -e "  Onion address ${YELLOW}$(cat "$(_acn_hs_dir)/hostname" 2>/dev/null) — present but NOT recorded${RESET}"
        echo -e "                ${DIM}re-run \"Tor hidden service\" so it is built in${RESET}"
    else
        echo -e "  Onion address ${DIM}none${RESET}"
    fi
    # ⚠ TWO PORTS, CHECKED SEPARATELY, AND THE LABELS SAY WHICH IS WHICH. When
    # these were one number, one line went green whichever process had won the
    # bind — the screen actively hid the collision it existed to show.
    if command -v ss &>/dev/null; then
        local listening; listening=$(ss -ltn 2>/dev/null || true)
        if grep -qF "127.0.0.1:$ACC_TOR_FRONT_PORT " <<< "$listening"; then
            echo -e "  Onion front   ${GREEN}nginx on 127.0.0.1:$ACC_TOR_FRONT_PORT${RESET} ${DIM}(tor points here)${RESET}"
        else
            echo -e "  Onion front   ${DIM}closed — no nginx on 127.0.0.1:$ACC_TOR_FRONT_PORT${RESET}"
        fi
        if grep -qF "127.0.0.1:$ACC_TOR_PORT " <<< "$listening"; then
            echo -e "  Onion gateway ${GREEN}gateway on 127.0.0.1:$ACC_TOR_PORT${RESET} ${DIM}(the front proxies here)${RESET}"
        elif [[ -f "$(_acn_onion_vhost)" ]]; then
            echo -e "  Onion gateway ${YELLOW}nothing on 127.0.0.1:$ACC_TOR_PORT — /tor/, /listen and${RESET}"
            echo -e "                ${YELLOW}/wallet/ answer 502 over the onion${RESET}"
            echo -e "                ${DIM}gateway down, or tor_port still 0 in gateway.json${RESET}"
        else
            echo -e "  Onion gateway ${DIM}closed${RESET}"
        fi
    fi

    echo ""
    if [[ -f "$(_acn_headers)" ]]; then
        echo -e "  Headers       ${GREEN}$(_acn_headers)${RESET}"
    else
        echo -e "  Headers       ${YELLOW}missing — the site has no CSP${RESET}"
    fi
    if [[ -f "$(_acn_tls_headers)" ]]; then
        echo -e "  TLS headers   ${GREEN}$(_acn_tls_headers)${RESET}"
    elif [[ -n "$domain" ]] && _acn_cert_exists "$domain"; then
        echo -e "  TLS headers   ${YELLOW}missing — no HSTS, no Onion-Location${RESET}"
    fi
    if [[ -f "$(_acn_gw_snippet)" ]]; then
        if grep -qF "$(_acn_gw_snippet)" "$vhost" 2>/dev/null; then
            echo -e "  Gateway route ${GREEN}included${RESET}"
        else
            echo -e "  Gateway route ${YELLOW}snippet exists but is NOT included in the vhost${RESET}"
        fi
    else
        echo -e "  Gateway route ${DIM}no snippet — /tor/, /listen, /wallet/ unrouted${RESET}"
    fi

    echo ""
    # The build is the only place HTTPS and the onion are recorded into the
    # served files, so a mismatch here is the "it all looks fine but the address
    # is wrong" failure. Worth its own line.
    local built_https built_onion info_file="${ACC_SITE_DIR}.BUILD_INFO"
    if [[ -f "$info_file" ]]; then
        built_https=$(grep -E '^https=' "$info_file" | cut -d= -f2-)
        built_onion=$(grep -E '^onion=' "$info_file" | cut -d= -f2-)
        echo -e "  Built with    ${DIM}https=${built_https:-?}  onion=${built_onion:-none}${RESET}"
        if [[ "${built_onion:-}" != "$onion" ]]; then
            echo -e "  ${YELLOW}⚠ The built site was made with a different onion value than the${RESET}"
            echo -e "  ${YELLOW}  one configured. Rebuild, or the wallet hands out the wrong${RESET}"
            echo -e "  ${YELLOW}  receiving host to anyone choosing \"Onion Service\".${RESET}"
        fi
    else
        echo -e "  Built with    ${DIM}no build info — the site has never been built here${RESET}"
    fi

    local sa="$(_acn_standalone_dir)/current.html"
    if [[ -f "$sa" ]]; then
        echo -e "  Standalone    ${GREEN}$(du -h "$sa" 2>/dev/null | cut -f1) → /standalone.html${RESET}"
    else
        echo -e "  Standalone    ${DIM}not built (menu 5)${RESET}"
    fi

    pause
    return 0
}

# =============================================================================
# 4) REMOVE
# =============================================================================
acn_remove_web() {
    clear
    echo -e "\n${BOLD}${CYAN}── Accio [$ACC_NET_LABEL] — remove the web front ──${RESET}\n"
    echo -e "  ${DIM}Removes both vhosts, the header snippets and the torrc block, and${RESET}"
    echo -e "  ${DIM}closes the gateway's onion listener.${RESET}"
    echo -e "  ${DIM}KEPT: the built site, the certificate, the onion KEY, the gateway${RESET}"
    echo -e "  ${DIM}and its address table. Nothing here ever held a seed.${RESET}\n"
    echo -ne "  Type ${BOLD}REMOVE${RESET} to confirm: "
    local c; read -r c || true
    if [[ "$c" != "REMOVE" ]]; then info "Cancelled."; pause; return 0; fi

    rm -f "$(_acn_link)" "$(_acn_vhost)"
    rm -f "$(_acn_onion_link)" "$(_acn_onion_vhost)"
    # Both header snippets. Safe to delete in either order: the only files that
    # `include` them are the two vhosts removed above, so neither can be left
    # dangling — and a dangling include is not a broken wallet, it is nginx
    # refusing to START and taking every other vhost on this box with it.
    rm -f "$(_acn_headers)" "$(_acn_tls_headers)"
    _acn_torrc_strip || warn "The Accio block may still be in /etc/tor/torrc. Remove it by hand."
    # The hidden service is closed above, so the onion is forgotten exactly as
    # "Disable the onion" forgets it. Otherwise the next deploy reads the
    # address back out of the config and advertises it via Onion-Location.
    _acn_onion_forget
    _acn_tor_reload || true
    _acn_reload || true
    success "Vhosts and header snippets removed."
    echo -e "  ${DIM}Certificate kept: certbot delete --cert-name $(_acc_conf_get ACCIO_DOMAIN '<domain>')${RESET}"
    echo -e "  ${DIM}Onion key kept:   $(_acn_hs_dir)${RESET}"
    log "[acn_remove_web] net=$ACC_NETWORK"
    pause
    return 0
}

# =============================================================================
# MENU
# =============================================================================
acn_nginx_menu() {
    while true; do
        clear
        echo -e "${BOLD}${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
        echo -e "${BOLD}${CYAN} 052) ACCIO — NGINX, SSL & ONION [$ACC_NET_LABEL]${RESET}"
        echo -e "${BOLD}${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${RESET}"
        echo ""
        local domain onion
        domain="$(_acc_conf_get ACCIO_DOMAIN "")"
        onion="$(_acc_conf_get ACCIO_ONION "")"
        echo -e "  ${DIM}Domain: ${domain:-not set}${RESET}"
        echo -e "  ${DIM}Onion:  ${onion:-none}${RESET}"
        echo ""
        echo -e "  ${GREEN}1${RESET}) Deploy / update the web front  ${DIM}(vhost + Let's Encrypt)${RESET}"
        echo -e "  ${GREEN}2${RESET}) Tor hidden service             ${DIM}(mint / re-point the onion)${RESET}"
        echo -e "  ${GREEN}3${RESET}) Status"
        echo ""
        echo -e "  ${RED}4${RESET}) Disable the onion  ${DIM}(key kept)${RESET}"
        echo -e "  ${RED}5${RESET}) Remove the web front"
        echo -e "  ${RED}0${RESET}) Back"
        echo ""
        echo -ne "${BOLD}Select [1-5 / 0]: ${RESET}"
        local choice; read -r choice || choice=0   # EOF → Back, not an endless redraw
        case "$choice" in
            1) acn_deploy_web   || true ;;
            2) acn_onion_enable || true ;;
            3) acn_status       || true ;;
            4) acn_onion_disable|| true ;;
            5) acn_remove_web   || true ;;
            0) break ;;
            "") continue ;;
            *) echo -e "\n${RED}Invalid option.${RESET}"; sleep 1 ;;
        esac
    done
    return 0
}
