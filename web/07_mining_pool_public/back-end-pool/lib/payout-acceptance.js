/**
 * Does the NODE hold a paid payout's transaction? The "marked paid but not mined" watchdog used to
 * trust grin-wallet's own log, and grin-wallet v5.5.1 prints "post_tx: successfully posted tx"
 * for a transaction the node did not take: mainnet payout #69 was reposted with that line
 * while the node's tx pool never held its kernel, because one input was the reward of an orphaned
 * block (lib/phantom-coins.js). This asks the node instead.
 *
 * Per paid, kernel-less payout, from ACCEPT_CHECK_AFTER_S after it was paid, at most every
 * ACCEPT_CHECK_EVERY_S per row and ACCEPT_MAX_PER_TICK rows per pass:
 *   1. the node must be trustworthy (WithdrawalScheduler._trustedNodeTip): synced, peered,
 *      advancing — otherwise no conclusion at all;
 *   2. its kernel (the wallet tx-log TxSent entry's kernel_excess, written at finalize) on chain
 *      (get_kernel, bounded below by _kernelMinHeight) → fine, the wallet will confirm it;
 *   3. in the node's tx pool → fine, it is waiting for a block;
 *   4. neither → the pool reposts it with fluff at the watchdog's normal pace
 *      (WithdrawalScheduler._repostUnmined: at most once per REPOST_EVERY_S, MAX_REPOSTS in all)
 *      and every repost of a paid row is followed by this same check. A node that does not hold a
 *      transaction the pool has JUST fluffed to it refused it: one rejection.
 * REJECT_VERDICT CONSECUTIVE rejections — no "on chain" or "in the pool" reading between them — →
 * 'rejected': no more automatic reposts, a CRITICAL payout_rejected alert, and — once — the inputs
 * the chain does not hold are named (get_stored_tx → its input commitments → get_outputs). The
 * journal ('node-check:' withdrawal events) records state CHANGES and every rejection, so the
 * verdict survives a restart without a row per 10-minute look. While payouts are frozen it only
 * looks (no repost), so a "not in the node" reads 'not_in_pool' and never becomes a verdict.
 *
 * Requirement: the pool wallet must post to the SAME node the pool asks here (`check_node_api_http_addr`
 * in the wallet's grin-wallet.toml = the pool's node_api_url, e.g. http://127.0.0.1:3413). If the
 * wallet posted to another node, "this node does not hold it" would say nothing about the post.
 *
 * Moves no money, changes no status: the remedy (cancel in the wallet, then Reverse to miner) is
 * the operator's. Any doubt — an untrusted node, a node error, an entry without a kernel, an
 * unreadable stored tx — gives no verdict and no escalation.
 */

const ACCEPT_CHECK_AFTER_S = 600;
const ACCEPT_CHECK_EVERY_S = 600;
const ACCEPT_MAX_PER_TICK = 3;
const REJECT_VERDICT = 2;
const KERNEL_RE = /^[0-9a-f]{66}$/i;

// Event-note prefixes the counts key on. Renaming one changes when a payout reads 'rejected'.
const NOTE = {
  onChain: 'node-check: on chain',
  inPool: 'node-check: in the node tx pool',
  notInNode: 'node-check: not in the node',
  absentAfterRepost: 'node-check: absent after repost',
  rejected: 'node-check: REJECTED',
  missing: 'node-check: missing inputs',
};

class PayoutAcceptance {
  constructor(scheduler) {
    this.s = scheduler;
    this.db = scheduler.db;
    this._rejected = null;
    // When each row was last looked at (unix s). In memory: the journal keeps only state changes,
    // so it cannot pace the looks. After a restart every row is looked at once, then paced again.
    this._lastLook = new Map();
  }

  _journal(w, note) {
    try {
      this.db.prepare(
        `INSERT INTO withdrawal_events (withdrawal_id, from_status, to_status, triggered_by, note)
         VALUES (?, 'confirmed', 'confirmed', 'scheduler', ?)`
      ).run(w.id, note);
    } catch (e) { /* best-effort; the next check re-journals */ }
  }

  _lastCheckAt(id) {
    return this._lastLook.get(Number(id)) || 0;
  }

  // The id of the row's latest "the node holds it" reading (on chain or in the pool), or 0.
  _lastPositiveId(id) {
    return Number(this.db.prepare(
      'SELECT MAX(id) AS m FROM withdrawal_events WHERE withdrawal_id = ? AND (note LIKE ? OR note LIKE ?)'
    ).get(id, `${NOTE.onChain}%`, `${NOTE.inPool}%`).m) || 0;
  }

  // Rejections since the latest positive reading: only a run of refusals counts toward the verdict.
  _consecutiveRejections(id) {
    return this.db.prepare(
      'SELECT COUNT(*) AS n FROM withdrawal_events WHERE withdrawal_id = ? AND note LIKE ? AND id > ?'
    ).get(id, `${NOTE.absentAfterRepost}%`, this._lastPositiveId(id)).n;
  }

  // Journal a reading only when it differs from the row's latest node-check note.
  _journalState(w, prefix, note) {
    const last = this.db.prepare(
      "SELECT note FROM withdrawal_events WHERE withdrawal_id = ? AND note LIKE 'node-check:%' ORDER BY id DESC LIMIT 1"
    ).get(w.id);
    if (last && last.note.startsWith(prefix)) return;
    this._journal(w, note);
  }

  // Paid, kernel-less rows with a REJECTED verdict after their latest positive reading. Cached per
  // pass; read from the journal on first use after a restart.
  rejectedIds() {
    if (!this._rejected) this._refreshRejected();
    return this._rejected;
  }

  isRejected(id) { return this.rejectedIds().has(Number(id)); }

  _refreshRejected() {
    const rows = this.db.prepare(
      `SELECT w.id FROM withdrawals w
        WHERE w.status = 'confirmed' AND w.kernel_excess IS NULL
          AND EXISTS (SELECT 1 FROM withdrawal_events e
                WHERE e.withdrawal_id = w.id AND e.note LIKE ?
                  AND e.id > COALESCE((SELECT MAX(p.id) FROM withdrawal_events p
                                        WHERE p.withdrawal_id = w.id AND (p.note LIKE ? OR p.note LIKE ?)), 0))`
    ).all(`${NOTE.rejected}%`, `${NOTE.onChain}%`, `${NOTE.inPool}%`);
    this._rejected = new Set(rows.map((r) => Number(r.id)));
  }

  // The latest node-check reading for a paid row, for the admin chain state: 'not_in_pool' when
  // the last look found the node without it and no verdict followed (e.g. while frozen).
  lastReading(id) {
    const r = this.db.prepare(
      "SELECT note FROM withdrawal_events WHERE withdrawal_id = ? AND note LIKE 'node-check:%' ORDER BY id DESC LIMIT 1"
    ).get(id);
    if (!r) return null;
    if (r.note.startsWith(NOTE.notInNode)) return 'not_in_pool';
    if (r.note.startsWith(NOTE.inPool)) return 'in_pool';
    return null;
  }

  // One pass over the paid rows, off the watchdog's tx-log read (`txs`). Never throws.
  async run(txs) {
    try {
      const n = this.s.grinNode;
      if (!n || typeof n.findKernel !== 'function' || typeof n.mempoolHasKernel !== 'function') return;
      if (!Array.isArray(txs)) return;
      const now = Math.floor(Date.now() / 1000);
      const sent = new Map();
      for (const t of txs) {
        if (t && t.tx_slate_id && String(t.tx_type || '') === 'TxSent' && !t.confirmed) sent.set(String(t.tx_slate_id), t);
      }
      this._refreshRejected();
      const rows = this.db.prepare(
        `SELECT id, grin_address, amount, method, slate_id, created_at, COALESCE(confirmed_at, created_at) AS paid_at
           FROM withdrawals
          WHERE status = 'confirmed' AND kernel_excess IS NULL AND slate_id IS NOT NULL
            AND COALESCE(confirmed_at, created_at) <= ? AND created_at >= ?
          ORDER BY id ASC LIMIT 200`
      ).all(now - ACCEPT_CHECK_AFTER_S, now - 30 * 86400);
      let done = 0;
      for (const w of rows) {
        if (done >= ACCEPT_MAX_PER_TICK) break;
        if (this._rejected.has(Number(w.id))) continue;
        if (now - this._lastCheckAt(w.id) < ACCEPT_CHECK_EVERY_S) continue;
        const entry = sent.get(String(w.slate_id));
        if (!entry || !KERNEL_RE.test(String(entry.kernel_excess || ''))) continue;
        done++;
        const r = await this.check(w, entry, { afterRepost: false });
        // Only a reading starts the spacing: an untrusted node or a node error is asked again next pass.
        if (r !== 'unknown') this._lastLook.set(Number(w.id), now);
        if (r === 'absent' && !this.s.isFrozen()) {
          await this.s._repostUnmined([{ w, tx: entry }], now, 'confirmed');
        }
      }
      this._refreshRejected();
      this._raiseRejectedAlert();
    } catch (e) {
      console.warn(`[accept] pass skipped: ${e.message}`);
    }
  }

  // Ask the node about one paid row. → 'on_chain' | 'in_pool' | 'absent' | 'unknown'.
  // afterRepost: the pool fluffed this transaction to the node a moment ago, so 'absent' is a
  // rejection, counted toward the verdict.
  async check(w, entry, { afterRepost }) {
    const kernel = String((entry && entry.kernel_excess) || '');
    if (!KERNEL_RE.test(kernel)) return 'unknown';
    const tip = await this.s._trustedNodeTip();
    if (!tip.ok) return 'unknown';
    const n = this.s.grinNode;
    let k;
    try { k = await n.findKernel(kernel, this.s._kernelMinHeight(tip.height, w)); } catch (e) { return 'unknown'; }
    if (k && k.found) {
      this._journalState(w, NOTE.onChain, `${NOTE.onChain}${k.height != null ? ` at height ${k.height}` : ''} (kernel ${kernel.slice(0, 12)}…)`);
      return 'on_chain';
    }
    let p;
    try { p = await n.mempoolHasKernel(kernel); } catch (e) { return 'unknown'; }
    if (p && p.present) {
      this._journalState(w, NOTE.inPool, `${NOTE.inPool} (${p.size} entries)`);
      return 'in_pool';
    }
    if (!afterRepost) {
      this._journalState(w, NOTE.notInNode, `${NOTE.notInNode} — neither on chain nor in its tx pool (kernel ${kernel.slice(0, 12)}…)` +
        (this.s.isFrozen() ? '; payouts are frozen, so no repost' : '; the next repost is checked'));
      return 'absent';
    }
    const count = this._consecutiveRejections(w.id) + 1;
    this._journal(w, `${NOTE.absentAfterRepost} (${count}/${REJECT_VERDICT}) — the node does not hold the transaction ` +
      'the pool just fluffed to it');
    if (count >= REJECT_VERDICT) await this._verdict(w, entry);
    return 'absent';
  }

  async _verdict(w, entry) {
    const missing = await this._missingInputs(entry);
    this._journal(w, `${NOTE.rejected} — the node refused this payout's transaction ${REJECT_VERDICT} times; ` +
      'no more automatic reposts');
    if (missing) {
      this._journal(w, `${NOTE.missing} (${missing.missing.length} of ${missing.inputs}): ` +
        `${missing.missing.slice(0, 10).join(', ')}${missing.missing.length > 10 ? ', …' : ''}`);
    }
    console.error(`⚠️  [accept] withdrawal ${w.id}: the node will not accept its transaction (tx log ${entry.id})` +
      (missing ? ` — ${missing.missing.length} input(s) not on chain` : ''));
  }

  // The stored tx's inputs the chain does not hold as unspent, or null when it cannot tell.
  // get_stored_tx → V4 slate `coms`: inputs carry no range proof `p` (grin-wallet slate.rs).
  async _missingInputs(entry) {
    const wallet = this.s.wallet;
    const n = this.s.grinNode;
    if (!wallet || typeof wallet.getStoredTx !== 'function' || !n || typeof n.unspentOf !== 'function') return null;
    try {
      const slate = await wallet.getStoredTx(Number(entry.id));
      const coms = slate && Array.isArray(slate.coms) ? slate.coms : null;
      if (!coms) return null;
      const inputs = coms.filter((c) => c && c.c && !c.p).map((c) => String(c.c).toLowerCase());
      if (!inputs.length) return null;
      const unspent = await n.unspentOf(inputs);
      return { inputs: inputs.length, missing: inputs.filter((c) => !unspent.has(c)) };
    } catch (e) {
      return null;
    }
  }

  // ONE rolling critical alert while any paid row is rejected; resolved by the first pass that
  // finds none (the row reversed, or mined after all).
  _raiseRejectedAlert() {
    const ids = [...this._rejected];
    if (!ids.length) { this.s._resolveAlert('payout_rejected'); return; }
    const rows = ids.slice(0, 20).map((id) => {
      const w = this.db.prepare('SELECT id, amount, method, slate_id, wallet_tx_id FROM withdrawals WHERE id = ?').get(id);
      const m = this.db.prepare(
        'SELECT note FROM withdrawal_events WHERE withdrawal_id = ? AND note LIKE ? ORDER BY id DESC LIMIT 1'
      ).get(id, `${NOTE.missing}%`);
      return { ...w, missing_inputs: m ? m.note.slice(NOTE.missing.length).replace(/^\s*/, '') : null };
    });
    const lines = rows.map((r) => `#${r.id} ${r.method || 'tor'} ${r.amount} GRIN` +
      (r.wallet_tx_id != null ? ` (wallet tx #${r.wallet_tx_id})` : '') +
      (r.missing_inputs ? ` — missing inputs ${r.missing_inputs}` : ''));
    try {
      this.s._rollingAlert('payout_rejected', 'critical',
        `${ids.length} paid payout${ids.length === 1 ? '' : 's'} the node will NOT accept — likely a spent or missing input ` +
        `(e.g. the reward of an orphaned block): ${lines.join(' · ')}. The miner was NOT paid. Cancel the transaction in ` +
        'the pool wallet (grin-wallet cancel -i <wallet tx id>), then use "Reverse to miner" in Admin → Payments.',
        { rows });
    } catch (e) { console.error(`[accept] failed to record payout_rejected alert: ${e.message}`); }
  }
}

module.exports = PayoutAcceptance;
module.exports.NOTE = NOTE;
module.exports.REJECT_VERDICT = REJECT_VERDICT;
module.exports.ACCEPT_CHECK_AFTER_S = ACCEPT_CHECK_AFTER_S;
module.exports.ACCEPT_CHECK_EVERY_S = ACCEPT_CHECK_EVERY_S;
