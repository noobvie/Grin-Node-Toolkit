// stats.html page script. Kept out of the page so the stats vhost's
// Content-Security-Policy can refuse inline script (script-src 'self').

// Fallback: resolve __SITE_URL__ in canonical/og meta from the live origin if the
// deploy step hasn't substituted it yet (JSON-LD is fixed at deploy time).
(function fixSiteUrl() {
  const origin = location.origin;
  const canon = document.querySelector('link[rel="canonical"]');
  if (canon && canon.href.includes("__SITE_URL__")) canon.href = canon.getAttribute("href").replace(/__SITE_URL__/g, origin);
  document.querySelectorAll('meta[content*="__SITE_URL__"]').forEach(m =>
    m.setAttribute("content", m.getAttribute("content").replace(/__SITE_URL__/g, origin))
  );
})();

// ── Config ───────────────────────────────────────────────────────────────────
const DATA = "data/";
const REFRESH_MS = 5 * 60 * 1000;  // re-fetch every 5 minutes
const VERSION_COLORS = [
  "#ff9900","#58a6ff","#3fb950","#bc8cff","#f85149","#d29922","#79c0ff",
  "#ec6cb9","#39c5cf","#ff7b72","#8b949e",
];

// ── Helpers ───────────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const fmtNum = (n, d=0) => {
  const [int, dec] = Number(n).toFixed(d).split(".");
  const intFmt = int.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return d > 0 ? intFmt + "," + dec : intFmt;
};
const fmt = (n, d=0) => fmtNum(n, d);
// Mempool buckets (week+) are small per-hour / per-day AVERAGES, often fractional
// (e.g. 0.5). Plain fmt(v,0) rounded those to "0", so week/month/year/all looked
// empty even with real values. Show one decimal while fractional, plain integers
// once whole: 0.5, 1, 1.5 … then 4, 5, 6. Used for both ticks and tooltips.
const fmtMp = v => Number.isInteger(v) ? fmt(v, 0) : fmt(v, 1);
const fmtGPS = v => {
  if (v >= 1e6) return fmtNum(v/1e6, 2) + " MG/s";
  if (v >= 1e3) return fmtNum(v/1e3, 2) + " kG/s";
  return fmtNum(v, 2) + " G/s";
};
// Tick-only variants: no trailing decimals (cleaner axis labels)
const fmtGPSTick = v => {
  if (v >= 1e6) return fmtNum(v/1e6, 0) + " MG/s";
  if (v >= 1e3) return fmtNum(v/1e3, 0) + " kG/s";
  return fmtNum(v, 0) + " G/s";
};
const fmtDiffTick = v => {
  if (v >= 1e9) return fmtNum(v/1e9, 0) + "G";
  if (v >= 1e6) return fmtNum(v/1e6, 0) + "M";
  if (v >= 1e3) return fmtNum(v/1e3, 0) + "K";
  return fmtNum(v, 0);
};
const fmtSupply = v => {
  if (v >= 1e6) return fmtNum(v/1e6, 2) + "M ツ";
  if (v >= 1e3) return fmtNum(v/1e3, 1) + "K ツ";
  return fmtNum(v, 0) + " ツ";
};
const fmtDiff = v => {
  if (v >= 1e9) return fmtNum(v/1e9, 3) + "G";
  if (v >= 1e6) return fmtNum(v/1e6, 2) + "M";
  if (v >= 1e3) return fmtNum(v/1e3, 1) + "K";
  return fmtNum(v, 0);
};
// v is in nGrin; always display in Grin for clarity
const fmtFee     = v => fmtNum(v / 1e9, 2) + " Grin";
const fmtFeeTick = v => {
  const g = v / 1e9;
  if (g >= 10)  return fmtNum(g, 0) + " Grin";   // daily totals (Year/All Time)
  if (g >= 0.1) return fmtNum(g, 2) + " Grin";   // hourly totals (Month/Week)
  return fmtNum(g, 3) + " Grin";                  // per-block (Day)
};
// Compact integer counts (kernels / outputs): 1.23M, 4.56K …
const fmtCount = v => {
  if (v >= 1e9) return fmtNum(v / 1e9, 2) + "B";
  if (v >= 1e6) return fmtNum(v / 1e6, 2) + "M";
  if (v >= 1e3) return fmtNum(v / 1e3, 1) + "K";
  return fmtNum(v, 0);
};
const fmtCountTick = v => {
  // 1 decimal so a tight axis (e.g. 5.1M–5.9M) keeps resolution instead of
  // collapsing every tick to a duplicated "5M"/"6M".
  if (v >= 1e6) return fmtNum(v / 1e6, 1) + "M";
  if (v >= 1e3) return fmtNum(v / 1e3, 1) + "K";
  return fmtNum(v, 0);
};
// USD money with magnitude suffix: $1.23M, $4.56K, $789
const fmtUSD = v => {
  if (v == null || isNaN(v)) return "—";
  if (v >= 1e9) return "$" + fmtNum(v / 1e9, 2) + "B";
  if (v >= 1e6) return "$" + fmtNum(v / 1e6, 2) + "M";
  if (v >= 1e3) return "$" + fmtNum(v / 1e3, 1) + "K";
  return "$" + fmtNum(v, 0);
};
const timeAgo = ts => {
  const s = Math.floor(Date.now()/1000) - ts;
  if (s < 60)   return s + "s ago";
  if (s < 3600) return Math.floor(s/60) + "m ago";
  return Math.floor(s/3600) + "h ago";
};
const fetchJSON = async url => {
  const r = await fetch(url + "?t=" + Date.now());
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
};
const tryFetchJSON = async url => { try { return await fetchJSON(url); } catch { return null; } };

// Aggregate hourly [[ts,v],...] data down to one point per calendar day.
// sum=false (default): average — used for hashrate/difficulty (rate metrics).
// sum=true: total — used for transactions/fees (count/amount metrics).
// zeroAsNull: treat a 0 value as "no sample that hour" (e.g. country_count before
// tracking began) — exclude it from the day's average but keep the day present so
// the series stays index-aligned with the peer lines. Days with only zeros emit null.
function aggToDaily(pts, sum = false, zeroAsNull = false) {
  const byDay = new Map();
  (pts || []).forEach(([ts, v]) => {
    const dk = Math.floor(ts / 86400) * 86400;
    if (!byDay.has(dk)) byDay.set(dk, [0, 0]);      // mark the day as seen
    if (zeroAsNull && v <= 0) return;               // don't fold a no-sample value in
    const [s, c] = byDay.get(dk);
    byDay.set(dk, [s + v, c + 1]);
  });
  return [...byDay.entries()].map(([dk, [s, c]]) =>
    [dk, c > 0 ? (sum ? s : s / c) : (zeroAsNull ? null : 0)]
  );
}

function makeLineChart(id, label, color, yFmt, suggestedMax, yFmtTick = null) {
  const ctx = $(id).getContext("2d");
  return new Chart(ctx, {
    type: "line",
    data: {
      datasets: [{
        label,
        data: [],
        borderColor: color,
        backgroundColor: color + "18",
        borderWidth: 1.5,
        pointRadius: 0,
        fill: true,
        tension: 0.3,
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: ctx => " " + yFmt(ctx.parsed.y),
            title: items => {
              const d = new Date(items[0].parsed.x);
              return d.toLocaleString();
            },
          }
        }
      },
      scales: {
        x: {
          type: "time",
          time: { tooltipFormat: "MMM d yyyy HH:mm" },
          // 'data' (vs the default 'ticks') spans the axis exactly first→last candle
          // so sparse ranges (e.g. a 3-month BTC year view) don't get padded out to
          // the nearest month boundary, leaving big empty bands on both ends.
          bounds: "data",
          ticks: { maxTicksLimit: 8 },
        },
        y: {
          ticks: { callback: v => (yFmtTick || yFmt)(v) },
        }
      }
    }
  });
}

function makeMultiChart(id, yFmt1, yFmt2, yFmt1Tick = null, yFmt2Tick = null) {
  const ctx = $(id).getContext("2d");
  return new Chart(ctx, {
    type: "line",
    data: {
      datasets: [
        {
          label: "Transactions",
          data: [],
          borderColor: "#3fb950",
          backgroundColor: "#3fb950" + "18",
          borderWidth: 1.5,
          pointRadius: 0,
          fill: true,
          tension: 0.3,
          yAxisID: "y1",
          hidden: false,
        },
        {
          label: "Fees",
          data: [],
          borderColor: "#bc8cff",
          backgroundColor: "#bc8cff" + "18",
          borderWidth: 1.5,
          pointRadius: 0,
          fill: false,
          tension: 0.3,
          yAxisID: "y2",
          hidden: false,
        }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: ctx => {
              const fmt = ctx.datasetIndex === 0 ? yFmt1 : yFmt2;
              return ctx.dataset.label + ": " + fmt(ctx.parsed.y);
            },
            title: items => {
              const d = new Date(items[0].parsed.x);
              return d.toLocaleString();
            },
          }
        }
      },
      scales: {
        x: {
          type: "time",
          time: { tooltipFormat: "MMM d yyyy HH:mm" },
          // 'data' (vs the default 'ticks') spans the axis exactly first→last candle
          // so sparse ranges (e.g. a 3-month BTC year view) don't get padded out to
          // the nearest month boundary, leaving big empty bands on both ends.
          bounds: "data",
          ticks: { maxTicksLimit: 8 },
        },
        y1: {
          type: "linear",
          position: "left",
          ticks: { callback: v => (yFmt1Tick || yFmt1)(v) },
          title: { display: true, text: "Transactions" }
        },
        y2: {
          type: "linear",
          position: "right",
          ticks: { callback: v => (yFmt2Tick || yFmt2)(v) },
          title: { display: true, text: "Fees" },
          grid: { drawOnChartArea: false }
        }
      }
    }
  });
}

// Kernels (left axis) + Outputs (right axis) — cumulative chain-state levels.
function makeChainChart(id) {
  const ctx = $(id).getContext("2d");
  return new Chart(ctx, {
    type: "line",
    data: {
      datasets: [
        {
          label: "Kernels", data: [], borderColor: "#ff9900",
          backgroundColor: "#ff990018", borderWidth: 1.5, pointRadius: 0,
          fill: true, tension: 0.3, yAxisID: "y1", hidden: false,
        },
        {
          label: "Outputs", data: [], borderColor: "#58a6ff",
          backgroundColor: "#58a6ff18", borderWidth: 1.5, pointRadius: 0,
          fill: false, tension: 0.3, yAxisID: "y2", hidden: false,
        },
        {
          label: "Unspent (UTXO)", data: [], borderColor: "#3fb950",
          backgroundColor: "#3fb95018", borderWidth: 1.5, pointRadius: 0,
          fill: false, tension: 0.3, yAxisID: "y2", hidden: true,
        },
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: ctx => ctx.dataset.label + ": " + fmtCount(ctx.parsed.y),
            title: items => new Date(items[0].parsed.x).toLocaleString(),
          }
        }
      },
      scales: {
        x: {
          type: "time",
          time: { tooltipFormat: "MMM d yyyy HH:mm" },
          bounds: "data",
          ticks: { maxTicksLimit: 8 },
        },
        y1: {
          type: "linear", position: "left",
          ticks: { callback: v => fmtCountTick(v) },
          title: { display: true, text: "Kernels" }
        },
        y2: {
          type: "linear", position: "right",
          ticks: { callback: v => fmtCountTick(v) },
          title: { display: true, text: "Outputs" },
          grid: { drawOnChartArea: false }
        }
      }
    }
  });
}

// Append a 2-digit alpha to a #rrggbb hex; passes through anything else unchanged.
function hexAlpha(hex, alpha) {
  const h = (hex || "").trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(h)) return h || "#58a6ff";
  return h + Math.round(alpha * 255).toString(16).padStart(2, "0");
}

// Volume bars use the current theme's --blue so they stay legible on every theme
// (dark / light / matrix / hp) and read as distinct from the price line's hue.
function volBarColor() {
  const blue = getComputedStyle(document.documentElement).getPropertyValue("--blue");
  return hexAlpha(blue, 0.6);
}

// External tooltip: renders the hover readout into a fixed box pinned to the chart
// corner instead of a cursor-following popup, so it never covers the data underneath.
// Reuses each chart's existing label/title callbacks (via tt.title / tt.body).
function makeExternalReadout(readoutId) {
  return (context) => {
    const el = document.getElementById(readoutId);
    if (!el) return;
    const tt = context.tooltip;
    if (!tt || tt.opacity === 0) { el.classList.remove("show"); return; }
    const title = (tt.title && tt.title[0]) || "";
    const rows = (tt.body || []).map((b, i) => {
      const lc  = (tt.labelColors && tt.labelColors[i]) || {};
      const col = (lc.borderColor && lc.borderColor !== "transparent")
                ? lc.borderColor : (lc.backgroundColor || "var(--text)");
      return `<div class="ro-row"><span class="ro-dot" style="background:${col}"></span>${b.lines.join(" ")}</div>`;
    }).join("");
    el.innerHTML = `<div class="ro-title">${title}</div>${rows}`;
    el.classList.add("show");
  };
}

function makePriceChartUSDT(id) {
  const ctx = $(id).getContext("2d");
  return new Chart(ctx, {
    type: "line",
    data: {
      datasets: [
        {
          label: "GRIN/USDT",
          data: [],
          borderColor: "#3fb950",
          backgroundColor: "#3fb95018",
          borderWidth: 1.5,
          pointRadius: 0,
          fill: true,
          tension: 0.3,
          spanGaps: false,
          yAxisID: "y",
          order: 1,
        },
        {
          type: "bar",
          label: "Volume (GRIN)",
          data: [],
          backgroundColor: "#58a6ff99",
          borderColor: "transparent",
          borderWidth: 0,
          yAxisID: "yVol",
          order: 2,
        },
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          enabled: false,
          external: makeExternalReadout("readout-price-usdt"),
          callbacks: {
            label: ctx => {
              if (ctx.datasetIndex === 0) return `$${fmtNum(ctx.parsed.y, 5)}`;
              return `Vol: ${fmtNum(ctx.parsed.y, 0)} GRIN`;
            },
            title: items => new Date(items[0].parsed.x).toLocaleString(),
          }
        }
      },
      scales: {
        x: {
          type: "time",
          time: { tooltipFormat: "MMM d yyyy HH:mm" },
          // 'data' (vs the default 'ticks') spans the axis exactly first→last candle
          // so sparse ranges (e.g. a 3-month BTC year view) don't get padded out to
          // the nearest month boundary, leaving big empty bands on both ends.
          bounds: "data",
          // A bar dataset (volume) otherwise switches the time scale into offset
          // mode, padding half a candle of empty space at each edge so the price
          // line never reaches the vertical axes. Force it off → line spans flush.
          offset: false,
          ticks: { maxTicksLimit: 8 },
        },
        y: {
          type: "linear",
          position: "left",
          ticks: { callback: v => "$" + fmtNum(v, v < 0.001 ? 6 : v < 0.01 ? 5 : 4) },
        },
        yVol: {
          type: "linear",
          position: "right",
          display: false,
          beginAtZero: true,
          grid: { drawOnChartArea: false },
        },
      }
    }
  });
}

function makePriceChartBTC(id) {
  const ctx = $(id).getContext("2d");
  return new Chart(ctx, {
    type: "line",
    data: {
      datasets: [
        {
          label: "GRIN/BTC (sats)",
          data: [],
          borderColor: "#ffd700",
          backgroundColor: "#ffd70018",
          borderWidth: 1.5,
          pointRadius: 0,
          fill: true,
          tension: 0.3,
          spanGaps: false,
          yAxisID: "y",
          order: 1,
        },
        {
          type: "bar",
          label: "Volume (GRIN)",
          data: [],
          backgroundColor: "#58a6ff99",
          borderColor: "transparent",
          borderWidth: 0,
          yAxisID: "yVol",
          order: 2,
        },
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          enabled: false,
          external: makeExternalReadout("readout-price-btc"),
          callbacks: {
            label: ctx => {
              if (ctx.datasetIndex === 0) return `${fmtNum(ctx.parsed.y, 0)} sat`;
              return `Vol: ${fmtNum(ctx.parsed.y, 0)} GRIN`;
            },
            title: items => new Date(items[0].parsed.x).toLocaleString(),
          }
        }
      },
      scales: {
        x: {
          type: "time",
          time: { tooltipFormat: "MMM d yyyy HH:mm" },
          // 'data' (vs the default 'ticks') spans the axis exactly first→last candle
          // so sparse ranges (e.g. a 3-month BTC year view) don't get padded out to
          // the nearest month boundary, leaving big empty bands on both ends.
          bounds: "data",
          // A bar dataset (volume) otherwise switches the time scale into offset
          // mode, padding half a candle of empty space at each edge so the price
          // line never reaches the vertical axes. Force it off → line spans flush.
          offset: false,
          ticks: { maxTicksLimit: 8 },
        },
        y: {
          type: "linear",
          position: "left",
          ticks: { callback: v => fmtNum(v, 0) + " sat" },
        },
        yVol: {
          type: "linear",
          position: "right",
          display: false,
          beginAtZero: true,
          grid: { drawOnChartArea: false },
        },
      }
    }
  });
}

// ── Inflation comparison chart ────────────────────────────────────────────────
const MAINNET_TS = 1547510400; // 2019-01-15 00:00 UTC (seconds)

const _PROJ_YEAR   = new Date().getUTCFullYear(); // current year and beyond = projected (dashed)
const _INFL_END_YR = 2050;                        // projection horizon

function grinInflationByYear() {
  // 2019 is excluded: mainnet launched Jan 15 so supply ≈ 0 at year start → undefined rate.
  // Completed years use actual seconds-per-year; current year and beyond use projected
  // full-year emission (GRINS_PER_YEAR) so the chart shows the expected annual dilution rate.
  const GRINS_PER_YEAR = 365.25 * 86400;
  const pts = [];
  const currentYear = new Date().getUTCFullYear();
  for (let y = 2020; y <= _INFL_END_YR; y++) {
    const tsStart = Date.UTC(y, 0, 1) / 1000;
    const supply  = tsStart - MAINNET_TS;
    const rate = y < currentYear
      ? ((Date.UTC(y + 1, 0, 1) / 1000 - tsStart) / supply) * 100  // completed year
      : (GRINS_PER_YEAR / supply) * 100;                             // projected (current + future)
    pts.push({ x: Date.UTC(y, 6, 1), y: Math.round(rate * 10) / 10 });
  }
  return pts;
}

function btcInflationByYear() {
  // Halving timestamps (seconds UTC). Halvings 1-4 are actual; 5-10 estimated at
  // 4 Julian-year intervals (365.25 × 86400 × 4 = 126,144,000 s) from Halving 4.
  const halvings = [
    { ts: 1231006505, subsidy: 50           }, // Genesis    Jan  3 2009
    { ts: 1354116278, subsidy: 25           }, // Halving 1  Nov 28 2012
    { ts: 1468082773, subsidy: 12.5         }, // Halving 2  Jul  9 2016
    { ts: 1589225023, subsidy: 6.25         }, // Halving 3  May 11 2020
    { ts: 1713571767, subsidy: 3.125        }, // Halving 4  Apr 19 2024 (actual)
    { ts: 1839715767, subsidy: 1.5625       }, // Halving 5  ~Apr 2028 (est.)
    { ts: 1965859767, subsidy: 0.78125      }, // Halving 6  ~Apr 2032 (est.)
    { ts: 2092003767, subsidy: 0.390625     }, // Halving 7  ~Apr 2036 (est.)
    { ts: 2218147767, subsidy: 0.1953125    }, // Halving 8  ~Apr 2040 (est.)
    { ts: 2344291767, subsidy: 0.09765625   }, // Halving 9  ~Apr 2044 (est.)
    { ts: 2470435767, subsidy: 0.048828125  }, // Halving 10 ~Apr 2048 (est.)
  ];
  const BLOCK_SEC = 600;

  function subsidyAt(ts) {
    for (let i = halvings.length - 1; i >= 0; i--)
      if (ts >= halvings[i].ts) return halvings[i].subsidy;
    return 50;
  }

  function supplyAt(ts) {
    let supply = 0;
    for (let i = 0; i < halvings.length; i++) {
      if (ts <= halvings[i].ts) break;
      const pEnd = i + 1 < halvings.length ? Math.min(ts, halvings[i + 1].ts) : ts;
      supply += Math.floor((pEnd - halvings[i].ts) / BLOCK_SEC) * halvings[i].subsidy;
    }
    return supply;
  }

  const BTC_BLOCKS_PER_YEAR = 365.25 * 144;
  const pts = [];
  const currentYear = new Date().getUTCFullYear();
  for (let y = 2019; y <= _INFL_END_YR; y++) {
    const tsStart     = Date.UTC(y, 0, 1) / 1000;
    const tsEnd       = Date.UTC(y + 1, 0, 1) / 1000;
    const supplyStart = supplyAt(tsStart);
    let newBtc;
    if (y >= currentYear) {
      // Current or future year: project full-year expected new supply
      const yearEndEst = tsStart + 365.25 * 86400;
      const midHalving = halvings.find(h => h.ts >= tsStart && h.ts < yearEndEst);
      if (midHalving) {
        const dPre  = (midHalving.ts - tsStart) / 86400;
        const dPost = 365.25 - dPre;
        newBtc = dPre  * 144 * subsidyAt(tsStart)
               + dPost * 144 * subsidyAt(midHalving.ts + 1);
      } else {
        newBtc = BTC_BLOCKS_PER_YEAR * subsidyAt(tsStart);
      }
    } else {
      // Completed year: count actual blocks mined, split at any halving boundary
      const midHalving = halvings.find(h => h.ts >= tsStart && h.ts < tsEnd);
      if (midHalving) {
        newBtc = Math.floor((midHalving.ts - tsStart) / BLOCK_SEC) * subsidyAt(tsStart)
               + Math.floor((tsEnd - midHalving.ts)   / BLOCK_SEC) * subsidyAt(tsEnd - 1);
      } else {
        newBtc = Math.floor((tsEnd - tsStart) / BLOCK_SEC) * subsidyAt(tsStart);
      }
    }
    pts.push({ x: Date.UTC(y, 6, 1), y: Math.round((newBtc / supplyStart) * 10000) / 100 });
  }
  return pts;
}

// USD M2 and Gold are loaded from /api/issuance (issuance.json, built by 06_collector.py).
// Datasets start empty and are populated by updateInflationM2Gold() once loadAll() fetches the JSON.
// _inflAll stores the full unfiltered data for each dataset so time-range filtering can slice it.

const _inflAll = [[], [], [], []];
let _inflRangeYrs = null;

function makeInflationChart(id) {
  _inflAll[0] = grinInflationByYear();
  _inflAll[1] = btcInflationByYear();
  const ctx = $(id).getContext("2d");
  const mkDs = (label, border, order) => ({
    label,
    data: [],
    borderColor: border,
    backgroundColor: border.slice(0, 7) + "18",
    borderWidth: 1.5,
    pointRadius: 4,
    pointHoverRadius: 6,
    fill: false,
    tension: 0.3,
    order,
  });
  // GRIN and BTC are deterministic to 2050 — dash segments at currentYear and beyond.
  const projSeg = { segment: {
    borderDash: ctx => new Date(ctx.p0.parsed.x).getUTCFullYear() >= _PROJ_YEAR ? [5, 4] : undefined,
  }};
  return new Chart(ctx, {
    type: "line",
    data: {
      datasets: [
        { ...mkDs("GRIN",      "#ff9900", 1), ...projSeg },
        { ...mkDs("BTC",       "#ffd700", 2), ...projSeg },
        mkDs("USD M2",    "#58a6ff", 3),
        mkDs("Gold",   "#c0c0c0", 4),
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "x", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: ctx => {
              if (ctx.dataset.hidden) return null;
              const v = ctx.parsed.y;
              return ` ${ctx.dataset.label}: ${fmtNum(v, v < 1 ? 2 : v < 10 ? 1 : 0)}%`;
            },
            title: items => {
              const d = new Date(items[0].parsed.x);
              return d.getUTCFullYear().toString();
            },
          }
        }
      },
      scales: {
        x: {
          type: "time",
          time: { unit: "year", tooltipFormat: "yyyy" },
          ticks: { maxTicksLimit: 8 },
        },
        y: {
          type: "logarithmic",
          ticks: {
            callback: v => {
              // Only label clean powers/multiples to avoid clutter on log scale
              const labels = [0.5, 1, 2, 5, 10, 20, 50, 100, 200];
              return labels.includes(v) ? fmtNum(v, v < 1 ? 1 : 0) + "%" : "";
            },
          }
        }
      }
    }
  });
}

function toggleInflDs(idx) {
  if (!charts.inflation) return;
  const ds  = charts.inflation.data.datasets[idx];
  ds.hidden = !ds.hidden;
  const btn = document.querySelector(`#infl-toggles [data-ds="${idx}"]`);
  if (btn) btn.classList.toggle("active", !ds.hidden);
  charts.inflation.update("none");
}

function setInflRange(yrs, btn) {
  _inflRangeYrs = yrs;
  document.querySelectorAll('#infl-range .range-btn').forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  _applyInflRange();
}

function _applyInflRange() {
  if (!charts.inflation) return;
  const now  = new Date().getUTCFullYear();
  const minY = _inflRangeYrs ? now - _inflRangeYrs + 1 : 0;
  // 3Y/5Y cap at current year so range buttons show only actual/current data.
  // "All" (null) shows full history + projections to 2050.
  const maxY = _inflRangeYrs ? now : 9999;
  charts.inflation.data.datasets.forEach((ds, i) => {
    ds.data = _inflAll[i].filter(p => {
      const y = new Date(p.x).getUTCFullYear();
      return y >= minY && y <= maxY;
    });
  });
  charts.inflation.update("none");
}

function toggleChartInfo(baseId) {
  const panel = document.getElementById(baseId + "-panel");
  const btn   = document.getElementById(baseId + "-btn");
  if (!panel || !btn) return;
  const open = panel.classList.toggle("open");
  btn.classList.toggle("open", open);
}

function toggleInflInfo() {
  toggleChartInfo("infl-info");
  // Set API link href to absolute URL on first open
  const link = document.getElementById("infl-api-link");
  if (link && link.getAttribute("href") === "#") {
    link.href = window.location.origin + "/api/issuance";
    link.textContent = window.location.origin + "/api/issuance";
  }
}

function updateInflationM2Gold(inflJson) {
  if (!charts.inflation || !inflJson) return;
  // dataset index 2=USD M2, 3=Gold
  // Log scale cannot render zero or negative values — filter them out.
  // US M2 contracted in 2023 (~-3%); that year is intentionally absent.
  const toPoints = arr => arr
    .filter(d => d.rate_pct !== null && d.rate_pct !== undefined && d.rate_pct > 0)
    .map(d => ({ x: Date.UTC(d.year, 6, 1), y: d.rate_pct }));
  if (inflJson.usd_m2?.length) _inflAll[2] = toPoints(inflJson.usd_m2);
  if (inflJson.gold?.length)   _inflAll[3] = toPoints(inflJson.gold);
  _applyInflRange();
}

function makePeersChart(id) {
  const ctx = $(id).getContext("2d");
  const mkDs = (label, color, axis) => ({
    label,
    data: [],
    yAxisID: axis || "y",
    borderColor: color,
    backgroundColor: color + "18",
    borderWidth: 1.5,
    // Peer lines stay point-less. The Countries line gets dots only at its first and
    // last real points (radius array set per-update in updatePeersChart) so a lone
    // sample is still visible without cluttering a dense line.
    pointRadius: 0,
    pointHoverRadius: label === "Countries" ? 4 : 3,
    fill: false,
    tension: 0.3,
  });
  return new Chart(ctx, {
    type: "line",
    // Countries rides a separate right-hand axis (y1) so its ~tens scale stays
    // readable next to the peer lines' ~hundreds scale.
    data: { datasets: [mkDs("Mainnet", "#ff9900"), mkDs("Testnet", "#58a6ff"), mkDs("Countries", "#bc8cff", "y1")] },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          // Skip null placeholder points (e.g. Countries before tracking began) so
          // they don't render an empty row in the shared index tooltip.
          filter: item => item.parsed.y != null,
          callbacks: {
            label: ctx => {
              const unit = ctx.dataset.label === "Countries" ? "countries" : "peers";
              return ` ${ctx.dataset.label}: ${fmt(ctx.parsed.y, 0)} ${unit}`;
            },
            title: items => new Date(items[0].parsed.x).toLocaleString(),
          }
        }
      },
      scales: {
        x:  { type: "time", time: { tooltipFormat: "MMM d yyyy HH:mm" }, ticks: { maxTicksLimit: 8 } },
        y:  { title: { display: true, text: "Peers" }, ticks: { callback: v => fmt(v, 0) } },
        y1: {
          position: "right",
          display: false,            // shown only while the Countries overlay is active
          beginAtZero: true,
          grid: { drawOnChartArea: false },
          title: { display: true, text: "Countries", color: "#bc8cff" },
          ticks: { precision: 0, color: "#bc8cff", callback: v => fmt(v, 0) },
        },
      }
    }
  });
}

// ── Chart instances ───────────────────────────────────────────────────────────
const charts = {};
// Twemoji flag font is loaded async; canvas draws before it arrives show ISO
// letters, so redraw the countries chart once (see renderCountries).
let flagFontReady = false;
let activityMetric = "both";  // "tx", "fee", or "both"
let chainMetric    = "both";  // "kernels", "outputs", or "both"
let peersNetwork       = "both";  // "mainnet", "testnet", or "both" — controls peer lines
let peersShowCountries = true;    // independent overlay: distinct-country line on the right axis

function initCharts() {
  // Chart.defaults (color, borderColor, font) are set by initTheme() before this runs
  charts.hashrate   = makeLineChart("chart-hashrate",   "Hashrate",     "#ff9900", fmtGPS,  undefined, fmtGPSTick);
  charts.difficulty = makeLineChart("chart-difficulty", "Difficulty",   "#58a6ff", fmtDiff, undefined, fmtDiffTick);
  charts.activity    = makeMultiChart("chart-activity", v => fmt(v,1), fmtFee, v => fmt(v,0), fmtFeeTick);
  charts.mempool     = makeLineChart("chart-mempool", "Mempool", "#bc8cff", v => fmtMp(v) + " tx", undefined, fmtMp);
  charts.chain       = makeChainChart("chart-chain");
  charts.activePeers = makePeersChart("chart-peers");
  charts.priceUsdt   = makePriceChartUSDT("chart-price-usdt");
  charts.priceBtc    = makePriceChartBTC("chart-price-btc");
  charts.inflation   = makeInflationChart("chart-inflation");
  _applyInflRange(); // seed GRIN & BTC data with current range (All by default)
}

// Range state
const rangeState = { hr: "year", diff: "year", activity: "year", mempool: "month", chain: "year", activePeers: "month", priceUsdt: "year", priceBtc: "month" };

function updateChartData(chart, json, range) {
  let pts;
  const nowMs = Date.now();
  // "recent" is raw per-block — only use it for Day view.
  // "hourly" (24 pts/day) is aggregated to daily resolution for Year/All views so
  // the last 30 days don't appear 24× denser than older daily data.
  if (range === "all") {
    pts = [...(json.daily||[]), ...aggToDaily(json.hourly||[])];
  } else if (range === "year") {
    const cutoff = nowMs - 365 * 86400000;
    pts = [
      ...(json.daily||[]).filter(([ts]) => ts*1000 >= cutoff),
      ...aggToDaily(json.hourly||[]),
    ];
  } else if (range === "month") {
    const cutoff = nowMs - 30 * 86400000;
    pts = (json.hourly||[]).filter(([ts]) => ts*1000 >= cutoff);
  } else if (range === "week") {
    const cutoff = nowMs - 7 * 86400000;
    pts = (json.hourly||[]).filter(([ts]) => ts*1000 >= cutoff);
  } else {                           // day
    pts = [...(json.recent||[])];
  }
  // Deduplicate (later entries = more granular, overwrite coarser) then sort
  const byTs = new Map();
  pts.forEach(([ts, v]) => byTs.set(ts, v));
  const data = [...byTs.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ts, v]) => ({x: ts * 1000, y: v}));

  chart.data.datasets[0].data = data;
  chart.update("none");
}

function updateActivityChart(txJson, feeJson, range, metric) {
  let txPts, feePts;
  const nowMs = Date.now();
  
  const filterByRange = (json) => {
    // "recent" is raw per-block data — only use it for the Day view.
    // For Year/All views, aggregate hourly to daily resolution so the last
    // 30 days don't appear 24× denser than the older daily data.
    // sum=true: hourly values are totals (tx count / fee amount), so daily = sum of hours.
    if (range === "all") {
      return [...(json.daily||[]), ...aggToDaily(json.hourly||[], true)];
    } else if (range === "year") {
      const cutoff = nowMs - 365 * 86400000;
      return [
        ...(json.daily||[]).filter(([ts]) => ts*1000 >= cutoff),
        ...aggToDaily(json.hourly||[], true),
      ];
    } else if (range === "month") {
      const cutoff = nowMs - 30 * 86400000;
      return (json.hourly||[]).filter(([ts]) => ts*1000 >= cutoff);
    } else if (range === "week") {
      const cutoff = nowMs - 7 * 86400000;
      return (json.hourly||[]).filter(([ts]) => ts*1000 >= cutoff);
    } else {                          // day — raw per-block for high granularity
      return [...(json.recent||[])];
    }
  };
  
  txPts = filterByRange(txJson);
  feePts = filterByRange(feeJson);
  
  const byTs = (pts) => {
    const map = new Map();
    pts.forEach(([ts, v]) => map.set(ts, v));
    return [...map.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([ts, v]) => ({x: ts * 1000, y: v}));
  };
  
  const txData = byTs(txPts);
  const feeData = byTs(feePts);

  // Show no-data overlay when both datasets are empty
  const noDataEl = $("activity-no-data");
  if (noDataEl) noDataEl.style.display = (txData.length === 0 && feeData.length === 0) ? "flex" : "none";

  charts.activity.data.datasets[0].data = txData;
  charts.activity.data.datasets[1].data = feeData;
  
  // Update visibility based on metric selection
  charts.activity.data.datasets[0].hidden = metric === "fee";
  charts.activity.data.datasets[1].hidden = metric === "tx";
  
  charts.activity.update("none");
}

// Shared range filter for level/line metrics (average aggregation to daily).
function filterLevelByRange(json, range) {
  const nowMs = Date.now();
  if (range === "all") {
    return [...(json.daily||[]), ...aggToDaily(json.hourly||[])];
  } else if (range === "year") {
    const cutoff = nowMs - 365 * 86400000;
    return [
      ...(json.daily||[]).filter(([ts]) => ts*1000 >= cutoff),
      ...aggToDaily(json.hourly||[]),
    ];
  } else if (range === "month") {
    const cutoff = nowMs - 30 * 86400000;
    return (json.hourly||[]).filter(([ts]) => ts*1000 >= cutoff);
  } else if (range === "week") {
    const cutoff = nowMs - 7 * 86400000;
    return (json.hourly||[]).filter(([ts]) => ts*1000 >= cutoff);
  }
  return [...(json.recent||[])];   // day
}

const _toXY = pts => {
  const map = new Map();
  pts.forEach(([ts, v]) => map.set(ts, v));
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([ts, v]) => ({x: ts*1000, y: v}));
};

// X-axis bounds (ms) that reflect the *selected* timeframe rather than just
// where data happens to exist. A forward-only series (mempool, UTXO) otherwise
// collapses the axis to its short sampling window; this keeps the newest point
// flush right and the window exactly Day/Week/Month/Year wide. "all" spans from
// the earliest sample to now. Returns {} when there's nothing to anchor to.
const _RANGE_DAYS = { day: 1, week: 7, month: 30, year: 365 };
function rangeAxisBounds(range, pts) {
  const xs = pts.map(p => p.x);
  const max = Math.max(Date.now(), xs.length ? Math.max(...xs) : 0);
  const days = _RANGE_DAYS[range];
  if (days) return { min: max - days * 86400000, max };
  if (xs.length) return { min: Math.min(...xs), max };   // "all"
  return {};
}
function applyRangeBounds(scaleX, range, pts) {
  const b = rangeAxisBounds(range, pts);
  if (b.min != null) scaleX.min = b.min; else delete scaleX.min;
  if (b.max != null) scaleX.max = b.max; else delete scaleX.max;
}

function updateMempoolChart(json, range) {
  if (!charts.mempool || !json) return;
  const data = _toXY(filterLevelByRange(json, range));
  const noDataEl = $("mempool-no-data");
  if (noDataEl) noDataEl.style.display = data.length === 0 ? "flex" : "none";
  // Mempool builds forward (newest sample flush-right), so park the value axis on
  // the RIGHT — it then sits next to where the data actually is instead of across
  // the empty left gap. position is reasserted each update so it survives a theme
  // re-init that rebuilds scale options.
  charts.mempool.options.scales.y.position = "right";
  // Tick unit per timeframe so e.g. Week reads in days, not hours.
  const _mpUnit = { day: "hour", week: "day", month: "day", year: "month", all: "month" };
  charts.mempool.options.scales.x.time.unit = _mpUnit[range] ?? "month";
  charts.mempool.data.datasets[0].data = data;
  applyRangeBounds(charts.mempool.options.scales.x, range, data);
  charts.mempool.update("none");
}

function updateChainChart(kernelsJson, outputsJson, utxoJson, range, metric) {
  if (!charts.chain) return;
  const kData = kernelsJson ? _toXY(filterLevelByRange(kernelsJson, range)) : [];
  const oData = outputsJson ? _toXY(filterLevelByRange(outputsJson, range)) : [];
  const uData = utxoJson    ? _toXY(filterLevelByRange(utxoJson, range))    : [];
  const noDataEl = $("chain-no-data");
  const shown = metric === "utxo" ? uData.length
              : metric === "outputs" ? oData.length
              : metric === "kernels" ? kData.length
              : (kData.length + oData.length);
  if (noDataEl) noDataEl.style.display = shown === 0 ? "flex" : "none";
  charts.chain.data.datasets[0].data = kData;
  charts.chain.data.datasets[1].data = oData;
  charts.chain.data.datasets[2].data = uData;
  // "both" = kernels + total outputs; the others isolate one line.
  charts.chain.data.datasets[0].hidden = !(metric === "both" || metric === "kernels");
  charts.chain.data.datasets[1].hidden = !(metric === "both" || metric === "outputs");
  charts.chain.data.datasets[2].hidden = metric !== "utxo";
  // Show only the axes the visible metric uses. Otherwise a hidden series leaves
  // its axis with no data, and Chart.js falls back to a meaningless 0–1 scale
  // (the stray "1" tick). Kernels → left (y1); Outputs/UTXO → right (y2).
  charts.chain.options.scales.y1.display = (metric === "both" || metric === "kernels");
  charts.chain.options.scales.y2.display = (metric === "both" || metric === "outputs" || metric === "utxo");
  // Kernels axis sits left only in the dual-axis "both" view (Outputs owns the
  // right there). When Kernels is the sole metric, park its value axis on the
  // RIGHT — matching the isolated Outputs/UTXO views (which already use y2/right)
  // so every single-line chain view is right-aligned like mempool/UTXO.
  charts.chain.options.scales.y1.position = (metric === "both") ? "left" : "right";
  charts.chain.options.scales.y2.title.text = metric === "utxo" ? "Unspent (UTXO)" : "Outputs";
  // Auto-fit the x-axis to the actual data (bounds:"data" set in the factory) so
  // every metric's line spans edge-to-edge with no empty band against the vertical
  // axes — matches the peers/price charts. Forcing the full Day/Week/Month window
  // here was what left the big gap (and an inconsistent spread between the
  // kernels/outputs/both toggles, since each series fills a different fraction of
  // that window). Tick unit per timeframe so Week reads in days, not hours.
  const _chainUnit = { day: "hour", week: "day", month: "day", year: "month", all: "month" };
  charts.chain.options.scales.x.time.unit = _chainUnit[range] ?? "month";
  delete charts.chain.options.scales.x.min;
  delete charts.chain.options.scales.x.max;
  charts.chain.update("none");
}

function updatePeersChart(json, range, network) {
  if (!charts.activePeers || !json) return;
  const nowMs = Date.now();

  const getPoints = (series) => {
    const s = json[series] || {};
    // For countries, daily aggregation must skip the pre-tracking zeros so a
    // partial first day doesn't average down to a misleadingly small value.
    const isCountries = series === "countries";
    let pts;
    if (range === "all") {
      pts = [...(s.daily||[]), ...aggToDaily(s.hourly||[], false, isCountries)];
    } else if (range === "year") {
      const cutoff = nowMs - 365 * 86400000;
      pts = [...(s.daily||[]).filter(([ts]) => ts*1000 >= cutoff), ...aggToDaily(s.hourly||[], false, isCountries)];
    } else if (range === "month") {
      pts = (s.hourly||[]).filter(([ts]) => ts*1000 >= nowMs - 30 * 86400000);
    } else if (range === "week") {
      pts = (s.hourly||[]).filter(([ts]) => ts*1000 >= nowMs - 7 * 86400000);
    } else {
      pts = [...(s.recent||[])];
    }
    const byTs = new Map();
    pts.forEach(([ts, v]) => byTs.set(ts, v));
    let out = [...byTs.entries()].sort((a, b) => a[0] - b[0]).map(([ts, v]) => ({x: ts * 1000, y: v}));
    // country_count wasn't recorded before this feature shipped (historical rows = 0).
    // Null those points rather than dropping them: a null y draws no line (so the
    // trend still starts when real tracking began, not at 0), but the array stays
    // the same length and timestamp-aligned with the peer lines — which is what the
    // index-mode hover tooltip needs to show Countries alongside Mainnet/Testnet.
    if (series === "countries") out = out.map(p => ({x: p.x, y: p.y > 0 ? p.y : null}));
    return out;
  };

  // Set time unit per range so tick labels match the selected timeframe.
  // Do NOT force x.min/x.max — let the axis auto-fit to the actual data bounds.
  // This prevents an empty left-side gap when peer history is shorter than the range.
  const _peerUnit = { day: "hour", week: "day", month: "day", year: "month", all: "month" };
  charts.activePeers.options.scales.x.time.unit = _peerUnit[range] ?? "month";
  delete charts.activePeers.options.scales.x.min;
  delete charts.activePeers.options.scales.x.max;

  // Peer lines follow the network toggle; Countries is an independent overlay on y1.
  const countryPts = getPoints("countries");
  charts.activePeers.data.datasets[0].data   = getPoints("mainnet");
  charts.activePeers.data.datasets[1].data   = getPoints("testnet");
  charts.activePeers.data.datasets[2].data   = countryPts;
  // Dot only the first and last real (non-null) country points — keeps a lone
  // sample visible while leaving a dense line clean (one dot at each end).
  const realIdx = [];
  countryPts.forEach((p, i) => { if (p.y != null) realIdx.push(i); });
  const firstReal = realIdx[0], lastReal = realIdx[realIdx.length - 1];
  charts.activePeers.data.datasets[2].pointRadius =
    countryPts.map((_, i) => (i === firstReal || i === lastReal) ? 3 : 0);
  charts.activePeers.data.datasets[0].hidden = network === "testnet";
  charts.activePeers.data.datasets[1].hidden = network === "mainnet";
  charts.activePeers.data.datasets[2].hidden = !peersShowCountries;
  // Only reveal the right axis when the overlay is on AND has a real (non-null)
  // value to plot — the array now keeps null placeholders for index alignment.
  const hasCountryData = countryPts.some(p => p.y != null);
  charts.activePeers.options.scales.y1.display = peersShowCountries && hasCountryData;
  charts.activePeers.update("none");
}

// ── Price chart updates ───────────────────────────────────────────────────────

// Insert y:null between consecutive points farther apart than maxGapMs so
// Chart.js (spanGaps:false) draws a visible break instead of a flat line.
function breakGaps(pts, maxGapMs) {
  if (pts.length < 2) return pts;
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    out.push(pts[i]);
    if (i < pts.length - 1 && pts[i + 1].x - pts[i].x > maxGapMs) {
      out.push({ x: (pts[i].x + pts[i + 1].x) / 2, y: null });
    }
  }
  return out;
}

// Max gap per range before a break is inserted (3× expected candle interval)
const _PRICE_GAP_MS = {
  day:   3  * 3600e3,   // 5m candles  → break if > 3h
  week:  12 * 3600e3,   // 1h candles  → break if > 12h
  month: 2  * 86400e3,  // 6h candles  → break if > 2d
  year:  2  * 86400e3,  // 6h candles  → break if > 2d  (year now uses 6h)
  all:   14 * 86400e3,  // 7d candles  → break if > 14d
};

function updatePriceChartUSDT(data, range) {
  if (!charts.priceUsdt || !data) return;
  const usdt = data["GRIN_USDT"];
  let raw = usdt?.[`ohlcv_${range}`] || [];

  // Fallback for year/all: if ranged key is empty or very sparse (< 7 pts),
  // pull from ohlcv_all filtered to the same window — catches the case where
  // Gate.io has few candles for the specific interval used by the range key.
  if (raw.length < 7 && (range === "year" || range === "all")) {
    const cutoff = range === "year" ? Date.now() - 365 * 86400000 : 0;
    const fallback = (usdt?.ohlcv_all || []).filter(([ts]) => ts * 1000 >= cutoff);
    if (fallback.length > raw.length) raw = fallback;
  }

  let pts      = raw.map(([ts, v])    => ({ x: ts * 1000, y: v }));
  const volPts = raw.map(([ts,, vol]) => ({ x: ts * 1000, y: vol || 0 }));

  // Break flat lines across data gaps (Gate.io has no candles on zero-volume days)
  pts = breakGaps(pts, _PRICE_GAP_MS[range] ?? 4 * 86400e3);

  // Tick unit per timeframe for readable labels (auto-fit to data, so the line
  // spreads edge-to-edge on every range — matching day/week).
  const _usdtUnit = { day: "hour", week: "day", month: "week", year: "month", all: "month" };
  charts.priceUsdt.options.scales.x.time.unit = _usdtUnit[range] ?? "month";

  // Show point markers when data is sparse so individual candles are visible
  const realPts = pts.filter(p => p.y !== null).length;
  charts.priceUsdt.data.datasets[0].pointRadius = realPts < 60 ? 2 : 0;

  // Scale volume axis so the tallest bar reaches ~33% of chart height (visible but
  // still recessive under the price line).
  const maxVol = Math.max(...volPts.map(p => p.y).filter(v => v > 0), 1);
  charts.priceUsdt.options.scales.yVol.max = maxVol * 3;

  charts.priceUsdt.data.datasets[0].data = pts;
  charts.priceUsdt.data.datasets[1].data = volPts;
  charts.priceUsdt.data.datasets[1].backgroundColor = volBarColor();
  $("price-usdt-no-data").style.display    = realPts ? "none"  : "block";
  $("price-usdt-chart-wrap").style.display = realPts ? "block" : "none";
  charts.priceUsdt.update("none");
}

function updatePriceChartBTC(data, range) {
  if (!charts.priceBtc || !data) return;
  const btc = data["GRIN_BTC"];
  const raw = btc?.[`ohlcv_${range}`] || [];

  const pts    = raw.map(([ts, v])    => ({ x: ts * 1000, y: Math.round(v * 1e8) }));
  const volPts = raw.map(([ts,, vol]) => ({ x: ts * 1000, y: vol || 0 }));

  // Set time unit per range for readable tick labels.
  // Do NOT force x.min/x.max — auto-fit to actual data so empty date ranges are hidden.
  const _btcUnit = { day: "hour", week: "day", month: "week", year: "month", all: "month" };
  charts.priceBtc.options.scales.x.time.unit = _btcUnit[range] ?? "month";
  delete charts.priceBtc.options.scales.x.min;
  delete charts.priceBtc.options.scales.x.max;

  // Scale volume axis so the tallest bar reaches ~33% of chart height.
  const maxVol = Math.max(...volPts.map(p => p.y), 1);
  charts.priceBtc.options.scales.yVol.max = maxVol * 3;

  charts.priceBtc.data.datasets[0].data = pts;
  charts.priceBtc.data.datasets[1].data = volPts;
  charts.priceBtc.data.datasets[1].backgroundColor = volBarColor();
  $("price-btc-no-data").style.display    = pts.length ? "none"  : "block";
  $("price-btc-chart-wrap").style.display = pts.length ? "block" : "none";
  charts.priceBtc.update("none");
}

// ── Data store ────────────────────────────────────────────────────────────────
let DATA_CACHE = {};

async function loadAll() {
  const [summary, hashrate, difficulty, transactions, fees, mempool, kernels, outputs, utxo, versions, countries, peers, activePeers, price, inflation] =
    await Promise.all([
      tryFetchJSON(DATA + "summary.json"),
      tryFetchJSON(DATA + "hashrate.json"),
      tryFetchJSON(DATA + "difficulty.json"),
      tryFetchJSON(DATA + "transactions.json"),
      tryFetchJSON(DATA + "fees.json"),
      tryFetchJSON(DATA + "mempool.json"),
      tryFetchJSON(DATA + "kernels.json"),
      tryFetchJSON(DATA + "outputs.json"),
      tryFetchJSON(DATA + "utxo.json"),
      tryFetchJSON(DATA + "versions.json"),
      tryFetchJSON(DATA + "countries.json"),
      tryFetchJSON(DATA + "peers.json"),
      tryFetchJSON(DATA + "active_peers.json"),
      tryFetchJSON(DATA + "price.json"),
      tryFetchJSON(DATA + "issuance.json"),
    ]);

  const anyData = summary || hashrate || difficulty;
  if (!anyData) {
    $("last-updated").textContent = "Data not available — run Import History (step 2) first";
    return;
  }

  DATA_CACHE = { hashrate, difficulty, transactions, fees, mempool, kernels, outputs, utxo, versions, countries, peers, price, activePeers, inflation };

  // Stats bar
  if (summary) {
    $("s-height").textContent     = fmt(summary.tip_height);
    $("s-hashrate").textContent   = fmtGPS(summary.current_hashrate);
    $("s-difficulty").textContent = fmtDiff(summary.current_difficulty);
    $("s-supply").textContent     = fmtSupply(summary.tip_height * 60);
    $("last-updated").textContent = "Updated " + timeAgo(summary.updated);

    // Grin inflation rate: 1 Grin/second constant emission
    // Annual inflation % = (31,557,600 new Grins/yr) / current_supply × 100
    const GRINS_PER_YEAR = 365.25 * 86400;   // 31,557,600
    const supply         = summary.tip_height * 60;
    if (supply > 0) {
      const inflationPct = (GRINS_PER_YEAR / supply) * 100;
      const currentYear  = new Date().getFullYear();
      $("s-inflation").textContent = fmtNum(inflationPct, 1) + "% (" + currentYear + ")";
    }
  }
  $("s-peers").textContent = peers ? fmt(peers.count) : "—";
  if (peers && peers.peers) {
    const countries = new Set(peers.peers.map(p => p.country).filter(Boolean));
    $("h-peers").textContent     = `${fmt(peers.count)} peers`;
    $("h-countries").textContent = `${fmt(countries.size)} countries`;
  }

  // Price header pills + chart
  if (price) {
    const usdt = price["GRIN_USDT"];
    const btc  = price["GRIN_BTC"];
    $("h-price").textContent     = usdt?.last != null ? "$" + fmtNum(usdt.last, 4) : "$—";
    $("h-btc-price").textContent = btc?.last  != null ? Math.round(btc.last * 1e8) + " sat" : "— sat";
    updatePriceChartUSDT(price, rangeState.priceUsdt);
    updatePriceChartBTC(price, rangeState.priceBtc);

    // ── Price metric strip (market cap / 24h volume / change %) ──────────────
    const last   = usdt?.last;
    const supply = summary ? summary.tip_height * 60 : null;   // 60 GRIN/block, deterministic
    // Market cap = circulating supply × USD price (computed locally — no CMC/CoinGecko).
    if (last != null && supply) {
      $("m-mktcap").textContent     = fmtUSD(supply * last);
      $("m-mktcap-sub").textContent = fmtSupply(supply) + " circulating";
    }
    // 24h volume — Gate.io base volume (GRIN) valued in USD at the last price.
    if (usdt?.volume_24h != null && last != null) {
      $("m-vol").textContent = fmtUSD(usdt.volume_24h * last);
    }
    // GRIN/BTC volume = base GRIN volume × BTC price — shown natively in BTC beside
    // the Gate.io USD figure. The collector stores CoinGecko's quote volume divided
    // back into GRIN, so this multiply returns CoinGecko's BTC volume unchanged.
    if (btc?.volume_24h != null && btc?.last != null) {
      $("m-vol-btc").textContent = fmtNum(btc.volume_24h * btc.last, 3) + " BTC";
    }
    // 24h change % — Gate.io/USDT is the primary (headline) value.
    if (usdt?.change_pct != null) {
      const chg = usdt.change_pct;
      const el  = $("m-change");
      el.textContent = (chg >= 0 ? "+" : "") + fmtNum(chg, 2) + "%";
      el.className   = "mini-value " + (chg >= 0 ? "chg-pos" : "chg-neg");
    }
    // Secondary: GRIN vs BTC change (CoinGecko). Thin market → noisier, so it sits
    // in the sub-line rather than as the headline.
    if (btc?.change_pct != null) {
      const bchg = btc.change_pct;
      const bel  = $("m-change-btc");
      bel.textContent = (bchg >= 0 ? "+" : "") + fmtNum(bchg, 2) + "%";
      bel.className   = "chg-inline " + (bchg >= 0 ? "chg-pos" : "chg-neg");
    }
    if (last != null) $("m-price").textContent = "$" + fmtNum(last, 4);
    $("m-price-btc").textContent = btc?.last != null ? Math.round(btc.last * 1e8) + " sat" : "— sat";
  }

  // Charts (skipped if chart.min.js didn't load)
  if (charts.hashrate   && hashrate)     updateChartData(charts.hashrate,   hashrate,     rangeState.hr);
  if (charts.difficulty && difficulty)   updateChartData(charts.difficulty, difficulty,   rangeState.diff);
  if (charts.activity    && transactions && fees) updateActivityChart(transactions, fees, rangeState.activity, activityMetric);
  if (charts.mempool     && mempool)             updateMempoolChart(mempool, rangeState.mempool);
  if (charts.chain       && (kernels || outputs || utxo)) updateChainChart(kernels, outputs, utxo, rangeState.chain, chainMetric);
  if (charts.activePeers && activePeers)         updatePeersChart(activePeers, rangeState.activePeers, peersNetwork);

  // Mempool current-value badge (prefer the live summary, fall back to mempool.json)
  const curMempool = (summary && summary.current_mempool != null)
    ? summary.current_mempool
    : (mempool && mempool.current != null ? mempool.current : null);
  if (curMempool != null) {
    $("mempool-current").textContent = `${fmt(curMempool)} tx waiting`;
  }
  // UTXO-set current-value badge on the Kernels & Outputs card
  const curUtxo = (summary && summary.current_utxo != null)
    ? summary.current_utxo
    : (utxo && utxo.current != null ? utxo.current : null);
  if (curUtxo != null) {
    $("utxo-current").textContent = `${fmt(curUtxo)} unspent (UTXO set)`;
  }
  if (charts.inflation   && inflation)           updateInflationM2Gold(inflation);

  // Versions donut
  if (versions) renderVersions(versions);
  // Top countries bar
  if (countries) renderCountries(countries);
}

// ── Top-10 timeframe toggle (Versions + Countries) ─────────────────────────────
// All four windows count DISTINCT nodes, so they nest week<=month<=year<=all and the
// caption just names the window. Two data sources under the hood:
//  • week/month ("seen") read live from known_peers (30d retention) = distinct nodes
//    seen in the window. Peer rotation means the longer the window, the more seen.
//  • year/all ("distinct") read the seen_peers registry: year = distinct nodes active
//    in the past 365d (last_seen filter), all = every distinct node ever seen
//    (cumulative reach). Builds forward, so year == all until >1yr of history exists,
//    then all-time pulls ahead permanently.
const tfState = { versions: "week", countries: "week" };
// All-time is cumulative from when the seen_peers registry began accumulating — NOT a
// true network-genesis "all-time" — so the label carries that start date to stay honest.
const ALLTIME_SINCE = "01.07.2026";
const TF_META = {
  week:  { label: "last 7 days",  mode: "seen"     },
  month: { label: "last 30 days", mode: "seen"     },
  year:  { label: "past year",    mode: "distinct" },
  all:   { label: `all-time since ${ALLTIME_SINCE}`, mode: "distinct" },
};
// Pick the timeframe slice for a given network, gracefully falling back to the
// pre-timeframe shape (data.networks / top-level) for older JSON files.
function tfSlice(data, tf, net) {
  const t = data.timeframes && data.timeframes[tf];
  return (t && t[net]) || (data.networks && data.networks[net]) || data;
}
function tfCaption(total, tf, noun) {
  const m = TF_META[tf] || TF_META.week;
  const plural = total !== 1 ? "s" : "";
  if (m.mode === "distinct")
    return `${fmt(total)} distinct ${noun}${plural} · ${m.label}`;
  return `${fmt(total)} ${noun}${plural} seen · ${m.label}`;
}

// ── Version donut ─────────────────────────────────────────────────────────────
// A version label is the user agent a peer announced about itself, so any peer
// on the network chooses it: it reaches the legend's HTML only escaped.
function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

let versionChart = null;
let versionsNetwork = "both";  // combined mainnet + testnet (toggle removed)

function renderVersions(data) {
  // Per-network breakdown lives under data.timeframes[tf]/data.networks (added
  // 2026-06); fall back to the top-level mainnet keys for older versions.json files.
  const slice = tfSlice(data, tfState.versions, versionsNetwork);
  const versionRows = slice.versions || [];
  const total = slice.sampled_from || 0;
  $("donut-total").textContent    = fmt(total);
  $("versions-sample").textContent = tfCaption(total, tfState.versions, "node");

  const labels = versionRows.map(v => v.label);
  const counts = versionRows.map(v => v.count);
  const colors = labels.map((_, i) => VERSION_COLORS[i % VERSION_COLORS.length]);

  if (typeof Chart === "undefined") return;  // chart.min.js not loaded
  if (!versionChart) {
    versionChart = new Chart($("chart-versions").getContext("2d"), {
      type: "doughnut",
      data: { labels, datasets: [{ data: counts, backgroundColor: colors, borderWidth: 0 }] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: "72%",
        animation: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: { label: ctx => ` ${ctx.label}: ${ctx.parsed} nodes` }
          }
        }
      }
    });
  } else {
    versionChart.data.labels                     = labels;
    versionChart.data.datasets[0].data           = counts;
    versionChart.data.datasets[0].backgroundColor = colors;
    versionChart.update("none");
  }

  // Legend
  const leg = $("version-legend");
  leg.innerHTML = versionRows.map((v, i) => {
    const pct = total > 0 ? fmtNum((v.count / total) * 100, 1) : "0,0";
    return `
      <div class="vl-row">
        <span class="vl-dot" style="background:${colors[i]}"></span>
        <span class="vl-name">${esc(v.label)}</span>
        <span class="vl-count">${fmt(v.count)}</span>
        <span class="vl-pct">${pct}%</span>
      </div>`;
  }).join("");
}

// ── Top countries bar ─────────────────────────────────────────────────────────
// Regional-indicator flag emoji from a 2-letter ISO country code (e.g. US → 🇺🇸).
function countryFlag(code) {
  if (!code || code.length !== 2) return "";
  const base = 0x1F1E6 - 65;
  try {
    return String.fromCodePoint(...code.toUpperCase().split("").map(c => base + c.charCodeAt(0)));
  } catch { return ""; }
}

// Display-only flag override. The legacy yellow / 3-red-stripe flag has no Unicode
// emoji, so the peer map renders it as inline SVG; the countries chart draws labels
// on canvas, so we paint the same flag with fillRect. Mirrors index.html FLAG_SVG.
const CANVAS_FLAG = { VN: true };
function drawCanvasFlag(ctx, code, x, yMid, w, h) {
  if ((code || "").toUpperCase() !== "VN") return 0;
  const top = yMid - h / 2;
  ctx.save();
  ctx.fillStyle = "#f9d616";                          // yellow field
  ctx.fillRect(x, top, w, h);
  ctx.fillStyle = "#da251d";                          // 3 red stripes (per SVG ratios)
  const sh = h * 0.1;
  [0.375, 0.525, 0.675].forEach(f => ctx.fillRect(x, top + h * f, w, sh));
  ctx.strokeStyle = "rgba(0,0,0,0.2)";
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, top + 0.5, w - 1, h - 1);
  ctx.restore();
  return w;
}

// Relative luminance of a #rrggbb colour → pick dark/light text for contrast.
function _barTextColor(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex || "");
  if (!m) return "#0b0f14";
  const lin = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const L = 0.2126 * lin(parseInt(m[1],16)) + 0.7152 * lin(parseInt(m[2],16)) + 0.0722 * lin(parseInt(m[3],16));
  return L > 0.5 ? "#0b0f14" : "#ffffff";
}

// Draw each country name on its own bar instead of on the y-axis, so the chart
// uses the full width and stays readable on mobile. Wide enough → name sits
// inside the bar (contrast-picked colour); too short → name sits just past the
// bar end in the chart's tick colour, using the empty space on the right. The
// node count is always drawn at the bar end so the value is visible at a glance.
const countriesBarLabels = {
  id: "countriesBarLabels",
  afterDatasetsDraw(chart) {
    const ctx = chart.ctx;
    const meta = chart.getDatasetMeta(0);
    const labels = chart.data.labels || [];
    const counts = chart.data.datasets[0].data || [];
    const colors = chart.data.datasets[0].backgroundColor || [];
    const codes  = chart.data.datasets[0]._codes || [];
    const area = chart.chartArea;
    const pad = 8;
    const FLAG_W = 18, FLAG_H = 12, FLAG_GAP = 5;    // canvas-drawn flag box
    ctx.save();
    ctx.textBaseline = "middle";
    meta.data.forEach((bar, i) => {
      const text = labels[i];
      if (!text) return;
      const barW = bar.x - bar.base;

      // Countries with no Unicode emoji (e.g. VN legacy flag) get a canvas flag
      // box drawn before the name; reserve its width in the fit calculation.
      const code = codes[i] || "";
      const flagSlot = CANVAS_FLAG[(code || "").toUpperCase()] ? FLAG_W + FLAG_GAP : 0;

      // Country name: inside the bar if it fits, else just past the bar end.
      ctx.textAlign = "left";
      // Flag font FIRST so its flag glyphs win for regional-indicator
      // codepoints (unicode-range keeps it off the country-name letters).
      ctx.font = "600 12px 'Twemoji Country Flags', system-ui, -apple-system, 'Segoe UI', sans-serif";
      const textW = ctx.measureText(text).width + flagSlot;
      let nameEnd;                                 // x where the name finishes
      if (barW >= textW + pad * 2) {
        const startX = bar.base + pad;
        if (flagSlot) drawCanvasFlag(ctx, code, startX, bar.y, FLAG_W, FLAG_H);
        ctx.fillStyle = _barTextColor(colors[i]);
        ctx.fillText(text, startX + flagSlot, bar.y);
        nameEnd = bar.x;                           // count goes after the bar
      } else {
        let x = bar.x + pad;
        if (x + textW > area.right) x = Math.max(area.left, area.right - textW);
        if (flagSlot) drawCanvasFlag(ctx, code, x, bar.y, FLAG_W, FLAG_H);
        ctx.fillStyle = Chart.defaults.color;
        ctx.fillText(text, x + flagSlot, bar.y);
        nameEnd = x + textW;                        // count goes after the name
      }

      // Node count at the bar end, in the muted tick colour.
      const cnt = fmt(counts[i]);
      ctx.textAlign = "left";
      ctx.font = "600 11px system-ui, -apple-system, 'Segoe UI', sans-serif";
      const cntW = ctx.measureText(cnt).width;
      let cx = nameEnd + pad;
      if (cx + cntW > area.right) cx = area.right - cntW;   // keep on-canvas
      ctx.fillStyle = Chart.defaults.color;
      ctx.fillText(cnt, cx, bar.y);
    });
    ctx.restore();
  }
};

function renderCountries(data) {
  const slice = tfSlice(data, tfState.countries, "both");
  const rows  = slice.countries || [];
  const total = slice.sampled_from || 0;
  $("countries-sample").textContent = tfCaption(total, tfState.countries, "node");

  if (typeof Chart === "undefined") return;  // chart.min.js not loaded
  // VN has no Unicode emoji for its legacy flag — draw that on canvas (see
  // countriesBarLabels), so omit the emoji here and leave the name only.
  const labels = rows.map(r =>
    CANVAS_FLAG[(r.code || "").toUpperCase()]
      ? r.label
      : `${countryFlag(r.code)} ${r.label}`.trim());
  const codes  = rows.map(r => r.code || "");
  const counts = rows.map(r => r.count);
  const colors = rows.map((_, i) => VERSION_COLORS[i % VERSION_COLORS.length]);
  const tipLabel = ctx => {
    const pct = total > 0 ? fmtNum((ctx.parsed.x / total) * 100, 1) : "0";
    return ` ${fmt(ctx.parsed.x)} node${ctx.parsed.x !== 1 ? "s" : ""} (${pct}%)`;
  };

  if (!charts.countries) {
    charts.countries = new Chart($("chart-countries").getContext("2d"), {
      type: "bar",
      data: { labels, datasets: [{ data: counts, backgroundColor: colors, borderWidth: 0, borderRadius: 3, _codes: codes }] },
      plugins: [countriesBarLabels],
      options: {
        indexAxis: "y",
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        // Names are drawn on the bars by countriesBarLabels — drop the left
        // y-axis gutter so the bars span the full width; small right pad lets
        // labels on short bars sit in the empty space without clipping.
        layout: { padding: { right: 36 } },
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: tipLabel } }
        },
        scales: {
          x: { beginAtZero: true, ticks: { precision: 0 } },
          y: { ticks: { display: false }, grid: { display: false } }
        }
      }
    });
  } else {
    const c = charts.countries;
    c.data.labels                      = labels;
    c.data.datasets[0].data            = counts;
    c.data.datasets[0].backgroundColor = colors;
    c.data.datasets[0]._codes          = codes;
    c.options.plugins.tooltip.callbacks.label = tipLabel;
    c.update("none");
  }

  // The flag webfont loads async. If the chart drew before it was ready, its
  // flags show as ISO letters until a redraw — force one when the font lands.
  if (!flagFontReady && document.fonts && document.fonts.load) {
    document.fonts.load("12px 'Twemoji Country Flags'", "🇺🇸")
      .then(() => { flagFontReady = true; if (charts.countries) charts.countries.update("none"); })
      .catch(() => {});
  }
}

// Price pills are now updated within loadAll() from data/price.json (06_price_collector.py).

// ── Theme management ──────────────────────────────────────────────────────────
let currentTheme = localStorage.getItem("grin-theme") || "matrix";

const THEME_CHART = {
  dark:   { grid: "#21262d", tick: "#8b949e" },
  light:  { grid: "#d0d7de", tick: "#656d76" },
  matrix: { grid: "#004400", tick: "#009922" },
  hp:     { grid: "#4a1a8a", tick: "#b8a0d4" },
};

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

  // Update Chart.js defaults and all live charts
  const tc = THEME_CHART[theme] || THEME_CHART.dark;
  const monoFont = "'Courier New', Courier, monospace";
  const sansFont = "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
  if (typeof Chart !== "undefined") {
    Chart.defaults.borderColor = tc.grid;
    Chart.defaults.color       = tc.tick;
    Chart.defaults.font.family = theme === "matrix" ? monoFont : sansFont;
    // Volume bars track the theme's --blue so they stay visible on every theme.
    [charts.priceUsdt, charts.priceBtc].forEach(c => {
      if (c?.data?.datasets?.[1]) c.data.datasets[1].backgroundColor = volBarColor();
    });
    Object.values(charts).forEach(c => {
      if (!c?.options?.scales) return;
      Object.keys(c.options.scales).forEach(ax => {
        c.options.scales[ax].grid  = { ...c.options.scales[ax].grid,  color: tc.grid };
        c.options.scales[ax].ticks = { ...c.options.scales[ax].ticks, color: tc.tick };
      });
      c.update("none");
    });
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

// ── Top-10 timeframe wiring (Versions / Countries) ────────────────────────────
// Re-renders from the already-loaded JSON (no refetch) — the timeframe variants
// all live in the same countries.json / versions.json under .timeframes.
function wireTimeframeGroup(groupId, key, cacheKey, renderFn) {
  const grp = $(groupId);
  if (!grp) return;
  grp.querySelectorAll(".range-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      grp.querySelectorAll(".range-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      tfState[key] = btn.dataset.r;
      if (DATA_CACHE[cacheKey]) renderFn(DATA_CACHE[cacheKey]);
    });
  });
}

// ── Range button wiring ───────────────────────────────────────────────────────
function wireRangeGroup(groupId, chartKey, cacheKey) {
  $(groupId).querySelectorAll(".range-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      $(groupId).querySelectorAll(".range-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      rangeState[chartKey] = btn.dataset.r;
      
      if (chartKey === "activity") {
        if (DATA_CACHE.transactions && DATA_CACHE.fees) {
          updateActivityChart(DATA_CACHE.transactions, DATA_CACHE.fees, rangeState.activity, activityMetric);
        }
      } else if (chartKey === "mempool") {
        if (DATA_CACHE.mempool) updateMempoolChart(DATA_CACHE.mempool, rangeState.mempool);
      } else if (chartKey === "chain") {
        if (DATA_CACHE.kernels || DATA_CACHE.outputs || DATA_CACHE.utxo) {
          updateChainChart(DATA_CACHE.kernels, DATA_CACHE.outputs, DATA_CACHE.utxo, rangeState.chain, chainMetric);
        }
      } else if (chartKey === "activePeers") {
        if (DATA_CACHE.activePeers) updatePeersChart(DATA_CACHE.activePeers, rangeState.activePeers, peersNetwork);
      } else if (chartKey === "priceUsdt") {
        if (DATA_CACHE.price) updatePriceChartUSDT(DATA_CACHE.price, rangeState.priceUsdt);
      } else if (chartKey === "priceBtc") {
        if (DATA_CACHE.price) updatePriceChartBTC(DATA_CACHE.price, rangeState.priceBtc);
      } else {
        const chartMap = { hr: "hashrate", diff: "difficulty" };
        if (DATA_CACHE[cacheKey]) {
          updateChartData(charts[chartMap[chartKey]], DATA_CACHE[cacheKey], rangeState[chartKey]);
        }
      }
    });
  });
}

function wirePeersToggles() {
  // Network toggle (mutually exclusive) — controls the peer lines.
  document.querySelectorAll(".peers-toggle").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".peers-toggle").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      peersNetwork = btn.dataset.net;
      if (DATA_CACHE.activePeers) updatePeersChart(DATA_CACHE.activePeers, rangeState.activePeers, peersNetwork);
    });
  });
  // Countries overlay (independent on/off) — toggles the right-axis country line.
  document.querySelectorAll(".peers-overlay-toggle").forEach(btn => {
    btn.addEventListener("click", () => {
      peersShowCountries = !peersShowCountries;
      btn.classList.toggle("active", peersShowCountries);
      if (DATA_CACHE.activePeers) updatePeersChart(DATA_CACHE.activePeers, rangeState.activePeers, peersNetwork);
    });
  });
}

function wireMetricToggles() {
  document.querySelectorAll(".metric-toggle").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".metric-toggle").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      activityMetric = btn.dataset.metric;
      if (DATA_CACHE.transactions && DATA_CACHE.fees) {
        updateActivityChart(DATA_CACHE.transactions, DATA_CACHE.fees, rangeState.activity, activityMetric);
      }
    });
  });
}

function wireChainToggles() {
  document.querySelectorAll(".chain-toggle").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".chain-toggle").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      chainMetric = btn.dataset.metric;
      if (DATA_CACHE.kernels || DATA_CACHE.outputs || DATA_CACHE.utxo) {
        updateChainChart(DATA_CACHE.kernels, DATA_CACHE.outputs, DATA_CACHE.utxo, rangeState.chain, chainMetric);
      }
    });
  });
}

// ── In-page sub-nav: sticky offset + scroll-spy ───────────────────────────────
function initSubnav() {
  const subnav = $("subnav");
  const header = document.querySelector("header");
  if (!subnav) return;

  // Keep the sub-nav pinned just below the (variable-height) header, and expose the
  // combined height as --sticky-offset so anchor jumps clear both sticky bars.
  const syncOffsets = () => {
    const hH = header ? header.offsetHeight : 0;
    subnav.style.top = hH + "px";
    document.documentElement.style.setProperty(
      "--sticky-offset", (hH + subnav.offsetHeight + 8) + "px");
  };
  syncOffsets();
  window.addEventListener("resize", syncOffsets);
  window.addEventListener("load", syncOffsets);   // re-measure once fonts/pills settle
  // The header height changes after first paint — the network/market pills
  // populate asynchronously from loadAll() and can re-wrap to a different number
  // of rows. Without re-measuring, the sub-nav stays pinned at the stale (taller)
  // offset, leaving a gap above it where page content shows through. A
  // ResizeObserver re-syncs on every real height change (pills, fonts, theme).
  if (header && "ResizeObserver" in window) {
    new ResizeObserver(syncOffsets).observe(header);
  }

  const links    = [...subnav.querySelectorAll("a[data-spy]")];
  const sections = links
    .map(a => ({ a, el: document.getElementById(a.dataset.spy) }))
    .filter(s => s.el);

  // Highlight the chip for whichever section is currently nearest the top.
  if ("IntersectionObserver" in window) {
    const visible = new Map();
    const obs = new IntersectionObserver((entries) => {
      entries.forEach(e => {
        if (e.isIntersecting) visible.set(e.target.id, e.intersectionRatio);
        else visible.delete(e.target.id);
      });
      let topId = null;
      // Pick the topmost section that's intersecting the viewport.
      for (const { el } of sections) {
        if (visible.has(el.id)) { topId = el.id; break; }
      }
      if (topId) {
        links.forEach(a => a.classList.toggle("active", a.dataset.spy === topId));
        const active = subnav.querySelector("a.active");
        if (active) active.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    }, { rootMargin: "-45% 0px -50% 0px", threshold: 0 });
    sections.forEach(s => obs.observe(s.el));
  }

  // Smooth-scroll on click (CSS scroll-margin-top handles the sticky offset).
  links.forEach(a => a.addEventListener("click", (e) => {
    const el = document.getElementById(a.dataset.spy);
    if (!el) return;
    e.preventDefault();
    el.scrollIntoView({ behavior: "smooth", block: "start" });
  }));
}

// ── Boot ──────────────────────────────────────────────────────────────────────
async function boot() {
  initTheme();   // apply saved theme before charts are created
  wireRangeGroup("hr-range",       "hr",       "hashrate");
  wireRangeGroup("diff-range",     "diff",     "difficulty");
  wireRangeGroup("activity-range", "activity",     "transactions");
  wireRangeGroup("mempool-range",  "mempool",      "mempool");
  wireRangeGroup("chain-range",    "chain",        "kernels");
  wireRangeGroup("peers-range",    "activePeers",  "activePeers");
  wireRangeGroup("price-usdt-range", "priceUsdt",  "price");
  wireRangeGroup("price-btc-range",  "priceBtc",  "price");
  wireTimeframeGroup("versions-range",  "versions",  "versions",  renderVersions);
  wireTimeframeGroup("countries-range", "countries", "countries", renderCountries);
  wireMetricToggles();
  wireChainToggles();
  wirePeersToggles();
  initSubnav();

  try {
    if (typeof Chart !== "undefined") initCharts();
    else console.warn("chart.min.js not loaded — charts disabled");
    await loadAll();
  } catch (e) {
    console.error("Boot error:", e);
    $("last-updated").textContent = "Error loading data — check browser console";
  } finally {
    $("loading").style.display = "none";
  }
  setInterval(() => loadAll().catch(console.error), REFRESH_MS);
}

document.addEventListener("DOMContentLoaded", boot);

// ── API docs modal ────────────────────────────────────────────────────────────
(function () {
  const overlay  = $("api-overlay");
  const closeBtn = $("api-close");
  const openBtn  = $("api-docs-btn");

  function openModal() {
    const base = window.location.origin;
    $("api-base-url").innerHTML = 'Base URL: <span>' + base + '</span>';
    ["summary", "hashrate", "difficulty", "transactions", "fees", "mempool", "kernels", "outputs", "utxo", "active_peers", "versions", "countries", "price", "issuance"].forEach(ep => {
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
document.querySelectorAll(".chart-info-toggle[data-info]").forEach(el =>
  el.addEventListener("click", () => toggleChartInfo(el.dataset.info)));
document.getElementById("infl-info-btn").addEventListener("click", toggleInflInfo);
document.querySelectorAll("#infl-toggles [data-ds]").forEach(b =>
  b.addEventListener("click", () => toggleInflDs(Number(b.dataset.ds))));
document.querySelectorAll("#infl-range [data-r]").forEach(b => b.addEventListener("click", () =>
  setInflRange(b.dataset.r === "all" ? null : Number(b.dataset.r), b)));
// An endpoint link opens the file; it must not also toggle its card.
document.querySelectorAll("a.api-path").forEach(a =>
  a.addEventListener("click", e => e.stopPropagation()));
