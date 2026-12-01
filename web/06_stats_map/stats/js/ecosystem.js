// ecosystem.html page script. Kept out of the page so the stats vhost's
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

const REFRESH_MS = 60 * 60 * 1000; // match hourly cron

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// A count for the HTML below, or null. Community nodes report their own tip
// height, so a field that should be a number can arrive as text or markup.
function count(n) {
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// ── Row state ──────────────────────────────────────────────────────────────
// ecosystem.json gives each service and node a state: 'up', 'unstable' (failed
// once or twice after being up; shown as down after 3 failed checks in a row),
// 'down' or 'pending' (not checked yet). A file written before the field
// existed falls back to ok / pending.
const STALE_AFTER_S = 2 * 3600;

function rowState(r) {
  if (['up', 'unstable', 'down', 'pending'].includes(r.state)) return r.state;
  if (r.pending) return 'pending';
  return r.ok ? 'up' : 'down';
}

function utcStamp(ts) {
  if (count(ts) === null || ts === 0) return null;
  return new Date(ts * 1000).toLocaleString('en-GB', { timeZone: 'UTC', day: '2-digit',
    month: 'short', hour: '2-digit', minute: '2-digit' }) + ' UTC';
}

function stateIcon(r) {
  const when = utcStamp(r.checked_ts);
  const at = when ? ' · checked ' + when : '';
  switch (rowState(r)) {
    case 'up':
      return `<span class="status-ok" title="Up${at}">✓</span>`;
    case 'unstable':
      return `<span class="status-unstable" title="The last check failed${at}. Shown as down after 3 failed checks in a row." aria-label="Unstable">~</span>`;
    case 'pending':
      return '<span class="status-pending" title="Not checked yet: it is checked in the next hourly run." aria-label="Not checked yet">·</span>';
    default:
      return `<span class="status-fail" title="Down${at}">✗</span>`;
  }
}

function percent(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : null;
}

// Uptime from the stored hourly checks as hover text, or '' when there is none.
function uptimeTip(r) {
  const d7 = percent(r.uptime_7d), d30 = percent(r.uptime_30d);
  if (d7 === null) return '';
  return `Hourly checks that succeeded: ${d7}% over 7 days`
    + (d30 !== null ? `, ${d30}% over 30 days` : '');
}

// Uptime, compact: the 7-day figure, both windows on hover.
function uptimeHtml(r) {
  const tip = uptimeTip(r);
  return tip ? `<span class="svc-uptime" title="${tip}">${percent(r.uptime_7d)}%</span>` : '';
}

// True when the last full check run is more than 2 hours old.
function isStale(updated, nowSec) {
  return count(updated) !== null && updated > 0 && nowSec - updated > STALE_AFTER_S;
}

function manualTag(source) {
  return source === 'manual'
    ? ' <span class="exp-manual" title="Hand-typed date: the registry could not be queried for this domain.">(manual)</span>'
    : '';
}

// ── Theme ──────────────────────────────────────────────────────────────────
const THEME_LABELS = {
  dark:   "◼ Default",
  light:  "◻ Light",
  matrix: "▓ Matrix",
  hp:     "✦ Harry Potter",
};

function applyTheme(t) {
  if (t === 'dark') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  localStorage.setItem('grin-theme', t);
  document.querySelectorAll('.tm-item').forEach(b => b.classList.toggle('active', b.dataset.theme === t));
  document.getElementById('theme-pill-btn').textContent = (THEME_LABELS[t] || THEME_LABELS.dark) + ' ▾';
  document.getElementById('theme-menu').classList.remove('open');
}

// Set data-theme early to avoid flash; full sync runs after DOM ready below.
(function () {
  const saved = localStorage.getItem('grin-theme') || 'matrix';
  if (saved !== 'dark') document.documentElement.setAttribute('data-theme', saved);
})();

applyTheme(localStorage.getItem('grin-theme') || 'matrix');

document.getElementById('theme-pill-btn').addEventListener('click', e => {
  e.stopPropagation();
  document.getElementById('theme-menu').classList.toggle('open');
});
document.addEventListener('click', () => document.getElementById('theme-menu').classList.remove('open'));
document.querySelectorAll('.tm-item').forEach(btn => {
  btn.addEventListener('click', () => applyTheme(btn.dataset.theme));
});

// ── Submit strip — collapsed by default, state persisted in localStorage ──
(function () {
  const strip  = document.getElementById('submit-strip');
  const toggle = document.getElementById('submit-strip-toggle');
  if (!strip || !toggle) return;
  if (localStorage.getItem('eco-submit-open') === '1') strip.classList.add('open');
  toggle.addEventListener('click', () => {
    const open = strip.classList.toggle('open');
    localStorage.setItem('eco-submit-open', open ? '1' : '0');
  });
})();

// ── Data fetch ─────────────────────────────────────────────────────────────
async function fetchJSON(url) {
  const r = await fetch(url + '?t=' + Date.now());
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

// ── Expiry helpers ─────────────────────────────────────────────────────────
function expiryClass(days) {
  if (days === null || days === undefined) return 'exp-unknown';
  if (days <= 30)  return 'exp-danger';
  if (days <= 90)  return 'exp-warn';
  return 'exp-ok';
}

function expiryLabel(regStr, expStr, days, source) {
  const cls = expiryClass(days);
  const parts = [];
  if (regStr) parts.push(`registered ${esc(regStr)}`);
  if (expStr)  parts.push(`expires ${esc(expStr)}`);
  if (days !== null && days !== undefined) parts.push(`renew in ${days}d`);
  if (!parts.length) return '<span class="exp-unknown">Domain expiration: —</span>';
  return `<span class="${cls}">Domain ${parts.join(', ')}</span>${expStr ? manualTag(source) : ''}`;
}

// ── DNS seed rendering ─────────────────────────────────────────────────────
function renderDnsSeeds(data) {
  const warnings = [];

  for (const net of ['mainnet', 'testnet']) {
    const el = document.getElementById('dns-' + net);
    if (!el || !data[net]) continue;

    el.innerHTML = data[net].map(host => {
      // Collect expiry warnings
      if (host.expiry_days !== null && host.expiry_days !== undefined && host.expiry_days <= 30) {
        warnings.push(`<strong>${esc(host.host)}</strong> expires in ${host.expiry_days} day${host.expiry_days === 1 ? '' : 's'} (${esc(host.expiry_str || '?')})`);
      }

      const expiryHtml = expiryLabel(host.registered_str, host.expiry_str, host.expiry_days, host.expiry_source);

      const ipRows = host.ips && host.ips.length
        ? host.ips.map(ip => {
            const icon    = ip.ok ? '<span class="status-ok">✓</span>' : '<span class="status-fail">✗</span>';
            return `<div class="dns-seed-ip-row">${icon} ${esc(ip.ip)}</div>`;
          }).join('')
        : `<div class="dns-no-resolve">${host.note ? esc(host.note) : 'DNS resolution failed'}</div>`;

      const expiring = host.expiry_days !== null && host.expiry_days !== undefined && host.expiry_days <= 30;
      return `<div class="dns-seed-host${expiring ? ' dns-seed-host-expiring' : ''}">
  <div class="dns-seed-hostname">${esc(host.host)}</div>
  <div class="dns-seed-expiry">${expiryHtml}</div>
  ${ipRows}
</div>`;
    }).join('');
  }

  // Warning banner
  const banner = document.getElementById('dns-warning');
  if (warnings.length) {
    banner.innerHTML = '⚠ Domain expiry warning — ' + warnings.join(' &nbsp;·&nbsp; ');
    banner.classList.add('visible');
  } else {
    banner.classList.remove('visible');
  }
}

// ── External node rendering ────────────────────────────────────────────────
function renderExternalNodes(data) {
  for (const net of ['mainnet', 'testnet']) {
    const el = document.getElementById('ext-' + net);
    if (!el || !data[net]) continue;
    if (!data[net].length) {
      el.innerHTML = '<div class="placeholder">No data</div>';
      continue;
    }
    // A Tor or I2P group gets its own heading row, which already says what the
    // addresses are, so the rows carry no per-row protocol badge.
    const PROTO_SEP = { tor: '🧅 Tor', i2p: '🔒 I2P' };
    let lastProto = null;
    // Five columns shared by every row (CSS subgrid): icon, node, latency, height, sync.
    const head = '<div class="ext-node-row ext-node-head" aria-hidden="true"><span></span>'
      + '<span>node</span><span class="ext-node-num">latency</span>'
      + '<span class="ext-node-num">height</span><span></span></div>';
    el.innerHTML = head + data[net].map(node => {
      const proto = node.protocol || 'https';
      const icon = stateIcon(node);
      const nodeMs = count(node.response_ms);
      const tip = count(node.tip_height);
      const upTip = uptimeTip(node);
      const titleAttr = upTip ? ` title="${upTip}"` : '';
      const ms = node.ok && nodeMs != null
        ? `<span class="ext-node-num ext-node-ms"${titleAttr}>${nodeMs} ms</span>`
        : `<span class="ext-node-num svc-down"${titleAttr}>—</span>`;
      const height = !node.ok ? '<span></span>'
        : tip != null
          ? `<span class="ext-node-num ext-node-height">${tip.toLocaleString()}</span>`
          : '<span class="ext-node-num ext-node-synced" title="The node did not report its height">?</span>';
      // Lag behind the network tip: amber past 10 blocks; past 60 the node is shown
      // as down. The exact count is on hover.
      const behind = count(node.blocks_behind);
      let sync = '<span></span>';
      if (node.ok && behind !== null && behind > 0) {
        const lag = `${behind.toLocaleString()} block${behind === 1 ? '' : 's'} behind the network tip`;
        sync = node.sync === 'stuck'
          ? `<span class="ext-node-stuck" title="${lag}">⚠ outdated</span>`
          : `<span class="${node.sync === 'behind' ? 'ext-node-behind' : 'ext-node-synced'}" title="${lag}">▼${behind.toLocaleString()}</span>`;
      }
      // Submissions go live instantly; until the operator verifies one it carries
      // a visible warning rather than looking like a curated node.
      const badge = !node.community ? ''
        : node.verified === true
          ? ` <span class="ext-node-community-badge">community</span>`
          : ` <span class="ext-node-unverified-badge" title="Submitted by a user through the public form. The site operator has not checked who runs it.">⚠ unverified</span>`;
      let sep = '';
      if (PROTO_SEP[proto] && proto !== lastProto) {
        sep = `<div class="ext-node-onion-sep">${PROTO_SEP[proto]}</div>`;
      }
      lastProto = proto;
      // Only community (user-submitted) nodes are offered in the Support dialog's
      // "About" list (js/support.js reads data-listing); curated ones are the operator's own.
      const listing = node.community
        ? ` data-listing="${esc('https://' + node.host)}" data-listing-name="${esc(node.host)}" data-listing-group="Community nodes"`
        : '';
      return `${sep}<div class="ext-node-row"${listing}>${icon}<span class="ext-node-name">${esc(node.host)}${badge}</span>${ms}${height}${sync}</div>`;
    }).join('');
  }
}

// ── Service rendering ──────────────────────────────────────────────────────
function renderServices(services) {
  const el = document.getElementById('svc-body');
  if (!services || !services.length) {
    el.innerHTML = '<div class="placeholder">No service data yet</div>';
    return;
  }

  // Group by category preserving order. Null prototype: a category is admin-typed
  // text and may be "constructor" or "__proto__", which a plain {} already "has".
  const cats = [];
  const catMap = Object.create(null);
  for (const s of services) {
    if (!catMap[s.category]) {
      catMap[s.category] = [];
      cats.push(s.category);
    }
    catMap[s.category].push(s);
  }

  let html = '';
  for (const cat of cats) {
    let catNote = '';
    if (cat === 'Development progress') {
      catNote = ' <span class="svc-cat-note">— last release / commit date</span>';
    }
    html += `<div class="svc-category-header">${esc(cat)}${catNote}</div>`;
    if (cat === 'Exchange') {
      html += '<div class="svc-callout" role="note"><span class="svc-callout-icon">⚠</span>'
        + '<strong>Trade carefully.</strong> A listing here is not an endorsement — '
        + 'only exchanges marked <strong>✓ Verified</strong> have been tested with real funds by Grin forum members, '
        + 'and even those can change without warning. '
        + 'Send a small test amount first, buy gradually rather than all at once, '
        + 'and withdraw to your own wallet.</div>';
    }
    for (const s of catMap[cat]) {
      const icon   = stateIcon(s);
      const svcMs  = count(s.response_ms);
      const ms     = s.ok && svcMs != null ? `<span class="svc-ms">${svcMs}ms</span>` : '<span class="svc-ms svc-down">—</span>';
      const sinceText = s.since || s.registered_str;
      const since  = cat === 'Development progress'
        ? (sinceText ? `<span class="svc-since">Online since ${esc(sinceText)}</span>` : '')
        : `<span class="svc-since">Online since ${sinceText ? esc(sinceText) : '—'}</span>`;
      const verified = s.verified === true
        ? '<span class="svc-verified" title="Tested with real trades by Grin forum members. An exchange can change without warning, so still start small.">✓ Verified</span>'
        : '';
      const caution = typeof s.caution === 'string' && s.caution.trim() ? s.caution.trim() : '';
      const cautionBadge = caution ? '<span class="svc-caution-badge">⚠ Caution</span>' : '';
      const experimental = s.experimental === true
        ? '<span class="svc-experimental" title="Early testing software. Try it with small amounts first.">experimental</span>'
        : '';
      const unmaintained = s.unmaintained === true
        ? '<span class="svc-unmaintained" title="No release or commit for over 12 months.">unmaintained</span>'
        : '';
      const safeUrl = /^https?:\/\//i.test(s.url) ? s.url : '#';
      const host    = (() => { try { return new URL(s.url).hostname; } catch(_) { return s.url; } })();

      let extra = '';
      if (s.type === 'github' || s.type === 'gitea') {
        if (s.ok && s.git_tag) {
          const prefix = s.git_kind === 'release' ? 'v' : '#';
          const tag    = esc(s.git_tag.replace(/^v/, ''));
          const date   = s.git_date ? ' · ' + esc(s.git_date) : '';
          extra = `<span class="svc-git">${prefix}${tag}${date}</span>`;
        }
      } else if (s.type === 'stock') {
        if (s.ok) {
          if (s.in_stock === null || s.in_stock === undefined) {
            extra = '<span class="svc-stock-unknown">Stock unknown</span>';
          } else {
            extra = s.in_stock
              ? '<span class="svc-stock-ok">In Stock</span>'
              : '<span class="svc-stock-out">Sold Out</span>';
          }
        }
      }

      let renew = '';
      if (cat !== 'Development progress' && s.expiry_str != null) {
        renew = `<span class="svc-renew ${expiryClass(s.expiry_days)}">Renew in ${esc(s.expiry_str)}</span>${manualTag(s.expiry_source)}`;
      }

      const market = cat === 'Exchange' ? marketHtml(s.market) : '';
      const metaContent = cat === 'Development progress'
        ? `${ms}${uptimeHtml(s)}${extra || since}`
        : `${ms}${uptimeHtml(s)}${extra || since}${renew}${market}`;

      // data-listing* feed the Support dialog's "About" list (js/support.js).
      html += `<div class="svc-row${caution ? ' svc-row-caution' : ''}" data-listing="${esc(s.url)}" data-listing-name="${esc(s.name)}" data-listing-group="${esc(cat)}">
  <span class="svc-status">${icon}</span>
  <span class="svc-name">${esc(s.name)}${verified}${cautionBadge}${experimental}${unmaintained}</span>
  <a class="svc-url" href="${esc(safeUrl)}" target="_blank" rel="noopener" title="${esc(s.url)}">${esc(host)}</a>
  <span class="svc-meta">${metaContent}</span>
</div>`;
      if (caution) html += `<div class="svc-caution-note" role="note">⚠ ${esc(caution)}</div>`;
    }
  }
  el.innerHTML = html;
}

// Market line for an Exchange row, from ecosystem.json `market` (the exchange's
// own public API; see gstats/checks/market.py). Every number is re-validated
// here and every string escaped. No `market` = the exchange has no confirmed
// public API (or has not been checked yet).
function marketHtml(m) {
  if (!m || typeof m !== 'object') {
    return '<span class="svc-market-none" title="No public market API is confirmed for this exchange, so trading activity is not checked.">market not checked</span>';
  }
  const parts = [];
  const last = count(m.last_trade_ts);
  const vol  = typeof m.volume_base === 'number' && isFinite(m.volume_base) && m.volume_base >= 0 ? m.volume_base : null;
  const unit = typeof m.base_unit === 'string' && /^[A-Z0-9]{1,10}$/.test(m.base_unit) ? m.base_unit : '';
  if (m.stale === true) {
    parts.push('<span class="svc-market-stale" title="The exchange API shows no GRIN trade for 30 days.">⚠ no trade in 30 d</span>');
  }
  if (last !== null && last > 0) {
    parts.push('last trade ' + esc(utcStamp(last) || '—'));
  } else if (m.stale !== true) {
    // The trades call gave nothing usable: say so rather than imply trading.
    parts.push('last trade unknown');
  }
  if (vol !== null) {
    parts.push('24 h vol ' + esc(Math.round(vol).toLocaleString('en-US')) + (unit ? ' ' + esc(unit) : ''));
  }
  if (m.deposit === 'open' || m.deposit === 'closed') {
    parts.push('deposits ' + m.deposit);
  }
  const at = utcStamp(m.checked_ts);
  const title = 'From the exchange public API' + (at ? ', checked ' + at : '') + '.';
  return '<span class="svc-market" title="' + esc(title) + '">' + (parts.length ? parts.join(' · ') : 'no market data') + '</span>';
}

// ── Summary bar ────────────────────────────────────────────────────────────
function updateSummary(data) {
  // Seeds online: count IPs that are ok
  let seedsOk = 0, seedsTotal = 0;
  let domainsOk = 0, domainsTotal = 0;
  for (const net of ['mainnet', 'testnet']) {
    for (const host of (data.dns_seeds[net] || [])) {
      domainsTotal++;
      const allOk = host.ips.length > 0 && host.ips.every(ip => ip.ok);
      if (allOk) domainsOk++;
      for (const ip of host.ips) {
        seedsTotal++;
        if (ip.ok) seedsOk++;
      }
    }
  }
  // Pending rows have no result yet, so they count on neither side.
  const checked   = (data.services || []).filter(s => rowState(s) !== 'pending');
  const svcsOk    = checked.filter(s => rowState(s) !== 'down').length;
  const svcsTotal = checked.length;

  document.getElementById('sum-seeds').textContent    = `${seedsOk}/${seedsTotal}`;
  document.getElementById('sum-domains').textContent  = `${domainsOk}/${domainsTotal}`;
  document.getElementById('sum-services').textContent = `${svcsOk}/${svcsTotal}`;

  const setColor = (id, ok, total) => {
    const el = document.getElementById(id);
    el.className = 'eco-sum-value ' + (ok === total ? 'green' : ok < total / 2 ? 'orange' : '');
  };
  setColor('sum-seeds',    seedsOk,  seedsTotal);
  setColor('sum-domains',  domainsOk, domainsTotal);
  setColor('sum-services', svcsOk,   svcsTotal);

  if (data.updated) {
    document.getElementById('sum-updated').textContent =
      new Date(data.updated * 1000).toLocaleTimeString('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' UTC';
  }
}

// ── Hint toggles ──────────────────────────────────────────────────────────
document.querySelectorAll('.hint-btn').forEach(btn => {
  btn.addEventListener('click', e => {
    e.stopPropagation();
    const hint = document.getElementById(btn.dataset.hint);
    if (!hint) return;
    const open = hint.classList.toggle('open');
    btn.classList.toggle('open', open);
  });
});

// ── Load and render ────────────────────────────────────────────────────────
async function load() {
  try {
    const data = await fetchJSON('data/ecosystem.json');

    renderDnsSeeds(data.dns_seeds || {mainnet: [], testnet: []});
    renderExternalNodes(data.external_nodes || {mainnet: [], testnet: []});
    renderServices(data.services || []);
    updateSummary(data);

    const ts = data.updated
      ? new Date(data.updated * 1000).toLocaleTimeString('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' UTC'
      : '';
    document.getElementById('dns-ts').textContent = ts ? 'Updated ' + ts : '';
    document.getElementById('ext-ts').textContent = ts ? 'Updated ' + ts : '';
    document.getElementById('svc-ts').textContent = ts ? 'Updated ' + ts : '';

    const stale = document.getElementById('stale-banner');
    if (isStale(data.updated, Date.now() / 1000)) {
      stale.textContent = '⚠ These results are from ' + utcStamp(data.updated)
        + ', more than 2 hours ago: the hourly check has not run since. Treat them as out of date.';
      stale.hidden = false;
    } else {
      stale.hidden = true;
    }
  } catch (e) {
    for (const id of ['dns-mainnet', 'dns-testnet', 'ext-mainnet', 'ext-testnet', 'svc-body']) {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '<div class="placeholder">No data yet — run the ecosystem checker to generate ecosystem.json</div>';
    }
  } finally {
    document.getElementById('loading').style.display = 'none';
  }
}

load();
setInterval(load, REFRESH_MS);

// ── Community node submission form ─────────────────────────────────────────
(function () {
  const form   = document.getElementById('node-submit-form');
  const btn    = document.getElementById('node-submit-btn');
  const result = document.getElementById('node-submit-result');
  if (!form) return;

  form.addEventListener('submit', async e => {
    e.preventDefault();
    btn.disabled     = true;
    btn.textContent  = 'Checking…';
    result.textContent = '';
    result.className   = 'submit-result';

    const url = document.getElementById('node-url-input').value.trim();

    try {
      // Preflight: get a fresh challenge token — also confirms server is reachable.
      const tokenResp = await fetch('/submit-token');
      if (!tokenResp.ok) throw new Error('offline');
      const { token } = await tokenResp.json();

      btn.textContent = 'Submitting…';
      const body = new URLSearchParams({ node_url: url, submit_token: token });
      const resp = await fetch('/add-node', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      });
      const data = await resp.json();
      result.textContent = data.message || (data.ok ? 'Submitted!' : 'Error.');
      result.className   = 'submit-result ' + (data.ok ? 'ok' : 'err');
      if (data.ok) document.getElementById('node-url-input').value = '';
    } catch (err) {
      const isOffline = err.message === 'offline' || err instanceof TypeError;
      result.textContent = isOffline
        ? 'Submit server offline — try again later.'
        : 'Network error.';
      result.className = 'submit-result err';
    } finally {
      btn.disabled    = false;
      btn.textContent = 'Submit Node';
    }
  });
})();
