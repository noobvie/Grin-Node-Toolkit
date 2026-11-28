const { getDb } = require('./db');
const { getHorizon } = require('./ledger-rollup');
const { C32_GRAPH_WEIGHT } = require('./stratum-protocol');

class HashrateTracker {
  constructor(config, minerManager) {
    this.config = config;
    this.db = getDb();
    this.minerManager = minerManager;
    this.samplingInterval = 60000;
    this.isRunning = false;
    // hours|maxPoints → { at, series }. See getPoolHistory().
    this._poolHistoryCache = new Map();
  }

  // One sampling interval: recordHashrates() writes at most once per minute, so a shorter TTL
  // would re-run the query for byte-identical output.
  static POOL_HISTORY_TTL_MS = 60000;
  static POOL_HISTORY_CACHE_MAX = 64;

  start() {
    if (this.isRunning) return;

    this.isRunning = true;
    console.log(`[${new Date().toISOString()}] Hashrate tracker started`);

    this.trackingLoop();
  }

  async trackingLoop() {
    while (this.isRunning) {
      try {
        await this.recordHashrates();
        // Cheap + idempotent: only writes when a fresh completed hour exists (no-op otherwise).
        await this.rollupCompletedHours();
        // Same contract, one row per miner per completed UTC day. Audit §J12-1.
        this.rollupMinerDays();
      } catch (err) {
        console.error(`[ERROR] Hashrate tracking error: ${err.message}`);
      }

      await this.sleep(this.samplingInterval);
    }
  }

  // Cuckatoo32 hashrate: GPS = Σ(share difficulty) × 42 / window_seconds / 16384
  // (matches CLAUDE.md and /api/pool/stats/regions). Derived from the SHARES table — real
  // accepted work — NOT from a static per-session difficulty. The divisor is the SAME constant
  // each share is credited with (job target × C32_GRAPH_WEIGHT, stratum-protocol.js), which is
  // what makes this collapse to shares × target × 42 / window; a different number in either
  // place is a hashrate off by their ratio.
  static CYCLE_LENGTH = 42;
  static SOLUTION_RATE = C32_GRAPH_WEIGHT;
  static HOUR = 3600;

  // Snapshot each active miner's hashrate over the last sampling window into hashrate_history
  // (time-series for charts). Computed from shares actually accepted in the window.
  recordHashrates() {
    try {
      const windowSeconds = this.samplingInterval / 1000;
      const nowS = Math.floor(Date.now() / 1000);
      const cutoff = nowS - windowSeconds;

      // ⚠ The upper bound is load-bearing (scripts/test-shares-plans.js): `created_at > ?` alone
      // plans as a full SCAN of idx_share_address_created — walking the address-leading index
      // saves the GROUP BY sort — i.e. the whole retained table every minute on the DB the
      // stratum server shares. Two-sided, it SEARCHes idx_share_created for the minute only.
      const rows = this.db.prepare(`
        SELECT grin_address, COALESCE(SUM(difficulty), 0) AS sumdiff
        FROM shares WHERE created_at > ? AND created_at <= ? GROUP BY grin_address
      `).all(cutoff, nowS);

      const stmt = this.db.prepare(`
        INSERT INTO hashrate_history (grin_address, hashrate_gps, window_seconds)
        VALUES (?, ?, ?)
      `);
      const tx = this.db.transaction(() => {
        for (const r of rows) {
          const gps = (r.sumdiff * HashrateTracker.CYCLE_LENGTH) /
                      (windowSeconds * HashrateTracker.SOLUTION_RATE);
          stmt.run(r.grin_address, gps, windowSeconds);
        }
      });
      tx();

      return rows.length;
    } catch (err) {
      console.error(`Error recording hashrates: ${err.message}`);
      return 0;
    }
  }

  calculateHashrate(difficulty, windowSeconds = 60) {
    if (difficulty <= 0 || windowSeconds <= 0) return 0;
    return (difficulty * HashrateTracker.CYCLE_LENGTH) / (windowSeconds * HashrateTracker.SOLUTION_RATE);
  }

  // Pool-wide GPS over a window — computed directly from shares (not by summing the per-sample
  // history rows, which would multiply by the number of samples in the window).
  getPoolHashrate(windowMinutes = 1) {
    try {
      const windowSeconds = windowMinutes * 60;
      const cutoffTime = Math.floor(Date.now() / 1000) - windowSeconds;

      const row = this.db.prepare(`
        SELECT COALESCE(SUM(difficulty), 0) AS sumdiff FROM shares WHERE created_at > ?
      `).get(cutoffTime);

      return (row.sumdiff * HashrateTracker.CYCLE_LENGTH) / (windowSeconds * HashrateTracker.SOLUTION_RATE);
    } catch (err) {
      console.error(`Error calculating pool hashrate: ${err.message}`);
      return 0;
    }
  }

  // Per-miner average GPS over a window, derived from that miner's accepted shares. Shape
  // ({ avg_hashrate, max_hashrate }) is preserved for existing callers; max == avg here since
  // it's a single window aggregate.
  getMinerHashrate(minerAddress, windowMinutes = 1) {
    try {
      const windowSeconds = windowMinutes * 60;
      const cutoffTime = Math.floor(Date.now() / 1000) - windowSeconds;

      const row = this.db.prepare(`
        SELECT COALESCE(SUM(difficulty), 0) AS sumdiff
        FROM shares WHERE grin_address = ? AND created_at > ?
      `).get(minerAddress, cutoffTime);

      const gps = (row.sumdiff * HashrateTracker.CYCLE_LENGTH) / (windowSeconds * HashrateTracker.SOLUTION_RATE);
      return { avg_hashrate: gps, max_hashrate: gps };
    } catch (err) {
      console.error(`Error calculating miner hashrate: ${err.message}`);
      return { avg_hashrate: 0, max_hashrate: 0 };
    }
  }

  // Besides the ranking figure, each row carries the leaderboard's context columns (P-04 on
  // miners-stats.html): share of the pool's work in the window, accepted share count, distinct
  // rigs (a NULL worker_name counts as one rig, not zero — a rig that sent no name still mined),
  // the last accepted share, and — for windows longer than an hour — the same miner's last-hour
  // rate, so the page can show a trend. Rig COUNTS only; worker names never leave this method.
  //
  // No LIMIT in the SQL: SQLite has to build every group before it can ORDER BY the sum anyway,
  // and the pool total for share_pct needs all of them. One row per active miner (≤ ~1000).
  //
  // TTL-cached like getTopAvgHashrate: the answer is the same for every caller, the page polls it
  // every 60 s per open tab, and a 24 h window is the largest shares read any public route makes.
  static TOP_MINERS_TTL_MS = 60000;
  static TOP_MINERS_CACHE_MAX = 16;

  getTopMiners(limit = 10, windowMinutes = 1) {
    const key = `${limit}|${windowMinutes}`;
    const now = Date.now();
    if (!this._topMinersCache) this._topMinersCache = new Map();
    const hit = this._topMinersCache.get(key);
    if (hit && now - hit.at < HashrateTracker.TOP_MINERS_TTL_MS) return hit.rows;

    try {
      const windowSeconds = windowMinutes * 60;
      const nowS = Math.floor(now / 1000);
      const cutoffTime = nowS - windowSeconds;
      const factor = HashrateTracker.CYCLE_LENGTH / (windowSeconds * HashrateTracker.SOLUTION_RATE);

      // Upper bound load-bearing, as in recordHashrates: one-sided, this was a full SCAN.
      const groups = this.db.prepare(`
        SELECT grin_address, COALESCE(SUM(difficulty), 0) AS sumdiff,
               COUNT(*) AS share_count,
               COUNT(DISTINCT COALESCE(worker_name, '')) AS rig_count,
               MAX(created_at) AS last_share_at
        FROM shares WHERE created_at > ? AND created_at <= ?
        GROUP BY grin_address
        ORDER BY sumdiff DESC
      `).all(cutoffTime, nowS);
      const poolSum = groups.reduce((s, r) => s + (r.sumdiff || 0), 0);
      const top = groups.slice(0, limit);

      // Last-hour rate for the trend column. Same two-sided shape, one hour of rows.
      let lastHour = null;
      if (windowMinutes > 60 && top.length) {
        const hourS = 3600;
        const hourFactor = HashrateTracker.CYCLE_LENGTH / (hourS * HashrateTracker.SOLUTION_RATE);
        lastHour = new Map();
        for (const r of this.db.prepare(`
          SELECT grin_address, COALESCE(SUM(difficulty), 0) AS sumdiff
          FROM shares WHERE created_at > ? AND created_at <= ?
          GROUP BY grin_address
        `).all(nowS - hourS, nowS)) lastHour.set(r.grin_address, r.sumdiff * hourFactor);
      }

      const rows = top.map(r => ({
        grin_address: r.grin_address,
        avg_hashrate: r.sumdiff * factor,
        max_hashrate: r.sumdiff * factor,
        share_pct: poolSum > 0 ? (r.sumdiff / poolSum) * 100 : 0,
        share_count: r.share_count,
        rig_count: r.rig_count,
        last_share_at: r.last_share_at,
        hashrate_1h: lastHour ? (lastHour.get(r.grin_address) || 0) : null
      }));

      if (this._topMinersCache.size >= HashrateTracker.TOP_MINERS_CACHE_MAX) {
        this._topMinersCache.delete(this._topMinersCache.keys().next().value);
      }
      this._topMinersCache.set(key, { at: now, rows });
      return rows;
    } catch (err) {
      console.error(`Error fetching top miners: ${err.message}`);
      // Never cache a failure; serve the last good answer if there is one.
      return hit ? hit.rows : [];
    }
  }

  // Top miners by AVERAGE hashrate over a multi-day window, from the persistent hashrate_history
  // samples (retained database.hashrate_keep_days, default 100) — unlike getTopMiners (a short live
  // snapshot off the shares table, pruned after ~1 day on mainnet). Each sample covers window_seconds of mining at hashrate_gps, so
  // SUM(gps × window_seconds) / totalWindowSeconds is the time-weighted average GPS across the
  // whole window (gaps count as zero), rewarding sustained mining rather than a peak burst.
  // ── §J12-1 ────────────────────────────────────────────────────────────────────────────────
  // Aggregating the RAW hashrate_history table directly is the trap:
  //
  //     WHERE recorded_at > ? GROUP BY grin_address
  //
  // which plans as `SCAN hashrate_history USING INDEX idx_hashrate_address | USE TEMP B-TREE`.
  // The range predicate is on the SECOND column of that index, so it cannot seek — and the
  // consequence is the part that made this a High: **the ?days parameter never entered the
  // plan.** ?days=1 cost exactly what ?days=90 cost, i.e. the whole 100-day table (144 M rows
  // at the 1000-miner target of memory project_pool_db_capacity). node:sqlite is synchronous
  // and the stratum server shares this process, so an anonymous GET loop at the rate limit
  // was share intake stopped — and §J6 established that stopped share intake is a lost block.
  //
  // Two changes, both needed and neither sufficient alone:
  //   (1) COMPOSITE READ. Completed UTC days come from miner_hashrate_daily (~100 k rows at
  //       1000 miners × 100 days, covering-index range seek); only the CURRENT partial day is
  //       read raw. The raw tail is bounded by ONE day whatever ?days says — that is the
  //       property that was missing, not raw speed.
  //   (2) TTL CACHE, like getPoolHistory's. The answer is identical for every caller and only
  //       changes once per samplingInterval, so N visitors cost one query per TTL rather than
  //       one query each. This is what actually closes the amplification.
  //
  // Residual, stated rather than hidden: at 1000 miners the one-day raw tail is still ~1.4 M
  // rows, so a cache miss is order-of-a-second. That is 100× better and bounded, but the
  // durable fix for it is the per-miner HOURLY rollup already tracked as item 2 of memory
  // project_pool_db_capacity. Do not "simplify" this back into a single raw query.
  static TOP_AVG_TTL_MS = 60000;
  static TOP_AVG_CACHE_MAX = 32;

  getTopAvgHashrate(days = 30, limit = 500) {
    const key = `${days}|${limit}`;
    const now = Date.now();
    if (!this._topAvgCache) this._topAvgCache = new Map();
    const hit = this._topAvgCache.get(key);
    if (hit && now - hit.at < HashrateTracker.TOP_AVG_TTL_MS) return hit.rows;

    try {
      const DAY = 86400;
      const windowSeconds = days * DAY;
      const nowS = Math.floor(now / 1000);
      const cutoffTime = nowS - windowSeconds;
      const todayStart = Math.floor(nowS / DAY) * DAY;
      // The window is the SAME rolling `now − days` window the raw query used, so the published
      // numbers do not change. It is served in up to three pieces:
      //
      //   [cutoffTime, firstFullDay)   raw — the partial FIRST day the cutoff lands inside
      //   [firstFullDay, todayStart)   rollup — whole completed UTC days, the bulk of the window
      //   [todayStart, now]            raw — the partial CURRENT day
      //
      // Dropping the first piece and calling the window "whole days only" was tried and is
      // WRONG: at days=1 the cutoff lands inside yesterday, so the answer came out ~5× low
      // while still dividing by a full day. Each raw piece is bounded by ONE day whatever
      // ?days says — that bound, not raw speed, is what this rewrite is for.
      const firstFullDay = Math.ceil(cutoffTime / DAY) * DAY;

      // gps_seconds is already SUM(hashrate_gps * window_seconds) per day, so the pieces sum
      // directly — no re-derivation, and no overlap: the rollup only ever covers whole days
      // strictly below todayStart (see rollupMinerDays), and the two raw ranges are disjoint
      // from it and from each other.
      // Per address: window total + per-UTC-day totals (for the P-06 sparkline, active days and
      // peak day). Every piece is read per (address, day), so the daily split is exact.
      const totals = new Map();
      const perDay = new Map();
      const add = (addr, day, v) => {
        if (!v) return;
        totals.set(addr, (totals.get(addr) || 0) + v);
        let m = perDay.get(addr);
        if (!m) perDay.set(addr, (m = new Map()));
        m.set(day, (m.get(day) || 0) + v);
      };

      // ⚠ Both bounds on every raw read are load-bearing and must not be "simplified" away.
      // With a ONE-SIDED `recorded_at >= ?` SQLite still picks `SCAN hashrate_history USING
      // INDEX idx_hashrate_address` — it prefers reading in grin_address order to avoid the
      // temp b-tree, and an open-ended range gives the planner no reason to prefer the time
      // index. The upper bound flips it to `SEARCH … USING idx_hashrate_time
      // (recorded_at>? AND recorded_at<?)`, which is the whole point. Both plans verified with
      // EXPLAIN QUERY PLAN against the real schema, and both pinned in test-rate-limits.js.
      // Each raw piece lies inside ONE UTC day (piece 1 below firstFullDay, piece 3 from
      // todayStart), so the day is a constant per call — no GROUP BY on a computed column, and
      // the plan stays the pinned SEARCH on idx_hashrate_time.
      const rawStmt = this.db.prepare(`
        SELECT grin_address, COALESCE(SUM(hashrate_gps * window_seconds), 0) AS s
        FROM hashrate_history
        WHERE recorded_at > ? AND recorded_at < ?
        GROUP BY grin_address`);
      const rawRange = (from, to) => {
        if (!(to > from)) return;
        const day = Math.floor((from + 1) / DAY) * DAY;
        for (const r of rawStmt.all(from, to)) add(r.grin_address, day, r.s);
      };

      // Piece 1 — the partial first day. `> cutoffTime` (not >=) mirrors the original query's
      // strict comparison exactly, so a sample landing on the boundary is counted the same way.
      rawRange(cutoffTime, Math.min(firstFullDay, todayStart + DAY));

      // Piece 2 — whole completed days from the rollup.
      if (firstFullDay < todayStart) {
        // One row per (day, address) already — no GROUP BY needed, still a covering seek.
        for (const r of this.db.prepare(`
          SELECT day, grin_address, gps_seconds AS s
          FROM miner_hashrate_daily
          WHERE day >= ? AND day < ?
        `).all(firstFullDay, todayStart)) add(r.grin_address, r.day, r.s);
      }

      // Piece 3 — the current partial day. Skipped when piece 1 already covered it (a small
      // ?days whose cutoff falls inside today), which is what `firstFullDay > todayStart` means.
      if (firstFullDay <= todayStart) {
        rawRange(Math.max(todayStart - 1, cutoffTime), todayStart + DAY);
      }

      // The UTC day buckets the window touches, oldest first, and how many seconds of each lie
      // inside it. Usually days+1 buckets: a partial first day, the whole days, a partial today.
      // A bucket's daily average divides by its COVERED seconds, so the two partial ends are not
      // drawn artificially low; peak_day_gps only considers fully covered days, so a busy first
      // hour after midnight can never read as the best day of the month.
      const buckets = [];
      for (let b = Math.floor(cutoffTime / DAY) * DAY; b <= todayStart; b += DAY) {
        const covered = Math.min(b + DAY, nowS) - Math.max(b, cutoffTime);
        if (covered > 0) buckets.push({ day: b, covered });
      }
      let poolTotal = 0;
      for (const s of totals.values()) poolTotal += s;
      const sig = (v) => Number(v.toPrecision(4));

      const rows = [...totals.entries()]
        .map(([grin_address, s]) => ({
          grin_address,
          avg_hashrate_gps: parseFloat((s / windowSeconds).toFixed(6)),
          _s: s
        }))
        .filter(r => r.avg_hashrate_gps > 0)
        .sort((a, b) => b.avg_hashrate_gps - a.avg_hashrate_gps)
        .slice(0, limit)
        .map(({ grin_address, avg_hashrate_gps, _s }) => {
          const m = perDay.get(grin_address) || new Map();
          let active = 0, peak = null;
          const daily = buckets.map(({ day, covered }) => {
            const v = m.get(day) || 0;
            if (v > 0) active++;
            const gps = v / covered;
            if (covered === DAY && (peak === null || gps > peak)) peak = gps;
            return sig(gps);
          });
          return {
            grin_address,
            avg_hashrate_gps,
            share_pct: poolTotal > 0 ? parseFloat(((_s / poolTotal) * 100).toFixed(3)) : 0,
            peak_day_gps: peak === null ? null : parseFloat(peak.toFixed(6)),
            days_active: active,
            daily_gps: daily     // oldest → today; length = the UTC days the window touches
          };
        });

      // `days` and `limit` are clamped at the route, so the key space is bounded — but never
      // trust a caller's clamp to bound server memory (getPoolHistory's rule).
      if (this._topAvgCache.size >= HashrateTracker.TOP_AVG_CACHE_MAX) {
        this._topAvgCache.delete(this._topAvgCache.keys().next().value);
      }
      this._topAvgCache.set(key, { at: now, rows });
      return rows;
    } catch (err) {
      console.error(`Error fetching top avg hashrate: ${err.message}`);
      // Do NOT cache a failure — a transient DB error would otherwise pin an empty leaderboard
      // for a full TTL. Serve the last good answer if we still hold one.
      return hit ? hit.rows : [];
    }
  }

  // Roll every COMPLETED UTC day of hashrate_history into one row per miner per day.
  // Same contract as rollupCompletedHours: idempotent upsert, bounded catch-up, no backfill
  // beyond the bound, a no-op on every call that finds no new completed day (which is all but
  // one call a day). Synchronous — it is small, and it must not interleave with recordHashrates.
  //
  // Deliberately NOT keep-forever: lib/retention.js prunes it on the same horizon as the raw
  // table, because this is per-address activity and a summary must never outlive its source.
  rollupMinerDays() {
    try {
      const DAY = 86400;
      const todayStart = Math.floor(Date.now() / 1000 / DAY) * DAY;

      // An explicit horizon marker, NOT `MAX(day)` — the same pattern lib/ledger-rollup.js
      // uses, and for the same reason. A day on which no miner produced a sample writes no
      // row, so a MAX(day)-derived cursor would stick on the last busy day and re-walk every
      // quiet day since, on every call, forever. The marker advances whether or not the day
      // was busy.
      const start = this._minerDayHorizon();
      // No fully-completed day to roll up yet. This is the branch taken on all but one call a
      // day, and it must return BEFORE the horizon write below — otherwise the no-op case
      // would still put a row through the DB every minute for no reason.
      if (start >= todayStart) return 0;

      // Re-derives the day from scratch, so re-running a bucket is safe and self-healing.
      const src = this.db.prepare(`
        SELECT grin_address,
               COALESCE(SUM(hashrate_gps * window_seconds), 0) AS gps_seconds,
               COUNT(*) AS n
        FROM hashrate_history
        WHERE recorded_at >= ? AND recorded_at < ?
        GROUP BY grin_address`);
      const upsert = this.db.prepare(`
        INSERT INTO miner_hashrate_daily (day, grin_address, gps_seconds, sample_count, updated_at)
        VALUES (@day, @addr, @gps, @n, unixepoch())
        ON CONFLICT(day, grin_address) DO UPDATE SET
          gps_seconds  = excluded.gps_seconds,
          sample_count = excluded.sample_count,
          updated_at   = unixepoch()`);

      let wrote = 0;
      const tx = this.db.transaction(() => {
        for (let d = start; d < todayStart; d += DAY) {
          for (const r of src.all(d, d + DAY)) {
            upsert.run({ day: d, addr: r.grin_address, gps: r.gps_seconds, n: r.n });
            wrote++;
          }
        }
        // Horizon advances inside the SAME transaction as the writes it describes: a crash
        // between the two would otherwise either skip a day permanently or re-do it. The
        // upsert is idempotent, so re-doing is harmless and skipping is not — but neither
        // happens if they commit together.
        this._setMinerDayHorizon(todayStart);
      });
      tx();
      if (wrote) this._topAvgCache = new Map();   // the rollup just changed the answer
      return wrote;
    } catch (err) {
      console.error(`Error rolling up miner hashrate days: ${err.message}`);
      return 0;
    }
  }

  // Horizon marker for rollupMinerDays: the first UTC day NOT yet rolled up.
  // Unset (fresh DB, or a pool upgrading into this feature) → start one retention window back
  // so an established pool's existing hashrate_history is picked up on the first run, bounded
  // so it can never walk an unbounded range. MINER_DAY_MAX_CATCHUP is deliberately above the
  // 100-day default of database.hashrate_keep_days: there is nothing older to find.
  static MINER_DAY_MAX_CATCHUP = 120;

  _minerDayHorizon() {
    const DAY = 86400;
    const todayStart = Math.floor(Date.now() / 1000 / DAY) * DAY;
    const floor = todayStart - HashrateTracker.MINER_DAY_MAX_CATCHUP * DAY;
    let h = 0;
    try {
      const row = this.db.prepare(
        "SELECT value FROM pool_config WHERE section = '_state' AND key = 'miner_hashrate_day_horizon'"
      ).get();
      h = row ? parseInt(row.value, 10) : 0;
    } catch (e) { h = 0; }
    if (!Number.isFinite(h) || h <= 0) return floor;
    // A marker from the future (clock moved back, a restored backup) must not make the rollup
    // skip real days forever — clamp it into the window rather than trusting it.
    return Math.min(Math.max(Math.floor(h / DAY) * DAY, floor), todayStart);
  }

  _setMinerDayHorizon(h) {
    this.db.prepare(`
      INSERT INTO pool_config (section, key, value, value_type)
      VALUES ('_state', 'miner_hashrate_day_horizon', ?, 'string')
      ON CONFLICT(section, key) DO UPDATE SET value = excluded.value
    `).run(String(h));
  }

  // Per-worker breakdown for one address. Hashrate + share count + last_share come from the
  // SHARES table (works across restarts and all regions); accepted/rejected/stale + online come
  // from the LIVE in-memory stratum sessions. Under Model C every region's miners terminate
  // their session on this box, so reject/stale is complete pool-wide. Workers seen in shares but
  // with no live session show online:false and null reject/stale.
  // `shortWindowMinutes` (optional, admin Miners page) adds `hashrate_gps_short` over a second,
  // shorter window from the SAME pass: the short window is a subset of the long one, so a second
  // call would only re-read the same rows. Without it the output is unchanged. The query SEARCHes
  // idx_share_address_created (grin_address=? AND created_at>?), so it reads the window's rows only.
  getWorkersForAccount(minerAddress, windowMinutes = 10, shortWindowMinutes = null) {
    try {
      const windowSeconds = windowMinutes * 60;
      const nowS = Math.floor(Date.now() / 1000);
      const cutoff = nowS - windowSeconds;
      const factor = HashrateTracker.CYCLE_LENGTH / (windowSeconds * HashrateTracker.SOLUTION_RATE);
      const short = shortWindowMinutes > 0 ? shortWindowMinutes * 60 : null;
      const shortCutoff = short ? nowS - short : cutoff;
      const shortFactor = short ? HashrateTracker.CYCLE_LENGTH / (short * HashrateTracker.SOLUTION_RATE) : 0;

      // worker_name may be NULL (default worker) — COALESCE so it groups under a stable label.
      const rows = this.db.prepare(`
        SELECT COALESCE(worker_name, 'default') AS worker_name,
               COALESCE(SUM(difficulty), 0) AS sumdiff,
               COALESCE(SUM(CASE WHEN created_at > ? THEN difficulty ELSE 0 END), 0) AS sumdiff_short,
               COUNT(*) AS share_count,
               MAX(created_at) AS last_share_at
        FROM shares
        WHERE grin_address = ? AND created_at > ?
        GROUP BY COALESCE(worker_name, 'default')
        ORDER BY sumdiff DESC
      `).all(shortCutoff, minerAddress, cutoff);

      // Live session counters keyed by worker name.
      const liveByWorker = new Map();
      const sessions = this.minerManager.getSessionsByMiner
        ? this.minerManager.getSessionsByMiner(minerAddress)
        : [];
      for (const s of sessions) {
        // MINING sessions only (audit §J6-9, the sibling of §J3-2's fix in miners.js). A stratum
        // session exists from LOGIN, and login is unauthenticated — the address IS the username —
        // so without this filter anyone could open a socket under someone else's address and have
        // an attacker-chosen worker label published as an ONLINE rig on that account's page (and
        // on the public /api/stratum/stats), complete with accepted/rejected/stale counters that
        // skew the reject_pct this breakdown exists to show. Requiring an accepted share puts the
        // row behind real PoW; a rig that is not mining is not a rig this readout is about.
        if (!(s.acceptedShares > 0)) continue;
        const wn = s.workerName || 'default';
        const acc = liveByWorker.get(wn) || { accepted: 0, rejected: 0, stale: 0, online: true };
        acc.accepted += s.accepted || 0;
        acc.rejected += s.rejected || 0;
        acc.stale    += s.stale    || 0;
        liveByWorker.set(wn, acc);
      }

      const workers = rows.map(r => {
        const live = liveByWorker.get(r.worker_name);
        const out = {
          worker_name:  r.worker_name,
          hashrate_gps: parseFloat((r.sumdiff * factor).toFixed(6)),
          share_count:  r.share_count,
          last_share_at: r.last_share_at,
          online:       !!live,
          accepted:     live ? live.accepted : null,
          rejected:     live ? live.rejected : null,
          stale:        live ? live.stale : null
        };
        if (short) out.hashrate_gps_short = parseFloat((r.sumdiff_short * shortFactor).toFixed(6));
        if (live) {
          const total = live.accepted + live.rejected + live.stale;
          out.reject_pct = total > 0 ? parseFloat(((live.rejected / total) * 100).toFixed(2)) : 0;
          out.stale_pct  = total > 0 ? parseFloat(((live.stale    / total) * 100).toFixed(2)) : 0;
        } else {
          out.reject_pct = null;
          out.stale_pct  = null;
        }
        if (live) liveByWorker.delete(r.worker_name);
        return out;
      });

      // Live workers connected but with no accepted share in the window yet → still list them.
      for (const [wn, live] of liveByWorker) {
        const total = live.accepted + live.rejected + live.stale;
        workers.push({
          worker_name:  wn,
          hashrate_gps: 0,
          ...(short ? { hashrate_gps_short: 0 } : {}),
          share_count:  0,
          last_share_at: null,
          online:       true,
          accepted:     live.accepted,
          rejected:     live.rejected,
          stale:        live.stale,
          reject_pct:   total > 0 ? parseFloat(((live.rejected / total) * 100).toFixed(2)) : 0,
          stale_pct:    total > 0 ? parseFloat(((live.stale    / total) * 100).toFixed(2)) : 0
        });
      }

      return workers;
    } catch (err) {
      console.error(`Error building worker breakdown for ${minerAddress}: ${err.message}`);
      return [];
    }
  }

  // Time-series for one address — the per-minute samples recorded by recordHashrates(), thinned
  // to ~maxPoints evenly-spaced buckets for charting. Returns [{ t, gps }] oldest→newest.
  getAccountHistory(minerAddress, hours = 24, maxPoints = 288) {
    try {
      const cutoff = Math.floor(Date.now() / 1000) - hours * 3600;
      const rows = this.db.prepare(`
        SELECT recorded_at AS t, hashrate_gps AS gps
        FROM hashrate_history
        WHERE grin_address = ? AND recorded_at > ?
        ORDER BY recorded_at ASC
      `).all(minerAddress, cutoff);
      return HashrateTracker._thin(rows, maxPoints);
    } catch (err) {
      console.error(`Error fetching account history for ${minerAddress}: ${err.message}`);
      return [];
    }
  }

  // Pool-wide time-series — SUM across addresses per recorded_at bucket (the history table is
  // per-address, so the pool series is not pre-aggregated). Returns [{ t, gps }] oldest→newest.
  //
  // CACHED, unlike getAccountHistory: this is the ONE public read whose cost scales with total
  // pool size rather than with one miner's rows, it is identical for every caller (no address in
  // the key), and the underlying data only changes once per samplingInterval — so a re-query
  // inside that window can only ever return the same bytes. Every dashboard visitor requesting
  // the same series therefore costs one query per minute, not one per request. Combined with
  // idx_hashrate_time (db.js) this closes the amplification path where a cheap public GET at the
  // rate limit drove a full-table scan; because better-sqlite3 is synchronous and stratum shares
  // this process, that scan stalled share submission, not just the HTTP response.
  getPoolHistory(hours = 24, maxPoints = 288) {
    const key = `${hours}|${maxPoints}`;
    const now = Date.now();
    const hit = this._poolHistoryCache.get(key);
    if (hit && now - hit.at < HashrateTracker.POOL_HISTORY_TTL_MS) return hit.series;

    try {
      const cutoff = Math.floor(now / 1000) - hours * 3600;
      const rows = this.db.prepare(`
        SELECT recorded_at AS t, COALESCE(SUM(hashrate_gps), 0) AS gps
        FROM hashrate_history
        WHERE recorded_at > ?
        GROUP BY recorded_at
        ORDER BY recorded_at ASC
      `).all(cutoff);
      // recordHashrates() writes a row per address that had a share in the minute — a minute
      // with none writes NOTHING, so a pause (or the process being down, which is the same
      // thing for "shares accepted") leaves a hole in TIME, not a zero. The chart labels are
      // categorical, so two samples hours apart sit one step apart and the pause vanishes
      // entirely: the trace just continues. Regularize onto the sampling grid first, so an
      // absent minute is the 0 GPS it was. This is a known zero, not a withheld value — the
      // "draw a null as a GAP" rule (metrics/history) is for numbers the server chose not to
      // publish, and does not apply here.
      const stepS = this.samplingInterval / 1000;
      const series = HashrateTracker._thin(
        HashrateTracker._fillGaps(rows, Math.floor(now / 1000), stepS), maxPoints);
      // `hours` is clamped 1–720 at the route, so the key space is bounded — but never trust a
      // caller's clamp to bound server memory. Drop the oldest entry past the cap.
      if (this._poolHistoryCache.size >= HashrateTracker.POOL_HISTORY_CACHE_MAX) {
        this._poolHistoryCache.delete(this._poolHistoryCache.keys().next().value);
      }
      this._poolHistoryCache.set(key, { at: now, series });
      return series;
    } catch (err) {
      console.error(`Error fetching pool history: ${err.message}`);
      // Do NOT cache a failure — a transient DB error would otherwise pin an empty chart for a
      // full TTL. Serve the last good series if we still hold one.
      return hit ? hit.series : [];
    }
  }

  // ── Durable pool-wide hourly rollup (pool_metrics_hourly) ─────────────────────────────────
  // Collapse every fully-completed hour that isn't rolled up yet into one aggregate row, computed
  // from shares (pool GPS + distinct miners + distinct workers), blocks (found + confirmed rewards) and withdrawals
  // (confirmed payouts) BEFORE those source tables prune. The table is NEVER pruned, so the public
  // trend charts have Day→All-Time history at ~1 MB/year (size independent of miner count).
  // Idempotent upsert (safe to re-run a bucket). No backfill: an empty table starts at the
  // just-completed hour. Called every tracking loop; a no-op on minutes with no new completed hour.
  async rollupCompletedHours() {
    try {
      const H = HashrateTracker.HOUR;
      const nowHour = Math.floor(Date.now() / 1000 / H) * H;   // start of the current (incomplete) hour
      const lastRow = this.db.prepare('SELECT MAX(bucket_start) AS b FROM pool_metrics_hourly').get();
      let start = (lastRow && lastRow.b != null) ? lastRow.b + H : nowHour - H;
      // Bound catch-up after a long outage — no backfill is wanted, and shares older than ~1 day are
      // already pruned, so skip ancient gaps straight to the just-completed hour.
      const MAX_HOURS = 1000;
      if (start < nowHour - MAX_HOURS * H) start = nowHour - H;
      if (start > nowHour - H) return 0; // no fully-completed hour to roll up yet

      // Network hashrate sample for the pool-vs-network trend (P-04). Fetched only when a
      // rollup will actually write (≤1 node round-trip per hour). Applied to the JUST-completed
      // hour only — catch-up buckets after an outage keep NULL rather than a wrong "now" value.
      let netGps = null;
      if (typeof this.networkGpsProvider === 'function') {
        try { netGps = await this.networkGpsProvider(); } catch (e) { netGps = null; }
        if (!(netGps > 0)) netGps = null;
      }

      const upsert = this.db.prepare(`
        INSERT INTO pool_metrics_hourly
          (bucket_start, pool_hashrate_gps, miner_count, worker_count, blocks_found, earnings, payout, network_hashrate_gps, updated_at)
        VALUES (@b, @gps, @miners, @workers, @blocks, @earnings, @payout, @net, unixepoch())
        ON CONFLICT(bucket_start) DO UPDATE SET
          pool_hashrate_gps = excluded.pool_hashrate_gps,
          miner_count       = excluded.miner_count,
          worker_count      = excluded.worker_count,
          blocks_found      = excluded.blocks_found,
          earnings          = excluded.earnings,
          payout            = excluded.payout,
          network_hashrate_gps = COALESCE(excluded.network_hashrate_gps, pool_metrics_hourly.network_hashrate_gps),
          updated_at        = unixepoch()
      `);
      const regionUpsert = this.db.prepare(`
        INSERT INTO pool_region_metrics_hourly
          (bucket_start, region, hashrate_gps, miner_count, shares, updated_at)
        VALUES (@b, @region, @gps, @miners, @shares, unixepoch())
        ON CONFLICT(bucket_start, region) DO UPDATE SET
          hashrate_gps = excluded.hashrate_gps,
          miner_count  = excluded.miner_count,
          shares       = excluded.shares,
          updated_at   = unixepoch()
      `);
      // A worker is the (address, rig) pair: worker_name is NULL for a rig that sent no name,
      // which getWorkerBreakdown groups as 'default' — same key here, so the two counts agree.
      // '|' cannot occur in a bech32 address, so the concatenation is unambiguous.
      const shareStmt = this.db.prepare(`
        SELECT COALESCE(SUM(difficulty), 0) AS sumdiff,
               COUNT(DISTINCT grin_address) AS miners,
               COUNT(DISTINCT grin_address || '|' || COALESCE(worker_name, 'default')) AS workers
        FROM shares WHERE created_at >= ? AND created_at < ?`);
      const regionStmt = this.db.prepare(`
        SELECT COALESCE(region, 'default') AS region,
               COALESCE(SUM(difficulty), 0) AS sumdiff,
               COUNT(DISTINCT grin_address) AS miners,
               COUNT(*) AS shares
        FROM shares WHERE created_at >= ? AND created_at < ?
        GROUP BY COALESCE(region, 'default')`);
      const blockStmt = this.db.prepare(`
        SELECT COUNT(*) AS n FROM blocks
        WHERE found_at >= ? AND found_at < ? AND status != 'orphaned'`);
      const earnStmt = this.db.prepare(`
        SELECT COALESCE(SUM(reward), 0) AS s FROM blocks
        WHERE confirmed_at >= ? AND confirmed_at < ? AND status != 'orphaned'`);
      // NET of the flat withdrawal fee: `amount` is the gross the miner was debited, but only
      // amount − fee_charged actually reached them. Legacy rows have fee_charged = 0, which is
      // historically correct (they predate the fee), so this stays exact across the migration.
      // Miners only: an operator revenue withdrawal (grin_address 'pool_fee') is not a payout.
      const payStmt = this.db.prepare(`
        SELECT COALESCE(SUM(amount - COALESCE(fee_charged, 0)), 0) AS s FROM withdrawals
        WHERE status = 'confirmed' AND confirmed_at >= ? AND confirmed_at < ?
          AND grin_address != 'pool_fee'`);

      const factor = HashrateTracker.CYCLE_LENGTH / (H * HashrateTracker.SOLUTION_RATE);
      let wrote = 0;
      const tx = this.db.transaction(() => {
        for (let b = start; b <= nowHour - H; b += H) {
          const sh = shareStmt.get(b, b + H);
          const bl = blockStmt.get(b, b + H);
          const en = earnStmt.get(b, b + H);
          const pa = payStmt.get(b, b + H);
          upsert.run({
            b,
            gps: parseFloat((sh.sumdiff * factor).toFixed(6)),
            miners: sh.miners || 0,
            workers: sh.workers || 0,
            blocks: bl.n || 0,
            earnings: parseFloat((en.s || 0).toFixed(9)),
            payout: parseFloat((pa.s || 0).toFixed(9)),
            net: (netGps != null && b === nowHour - H) ? parseFloat(netGps.toFixed(6)) : null
          });
          for (const r of regionStmt.all(b, b + H)) {
            regionUpsert.run({
              b,
              region: r.region,
              gps: parseFloat((r.sumdiff * factor).toFixed(6)),
              miners: r.miners || 0,
              shares: r.shares || 0
            });
          }
          wrote++;
        }
      });
      tx();
      return wrote;
    } catch (err) {
      console.error(`Error rolling up hourly metrics: ${err.message}`);
      return 0;
    }
  }

  // Read the durable rollup for the public trend charts. `range` selects span + bucket size:
  //   day → 24×1h · week → 7d×1h · month → 30d×1d · year → 365d×1d · all → whole series, bucket
  //   auto-scaled by total span (≤90d→1d, ≤2y→1w, else 1m). Hourly rows are re-bucketed by integer
  //   division on bucket_start (UTC-aligned). Aggregation: hashrate = AVG of hourly avgs,
  //   miners/workers = MAX (the peak hour), blocks/earnings/payout = SUM.
  //   Returns { range, bucket_seconds, points }.
  //   Counts are MAX, not AVG, on purpose: the hourly value is already "distinct miners active
  //   that hour", and averaging it across a day counts every idle hour as a zero — the live pool
  //   showed 2 miners for 3 hours of a 16-hour day and the Month/Year/All charts rounded
  //   6/16 to 0 miners for that day while the Day chart showed 2. "Online" at a
  //   coarser bucket means the busiest hour in it; the frontend labels it as the peak.
  //   worker_count is NULL for hours rolled up before the column existed (MAX of all-NULL is
  //   NULL) — the chart draws those as a gap, never as 0.
  getMetricsHistory(range = 'day') {
    try {
      const H = HashrateTracker.HOUR;
      const DAY = 86400;
      const now = Math.floor(Date.now() / 1000);
      let bucket, cutoff;

      if (range === 'all') {
        const first = this.db.prepare('SELECT MIN(bucket_start) AS b FROM pool_metrics_hourly').get();
        const earliest = (first && first.b != null) ? first.b : now - DAY;
        const totalSpan = now - earliest;
        bucket = totalSpan <= 90 * DAY ? DAY : (totalSpan <= 730 * DAY ? 7 * DAY : 30 * DAY);
        cutoff = earliest;
      } else {
        let span;
        switch (range) {
          case 'week':  span = 7 * DAY;   bucket = H;   break;
          case 'month': span = 30 * DAY;  bucket = DAY; break;
          case 'year':  span = 365 * DAY; bucket = DAY; break;
          case 'day':
          default:      span = 24 * H;    bucket = H;   break;
        }
        cutoff = now - span;
      }

      const rows = this.db.prepare(`
        SELECT CAST(bucket_start / ? AS INTEGER) * ?  AS t,
               AVG(pool_hashrate_gps)           AS hashrate_gps,
               MAX(miner_count)                 AS miner_count,
               MAX(worker_count)                AS worker_count,
               COALESCE(SUM(blocks_found), 0)   AS blocks_found,
               COALESCE(SUM(earnings), 0)       AS earnings,
               COALESCE(SUM(payout), 0)         AS payout,
               AVG(network_hashrate_gps)        AS network_hashrate_gps
        FROM pool_metrics_hourly
        WHERE bucket_start >= ?
        GROUP BY t
        ORDER BY t ASC
      `).all(bucket, bucket, cutoff);

      return {
        range,
        bucket_seconds: bucket,
        points: rows.map(r => ({
          t: r.t,
          hashrate_gps: parseFloat((r.hashrate_gps || 0).toFixed(6)),
          miner_count: r.miner_count || 0,
          worker_count: r.worker_count != null ? r.worker_count : null,
          blocks_found: r.blocks_found || 0,
          earnings: parseFloat((r.earnings || 0).toFixed(9)),
          payout: parseFloat((r.payout || 0).toFixed(9)),
          // NULL until the first sampled hour (or when the node was unreachable) — charts skip gaps.
          network_hashrate_gps: r.network_hashrate_gps != null
            ? parseFloat(r.network_hashrate_gps.toFixed(6)) : null
        }))
      };
    } catch (err) {
      console.error(`Error fetching metrics history: ${err.message}`);
      return { range, bucket_seconds: null, points: [] };
    }
  }

  // Per-region (gateway) trend series from pool_region_metrics_hourly — same range/bucket rules
  // AND the same peak (MAX) miner count as getMetricsHistory (they chart side by side off one
  // range toggle, so a day must mean the same thing on both). Returns
  // { range, bucket_seconds, series: [{ region, points: [{ t, miner_count, hashrate_gps }] }] }
  // with series ordered by total shares desc (busiest first, for legend order). Chart colours
  // are NOT tied to this order — the frontend keys them by region name so a region never
  // changes colour when the ranking shifts.
  getRegionMetricsHistory(range = 'day') {
    try {
      const H = HashrateTracker.HOUR;
      const DAY = 86400;
      const now = Math.floor(Date.now() / 1000);
      let bucket, cutoff;

      if (range === 'all') {
        const first = this.db.prepare('SELECT MIN(bucket_start) AS b FROM pool_region_metrics_hourly').get();
        const earliest = (first && first.b != null) ? first.b : now - DAY;
        const totalSpan = now - earliest;
        bucket = totalSpan <= 90 * DAY ? DAY : (totalSpan <= 730 * DAY ? 7 * DAY : 30 * DAY);
        cutoff = earliest;
      } else {
        let span;
        switch (range) {
          case 'week':  span = 7 * DAY;   bucket = H;   break;
          case 'month': span = 30 * DAY;  bucket = DAY; break;
          case 'year':  span = 365 * DAY; bucket = DAY; break;
          case 'day':
          default:      span = 24 * H;    bucket = H;   break;
        }
        cutoff = now - span;
      }

      const rows = this.db.prepare(`
        SELECT CAST(bucket_start / ? AS INTEGER) * ? AS t,
               region,
               AVG(hashrate_gps)   AS hashrate_gps,
               MAX(miner_count)    AS miner_count,
               COALESCE(SUM(shares), 0) AS shares
        FROM pool_region_metrics_hourly
        WHERE bucket_start >= ?
        GROUP BY t, region
        ORDER BY t ASC
      `).all(bucket, bucket, cutoff);

      const byRegion = new Map();
      const shareTotals = new Map();
      for (const r of rows) {
        if (!byRegion.has(r.region)) byRegion.set(r.region, []);
        byRegion.get(r.region).push({
          t: r.t,
          miner_count: r.miner_count || 0,
          hashrate_gps: parseFloat((r.hashrate_gps || 0).toFixed(6))
        });
        shareTotals.set(r.region, (shareTotals.get(r.region) || 0) + (r.shares || 0));
      }
      const series = [...byRegion.entries()]
        .sort((a, b) => (shareTotals.get(b[0]) || 0) - (shareTotals.get(a[0]) || 0))
        .map(([region, points]) => ({ region, points }));

      return { range, bucket_seconds: bucket, series };
    } catch (err) {
      console.error(`Error fetching region metrics history: ${err.message}`);
      return { range, bucket_seconds: null, series: [] };
    }
  }

  // Durable payments & transparency series for payment-history.html. Every money movement is
  // recorded forever — withdrawals are never pruned, and the ledger survives as
  // balance_log_daily (never pruned) + a raw balance_log window of balance_log_keep_days
  // (min 45d — see lib/ledger-rollup.js). Composite-read rule: rollup for day < horizon H,
  // raw for created_at >= H. Ranges day/week/month span ≤30d < the 45d raw floor, so they
  // read raw only; year/all merge both sources additively per bucket. One call feeds the page:
  //   points        time-bucketed { payout, to_miners, fee, donations, giveaways } (drives the
  //                 credited-vs-sent bars, reward-split doughnut and giveaways-over-time bar)
  //   distribution  payout-size histogram over the window (fixed GRIN buckets)
  //   totals        LIFETIME figures for the transparency tiles (range-independent), incl. an
  //                 effective fee % derived from the ledger itself (fee ÷ (fee+to-miners)) so it
  //                 needs no config and matches what was actually taken.
  // Ledger taxonomy (verified against rewards.js / incentives.js / lottery.js):
  //   reference_type 'block'    credit → block reward distributed to miners
  //                  'pool_fee' credit → operator fee collected (to the 'pool_fee' bucket)
  //                  'donation' debit  → reward voluntarily donated by a miner
  //   giveaways = credits of streak/join_bonus/prize_award/jackpot/lottery to REAL miner addresses
  //   (reserved buckets 'pool_fee'/'prize_pool' are funding-side, excluded). Reversals subtract.
  // Synchronous (all sqlite .all/.get). UTC-aligned buckets, mirroring getMetricsHistory/getBlocksHistory.
  getPaymentsHistory(range = 'month') {
    const H = HashrateTracker.HOUR;
    const DAY = 86400;
    const GIVEAWAY_TYPES = "('streak','join_bonus','prize_award','jackpot','lottery')";
    const RESERVED = "('pool_fee','prize_pool')";
    const empty = {
      range, bucket_seconds: null, points: [], distribution: [], methods: null,
      totals: {
        paid_all: 0, payout_count: 0, avg_payout: 0, last_payout_at: null, unmined_all: 0, unmined_count: 0,
        fee_all: 0, donations_all: 0, giveaways_all: 0, to_miners_all: 0, fee_percent: 0,
        withdrawal_fees_all: 0, operator_withdrawn_all: 0, operator_withdrawal_count: 0
      }
    };
    try {
      const now = Math.floor(Date.now() / 1000);
      const H = getHorizon(this.db); // balance_log_daily covers created_at < H; 0 = no rollup yet
      let bucket, cutoff;

      if (range === 'all') {
        const first = this.db.prepare(`
          SELECT MIN(t) AS b FROM (
            SELECT MIN(confirmed_at) AS t FROM withdrawals WHERE status = 'confirmed'
            UNION ALL SELECT MIN(created_at) AS t FROM balance_log
            UNION ALL SELECT MIN(day) AS t FROM balance_log_daily
          )`).get();
        const earliest = (first && first.b != null) ? first.b : now - 30 * DAY;
        const totalSpan = Math.max(now - earliest, DAY);
        bucket = totalSpan <= 90 * DAY ? DAY : (totalSpan <= 730 * DAY ? 7 * DAY : 30 * DAY);
        cutoff = earliest;
      } else {
        let span;
        switch (range) {
          case 'day':   span = 24 * H;      bucket = H;      break;
          case 'week':  span = 7 * DAY;     bucket = DAY;    break;
          case 'year':  span = 365 * DAY;   bucket = 7 * DAY; break;
          case 'month':
          default:      span = 30 * DAY;    bucket = DAY;    break;
        }
        cutoff = now - span;
      }

      // Confirmed payouts per bucket (actual GRIN sent to miners), keyed by confirmed_at.
      // Net of the flat withdrawal fee — see payStmt above. Operator revenue withdrawals
      // (grin_address 'pool_fee') are excluded here and everywhere "paid to miners" is meant;
      // they are reported on their own in totals.operator_withdrawn_all.
      const payRows = this.db.prepare(`
        SELECT CAST(confirmed_at / ? AS INTEGER) * ? AS t,
               COALESCE(SUM(amount - COALESCE(fee_charged, 0)), 0) AS payout
        FROM withdrawals
        WHERE status = 'confirmed' AND confirmed_at >= ? AND grin_address != 'pool_fee'
        GROUP BY t
      `).all(bucket, bucket, cutoff);

      // Ledger movements per bucket, split by category. Composite: year/all pull days
      // below the rollup horizon from balance_log_daily and the rest from raw; shorter
      // ranges are entirely inside the raw window (≥45d) and skip the rollup. A bucket
      // wider than a day (week/month) can straddle the horizon and receive rows from
      // BOTH sources, so the merge below must be additive, not assignment.
      const ledSeries = [];
      const useRollup = H > 0 && (range === 'year' || range === 'all');
      if (useRollup && H > cutoff) {
        ledSeries.push(...this.db.prepare(`
          SELECT CAST(day / ? AS INTEGER) * ? AS t,
                 COALESCE(SUM(CASE WHEN reference_type = 'block'    AND event_type = 'credit' THEN total_amount ELSE 0 END), 0) AS to_miners,
                 COALESCE(SUM(CASE WHEN reference_type = 'pool_fee' AND event_type = 'credit' THEN total_amount ELSE 0 END), 0) AS fee,
                 COALESCE(SUM(CASE WHEN reference_type = 'donation' AND event_type = 'debit'  THEN total_amount ELSE 0 END), 0) AS donations,
                 COALESCE(SUM(CASE WHEN reference_type IN ${GIVEAWAY_TYPES} AND grin_address NOT IN ${RESERVED} AND event_type = 'credit'   THEN total_amount
                                 WHEN reference_type IN ${GIVEAWAY_TYPES} AND grin_address NOT IN ${RESERVED} AND event_type = 'reversal' THEN -total_amount
                                 ELSE 0 END), 0) AS giveaways
          FROM balance_log_daily
          WHERE day >= ? AND day < ?
          GROUP BY t
        `).all(bucket, bucket, Math.floor(cutoff / DAY) * DAY, H));
      }
      const rawFrom = useRollup ? Math.max(cutoff, H) : cutoff;
      ledSeries.push(...this.db.prepare(`
        SELECT CAST(created_at / ? AS INTEGER) * ? AS t,
               COALESCE(SUM(CASE WHEN reference_type = 'block'    AND event_type = 'credit' THEN amount ELSE 0 END), 0) AS to_miners,
               COALESCE(SUM(CASE WHEN reference_type = 'pool_fee' AND event_type = 'credit' THEN amount ELSE 0 END), 0) AS fee,
               COALESCE(SUM(CASE WHEN reference_type = 'donation' AND event_type = 'debit'  THEN amount ELSE 0 END), 0) AS donations,
               COALESCE(SUM(CASE WHEN reference_type IN ${GIVEAWAY_TYPES} AND grin_address NOT IN ${RESERVED} AND event_type = 'credit'   THEN amount
                               WHEN reference_type IN ${GIVEAWAY_TYPES} AND grin_address NOT IN ${RESERVED} AND event_type = 'reversal' THEN -amount
                               ELSE 0 END), 0) AS giveaways
        FROM balance_log
        WHERE created_at >= ?
        GROUP BY t
      `).all(bucket, bucket, rawFrom));

      // Merge the source series into one bucket map (a bucket may appear in any of them).
      const byT = new Map();
      const slot = t => {
        let s = byT.get(t);
        if (!s) { s = { t, payout: 0, to_miners: 0, fee: 0, donations: 0, giveaways: 0 }; byT.set(t, s); }
        return s;
      };
      for (const r of payRows) slot(r.t).payout += r.payout || 0;
      for (const r of ledSeries) {
        const s = slot(r.t);
        s.to_miners += r.to_miners || 0;
        s.fee += r.fee || 0;
        s.donations += r.donations || 0;
        s.giveaways += r.giveaways || 0;
      }
      const round9 = v => parseFloat((Number(v) || 0).toFixed(9));
      const points = Array.from(byT.values())
        .sort((a, b) => a.t - b.t)
        .map(s => ({
          t: s.t,
          payout: round9(s.payout),
          to_miners: round9(s.to_miners),
          fee: round9(s.fee),
          donations: round9(s.donations),
          giveaways: round9(s.giveaways)
        }));

      // Payout-size histogram over the window (fixed GRIN buckets). Bands start at the default
      // 25 GRIN min_withdrawal floor and the last one is open-ended. Binned on the GROSS amount
      // withdrawn — the floor applies to that; the net (amount − fee_charged) would put every
      // at-minimum payout at 24.96 and below the first band. A '<25' band is prepended only when
      // something lands there (operator lowered min_withdrawal, legacy rows), so the bars always
      // sum to the payout count instead of silently dropping rows.
      // Each band also splits its count by payout rail (by_method), and `methods` totals the
      // window per rail — the P-02 stacked bars and the rail-share line above them. A method the
      // pool does not know (a future rail, a hand-edited row) counts under 'other', so the
      // parts always sum to `count`.
      const METHODS = ['tor', 'slatepack', 'nostr', 'manual'];
      const railOf = (m) => (METHODS.includes(m) ? m : 'other');
      const zeroRails = () => ({ tor: 0, slatepack: 0, nostr: 0, manual: 0, other: 0 });
      const edges = [30, 40, 50, 75, 100, 250, 500];
      const labels = ['25–30', '30–40', '40–50', '50–75', '75–100', '100–250', '250–500', '≥500'];
      const counts = new Array(labels.length).fill(0);
      const byMethod = labels.map(zeroRails);
      const underByMethod = zeroRails();
      const methods = { tor: { count: 0, amount: 0 }, slatepack: { count: 0, amount: 0 },
                        nostr: { count: 0, amount: 0 }, manual: { count: 0, amount: 0 },
                        other: { count: 0, amount: 0 } };
      let under = 0;
      this.db.prepare(`
        SELECT amount, fee_charged, method FROM withdrawals
        WHERE status = 'confirmed' AND confirmed_at >= ? AND grin_address != 'pool_fee'
      `).all(cutoff).forEach(w => {
        const a = Number(w.amount) || 0;
        const rail = railOf(w.method);
        methods[rail].count++;
        methods[rail].amount += a - (Number(w.fee_charged) || 0); // NET, like totals.paid_all
        if (a < 25) { under++; underByMethod[rail]++; return; }
        let i = edges.findIndex(e => a < e);
        if (i === -1) i = labels.length - 1;
        counts[i]++;
        byMethod[i][rail]++;
      });
      for (const k of Object.keys(methods)) methods[k].amount = round9(methods[k].amount);
      const distribution = labels.map((label, i) => ({ label, count: counts[i], by_method: byMethod[i] }));
      if (under > 0) distribution.unshift({ label: '<25', count: under, by_method: underByMethod });

      // Lifetime totals for the transparency tiles (range-independent).
      const pay = this.db.prepare(`
        SELECT COALESCE(SUM(amount - COALESCE(fee_charged, 0)), 0) AS paid,
               COALESCE(SUM(fee_charged), 0) AS withdrawal_fees,
               COUNT(*) AS cnt, MAX(confirmed_at) AS last
        FROM withdrawals WHERE status = 'confirmed' AND grin_address != 'pool_fee'
      `).get();
      // Of those, the payouts not yet MINED, counted from the same word the payout rows show
      // (WithdrawalScheduler.unminedPaidTotals: settlementOf 'confirming' or 'delayed'), so the
      // "of which not yet mined" line beside paid_all can never contradict a row's label. index.js
      // wires `unminedPaid`; without it the tracker claims nothing (0) rather than guessing.
      let unmined = { net: 0, count: 0 };
      if (typeof this.unminedPaid === 'function') {
        try { unmined = this.unminedPaid() || unmined; } catch (e) { unmined = { net: 0, count: 0 }; }
      }
      // The operator's own take, as actually sent out of the pool_fee bucket (published by
      // operator decision, beside — never inside — what miners were paid).
      const opw = this.db.prepare(`
        SELECT COALESCE(SUM(amount), 0) AS s, COUNT(*) AS n
        FROM withdrawals WHERE status = 'confirmed' AND grin_address = 'pool_fee'
      `).get();
      // Lifetime ledger sums = rollup(day < H) + raw(created_at >= H). Exact at every
      // prune state: raw rows below H still present simply aren't read twice.
      const ledRaw = this.db.prepare(`
        SELECT COALESCE(SUM(CASE WHEN reference_type = 'block'    AND event_type = 'credit' THEN amount ELSE 0 END), 0) AS to_miners,
               COALESCE(SUM(CASE WHEN reference_type = 'pool_fee' AND event_type = 'credit' THEN amount ELSE 0 END), 0) AS fee,
               COALESCE(SUM(CASE WHEN reference_type = 'donation' AND event_type = 'debit'  THEN amount ELSE 0 END), 0) AS donations,
               COALESCE(SUM(CASE WHEN reference_type IN ${GIVEAWAY_TYPES} AND grin_address NOT IN ${RESERVED} AND event_type = 'credit'   THEN amount
                               WHEN reference_type IN ${GIVEAWAY_TYPES} AND grin_address NOT IN ${RESERVED} AND event_type = 'reversal' THEN -amount
                               ELSE 0 END), 0) AS giveaways
        FROM balance_log WHERE created_at >= ?
      `).get(H);
      const ledAgg = H > 0 ? this.db.prepare(`
        SELECT COALESCE(SUM(CASE WHEN reference_type = 'block'    AND event_type = 'credit' THEN total_amount ELSE 0 END), 0) AS to_miners,
               COALESCE(SUM(CASE WHEN reference_type = 'pool_fee' AND event_type = 'credit' THEN total_amount ELSE 0 END), 0) AS fee,
               COALESCE(SUM(CASE WHEN reference_type = 'donation' AND event_type = 'debit'  THEN total_amount ELSE 0 END), 0) AS donations,
               COALESCE(SUM(CASE WHEN reference_type IN ${GIVEAWAY_TYPES} AND grin_address NOT IN ${RESERVED} AND event_type = 'credit'   THEN total_amount
                               WHEN reference_type IN ${GIVEAWAY_TYPES} AND grin_address NOT IN ${RESERVED} AND event_type = 'reversal' THEN -total_amount
                               ELSE 0 END), 0) AS giveaways
        FROM balance_log_daily WHERE day < ?
      `).get(H) : { to_miners: 0, fee: 0, donations: 0, giveaways: 0 };
      const led = {
        to_miners: ledRaw.to_miners + ledAgg.to_miners,
        fee: ledRaw.fee + ledAgg.fee,
        donations: ledRaw.donations + ledAgg.donations,
        giveaways: ledRaw.giveaways + ledAgg.giveaways
      };
      const paidAll = led.to_miners + led.fee; // gross block reward accounted in the ledger
      const totals = {
        paid_all: round9(pay.paid),
        payout_count: pay.cnt || 0,
        unmined_all: round9(Number(unmined.net) || 0),
        unmined_count: Number(unmined.count) || 0,
        avg_payout: pay.cnt ? round9(pay.paid / pay.cnt) : 0,
        last_payout_at: pay.last || null,
        fee_all: round9(led.fee),
        donations_all: round9(led.donations),
        giveaways_all: round9(led.giveaways),
        to_miners_all: round9(led.to_miners),
        // Block-reward split ONLY (fee ÷ gross reward). Deliberately excludes the flat
        // withdrawal fee below: that is a per-transaction cost recovery, not a cut of mined
        // rewards, and averaging the two would make this number depend on how OFTEN miners
        // withdraw rather than on the advertised pool fee.
        fee_percent: paidAll > 0 ? parseFloat(((led.fee / paidAll) * 100).toFixed(2)) : 0,
        // Lifetime flat withdrawal fees collected, reported separately so the transparency
        // page can show the full operator take without distorting fee_percent.
        withdrawal_fees_all: round9(pay.withdrawal_fees),
        // Lifetime revenue the operator withdrew from the pool fee (after network fees).
        operator_withdrawn_all: round9(opw.s),
        operator_withdrawal_count: opw.n || 0
      };

      return { range, bucket_seconds: bucket, points, distribution, methods, totals };
    } catch (err) {
      console.error(`Error fetching payments history: ${err.message}`);
      return empty;
    }
  }

  // Evenly downsample a dense oldest→newest series to at most maxPoints (keeps the last point).
  // Insert { t, gps: 0 } for every sampling slot with no row, between the FIRST sample and
  // `nowS` (rows oldest→newest, on a ~stepS cadence with a little jitter, so a gap only counts
  // once it reaches two steps). Leading absence is left alone: before the first sample the pool
  // may simply not have existed, and zeros there would squash a young pool's real trace into
  // the right edge. Trailing absence IS filled — the process answering this request is the
  // one that would have sampled, so nothing recorded means nothing accepted.
  static _fillGaps(rows, nowS, stepS) {
    if (!rows.length || !(stepS > 0)) return rows;
    const out = [];
    let prev = rows[0].t;
    for (const r of rows) {
      while (r.t - prev >= 2 * stepS) { prev += stepS; out.push({ t: prev, gps: 0 }); }
      out.push(r);
      prev = r.t;
    }
    while (nowS - prev >= 2 * stepS) { prev += stepS; out.push({ t: prev, gps: 0 }); }
    return out;
  }

  static _thin(rows, maxPoints) {
    if (rows.length <= maxPoints) {
      return rows.map(r => ({ t: r.t, gps: parseFloat((r.gps || 0).toFixed(6)) }));
    }
    const step = rows.length / maxPoints;
    const out = [];
    for (let i = 0; i < maxPoints; i++) {
      const r = rows[Math.floor(i * step)];
      out.push({ t: r.t, gps: parseFloat((r.gps || 0).toFixed(6)) });
    }
    const last = rows[rows.length - 1];
    if (out.length === 0 || out[out.length - 1].t !== last.t) {
      out.push({ t: last.t, gps: parseFloat((last.gps || 0).toFixed(6)) });
    }
    return out;
  }

  getHashrateStats() {
    try {
      const poolHashrate1h = this.getPoolHashrate(60);
      const poolHashrate24h = this.getPoolHashrate(1440);
      const topMiners = this.getTopMiners(10, 60);

      const activeSessions = this.minerManager.getActiveSessions();
      const uniqueMiners = new Set(activeSessions.map(s => s.grinAddress)).size;

      return {
        pool_hashrate_1h_gps: parseFloat(poolHashrate1h.toFixed(6)),
        pool_hashrate_24h_gps: parseFloat(poolHashrate24h.toFixed(6)),
        active_miners: uniqueMiners,
        active_connections: activeSessions.length,
        top_miners: topMiners.map(m => ({
          grin_address: m.grin_address,
          hashrate_gps: parseFloat(m.avg_hashrate.toFixed(6)),
          max_hashrate_gps: parseFloat(m.max_hashrate.toFixed(6))
        }))
      };
    } catch (err) {
      console.error(`Error fetching hashrate stats: ${err.message}`);
      return {
        pool_hashrate_1h_gps: 0,
        pool_hashrate_24h_gps: 0,
        active_miners: 0,
        active_connections: 0,
        top_miners: []
      };
    }
  }

  stop() {
    this.isRunning = false;
    console.log(`[${new Date().toISOString()}] Hashrate tracker stopped`);
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

module.exports = HashrateTracker;
