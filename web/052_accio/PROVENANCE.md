# Accio (052) — provenance of `src/`

**What `src/` is:** our own wallet tree. It was derived from
[`NicolasFlamel1/mwcwallet.com`](https://github.com/NicolasFlamel1/mwcwallet.com) at commit
`adef11daadf04e4ec259d6febcc720da3daaa6c7` (version 2.8.2, released 16 Jun 2026), received under
the **MIT** licence. It is a self-custodial browser wallet — keys live in the tab, never on a
server — and **Grin was already a first-class wallet type in it**, so this toolkit ported no
cryptography and compiled no WASM.

**Upstream is not tracked since 2026-12-03** (operator decision). Until then the tree was
vendored byte-for-byte under `vendor/`, pinned by `PINNED_SHA` + `vendor/SHA256SUMS`, and every
change of ours was a whole-file overlay in `patches/`. On 2026-12-03 the overlaid tree became
`src/`, and the pin, the manifest, the overlay and the integrity gate were retired. Nothing is
fetched from upstream, verified against it or merged from it. Once a quarter someone reads
upstream's history by hand for security fixes in code we still share (slate, crypto, WASM) —
read-only, no tool, no pin.

**MIT is irrevocable for the copy we received**, so Accio's independence is a licensing fact,
not something engineering has to keep earning.

## What `src/` was made from

`src/` is exactly the staging tree the old build produced, so it renders to the same bytes:

| Part | From |
|---|---|
| everything | `vendor/upstream-wallet/public_html/` at `adef11da` |
| 19 files replaced or added | `patches/public_html/` (sha256 of its file list `77233c75…a62a7f`) — the list and why each differs: [`docs/changes-from-upstream.md`](docs/changes-from-upstream.md) |
| `backend/resources.php` | as the build rewrote it: refreshed SRI checksums and bumped versions for the overlaid files (deleted with PHP on 2026-12-03; the table is now `src/site.json`, with hashes and versions computed) |
| dropped | `.user.ini` — php-fpm runtime config carrying upstream's own `session.save_path`; never served, never read by the CLI build |

Proof that nothing changed: built from `src/`, the PHP build reproduced the recorded oracle
(256 hosted files, and the standalone artefact) byte for byte, and the golden tests were GREEN
on both, mainnet and testnet (2026-12-03). PHP was then replaced by `build/build.js`, which
reproduced the same bytes before content-derived versions were introduced; the oracle history
is in [`test/golden/README.md`](test/golden/README.md).

Removed from upstream's tree before any of this (2026-08-09): `fullchain.pem` and `privkey.pem`
(upstream's own dev certificate and **private key** — never redistribute someone else's keys),
and `nginx.conf` → [`docs/upstream-nginx.conf.reference`](docs/upstream-nginx.conf.reference),
the spec our gateway replaces.

## Kept from upstream, outside `src/`

| File | What |
|---|---|
| [`LICENSE-upstream.txt`](LICENSE-upstream.txt) | upstream's `LICENSE`, verbatim (sha256 `bbc8b96c…28e32f`) |
| [`docs/upstream-standalone-build.sh.reference`](docs/upstream-standalone-build.sh.reference) | upstream's single-file build script from [`MWC-Wallet-Standalone`](https://github.com/NicolasFlamel1/MWC-Wallet-Standalone) @`043c2ddc` (MIT, same licence text) — the phase spec our standalone builder follows. **Never run it**: it `wget`s an unpinned `master.zip`, `chmod 777 -R`s the tree and `rm -rf`s its own files |
| [`docs/upstream-third-party-libraries.txt.reference`](docs/upstream-third-party-libraries.txt.reference) | how every bundled library and the five WASM blobs were produced — the starting point for rebuilding the WASM from source |
| [`docs/upstream-nginx.conf.reference`](docs/upstream-nginx.conf.reference) | upstream's nginx config — the spec the gateway and our vhost replace |

## The licence notice must stay verbatim

`Copyright (c) 2022-2026 Nicolas Flamel`. MIT requires the notice be retained, however much
else is deleted: it lives in `LICENSE-upstream.txt` and in the published
`src/Upstream wallet license.txt` (named `MWC Wallet license.txt` until 2026-12-06, bytes
unchanged), which the upstream credit in `ATTRIBUTIONS` (`src/site.json`) links to from the About
page. The copyright line the pages print is this project's own, with upstream credited beside it:
"© 2026 Noobvie. Includes code © 2022–2026 Nicolas Flamel, MIT License."

## Upstream's other pieces — what replaced them

| Upstream | Role | Licence | Disposition |
|---|---|---|---|
| `mwcwallet.com` | the wallet itself | **MIT** | ✅ became `src/` |
| `SOCKS-Proxy` | nginx module — browser→Tor outbound | MIT | ♻️ replaced by our Node gateway |
| `Block-Access` | nginx module — SSRF guard on `/tor/` | MIT | ♻️ replaced by our allowlist |
| `Allow-Headers` | nginx module — response-header allowlist | MIT | ♻️ replaced by our forwarder |
| `headers-more-nginx-module` | nginx module — the whole security-header stack | BSD | ♻️ replaced by stock `add_header … always` |
| `WebSocket-Listener` | C++ daemon — the **receive** rail | ⛔ **NONE** | ✍️ reimplemented in the gateway — cannot be redistributed |
| `MWC-Wallet-Standalone` | build script only | MIT | 📄 kept as a spec (above) |

The nginx modules are deliberately not used. The first three build as `.so` against the exact
installed nginx, so an `apt upgrade nginx` makes `load_module` fail and nginx then refuses to
start **at all** — taking down every other vhost on the box. They collapse into the one Node
gateway. `headers-more` (used 29 times by upstream's `nginx.conf`, omitted from its README) is
replaced by stock `add_header`, with three differences that matter:

- `add_header` in a child block **discards every `add_header` inherited from its parent** —
  every block that adds a header must include the header snippet, or the CSP silently
  disappears from exactly the routes that matter.
- `more_set_headers -s 200` is status-filtered; plain `add_header` needs `always`.
- `more_clear_headers Server` has no stock equivalent; `server_tokens off` shortens it.

COOP/COEP are not load-bearing (`scripts/common.js` uses `SharedArrayBuffer` only when
`crossOriginIsolated`); CSP and HSTS are, and dropping them silently is the failure to guard.

`WebSocket-Listener` carries no licence (verified 2026-08-08), so it is all rights reserved and
may not be redistributed. Its wire protocol is readable from the MIT client
(`src/scripts/listener.js`), which is what the gateway implements.

## Line endings — the trap that already bit twice

Upstream's text files are LF, and `src/scripts/bignumber.js-9.1.1.js` contains raw CR bytes
under an SRI hash. On this repo's Windows dev box `core.autocrlf=true`, and the repo root sets
`* text=auto eol=lf`; either converting one byte breaks the SRI and the wallet never boots.
So `web/052_accio/.gitattributes` marks `src/** -text`. When vendoring, a default Windows clone
turned the MIT `LICENSE` into `eb2c5d88…` instead of `bbc8b96c…` — twice, on 2026-08-09. If
anything is ever taken from upstream again, export it with
`git -c core.autocrlf=false -c core.eol=lf archive`. Never run `git add --renormalize` on `src/`.

## Naming policy

1. **Names we choose** (dirs, scripts, systemd units, config keys, our UI) — Grin/Accio only.
2. **User-visible strings** — Grin/Accio; what remains of upstream's branding is removed from
   `src/` directly, in the language catalogs and the JS sources.
3. **`MWC_WALLET_TYPE` and the other coin identifiers** — **DELETE the code paths, never rename
   them.** They are protocol discriminators: MWC and Grin are different chains in this code
   (different HRPs, emission, address types). A rename would make a wallet silently running
   MWC consensus under a Grin label invisible to review. The deletions run under the golden
   tests (`test/golden/`), which fail on any Grin value that moves.

Design → `docs/reference/script052_design.md`. As-built → `docs/reference/script052_implementation.md`.
