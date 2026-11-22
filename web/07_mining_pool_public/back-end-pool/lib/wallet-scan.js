/**
 * Pool-wallet scan: removes phantom coins (lib/phantom-coins.js) before a payout can select one.
 *
 * Why a scan: grin-wallet's normal refresh never re-checks a confirmed coinbase, so the reward of
 * a block that was later orphaned stays "Unspent" in the wallet. Owner v3 `scan` first re-checks
 * every non-spent output against the node (owner::scan → update_outputs with update_all = true)
 * and marks the missing ones Spent. That step does not depend on start_height, so the window is a
 * short SCAN_WINDOW_BLOCKS: the chain walk after it only restores outputs missing from the wallet.
 *
 * Why it is safe for payouts in flight: the pool always passes delete_unconfirmed = false, so a
 * Locked input found on chain stays Locked and no unconfirmed output is deleted (internal/scan.rs:
 * only delete_unconfirmed = true unlocks and cancels). On top of that:
 *   - it runs inside the scheduler's send lock, which the Tor CLI send and the Owner-API rails
 *     hold while they select and lock coins, so no selection interleaves with the scan's start;
 *   - it prefers a moment with no payout in flight (PENDING_SQL empty, checked again inside the
 *     lock), but waits for that at most INFLIGHT_WAIT_S: a Held payout can sit for days, and the
 *     send lock plus delete_unconfirmed = false are what make the scan safe, not the quiet moment;
 *   - it runs only against a node that is synced, peered and advancing (_trustedNodeTip): a stale
 *     node could make a real coin look missing.
 * A scan that times out (SCAN_TIMEOUT_MS) releases the send lock while grin-wallet may still be
 * scanning. That is harmless for the same reason: with delete_unconfirmed = false the scan neither
 * unlocks nor deletes anything a payout selected, and grin-wallet serialises its own DB writes.
 *
 * The scan repairs only what the NODE reports: upstream update_outputs swallows a node error, so a
 * scan can return ok while phantom coins remain. A phantom-triggered scan therefore runs at most
 * once per PHANTOM_RESCAN_S (counted from the last good 'phantom' scan); phantoms still there right
 * after any good scan raise wallet_phantoms_persist instead of a loop of scans.
 *
 * Triggers (checked every scheduler pass, all cheap DB reads): a pool block newly marked orphaned,
 * once the tip is ORPHAN_SCAN_DEPTH past it; phantom coins found by the 10-minute phantom check;
 * no successful scan for DAILY_S. A failed scan is retried after RETRY_AFTER_FAIL_S.
 *
 * Freeze: automatic scans wait while payouts are frozen. A freeze is thrown when the wallet is in
 * doubt (a restore, Migrate IN, a money alarm), and the operator should see the wallet as it was.
 * The admin "Scan wallet now" (runNow) runs while frozen — the operator's explicit act — with the
 * same in-flight and node guards.
 *
 * Every scan is journaled in wallet_scans. Alerts (folded into the Grin Wallet card):
 *   wallet_phantom_coins (warning) — phantom coins in the wallet right now; auto-resolves.
 *   wallet_phantoms_persist (warning) — a good scan did not remove them (the node was not answering
 *                                    during the scan's refresh, or a pool block is wrongly recorded
 *                                    as orphaned); resolves when the phantom check finds none.
 *   wallet_scan_overdue  (warning) — SCAN_FAIL_ALERT failed scans in a row, or a scan due for
 *                                    OVERDUE_S but blocked; resolves on the next successful scan.
 * Moves no money and writes no ledger row.
 */

const { detectPhantomCoins } = require('./phantom-coins');

const ORPHAN_SCAN_DEPTH = 10;
const SCAN_WINDOW_BLOCKS = 2880;
const DAILY_S = 86400;
const RETRY_AFTER_FAIL_S = 900;
const SCAN_FAIL_ALERT = 3;
const OVERDUE_S = 86400;
const PHANTOM_CHECK_EVERY_MS = 600000;
const PHANTOM_RESCAN_S = 6 * 3600;
const INFLIGHT_WAIT_S = 6 * 3600;
const SCAN_TIMEOUT_MS = 300000;

const r9 = (v) => (v == null || !Number.isFinite(Number(v)) ? null : parseFloat(Number(v).toFixed(9)));

class WalletScanner {
  // `scheduler` is the WithdrawalScheduler: its wallet, node, freeze state, send lock, in-flight
  // count and alert helpers are the ones every payout path uses.
  constructor(scheduler) {
    this.s = scheduler;
    this.db = scheduler.db;
    this._running = false;
    this._phantomRequested = false;
    this._lastPhantomCheck = 0;
    this._dueSince = null;
    this.lastPhantom = null;
  }

  get wallet() { return this.s.wallet; }

  _canScan() {
    return !!(this.wallet && typeof this.wallet.scan === 'function');
  }

  _lastOk() {
    return this.db.prepare('SELECT * FROM wallet_scans WHERE ok = 1 ORDER BY id DESC LIMIT 1').get() || null;
  }

  _lastRow() {
    return this.db.prepare('SELECT * FROM wallet_scans ORDER BY id DESC LIMIT 1').get() || null;
  }

  _failuresSinceOk() {
    const ok = this._lastOk();
    return this.db.prepare('SELECT COUNT(*) AS n FROM wallet_scans WHERE ok = 0 AND finished_at IS NOT NULL AND id > ?')
      .get(ok ? ok.id : 0).n;
  }

  // Orphaned pool blocks no successful scan has covered yet: id above the last successful scan's
  // orphan_max_id. On the first run every orphan is uncovered, so one scan runs.
  _uncoveredOrphans() {
    const ok = this._lastOk();
    return this.db.prepare(
      "SELECT id, height FROM blocks WHERE status = 'orphaned' AND id > ? ORDER BY id ASC"
    ).all(ok && ok.orphan_max_id != null ? ok.orphan_max_id : 0);
  }

  // Why a scan is due now (or null), given the node tip.
  _dueReason(tip, now) {
    const orphans = this._uncoveredOrphans();
    if (orphans.some((b) => tip >= Number(b.height) + ORPHAN_SCAN_DEPTH)) return 'orphan';
    const ok = this._lastOk();
    if (this._phantomRequested) {
      const lastPh = this.db.prepare(
        "SELECT MAX(COALESCE(finished_at, started_at)) AS t FROM wallet_scans WHERE ok = 1 AND reason = 'phantom'"
      ).get().t;
      if (!lastPh || now - Number(lastPh) >= PHANTOM_RESCAN_S) return 'phantom';
    }
    if (!ok || now - Number(ok.finished_at || ok.started_at) >= DAILY_S) return 'daily';
    return null;
  }

  // The 10-minute phantom check: local wallet read only. Raises/resolves wallet_phantom_coins and
  // asks for a scan while any are found.
  async checkPhantoms(force = false) {
    if (!force && Date.now() - this._lastPhantomCheck < PHANTOM_CHECK_EVERY_MS) return this.lastPhantom;
    this._lastPhantomCheck = Date.now();
    const p = await detectPhantomCoins(this.db, this.wallet);
    this.lastPhantom = p;
    if (!p.checked) return p;
    if (p.count > 0) {
      this._phantomRequested = true;
      const list = p.coins.slice(0, 10).map((c) => `${c.value} GRIN at height ${c.height}`).join(', ');
      try {
        this.s._rollingAlert('wallet_phantom_coins', 'warning',
          `The pool wallet counts ${p.count} block reward${p.count === 1 ? '' : 's'} (${p.amount} GRIN) from ORPHANED ` +
          `blocks as spendable: ${list}${p.count > 10 ? ', …' : ''}. A payout that selects one can never mine. ` +
          'The pool scans the wallet as soon as no payout is in flight; reconciliation already leaves them out.',
          { count: p.count, amount: p.amount, spendable_amount: p.spendable_amount, coins: p.coins.slice(0, 50) });
      } catch (e) { console.error(`[wallet-scan] failed to record wallet_phantom_coins alert: ${e.message}`); }
    } else {
      this._phantomRequested = false;
      this.s._resolveAlert('wallet_phantom_coins');
      this.s._resolveAlert('wallet_phantoms_persist');
    }
    return p;
  }

  // One scheduler pass. Never throws.
  async tick() {
    if (!this._canScan()) return;
    try {
      await this.checkPhantoms();
      const now = Math.floor(Date.now() / 1000);
      // Nothing can be due without one of the three triggers; only then is the node asked.
      if (!this._dueReason(Number.MAX_SAFE_INTEGER, now)) { this._dueSince = null; return; }
      const node = await this.s._trustedNodeTip();
      if (!node.ok) { this._noteBlocked(null, now, node.why); return; }
      const reason = this._dueReason(node.height, now);
      if (!reason) { this._dueSince = null; return; }
      if (this._dueSince == null) this._dueSince = now;
      const last = this._lastRow();
      if (last && !last.ok && last.finished_at && now - Number(last.finished_at) < RETRY_AFTER_FAIL_S) return;
      if (this.s.isFrozen()) { this._noteBlocked(reason, now, 'payouts are frozen'); return; }
      const waitedOut = now - this._dueSince >= INFLIGHT_WAIT_S;
      if (!waitedOut && this.s._payoutsInFlight() > 0) { this._noteBlocked(reason, now, 'a payout is in flight'); return; }
      await this._run(reason, node.height, { allowInFlight: waitedOut });
    } catch (e) {
      console.warn(`[wallet-scan] pass skipped: ${e.message}`);
    }
  }

  _noteBlocked(reason, now, why) {
    if (this._dueSince == null || now - this._dueSince < OVERDUE_S) return;
    try {
      this.s._rollingAlert('wallet_scan_overdue', 'warning',
        `A pool wallet scan${reason ? ` (${reason})` : ''} has been due for ${Math.floor((now - this._dueSince) / 3600)} h ` +
        `but cannot run: ${why}. Phantom coins from orphaned blocks stay spendable until it does.`,
        { reason, why, due_since: this._dueSince });
    } catch (e) { /* the next pass retries */ }
  }

  // The operator's "Scan wallet now". Runs while frozen; still refuses with a payout in flight or
  // an untrustworthy node. Throws coded errors.
  async runNow({ adminId = null } = {}) {
    const fail = (msg, code) => { const e = new Error(msg); e.code = code; throw e; };
    if (!this._canScan()) fail('the wallet Owner API is not configured — nothing to scan', 503);
    if (this._running) fail('a wallet scan is already running', 409);
    if (this.s._payoutsInFlight() > 0) fail('a payout is in flight — scan once it has settled', 409);
    const node = await this.s._trustedNodeTip();
    if (!node.ok) fail(`the node cannot be trusted right now: ${node.why}`, 503);
    const r = await this._run('manual', node.height, { adminId });
    if (!r.ran) fail(r.why, 409);
    return r;
  }

  // Scan under the send lock. Returns { ran, ok, row } or { ran: false, why }.
  // allowInFlight: the in-flight wait has run out, so the scan goes ahead under the send lock alone.
  async _run(reason, tip, { adminId = null, allowInFlight = false }) {
    if (this._running) return { ran: false, why: 'a wallet scan is already running' };
    this._running = true;
    try {
      return await this.s._withSendLock(async () => {
        if (!allowInFlight && this.s._payoutsInFlight() > 0) return { ran: false, why: 'a payout is in flight' };
        const start = Math.max(1, Number(tip) - SCAN_WINDOW_BLOCKS);
        const orphanMax = this.db.prepare("SELECT MAX(id) AS m FROM blocks WHERE status = 'orphaned'").get().m;
        const before = await this._balance();
        const phantom = await detectPhantomCoins(this.db, this.wallet);
        const id = Number(this.db.prepare(
          `INSERT INTO wallet_scans (reason, triggered_by, actor_id, start_height, tip_height,
             total_before, spendable_before, phantom_count, phantom_amount, orphan_max_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(reason, adminId != null ? 'admin' : 'scheduler', adminId, start, tip,
          before.total, before.spendable, phantom.checked ? phantom.count : null,
          phantom.checked ? phantom.amount : null, orphanMax == null ? null : orphanMax).lastInsertRowid);
        let ok = false;
        let error = null;
        try {
          await this.wallet.scan(start, { timeoutMs: SCAN_TIMEOUT_MS });
          ok = true;
        } catch (e) {
          error = String((e && e.message) || e).slice(0, 300);
        }
        const after = await this._balance();
        this.db.prepare(
          `UPDATE wallet_scans SET finished_at = unixepoch(), ok = ?, error = ?, total_after = ?, spendable_after = ?
            WHERE id = ?`
        ).run(ok ? 1 : 0, error, after.total, after.spendable, id);
        const row = this.db.prepare('SELECT * FROM wallet_scans WHERE id = ?').get(id);
        if (ok) {
          this._dueSince = null;
          this._phantomRequested = false;
          this.s._resolveAlert('wallet_scan_overdue');
          console.log(`[wallet-scan] ${reason} scan from height ${start} done — spendable ` +
            `${before.spendable} → ${after.spendable} GRIN, total ${before.total} → ${after.total} GRIN`);
          const left = await this.checkPhantoms(true);
          // What the scan left named as phantom: the drain detector credits only the part of the
          // scan's drop it did NOT name (lib/alert-monitor.js checkMoneyIntegrity).
          if (left && left.checked) {
            this.db.prepare('UPDATE wallet_scans SET phantom_after = ? WHERE id = ?').run(left.amount, id);
          }
          if (left && left.checked && left.count > 0) {
            try {
              this.s._rollingAlert('wallet_phantoms_persist', 'warning',
                `A wallet scan just finished, yet the wallet still counts ${left.count} reward${left.count === 1 ? '' : 's'} of orphaned ` +
                `blocks (${left.amount} GRIN) as spendable. Either the node did not answer during the scan's refresh, or a pool ` +
                'block is recorded as orphaned when it is not (check it on the explorer). The next phantom-triggered scan waits ' +
                `${PHANTOM_RESCAN_S / 3600} h; "Scan wallet now" runs one at once.`,
                { count: left.count, amount: left.amount, coins: left.coins.slice(0, 20) });
            } catch (e) { /* the next check retries */ }
          } else {
            this.s._resolveAlert('wallet_phantoms_persist');
          }
        } else {
          console.error(`[wallet-scan] ${reason} scan from height ${start} FAILED: ${error}`);
          const n = this._failuresSinceOk();
          if (n >= SCAN_FAIL_ALERT) {
            try {
              this.s._rollingAlert('wallet_scan_overdue', 'warning',
                `The pool wallet scan has failed ${n} times in a row (last: ${error}). Phantom coins from orphaned ` +
                'blocks stay spendable until a scan succeeds.', { failures: n, error });
            } catch (e) { /* the next failure retries */ }
          }
        }
        return { ran: true, ok, row };
      });
    } finally {
      this._running = false;
    }
  }

  async _balance() {
    try {
      const s = await this.wallet.getBalance(false);
      const info = Array.isArray(s) ? s[1] : (s || {});
      return { total: r9(Number(info.total) / 1e9), spendable: r9(Number(info.amount_currently_spendable) / 1e9) };
    } catch (e) {
      return { total: null, spendable: null };
    }
  }

  // Admin view: the last scans, what is due, and the last phantom check.
  status(limit = 10) {
    const rows = this.db.prepare('SELECT * FROM wallet_scans ORDER BY id DESC LIMIT ?').all(Math.min(Math.max(limit, 1), 50));
    return {
      available: this._canScan(),
      running: this._running,
      due_since: this._dueSince,
      phantom: this.lastPhantom ? { checked: this.lastPhantom.checked, count: this.lastPhantom.count,
        amount: this.lastPhantom.amount, spendable_amount: this.lastPhantom.spendable_amount } : null,
      scans: rows,
    };
  }
}

module.exports = WalletScanner;
module.exports.SCAN_WINDOW_BLOCKS = SCAN_WINDOW_BLOCKS;
module.exports.ORPHAN_SCAN_DEPTH = ORPHAN_SCAN_DEPTH;
module.exports.RETRY_AFTER_FAIL_S = RETRY_AFTER_FAIL_S;
module.exports.SCAN_FAIL_ALERT = SCAN_FAIL_ALERT;
module.exports.PHANTOM_RESCAN_S = PHANTOM_RESCAN_S;
module.exports.INFLIGHT_WAIT_S = INFLIGHT_WAIT_S;
