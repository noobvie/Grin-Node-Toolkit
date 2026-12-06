# Accio golden tests — the safety net for the rebuild

These tests pin what the wallet's money path produces today, so any later change that alters
a key, an address, a commitment or a slate byte fails, however tidy the change looks. They are
recorded on the **untouched** tree (vendored upstream + the overlay that became `src/`,
upstream pin `adef11da`) and must stay green through every refactor step.

They test the **built** site, not the sources. They prove nothing about the UI.

## What is checked

`probes.js` runs inside the real built page (headless Chromium) and calls the wallet's own
classes. For mainnet and testnet it records:

| Area | Values |
|---|---|
| Seed | mnemonic → seed, mnemonic round trip, bad checksum rejected, extended key (`IamVoldemort`) and its BIP-39 variant, root public key |
| Addresses | address keys 0–2 → Ed25519 key, slatepack address, Tor address; a second seed's address |
| Key ids | the first five ids as `Wallet.buildOutput` walks them, with and without a height (on Grin the height must not change them) |
| Commitments | secret key + commitment for 3 amounts × 3 ids × 2 switch types; zero-blind commitment; two full range proofs |
| Address parsing | valid / bad checksum / other network for slatepack and Tor; the 52-char (MQS-length) proof address is rejected on write and on read |
| Slates | S1 → S2 → S3, A pays B 1.5 GRIN with a payment proof: S1 binary + JSON, S2 binary, the receiver's proof signature, S3 excess and transaction; the receiver's parse of S1 must re-serialise to the same bytes |
| Slatepack | plain armour encode/decode round trip; the encrypted form (a known upstream gap, see below) |
| Interop | Accio builds an S1 to seed A; **grin-wallet v5.5.0** holding seed A answered it once (`fixtures/interop/`); Accio must read that foreign S2 and finalize it |

Randomness (offsets, nonces, slate ids) comes from `crypto.getRandomValues`. `run.js` pins it to
a seeded generator in the test tab only, and each probe re-seeds from its own name, so adding
or removing a random draw elsewhere cannot shift a probe's values.

Some values are also checked against the outside world, not only against the last recording
(`fixtures/external.json` + the hard checks in `run.js`): seed A's slatepack address must equal
grin-wallet's, the S1 must re-serialise identically, the plain slatepack must round-trip, and
the foreign S2 must finalize with a receiver signature. `--write` refuses to record fixtures
that fail any of these.

The seeds are the published BIP-39 test vectors (`abandon ×23 art`, `legal winner … title`).
Anyone can derive their keys, so the secret keys in the fixtures are secret to nobody — and a
wallet made from them must never hold funds.

## Running

Needs Node ≥ 22 (built-in WebSocket) and a Chromium binary — the Playwright
`chrome-headless-shell` is found automatically, or pass `--chrome <exe>` /
`ACCIO_GOLDEN_CHROME`. No npm install.

```bash
cd web/052_accio/test/golden
node run.js --site <built site dir>          # hosted build, served on 127.0.0.1
node run.js --site <standalone .html file>   # standalone build, opened as file://
```

Exit 0 = GREEN, 1 = a value changed (each difference is printed by key), 2 = could not run.
The browser can only reach 127.0.0.1: every other host fails to resolve. The run prints which
hosts the page tried anyway.

`--write` records fixtures and refuses to overwrite; `--write --force` re-records. Re-record
only when a change is **meant** to alter a value, and say which value and why.

## Getting a built site

The site must be built from the same inputs as the oracle (`oracle/inputs.env`):

```bash
# Node >= 20 and bash: Linux, or Git Bash on the Windows dev box
bash web/052_accio/test/golden/node_snapshot.sh /tmp/accio_golden    # → /tmp/accio_golden/site + standalone.html
```

`node_snapshot.sh` runs the real build functions from `scripts/lib/052_lib_build.sh` (which render
with `web/052_accio/build/build.js`) on `web/052_accio/src/` with fixed inputs and writes
`oracle/node_hosted.SHA256SUMS` and `oracle/node_standalone.SHA256SUMS`: path + sha256 of every
published file. That is the byte-for-byte target: it overwrites `oracle/` in place, so `git status`
on `oracle/` is the comparison — no change = identical. A change that is MEANT to alter published
bytes re-records them and says which and why, in the table below.

The copyright line prints a year, so the year is an input (`BUILD_YEAR`), passed to the build:
the oracle does not move on 1 January.

### Oracle history

| Date | Recorded from | Why the bytes moved |
|---|---|---|
| 2026-12-03 | PHP build of the vendored tree + `patches/` overlay | first recording (P2) |
| 2026-12-03 | PHP build of `src/` (the same tree, moved) | nothing moved: both manifests reproduced byte for byte (P4) |
| 2026-12-03 | Node build (`build/build.js`), table versions | nothing moved: both manifests equal to the PHP build's, hosted (256 files) and standalone (`4b24a840…`) — the PHP build was then deleted (P5) |
| 2026-12-03 | Node build, content versions | every `?N` cache-buster and every `"Version": N` in the workers' file table became content-derived (first 48 bits of sha256, decimal); 23 rendered files changed and nothing else in them, proven by normalising the numbers on both sides. The standalone page carries no versions and is unchanged (`4b24a840…`). Golden GREEN on both (P5, D23) |
| 2026-12-04 | Node build, content versions | a template's version now also hashes the renderer's own code (`build/build.js` + `build/lib/`), because a renderer-only change can change a template's bytes (the workers embed the FILES table) and would otherwise ship under the old version to `immutable` caches. 12 rendered files changed, only in the template version numbers (normalised compare); standalone unchanged (`4b24a840…`). Golden GREEN on both (R5-1). From here on **any** edit to `build/build.js` or `build/lib/` (a comment included) moves the template versions and needs a re-record |
| 2026-12-04 | Node build, content versions | 19 files deleted from `src/`, so 256 → 237 published: the 3D logo and its Tetris easter egg (`scripts/logo.js`, `tetris.js`, `glMatrix-3.4.1.js` + licence, `models/mwc.json`, `shaders/logo.{vert,frag}`, `styles/logo.css`, `tetris.css`), the MWC and Epic glyph fonts (`fonts/mwc/`, `fonts/epic/`, 6 files), the update check (`scripts/check_for_updates.js`, `styles/check_for_updates.css`) and the maintenance notice (`scripts/maintenance_notification.js`, `styles/maintenance_notification.css`). 17 surviving files changed: the markup, scripts and selectors that named them (`index.html`, `application.js`, `language.js`, `accio.css`, `common.css`, the 8 error pages' shared stylesheet), two translation keys left `languages.js`, and the FILES table / template versions moved in the workers and service worker. Standalone `91972a39…`. Golden GREEN on both (P6) |
| 2026-12-04 | Node build, content versions | Ledger / Trezor support deleted (D4), so 237 → 226 published: `scripts/hardware_wallet.js`, `hardware_wallet_definitions.js`, `hardware_wallet_usb_transport.js`, `hardware_wallet_bluetooth_transport.js`, `protocol_buffers.js`, and `images/ledger.svg`, `trezor.svg`, `usb.svg`, `bluetooth.svg` + the two Font Awesome licence copies beside the last two. 28 surviving files changed: the scripts that called the hardware wallet (`api.js`, `slate.js`, `slatepack.js`, `wallet.js`, `wallets.js`, `application.js`, `unlocked.js`, `wallet_section.js`, `send_payment_section.js`, `consensus.js`, `message.js`, `mqs.js`), `index.html` and three stylesheets (`accio.css`, `message.css`, `unlocked.css`), `languages.js` (69 keys out of each translated catalog), and the FILES table / SRI hashes / template versions in the workers, the service worker and the 8 error pages (proven on the error pages and the three workers: with the FILES table, SRI and versions normalised the bytes are identical, and the table lost exactly the 11 paths). Standalone `dc5437e7…`. No fixture moved; golden GREEN on both (P6b) |
| 2026-12-04 | Node build, content versions | whitespace only: the arms the hardware-wallet deletion kept had stayed at their old depth, one or more tabs too deep; each moved to its new depth in `api.js`, `slate.js`, `slatepack.js`, `wallet.js`, `wallets.js`, `wallet_section.js`, `send_payment_section.js` (leading tabs only, acorn token streams identical). 19 files changed: those 7 (equal once leading tabs are stripped), and `index.html`, the 3 workers and the 8 error pages, whose bytes are identical once the FILES table, SRI hashes, checksums and versions are normalised. Still 226 published. Standalone `6d1f52a3…`. No fixture moved; golden GREEN on both (R6b) |
| 2026-12-05 | Node build, content versions | the Epic Cash paths deleted: every `case Consensus.EPIC_WALLET_TYPE` arm, the Epic-only `Consensus` members, the unreachable `getWalletTypeUpstream()` with the two statics only it read, the `.epic` CSS rule, one build-time note in `index.html`. Still 226 published, none added or removed. 27 files changed: the 14 edited scripts (`api.js`, `consensus.js`, `crypto.js`, `language.js`, `mqs.js`, `node.js`, `output.js`, `prices.js`, `protocol_handler.js`, `send_payment_section.js`, `slate.js`, `transaction_section.js`, `unlocked.js`, `wallet_section.js`), `index.html`, `common.css`, and the 3 workers and 8 error pages, whose bytes are identical once the FILES table, SRI hashes, checksums and versions are normalised. No translation key moved (`languages.js` unchanged). Standalone `ee3975c2…`. No fixture moved; golden GREEN on both (P7) |
| 2026-12-05 | Node build, content versions | the MWC wallet-type paths deleted: every `case Consensus.MWC_WALLET_TYPE` arm and `MWC_WALLET_TYPE` itself (`GRIN_WALLET_TYPE` became the literal `1`, the value it always had), the MQS send path behind `sendAsMqs`, `Mqs.sendRequest` / `isValidAddressWithHost`, the members only MWC arms read, the `.mwc` CSS rule, one build-time note in `index.html`, and two translation keys (`Floonet`, `Message:`) out of each translated catalog. Still 226 published, none added or removed. 32 files changed: the 18 edited scripts (`api.js`, `consensus.js`, `crypto.js`, `identifier.js`, `language.js`, `mqs.js`, `node.js`, `output.js`, `prices.js`, `protocol_handler.js`, `send_payment_section.js`, `slate.js`, `slatepack.js`, `tor.js`, `transaction_section.js`, `unlocked.js`, `wallet.js`, `wallet_section.js`), `index.html`, `common.css`, `languages.js`, and the 3 workers and 8 error pages, whose bytes are identical once the FILES table, SRI hashes, checksums and versions are normalised. Standalone `20094409…`. No fixture moved; golden GREEN on both (P8) |

The fixtures were recorded on 2026-12-03 from the vendored upstream tree plus the `patches/`
overlay; that tree became `src/` the same day. No fixture has been re-recorded since.

## The interop fixture

`grinwallet_oracle.sh` (Linux, one network fetch of the pinned grin-wallet release, checked
against its sha256) makes two throwaway grin-wallets from seed A, runs a stub node on
127.0.0.1 that only answers `get_version` / `get_tip`, has grin-wallet receive Accio's interop
S1 from `fixtures/<net>.json`, and writes its S2 to `fixtures/interop/`. Re-run it only if the
interop S1 changes on purpose. Its work dir is `~/.accio-golden`; delete it afterwards.

## Known gap recorded, not fixed

Encrypted Grin slatepacks: upstream's decoder rejects every one (the encrypted branch of
`decodeSlatepack` in `slatepack.js` is unwritten), and its encoder, given keys, writes a form nothing decodes. The
app only exchanges plain slatepacks on Grin. The fixtures record that behaviour as it is.
