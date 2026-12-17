# Accio golden tests — the safety net for the rebuild

These tests pin what the wallet's money path produces today, so any later change that alters
a key, an address, a commitment or a slate byte fails, however tidy the change looks. They are
recorded on the **untouched** tree (vendored upstream + the overlay that became `src/`,
upstream pin `adef11da`) and must stay green through every refactor step.

They test the **built** site, not the sources. They prove nothing about the UI, except the create,
unlock, Recover, rename and change-password screens the keystore phase drives to reach the wallet
records.

## What is checked

`probes.js` runs inside the real built page (headless Chromium) and calls the wallet's own
classes. For mainnet and testnet it records:

| Area | Values |
|---|---|
| Seed | mnemonic → seed, mnemonic round trip, bad checksum rejected, extended key (`IamVoldemort`) and its BIP-39 variant, root public key |
| Addresses | address keys 0–2 → Ed25519 key, slatepack address, Tor address; a second seed's address |
| Key ids | the first five ids as `Wallet.buildOutput` walks them, with and without a height (on Grin the height must not change them) |
| Commitments | secret key + commitment for 3 amounts × 3 ids × 2 switch types; zero-blind commitment; two full range proofs |
| Address parsing | valid / bad checksum / other network for slatepack and Tor; a 52-char proof address (the length an MQS address had) is rejected when a V4 slate is written, binary and JSON, sender and receiver; a V4 slate read back gives slatepack-length proof addresses, from the binary form (`read_back`) and from the JSON form (`read_back_json`: each proof address read from its hex public key, equal to the address it was written from) |
| Slates | S1 → S2 → S3, A pays B 1.5 GRIN with a payment proof: S1 binary + JSON, S2 binary, the receiver's proof signature, S3 excess and transaction; the receiver's parse of S1 must re-serialise to the same bytes |
| Slatepack | plain armour encode/decode round trip; the encrypted form (a known upstream gap, see below) |
| Coinbase | the mining API's `build_coinbase` answer, rebuilt as `Wallet.buildCoinbase` does: reward, key id, and the output and kernel serialized at `Api.COINBASE_SLATE_VERSION` (V2) — the one caller left of the V2 serialize arms |
| Key store | probe 10 `keystore`, on the records in `fixtures/keystore_v1_<net>.json` (see *The key-store fixture*): each version-1 record opens to its seed, 25th word and address (`v1_open`); `encryptSeedAndBip39Salt` with two IVs gives fixed bytes and leaves the wallet's fields in memory unchanged (`v2_encrypt`); a version-2 record opens to what the version-1 one did (`v2_open`); the migration's record, re-opened, and a second migration that does nothing (`migrate`); four malformed shapes refused with "Invalid wallet.", an absent version read as version 1, an encrypt given one IV for both refused (`reject`) |
| Nostr rail | probe 11 `nostr`, with `Date.now` and `Math.random` pinned inside the probe: the npubs of seeds A and B under this network's label and the other's; one gift wrap of the interop S1 and what it opens to; the verdict of each inbound case on a rail with no relays and a stubbed listener (a payment, the same wrap twice, rumor author ≠ seal signer, kind 1, two armours, mode 1, 25 h old, a string `created_at`, not for us, our own, an S2 with no send, from the wrong key, held before the dialog binds, consumed once, held while a file is picked then discarded or delivered); the lock order when a payment arrives while a send waits for its reply; 500 wraps against the unwrap budget; the limit per sender; and `stop()` zeroing the key |
| Interop | Accio builds an S1 to seed A; **grin-wallet v5.5.0** holding seed A answered it once (`fixtures/interop/`); Accio must read that foreign S2 and finalize it |

Randomness (offsets, nonces, slate ids) comes from `crypto.getRandomValues`. `run.js` pins it to
a seeded generator in the test tab only, and each probe re-seeds from its own name, so adding
or removing a random draw elsewhere cannot shift a probe's values.

Some values are also checked against the outside world, not only against the last recording
(`fixtures/external.json` + the hard checks in `run.js`): seed A's slatepack address must equal
grin-wallet's, the four npubs (seeds A and B, both labels) must equal those `nostr_identity.js` computes
without Accio's code (see *The Nostr identity*), the S1 must re-serialise identically, the plain slatepack must round-trip, and
the foreign S2 must finalize with a receiver signature, and probe 11's pipeline must give the
verdicts its design names (a payment dispatched once, a forged seal refused, a reply consumed once,
the budget at 120, the key zeroed by `stop()`, no deadlock on the wallet lock). `--write` refuses to record fixtures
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

`--only nostr [--net mainnet|testnet]` runs the nostr phase alone (see below).

Exit 0 = GREEN, 1 = a value changed (each difference is printed by key), 2 = could not run.
One run takes about six minutes (the keystore phase drives the screens). On the Windows dev box
at most two runs at once: four in parallel ended with "Inspected target navigated or closed". A
single run ended that way once too (2026-12-12, during boot, before any probe); the same build
was GREEN before and after, so re-run once before suspecting a change.
The browser can only reach 127.0.0.1: every other host fails to resolve. The run prints which
hosts the page tried anyway, and fails if that list holds anything but the site's own onion
(`SNAP_ONION` in `oracle/inputs.env`; the page fetches it to detect Tor). A fresh profile must ask
no third party on its own: prices, for one, stay off until the user turns them on. A WebSocket
counts as a request: Chromium reports a `wss://` handshake only as `Network.webSocketCreated`, never
as `requestWillBeSent`, so the harness reads both, and prints every socket the page opened. A socket
opened inside a worker is not seen (the harness attaches to the page only). The keystore phase,
whose wallets are unlocked, holds sockets to the same rule: the only one allowed is the wallet's own
listener (`ws://127.0.0.1/listen` hosted, `wss://<SNAP_DOMAIN>/listen` standalone), so a rail that
started at unlock without its setting would fail the run.

The hosted run serves the **production** security headers. X-Content-Type-Options, COOP, COEP and
the Content-Security-Policy are read from the `<< 'HDRS'` heredoc in
`scripts/lib/052_lib_nginx.sh`, one line of each, and the run stops if any is missing or doubled.
`ACCIO_GOLDEN_NGINX_LIB=<file>` points it at another copy, which is how a policy change is tried
before it is made. Every CSP violation is printed as `[net] CSP violations:` and **fails the run**,
so the policy the box sends is the one the wallet was proved under. Three detectors feed that
line: CDP `Audits` issues and a `securitypolicyviolation` listener in the page, and a
`report-uri /__golden/csp-report` the harness appends to the served policy (it reports and
enforces nothing; the run refuses a production policy that already reports somewhere). The browser
sends a report from **every** context the policy governs, so a violation inside the slate, output
or camera worker or the service worker fails the run too (an `eval` added to the slate worker, or
to the service worker, turns it RED). A policy that leaves the wallet unable to boot ends in "did
not boot" (exit 2), and the violations collected so far are printed with it.

The hosted run then loads **every error page** under the same headers, the way nginx's
`error_page` serves one: at a URL that failed (`/__golden/no-such-page/<page>`, status = the
page's number), each in a fresh browser context so the wallet's service worker cannot answer for
it. The page's `<base href>` names the production origin, so the harness points it at its own
server (the one substitution it makes in a page). Each page must finish its own scripts (the
FILES table and `Language` defined, the loading state cleared, a heading written) with no CSP
violation and no exception, or the run fails. The two empty `proxy_error_*` pages only have to
load.

Last, a check on the built files with no browser: a page the service worker caches (`index.html`,
`errors/error.html` where a fatal error sends the wallet, `errors/503.html`) is what the visitor
gets when the server cannot be reached, so every script and stylesheet such a page loads must be
cached too (`"Cache"` in the FILES table). The run fails on any that is not. A browser run cannot
test that path itself: the worker serves from its cache only for the site's own host name, and
golden serves on 127.0.0.1.

The run then drives the **key store** through the wallet's own screens (`keystore.js`, the
keystore phase in `run.js`), hosted and standalone, both networks, each in a fresh profile. A probe
cannot do this: the app object that owns the wallets is not reachable from the page. (1) The
fixture's version-1 records are loaded into IndexedDB, the page reloads and the password unlocks
it through the unlock screen; the records are read **at the moment unlock resolves** (a hook on
`Wallets.prototype.unlock`), so a migration left running in the background fails: each must be
version 2 with a fresh salt, a word IV iff a word, no two IVs equal, ciphertexts that do not XOR to
seed ⊕ word, the other fields unchanged, and open to its probe-10 values. The wallets must be
locked (no password set) when the migration starts and when it ends. A save of the first wallet
issued the moment the migration's transaction is created (as a sync would) waits for the store
and then writes from memory: it must succeed and leave the same key-store fields, or the
migration set memory late or not at all. (2) A second unlock
moves nothing. (3) A rename (a save with no new key-store values) writes the same key-store fields
back. (4) In a new profile, the create screen and the three Recovers on **this** build write
version-2 records that open to the same seeds and words, and seed B gives golden's address. (5) In
a new profile with the version-1 records, the migration's **last** save is made to fail
(`failNextSave`), the others already written in its transaction: the unlock must still succeed
with every record byte-equal version 1, so the abort rolled them back, and the next unlock must
migrate them; a failed migration may never lock the user out. (6) Back in the profile of 1-3, the
password is changed through Account → Change Password, a rename saves from memory, and after a
reload the new password unlocks: every record version 2 with a new salt, opening with the new
password to its probe-10 values. The RNG shim is reseeded first: after a reload it repeats the
draws the migration made. The
offline "Listener Error" / "Node Error" notices are dismissed and counted. The hard checks on
probe 10 itself (in `run.js`) also require the fixture's word records to **be** A-24-shaped: that
is the negative control showing the XOR check can see the leak.

The run then drives the **Nostr rail** through the wallet's own screens and code (`nostr_phase.js`),
hosted and standalone, both networks, each in a fresh profile with seed A recovered. A probe
cannot do this: the rail needs a relay, and the app object that starts it is not reachable from
the page. The harness runs its own relay for the phase: a small RFC 6455 server on 127.0.0.1 that
speaks NIP-01 (EVENT / REQ / CLOSE, re-broadcast of duplicates) and, when asked, NIP-42 (`AUTH`),
and serves NIP-05 at `/.well-known/nostr.json`. A shim added to the page before it loads maps
`wss://relay.golden.invalid` to `ws://127.0.0.1:<port>/page`, `wss://relay2.golden.invalid` (step
2b's second relay) to `/page2` on the same server, and the `https://names.golden.invalid`
fetches to the same server; nothing else is rewritten, and `.invalid` can never resolve, so a
missed mapping fails as a host the page tried. Two peers connect from Node with keys of their own:
"goblin", which answers a payment it reads at once with the S2 it is given, as Goblin's
AutoReceive does, and a stranger. Each wrap the peers send is built with the same `nostr-tools`
bundle the page loads, in a separate realm. The page's verdicts are read through a hook on
`NostrRail.prototype.handleWrap`, and the control object through one on its `start`.

In order: (1) Nostr off, the default: no socket, no npub. (2) The test relay typed into "Nostr
Relays", then "Enable Nostr": a kind-10050 for each wallet, the npub on screen. (2b) The relays
changed while Nostr is on, to the second relay and back: each time every wallet publishes a new
kind-10050 naming the new relay, every socket to the old one closes and none opens to it in the
next 3 s. (3) Five payments
refused with their verdicts (mode 1, two armours, rumor author ≠ seal signer, 25 hours old, a
string `created_at`) and no transaction. (4) The interop S1 from the peer: received; the reply the
peer reads by Goblin's own rules (`goblin_protocol.rs`: the PREAMBLE, one armour, mode 0, the
checksum) is a plain S2 that seed B finalizes with a receiver signature; one transaction, and the
wallet's own "Payment Received" message, answered with its OK. (5) The same wrap again: seen; a
new wrap of the same S1: received; still one transaction. (5b) Another S1, and the rail
stops (what `lock()` does first) after the wallet built its reply and before the responder sends
it: no reply and no record; with Nostr back on, the catch-up reads the payment again and receives
it, once. (6) Sends through the page's rail, with
the relay holding its OK for 1.5 s so the peer's reply beats it: the reply is taken; one from
another key is refused; one held while a file is picked is delivered when the pick is cancelled
and dropped when a file is chosen. (6f) A file chosen before the reply comes (the file still being
read): the reply is "consumed", never delivered. (6e) A reply held during a pick, then the rail
stopped as `lock()` stops it (`NostrRailControl.stop()`), then the pick ended and the dialog bound:
nothing delivered; the rail is started again as unlock starts it, and its catch-up left to settle.
(7) `Api.getSlateResponse`, the send dialog's own code, run
with the app's Api and Message (a stand-in shows the dialog, since the send screen needs a funded
wallet): the reply over Nostr ends the dialog with the finalizable S2; Cancel rejects and removes
the send, and a reply after it is "no send". (7d) The dialog's own file pickers, opened by a click
on "Open Response File" with a user gesture, a reply sent while each is open: held, nothing
delivered, the dialog open. The `<input type="file">` branch runs with `showOpenFilePicker` hidden
and the chooser intercepted (`Page.setInterceptFileChooserDialog`), which keeps it open until the
test acts: cancelled (the input's `cancel` event, which Chromium fires when a chooser is
dismissed), the held reply is delivered once and ends the dialog; the fixture S2 file chosen
(`DOM.setFileInputFiles`), the file ends the dialog and the reply is never delivered; a file that
is no response ends the dialog on "Unsupported response from the recipient.", with one chooser
(the dialog never offers a second pick). The `showOpenFilePicker` branch runs with a stand-in
picker whose promise the test settles, since Chromium under interception rejects that picker with
`AbortError` at once and cannot fill it (measured on chrome-headless-shell 158): rejected, one
delivery; resolved with the S2 as a file, the file wins. Deliveries are counted by a hook on
`NostrPendingSend.prototype.bind`. (8) A NIP-05 name resolves to its npub;
`__proto__@…` finds no key. (9) A newer kind-10050 for the peer naming another relay, signed by
another key, is not followed: no socket to that relay. (10) The relay demands `AUTH`: the rail,
restarted, authenticates, then subscribes and publishes. (11) No form of either secret key (hex,
upper-case hex, `nsec1`, base64, base64url) in any frame the relay received or any NIP-05
request. (12) A burst of 125 wraps: at most 120 unwrapped, the rest dropped unopened. (13) Lock
closes every socket and leaves no rail; unlock with Nostr on brings it back; Nostr off closes
every socket and opens none after. Then every socket the page opened must be its listener or the
test relay, every host it tried the site's onion, its default nodes (unchecked, as in the keystore
phase) or its own listener's, and no exception or CSP violation.

What it cannot reach: a real relay and a real Goblin (P14, the acceptance session); the send
screen's confirmation and modal text with a funded wallet (the refusal of a bare name is in
`test/ui`); a socket opened inside a worker (none is); a real `showOpenFilePicker` held open
(step 7d stands it in; the real picker is a P14 run in a browser with a person at it); a reply
that comes in the milliseconds between a file chosen in the dialog and its read (step 6f holds
that order at class level); three of the dialog's pick paths that no step drives: a chooser that
closes with no file (`showOpenFilePicker` resolving empty, an input `change` with no file), the
`focus` / `visibilitychange` fallback that reads a chooser closed without an event as cancelled,
and the two `endFilePick(true)` calls in `getSlateResponse`. Removing those two calls stays GREEN
and changes nothing a user can see: a chosen file always ends the dialog, and the pick, left open,
holds any reply until `remove()` (R13b). The node is unreachable, so the receive
path skips its TTL check on an unknown height. Standalone, the page is `file://` and its origin
is `null`; the relay and NIP-05 server answer it as any other.

```bash
node run.js --site <built site dir> --only nostr                  # the phase alone, both networks
node run.js --site <built site dir> --only nostr --net testnet    # one network
```

`--only nostr` skips the probes, the keystore phase, the error pages and the precache check, and
cannot record fixtures; such a run ends "no problem; a partial run is never GREEN". It is how the
T5 controls were run (one mutation of the rail or the bundle per build, each RED at its step).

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
| 2026-12-06 | Node build, content versions | the V2/V3 and compact "Slatepack" slate formats deleted wherever a Grin wallet cannot reach them (the V2 serialize arms of `SlateOutput` / `SlateKernel` stay, for `build_coinbase`), and `scripts/mqs.js` with them, so 226 → 225 published. 19 surviving files changed: the 8 edited scripts (`api.js`, `crypto.js`, `slate.js`, `slate_input.js`, `slate_kernel.js`, `slate_output.js`, `slate_participant.js`, `slate_worker.js`), `index.html`, and `output_worker.js`, `service_worker.js` and the 8 error pages, whose bytes are identical once the FILES table, SRI hashes, checksums and versions are normalised and the one `mqs.js` entry (plus its `<script>` tag / `importScripts` line) is dropped. No translation key moved. Standalone `b64c0a08…`, reproduced by a second snapshot. Fixtures moved, see below; golden GREEN on both (P8b) |
| 2026-12-06 | Node build, content versions | strings and branding: the licence copy renamed `MWC Wallet license.txt` → `Upstream wallet license.txt` (same bytes, so still 225 published), and 28 other entries moved, each explained: 13 edited scripts and `privacy_policy.txt` / `favicon.ico` equal to their new `src/` bytes; `languages.js` lost 14 keys and gained 7 in each translated catalog, with 2 values changed (en-US, the constants and the language order unchanged); `index.html` and the 8 error pages lost the boot scripts' extension locale blocks and gained the new copyright / author lines, cookie banner and `COPYRIGHT_YEAR`; the 3 workers are identical once versions, SRI hashes, checksums and the licence path are normalised. Standalone `ae784884…`, reproduced by a second snapshot (a last el-GR value fix moved only `languages.js` and the versions and SRI hashes that embed it, proven by the normalised compare). No fixture moved; golden GREEN on both, and mainnet now tries no host but the fixture onion (`api.coingecko.com` gone with prices off by default) (P9) |
| 2026-12-09 | Node build, content versions | upstream's icon set: the 32 PNGs nothing named but the FILES table (`images/app_icons/app_icon-*.png` ×20, `images/touch_icons/` ×8, `images/tile_images/` ×4) deleted, so 225 → 193 published; `apple-touch-icon.png` (same path, iOS asks for it unprompted) is now the Accio mark, 180 × 180 on an opaque `BACKGROUND_COLOR` square. 16 surviving entries moved, each explained: `apple-touch-icon.png`, `scripts/node.js` (three dead node-list entries dropped) and `scripts/startup_images_creator.js` (one comment corrected) equal to their new `src/` bytes; `languages.js` lost 3 keys in each translated catalog (the extension's description, its API notice, "Website API integration") and three values changed, the two delete warnings in cs-CZ and the "This wallet" one in zh-CN, nothing else (compared key by key, order kept); `index.html`, the 8 error pages and the 3 workers are identical once versions, SRI hashes and checksums are normalised and the 32 FILES-table entries dropped (a comment in `build/lib/fragments.js` and a comment + log line in `build/lib/standalone.js` moved every template version, R5-1). Standalone `833b4bde…`, the same once the new `node.js` / `languages.js` and the corrected comment line are swapped in, reproduced by a second snapshot. No fixture moved; golden GREEN on both, blocked hosts = the fixture onion only (P9b) |
| 2026-12-10 | Node build, content versions | SMAZ deleted (no caller since the compact slate format went), so 193 → 190 published: `scripts/SMAZ-0.0.31.js`, `SMAZ-0.0.31.wasm`, `SMAZ license.txt`. 18 surviving entries moved, each explained by `D:/tmp/accio_p11_tools/p11_moves.js` (a scratch tool, run against a snapshot of `0374d26`): `application.js`, `language.js`, `slate_kernel.js`, `transactions.js` and `privacy_policy.txt` equal to their new `src/` bytes; `languages.js` has the cookie-banner key renamed and its value changed in the five translated catalogs (en-US carries only its four meta keys; the English key is in `index.html`), nothing else (compared key by key, order kept); `index.html`, the 8 error pages, the slate and output workers and the service worker are identical once versions, SRI hashes and checksums are normalised, the three FILES-table entries and the attribution dropped, and the SMAZ `<script>` tag / `importScripts` line and `Smaz.initialize` entry plus the cookie-banner key accounted for. Standalone `3e27497d…`: the same edits, the two inlined SMAZ wrappers (page and slate worker) gone, nothing else (`p11_standalone.js`); reproduced by a second snapshot. A mutation of one byte in each kind of file makes both tools fail. No fixture moved; golden GREEN on both under the production CSP, now without `'unsafe-eval'`, 0 violations (P11) |
| 2026-12-10 | Node build, content versions | the inline code moved out of the pages, so the CSP drops `'unsafe-inline'` from `script-src` and `style-src` (D43), and 190 → 203 published. 13 files added, each explained by `D:/tmp/accio_p11b_tools/p11b_moves.js` (a scratch tool, run against a snapshot of `a3b6dab`): `scripts/boot.js`, `boot_loading_text.js`, `boot_globals.js`, `styles/boot.css` are the four blocks of `index.html`, dedented (`boot.css`'s five image URLs gain a `.` to resolve from `styles/`); `scripts/error_boot.js`, `error_heading.js`, `error_message.js`, `error_globals.js`, `error_maintenance.js`, `styles/error_page.css`, `error_page_overrides.css`, `noscript.css` are the error pages' blocks, dedented and identical in each page, the per-language text switches becoming lookups in a `<script type="application/json" class="pageText">` block (`errors_equiv.js`: 224 page × language × app/site cases, 0 differ); `scripts/loading_check.js` is new, the capture-phase listener that replaces the handlers. 15 entries changed: `language.js`, `unlocked.js` and `common.css` equal to their new `src/` bytes (the two run-time `style=` attributes, now a class and a CSSOM write); `index.html` and the 8 error pages identical once versions and SRI are normalised and each moved block is read as its tag (`index.html`: the 125 elements that carried `onerror` / `onload` carry `data-loading-check`, same elements, events and order, `handler_groups.js`); the slate, output and service workers identical but for the 13 new FILES-table entries and the template versions. `errors/_maintenance.html` (build-only, never published) is deleted. The files the error pages load are cached like the two error pages the service worker caches (golden's new precache check fails on the snapshot before that, 13 problems). Standalone `f4c0e375…`, explained by `p11b_standalone.js`: one more inline script (`loading_check.js`), the moved blocks dedented, the FILES tables + 13 entries, the same three source edits, and `boot.css`'s five image URLs now inlined as `data:` URIs: the old page left them relative (`url("./images/logo_small.svg")` ×4, `logo_big.svg` ×1), which resolves to nothing beside a standalone file. A mutation of one byte in each kind of file makes each tool fail. No fixture moved but the one added, below; golden GREEN on both under the tightened policy, 0 violations in the page, the workers, the service worker and the 10 error pages (P11b) |
| 2026-12-11 | Node build, content versions | the A-24 key-store fix: the 25th word gets its own IV and the wallet record a format version (`scripts/wallet.js`, `wallets.js` only). Still 203 published, none added or removed. 16 entries moved, each explained by `D:/tmp/accio_p11c/p11c_moves.js` (a scratch tool, run against a snapshot of `c06b8f3`): `wallet.js` and `wallets.js` equal to their new `src/` bytes; `index.html`, the 8 error pages, `boot_globals.js`, `error_globals.js` and the slate, output and service workers identical once versions, SRI hashes and checksums are normalised. The tool no longer takes a normalised value on trust: in each build every FILES table is identical, every `Checksum` is the sha512 of the file it names and every `?N` is its path's `Version` (164 checksums, 520 cache-busters). Standalone `10a9e42b…`: the two scripts inlined once each, old text gone, the rest byte-equal (nothing in the standalone page is normalised: its versions are 0, its checksums null). A mutation of one byte in each kind of file, including inside a checksum and a cache-buster, makes the tool fail (16 of 16). Fixtures moved, see below; golden GREEN on both, with the new keystore phase (P11c) |
| 2026-12-12 | Node build, content versions | the UI pass (P12): theme fixes in `styles/accio.css` and `unlocked.css`, the wallet colour handed to the stylesheets as `--wallet-color` (`scripts/unlocked.js`), the experimental badge and the privacy-policy links (`index.html`, three keys in each of the five translated catalogs), the IE conditional-comment `<style>` blocks deleted (`index.html`, `errors/_layout.html`), a whitespace-only re-indent in `scripts/boot.js`, an unused build input and a comment in `build/`. Still 203 published, none added or removed. 19 entries moved, each explained (scratch: `D:/tmp/accio_p12/`; the per-build half by R11c's `D:/tmp/accio_r11c/r11c_moves.js`): in each build every FILES table identical, 164 checksums and content versions, 19 template versions, 521 cache-busters and 227 `integrity` values re-derived; `boot_globals.js`, `error_globals.js` and the slate, output and service workers equal once those are normalised; `accio.css` and `unlocked.js` equal to their `src/` bytes; `unlocked.css` one line added; `boot.js` identical with whitespace ignored (acorn tokens identical); the 8 error pages 53 lines removed each (the IE blocks) and nothing else; `index.html` those blocks, the badge, the Privacy section and the cookie notice's link; `languages.js` the three new keys in each translated catalog, every other key, value and order unchanged. Standalone `ed2d7a58…`, the same bytes from two builds. No fixture moved; golden GREEN on both |
| 2026-12-12 | Node build, content versions | the Nostr rail's core (P13-1): `scripts/nostr-tools-2.26.1.js`, `nostr_protocol.js`, `nostr_rail.js` and `nostr-tools license.txt` added, so 203 → 207 published, none removed. 14 entries moved, each explained by `D:/tmp/accio_p13_1/p13_1_moves.js` (R11c's per-build checks reused, the move rules new; run against a snapshot of the untouched `src/` at `80decb1`): in each build every FILES table identical, 168 checksums and content versions, 19 template versions, 524 cache-busters and 230 `integrity` values re-derived; the four new files equal to their `src/` bytes; the FILES table the old one with the four entries inserted (the scripts after `interaction.js`, the licence after jsQR's) and nothing else; `index.html` the three `<script>` tags inserted after `interaction.js`'s; `boot_globals.js` the `nostr-tools` attribution inserted after normalize.css's; the 8 error pages, `error_globals.js` and the slate, output and service workers equal once FILES / `?N` / SRI are normalised. Standalone `0e04ca61…`: taking out the three inlined scripts (once each), the four entries from each of its 3 FILES tables and the attribution leaves the old page byte for byte; the same bytes from two builds. A mutation of one byte in each kind of file makes the tool fail (14 of 14, with the manifest re-made from each mutated tree, so the move rules catch it and not a stale manifest). One fixture key added, below; golden GREEN ×4 (hosted and standalone, twice), 0 CSP violations with the bundle loaded |
| 2026-12-13 | Node build, content versions | the Nostr rail wired into the page (P13-2): no file added or removed (207 published). 22 entries moved, each explained by `D:/tmp/accio_p13_2/p13_2_moves.js` (P13-1's per-build checks reused, the move rules new; run against the P13-1 snapshot and `src/` at `69fe345`): in each build every FILES table identical, 168 checksums and content versions, 19 template versions, 524 cache-busters and 230 `integrity` values re-derived; the FILES table the same entries and flags; the 7 changed copied files (`api.js`, `nostr_rail.js`, `wallets.js`, `send_payment_section.js`, `settings_section.js`, `styles/settings_section.css`, `privacy_policy.txt`) equal to their `src/` bytes old and new; `languages.js` each language's Text equal to its catalog's, old and new, and nothing else moved; `index.html` one hunk, equal to `src/index.html`'s with its `{{t.html}}` / `{{dt.html}}` tags rendered by the tool's own escape; the 8 error pages, `boot_globals.js`, `error_globals.js` and the slate, output and service workers equal once FILES / `?N` / SRI are normalised. Standalone `ba6b9b7d…`: its 45 line hunks are exactly the copied scripts', the stylesheet's, `index.html`'s and `languages.js`'s, the privacy policy's `data:` URL re-encoded in both places, its 3 FILES tables unchanged; the same bytes from two builds. One byte changed in each kind of file makes the tool fail (18 of 18, the manifest re-made from each mutated tree). No fixture moved; golden GREEN ×4 with the nostr phase, 0 CSP violations |
| 2026-12-14 | Node build, content versions | two send-dialog fixes (P13b): `nostr_rail.js` (a chosen file consumes the pending send) and `api.js` (one `.catch(reject)` inserted after the dialog's wait), no file added or removed (207 published). 16 entries moved, explained by `D:/tmp/accio_p13b/moves_p13b.js` (R13's `moves_r13.js` with the move set narrowed to the two scripts): in each build all 205 FILES entries, the 5 FILES tables, 524 cache-busters and 290 `integrity` values re-derived from `src/`; `src/` differs in exactly the two scripts, which equal their `src/` bytes old and new; every other moved entry (`index.html`, the 8 error pages, `boot_globals.js`, `error_globals.js`, the slate, output and service workers) equal once FILES / `?N` / SRI are normalised. Standalone `97362054…`: the old page with the two scripts swapped, byte for byte; the same bytes from two builds. One byte changed in each kind of file makes the tool fail (19 of 19, the manifest re-made from each mutated tree). No fixture moved; golden GREEN ×4 with the nostr phase steps 2b, 6e, 6f and 7d, 0 CSP violations. R13b explained the move again with a tool of its own (`D:/tmp/accio_r13b/moves_r13b.js`): the `5b09309` tree with only the two scripts replaced builds this oracle and standalone byte for byte, and each moved entry other than the two scripts equals its old bytes once the two scripts' hashes are mapped back and `?N` / FILES versions are blanked |
| 2026-12-17 | Node build, content versions | fixes found by a rehearsal before the first install: the Nostr rail against strict and hostile relays (`nostr_rail.js`, `nostr_protocol.js`, `settings_section.js`), `wallets.js` (the storage prompt not waited for, change password saving one wallet after another), the cookie notice on narrow screens, the switches, the badge and a focus ring (`accio.css`, `cookie_acceptance.css`, `section.css`), 78 new keys and about 35 corrected strings in the translated catalogs (`languages.js`), the send placeholder (`index.html`); the standalone's privacy link points at the hosted site. No file added or removed (207 published). 22 entries moved: six changed copied files equal to their `src/` bytes, and the 16 rendered ones (`section.css`, `languages.js`, the pages, globals and workers that carry versions and SRI hashes). The fixtures did not change. |

The fixtures were recorded on 2026-12-03 from the vendored upstream tree plus the `patches/`
overlay; that tree became `src/` the same day.

### Fixture history

| Date | Why the fixtures moved |
|---|---|
| 2026-12-03 | first recording, on the untouched tree (P2) |
| 2026-12-06 | the compact slate format was deleted (P8b), so the three keys that pinned it went: `proof_address_compact`, `proof_address_uncompact_mqs_flag`, and `parse.lengths.mqs` (52). Two keys came in, each recorded on the **untouched** tree first and unchanged by the deletion: `proof_address_v4` (the 52-char rejection restated for V4) and `coinbase` (probe 9). No other key moved, byte for byte, on either network |
| 2026-12-10 | one key added, `proof_address_v4.read_back_json` (the V4 slate as JSON: `raddr` / `saddr` in hex, read back to slatepack addresses), recorded on the **untouched** tree first and unchanged by the inline-code move. No other key moved, byte for byte, on either network (P11b) |
| 2026-12-12 | one key added, `nostr` (probe 11), on both networks (P13-1). It cannot be recorded on the untouched tree: the rail is new. Its outside value is the four npubs in `external.json` (`nostr_npub_seed_a`, `nostr_npub_seed_b` per network, added keys only), from `nostr_identity.js`; its other values are held by the hard checks in `run.js` and by four mutations of `nostr_rail.js`, each RED (the network labels swapped, the wrap marked seen only after a microtask, the payment's dispatch awaited, the budget removed). No other key moved, byte for byte, on either network |
| 2026-12-11 | one key added, `keystore` (probe 10), on the new fixture `keystore_v1_<net>.json` (see *The key-store fixture*). Its `v1_open` half was recorded on the **untouched** tree first (`c06b8f3`) and did not move with the A-24 fix; `v2_encrypt`, `v2_open`, `migrate` and `reject` exist only from the fix on, recorded with it. No other key moved, byte for byte, on either network (P11c) |

## The Nostr identity

`nostr_identity.js` recomputes the npubs probe 11 records, loading none of Accio's code: its own
keychain (HMAC-SHA512 keyed `IamVoldemort`, non-hardened BIP-32 children), BLAKE2b (RFC 7693,
keyed, checked against the RFC's and the reference implementation's vectors) and bech32, and Node's
`crypto` for secp256k1 and Ed25519. The key is the child at `m/0/3/0`, hashed with BLAKE2b-256 keyed
`Accio Nostr identity v1 mainnet|testnet`; the npub is the bech32 of its x-only public key. Its
positive control: the same code gives seed A's slatepack address at `m/0/1/0`, which must equal
the one grin-wallet printed into `external.json`, and seed A's master key must equal the recorded
`xprv_a`.

```bash
node nostr_identity.js         # the four npubs and the control values, as JSON
node nostr_identity.js check   # compared with external.json and the fixtures; exit 1 on a difference
```

## The key-store fixture

`fixtures/keystore_v1_<net>.json` holds four wallet records the **untouched** app (`c06b8f3`, before
the A-24 fix) wrote itself, through its create screen and three Recovers, never built by hand: the
created wallet (a fresh seed, drawn after the RNG shim is reseeded with `keystore-v1`), seed A with
a 40-byte ASCII 25th word (longer than the seed, so the whole seed is under the XOR), seed A with a
short non-ASCII word (`grïn€`, stored as UTF-8), and seed B as a plain Grin wallet. The records are
dumped raw from IndexedDB with their types kept (`{"$type":"Uint8Array","hex":…}`), with the
per-browser pepper and the password; loading them back goes through the app's own
`Database.saveResult`. The recording tool was a scratch script driving `keystore.js` the same way the
keystore phase does. Re-record only on a **pre-fix** tree: on today's build the screens write
version-2 records, and the version-1 path would lose its test. The words and the password are in
`keystore.js`; seeds A and B are the published test vectors, so these records are secret to nobody
and must never hold funds.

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
