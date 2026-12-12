# What `src/` changed from upstream

Until 2026-12-03 Accio was upstream's wallet (`mwcwallet.com` @`adef11da`) vendored unedited
in `vendor/`, plus a 19-file **overlay** in `patches/` that the build copied on top by
whole-file replacement. Both are now `src/` (see [`../PROVENANCE.md`](../PROVENANCE.md)), and
this file — formerly `patches/README.md` — is the record of what the overlay changed. `src/`
is edited in place from here on; this table is not kept up to date with later edits. The three
PHP rows were deleted with PHP (2026-12-03): their content lives on in `src/i18n/*.json`
(already branded), `src/site.json` and `src/errors/_layout.html`.

Every place an overlaid file departed from upstream is marked in `src/` with the literal
string `ACCIO PATCH`, followed by what it does and why (`grep -rn 'ACCIO PATCH' src/`). A
marker in a published file is a published byte, so markers leave together with other changes
to the build output, not on their own. The R8 review is why markers existed: an unmarked
`scripts/check_for_updates.js` with six rewritten URLs had never been read by anyone but its
author. Formats with no comment syntax that stays out of the output (plain `.txt`, SVG) carry
no marker; the table records them instead. **Six markers are left** (2026-12-06: three in
`index.html`, one each in `scripts/consensus.js`, `site.webmanifest` and `styles/accio.css`): the
strings pass dropped the marker word from every block it rewrote, keeping the comment beside it,
so a ❌ in the second column can also mean *marker dropped*, as that row says.

| File | Marked inline | Why it is here |
|---|---|---|
| `backend/language.php` | ✅ | brand phrase map + branding of the translation table |
| `backend/resources.php` | ✅ | SVG-only icon lists, the licence file entry, the upstream credit, the `$files` entry for the theme, and `THEME_COLOR` / `BACKGROUND_COLOR` |
| `errors/template.php` | ✅ | one added line — the theme, so the eight error pages nginx serves are the same wallet |
| `index.html` | ✅ | Grin-only wallet-type select, Donate removed, the theme linked last (the dead MWC/Epic font notes went with the fonts, 2026-12-04). Since 2026-12-06 also: the cookie banner names the two cookies, the boot script's extension locale block is gone, the copyright / `author` / `rightsHolder` metas name this project. 2026-12-10: the banner names one cookie (`accio_session`), and the SMAZ `<script>` tag is gone. Later that day (rebuild P11b) no inline code is left: the head script, the loading-text script and the bottom script are `<script src>` tags for `scripts/boot.js`, `boot_loading_text.js`, `boot_globals.js` (plus `loading_check.js` after `boot.js`), the `<style>` is a `<link>` to `styles/boot.css`, the `<noscript>` style a `<link>` to `styles/noscript.css`, and the 148 `onerror=` / `onload=` handlers are `data-loading-check="error"` / `"error load"` attributes. The IE conditional-comment `<style>` blocks stay: they are comments to every other browser 2026-12-12 (rebuild P12): the experimental badge (`p.experimental`, D19), a Privacy section in About and a link in the cookie notice to `privacy_policy.txt` (A-33), the IE conditional-comment `<style>` blocks deleted. |
| `styles/accio.css` | ✅ | **added, not replaced.** "Orbital Dawn" — the Accio theme. Loaded last so it beats upstream's colours on source order; nothing in `styles/` is edited, so the upstream diff stays readable 2026-12-12 (rebuild P12): the header rewritten (no vendor, pin or overlay left to describe); `color-scheme: dark`; the wallet colour as a stripe; ink on the focused dialog button and the pressed Create / Recover; `--acc-hint` for placeholders and log timestamps; the badge and the privacy links; a hidden row's button label kept hidden. |
| `scripts/about_section.js` | ❌ *(markers dropped 2026-12-06; the comments stay)* | our source-code and contact links; since 2026-12-06 the contact sentence is written as "open an issue" here, the copyright line names this project with upstream's credit, and the extension wording branches are folded |
| ~~`scripts/check_for_updates.js`~~ | — | **deleted 2026-12-04** (rebuild P6) with its stylesheet, notice bar and setting. It was: our repository; the standalone no longer checks |
| `scripts/consensus.js` | ✅ | Grin is the wallet type and nothing else is consulted. Upstream's resolution (`getWalletTypeUpstream()`, with the `DEFAULT_WALLET_TYPE` patch and its marker) and every Epic arm were **deleted 2026-12-05** (rebuild P7), then every MWC arm and `MWC_WALLET_TYPE` itself (rebuild P8). `GRIN_WALLET_TYPE` is the literal `1` — stored in every wallet record, pinned by `build/test/wallet_type.test.js` |
| `scripts/language.js` | ❌ *(markers dropped 2026-12-06; the comments on `SOURCE_CODE_URL` / `CONTACT_URL` stay)* | the client twin of the brand map, **deleted 2026-12-06** with every literal it rewrote changed to its final text; what stays is `SOURCE_CODE_URL` and `CONTACT_URL`. 2026-12-10: `setCookie()`, its two calls, `COOKIE_NAME` (`__Host-Language`) and `COOKIE_MAX_AGE` deleted — nothing read the cookie; the language choice lives in local storage. Later that day (rebuild P11b): a raw-data argument's `<span>` carries the class `rawDataArgument` (`styles/common.css`) instead of a `style="word-break: break-all;"` attribute, which the CSP refuses |
| ~~`scripts/logo.js`~~ | — | **deleted 2026-12-04** (rebuild P6) with `tetris.js`, glMatrix, `models/`, `shaders/` and their stylesheets. It was: the 3D MWC mark never initialises |
| ~~`scripts/mqs.js`~~ | — | **deleted 2026-12-06** (rebuild P8b) with the V2/V3 and compact slate formats, the last code that read it. It was: the MQS transport cut to a stand-in (S9 pass 1, then `sendRequest` / `isValidAddressWithHost` 2026-12-05, rebuild P8), keeping `ADDRESS_LENGTH` (52, wire format) and two throwing codecs for the compact format |
| `scripts/node.js` | ❌ *(markers dropped 2026-12-06; the comments stay)* | our nodes first in both failover lists — `api.grin.money`, then (mainnet, 2026-12-06) `api.grinnode.org`. 2026-12-09: `api.grinily.com`, `testapi.grinily.com` and `test.us-ea.st` dropped from upstream's part of the lists (probed 2026-12-06 and again 2026-12-08: the two grinily hosts present a certificate for another name, so a browser refuses them; `test.us-ea.st` answers at tip height 0, unsynced), operator decision |
| `site.webmanifest` | ✅ | SVG icon, Grin-only protocol handlers |
| `privacy_policy.txt` | ❌ *(plain text — a marker would be user-visible)* | rewritten end to end for Accio: self-custody, and what the `/tor/` and `/listen` rails relay. 2026-12-06: names the two cookies, says a relayed slate is readable by the server, and names CoinGecko as the third party asked once prices are turned on. 2026-12-10: names the node as able to link the wallet's outputs to the visitor's IP, says a payment proof carries both parties' proof addresses, and names one cookie |
| `images/logo_big.svg` | ❌ *(SVG)* | **Duo** wordmark: the face pair + evenly-spaced `ACCIO` lettering, replacing the MWC one |
| `images/logo_small.svg` | ❌ *(SVG)* | **Duo** pair, white on transparent |
| `images/app_icons/app_icon.svg` | ❌ *(SVG)* | **Duo** favicon / PWA icon — two ringed discs, see below |
| `images/mask_images/mask_image.svg` | ❌ *(SVG)* | Safari pinned-tab mask — **Duo** pair, alpha only |
| `favicon.ico` | ❌ *(binary)* | **replaced 2026-12-06**: the **Duo** mark at 16, 32 and 48 px (PNG entries rasterised from `app_icon.svg`), instead of upstream's bowtie |
| `apple-touch-icon.png` | ❌ *(binary)* | **replaced 2026-12-09**: the **Duo** mark, 180 × 180, rasterised from `app_icon.svg` onto an opaque `BACKGROUND_COLOR` square (iOS asks for this path with no `<link>`, paints transparent pixels black and rounds the corners itself), instead of upstream's bowtie |
| ~~`images/app_icons/app_icon-*.png`, `images/touch_icons/`, `images/tile_images/`~~ | — | **deleted 2026-12-09** (rebuild P9b): 32 PNGs of upstream's mark (20 + 8 + 4) that nothing linked since the icon lists went SVG-only, published only because `site.json` listed them. `app_icon.svg` and `mask_images/` stay |
| `scripts/application.js`, `copyright.js`, `protocol_handler.js`, `unlocked.js`, `account_section.js`, `settings_section.js`, `send_payment_section.js`, `cookie_acceptance.js`, `api.js` | ❌ *(not overlay files; edited in place 2026-12-06)* | the strings pass: literals the brand map used to rewrite now carry their final text (`setVerifySource()` names this deployment's own addresses), dead extension / mobile-app wording branches folded to the site arm, the copyright and author lines, the Recover origin radio reads "Grin wallet" / "BIP39 wallet", the Delete All Wallets warning names no device |
| `scripts/slate_kernel.js`, `transactions.js` | ❌ *(not overlay files; edited in place 2026-12-10)* | `SlateKernel`'s constructor lost its two parse branches (a `BitReader` or an object) and the throw-only `unserialize()`: every caller passes numeric features. `getWalletsDisplayTransactions()`'s `count` default was `Database.GET_ALL_RESULT` (undefined), now `GET_ALL_RESULTS`; every caller passes a count, so nothing changed at runtime |
| ~~`scripts/SMAZ-0.0.31.js`, `SMAZ-0.0.31.wasm`, `SMAZ license.txt`~~ | — | **deleted 2026-12-10** with their `site.json` entries, the attribution, the `<script>` tag, the slate worker's `importScripts` and both `Smaz.initialize` boot entries. It was: message compression for the compact slate format, which went on 2026-12-06; it was still loaded and initialised with no caller |
| `scripts/prices.js` | ❌ *(not an overlay file)* | **prices are opt-in** since 2026-12-06 (`SETTINGS_ENABLE_PRICE_DEFAULT_VALUE` is `false`): fetching them shows CoinGecko the user's IP address |
| `errors/_layout.html`, `site.json`, `i18n/*.json` | ❌ *(already counted under the PHP rows above)* | 2026-12-10: the cookie-banner key renamed (one cookie) in the five translated catalogs and in `index.html` (en-US holds only meta keys), with the five translations rewritten; SMAZ gone from `site.json`. 2026-12-06: the boot scripts' extension locale blocks gone, the copyright lines, `COPYRIGHT_YEAR` 2026, the licence path; seven extension-only keys out of the catalogs, nine keys renamed or re-translated (each new translation listed for review in the community beta). 2026-12-09: the last three extension-only keys out (the extension's description, its website-API notice, "Website API integration"), and the delete warnings re-translated where they said a wallet can be restored *only after* it is deleted: "Each wallet …" and "This wallet can only be recovered by using its passphrase once it's been deleted." in cs-CZ, "This wallet …" in zh-CN |
| `errors/_layout.html` | ❌ *(edited in place 2026-12-10, rebuild P11b)* | no inline code: its head script is `scripts/error_boot.js` plus a `<script type="application/json" class="pageText">` block holding the page's title, heading and message in every language (built by `build/lib/fragments.js` → `page_text_json`); its heading, message and bottom scripts are `scripts/error_heading.js`, `error_message.js`, `error_globals.js`; its three `<style>` blocks are `<link>`s to `styles/error_page.css`, `noscript.css` and `error_page_overrides.css`. The per-language `switch` statements the build used to write into each script are lookups in that block 2026-12-12 (rebuild P12): the IE conditional-comment `<style>` blocks deleted; the note beside the theme link made true. |
| ~~`errors/_maintenance.html`~~ | — | **deleted 2026-12-10** (rebuild P11b). Its code is `scripts/error_maintenance.js`; the 503 page carries a `<script src>` tag for it instead. It was: the 503 page's inline script, which turns the heading and message to the maintenance wording |
| `site.json` | ❌ *(JSON)* | 2026-12-10 (rebuild P11b): the 13 files below listed in `files` (all cached by the service worker except `noscript.css`, which loads only with scripting off: `errors/error.html` and `503.html` are cached, so what they load must be), the 7 that need build-time values in `templates`, `errors/_maintenance.html` out of `build_only` |
| `scripts/wallet.js`, `wallets.js` | ❌ *(not overlay files; edited in place 2026-12-11, rebuild P11c)* | **the key store's format** (audit A-24): upstream encrypts the seed and the BIP39 25th word under one AES-GCM key **and one IV**, so the two ciphertexts XOR to seed ⊕ word. The word now has its own 32-byte IV, and a wallet record gains two fields, `BIP39 Salt Initialization Vector` and `Encryption Version` (absent or 1 = upstream's format, 2 = ours). `Wallet.open` picks the word's IV by the version and refuses a malformed shape with "Invalid wallet."; `Wallet.newEncryptionParameters()` draws salt and both IVs; `Wallets.unlock` re-encrypts upstream-format records before it sets the password, in one transaction; change password writes version 2; `saveWallet` and `getWalletFromResult` carry both fields. Same PBKDF2, pepper, lengths and WebCrypto call. **A record written by this build does not open in upstream's wallet** if it has a 25th word (upstream decrypts the word with the seed IV and answers "Incorrect password."); one without a word does |
| `scripts/unlocked.js` | ❌ *(not an overlay file; edited in place 2026-12-10, rebuild P11b)* | a wallet button's colour is set with jQuery `.css()` after the button is built, not as a `style=` attribute in the markup string, which the CSP refuses 2026-12-12 (rebuild P12): the colour is handed over as the `--wallet-color` custom property instead of `background-color`, so the stylesheets decide how it shows (the base sheet fills the row, the theme draws a stripe). |
| `styles/unlocked.css` | ❌ *(not an overlay file; edited in place 2026-12-12, rebuild P12)* | a wallet button's fill is `background-color: var(--wallet-color)`, the colour `unlocked.js` hands over; it was an inline style set by the script |
| `styles/common.css` | ❌ *(not an overlay file; edited in place 2026-12-10, rebuild P11b)* | one rule added, `span.rawDataArgument { word-break: break-all !important; }`, for `language.js`'s raw-data span |
| `scripts/boot.js` | ❌ *(added 2026-12-10, rebuild P11b; a template)* | `index.html`'s head script, moved byte for byte (dedented): the boot code that runs before anything else, including `processLoadingError` 2026-12-12 (rebuild P12): one block re-indented to its depth, whitespace only (acorn tokens identical). |
| `scripts/loading_check.js` | ❌ *(added 2026-12-10, rebuild P11b)* | new: one capture-phase `error` / `load` listener on `document` that calls `processLoadingError` for an element marked `data-loading-check`, as the `onerror=` / `onload=` handlers did. Loaded right after `boot.js`, before any marked element |
| `scripts/boot_loading_text.js` | ❌ *(added 2026-12-10, rebuild P11b; a template)* | `index.html`'s loading-text script, moved byte for byte (dedented) |
| `scripts/boot_globals.js` | ❌ *(added 2026-12-10, rebuild P11b; a template)* | `index.html`'s bottom script, moved byte for byte (dedented): the build-time globals, the `FILES` table among them |
| `styles/boot.css` | ❌ *(added 2026-12-10, rebuild P11b; a template)* | `index.html`'s `<style>`, moved byte for byte (dedented); its five image URLs gain a leading `.` to resolve from `styles/` |
| `styles/noscript.css` | ❌ *(added 2026-12-10, rebuild P11b)* | the `<noscript>` style of `index.html` and of the error pages (the two were identical) |
| `scripts/error_boot.js` | ❌ *(added 2026-12-10, rebuild P11b; a template)* | the error pages' head script, moved (dedented); the title `switch` became a lookup in the page's `pageText` block, read once into `PAGE_TEXT` |
| `scripts/error_heading.js` | ❌ *(added 2026-12-10, rebuild P11b)* | the error pages' heading script; its `switch` became a lookup in `PAGE_TEXT` |
| `scripts/error_message.js` | ❌ *(added 2026-12-10, rebuild P11b)* | the error pages' message script; its `switch` became a lookup in `PAGE_TEXT`, with the app's wording (`app_message`, the 503 page only) when `isApp()` |
| `scripts/error_globals.js` | ❌ *(added 2026-12-10, rebuild P11b; a template)* | the error pages' bottom script, moved byte for byte (dedented) |
| `scripts/error_maintenance.js` | ❌ *(added 2026-12-10, rebuild P11b)* | the 503 page's script, from `errors/_maintenance.html`, moved byte for byte (dedented) |
| `styles/error_page.css` | ❌ *(added 2026-12-10, rebuild P11b; a template)* | the error pages' main `<style>`, moved byte for byte (dedented) |
| `styles/error_page_overrides.css` | ❌ *(added 2026-12-10, rebuild P11b)* | the error pages' last `<style>` (the `errorHide` / `errorShow` classes that hide the loading indicator and show the message dialog), moved byte for byte (dedented) |
| `Upstream wallet license.txt` | ❌ *(licence text — must stay verbatim)* | **added, not replaced.** Named `MWC Wallet license.txt` until 2026-12-06 (renamed, bytes unchanged). Byte-identical to upstream's `LICENSE` (now `../LICENSE-upstream.txt`); it is what the upstream credit in `ATTRIBUTIONS` links to, and MIT requires it be retained |

## The mark is a pair ("Duo"), and the pairing is a security property

All four SVGs draw the **same Grin glyph twice**. This is not decoration. Accio's icon used to be
`0z0_media/logo_favi/grin_violet.svg` and Fidelius's is the *same path data* in green — so at 16 px
both were one coloured disc, and hue is the first signal to fail on dark chrome or for a
colour-blind viewer. The two wallets have **opposite custody models** (051 holds keys server-side,
052's live in the tab), so a mis-click means typing a passphrase into the wrong trust domain.

⚠ **What must survive any redraw is the SILHOUETTE, not the faces.** Two faces inside one disc — the
obvious way to draw "duo" — restores the exact circle Fidelius has and throws the distinction away.
`app_icon.svg` therefore uses **two discs**, and its geometry is load-bearing:

- `r_black 56.16`, `r_violet 49.14`, centres **105.62** apart. The front black ring lands **0.32**
  clear of the back violet edge, so the discs kiss without biting. **Any closer and the front disc
  eats the back glyph's smile** — the glyph fills 86% of its disc, so there is no room to overlap.
- Content reaches radius **108.97** of the 122 half-canvas — fills the square, clear of an
  adaptive-icon crop. The manifest declares `purpose: "any"`, *not* `maskable`.
- Below ~24 px the monogram is mud in any two-face mark. That is accepted: the double-lobe
  silhouette is what does the work there. Judge a redraw at 16 px, not at 128.

`mask_image.svg` is `<link rel="mask-icon">` — Safari renders **alpha only**, one flat tint. It
carries no `fill` attributes and no discs (a disc would flatten to a solid blob and hide the faces),
and the pair sits **side by side, never overlapping** — merged ink is one shape, not two.

Regenerate with `scratchpad/gen_duo_marks.sh`-style extraction rather than retyping: the glyph `d`
is 1206 chars and is lifted verbatim from the house mark. **Rebuild, never copy onto the VPS** —
each of these is served with an SRI hash; the build computes it, and its version, from the
file's bytes.

## The theme is one file

"Orbital Dawn" is `styles/accio.css` plus three one-line hooks: the `<link>` in `index.html`,
the same `<link>` in `errors/_layout.html`, and the `files` entry in `src/site.json`.
Upstream's 21 stylesheets were **not** edited for it. The sheet repeats upstream selectors
verbatim and wins on source order. It stays a separate sheet loaded last (decided in the 2026-12-12
UI pass): folding it in would rewrite every colour-bearing base sheet for no change on screen, and
`test/ui/` now renders every screen and fails on what a missed rule looks like (low contrast,
upstream violet, a light panel, a label leaking out of a hidden row).

Three things a reviewer should hold on to:

- **It must stay the LAST stylesheet.** Moved above any link it overrides and the theme
  silently half-applies. Both `<link>`s carry a marker saying so.
- **The failure mode is loud, and that is the point.** If a base selector is renamed, our
  rule stops matching and a violet control appears on screen, which `test/ui/` fails on.
  Compare a `sed`-based reskin, which fails by exiting 0 on an address that never fired.
- **Retuning is a token edit.** The `:root` block at the top maps upstream's 62 hardcoded
  colours onto ~20 tokens; the rules below it are plumbing. The build recomputes the
  file's SRI and version, so a retune touches no other file.

Two traps the 2026-08-16 review found the hard way, both of which had shipped into this file:

- ⚠ **A quiet button that upstream leaves to the default is the flip's blind spot.** Upstream's
  base is `background: #6000D5; color: white`; the menu rail and the language picker override
  *only* the background, because white was legible on violet and on the rail alike. Our base ink
  is dark — it sits on a light accent fill — so every one of those inherited near-black onto
  near-black, and the main navigation was invisible until hovered at 1.2:1. A colour-coverage
  sweep cannot see this: it looks at selectors upstream *sets* a colour on, and the bug is
  upstream setting **none**. After an upstream bump, re-resolve `color` / `background` /
  `box-shadow` **per property, per button**, and look for any rule ending in `button` that sets
  a background but no colour.
- ⚠ **Do the arithmetic on the ground gradients.** "Centred below the viewport" is not a check.
  Colour reaches only `last-stop × ry` back from the centre, so the original values put the
  entire dawn at `y ≥ 110%` — off screen. All three gradients rendered as nothing, the page was
  flat navy, and it looked completely intentional. The numbers now carry their own arithmetic in
  a comment; keep it correct if you touch them.

And one shape rule: **a hairline on a sized box is an `inset` box-shadow, never a `border`.**
Upstream sets `box-sizing: content-box`, so a border on the message dialog — sized
`width: calc(100% - …)` — pushed it 2px past its parent, on the screen that shows seed phrases.

There is **no operator switch for the theme** and there should not be one: a per-deploy
visual variant doubles the acceptance surface for a build nobody watches run, and would make the served
tree harder to verify against its build (audit A-12).

## What must never be done

⚠️ **Changing `Consensus.GRIN_WALLET_TYPE` from `1`.** It is stored data, not a label: every
wallet and transaction record in a browser's IndexedDB carries it and the wallet loader selects
records by it, so another value hides every wallet the browser already holds
(`../build/test/wallet_type.test.js` pins it).

⚠️ **Renaming another chain's code to Grin.** The MWC paths were **deleted**, not renamed
(2026-12-05): MWC and Grin were different chains in this code (different HRPs, emission,
address types), and a rename would have left a wallet silently running MWC consensus under a
Grin label. The V2/V3 and compact slate formats and `mqs.js` went the same way (2026-12-06):
deleted, one subsystem at a time, under the golden tests (`../test/golden/`). Only the V2
serialize arms of `SlateOutput` / `SlateKernel` stay, because the mining API's `build_coinbase`
answer uses them (golden probe 9). Any non-Grin code found later goes the same way.

Deleting cannot introduce a cryptographic bug the way rewriting can. **Never rewrite the
browser crypto** — that is 128k audited, shipping, hardware-wallet-compatible lines, and
rewriting them discards the entire reason this upstream was chosen.
