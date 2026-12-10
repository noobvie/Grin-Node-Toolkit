'use strict';

const express  = require('express');
const { DatabaseSync } = require('node:sqlite');
const fs       = require('fs');
const path     = require('path');
const http     = require('http');
const https    = require('https');

// ── Config ───────────────────────────────────────────────────────────────────

const configPath = process.env.GRINSCAN_CONFIG;
if (!configPath) {
  console.error('GRINSCAN_CONFIG environment variable is required');
  process.exit(1);
}
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

const pkg     = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
const VERSION = pkg.version;

// ── Secrets ──────────────────────────────────────────────────────────────────

function readSecret(p) {
  try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; }
}
const foreignSecret = readSecret(config.foreign_secret_path);
const ownerSecret   = readSecret(config.owner_secret_path);

// ── Banners ───────────────────────────────────────────────────────────────────
// banners.json lives next to config.json in the config dir (outside web root).
// Injected into HTML via injectGlobals() as window.GRINSCAN_BANNERS — no HTTP
// endpoint exposed. _comment entries (no type field) are stripped before inject.

let _bannersCache   = null;
let _bannersCacheTs = 0;
const BANNERS_TTL   = 300_000;

function readBanners() {
  const now = Date.now();
  if (_bannersCache !== null && now - _bannersCacheTs < BANNERS_TTL) return _bannersCache;
  try {
    const p = path.join(path.dirname(configPath), 'banners.json');
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    _bannersCache = Array.isArray(data) ? data.filter(b => b.type) : [];
  } catch {
    _bannersCache = [];
  }
  _bannersCacheTs = now;
  return _bannersCache;
}

// ── Logging ──────────────────────────────────────────────────────────────────

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stdout.write(line);
}

// ── SQLite ───────────────────────────────────────────────────────────────────

const db = new DatabaseSync(config.db_path);
// WAL: readers (sqlite3 CLI, the backup feature's `.backup` snapshot, ad-hoc queries)
// don't block the writer and vice-versa — avoids "database is locked" errors.
// busy_timeout: wait up to 5s for a lock instead of failing immediately.
try {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
} catch (e) { /* non-fatal: falls back to default rollback journal */ }
db.exec(`
  CREATE TABLE IF NOT EXISTS blocks (
    height        INTEGER PRIMARY KEY,
    hash          TEXT    NOT NULL,
    prev_hash     TEXT    NOT NULL DEFAULT '',
    timestamp     INTEGER NOT NULL,
    difficulty    INTEGER NOT NULL DEFAULT 0,
    kernel_count  INTEGER NOT NULL DEFAULT 0,
    tx_count      INTEGER NOT NULL DEFAULT 0,
    fee_total     INTEGER NOT NULL DEFAULT 0,
    raw_json      TEXT    NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_blocks_timestamp ON blocks(timestamp DESC);

  CREATE TABLE IF NOT EXISTS prices (
    timestamp   INTEGER PRIMARY KEY,
    price_btc   REAL    NOT NULL DEFAULT 0,
    price_usd   REAL    NOT NULL DEFAULT 0,
    source      TEXT    NOT NULL DEFAULT ''
  );

  -- Daily rollup (grin-explorer-style compact history). Derived by aggregating the
  -- blocks table per UTC day, so long-range charts don't need a per-block crawl and
  -- can outlive any future pruning of the blocks table. One row per day; permanent.
  CREATE TABLE IF NOT EXISTS daily_stats (
    day          TEXT    PRIMARY KEY,           -- 'YYYY-MM-DD' (UTC)
    ts           INTEGER NOT NULL DEFAULT 0,    -- midnight-UTC unix (chart x-axis)
    block_count  INTEGER NOT NULL DEFAULT 0,
    tx_count     INTEGER NOT NULL DEFAULT 0,
    fee_total    INTEGER NOT NULL DEFAULT 0,
    difficulty   INTEGER NOT NULL DEFAULT 0,    -- avg per-block target that day
    hashrate_gps REAL    NOT NULL DEFAULT 0,
    end_cum_diff INTEGER NOT NULL DEFAULT 0,    -- cumulative total_difficulty at day's last block
    end_ts       INTEGER NOT NULL DEFAULT 0,    -- timestamp of day's last block
    last_height  INTEGER NOT NULL DEFAULT 0,
    final        INTEGER NOT NULL DEFAULT 0     -- 1 once a later day exists (day complete)
  );
`);

const stmtInsertBlock = db.prepare(`
  INSERT OR REPLACE INTO blocks
    (height, hash, prev_hash, timestamp, difficulty, kernel_count, tx_count, fee_total, raw_json)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtMaxHeight   = db.prepare('SELECT MAX(height) AS m FROM blocks');
const stmtGetByHeight = db.prepare('SELECT raw_json FROM blocks WHERE height = ?');
const stmtGetByHash   = db.prepare('SELECT raw_json FROM blocks WHERE hash = ?');
const stmtListBlocks  = db.prepare(
  'SELECT height, hash, timestamp, tx_count, fee_total, kernel_count, difficulty FROM blocks ORDER BY height DESC LIMIT ? OFFSET ?'
);
const stmtCountBlocks = db.prepare('SELECT COUNT(*) AS c FROM blocks');
const stmtMinHeight   = db.prepare('SELECT MIN(height) AS m FROM blocks');
// Per-block difficulty = total_difficulty[n] - total_difficulty[n-1] via self-join
const stmtHistory = db.prepare(`
  SELECT b1.height, b1.timestamp,
         MAX(0, b1.difficulty - b2.difficulty) AS difficulty,
         b1.tx_count, b1.fee_total
  FROM   blocks b1
  JOIN blocks b2 ON b2.height = b1.height - 1
  WHERE  b1.timestamp BETWEEN ? AND ?
  ORDER BY ABS(b1.timestamp - ?)
  LIMIT 1
`);
const stmtTopTwoDiff = db.prepare(
  'SELECT height, timestamp, difficulty FROM blocks ORDER BY height DESC LIMIT 11'
);
const stmtInsertPrice = db.prepare(
  'INSERT OR REPLACE INTO prices (timestamp, price_btc, price_usd, source) VALUES (?, ?, ?, ?)'
);
const stmtPrunePrice  = db.prepare('DELETE FROM prices WHERE timestamp < ?');
const stmtPrice24h    = db.prepare(
  'SELECT price_usd FROM prices WHERE timestamp <= ? ORDER BY timestamp DESC LIMIT 1'
);
const stmtPriceHist   = db.prepare(
  'SELECT timestamp, price_btc, price_usd FROM prices WHERE timestamp >= ? ORDER BY timestamp ASC'
);

// ── Daily rollup statements ────────────────────────────────────────────────────
const stmtDailyUpsert = db.prepare(`
  INSERT OR REPLACE INTO daily_stats
    (day, ts, block_count, tx_count, fee_total, difficulty, hashrate_gps, end_cum_diff, end_ts, last_height, final)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtLastFinalDay = db.prepare(
  'SELECT day, end_cum_diff, end_ts FROM daily_stats WHERE final = 1 ORDER BY day DESC LIMIT 1'
);
const stmtBlockBefore = db.prepare(
  'SELECT difficulty AS cum, timestamp AS ts FROM blocks WHERE timestamp < ? ORDER BY height DESC LIMIT 1'
);
// Per-UTC-day aggregate of the blocks table. difficulty column is cumulative
// total_difficulty (monotonic) → MAX = day's last block, MIN = day's first.
const stmtDayAggSince = db.prepare(`
  SELECT strftime('%Y-%m-%d', timestamp, 'unixepoch') AS day,
         COUNT(*)        AS block_count,
         SUM(tx_count)   AS tx_count,
         SUM(fee_total)  AS fee_total,
         MAX(difficulty) AS end_cum_diff,
         MAX(timestamp)  AS end_ts,
         MIN(difficulty) AS start_cum_diff,
         MIN(timestamp)  AS start_ts,
         MAX(height)     AS last_height
  FROM   blocks
  WHERE  timestamp >= ?
  GROUP  BY day
  ORDER  BY day ASC
`);
const stmtDailyRange = db.prepare(
  'SELECT ts, difficulty, hashrate_gps, tx_count, fee_total, last_height FROM daily_stats WHERE ts >= ? ORDER BY ts ASC'
);

// ── In-memory state ──────────────────────────────────────────────────────────

const tipState = {
  height: 0, hash: '', difficulty: 0, hashrate_gps: 0,
  peer_count: 0, stalled: false, syncing: false, node_version: 'unknown',
  pool_size: 0, stem_pool_size: 0,
  node_mode: null, // 'archive' | 'pruned' | null (undetermined)
};

async function detectNodeMode() {
  try {
    await foreignApi('get_block', [1, null, null]);
    tipState.node_mode = 'archive';
    log('Node mode: archive (block #1 reachable via Foreign API)');
  } catch {
    tipState.node_mode = 'pruned';
    log('Node mode: pruned (block #1 not reachable via Foreign API)');
  }
}
let peerVersionMap = {};
let latestPrice    = null; // { price_btc, price_usd, change_24h_pct, fetched_at, sources, stale }

// ── Stall tracking ───────────────────────────────────────────────────────────
// Threshold: 10 minutes. Avoids false positives from natural Poisson variance
// in block times and slow VPS polling. Uses actual block timestamps from the DB
// rather than poll counts, so it is independent of poll interval.
const STALL_THRESHOLD_MS = 10 * 60 * 1000;

// ── Chain data size (5-min TTL cache) ────────────────────────────────────────

function getDirSizeBytes(dirPath) {
  try {
    let total = 0;
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const e of entries) {
      const fp = path.join(dirPath, e.name);
      if (e.isFile()) total += fs.statSync(fp).size;
      else if (e.isDirectory()) total += getDirSizeBytes(fp);
    }
    return total;
  } catch { return null; }
}

let chainSizeCache = { bytes: null, at: 0 };
function getChainSize() {
  if (Date.now() - chainSizeCache.at < 5 * 60 * 1000) return chainSizeCache.bytes;
  const bytes = config.node_data_dir ? getDirSizeBytes(config.node_data_dir) : null;
  chainSizeCache = { bytes, at: Date.now() };
  return bytes;
}

// ── SSE clients ──────────────────────────────────────────────────────────────

const sseClients = new Set();

function broadcastNewBlock(block) {
  const data = JSON.stringify({ type: 'block', height: block.height });
  for (const client of sseClients) {
    client.write(`data: ${data}\n\n`);
  }
}

// ── Grin API helpers ──────────────────────────────────────────────────────────

function jsonRpc(url, secret, method, params) {
  return new Promise((resolve, reject) => {
    const body   = JSON.stringify({ id: 1, jsonrpc: '2.0', method, params });
    const auth   = Buffer.from('grin:' + secret).toString('base64');
    const parsed = new URL(url);
    const lib    = parsed.protocol === 'https:' ? https : http;
    const opts   = {
      hostname: parsed.hostname,
      port:     parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path:     parsed.pathname,
      method:   'POST',
      headers:  {
        'Content-Type':   'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Authorization':  'Basic ' + auth,
      },
      timeout: 10000,
    };
    const req = lib.request(opts, res => {
      // Try to parse node version from response Server header
      const srv = res.headers['server'] || res.headers['user-agent'] || '';
      const vm  = srv.match(/(\d+\.\d+\.\d+)/);
      if (vm) tipState.node_version = vm[1];
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end',  () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error('JSON parse failed: ' + data.slice(0, 100))); }
      });
    });
    req.on('error',   reject);
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.write(body);
    req.end();
  });
}

function unwrapResult(result) {
  // Grin node serialises Rust Result<T,E> as {"Ok": T} or {"Err": E}
  if (result && typeof result === 'object') {
    if ('Ok'  in result) return result.Ok;
    if ('Err' in result) throw new Error(JSON.stringify(result.Err));
  }
  return result;
}

async function foreignApi(method, params) {
  const data = await jsonRpc(config.node_url, foreignSecret, method, params);
  if (data.error) throw new Error(JSON.stringify(data.error));
  return unwrapResult(data.result);
}

async function ownerApi(method, params) {
  const data = await jsonRpc(config.node_owner_url, ownerSecret, method, params);
  if (data.error) throw new Error(JSON.stringify(data.error));
  return unwrapResult(data.result);
}

// ── Block parsing ────────────────────────────────────────────────────────────

function parseVersionBucket(agent) {
  if (!agent) return 'Other';
  const m = agent.match(/(\d+\.\d+)\.\d+/);
  return m ? m[1] : 'Other';
}

function insertBlock(blockData) {
  const h       = blockData.header;
  const kernels = blockData.kernels || [];
  const txCount = kernels.filter(k => k.features !== 'Coinbase').length;
  const feeTotal = kernels
    .filter(k => k.features !== 'Coinbase')
    .reduce((s, k) => s + (k.fee || 0), 0);
  const ts = Math.floor(new Date(h.timestamp).getTime() / 1000);
  stmtInsertBlock.run(
    h.height, h.hash, h.previous || '',
    ts, h.total_difficulty || 0,
    kernels.length, txCount, feeTotal,
    JSON.stringify(blockData),
  );
}

// ── Daily rollup ───────────────────────────────────────────────────────────────
// grin-explorer keeps a once-per-day stats row; we build the same compact daily
// table but DERIVE it from our per-block rows (exact sums, not a single live
// snapshot). Incremental + cheap: only the tail (last-finalised day → today) is
// recomputed each call; finalised days are never touched. Long-range charts read
// this table instead of self-joining thousands of per-block rows, and it survives
// any future pruning of the blocks table.
//
// Hashrate per day uses cumulative-difficulty deltas (DB `difficulty` = cumulative
// total_difficulty): work = end_cum_diff[day] − end_cum_diff[prev day]; GPS =
// work × 42 / seconds / 16384 (same constants as 06_collector.py / grin-explorer).

function rollupDailyStats() {
  try {
    const todayUTC = new Date().toISOString().slice(0, 10);

    // Resume after the last finalised day; that day's end carries the cross-day delta.
    const lastFinal = stmtLastFinalDay.get();
    let sinceTs = 0;
    let prev    = null;
    if (lastFinal) {
      sinceTs = Math.floor(Date.parse(lastFinal.day + 'T00:00:00Z') / 1000) + 86400;
      prev    = { cum: lastFinal.end_cum_diff, ts: lastFinal.end_ts };
    }

    const aggRows = stmtDayAggSince.all(sinceTs);
    if (!aggRows.length) return;

    // First run (no finalised day yet): seed the delta from the block just before
    // the first day in range, if one exists.
    if (!prev) {
      const firstDayTs = Math.floor(Date.parse(aggRows[0].day + 'T00:00:00Z') / 1000);
      const before = stmtBlockBefore.get(firstDayTs);
      if (before) prev = { cum: before.cum, ts: before.ts };
    }

    let updated = 0;
    for (const r of aggRows) {
      let work, dt;
      if (prev) {
        work = r.end_cum_diff - prev.cum;
        dt   = r.end_ts       - prev.ts;
      } else {
        // Very first day ever, no prior block: use within-day span (undercounts the
        // single first block — negligible).
        work = r.end_cum_diff - r.start_cum_diff;
        dt   = r.end_ts       - r.start_ts;
      }
      const hashrate = (dt > 0 && work > 0) ? work * 42 / dt / 16384 : 0;
      const avgDiff  = (r.block_count > 0 && work > 0) ? Math.round(work / r.block_count) : 0;
      const ts       = Math.floor(Date.parse(r.day + 'T00:00:00Z') / 1000);
      const isFinal  = r.day < todayUTC ? 1 : 0;

      stmtDailyUpsert.run(
        r.day, ts, r.block_count, r.tx_count || 0, r.fee_total || 0,
        avgDiff, Math.round(hashrate * 100) / 100,
        r.end_cum_diff, r.end_ts, r.last_height, isFinal,
      );
      prev = { cum: r.end_cum_diff, ts: r.end_ts };
      updated++;
    }
    if (updated > 0) log(`Daily rollup: ${updated} day(s) updated (through ${aggRows[aggRows.length - 1].day}).`);
  } catch (e) {
    log(`[WARN] rollupDailyStats: ${e.message}`);
  }
}

// ── Startup backfill ──────────────────────────────────────────────────────────

async function startupBackfill(tipHeight) {
  const row       = stmtMaxHeight.get();
  const maxCached = row.m;
  let backfillFrom;

  if (maxCached == null) {
    backfillFrom = Math.max(0, tipHeight - config.blocks_cache);
  } else if (tipHeight > maxCached + 1) {
    backfillFrom = maxCached + 1;
  } else {
    return;
  }

  tipState.syncing = true;
  log(`Backfilling blocks ${backfillFrom} → ${tipHeight}…`);

  for (let h = backfillFrom; h <= tipHeight; h++) {
    try {
      const block = await foreignApi('get_block', [h, null, null]);
      insertBlock(block);
    } catch (e) {
      log(`[WARN] Backfill block ${h}: ${e.message}`);
    }
    if ((h - backfillFrom) % 50 === 0) {
      log(`Backfilling ${h} / ${tipHeight}`);
    }
    await new Promise(r => setTimeout(r, 100));
  }

  tipState.syncing = false;
  log(`Backfill complete.`);
}

// ── Historical backfill (OPT-IN only — see startup gate) ───────────────────────
// Disabled by default; runs only when config.backfill_history is true. Pre-warms
// charts by importing up to config.history_days of blocks.
// Self-skipping: if minCachedHeight already covers the target, logs and returns.
// Pruned-node safe: stops after 3 consecutive all-failed batches (horizon reached).
// Gentle by design: low concurrency + an inter-batch pause so it never thrashes the
// node's page cache (the cause of the get_block timeout storm on smaller boxes).

const HISTORY_BACKFILL_CONCURRENCY = 3;
const HISTORY_BACKFILL_BATCH_PAUSE_MS = 150;

async function historicalBackfill(tipHeight) {
  const days = Math.min(50, Math.max(0, config.history_days || 0));
  if (days === 0) return;

  const targetHeight = Math.max(0, tipHeight - days * 1440);
  const minCached    = stmtMinHeight.get().m ?? (tipHeight + 1);

  if (minCached <= targetHeight + 1) {
    log(`History backfill: DB covers back to #${minCached} (target #${targetHeight}) — skipping.`);
    return;
  }

  const fromHeight = minCached - 1;
  const total      = fromHeight - targetHeight;
  log(`History backfill: ${total} blocks (#${fromHeight} → #${targetHeight}), concurrency=${HISTORY_BACKFILL_CONCURRENCY}…`);

  let stored = 0, skipped = 0, consecFailBatches = 0;

  for (let h = fromHeight; h >= targetHeight; h -= HISTORY_BACKFILL_CONCURRENCY) {
    const batch = [];
    for (let j = h; j > h - HISTORY_BACKFILL_CONCURRENCY && j >= targetHeight; j--) batch.push(j);

    const results = await Promise.allSettled(
      batch.map(height => foreignApi('get_block', [height, null, null]))
    );

    let batchAllFailed = true;
    for (const r of results) {
      if (r.status === 'fulfilled') {
        insertBlock(r.value);
        stored++;
        batchAllFailed = false;
      } else {
        skipped++;
      }
    }

    consecFailBatches = batchAllFailed ? consecFailBatches + 1 : 0;
    if (consecFailBatches >= 3) {
      log(`History backfill: pruning horizon reached around #${h} — stopping.`);
      break;
    }

    if (stored > 0 && stored % 5000 === 0) {
      log(`History backfill: ${stored}/${total} stored…`);
    }

    // Yield between batches so the node's page cache isn't hammered by back-to-back
    // cold rangeproof reads (prevents the get_block timeout storm on smaller boxes).
    await new Promise(r => setTimeout(r, HISTORY_BACKFILL_BATCH_PAUSE_MS));
  }

  log(`History backfill complete: ${stored} stored, ${skipped} skipped.`);
}

// ── Block poller ─────────────────────────────────────────────────────────────

async function pollBlocks() {
  try {
    // ── Owner API: node status (tip height, connections, version, sync state) ──
    const status    = await ownerApi('get_status', []);
    const tip       = status.tip;
    const tipHeight = tip?.height;
    if (tipHeight == null) throw new Error(`get_status returned no tip height — response: ${JSON.stringify(status).slice(0, 200)}`);

    // Node version from user_agent (more reliable than HTTP Server header)
    const uaMatch = (status.user_agent || '').match(/(\d+\.\d+\.\d+)/);
    if (uaMatch) tipState.node_version = uaMatch[1];

    const nodeSyncing = status.sync_status && status.sync_status !== 'no_sync';

    // ── Foreign API: fetch any new blocks ────────────────────────────────────
    const row       = stmtMaxHeight.get();
    const maxCached = row.m ?? -1;

    if (tipHeight > maxCached) {
      // Lazy-mode safety clamp: on a cold/empty DB never crawl from genesis — seed
      // only the recent window (same as startupBackfill). Without this, an empty DB
      // (maxCached = -1) would fetch 0…tip and re-introduce the genesis-crawl storm.
      const blocksCacheN = config.blocks_cache || 500;
      const from = maxCached < 0 ? Math.max(0, tipHeight - blocksCacheN) : maxCached + 1;
      for (let h = from; h <= tipHeight; h++) {
        try {
          const block = await foreignApi('get_block', [h, null, null]);
          insertBlock(block);
        } catch (e) {
          log(`[WARN] Block ${h}: ${e.message}`);
        }
      }
      broadcastNewBlock({ height: tipHeight });
      // Refresh the daily rollup (tail only — cheap) whenever new blocks land.
      rollupDailyStats();
    }

    // Per-block difficulty = total_difficulty[tip] - total_difficulty[tip-1]
    // (DB stores cumulative total_difficulty; the delta gives the actual block target)
    // Hashrate formula (matches 06_collector.py / aglkm/grin-explorer):
    //   GPS = diff_delta × 42 / block_time_seconds / 16384
    //   42    = Cuckatoo32 cycle length
    //   16384 = C32 solution rate (32 × 2^9)
    const topBlocks = stmtTopTwoDiff.all();

    // Stall detection — compare actual latest block timestamp against now.
    // Suppressed during active sync. Falls back to false when DB is empty.
    tipState.stalled = !nodeSyncing && topBlocks.length > 0
      && (Date.now() - topBlocks[0].timestamp * 1000) > STALL_THRESHOLD_MS;

    let perBlockDiff = 0;
    let hashrateGps  = 0;
    if (topBlocks.length >= 2) {
      // per-block diff for difficulty display = last two blocks delta
      perBlockDiff = Math.max(0, topBlocks[0].difficulty - topBlocks[1].difficulty);
      // hashrate averaged over the full window (up to 10 blocks) to reduce per-block noise
      const newest = topBlocks[0];
      const oldest = topBlocks[topBlocks.length - 1];
      const windowDelta = Math.max(0, newest.difficulty - oldest.difficulty);
      const windowDt    = newest.timestamp - oldest.timestamp;
      if (windowDt > 0 && windowDelta > 0) hashrateGps = windowDelta * 42 / windowDt / 16384;
    } else if (topBlocks.length === 1) {
      perBlockDiff = topBlocks[0].difficulty;
    }

    tipState.height       = tipHeight;
    tipState.hash         = tip.last_block_h;
    tipState.difficulty   = perBlockDiff;
    tipState.hashrate_gps = Math.round(hashrateGps * 100) / 100;

    // ── Owner API: peer count (quick from status) + version map (full list) ──
    tipState.peer_count = status.connections || 0;
    try {
      const peers    = await ownerApi('get_connected_peers', []);
      const peerList = Array.isArray(peers) ? peers : [];
      tipState.peer_count = peerList.length;
      peerVersionMap = {};
      peerList.forEach(p => {
        const b = parseVersionBucket(p.user_agent);
        peerVersionMap[b] = (peerVersionMap[b] || 0) + 1;
      });
    } catch {}

    // ── Foreign API: mempool (tx pool + stem pool) ────────────────────────────
    try {
      const pool = await foreignApi('get_pool_size', []);
      tipState.pool_size = typeof pool === 'number' ? pool : 0;
    } catch {}

    try {
      const stem = await foreignApi('get_stempool_size', []);
      tipState.stem_pool_size = typeof stem === 'number' ? stem : 0;
    } catch {}

  } catch (e) {
    log(`[WARN] pollBlocks: ${e.message}`);
  }
}

// ── Price poller ──────────────────────────────────────────────────────────────

// CoinGecko 403s any request without a descriptive User-Agent, and Node's https
// sends none by default — so identify ourselves on every outbound call.
const HTTP_UA = 'GrinScan/1.0 (+https://github.com/Noobvie/Grin-Node-Toolkit)';

function httpsGet(hostname, path) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { hostname, path, method: 'GET', timeout: 8000,
        headers: { 'Accept': 'application/json', 'User-Agent': HTTP_UA } },
      res => {
        let d = '';
        res.on('data', c => { d += c; });
        res.on('end',  () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
      }
    );
    req.on('error',   reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

async function pollPrice() {
  const now = Math.floor(Date.now() / 1000);
  let price_usd = 0, price_btc = 0, btcUsd = 0;
  let volume_usdt = 0, volume_btc = 0, change_gate = null;
  const sources = [];

  // Gate.io: GRIN/USDT + BTC/USDT (parallel)
  // quote_volume is USDT spent; base_volume is GRIN traded — we want the USDT figure
  try {
    const [grin, btc] = await Promise.all([
      httpsGet('api.gateio.ws', '/api/v4/spot/tickers?currency_pair=GRIN_USDT'),
      httpsGet('api.gateio.ws', '/api/v4/spot/tickers?currency_pair=BTC_USDT'),
    ]);
    if (Array.isArray(grin) && grin[0]) {
      price_usd   = parseFloat(grin[0].last)              || 0;
      volume_usdt = parseFloat(grin[0].quote_volume)      || 0;
      change_gate = parseFloat(grin[0].change_percentage) ?? null;
    }
    if (Array.isArray(btc) && btc[0]) btcUsd = parseFloat(btc[0].last) || 0;
    if (price_usd && btcUsd) { price_btc = price_usd / btcUsd; sources.push('gate.io'); }
  } catch {}

  // CoinGecko: GRIN in BTC — preferred for BTC price + BTC-denominated volume.
  // No native GRIN/BTC order book exists any more, so CoinGecko's aggregate is
  // the best available:
  // it converts the GRIN tickers it tracks (in practice ~all Gate.io GRIN/USDT)
  // into BTC. `btc_24h_vol` is already BTC-denominated.
  // If this call fails, the Gate.io block above has already set price_btc by
  // division — we just lose the BTC volume figure.
  try {
    const cgRaw = await httpsGet('api.coingecko.com',
      '/api/v3/simple/price?ids=grin&vs_currencies=btc,usd&include_24hr_vol=true');
    const cg = cgRaw?.grin;
    if (cg) {
      const cgBtc = parseFloat(cg.btc) || 0;
      if (cgBtc) {
        price_btc = cgBtc;
        if (!sources.includes('coingecko')) sources.push('coingecko');
        if (!price_usd && btcUsd) price_usd = cgBtc * btcUsd;
      }
      const cgVolBtc = parseFloat(cg.btc_24h_vol) || 0;
      if (cgVolBtc) volume_btc = cgVolBtc;
      else log(`[DEBUG] coingecko grin keys: ${Object.keys(cg).join(', ')}`);
    } else if (cgRaw?.status?.error_message) {
      log(`[DEBUG] coingecko: ${cgRaw.status.error_message}`);
    }
  } catch {}

  if (sources.length === 0) {
    if (latestPrice) { latestPrice.stale = true; latestPrice.sources = ['stale']; }
    return;
  }

  // 24h change: use Gate.io live value when available, fall back to DB-computed
  const ts10  = Math.floor(now / 600) * 600;
  const old24 = stmtPrice24h.get(now - 86400);
  const change_24h_pct = change_gate !== null
    ? Math.round(change_gate * 100) / 100
    : (old24 && old24.price_usd
        ? Math.round(((price_usd - old24.price_usd) / old24.price_usd) * 10000) / 100
        : 0);

  stmtInsertPrice.run(ts10, price_btc, price_usd, sources.join(','));
  stmtPrunePrice.run(now - 90 * 86400);

  latestPrice = {
    price_btc, price_usd, change_24h_pct,
    volume_usdt, volume_btc,
    fetched_at: now, sources, stale: false,
  };
}

// ── Emission constants ───────────────────────────────────────────────────────

const EMISSION = {
  block_reward:      60,
  block_time_sec:    60,
  genesis_timestamp: 1547520000,
  genesis_date:      '2019-01-15',
  supply_formula:    'height * 60',
  schedule: [
    { year: 1,  blocks: 525960,    supply: 31557600,   inflation_pct: 100.0 },
    { year: 2,  blocks: 1051920,   supply: 63115200,   inflation_pct: 50.0  },
    { year: 3,  blocks: 1577880,   supply: 94672800,   inflation_pct: 33.3  },
    { year: 5,  blocks: 2629800,   supply: 157788000,  inflation_pct: 20.0  },
    { year: 10, blocks: 5259600,   supply: 315576000,  inflation_pct: 10.0  },
    { year: 20, blocks: 10519200,  supply: 631152000,  inflation_pct: 5.0   },
    { year: 50, blocks: 26298000,  supply: 1577880000, inflation_pct: 2.0   },
  ],
};

// ── Express app ──────────────────────────────────────────────────────────────

const app = express();

// CORS for all /rest/ routes
app.use('/rest', (_req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  next();
});

// ── /rest/ public REST API ───────────────────────────────────────────────────

app.get('/rest/stats.json', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30');
  const out = {
    height:          tipState.height,
    hash:            tipState.hash,
    supply:          tipState.height * 60,
    difficulty:      tipState.difficulty,
    hashrate_gps:    tipState.hashrate_gps,
    peer_count:      tipState.peer_count,
    pool_size:       tipState.pool_size,
    stem_pool_size:  tipState.stem_pool_size,
    node_version:    tipState.node_version,
    price_usd:       latestPrice?.price_usd       ?? null,
    price_btc:       latestPrice?.price_btc       ?? null,
    change_24h_pct:  latestPrice?.change_24h_pct  ?? null,
    volume_usdt:     latestPrice?.volume_usdt     ?? null,
    volume_btc:      latestPrice?.volume_btc      ?? null,
    network:         config.network,
  };
  if (Object.keys(peerVersionMap).length) out.versions = { ...peerVersionMap };
  res.json(out);
});

app.get('/rest/supply.json', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30');
  res.json({ supply: tipState.height * 60, height: tipState.height, network: config.network });
});

app.get('/rest/height.json', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30');
  res.json({ height: tipState.height, network: config.network });
});

app.get('/rest/difficulty.json', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30');
  res.json({ difficulty: tipState.difficulty, hashrate_gps: tipState.hashrate_gps, network: config.network });
});

app.get('/rest/emission.json', (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.json({ ...EMISSION, network: config.network });
});

app.get('/rest/node.json', async (_req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30');
  try {
    const raw      = await ownerApi('get_connected_peers', []);
    const peers    = Array.isArray(raw) ? raw : [];
    const versions = {};
    peers.forEach(p => {
      const b = parseVersionBucket(p.user_agent);
      versions[b] = (versions[b] || 0) + 1;
    });
    res.json({
      peer_count: peers.length,
      outbound:   peers.filter(p => p.direction === 'Outbound').length,
      inbound:    peers.filter(p => p.direction === 'Inbound').length,
      versions,
      peers:      peers.map(p => ({ addr: p.addr, user_agent: p.user_agent, direction: p.direction })),
      network:    config.network,
    });
  } catch {
    res.json({ peer_count: 0, outbound: 0, inbound: 0, versions: {}, peers: [], network: config.network });
  }
});

app.get('/rest/price.json', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=120');
  if (!latestPrice) {
    return res.status(503).json({ error: 'Price data not yet collected', network: config.network });
  }
  const days  = Math.min(90, Math.max(1, parseInt(req.query.days) || 1));
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const history = stmtPriceHist.all(since);
  res.json({ ...latestPrice, history, network: config.network });
});

// ── /health / /healthz ───────────────────────────────────────────────────────

app.get('/health',  (_req, res) => res.json({ status: 'ok', syncing: tipState.syncing, network: config.network }));
app.get('/healthz', (_req, res) => res.json({ status: 'ok', network: config.network }));

// ── /api/* internal API ──────────────────────────────────────────────────────

app.get('/api/network', (_req, res) => res.json({ network: config.network }));

app.get('/api/tip', (_req, res) => {
  res.json({ height: tipState.height, hash: tipState.hash, network: config.network });
});

app.get('/api/stats', (_req, res) => {
  const cachedCount = stmtCountBlocks.get().c;
  const minCachedH  = cachedCount > 0 ? (stmtMinHeight.get().m ?? null) : null;
  res.json({
    tip_height:        tipState.height,
    hashrate_gps:      tipState.hashrate_gps,
    difficulty:        tipState.difficulty,
    peer_count:        tipState.peer_count,
    node_version:      tipState.node_version,
    stalled:           tipState.stalled,
    cached_blocks:     cachedCount,
    min_cached_height: minCachedH,
    node_mode:         tipState.node_mode,
    pool_size:         tipState.pool_size,
    stem_pool_size:    tipState.stem_pool_size,
    price_usd:         latestPrice?.price_usd      ?? null,
    price_btc:         latestPrice?.price_btc      ?? null,
    change_24h_pct:    latestPrice?.change_24h_pct ?? null,
    volume_usdt:       latestPrice?.volume_usdt    ?? null,
    volume_btc:        latestPrice?.volume_btc     ?? null,
    db_size_bytes:     (() => { try { return fs.statSync(config.db_path).size; } catch { return null; } })(),
    chain_size_bytes:  getChainSize(),
    network:           config.network,
  });
});

app.get('/api/blocks', (req, res) => {
  const limit  = Math.min(100, Math.max(1, parseInt(req.query.limit)  || 20));
  const offset = Math.max(0,              parseInt(req.query.offset) || 0);
  res.json(stmtListBlocks.all(limit, offset));
});

function findBlock(ref) {
  if (!ref) return null;
  if (/^\d+$/.test(ref)) {
    return stmtGetByHeight.get(parseInt(ref, 10));
  }
  if (/^[0-9a-fA-F]{8,}$/.test(ref)) {
    return stmtGetByHash.get(ref);
  }
  return null;
}

async function fetchBlockLive(ref) {
  if (!ref) return null;
  try {
    if (/^\d+$/.test(ref)) {
      return await foreignApi('get_block', [parseInt(ref, 10), null, null]);
    }
    return await foreignApi('get_block', [null, ref, null]);
  } catch {
    return null;
  }
}

app.get('/api/block/:ref', async (req, res) => {
  const ref = req.params.ref;
  if (!/^\d+$/.test(ref) && !/^[0-9a-fA-F]{8,}$/.test(ref)) {
    return res.status(400).json({ error: 'Invalid search query' });
  }
  const row = findBlock(ref);

  if (row?.raw_json) {
    // Cached path — fast DB lookup
    try {
      const block  = JSON.parse(row.raw_json);
      const height = block.header?.height;
      if (height > 1) {
        const prevRow = db.prepare('SELECT timestamp FROM blocks WHERE height = ?').get(height - 1);
        if (prevRow) block._prev_timestamp = prevRow.timestamp;
      }
      return res.json(block);
    } catch { return res.status(500).json({ error: 'Corrupt block data' }); }
  }

  // Not cached — fetch live from archive node (no DB insert, keeps SQLite small)
  if (tipState.node_mode === 'archive') {
    const block = await fetchBlockLive(ref);
    if (block) return res.json(block);
  }

  res.status(404).json({ error: 'Block not found', hint: 'cache_miss' });
});

// ── Kernel & output lookup ─────────────────────────────────────────────────────
// get_kernel and get_outputs both live on the Foreign API and both work on a
// PRUNED node (no archive gate needed): the kernel MMR is fully retained (any
// excess resolves for all heights) and get_outputs answers from the live UTXO
// set. A spent + pruned output can no longer be located — surfaced as "not found".
// In-memory TTL caches (kept out of SQLite to keep the DB block-only): kernels are
// immutable → long TTL; output spent-status is mutable → short TTL.

const kernelCache = new Map(); // excess → { data, at }
const outputCache = new Map(); // commit → { data, at }
const ENTITY_CACHE_MAX = 500;
function entityCacheGet(map, key, ttl) {
  const e = map.get(key);
  if (!e) return undefined;
  if (Date.now() - e.at >= ttl) { map.delete(key); return undefined; }
  map.delete(key); map.set(key, e); // refresh recency
  return e.data;
}
function entityCacheSet(map, key, data) {
  map.set(key, { data, at: Date.now() });
  while (map.size > ENTITY_CACHE_MAX) map.delete(map.keys().next().value);
}

// Kernel excess and output commitment are both 33-byte compressed points → 66 hex.
function isCommitLike(s) { return /^[0-9a-fA-F]{64,66}$/.test(s); }

// Cheap header read to attach the containing block's hash + timestamp so the
// detail page can link back to the block (get_header works at any height on a
// pruned node). Prefers the local blocks table when the height is cached.
async function attachBlockRef(obj, height) {
  if (height == null) return obj;
  try {
    const cached = db.prepare('SELECT hash, timestamp FROM blocks WHERE height = ?').get(height);
    if (cached) { obj._block_hash = cached.hash; obj._timestamp = cached.timestamp; return obj; }
  } catch {}
  try {
    const hdr = await foreignApi('get_header', [height, null, null]);
    if (hdr) {
      obj._block_hash = hdr.hash;
      obj._timestamp  = Math.floor(new Date(hdr.timestamp).getTime() / 1000);
    }
  } catch {}
  return obj;
}

async function getKernel(excess) {
  const ttl = config.entity_cache_ms || 300000;
  const hit = entityCacheGet(kernelCache, excess, ttl);
  if (hit) return hit;
  const located = await foreignApi('get_kernel', [excess, null, null]); // Ok(None) → null
  if (!located || located.height == null) return null;
  await attachBlockRef(located, located.height);
  entityCacheSet(kernelCache, excess, located);
  return located;
}

async function getOutput(commit) {
  const ttl = config.output_cache_ms || 60000;
  const hit = entityCacheGet(outputCache, commit, ttl);
  if (hit) return hit;
  const arr = await foreignApi('get_outputs', [[commit], null, null, true, false]);
  const out = Array.isArray(arr) && arr.length ? arr[0] : null;
  if (!out) return null;
  if (out.block_height != null) await attachBlockRef(out, out.block_height);
  entityCacheSet(outputCache, commit, out);
  return out;
}

app.get('/api/kernel/:excess', async (req, res) => {
  const ex = req.params.excess;
  if (!isCommitLike(ex)) return res.status(400).json({ error: 'Invalid kernel excess' });
  try {
    const located = await getKernel(ex);
    if (!located) return res.status(404).json({ error: 'Kernel not found', hint: tipState.node_mode });
    const out = Object.assign({}, located); // keep live confirmations off the cached object
    if (tipState.height) out._confirmations = tipState.height - located.height + 1;
    res.setHeader('Cache-Control', 'public, max-age=30');
    return res.json(out);
  } catch (e) { return res.status(502).json({ error: 'node unreachable' }); }
});

app.get('/api/output/:commit', async (req, res) => {
  const c = req.params.commit;
  if (!isCommitLike(c)) return res.status(400).json({ error: 'Invalid output commitment' });
  try {
    const output = await getOutput(c);
    if (!output) return res.status(404).json({ error: 'Output not found', hint: tipState.node_mode });
    const out = Object.assign({}, output);
    if (tipState.height && out.block_height != null) out._confirmations = tipState.height - out.block_height + 1;
    res.setHeader('Cache-Control', 'public, max-age=15');
    return res.json(out);
  } catch (e) { return res.status(502).json({ error: 'node unreachable' }); }
});


app.get('/api/history', (req, res) => {
  const GENESIS_TS = 1547520000; // 2019-01-15 UTC
  const now        = Math.floor(Date.now() / 1000);
  let since;
  const daysParam = req.query.days;
  if (daysParam === '0' || daysParam === 'all') {
    since = GENESIS_TS;
  } else {
    const days = Math.min(5000, Math.max(1, parseInt(daysParam) || 7));
    since = now - days * 86400;
  }
  const spanDays = (now - since) / 86400;
  // Longer ranges change slowly — cache aggressively
  const maxAge = spanDays <= 1 ? 60 : spanDays <= 7 ? 300 : 3600;
  res.setHeader('Cache-Control', `public, max-age=${maxAge}`);

  // Fine-grained recent ranges (≤7d) come from the per-block table, which lazy mode
  // keeps populated for the recent window. Longer ranges come from the compact daily
  // rollup — no per-block crawl needed, and it covers all days the rollup has built.
  if (spanDays <= 7) {
    const step   = 3600; // 1h
    const points = [];
    for (let t = since; t <= now; t += step) {
      const row = stmtHistory.get(t - step / 2, t + step / 2, t);
      if (row) {
        points.push({
          height:       row.height,
          timestamp:    row.timestamp,
          difficulty:   row.difficulty,
          hashrate_gps: Math.round(row.difficulty * 42 / 60 / 16384 * 100) / 100,
          tx_count:     row.tx_count  || 0,
          fee_total:    row.fee_total || 0,
        });
      }
    }
    return res.json({ ok: true, rows: points, source: 'blocks' });
  }

  // Long range → daily rollup (one row per UTC day in range). Downsample only if a
  // very long span would return an unwieldy number of points.
  let daily = stmtDailyRange.all(since);
  const MAX_POINTS = 800;
  if (daily.length > MAX_POINTS) {
    const stride = Math.ceil(daily.length / MAX_POINTS);
    daily = daily.filter((_, i) => i % stride === 0 || i === daily.length - 1);
  }
  const rows = daily.map(r => ({
    height:       r.last_height,
    timestamp:    r.ts,
    difficulty:   r.difficulty,
    hashrate_gps: r.hashrate_gps,
    tx_count:     r.tx_count  || 0,
    fee_total:    r.fee_total || 0,
  }));
  res.json({ ok: true, rows, source: 'daily' });
});


app.get('/api/price', (_req, res) => {
  if (!latestPrice) {
    return res.status(503).json({ error: 'Price data not yet collected', network: config.network });
  }
  res.json({ ...latestPrice, network: config.network });
});

app.get('/api/peers', async (_req, res) => {
  try {
    const raw = await ownerApi('get_connected_peers', []);
    const peers = Array.isArray(raw) ? raw : [];
    res.json(peers.map(p => ({ addr: p.addr, user_agent: p.user_agent, direction: p.direction })));
  } catch {
    res.json([]);
  }
});

// ── SSE live push ────────────────────────────────────────────────────────────

app.get('/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// ── GA4 analytics route (must be before express.static) ─────────────────────

app.get('/js/analytics.js', (_req, res) => {
  res.setHeader('Content-Type', 'application/javascript');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  // Same rule on both networks; the format check keeps a hand-edited config from
  // breaking out of the JS string literal below.
  const raw = String(config.ga4_measurement_id || '').trim();
  const id = /^G-[A-Z0-9]+$/.test(raw) ? raw : '';
  if (!id) return res.send('/* GrinScan analytics disabled */');
  res.send(`(function(){
  var id='${id}';
  var s=document.createElement('script');
  s.async=true;
  s.src='https://www.googletagmanager.com/gtag/js?id='+id;
  document.head.appendChild(s);
  window.dataLayer=window.dataLayer||[];
  function gtag(){dataLayer.push(arguments);}
  window.gtag=gtag;
  gtag('js',new Date());
  gtag('config',id);
})();`);
});

// ── HTML pages with injected window globals + SEO ─────────────────────────────

const webDir    = config.web_dir;
const baseUrl   = process.env.GRINSCAN_BASE_URL || '';
const blocksCache = config.blocks_cache || 500;

const _net      = config.network;
const _isMain   = _net === 'mainnet';
const _netLabel = _isMain ? 'Mainnet' : 'Testnet';

const _pageMeta = {
  index: {
    title: `GrinScan — Grin ${_netLabel} Block Explorer`,
    desc:  _isMain
      ? 'GrinScan: real-time Grin mainnet block explorer. Track blocks, hashrate, difficulty, supply, and price.'
      : 'GrinScan: lightweight Grin testnet block explorer. Explore testnet blocks and live network stats.',
  },
  block: {
    title: `Block — GrinScan ${_netLabel}`,
    desc:  `Grin ${_netLabel} block details: hash, timestamp, difficulty, kernels, and outputs.`,
  },
  kernel: {
    title: `Kernel — GrinScan ${_netLabel}`,
    desc:  `Look up a Grin ${_netLabel} transaction kernel by excess: block height, features, fee, and confirmations. The kernel excess is Grin's payment proof — a transaction-ID equivalent revealing no amount or address.`,
  },
  output: {
    title: `Output — GrinScan ${_netLabel}`,
    desc:  `Look up a Grin ${_netLabel} output by commitment: type, spent/unspent status, block height, and confirmations on the MimbleWimble blockchain.`,
  },
  info: {
    title: `Info — GrinScan ${_netLabel}`,
    desc:  `Grin ${_netLabel} network info: emission schedule, live stats, hashrate charts, peer list, and API reference.`,
  },
  api: {
    title: `API — GrinScan ${_netLabel}`,
    desc:  `GrinScan public REST API for the Grin ${_netLabel} block explorer. CORS-enabled, no auth required.`,
  },
};

function injectGlobals(html, pageKey) {
  const meta    = _pageMeta[pageKey] || _pageMeta.index;
  const canon   = baseUrl ? `\n<link rel="canonical" href="${baseUrl}${pageKey === 'index' ? '/' : '/' + pageKey + '.html'}">` : '';
  const ogImage = baseUrl ? `\n<meta property="og:image" content="${baseUrl}/grin-logo.svg">` : '';
  const jsonLd  = pageKey === 'index'
    ? `\n<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"GrinScan ${_netLabel} Block Explorer","url":"${baseUrl || ''}"}</script>`
    : '';

  const seoBlock = `<title>${meta.title}</title>
<meta name="description" content="${meta.desc}">
<meta property="og:title" content="${meta.title}">
<meta property="og:description" content="${meta.desc}">${canon}${ogImage}${jsonLd}`;

  const siblingUrl = config.sibling_url || '';
  const globals = `<script>
window.GRINSCAN_NETWORK='${config.network}';
window.GRINSCAN_VERSION='${VERSION}';
window.GRINSCAN_BASE_URL='${baseUrl}';
window.GRINSCAN_SIBLING_URL=${JSON.stringify(siblingUrl)};
window.GRINSCAN_BLOCKS_CACHE=${blocksCache};
window.GRINSCAN_BANNERS=${JSON.stringify(readBanners())};
</script>`;

  // Strip static title + description from the HTML file, then inject server-side versions
  let out = html
    .replace(/<title>[^<]*<\/title>/, '')
    .replace(/<meta\s+name="description"[^>]*>/i, '');
  out = out.replace('<head>', '<head>\n' + seoBlock + '\n' + globals);

  // Patch network-dependent static values so the page is correct before any JS runs.
  // Without this, every page starts with hardcoded testnet favicon/badge/theme and relies
  // on JS to fix it — causing a flash of testnet design (or full testnet if JS fails).
  const favIcon      = _isMain ? '/favicon-mainnet.svg' : '/favicon-testnet.svg';
  const badgeClass   = _isMain ? 'mainnet' : 'testnet';
  const badgeText    = _isMain ? 'MAINNET' : 'TESTNET';
  const defaultTheme = _isMain ? '/css/themes/neon.css' : '/css/themes/matrix.css';
  out = out
    .replace(/href="\/favicon-testnet\.svg"/g,          `href="${favIcon}"`)
    .replace(/class="gs-network-badge testnet">TESTNET/, `class="gs-network-badge ${badgeClass}">${badgeText}`)
    .replace(/href="\/css\/themes\/dark\.css"/,          `href="${defaultTheme}"`);

  return out;
}

['index.html', 'block.html', 'kernel.html', 'output.html', 'info.html', 'api.html'].forEach(page => {
  const route   = page === 'index.html' ? '/' : '/' + page;
  const pageKey = page.replace('.html', '');
  app.get(route, (_req, res) => {
    try {
      const html = fs.readFileSync(path.join(webDir, page), 'utf8');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(injectGlobals(html, pageKey));
    } catch {
      res.status(404).send('Not found');
    }
  });
});

// ── Static files ─────────────────────────────────────────────────────────────

app.use(express.static(webDir));

// ── Start ────────────────────────────────────────────────────────────────────

app.listen(config.port, '127.0.0.1', async () => {
  log(`GrinScan v${VERSION} [${config.network}] listening on 127.0.0.1:${config.port}`);
  log(`Config: ${configPath} | DB: ${config.db_path}`);

  // Initial tip + backfill
  try {
    const status    = await ownerApi('get_status', []);
    const tip       = status.tip;
    const tipHeight = tip?.height;
    if (tipHeight == null) throw new Error(`get_status returned no tip height — response: ${JSON.stringify(status).slice(0, 200)}`);
    tipState.height = tipHeight;
    tipState.hash   = tip.last_block_h;
    await startupBackfill(tipHeight);
    // Deep historical backfill is OPT-IN (config.backfill_history, default false).
    // Lazy mode (the default) mirrors aglkm/grin-explorer: we do NOT bulk-import the
    // chain. Old blocks are served live from an archive node on cache-miss (see
    // /api/block), and the blocks table fills FORWARD from the poller (blocks are
    // never pruned), so charts accrue over time. This avoids the genesis-crawl
    // resource storm — critical on low-tip testnet, where tip − history_days*1440
    // clamps to 0 and the old eager path crawled the entire chain.
    if (config.backfill_history) {
      historicalBackfill(tipHeight).catch(e => log(`[WARN] History backfill: ${e.message}`));
    } else {
      log('History backfill: disabled (lazy mode) — old blocks served live on demand. Set "backfill_history": true to pre-warm.');
    }
    // Build/refresh the compact daily rollup from whatever blocks we have.
    rollupDailyStats();
  } catch (e) {
    log(`[WARN] Initial tip fetch failed: ${e.message}`);
  }

  // Detect archive vs pruned by probing block #1 on the Foreign API
  detectNodeMode().catch(() => {});

  // First price collection (no wait)
  pollPrice().catch(e => log(`[WARN] Initial price fetch: ${e.message}`));

  // Regular poll loops
  setInterval(() => pollBlocks().catch(e => log(`[WARN] pollBlocks: ${e.message}`)),
    config.poll_interval_ms);
  setInterval(() => pollPrice().catch(e => log(`[WARN] pollPrice: ${e.message}`)),
    10 * 60 * 1000);

  // Immediate first poll
  pollBlocks().catch(() => {});
});
