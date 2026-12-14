# Accio theme audit — what the screens actually render

The theme ("Orbital Dawn", `src/styles/accio.css`) is one override sheet loaded after the 21 base
stylesheets, which keep upstream's light look. A base rule that the theme does not restate shows
up only on screen: black text on a navy panel, a violet control, a label leaking out of a hidden
row. This audit renders the screens and reads the colours the browser computed, so it finds those
without anyone matching selectors by hand.

It proves nothing about the money path; that is `../golden/`.

## Running

Needs what golden needs (Node ≥ 22, the Playwright `chrome-headless-shell`, no npm install) and a
built site (`../golden/node_snapshot.sh <workdir>` gives one in `<workdir>/site`).

```bash
cd web/052_accio/test/ui
node run.js <built site dir>                       # desktop 1366, mobile 390, narrow 320
node run.js <dir> --viewport mobile --shots <dir>  # one width, a PNG per screen
node run.js <dir> --json <file>                    # every finding, machine-readable
```

Exit 0 = GREEN, 1 = findings (one line each, with the screens it was seen on), 2 = a screen could
not be reached. One run of all three widths takes about six minutes; it uses one browser, so it
can run beside one golden run. Run it after any change to a stylesheet, to `index.html` or
`errors/_layout.html`, or to a script that builds markup.

## What it does

For each width: a first visit (each notice, then the cookie notice), then a returning visitor
through create, the new passphrase, the wallet (and the expanded wallet list on narrow screens),
the wallet scrolled, Account, Settings, Log and About (each also scrolled to the end), Send,
Settings again with Nostr and "Require Payment Proof" on (its status with the npubs), Send with
Nostr on refusing a bare name, Recover and the unlock screen, then the 404, 503 and generic
error pages. The browser reaches only 127.0.0.1, so the node and listener notices of an offline
wallet appear and are dismissed, and the Nostr status says it isn't connected.

On each screen `audit.js` runs once on the whole page, then once per on-screen control with the
mouse over it, and once with keyboard focus on it. It reports:

| Kind | Fails when |
|---|---|
| `contrast` | text, a field's value or placeholder is under 4.5:1 (3:1 when large), or an icon glyph drawn by `::before` / `::after` is under 3:1, against the background composited from its ancestors, every gradient stop tried |
| `violet` | upstream's violet is in any colour, background, border, gradient, fill, stroke, outline or shadow |
| `teal` | a teal background |
| `light` | a near-white background on anything larger than 40 × 24 px |
| `leak` | text painted inside the viewport under an ancestor that is `visibility: hidden` |
| `inline` | a colour set in an element's own style (a script's `.css()` or `style.x` write), which outranks every stylesheet. A colour the theme should show is handed over as a custom property instead (`--wallet-color`). Found whatever the colour is |
| `scheme` | the page's root `color-scheme` is not dark, so the browser draws its own parts (scrollbars, a select's list) light. Checked once per screen, not per control |

Exempt, on purpose: disabled controls (WCAG exempts them; the wallet list is disabled while a
dialog is open), a toggle's knob (smaller than the `light` threshold), and anything faded below
10 % opacity.

## Limits

- Only the screens above. A dialog or a section state it does not open (a transaction's details,
  a payment-proof dialog, the QR camera) is not audited; audit acceptance item 3 lists them for a
  person.
- A wallet's colour is random (`Wallet.getRandomColor`), so each run sees a different one. The
  theme shows it as a stripe of fixed lightness where the browser supports relative colours.
  On a build that fills the row with it, the `contrast` and `violet` findings there depend on
  the colour drawn, so their number changes from run to run; `inline` fails on every run.
- Contrast against an image (the dawn gradient behind the lock screen is a `body` background) is
  taken against the page colour under it, not the gradient.
- It checks colour and visibility, not layout: overlaps and clipping need the screenshots
  (`--shots`).
