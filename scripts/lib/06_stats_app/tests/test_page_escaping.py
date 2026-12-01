"""The public pages' own render code over hostile data.

ecosystem.json carries what community nodes answered about themselves and what
the public submitted; versions.json carries the user agent every peer chose for
itself. The pages build HTML strings from them, and they share an origin with
the admin, so a field that reaches innerHTML unescaped is a takeover of the
admin session. The ecosystem test runs the page's real functions under node,
and the admin table test the real table.js (both skipped without node).
"""

import os
import shutil
import subprocess
import tempfile
import unittest

from tests import common

STATS_WEB = os.path.normpath(os.path.join(common.LIB_DIR, "..", "..", "web", "06_stats_map",
                                          "stats"))
EVIL = "<img src=x onerror=alert(1)>"

# The page functions the harness loads: every helper the three render functions call.
PAGE_FUNCTIONS = ["esc", "count", "rowState", "utcStamp", "stateIcon", "percent", "uptimeTip", "uptimeHtml",
                  "isStale", "manualTag", "expiryClass", "expiryLabel", "renderDnsSeeds",
                  "renderExternalNodes", "marketHtml", "renderServices"]

HARNESS = "const PAGE_FUNCTIONS = " + repr(PAGE_FUNCTIONS).replace("'", '"') + ";\n" + r"""
const fs = require('fs');
const src = fs.readFileSync(process.argv[2], 'utf8');
function grab(name) {
  const start = src.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('missing ' + name);
  let i = src.indexOf('{', start), depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) break;
  }
  return src.slice(start, i + 1);
}
const els = {};
global.document = { getElementById: id => (els[id] = els[id] || {
  innerHTML: '', classList: { add() {}, remove() {} } }) };
global.STALE_AFTER_S = 2 * 3600;
eval(PAGE_FUNCTIONS.map(grab).join('\n') +
     ';global.R = { renderDnsSeeds, renderExternalNodes, renderServices };');
const evil = process.argv[3];
// Every field P5 added, hostile too: state, times, uptime, lag, sources, flags.
const extra = { state: evil, checked_ts: evil, uptime_7d: evil, uptime_30d: evil,
  blocks_behind: evil, sync: evil, expiry_source: evil, unmaintained: evil };
R.renderExternalNodes({ mainnet: [
  Object.assign({ host: evil, protocol: 'https', ok: true, response_ms: evil, tip_height: evil,
    community: true }, extra),
  { host: 'n.example', protocol: 'tor', ok: true, response_ms: 5, tip_height: [evil],
    blocks_behind: [evil], uptime_7d: [evil] }],
  testnet: [] });
R.renderServices([
  Object.assign({ category: evil, name: evil, url: 'javascript:alert(1)//' + evil, ok: true,
    response_ms: evil, expiry_str: evil, expiry_days: 3, since: evil, caution: evil,
    type: 'github', git_tag: evil, git_kind: 'release', git_date: evil }, extra),
  { category: 'Exchange', name: 'x', url: 'https://x.example/"' + evil, ok: true, response_ms: 3,
    uptime_7d: Infinity, checked_ts: -5 },
  { category: 'Exchange', name: 'y', url: 'https://y.example/', ok: true, response_ms: 3,
    market: { last_trade_ts: evil, volume_base: evil, base_unit: evil, deposit: evil,
      stale: evil, checked_ts: evil } },
  { category: 'Exchange', name: 'z', url: 'https://z.example/', ok: true, response_ms: 3,
    market: { last_trade_ts: [evil], volume_base: Infinity, base_unit: '<b>GRIN', deposit: 'open',
      stale: true, checked_ts: -1 } },
  { category: 'Exchange', name: 'w', url: 'https://w.example/', ok: true, response_ms: 3,
    market: 'x' + evil }]);
R.renderDnsSeeds({ mainnet: [{ host: evil, expiry_days: 3, expiry_str: evil, registered_str: evil,
  expiry_source: evil, ips: [{ ip: evil, ok: true }] }], testnet: [] });
process.stdout.write(Object.values(els).map(e => e.innerHTML).join('\n'));
"""


class EcosystemPageTest(unittest.TestCase):

    def test_hostile_rows_render_as_text(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not available")
        with tempfile.TemporaryDirectory() as tmp:
            harness = os.path.join(tmp, "harness.js")
            with open(harness, "w", encoding="utf-8") as f:
                f.write(HARNESS)
            out = subprocess.run([node, harness, os.path.join(STATS_WEB, "js", "ecosystem.js"), EVIL],
                                 capture_output=True, text=True, timeout=60, check=True).stdout
        self.assertIn("&lt;img", out)  # the hostile text is shown, as text
        self.assertNotIn("<img", out)
        self.assertNotIn('href="javascript:', out)
        self.assertNotIn('"<img', out)
        self.assertNotIn("<b>GRIN", out)
        self.assertIn("market not checked", out)  # an exchange with no market block

    def test_market_line_shows_only_validated_values(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not available")
        head = HARNESS.split("const evil")[0].replace("global.R =", "global.R2 = { marketHtml }; global.R =")
        script = head + """
const m = { last_trade_ts: 1794999000, volume_base: 162077.72, base_unit: 'GRIN',
  deposit: 'open', stale: true, checked_ts: 1795000000 };
const unknown = { volume_base: 5, base_unit: 'GRIN', stale: null, checked_ts: 1795000000 };
const dead = { stale: true, checked_ts: 1795000000 };
process.stdout.write([R2.marketHtml(m), R2.marketHtml(undefined), R2.marketHtml({}),
  R2.marketHtml(unknown), R2.marketHtml(dead)].join('|||'));
"""
        with tempfile.TemporaryDirectory() as tmp:
            harness = os.path.join(tmp, "harness.js")
            with open(harness, "w", encoding="utf-8") as f:
                f.write(script)
            out = subprocess.run([node, harness, os.path.join(STATS_WEB, "js", "ecosystem.js")],
                                 capture_output=True, text=True, timeout=60, check=True).stdout
        good, none, empty, unknown, dead = out.split("|||")
        self.assertIn("last trade", good)
        self.assertIn("162,078 GRIN", good)
        self.assertIn("deposits open", good)
        self.assertIn("no trade in 30 d", good)
        self.assertIn("market not checked", none)
        self.assertIn("last trade unknown", empty)
        # A failed trades call is shown as unknown, never as trading or as "no trade".
        self.assertIn("last trade unknown", unknown)
        self.assertNotIn("no trade in 30 d", unknown)
        self.assertIn("no trade in 30 d", dead)
        self.assertNotIn("unknown", dead)


class CheckerTipHeightTest(unittest.TestCase):
    """The node check keeps only a plain integer from a node's get_tip answer."""

    def test_only_integers_pass(self):
        from gstats.checks import node
        pick = node.height_or_none
        self.assertEqual(pick({"height": 3_100_000}), 3_100_000)
        for bad in ({"height": EVIL}, {"height": [1]}, {"height": True}, {"height": -1},
                    {"height": 1.5}, {}, EVIL, None):
            self.assertIsNone(pick(bad), bad)


ADMIN_JS = os.path.normpath(os.path.join(STATS_WEB, "..", "admin", "js"))

TABLE_HARNESS = r"""
class N {
  constructor(tag, type) { this.tag = tag; this.nodeType = type; this.kids = []; this.attrs = {}; this._t = ''; }
  append(...c) { this.kids.push(...c); }
  appendChild(c) { this.kids.push(c); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener() {}
  set className(v) { this.attrs.class = v; }
  set textContent(v) { this._t = String(v); }
  get text() { return this.nodeType === 3 ? this._t : this._t + this.kids.map(k => k.text).join(''); }
}
global.document = { createElement: t => new N(t, 1),
                    createTextNode: t => { const n = new N('#text', 3); n._t = String(t); return n; } };
const { buildTable, badge } = await import(process.argv[2]);
const wrap = buildTable([
  { label: 'Type', cell: () => [badge('report', 'warn'), null, badge('new', 'good')] },
  { label: 'Msg', cell: () => process.argv[3] },
  { label: 'Zero', cell: () => 0 }], [{}]);
const td = wrap.kids[0].kids[1].kids[0].kids;
process.stdout.write(JSON.stringify(td.map(c => ({ kinds: c.kids.map(k => k.nodeType), text: c.text }))));
"""


class AdminTableTest(unittest.TestCase):
    """A cell may return several nodes (badges); none may be stringified."""

    def test_array_cells_become_nodes_and_text_stays_text(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not available")
        import json
        import pathlib
        with tempfile.TemporaryDirectory() as tmp:
            harness = os.path.join(tmp, "harness.mjs")
            with open(harness, "w", encoding="utf-8") as f:
                f.write(TABLE_HARNESS)
            table = pathlib.Path(ADMIN_JS, "table.js").as_uri()
            out = subprocess.run([node, harness, table, EVIL], capture_output=True, text=True,
                                 timeout=60, check=True).stdout
        cells = json.loads(out)
        self.assertEqual(cells[0], {"kinds": [1, 1], "text": "reportnew"})
        self.assertEqual(cells[1], {"kinds": [3], "text": EVIL})
        self.assertEqual(cells[2]["text"], "0")


class StatsPageTest(unittest.TestCase):

    def test_version_legend_escapes_the_peer_user_agent(self):
        with open(os.path.join(STATS_WEB, "js", "stats.js"), encoding="utf-8") as f:
            page = f.read()
        self.assertIn('<span class="vl-name">${esc(v.label)}</span>', page)
        self.assertNotIn("${v.label}", page)


if __name__ == "__main__":
    unittest.main()
