// index.html page script. Kept out of the page so the stats vhost's
// Content-Security-Policy can refuse inline script (script-src 'self').

const DATA_URL = "data/peers.json";

// Show peers seen within the last 30 days (matches PEER_HISTORY_DAYS in collector)
const ACTIVE_WINDOW_SEC = 30 * 24 * 3600;

const NET_COLOR = { mainnet: "#ff9900", testnet: "#00bcd4" };
// Violet — distinct from orange/cyan/green and legible on both the dark
// (#0d1117) and light (#aad3df ocean) map backgrounds. Marks one IP that
// hosts BOTH mainnet and testnet.
const DUAL_COLOR = "#c850ff";
const STD_PORTS = new Set(["3414", "13414"]);

// A peer is "dual" when its IP hosts BOTH mainnet and testnet. The collector
// emits an authoritative per-record `dual` flag (computed on the real,
// unmasked IP). Older peers.json lack it → fall back to grouping by the
// (masked) IP, which is approximate within a /24 but the best we can do.
let HAS_DUAL_FLAG = false;
let DUAL_FALLBACK = new Set();
function indexDualIps(peers) {
  HAS_DUAL_FLAG = peers.some(p => p.dual !== undefined);
  DUAL_FALLBACK = new Set();
  if (HAS_DUAL_FLAG) return;
  const nets = new Map();   // ip -> Set(networks)
  peers.forEach(p => {
    if (!p.ip) return;
    if (!nets.has(p.ip)) nets.set(p.ip, new Set());
    nets.get(p.ip).add(p.network === "testnet" ? "testnet" : "mainnet");
  });
  nets.forEach((s, ip) => { if (s.has("mainnet") && s.has("testnet")) DUAL_FALLBACK.add(ip); });
}
const isDual = p => HAS_DUAL_FLAG ? p.dual === true : (!!p.ip && DUAL_FALLBACK.has(p.ip));

// Short stable per-node label emitted by the collector (salted hash of the REAL
// IP, 4 hex). It exists because the published IP is masked to a /24: two separate
// hosts in one /24 both render as "95.216.1.x" and, since almost everyone runs the
// standard port, their rows would otherwise be identical strings. Older peers.json
// have no such field — same forward-compat pattern as `dual` above: use it when
// present, degrade silently when absent.
let HAS_NODE_ID = false;

// ── Helpers ───────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const fmtNum = (n, d=0) => {
  const [int, dec] = Number(n).toFixed(d).split(".");
  const intFmt = int.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return d > 0 ? intFmt + "," + dec : intFmt;
};
const fmt = n => fmtNum(n, 0);

const timeAgo = ts => {
  const s = Math.floor(Date.now() / 1000) - ts;
  if (s < 60)    return s + "s ago";
  if (s < 3600)  return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
};

const isIPv6 = ip => Boolean(ip && ip.includes(":"));

function maskIp(ip) {
  const v4 = ip.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/);
  if (v4) return v4[1] + ".x";
  if (ip.includes(":")) {
    const parts = ip.split(":");
    parts[parts.length - 1] = "x";
    return parts.join(":");
  }
  return ip;
}

function countryFlag(code) {
  if (!code || code.length !== 2) return "";
  const base = 0x1F1E6 - 65;
  try {
    const up = code.toUpperCase();
    return String.fromCodePoint(up.charCodeAt(0) + base, up.charCodeAt(1) + base);
  } catch { return ""; }
}

// The yellow flag with three red stripes, defined ONCE. Two things draw it from here:
// the flag beside a country name (FLAG_SVG.VN below) and the map's Vietnam fill
// (buildBasemapFC). Stripes are fractions of the flag's HEIGHT measured from the top —
// each 1/9 tall with a 1/9 gap, the set of three centred on the flag.
// ⚠ There is a THIRD copy this cannot reach: the literal <svg> in the footer's static
// HTML. It is centred correctly. FLAG_SVG.VN's stripes are generated rather than typed
// because hand-written ones sat 7.5% of the height below centre. The footer also uses a different yellow
// (#FFCD00). Aligning it is a one-line edit nobody has made yet.
const VN_FLAG = {
  yellow:  "#f9d616",
  red:     "#da251d",
  stripes: [[4 / 18, 6 / 18], [8 / 18, 10 / 18], [12 / 18, 14 / 18]],
};

// Display-only flag overrides. The yellow/3-red-stripe flag has no Unicode
// emoji, so it is rendered as an inline SVG instead of a codepoint flag.
const FLAG_SVG = {
  VN: '<svg viewBox="0 0 36 24" width="18" height="12" ' +
      'style="vertical-align:-2px;border:1px solid rgba(0,0,0,.2)" aria-label="Saigon">' +
      '<rect width="36" height="24" fill="' + VN_FLAG.yellow + '"/>' +
      VN_FLAG.stripes.map(([a, b]) =>
        '<rect y="' + (a * 24).toFixed(2) + '" width="36" height="' +
        ((b - a) * 24).toFixed(2) + '" fill="' + VN_FLAG.red + '"/>').join("") +
      '</svg>',
};
function displayFlag(code) {
  if (!code) return "";
  return FLAG_SVG[code.toUpperCase()] || countryFlag(code);
}

// Display-only city relabels (GeoIP data is left untouched).
const CITY_RELABEL = {
  "Ho Chi Minh City": "Saigon",
};
function displayCity(city) {
  return CITY_RELABEL[city] || city;
}

// Peer-row user agent — drop the trailing git commit hash, keep everything else.
// Real agents (verified against live peers.json, 50 distinct strings) look like
// "MW/Grim 5.4.0.3a37d24" and "MW/Grin 5.5.1-alpha.0.e4c4a38" — NOT the
// "MW/Grin X.Y.Z/os" shape. The hash is the only
// part with no display value, and removing it is what lets the version itself
// stop being ellipsised ("MW/Grin 5.5.…"). Everything else is preserved verbatim:
// the prerelease tag (5.5.1-alpha.0 is a different version from 5.5.1), the "+"
// dirty-build marker, and any non-Grin client name (Grin++, G++ Wiesche). A
// string with no trailing hash is returned untouched. Title keeps the raw value.
function shortUA(ua) {
  if (!ua) return "?";
  return ua.replace(/\.[0-9a-f]{7,}$/i, "");
}

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtPct(n, total) {
  if (total === 0) return "—";
  const pct = (n / total) * 100;
  if (pct < 0.1) return "<0,1%";
  if (pct < 1)   return fmtNum(pct, 1) + "%";
  return fmtNum(pct, 0) + "%";
}

// ── Leaflet 2D map ────────────────────────────────────────────────────────────
let leafletMap   = null;
let markersLayer = null;
let basemapLayer = null;

// ── Self-hosted vector basemap ────────────────────────────────────────────────
// Not CARTO raster tiles: CARTO requires an API key on its host and serves
// keyless requests WATERMARKED at HTTP 200 — nothing 404s and
// no JS error fires, so the breakage is invisible from our side. Worse, every
// visitor's browser connected to a third party directly, on a page that otherwise
// hashes miner IPs and publishes country-only geo.
//
// So the geometry ships with us: assets/countries-110m.json (Natural Earth via
// world-atlas — public domain / ISC), drawn client-side. Zero third-party requests,
// and it is ~150 KB LIGHTER at first paint than the retina tiles it replaces.
// Rationale: docs/reference/script06_design.md, "Peer map — self-hosted basemap".
//
// ⚠ noWrap / bounds were tileLayer options and do NOT transfer to L.geoJSON — but
// they are also no longer needed. Tiles repeated because the layer requested wrapped
// tiles; vector geometry is drawn once at its real coordinates, so there is nothing
// to repeat. The map's own maxBounds + maxBoundsViscosity 1.0 keep the pan inside
// that single copy. Do not "restore" noWrap here; L.geoJSON silently ignores it.
// Three resolutions ship in assets/; only ONE is ever in the map at a time, because
// Leaflet projects a polygon's FULL point list before clipping it to the viewport.
// `maxZoom` is the highest zoom a tier serves; the table runs coarse -> fine.
//
// ⚠ countries-10m.json is committed but deliberately NOT listed here. Measured against
// this repo's own data using Leaflet 1.9.4's project/clip/simplify code, on an AMD
// Ryzen 5 PRO 3400GE — mid-range, so a median visitor's machine is this class or slower:
//
//                  mount (parse+decode+project)   every zoomend   pan (moveend)
//     countries-50m           58 ms                   11 ms         0.1-2.1 ms
//     countries-10m          300 ms                   87 ms         0.8-2.5 ms
//
// PAN is not the problem at 10m — Path._clipPoints early-outs on _pxBounds, so only the
// 2-10 countries actually on screen cost anything. The killer is Renderer._onZoomEnd,
// which re-projects EVERY layer with no culling whatsoever: all 546,001 vertices, on
// every single zoom step, in the one band whose entire purpose is zooming. 87 ms here is
// 200 ms+ on a low-end laptop, and the 300 ms first mount is a visible freeze. So detail
// is capped at 50m — coarser coastlines at z8-10, which is cosmetic; the peer dots are
// the content. Re-enabling is one row, but do not add it without culling by viewport
// first: a z10 view needs only ~96k of those 546k vertices.
const BASEMAP_TIERS = [
  { key: "110m", src: "assets/countries-110m.json", maxZoom: 4  },
  { key: "50m",  src: "assets/countries-50m.json",  maxZoom: 10 },
];
const BASEMAP_ATTR = 'Map data ' +
  '<a href="https://www.naturalearthdata.com/" target="_blank" rel="noopener">Natural Earth</a>' +
  ' — public domain';

// Land fill + border stroke per theme, taken from each theme's CSS custom
// properties. CARTO has no green or purple basemap (matrix, hp); because the geometry
// is ours, a theme is just two colours and all four get a real basemap.
const BASEMAP_STYLES = {
  dark:   { fillColor: "#1b2430", color: "#3d4655" },
  light:  { fillColor: "#e9edf1", color: "#b4bdc7" },
  matrix: { fillColor: "#00230a", color: "#00b833" },
  hp:     { fillColor: "#1d0650", color: "#6b34c4" },
};
// Two roles, and they need different options: land is a filled polygon whose stroke
// is the COASTLINE, borders are a single unfilled line mesh. `fill: false` is not
// cosmetic on the border feature — without it Leaflet closes and fills the line mesh,
// which paints a lake-shaped blob over half of Eurasia.
function basemapStyleFor(theme, feature) {
  const t = BASEMAP_STYLES[theme] || BASEMAP_STYLES.dark;
  const role = (feature && feature.properties && feature.properties.role) || "";
  switch (role) {
    case "border":
      return { color: t.color, weight: 0.5, opacity: 0.85, fill: false };
    // The land fill is drawn before this and would otherwise cover Vietnam's coastline
    // stroke, so the base re-draws its own outline in the theme's border colour.
    case "vn-base":
      return { color: t.color, weight: 0.7, opacity: 1, fill: true,
               fillColor: VN_FLAG.yellow, fillOpacity: 1 };
    // stroke:false or every band edge draws as a red line across the country.
    case "vn-stripe":
      return { stroke: false, fill: true, fillColor: VN_FLAG.red, fillOpacity: 1 };
    case "vn-island":
      return { color: VN_FLAG.red, weight: 0.8, opacity: 1, fill: true,
               fillColor: VN_FLAG.yellow, fillOpacity: 1 };
    default:
      return { color: t.color, weight: 0.7, opacity: 1, fill: true,
               fillColor: t.fillColor, fillOpacity: 1 };
  }
}

// The flag colours are FIXED, not theme tokens: a flag does not restyle. Everything else
// on the basemap follows the theme, so these three roles are the deliberate exception.

// Land as ONE merged shape plus internal borders as ONE line mesh — not 177/241 separate
// country polygons. Two reasons, and the second is the one that shows:
//
//   1. Cost. 110m: 7,934 vertices across 2 paths, against 10,587 across 177. 50m: 80,274
//      across 2, against 99,539 across 241. Renderer._onZoomEnd re-projects every layer
//      with no culling at all, so the whole number is paid on every zoom step.
//   2. Ink. Drawn per country, every shared border is stroked TWICE — once by each
//      neighbour — and the second country's fillOpacity:1 then paints over part of the
//      first one's stroke. That is the uneven border weight across Europe. A border
//      belongs to two countries but IS one line: draw it once, on top of both fills.
//
// Both objects already ship inside every countries-*.json (see assets/README.md); this
// reads what is there, it does not add a file. The tradeoff is that no country is a
// Leaflet layer of its own any more, so there is nothing to hit-test or highlight per
// country. Nothing did — the layer is interactive:false and the peer dots own every
// interaction on this map — but a future "click a country" feature would have to undo
// this, not extend it.
// ── Vietnam, painted with the flag ───────────────────────────────────────────
// Web Mercator's y, and back. The stripes are fitted in PROJECTED space, not in degrees:
// a flag has equal-height stripes on screen, and 5 degrees of latitude at 23N is a
// different number of pixels from 5 degrees at 9N.
const mercY    = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
const mercLat  = y   => (Math.atan(Math.sinh(y)) * 180) / Math.PI;

// Sutherland-Hodgman against ONE horizontal half-plane. The cut is placed by
// interpolating in Mercator y, because that is the space Leaflet draws the edge in —
// interpolating in degrees would put the corner a fraction of a pixel off the line.
function clipRingHalf(ring, lat, keepAbove) {
  const inside = pt => (keepAbove ? pt[1] >= lat : pt[1] <= lat);
  const yL = mercY(lat);
  const out = [];
  for (let i = 0; i < ring.length - 1; i++) {   // GeoJSON rings are closed: last == first
    const a = ring[i], b = ring[i + 1];
    const ai = inside(a), bi = inside(b);
    if (ai) out.push(a);
    if (ai !== bi) {
      const ya = mercY(a[1]), yb = mercY(b[1]);
      const t = yb === ya ? 0 : (yL - ya) / (yb - ya);
      out.push([a[0] + t * (b[0] - a[0]), lat]);
    }
  }
  if (out.length) out.push(out[0]);
  return out.length >= 4 ? out : null;
}

// A band is convex, so clipping a concave country to it with S-H yields one ring per
// input ring. Where the band cuts the country into disjoint pieces that ring carries a
// zero-width bridge along the cut — no area, so it does not show.
function clipPolysToBand(polys, latLo, latHi) {
  const out = [];
  for (const poly of polys) {
    const rings = [];
    for (const ring of poly) {
      const top = clipRingHalf(ring, latHi, false);
      const cut = top && clipRingHalf(top, latLo, true);
      if (cut) rings.push(cut);
    }
    if (rings.length) out.push(rings);
  }
  return out;
}

// ⚠ The Paracel (Hoang Sa) and Spratly (Truong Sa) groups are NOT in either mounted
// tier — 110m and 50m have no land at all between 110E and 118E. They exist only in the
// un-mounted countries-10m.json, where Natural Earth files the Spratlys as their own
// disputed entity and the Paracels under China. These are the 19 islet centroids from
// that file, and every one of them is 0.4-2.4 km across: true polygons would be
// sub-pixel below about z7, which is exactly why the sea looks empty. So they are drawn
// as fixed-PIXEL dots — the way an atlas symbolises an archipelago — rather than as
// landmasses whose real size is a rounding error at this scale.
// ⚠ Showing them as Vietnamese is an editorial choice by the operator of this site, not
// something the data says. Do not "correct" it to match Natural Earth without asking.
const VN_ISLANDS = [
  [112.337, 16.928], [112.332, 16.831], [112.732, 16.664], [111.680, 16.579],
  [111.605, 16.529], [111.760, 16.045], [111.200, 15.782],
  [115.016, 11.112], [114.280, 11.046], [115.838, 10.828], [115.822, 10.729],
  [114.456, 10.393], [114.362, 10.374], [114.467, 10.373], [115.367, 10.239],
  [114.364, 10.182], [114.035, 10.017], [114.362,  9.769], [114.377,  9.686],
];

// world-atlas names its features `name`; the 10m file this repo builds uses `n`.
const featureName = f => (f.properties && (f.properties.name || f.properties.n)) || "";

// The flag, as real geometry: Vietnam's own polygons filled yellow, then the same
// polygons clipped to three latitude bands filled red. Geometry rather than a canvas
// pattern because a CanvasPattern tiles in screen space — it would repeat across the
// country and slide under it on every pan, instead of being three stripes on a flag.
function vnFlagFeatures(topo) {
  const countries = topojson.feature(topo, topo.objects.countries);
  const vn = countries.features.find(f => /^viet ?nam$/i.test(featureName(f)));
  if (!vn) return [];                       // no Vietnam in this file: draw plain land

  const g = vn.geometry;
  const polys = g.type === "Polygon" ? [g.coordinates]
              : g.type === "MultiPolygon" ? g.coordinates : null;
  if (!polys) return [];

  let top = -Infinity, bot = Infinity;
  for (const poly of polys) for (const pt of poly[0]) {
    if (pt[1] > top) top = pt[1];
    if (pt[1] < bot) bot = pt[1];
  }
  const yTop = mercY(top), yBot = mercY(bot), h = yTop - yBot;

  const out = [{
    type: "Feature",
    properties: { role: "vn-base" },
    geometry: { type: "MultiPolygon", coordinates: polys },
  }];
  for (const [a, b] of VN_FLAG.stripes) {
    const band = clipPolysToBand(polys, mercLat(yTop - b * h), mercLat(yTop - a * h));
    if (band.length) out.push({
      type: "Feature",
      properties: { role: "vn-stripe" },
      geometry: { type: "MultiPolygon", coordinates: band },
    });
  }
  for (const [lon, lat] of VN_ISLANDS) out.push({
    type: "Feature",
    properties: { role: "vn-island" },
    geometry: { type: "Point", coordinates: [lon, lat] },
  });
  return out;
}

function buildBasemapFC(topo) {
  const land = topojson.feature(topo, topo.objects.land);
  return {
    type: "FeatureCollection",
    // Draw order is array order in one canvas: land, then the flag over Vietnam's part of
    // it, then the border mesh last so no fill can paint over a border.
    // feature() returns a FeatureCollection for a GeometryCollection and a bare Feature
    // otherwise. world-atlas ships the former; the guard is one expression and means a
    // re-vendored file that ships the latter degrades to a map instead of a blank page.
    features: (land.features || [land]).concat(vnFlagFeatures(topo), [{
      type:       "Feature",
      properties: { role: "border" },
      geometry:   topojson.mesh(topo, topo.objects.countries, (a, b) => a !== b),
    }]),
  };
}

// ONE construction site, ONE layer, for the life of the page. The layer is built empty
// and never rebuilt: a theme change is setStyle() on it (see applyTheme) and a
// resolution change is clearLayers()+addData() on it (see drawBasemapTier).
// A second construction site with a duplicated options object (initMap AND applyTheme)
// is how a fix to one copy silently reverts on the next
// theme switch.
function makeBasemapLayer() {
  // interactive:false so land never swallows a peer dot's hover/click — the canvas
  // renderer skips non-interactive layers entirely during hit detection.
  return L.geoJSON(null, {
    // Its OWN canvas, in a pane below the labels — not the default shared overlayPane
    // renderer. Land is drawn fillOpacity 1, so a label under the basemap would be
    // invisible and a label above the shared canvas would paint over the single-peer
    // dots that live in it. Splitting the two canvases is what makes "labels above the
    // land, below every dot" expressible at all (see the pane table in initMap).
    renderer:    L.canvas({ pane: "basemapPane" }),
    // The island points are the only Point features here, and they must keep a fixed
    // PIXEL size — their true extent is 0.4-2.4 km, which is sub-pixel at every zoom
    // this map allows below ~z7. interactive:false is repeated because the geoJSON
    // option does not reach a layer this callback builds itself.
    pointToLayer: (feat, latlng) =>
      L.circleMarker(latlng, { radius: 2, interactive: false }),
    // Reads the live currentTheme instead of a captured argument. This runs again on
    // every tier swap, so a captured theme would resurrect the old colours the first
    // time the map crossed a zoom band after a theme switch.
    style:       f => basemapStyleFor(currentTheme, f),
    interactive: false,
    attribution: BASEMAP_ATTR,
  });
}

// ── Antimeridian seam repair ──────────────────────────────────────────────────
// ⚠ Natural Earth stores three countries with rings that step straight from +180 to
// -180 (or back). In lon/lat that edge is legal shorthand for "continues on the other
// side"; projected onto a flat canvas it is a straight line across the ENTIRE map, and
// since the ring returns at a slightly different latitude the pair fills as a full-width
// horizontal BAND. Measured in both shipped tiers, and it is exactly these three:
//
//   Russia      2 crossings per ring  -> band at ~65N (110m) / ~65N + ~71.5N (50m)
//   Fiji        2 crossings per ring  -> band at ~16S
//   Antarctica  1 crossing  per ring  -> band at ~84.7S (110m) / ~89.999S + ~84.3S (50m)
//
// The CARTO raster never showed this because a tile renderer cuts geometry at the
// dateline before it ever reaches the browser. Drawing our own geometry means owning
// that cut, so it happens here, once per tier, on the cached decode.
//
// Two shapes of ring, and they need opposite repairs — which is why this is not a
// one-line "drop the long segment":
//   EVEN crossings  the ring genuinely straddles the dateline. Cut it into pieces and
//                   close each piece along the dateline edge it starts and ends on.
//                   Fiji becomes its real two lobes; Russia its mainland + Chukotka.
//   ODD crossings   the segment IS the ring's closing seam and the polar cap edge is
//                   simply absent from the data (Antarctica). Closing the two ends
//                   directly would recreate the band, so route them via the pole.
//                   Leaflet clamps to +/-85.0511 on projection, so this renders as the
//                   fill-to-the-bottom-edge every web map shows.
const AM_POLE = 90;

function amRingWraps(ring) {
  for (let i = 1; i < ring.length; i++) {
    if (Math.abs(ring[i][0] - ring[i - 1][0]) > 180) return true;
  }
  return false;
}

// Where a wrapping segment meets the dateline: the edge p runs INTO, and the latitude it
// crosses at. A jump with `dx > 0` (p near -180, q near +180) is a pen stroke from the
// left edge of the map to the right one, so the real path left the map heading west, at
// -180. `dx < 0` is the mirror image and leaves at +180.
function amCut(p, q) {
  const dx   = q[0] - p[0];
  const edge = dx > 0 ? -180 : 180;      // dateline p runs into
  const span = (q[0] + (dx > 0 ? -360 : 360)) - p[0];   // q in p's continuous frame
  const t    = span === 0 ? 0 : (edge - p[0]) / span;   // === 0 for an exact +/-180 pair
  return [edge, p[1] + t * (q[1] - p[1])];
}

// One closed ring in, one or more closed rings out. Returns the INPUT ARRAY ITSELF when
// there is nothing to cut, so the 99.9% of rings that never touch the dateline cost one
// scan and zero allocation.
function amSplitRing(ring) {
  if (!amRingWraps(ring)) return [ring];

  const pieces = [];
  let cur = [ring[0]];
  for (let i = 1; i < ring.length; i++) {
    const p = ring[i - 1], q = ring[i];
    if (Math.abs(q[0] - p[0]) > 180) {
      const c = amCut(p, q);
      cur.push(c);
      pieces.push(cur);
      cur = [[-c[0], c[1]], q];          // re-enter on the opposite edge, same latitude
    } else {
      cur.push(q);
    }
  }
  pieces.push(cur);

  // The ring is closed, so its last point is its first: the tail piece and the head
  // piece are two halves of one run and must be rejoined before anything is closed.
  if (pieces.length > 1) {
    const tail = pieces.pop();
    pieces[0] = tail.concat(pieces[0].slice(1));
  }

  const out = [];
  for (const piece of pieces) {
    const a = piece[0], b = piece[piece.length - 1];
    if (a[0] !== b[0]) {
      // Opposite dateline edges: this was the ring's closing seam and the polar cap edge
      // is simply missing from the data. Close over the nearer pole instead. Walked in
      // 90-degree steps rather than one 180 -> -180 hop so the output still satisfies
      // "no segment spans more than half the world" — the invariant this whole pass
      // exists to restore, and the one a later simplifier or clipper will assume.
      const pole = piece.reduce((s, pt) => s + pt[1], 0) / piece.length < 0 ? -AM_POLE : AM_POLE;
      const step = b[0] > a[0] ? -90 : 90;
      for (let x = b[0]; x !== a[0]; x += step) piece.push([x, pole]);
      piece.push([a[0], pole]);
    }
    piece.push(a);                       // GeoJSON rings are explicitly closed
    if (piece.length >= 4) out.push(piece);   // drop slivers the cut degenerated
  }
  return out;
}

// A line has no interior to close, so a wrapping segment just cuts it in two, each half
// stopping at the dateline. The internal-border mesh has no wrapping segment in either
// shipped tier today — this exists so a re-vendored file that grows one cannot put a
// full-width line back on the map without anyone noticing.
function amSplitLine(line) {
  if (!amRingWraps(line)) return [line];

  const parts = [];
  let cur = [line[0]];
  for (let i = 1; i < line.length; i++) {
    const p = line[i - 1], q = line[i];
    if (Math.abs(q[0] - p[0]) > 180) {
      const c = amCut(p, q);
      cur.push(c);
      parts.push(cur);
      cur = [[-c[0], c[1]], q];
    } else {
      cur.push(q);
    }
  }
  parts.push(cur);
  return parts.filter(part => part.length >= 2);
}

// Whole-tier pass. Exactly three of the 177/241 features need anything done to them, so
// the shape of this is a cheap scan for everyone and allocation for nobody else: a
// feature with no wrapping ring keeps its geometry object by reference. Measured on this
// repo's own data, warm: 0.4 ms for 110m, 1.8 ms for 50m — once per tier, on the same
// cached decode topojson.feature() already pays for.
function amRepair(fc) {
  for (const ft of fc.features) {
    const g = ft.geometry;
    if (!g) continue;

    if (g.type === "LineString" || g.type === "MultiLineString") {
      const lines = g.type === "LineString" ? [g.coordinates] : g.coordinates;
      if (!lines.some(amRingWraps)) continue;
      const cut = [];
      for (const line of lines) for (const part of amSplitLine(line)) cut.push(part);
      ft.geometry = { type: "MultiLineString", coordinates: cut };
      continue;
    }

    const polys = g.type === "Polygon" ? [g.coordinates]
                : g.type === "MultiPolygon" ? g.coordinates : null;
    if (!polys) continue;
    if (!polys.some(poly => poly.some(amRingWraps))) continue;

    const rebuilt = [];
    for (const poly of polys) {
      // A hole is cut by the same rule as its shell, and the pieces are appended to the
      // SAME polygon rather than promoted to polygons of their own — that is what keeps
      // a split hole attached to the shell it belongs to. None of the three actually has
      // a hole at the dateline today; this is so the pass stays correct if one appears.
      const rings = [];
      for (const ring of poly) for (const part of amSplitRing(ring)) rings.push(part);
      rebuilt.push(rings);
    }
    ft.geometry = { type: "MultiPolygon", coordinates: rebuilt };
  }
  return fc;
}

// ── Basemap tier loading ──────────────────────────────────────────────────────
// The DECODED GeoJSON is cached, not the response: topojson.feature() over the 50m file
// costs ~15 ms on its own, and re-running it on every band crossing would be exactly the
// stall the bands exist to avoid.
const basemapData    = Object.create(null);   // tier key -> decoded FeatureCollection
const basemapLoading = Object.create(null);   // tier key -> in-flight Promise
let   basemapTier    = null;                  // tier key currently drawn

const tierForZoom = z =>
  BASEMAP_TIERS.find(t => z <= t.maxZoom) || BASEMAP_TIERS[BASEMAP_TIERS.length - 1];

// Fetched at most once per tier per page load — failures included. A failed tier stays
// failed for the session on purpose: a coarser tier is already on screen and still
// correct, so retrying on every zoomend would be a request storm in exchange for
// nothing the visitor can see.
function loadBasemapTier(tier) {
  if (basemapData[tier.key])    return Promise.resolve(basemapData[tier.key]);
  if (basemapLoading[tier.key]) return basemapLoading[tier.key];

  basemapLoading[tier.key] = fetch(tier.src)
    .then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
    .then(topo => {
      // ⚠ TopoJSON is NOT GeoJSON. Handing the raw file to L.geoJSON yields an empty
      // map with no error at all — it must be decoded first.
      // amRepair: cut the dateline-wrapping rings before Leaflet ever sees them, once,
      // on the cached decode. See "Antimeridian seam repair" above. The merged `land`
      // object wraps in MORE places than the per-country one did (7 segments at 110m, 8
      // at 50m, because merging welds Europe to Asia), so this is not optional here.
      basemapData[tier.key] = amRepair(buildBasemapFC(topo));
      return basemapData[tier.key];
    })
    .catch(e => {
      // Degrade to whichever tier is already drawn (ocean + dots if that is none)
      // rather than breaking the page: peer positions, panel and list are all still
      // correct without country outlines.
      console.error("Basemap tier " + tier.key + " failed to load:", e);
      throw e;
    });
  return basemapLoading[tier.key];
}

// Swap the geometry inside the existing layer. Synchronous, and only ever reached with
// decoded data already in hand, so there is no frame in which the map is blank.
function drawBasemapTier(key) {
  if (!basemapLayer || basemapTier === key || !basemapData[key]) return;
  basemapTier = key;
  basemapLayer.clearLayers();
  basemapLayer.addData(basemapData[key]);
  // Belt and braces since the basemap moved to its own pane (initMap): the pane order
  // now keeps geometry under the dots on its own, but addData still appends to a draw
  // order and the dots are the content. Cheap, and it fails safe if the pane split is
  // ever undone.
  if (markersLayer) markersLayer.bringToFront();
}

// The one entry point: draw the best tier we HAVE for the current zoom, and start
// fetching the one we WANT if it is not here yet. Idempotent, so it is safe to call
// from the zoom handler, from a fetch completion, and at startup.
function syncBasemapTier() {
  if (!leafletMap) return;
  const want = tierForZoom(leafletMap.getZoom());

  // Progressive refinement: walk back from the wanted tier to the finest one already
  // decoded. Zooming IN therefore keeps the coarse map on screen until the finer one has
  // landed — never a blank map, never a spinner. Zooming OUT drops to the coarse tier
  // immediately, because a fine tier at low zoom is precisely the per-zoom projection
  // cost the bands exist to avoid.
  for (let i = BASEMAP_TIERS.indexOf(want); i >= 0; i--) {
    if (basemapData[BASEMAP_TIERS[i].key]) { drawBasemapTier(BASEMAP_TIERS[i].key); break; }
  }

  if (!basemapData[want.key]) loadBasemapTier(want).then(syncBasemapTier).catch(() => {});
}

// Warm the next finer tier once the page is idle, so ordinary exploration past the first
// band boundary is instant. requestIdleCallback so it never competes with first paint;
// the timeout stops it being deferred forever in a busy tab, and the setTimeout fallback
// covers Safari < 16.4.
function prefetchNextBasemapTier() {
  if (!leafletMap) return;
  const next = BASEMAP_TIERS[BASEMAP_TIERS.indexOf(tierForZoom(leafletMap.getZoom())) + 1];
  if (!next || basemapData[next.key]) return;
  const warm = () => loadBasemapTier(next).then(syncBasemapTier).catch(() => {});
  if (window.requestIdleCallback) requestIdleCallback(warm, { timeout: 5000 });
  else setTimeout(warm, 2000);
}

// ── Basemap city labels ───────────────────────────────────────────────────────
// assets/cities.json is a flat [name, scalerank, lon, lat] array — 1,251 Natural Earth
// places, 17 KB gzipped, which is the entire cost of this feature.
//
// Leaflet has NO collision-aware label placement — the one thing the raster tiles gave us
// for free. Accepting overlaps, with CITY_LABEL_RANK_OFFSET as the only
// lever, would trade a dense region's clutter against a sparse one's emptiness, and every
// setting is wrong for half the map. The cull below is ~15 lines and settles it per view.
//
// Three filters, cheapest first. scalerank thins by importance as zoom allows (rank 0: 27
// places, 1: 41, 2: 118, 3: 336, 4: 606); the viewport bounds throw away what is off
// screen; then the cull drops whatever will not FIT. Without the first two this would be
// 1,251 DOM nodes, each repositioned by Leaflet on every pan, to show a few dozen.
const CITY_LABEL_SRC         = "assets/cities.json";
// Eligibility, not density — the cull decides density. With a cull a generous
// candidate list is strictly better: more names where there is
// room, none where there is not. RAISE it to make even a sparse ocean quieter.
const CITY_LABEL_RANK_OFFSET = 1;
const CITY_LABEL_H           = 11;  // 10px text at line-height 1, +1 for descenders
const CITY_LABEL_DY          = 4;   // MUST match .bm-label-t's translate Y
const CITY_LABEL_PAD         = 2;   // breathing room between two kept boxes

// Places the basemap needs a name for that Natural Earth's populated-places file has no
// row for. Same [name, scalerank, lon, lat] shape as cities.json, so they go through the
// same rank filter and the same cull — they can be dropped by a collision like any other
// label, and they cannot be drawn over a peer dot. Rank 3 puts them on the map from z4.
// See VN_ISLANDS for what these two label, and for whose attribution this is.
const MAP_EXTRA_PLACES = [
  ["Hoàng Sa", 3, 111.95, 16.45],
  ["Trường Sa", 3, 114.60, 10.40],
];

let cityLabelData  = null;   // [name, scalerank, lon, lat][] once fetched
let cityLabelLayer = null;

const boxesOverlap = (a, b) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

// ONE canvas for the life of the page, one font read per rebuild. Measuring in the DOM
// would mean appending each candidate and reading its box back — a forced layout per
// label, on every pan. font-size is ours (10px, .bm-label-t); the family follows the
// theme, and matrix swaps the page to Courier New, which is a different width for the
// same string.
let cityLabelCtx = null;
function cityLabelMetrics() {
  if (!cityLabelCtx) cityLabelCtx = document.createElement("canvas").getContext("2d");
  cityLabelCtx.font = "10px " + getComputedStyle(document.body).fontFamily;
  return cityLabelCtx;
}

// Rebuild the visible set from scratch. Cheap because the set is small by construction,
// and it keeps the filter in exactly one place — a diff against the previous set would
// buy nothing at these counts and is the kind of machinery this feature must not grow.
function rebuildCityLabels() {
  if (!leafletMap || !cityLabelLayer || !cityLabelData) return;

  cityLabelLayer.clearLayers();
  const maxRank = leafletMap.getZoom() - CITY_LABEL_RANK_OFFSET;
  if (maxRank < 0) return;                  // below z2 there is nothing worth showing

  // Padded: a label extends either side of its point, so an anchor just off screen can
  // still have text reaching into view. The pad also stops a short drag flickering
  // labels in and out along the edge.
  const bounds = leafletMap.getBounds().pad(0.15);
  const ctx    = cityLabelMetrics();

  // ⚠ Seed the occupied list with the DOTS, before any label is considered. A city name
  // covering the data the map exists to show is worse than a missing city name — and
  // since peer geo and this file are both city-centroid, those collisions are guaranteed
  // rather than unlucky. drawnGroups is whatever buildMarkers last drew, so this can
  // never describe a marker set that is no longer on screen.
  const taken = [];
  for (const g of drawnGroups) {
    const pt = leafletMap.latLngToLayerPoint([g.lat, g.lng]);
    const r  = (g.nodes.length === 1 ? 5 : groupRadius(g.nodes.length)) + 1;
    taken.push({ x: pt.x - r, y: pt.y - r, w: r * 2, h: r * 2 });
  }

  // Most important first, so what a cull drops is what a reader misses least. scalerank
  // is the only ordering the data carries; the name tie-break exists purely to make the
  // outcome stable — without it two equal-rank cities could swap places on every pan.
  const cands = cityLabelData.concat(MAP_EXTRA_PLACES)
    .filter(row => row[1] <= maxRank && bounds.contains([row[3], row[2]]))
    .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));

  for (const [rawName, , lon, lat] of cands) {
    // Same relabel the tooltip, the peer list and the footer byline already use — the
    // basemap was the one surface still printing the raw GeoIP/Natural Earth string, so
    // the map said "Ho Chi Minh City" while everything pointing at it said "Saigon".
    // Measure the DISPLAYED name, or the cull reserves a box for text nobody sees.
    const name = displayCity(rawName);
    const pt = leafletMap.latLngToLayerPoint([lat, lon]);
    const w  = ctx.measureText(name).width + CITY_LABEL_PAD * 2;
    const box = {
      x: pt.x - w / 2,
      y: pt.y + CITY_LABEL_DY - CITY_LABEL_PAD,
      w: w,
      h: CITY_LABEL_H + CITY_LABEL_PAD * 2,
    };
    if (taken.some(t => boxesOverlap(box, t))) continue;
    taken.push(box);
    cityLabelLayer.addLayer(L.marker([lat, lon], {
      pane:        "citylabelPane",
      interactive: false,     // never a hover/click target — the dots own the pointer
      keyboard:    false,
      icon: L.divIcon({
        className: "bm-label",
        iconSize:  [0, 0],    // CSS places both marks relative to the point
        html:      `<i class="bm-label-d"></i><span class="bm-label-t">${esc(name)}</span>`,
      }),
    }));
  }
}

// Fetched once, never retried. Labels are context, not content: without them the map is
// exactly as usable, so a failure is one console line rather than a retry loop.
function loadCityLabels() {
  fetch(CITY_LABEL_SRC)
    .then(r => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
    .then(rows => { cityLabelData = rows; rebuildCityLabels(); })
    .catch(e => console.error("City labels failed to load:", e));
}

// A dot or peer-row click flies straight to maxZoom, crossing every band at once — the
// one common interaction that can hit a tier cold. Kick the fetch off at the START of
// the flight, not on arrival: flyTo runs ~1-1.5 s, which covers most of the download.
// getMaxZoom() (not a literal) so this tracks the map's configured ceiling; that ceiling
// is 10 because GeoIP is city-centroid accurate — zooming past it would only imply
// street-level precision the data does not have.
function flyToPeer(lat, lng) {
  if (!leafletMap) return;
  const zoom = leafletMap.getMaxZoom();
  loadBasemapTier(tierForZoom(zoom)).then(syncBasemapTier).catch(() => {});
  leafletMap.flyTo([lat, lng], zoom);
}

function initMap() {
  leafletMap = L.map("map", {
    center:               [20, 10],
    zoom:                 2,
    minZoom:              2,
    maxZoom:              10,
    zoomControl:          false,
    preferCanvas:         true,
    // Not the Mercator limit (+/-85.05): the poles are ~30% of that box's height and hold
    // nothing this map draws. North is 84 because the northernmost vertex in the data is
    // Greenland at 83.65N, so no land is lost. South is -60 because the southernmost peer
    // -- ever, on any network -- is well north of Tierra del Fuego at -56, and the only
    // thing below is Antarctica. Trading empty ocean for ~20% more pixels on the
    // latitudes that actually hold nodes, at the same zoom.
    // ⚠ maxBounds limits PANNING, not rendering. This box is 694 px tall at z2, so on a
    // map taller than that the view is centred and the geometry beyond the bounds still
    // draws — you see some polar ocean again, you just cannot pan into it. That is the
    // same degradation the old +/-85.05 box had above 1024 px, at a lower threshold.
    // Raising minZoom to make the box always fill would cost the whole-world view, which
    // is the one view this map is for.
    maxBounds:            [[-60, -180], [84, 180]],
    maxBoundsViscosity:   1.0,
    worldCopyJump:        false,
  });

  // Stacking, bottom-up. Leaflet can only order whole DOM containers, so the two extra
  // panes are what put the city labels above the land but under every peer dot:
  //   380 basemapPane     country geometry, its own canvas (see makeBasemapLayer)
  //   390 citylabelPane   city labels, DOM divIcons, pointer-events:none
  //   400 overlayPane     single peer dots — Leaflet's default shared canvas
  //   600 markerPane      group dots (divIcons)
  // Nothing below 400 can cover a dot, which is the whole point of the arrangement.
  leafletMap.createPane("basemapPane").style.zIndex   = "380";
  leafletMap.createPane("citylabelPane").style.zIndex = "390";

  // Order here is not what keeps the dots on top — the pane z-indexes above do
  // that, and the basemap has its own canvas (makeBasemapLayer), not the shared
  // overlayPane renderer. It is still added first
  // so that if the pane split is ever undone, the fallback is the right one.
  basemapLayer = makeBasemapLayer().addTo(leafletMap);

  cityLabelLayer = L.layerGroup().addTo(leafletMap);

  // featureGroup, not layerGroup: applyTheme() calls markersLayer.bringToFront()
  // after restyling the basemap, and bringToFront lives on FeatureGroup — on a plain
  // layerGroup that call is a TypeError (console-only today, since nothing runs
  // after it, but it would silently swallow anything added there later).
  markersLayer = L.featureGroup().addTo(leafletMap);

  // Resolution follows zoom. zoomend rather than zoomstart because getZoom() is only
  // authoritative once the animation has settled — flyToPeer() is what starts a big
  // jump's fetch early. markersLayer must already exist: a tier swap ends in
  // bringToFront().
  leafletMap.on("zoomend", syncBasemapTier);

  // moveend ONLY. Leaflet's Map._moveEnd fires zoomend and then moveend for the same
  // zoom, so listening to both would rebuild the whole label set twice per zoom step.
  // Either way this runs once per settled view, never per frame.
  leafletMap.on("moveend", rebuildCityLabels);

  syncBasemapTier();            // fetches the z2 tier — the only one on the critical path
  prefetchNextBasemapTier();    // warms the next one once the page goes idle
  loadCityLabels();             // 17 KB gzipped, and nothing waits on it
}

// ── Tooltip ───────────────────────────────────────────────────────────────────
function showTooltip(peer, ev) {
  const port = peer.port ? `:${peer.port}` : "";
  const nid  = peer.node_id ? ` · #${peer.node_id}` : "";
  $("tt-ip").textContent  = peer.ip + port + nid;
  $("tt-loc").textContent = [displayCity(peer.city), peer.country].filter(Boolean).join(", ") || "Unknown location";
  $("tt-ua").textContent  = peer.user_agent || "Unknown";
  $("tt-dir").textContent = (peer.direction || "") +
    (isDual(peer) ? " · mainnet + testnet" : (peer.network === "testnet" ? " · testnet" : ""));
  $("tooltip").style.display = "block";
  positionTooltip(ev);
}

function positionTooltip(ev) {
  const tt = $("tooltip");
  tt.style.left = (ev.clientX + 14) + "px";
  tt.style.top  = (ev.clientY - 10) + "px";
  const r = tt.getBoundingClientRect();
  if (r.right  > window.innerWidth)  tt.style.left = (ev.clientX - r.width  - 14) + "px";
  if (r.bottom > window.innerHeight) tt.style.top  = (ev.clientY - r.height + 10) + "px";
}

function hideTooltip() { $("tooltip").style.display = "none"; }

// Hovering a grouped dot — the peer identities are in the list, so the tooltip's
// job here is the composition of the group plus what a click will do.
function showGroupTooltip(g, ev) {
  const mix = [];
  if (g.mainnet) mix.push(`${g.mainnet} mainnet`);
  if (g.testnet) mix.push(`${g.testnet} testnet`);
  if (g.dual)    mix.push(`${g.dual} both`);
  $("tt-ip").textContent  = `${g.nodes.length} nodes here`;
  $("tt-loc").textContent = groupLabel(g);
  $("tt-ua").textContent  = mix.join(" · ");
  $("tt-dir").textContent = `${g.v4} IPv4 · ${g.v6} IPv6 — click to list them`;
  $("tooltip").style.display = "block";
  positionTooltip(ev);
}

// ── Location grouping ─────────────────────────────────────────────────────────
// GeoIP is city-centroid accurate: ip-api.com returns the CITY's coordinates, not
// the host's, so every peer in one city gets byte-identical lat/lng. One dot per
// record therefore stacks them perfectly — only the last one drawn is hoverable and
// the nodes underneath are unreachable at ANY zoom (the ceiling is 10 on purpose,
// see the peer-list click handler). Since Grin peers concentrate on a handful of
// hosting providers, the densest locations were the ones being hidden. So: one dot
// per point, sized by how many nodes sit on it, click to list them.
//
// Keyed on the rounded coordinate, not the city name — `city` can be blank, and two
// providers sometimes label one centroid differently, while 2 dp (~1.1 km) never
// merges two genuinely distinct cities. Zoom-stable by construction, unlike
// pixel-distance clustering (which would fuse Frankfurt with Amsterdam at zoom 2).
const COORD_DP = 2;
const coordKey = p => `${(+p.lat).toFixed(COORD_DP)},${(+p.lng).toFixed(COORD_DP)}`;

function groupLabel(g) {
  return [displayCity(g.city), g.country].filter(Boolean).join(", ") || "Unknown location";
}

// One entry per (location, node). A dual-net IP is ONE node — the same collapse the
// peer list does, so a group's count equals the rows the list shows for it.
// Only DUAL records are deduped by IP: `dual` is computed by the collector on the
// real IP, whereas two unrelated hosts in one /24 share the masked string and must
// both be counted.
function groupPeersByLocation(peers) {
  const groups = new Map();
  peers.forEach(peer => {
    if (!peer.lat || !peer.lng) return;
    const key = coordKey(peer);
    let g = groups.get(key);
    if (!g) {
      g = { key, lat: peer.lat, lng: peer.lng, nodes: [], dualIps: new Set(),
            mainnet: 0, testnet: 0, dual: 0, v4: 0, v6: 0, city: "", country: "" };
      groups.set(key, g);
    }
    if (isDual(peer)) {
      if (g.dualIps.has(peer.ip)) return;   // same IP on the other network
      g.dualIps.add(peer.ip);
      g.dual++;
    } else if (peer.network === "testnet") {
      g.testnet++;
    } else {
      g.mainnet++;
    }
    g.nodes.push(peer);
    if (isIPv6(peer.ip)) g.v6++; else g.v4++;
    if (!g.city    && peer.city)    g.city    = peer.city;
    if (!g.country && peer.country) g.country = peer.country;
  });
  return [...groups.values()];
}

// Area-proportional, like the pool's network map: scaling the radius linearly would
// quadruple the ink for twice the nodes and read as 4x. Capped so a hosting hub
// can't swallow its neighbours.
const groupRadius = n => Math.min(16, 5 + 3 * Math.sqrt(n - 1));

// Fill = the largest kind present (ties keep mainnet, Array.sort being stable);
// a group holding more than one kind also gets the .grp-mixed ring so the fill
// isn't read as the whole story. The exact split is in the tooltip.
function groupFill(g) {
  const kinds = [
    [g.mainnet, NET_COLOR.mainnet],
    [g.testnet, NET_COLOR.testnet],
    [g.dual,    DUAL_COLOR],
  ];
  kinds.sort((a, b) => b[0] - a[0]);
  return kinds[0][1];
}
const isMixedGroup = g => [g.mainnet, g.testnet, g.dual].filter(n => n > 0).length > 1;

// ── Build markers ─────────────────────────────────────────────────────────────
function singleMarker(peer) {
  const color = isDual(peer) ? DUAL_COLOR : (NET_COLOR[peer.network] || NET_COLOR.mainnet);
  const marker = L.circleMarker([peer.lat, peer.lng], {
    radius:      5,
    color:       color,
    fillColor:   color,
    fillOpacity: 0.75,
    weight:      1,
  });
  marker.on("mouseover", e => showTooltip(peer, e.originalEvent));
  marker.on("mousemove", e => positionTooltip(e.originalEvent));
  marker.on("mouseout",  () => hideTooltip());
  marker.on("click",     () => flyToPeer(peer.lat, peer.lng));
  return marker;
}

function groupMarker(g) {
  const n    = g.nodes.length;
  const d    = Math.round(groupRadius(n) * 2);
  const cls  = "grp-dot" + (isMixedGroup(g) ? " grp-mixed" : "");
  const fs   = n >= 100 ? 8 : (n >= 10 ? 9 : 10);
  // Only our own colour constants and a number reach the markup here.
  const icon = L.divIcon({
    className:  "grp-marker",
    html:       `<div class="${cls}" style="background:${groupFill(g)};font-size:${fs}px">${n}</div>`,
    iconSize:   [d, d],
    iconAnchor: [d / 2, d / 2],
  });
  // Leaflet stacks DivIcon markers by `pos.y + zIndexOffset`, so a negative offset
  // scaled to the dot's own size puts the BIGGER dot underneath wherever two groups
  // overlap — the small one is the easy one to lose. Offsetting by the diameter also
  // reorders pairs that don't overlap at all, which is invisible either way.
  const marker = L.marker([g.lat, g.lng], { icon, keyboard: false, zIndexOffset: -d });
  marker.on("mouseover", e => showGroupTooltip(g, e.originalEvent));
  marker.on("mousemove", e => positionTooltip(e.originalEvent));
  marker.on("mouseout",  () => hideTooltip());
  // No flyTo: the nodes share one coordinate, so zooming can never separate them.
  // Listing them is the action.
  marker.on("click",     () => { hideTooltip(); showLocation(g); });
  return marker;
}

// What is on the map right now. Read by rebuildCityLabels so a city name is never placed
// over a dot; a module-level handle rather than a walk of markersLayer because the two
// marker kinds carry their size in different places (circleMarker radius vs divIcon
// iconSize), and the group is the thing that knows.
let drawnGroups = [];

function buildMarkers(groups) {
  markersLayer.clearLayers();
  // Insertion order is NOT the stacking order here: single dots are canvas circles in
  // the overlayPane (z 400) and group dots are DOM markers in the markerPane (z 600),
  // so a group dot always paints over a single one, and group-vs-group is decided by
  // latitude + zIndexOffset (see groupMarker). Residual, and accepted: a lone dot
  // within ~a dot's width of a big group is covered at low zoom. Unlike the stacking
  // this replaces, zooming in does separate them — they are ≥1.1 km apart by
  // construction, and anything overlapping at zoom 2 is tens of km apart.
  groups.forEach(g => markersLayer.addLayer(
    g.nodes.length === 1 ? singleMarker(g.nodes[0]) : groupMarker(g)
  ));
  drawnGroups = groups;
  // The labels were placed against the PREVIOUS marker set — on first load, against none
  // at all, since cities.json and peers.json land in whichever order the network gives
  // them. Re-place them now that the dots they must avoid actually exist. No-op until
  // cities.json has landed, and the next moveend re-places them anyway.
  rebuildCityLabels();
}

// ── Right side panel ──────────────────────────────────────────────────────────
function updatePanel(peers, groups, updatedTs) {
  const countries = new Set(peers.map(p => p.country).filter(Boolean));
  const outbound  = peers.filter(p => p.direction === "Outbound").length;
  const mainnetPeers = peers.filter(p => p.network !== "testnet");

  // Derived from the groups actually drawn, so these can't drift from the map.
  // "Nodes on map" is dual-collapsed, so it reconciles with Total peers as
  // total − Both − No location data.
  const plotted = groups.reduce((n, g) => n + g.nodes.length, 0);
  const noGeoIps = new Set();
  let   noGeo    = 0;
  peers.forEach(p => {
    if (p.lat && p.lng) return;
    if (isDual(p)) {                       // count a dual IP once, as above
      if (noGeoIps.has(p.ip)) return;
      noGeoIps.add(p.ip);
    }
    noGeo++;
  });

  $("p-total").textContent     = fmt(peers.length);
  $("p-mainnet").textContent   = fmt(mainnetPeers.length);
  $("p-testnet").textContent   = fmt(peers.filter(p => p.network === "testnet").length);
  $("p-both").textContent      = fmt(new Set(peers.filter(isDual).map(p => p.ip)).size);
  $("p-countries").textContent = fmt(countries.size);
  $("p-nodes").textContent     = fmt(plotted);
  $("p-locations").textContent = fmt(groups.length);
  $("p-nogeo").textContent     = fmt(noGeo);
  $("row-nogeo").style.display = noGeo ? "" : "none";
  $("p-out").textContent       = fmt(outbound);
  $("p-in").textContent        = fmt(peers.length - outbound);
  $("p-ipv4").textContent      = fmt(peers.filter(p => !isIPv6(p.ip)).length);
  $("p-ipv6").textContent      = fmt(peers.filter(p =>  isIPv6(p.ip)).length);
  $("p-updated").textContent   = updatedTs ? timeAgo(updatedTs) : "—";
  $("h-peers").textContent     = `${fmt(peers.length)} peers`;
  $("h-countries").textContent = `${fmt(countries.size)} countries`;

  // Version distribution — render both tabs
  const testnetPeers = peers.filter(p => p.network === "testnet");
  renderVerTab(mainnetPeers, "ver-legend-mainnet", "No mainnet peers");
  renderVerTab(testnetPeers, "ver-legend-testnet", "No testnet peers");
}

function renderVerTab(tabPeers, elId, emptyMsg) {
  const counts = {};
  tabPeers.forEach(p => { counts[p.user_agent] = (counts[p.user_agent] || 0) + 1; });
  const sorted = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const total  = tabPeers.length;
  $(elId).innerHTML = sorted.length
    ? sorted.map(([ua, n]) => `
      <div class="leg-row">
        <span class="leg-name" title="${esc(ua)}">${esc(ua)}</span>
        <span class="leg-pct">${fmtPct(n, total)} · ${n}</span>
      </div>`).join("")
    : `<div style="color:var(--muted);font-size:11px;padding:4px 0">${emptyMsg}</div>`;
}

function showVerTab(net, btn) {
  document.querySelectorAll(".ver-tab").forEach(b => b.classList.remove("active"));
  btn.classList.add("active");
  $("ver-legend-mainnet").style.display = net === "mainnet" ? "" : "none";
  $("ver-legend-testnet").style.display = net === "testnet" ? "" : "none";
}

// ── Price pills — from local price.json (06_price_collector.py) ──────────────
async function loadGrinPrice() {
  try {
    const r = await fetch("data/price.json?t=" + Date.now());
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    const usdt = data["GRIN_USDT"];
    const btc  = data["GRIN_BTC"];
    $("h-price").textContent     = usdt?.last != null ? "$" + fmtNum(usdt.last, 4) : "$—";
    $("h-btc-price").textContent = btc?.last  != null ? Math.round(btc.last * 1e8) + " sat" : "— sat";
  } catch {
    $("h-price").textContent     = "$—";
    $("h-btc-price").textContent = "— sat";
  }
}

// ── Left panel — filterable peer list ────────────────────────────────────────
let ALL_PEERS  = [];
// Set by clicking a grouped map dot. Kept out of .lp-filters on purpose: it isn't a
// dropdown the user can discover and set, it's a drill-down that arrives from the
// map, so it gets its own dismissable chip. It composes with the other filters —
// if the result is empty the chip and the "Showing 0 of N" line say why.
let LOC_FILTER = null;   // { key, label }

function showLocation(g) {
  LOC_FILTER = { key: g.key, label: groupLabel(g) };
  $("lp-loc-text").textContent = `📍 ${LOC_FILTER.label} · ${g.nodes.length} nodes`;
  $("lp-loc-chip").classList.add("on");
  openPeerPanel();
  renderPeerList();
}

function clearLocation() {
  LOC_FILTER = null;
  $("lp-loc-chip").classList.remove("on");
  renderPeerList();
}

function buildPeerList(peers) {
  ALL_PEERS = peers;

  const countries = [...new Set(peers.map(p => p.country).filter(Boolean))].sort();
  const fc = $("f-country"), prevC = fc.value;
  fc.innerHTML = '<option value="">All Countries</option>' +
    countries.map(c => `<option>${esc(c)}</option>`).join("");
  if (prevC && countries.includes(prevC)) fc.value = prevC;

  const versions = [...new Set(peers.map(p => p.user_agent).filter(Boolean))].sort();
  const fv = $("f-version"), prevV = fv.value;
  fv.innerHTML = '<option value="">All Versions</option>' +
    versions.map(v => `<option>${esc(v)}</option>`).join("");
  if (prevV && versions.includes(prevV)) fv.value = prevV;

  renderPeerList();
}

function renderPeerList() {
  const ipQuery   = $("f-ip").value.trim().toLowerCase();
  const country   = $("f-country").value;
  const version   = $("f-version").value;
  const direction = $("f-direction").value;
  const network   = $("f-network").value;
  const ipver     = $("f-ipver").value;

  let list = ALL_PEERS;
  if (ipQuery) {
    // "#a3f9" and "a3f9" both work. A lone "#" leaves nothing to match on — guard it,
    // or every id `includes("")` and typing "#" would silently show the whole list.
    const idQuery = ipQuery.replace(/^#/, "");
    list = list.filter(p =>
      (p.ip && p.ip.toLowerCase().includes(ipQuery)) ||
      (idQuery && p.node_id && p.node_id.toLowerCase().includes(idQuery))
    );
  }
  if (LOC_FILTER)   list = list.filter(p => p.lat && p.lng && coordKey(p) === LOC_FILTER.key);
  if (country)      list = list.filter(p => p.country === country);
  if (version)      list = list.filter(p => p.user_agent === version);
  if (direction)    list = list.filter(p => p.direction === direction);
  if (network)      list = list.filter(p => (p.network || "mainnet") === network);
  if (ipver === "4") list = list.filter(p => !isIPv6(p.ip));
  if (ipver === "6") list = list.filter(p =>  isIPv6(p.ip));
  list = [...list].sort((a, b) => (b.last_seen || 0) - (a.last_seen || 0));
  // "All networks" view: collapse a dual-net IP (one record on mainnet, one on
  // testnet) into a single row — keep the most recent (list is sorted desc).
  // When filtered to one net, each IP is already single-net so no dedup needed.
  if (!network) {
    const seen = new Set();
    list = list.filter(p => {
      if (!isDual(p)) return true;
      if (seen.has(p.ip)) return false;
      seen.add(p.ip);
      return true;
    });
  }
  window._filteredPeers = list;

  $("lp-count").textContent = `Showing ${list.length} of ${ALL_PEERS.length} peers`;

  $("peer-list").innerHTML = list.map((p, i) => {
    const flag = displayFlag(p.country_code || "");
    const loc  = [displayCity(p.city), p.country].filter(Boolean).join(", ") || "Unknown";
    const seen = p.last_seen ? timeAgo(p.last_seen) : "active";
    const dual = !network && isDual(p);
    const dotColor = dual ? DUAL_COLOR : (NET_COLOR[p.network] || NET_COLOR.mainnet);
    const dot  = `<span style="color:${dotColor}">●</span>`;
    // dual row spans two ports — show the IP without a single (misleading) port
    const ipLabel = `${esc(p.ip)}${(!dual && p.port) ? ":" + esc(p.port) : ""}`;
    // The node id is what tells two hosts in the same masked /24 apart.
    const nid = p.node_id
      ? `<span class="pi-id" title="Node id — the IP above is masked to a /24, so this is what distinguishes two nodes sharing it">#${esc(p.node_id)}</span>`
      : "";
    return `<div class="peer-item" data-i="${i}">
      <div class="pi-row1">
        <span class="pi-ip">${dot} ${ipLabel}</span>
        ${nid}
        <span class="pi-seen">${seen}</span>
      </div>
      <div class="pi-row2">
        <span class="pi-loc">${flag} ${esc(loc)}</span>
        <span class="pi-ua" title="${esc(p.user_agent || "")}">${esc(shortUA(p.user_agent))}</span>
      </div>
    </div>`;
  }).join("");
}

// Click a row — fly map to that peer, all the way in. flyToPeer() (not a bare
// flyTo) so the deep-zoom basemap tier starts downloading as the flight starts,
// not when it lands.
$("peer-list").addEventListener("click", e => {
  const item = e.target.closest(".peer-item");
  if (!item) return;
  const p = window._filteredPeers[+item.dataset.i];
  if (!p || !p.lat || !p.lng) return;
  flyToPeer(p.lat, p.lng);
});

$("f-ip").addEventListener("input",          renderPeerList);
$("f-country").addEventListener("change",    renderPeerList);
$("f-version").addEventListener("change",    renderPeerList);
$("f-direction").addEventListener("change",  renderPeerList);
$("f-network").addEventListener("change",    renderPeerList);
$("f-ipver").addEventListener("change",      renderPeerList);

// ── Left panel toggle ─────────────────────────────────────────────────────────
function toggleLeftPanel(show) {
  $("left-panel").classList.toggle("lp-hidden", !show);
  $("lp-toggle").classList.toggle("lp-btn-visible", !show);
}
$("lp-close").addEventListener("click",  () => toggleLeftPanel(false));
$("lp-toggle").addEventListener("click", () => toggleLeftPanel(true));
$("lp-loc-clear").addEventListener("click", clearLocation);

// Open the peer list from the map. On mobile the two panels are exclusive and the
// bottom bar tracks which one is up, so a drill-down has to set that state too —
// otherwise the bar shows nothing active while the list is open.
function openPeerPanel() {
  toggleLeftPanel(true);
  if (window.matchMedia("(max-width: 720px)").matches) {
    $("panel").style.display = "none";
    $("mb-peers").classList.add("mb-active");
    $("mb-network").classList.remove("mb-active");
  }
}

// ── Mobile panel toggles ──────────────────────────────────────────────────────
function mobilePeers() {
  const lp   = $("left-panel");
  const rp   = $("panel");
  const open = lp.classList.contains("lp-hidden");
  lp.classList.toggle("lp-hidden", !open);
  rp.style.display = "none";
  $("mb-peers").classList.toggle("mb-active", open);
  $("mb-network").classList.remove("mb-active");
}
function mobileNetwork() {
  const rp   = $("panel");
  const lp   = $("left-panel");
  const open = rp.style.display === "none" || rp.style.display === "";
  rp.style.display = open ? "block" : "none";
  lp.classList.add("lp-hidden");
  $("mb-network").classList.toggle("mb-active", open);
  $("mb-peers").classList.remove("mb-active");
}

if (window.matchMedia("(max-width: 720px)").matches) {
  $("left-panel").classList.add("lp-hidden");
  $("panel").style.display = "none";
}

// ── Theme management ──────────────────────────────────────────────────────────
let currentTheme = localStorage.getItem("grin-theme") || "matrix";

const THEME_LABELS = {
  dark:   "◼ Default",
  light:  "◻ Light",
  matrix: "▓ Matrix",
  hp:     "✦ Harry Potter",
};

function applyTheme(theme) {
  currentTheme = theme;
  localStorage.setItem("grin-theme", theme);
  if (theme === "dark") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", theme);
  }

  const pillBtn = $("theme-pill-btn");
  if (pillBtn) pillBtn.textContent = (THEME_LABELS[theme] || THEME_LABELS.dark) + " ▾";

  document.querySelectorAll(".tm-item").forEach(b =>
    b.classList.toggle("active", b.dataset.theme === theme)
  );

  // Restyle the basemap in place. NOT a remove/re-add: keeping the one layer is
  // what preserves its position under the dots in the canvas draw order, and it
  // leaves exactly one place where basemap options are written.
  if (basemapLayer) {
    // A FUNCTION, not an object: L.GeoJSON.setStyle passes each layer's own feature
    // through it, which is the only way land and the border mesh get different options.
    // Handing it a flat object would give the border mesh a fill and blot out Eurasia.
    basemapLayer.setStyle(f => basemapStyleFor(theme, f));
    // Belt and braces — setStyle does not reorder, but a tier fetch may still be in
    // flight on an early theme switch. A tier that lands LATER is styled correctly
    // regardless: makeBasemapLayer's style callback reads currentTheme live.
    if (markersLayer) markersLayer.bringToFront();
  }
}

function initTheme() {
  applyTheme(currentTheme);

  $("theme-pill-btn").addEventListener("click", e => {
    e.stopPropagation();
    $("theme-menu").classList.toggle("open");
  });

  document.addEventListener("click", () => $("theme-menu").classList.remove("open"));

  document.querySelectorAll(".tm-item").forEach(btn => {
    btn.addEventListener("click", () => {
      applyTheme(btn.dataset.theme);
      $("theme-menu").classList.remove("open");
    });
  });
}

// ── Boot — load once, no auto-refresh ─────────────────────────────────────────
async function boot() {
  try {
    const data = await fetch(DATA_URL + "?t=" + Date.now()).then(r => r.json());

    // Filter to peers active in the last 30 days (ACTIVE_WINDOW_SEC = PEER_HISTORY_DAYS)
    const now    = Math.floor(Date.now() / 1000);
    const cutoff = now - ACTIVE_WINDOW_SEC;
    const peers  = (data.peers || []).filter(p =>
      p.last_seen && p.last_seen >= cutoff
    );

    indexDualIps(peers);
    HAS_NODE_ID = peers.some(p => p.node_id);
    // Don't advertise a search the data can't answer (pre-node_id peers.json).
    if (!HAS_NODE_ID) $("f-ip").placeholder = "Search IP address…";

    // Group once and hand the same groups to both consumers, so the panel's
    // "Nodes on map" / "Map locations" always describe what is actually drawn.
    const groups = groupPeersByLocation(peers);

    if (!leafletMap) initMap();
    buildMarkers(groups);
    updatePanel(peers, groups, data.updated);
    buildPeerList(peers);
  } catch (e) {
    console.error(e);
    $("loading").innerHTML =
      `<p style="color:#f85149">Failed to load peer data.<br>Ensure the collector has run at least once.</p>`;
    return;
  } finally {
    $("loading").style.display = "none";
  }

  // Load price independently — don't block the map if CoinGecko is slow
  loadGrinPrice();
}

// Fallback: if the deploy step hasn't substituted __SITE_URL__ yet, derive it from
// the live origin so canonical/og URLs are still valid (meta only — JSON-LD is fixed at deploy).
(function fixSiteUrl() {
  const origin = location.origin;
  const canon = document.querySelector('link[rel="canonical"]');
  if (canon && canon.href.includes("__SITE_URL__")) canon.href = origin + "/";
  document.querySelectorAll('meta[content*="__SITE_URL__"]').forEach(m =>
    m.setAttribute("content", m.getAttribute("content").replace(/__SITE_URL__/g, origin))
  );
})();

initTheme();
boot();

// ── API docs modal ────────────────────────────────────────────────────────────
(function () {
  const overlay  = $("api-overlay");
  const closeBtn = $("api-close");
  const openBtn  = $("api-docs-btn");

  function openModal() {
    const base = window.location.origin;
    $("api-base-url").innerHTML = 'Base URL: <span>' + base + '</span>';
    ["summary", "hashrate", "difficulty", "transactions", "fees", "active_peers", "versions", "price", "issuance"].forEach(ep => {
      const el = $("ep-" + ep);
      if (el) el.href = base + "/api/" + ep;
    });
    overlay.classList.add("open");
    document.body.style.overflow = "hidden";
  }
  function closeModal() {
    overlay.classList.remove("open");
    document.body.style.overflow = "";
  }

  openBtn.addEventListener("click", e => { e.preventDefault(); openModal(); });
  closeBtn.addEventListener("click", closeModal);
  overlay.addEventListener("click", e => { if (e.target === overlay) closeModal(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") closeModal(); });

  // Collapsible endpoint descriptions
  overlay.addEventListener("click", e => {
    const ep = e.target.closest(".api-endpoint");
    if (!ep || e.target.closest("a")) return;
    ep.classList.toggle("open");
  });
})();

// Click handlers for the page controls (no onclick attributes: the CSP refuses them).
document.querySelectorAll("#zoom-ctrl [data-zoom]").forEach(b => b.addEventListener("click", () => {
  if (!leafletMap) return;
  if (b.dataset.zoom === "in") leafletMap.zoomIn(); else leafletMap.zoomOut();
}));
document.querySelectorAll(".ver-tab[data-ver]").forEach(b =>
  b.addEventListener("click", () => showVerTab(b.dataset.ver, b)));
document.getElementById("mb-peers").addEventListener("click", mobilePeers);
document.getElementById("mb-network").addEventListener("click", mobileNetwork);
// An endpoint link opens the file; it must not also toggle its card.
document.querySelectorAll("a.api-path").forEach(a =>
  a.addEventListener("click", e => e.stopPropagation()));
