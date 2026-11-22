/**
 * Reconciliation — the pool's custodial money statement, computed once and shared by both the
 * admin endpoint (GET /api/admin/reconciliation) and the AlertMonitor money detectors.
 *
 * Three layers:
 *   1. Coverage — does the on-chain wallet hold at least what the ledger owes? LIQUID (spendable
 *      coins vs currently-withdrawable balances = can we pay now) vs FULL (HELD = total + locked,
 *      incl. maturing coinbase and in-flight payouts' inputs, vs everything owed = long-run
 *      solvency). Both gaps are net of payout network fees (withdrawals.fee) the ledger has
 *      not booked yet — a sender-paid cost booked to the pool_fee bucket only when the operator
 *      withdraws revenue (fee_booked tracks how much of each row is booked).
 *   2. Flow statement — external money IN (block rewards, fee, top-ups, admin injects) vs OUT
 *      (confirmed payouts, orphan clawbacks) over lifetime / 7d / 24h.
 *   3. Integrity invariant — SUM(balance+locked) across ALL accounts must equal the net of the
 *      append-only ledger (Σcredit − Σdebit − Σ non-withdrawal reversals). Any drift means a
 *      balance moved without a ledger row (bug or tampering).
 *
 * Ledger source: raw balance_log is kept for balance_log_keep_days (min 45d) and then pruned
 * AFTER being rolled into the never-pruned balance_log_daily (see lib/ledger-rollup.js).
 * Lifetime sums here therefore read rollup(day < H) + raw(created_at >= H), where H is the
 * rollup horizon — exact at every prune state. Short windows (7d/24h/30d) sit inside the raw
 * floor and read raw only.
 */

const { getHorizon } = require('./ledger-rollup');
const { detectPhantomCoins } = require('./phantom-coins');

const TOL = 1e-6;
const r9 = (v) => parseFloat((Number(v) || 0).toFixed(9));

// Compute the full statement. `wallet` is the Owner-API client (may be null / unreachable);
// pass forceRefresh=true to force a fresh wallet→node output scan (slow) vs the cached balance.
async function computeReconciliation(db, wallet, forceRefresh = true) {
  const now = Math.floor(Date.now() / 1000);
  const H = getHorizon(db); // balance_log_daily covers created_at < H; 0 = no rollup yet

  // External money flow over a window (cutoff=0 → lifetime). Internal transfers
  // (fee_cut / donation / streak / join_bonus / jackpot / prize_award / withdrawal lock)
  // net to zero across accounts and are excluded from IN/OUT. A REVERSED paid payout
  // (WithdrawalScheduler.reversePaidPayout) never left the wallet: its credit/withdrawal_reversed
  // cancels its debit/withdrawal inside `payouts`, so paid-to-miners stays what really went out.
  const FLOW_CASES = (amt) => `
      COALESCE(SUM(CASE WHEN event_type='credit'   AND reference_type='block'        THEN ${amt} END),0) AS in_block,
      COALESCE(SUM(CASE WHEN event_type='credit'   AND reference_type='pool_fee'     THEN ${amt} END),0) AS in_fee,
      COALESCE(SUM(CASE WHEN event_type='credit'   AND reference_type='admin_inject' THEN ${amt} END),0) AS in_inject,
      COALESCE(SUM(CASE WHEN event_type='credit'   AND reference_type='topup'        THEN ${amt} END),0) AS in_topup,
      COALESCE(SUM(CASE WHEN event_type='debit'    AND reference_type='withdrawal'   THEN ${amt}
                        WHEN event_type='credit'   AND reference_type='withdrawal_reversed' THEN -${amt} END),0) AS out_payout,
      COALESCE(SUM(CASE WHEN event_type='debit'    AND reference_type='operator_withdrawal' THEN ${amt} END),0) AS out_operator,
      COALESCE(SUM(CASE WHEN event_type='reversal' AND reference_type='block'        THEN ${amt} END),0) AS out_orphan`;
  const flowStmt = db.prepare(
    `SELECT ${FLOW_CASES('amount')} FROM balance_log WHERE created_at >= ?`
  );
  const flowDailyStmt = db.prepare(
    `SELECT ${FLOW_CASES('total_amount')} FROM balance_log_daily WHERE day < ?`
  );
  const payoutFeeStmt = db.prepare(
    `SELECT COALESCE(SUM(fee),0) AS fees FROM withdrawals WHERE status='confirmed' AND confirmed_at >= ?`
  );
  const flow = (cutoff) => {
    // Lifetime (cutoff=0): rollup(day < H) + raw(>= H). Windowed (7d/24h): raw only —
    // those windows sit far inside the raw keep floor (45d).
    let f;
    if (cutoff === 0 && H > 0) {
      const a = flowDailyStmt.get(H);
      const b = flowStmt.get(H);
      f = {};
      for (const k of Object.keys(b)) f[k] = (a[k] || 0) + (b[k] || 0);
    } else {
      f = flowStmt.get(cutoff);
    }
    const fees = payoutFeeStmt.get(cutoff).fees;
    const inTotal = f.in_block + f.in_fee + f.in_inject + f.in_topup;
    // Operator revenue withdrawals are real coins leaving the wallet, so they are OUT — but on
    // their own line: `payouts` means paid to miners, and the payments page reads it that way.
    const outTotal = f.out_payout + f.out_operator + f.out_orphan;
    return {
      in: { block_rewards: r9(f.in_block), pool_fee: r9(f.in_fee), admin_inject: r9(f.in_inject),
            prize_topup: r9(f.in_topup), total: r9(inTotal) },
      out: { payouts: r9(f.out_payout), operator_withdrawals: r9(f.out_operator),
             payout_network_fees: r9(fees), orphan_clawback: r9(f.out_orphan),
             total: r9(outTotal) },
      net: r9(inTotal - outTotal),
    };
  };

  // ── Wallet side (on-chain = source of truth for coins) ──
  let walletReachable = false;
  let walletBalance = { total: 0, held: 0, spendable: 0, locked: 0, immature: 0,
                        awaiting_confirmation: 0, awaiting_finalization: 0 };
  const scanBefore = wallet ? { gen: wallet.scanGeneration || 0, running: !!wallet.scanRunning } : { gen: 0, running: false };
  if (wallet && typeof wallet.getBalance === 'function') {
    try {
      const summary = await wallet.getBalance(forceRefresh);
      const info = Array.isArray(summary) ? summary[1] : (summary || {});
      walletBalance = {
        total: Number(info.total || 0) / 1e9,
        spendable: Number(info.amount_currently_spendable || 0) / 1e9,
        locked: Number(info.amount_locked || 0) / 1e9,
        immature: Number(info.amount_immature || 0) / 1e9,
        awaiting_confirmation: Number(info.amount_awaiting_confirmation || 0) / 1e9,
        awaiting_finalization: Number(info.amount_awaiting_finalization || 0) / 1e9,
      };
      // HELD = total + locked: every coin this wallet has not yet seen leave on chain.
      // grin-wallet v5.5.0 `retrieve_info` (min_conf 1, as getBalance passes) puts a payout's
      // inputs in `amount_locked` and its change in `amount_awaiting_finalization`, and `total`
      // counts NEITHER — so from the moment a payout locks its inputs until it is mined, `total`
      // falls by the WHOLE input value (amount + fee + change), not by what was sent. The ledger
      // still owes that amount (balance_locked), so comparing `total` reads every in-flight
      // payout as a shortfall and auto-freezes the pool (two miners withdrawing their full balance
      // at once is enough). Change is NOT added: it is part of the locked inputs.
      // Residual, on the SAFE side: a Tor payout the ledger already debited (confirmed at send)
      // but the chain has not mined still counts in `locked`, so HELD over-reads by amount + fee
      // until it mines — a brief over-coverage, never a false freeze.
      walletBalance.held = walletBalance.total + walletBalance.locked;
      walletReachable = true;
    } catch (e) { walletReachable = false; }
  }

  // Phantom coins (lib/phantom-coins.js): rewards of ORPHANED pool blocks the wallet still counts
  // as Unspent. They sit in `total` and `held` (and in `spendable` once past maturity) but are not
  // coins — a payout that selects one never mines — so they are taken out of the wallet side here.
  // Left in, they would hide a real shortfall of the same size from the coverage checks, and the
  // wallet scan that finally removes them would read as a wallet drop. The raw figures stay in
  // the payload. A wallet whose outputs cannot be listed gives checked:false and no adjustment.
  // Locked phantoms (inputs of a payout that can never mine) are in `locked`, so they come out of
  // held too. `consistent` is false when a wallet scan started or ended between the balance read
  // and the output list (WalletAPI.scanGeneration): the two reads then describe different wallets,
  // and the drain detector skips that one comparison rather than read the gap as a drop.
  let phantom = { checked: false, orphan_heights: 0, count: 0, amount: 0, spendable_amount: 0, locked_amount: 0, consistent: true };
  if (walletReachable) {
    const p = await detectPhantomCoins(db, wallet);
    const scanAfter = wallet ? { gen: wallet.scanGeneration || 0, running: !!wallet.scanRunning } : { gen: 0, running: false };
    phantom = { checked: p.checked, orphan_heights: p.orphan_heights, count: p.count, amount: p.amount,
      spendable_amount: p.spendable_amount, locked_amount: p.locked_amount,
      consistent: !scanBefore.running && !scanAfter.running && scanBefore.gen === scanAfter.gen };
    if (p.checked && (p.count > 0 || p.locked_amount > 0)) {
      walletBalance.total_raw = walletBalance.total;
      walletBalance.held_raw = walletBalance.held;
      walletBalance.spendable_raw = walletBalance.spendable;
      walletBalance.total -= p.amount;
      walletBalance.held -= p.amount + p.locked_amount;
      walletBalance.spendable -= p.spendable_amount;
    }
  }

  // The wallet is read FIRST, and every DB read below runs with no await between them.
  // getBalance(refresh) is a slow wallet→node scan; while it is awaited the event loop runs
  // the block monitor, and a matured reward credited mid-scan lands in balance_log but not
  // in an account total already read — a phantom integrity drift of exactly one reward,
  // which auto-freezes payouts.
  // ── Ledger side (SQLite = source of truth for who is owed what) ──
  const ledger = db.prepare(
    `SELECT COALESCE(SUM(balance),0) AS sum_balance, COALESCE(SUM(balance_locked),0) AS sum_locked,
            COUNT(*) AS accounts FROM miner_accounts`
  ).get();
  const minerSpendable = db.prepare(
    `SELECT COALESCE(SUM(balance),0) AS s FROM miner_accounts WHERE grin_address NOT IN ('pool_fee','prize_pool')`
  ).get().s;
  // tor_held counts like tor_sending: its amount is still locked, and its one send
  // may have left the wallet — so it explains a wallet drop exactly as an in-flight send does.
  const pending = db.prepare(
    `SELECT COALESCE(SUM(amount),0) AS amt, COUNT(*) AS cnt FROM withdrawals
     WHERE status IN ('tor_checking','tor_sending','tor_held','retry_scheduled','slatepack_pending','finalizing')`
  ).get();

  // Bucket detail (donation + fee → contest budget). Lifetime per-address sums —
  // composite (rollup keeps grin_address as a dimension, so these stay exact).
  const composite = (rawSql, dailySql, params) => {
    const raw = db.prepare(rawSql).get(...params, H);
    if (H <= 0) return raw;
    const agg = db.prepare(dailySql).get(...params, H);
    const out = {};
    for (const k of Object.keys(raw)) out[k] = (raw[k] || 0) + (agg[k] || 0);
    return out;
  };
  // 'pool_fee'   = the percentage cut of each block reward (rewards.js)
  // 'withdrawal_fee' = the flat per-withdrawal fee (withdrawal-scheduler.js, on confirm)
  // Both land in the same pseudo-account and are both fee income, so `collected` counts both.
  // Neither is external money IN (see FLOW_CASES) — they are internal transfers of GRIN the
  // pool already held, so they are intentionally absent from the flow statement's in/out.
  // 'network_fee' = payout chain fees booked against the bucket (WithdrawalScheduler
  // _bookNetworkFees, in each revenue withdrawal); 'operator_withdrawal' = revenue sent out.
  // A reversed paid payout hands its flat fee back to the miner (debit/withdrawal_fee_reversed)
  // and un-books its chain fee if a revenue withdrawal had booked it (credit/network_fee_reversed):
  // the cancelled transaction paid neither, so both net out of these figures.
  const FEE_CASES = (amt) => `
    SELECT COALESCE(SUM(CASE WHEN event_type='credit' AND reference_type IN ('pool_fee','withdrawal_fee') THEN ${amt}
                             WHEN event_type='debit'  AND reference_type='withdrawal_fee_reversed' THEN -${amt} END),0) AS collected,
           COALESCE(SUM(CASE WHEN event_type='debit'  AND reference_type='fee_cut'  THEN ${amt} END),0) AS diverted,
           COALESCE(SUM(CASE WHEN event_type='debit'  AND reference_type='network_fee' THEN ${amt}
                             WHEN event_type='credit' AND reference_type='network_fee_reversed' THEN -${amt} END),0) AS network_booked,
           COALESCE(SUM(CASE WHEN event_type='debit'  AND reference_type='operator_withdrawal' THEN ${amt} END),0) AS withdrawn`;
  const feeAgg = composite(
    `${FEE_CASES('amount')} FROM balance_log WHERE grin_address='pool_fee' AND created_at >= ?`,
    `${FEE_CASES('total_amount')} FROM balance_log_daily WHERE grin_address='pool_fee' AND day < ?`,
    []
  );
  const PRIZE_CASES = (amt) => `
    SELECT COALESCE(SUM(CASE WHEN event_type='credit'   THEN ${amt} END),0) AS funded,
           COALESCE(SUM(CASE WHEN event_type='debit'    THEN ${amt} END),0) AS awarded,
           COALESCE(SUM(CASE WHEN event_type='credit' AND reference_type='fee_cut'  THEN ${amt} END),0) AS from_fee,
           COALESCE(SUM(CASE WHEN event_type='credit' AND reference_type='donation' THEN ${amt} END),0) AS from_donations,
           COALESCE(SUM(CASE WHEN event_type='credit' AND reference_type='topup'    THEN ${amt} END),0) AS from_topups,
           COALESCE(SUM(CASE WHEN event_type='credit' AND reference_type='dormant'  THEN ${amt} END),0) AS from_dormant`;
  const prizeAgg = composite(
    `${PRIZE_CASES('amount')} FROM balance_log WHERE grin_address='prize_pool' AND created_at >= ?`,
    `${PRIZE_CASES('total_amount')} FROM balance_log_daily WHERE grin_address='prize_pool' AND day < ?`,
    []
  );
  // SUM(), not a bare column: the operator pseudo-accounts are created lazily (first fee cut /
  // first prize credit), so on a fresh pool the row does NOT exist yet and `.get()` returns
  // undefined — COALESCE only covers a NULL column, never a missing ROW. Dereferencing that
  // throws inside computeReconciliation, AlertMonitor swallows it as "Money reconciliation
  // failed", and the invariant guarding the money silently never runs on a new install. An
  // aggregate with no GROUP BY always yields exactly one row, matching `minerSpendable` above.
  const feeBalance = db.prepare(`SELECT COALESCE(SUM(balance),0) AS b FROM miner_accounts WHERE grin_address='pool_fee'`).get().b;
  const prizeBalance = db.prepare(`SELECT COALESCE(SUM(balance),0) AS b FROM miner_accounts WHERE grin_address='prize_pool'`).get().b;

  // Immature block rewards — found but not yet matured/distributed, so NOT in `owed` yet.
  const immatureBlocks = db.prepare(
    `SELECT COUNT(*) AS cnt, COALESCE(SUM(reward),0) AS reward_sum FROM blocks WHERE status='immature'`
  ).get();

  // ── Integrity invariant: account totals vs net of the append-only log ──
  // Composite over rollup + raw. Stays exact after raw pruning because pruning is
  // verify-before-delete against the same rollup this reads (lib/ledger-rollup.js).
  const INV_CASES = (amt) => `
    SELECT COALESCE(SUM(CASE WHEN event_type='credit' THEN ${amt}
                             WHEN event_type='debit'  THEN -${amt}
                             WHEN event_type='reversal' AND reference_type != 'withdrawal' THEN -${amt}
                             ELSE 0 END),0) AS expected_total`;
  const inv = composite(
    `${INV_CASES('amount')} FROM balance_log WHERE created_at >= ?`,
    `${INV_CASES('total_amount')} FROM balance_log_daily WHERE day < ?`,
    []
  );
  const ledgerTotal = ledger.sum_balance + ledger.sum_locked;
  const integrity_drift = r9(ledgerTotal - inv.expected_total);

  // ── Coverage (wallet vs ledger) ──
  // Network fees are sender-paid in Grin: each confirmed payout spends amount + fee from the
  // wallet while the ledger debits only amount, so the wallet legitimately holds Σ(recorded
  // fees) less than raw owed. Add them back so the gap measures only the UNEXPLAINED shortfall
  // — otherwise accumulated fees slowly drag the gap negative and false-trip the
  // coverage_shortfall auto-freeze (or mask a small real shortfall of the same size).
  // Only the fees NOT yet booked (fee − fee_booked): a booked fee has already been debited from
  // the pool_fee bucket (a 'network_fee' ledger row), so `owed` already fell by it — adding it
  // back too would count it twice and hide a real shortfall of the same size.
  const network_fees_paid = payoutFeeStmt.get(0).fees;
  const network_fees_unbooked = db.prepare(
    `SELECT COALESCE(SUM(fee - fee_booked),0) AS s FROM withdrawals WHERE status='confirmed' AND fee > fee_booked`
  ).get().s;
  const spendableOwed = ledger.sum_balance;   // withdrawable now (incl. operator buckets)
  const totalOwed = ledgerTotal;
  const coverage_liquid_gap = r9(walletBalance.spendable - spendableOwed + network_fees_unbooked);
  // HELD, not `total` — see walletBalance.held above: `total` drops by a payout's whole inputs
  // while it is in flight, which reads every concurrent payout as an under-funded pool.
  const coverage_full_gap = r9(walletBalance.held - totalOwed + network_fees_unbooked);
  const locked_drift = r9(ledger.sum_locked - pending.amt);

  return {
    timestamp: new Date().toISOString(),
    wallet: { reachable: walletReachable, ...Object.fromEntries(
      Object.entries(walletBalance).map(([k, v]) => [k, r9(v)])), phantom },
    ledger: {
      spendable_owed: r9(spendableOwed),
      locked_owed: r9(ledger.sum_locked),
      total_owed: r9(totalOwed),
      miner_spendable: r9(minerSpendable),
      accounts: ledger.accounts,
      buckets: {
        pool_fee: {
          balance: r9(feeBalance),
          collected: r9(feeAgg.collected),
          diverted_to_prizes: r9(feeAgg.diverted),
          // Payout chain fees: already debited from the bucket, and still waiting to be.
          network_fees_booked: r9(feeAgg.network_booked),
          network_fees_unbooked: r9(network_fees_unbooked),
          // What the operator could withdraw now (the bucket net of the unbooked fees).
          available: r9(Math.max(0, feeBalance - network_fees_unbooked)),
          // Revenue actually sent to the operator's wallet ('operator_withdrawal' debits). Read
          // directly, never derived as collected − diverted − balance: that counts any other
          // debit (booked network fees among them) as "realized".
          operator_realized: r9(feeAgg.withdrawn),
        },
        prize_pool: {
          balance: r9(prizeBalance),
          funded: r9(prizeAgg.funded),
          awarded: r9(prizeAgg.awarded),
          from_fee: r9(prizeAgg.from_fee),
          from_donations: r9(prizeAgg.from_donations),
          from_topups: r9(prizeAgg.from_topups),
          from_dormant: r9(prizeAgg.from_dormant),
        },
      },
    },
    immature_blocks: { count: immatureBlocks.cnt, reward_sum: r9(immatureBlocks.reward_sum) },
    pending_withdrawals: { count: pending.cnt, amount: r9(pending.amt) },
    flows: { lifetime: flow(0), d7: flow(now - 7 * 86400), d1: flow(now - 86400) },
    checks: {
      network_fees_paid: r9(network_fees_paid),
      network_fees_unbooked: r9(network_fees_unbooked),
      coverage_liquid_gap,
      coverage_liquid_ok: !walletReachable ? null : coverage_liquid_gap >= -TOL,
      coverage_full_gap,
      coverage_full_ok: !walletReachable ? null : coverage_full_gap >= -TOL,
      locked_drift,
      locked_ok: Math.abs(locked_drift) <= TOL,
      integrity_drift,
      integrity_ok: Math.abs(integrity_drift) <= TOL,
    },
  };
}

/**
 * Wallet-send audit — the DIRECT out-of-band-send detector. Reads the wallet's OWN transaction
 * log (retrieve_txs) and matches every confirmed OUTBOUND send against the pool's withdrawals
 * table. Any confirmed send that matches no pool withdrawal is an out-of-band `grin-wallet send`
 * (operator sweep, or theft) — invisible to the SQLite ledger and to the integrity invariant.
 *
 * Matching (bias toward NOT flagging legit payouts as unrecorded):
 *   - slate_id exact match first (Slatepack/Goblin store it; a Tor row carries it once
 *     _captureTorSlateId or the Held check found it),
 *   - else the NET that left (amount − fee_charged) + created/confirmed within window_days.
 * Each pool withdrawal is consumed by at most one wallet tx, so N identical payouts need N rows.
 * Self-spends/consolidations net ~0 and are skipped.
 *
 * Every slate match is made before any amount match, and rows are read row_slack_secs further back
 * than sends. A send is windowed by the wallet's confirmation time, a row by the pool's own
 * timestamps, and the pool stamps a payout when it sends or posts it, before the chain mines it.
 * Under one shared cutoff a send just inside the window loses its row, and in a single pass its
 * amount fallback takes the next row with the same net, which a later send owns by slate; that
 * later send then reads as out-of-band and freezes payouts (seen on mainnet: a send 7 s inside
 * the window took a later payout's row, and that payout's own send was flagged). The amount fallback is bounded
 * to the same slack, so the older rows read for that margin cannot absorb a new send.
 *
 * NET, not gross: the pool sends amount − fee_charged — the flat withdrawal fee stays behind —
 * and the wallet's entry records exactly that (debited − credited − fee). Comparing the GROSS row
 * amount at ±0.05 GRIN works only while the fee is under 0.05: withdrawal_fee accepts up to 1
 * GRIN, and at 0.1 every Tor payout without a captured slate reads as an out-of-band send — a
 * critical alert and a pool-wide auto-freeze. A pool-built payout is exact to the nanogrin, so
 * 1 µGRIN absorbs float rounding and a near-amount row cannot absorb a real unrecorded send. A
 * MANUAL row (lib/dormancy.js manualPayout) is the amount the operator TYPED, so it keeps a
 * human tolerance.
 */
async function auditWalletSends(db, wallet, opts = {}) {
  const window_days = opts.window_days || 30;
  const amount_tol = opts.amount_tol != null ? opts.amount_tol : 0.000001; // GRIN — pool-built rows
  const manual_tol = opts.manual_tol != null ? opts.manual_tol : 0.05;     // GRIN — hand-recorded rows
  const min_grin = opts.min_grin != null ? opts.min_grin : 0.001;      // ignore dust/self-spends
  const row_slack_secs = opts.row_slack_secs != null ? opts.row_slack_secs : 7 * 86400;
  if (!wallet || typeof wallet.getTransactions !== 'function') {
    return { reachable: false, matched: 0, unrecorded: [], total_unrecorded: 0 };
  }

  let entries;
  try {
    entries = await wallet.getTransactions(true);
  } catch (e) {
    return { reachable: false, error: e.message, matched: 0, unrecorded: [], total_unrecorded: 0 };
  }
  if (!Array.isArray(entries)) return { reachable: false, matched: 0, unrecorded: [], total_unrecorded: 0 };

  const nowSec = Math.floor(Date.now() / 1000);
  const cutoff = nowSec - window_days * 86400;
  const tsOf = (e) => {
    const s = e.confirmation_ts || e.creation_ts;
    const t = s ? Math.floor(Date.parse(s) / 1000) : NaN;
    return Number.isFinite(t) ? t : nowSec;
  };
  const feeNano = (e) => {
    if (e.fee == null) return 0;
    if (typeof e.fee === 'object') return Number(e.fee.fee || 0) || 0;
    return Number(e.fee) || 0;
  };

  // Confirmed OUTBOUND sends within the window, with the net amount that left to the recipient.
  const sends = [];
  for (const e of entries) {
    if (!e || e.tx_type !== 'TxSent' || !e.confirmed) continue;
    const when = tsOf(e);
    if (when < cutoff) continue;
    const recipient = (Number(e.amount_debited || 0) - Number(e.amount_credited || 0) - feeNano(e)) / 1e9;
    if (!(recipient >= min_grin)) continue; // skip self-spends / consolidations (~0)
    sends.push({ tx_id: e.id, slate_id: e.tx_slate_id || null, amount: parseFloat(recipient.toFixed(9)), when });
  }

  // Candidate pool withdrawals: any row whose send was actually attempted, within the window.
  // tor_held is exactly such a row — its one send has an unknown outcome and may have landed.
  // tor_failed is NOT: a Tor row is failed only on wallet proof that nothing was sent, and its
  // balance is returned. A confirmed send whose only match is
  // such a row — say a forced refund whose unconfirmed tx later mined — paid a miner twice, and
  // counting it as "recorded" hid exactly that. 'reversed' is left out for the same reason: its
  // amount went back to the balance, so its send confirming later is a double pay.
  const rows = db.prepare(`
    SELECT id, amount, fee, fee_charged, method, slate_id, created_at, confirmed_at, status FROM withdrawals
    WHERE status IN ('confirmed','tor_sending','tor_held','cancelled','slatepack_pending','finalizing')
      AND (created_at >= ? OR COALESCE(confirmed_at,0) >= ?)
  `).all(cutoff - row_slack_secs, cutoff - row_slack_secs);
  const consumed = new Set();
  const netOf = (r) => Number(r.amount) - (Number(r.fee_charged) || 0);
  const tolOf = (r) => (r.method === 'manual' ? manual_tol : amount_tol);

  // 1) slate_id exact, for every send, before any amount match.
  const bySlate = (send) => {
    if (!send.slate_id) return false;
    const r = rows.find((x) => !consumed.has(x.id) && x.slate_id && x.slate_id === send.slate_id);
    if (r) { consumed.add(r.id); return true; }
    return false;
  };
  // 2) the row's NET within its tolerance, nearest in time, at most row_slack_secs away.
  const byAmount = (send) => {
    let best = null, bestDt = Infinity;
    for (const r of rows) {
      if (consumed.has(r.id)) continue;
      if (Math.abs(netOf(r) - send.amount) > tolOf(r)) continue;
      const rt = r.confirmed_at || r.created_at || send.when;
      const dt = Math.abs(rt - send.when);
      if (dt <= row_slack_secs && dt < bestDt) { best = r; bestDt = dt; }
    }
    if (best) { consumed.add(best.id); return true; }
    return false;
  };

  const rest = sends.filter((s) => !bySlate(s));
  let matched = sends.length - rest.length;
  const unrecorded = [];
  for (const s of rest) {
    if (byAmount(s)) matched++;
    else unrecorded.push(s);
  }
  const total_unrecorded = parseFloat(unrecorded.reduce((a, s) => a + s.amount, 0).toFixed(9));

  return { reachable: true, window_days, scanned: sends.length, matched, unrecorded, total_unrecorded };
}

/**
 * Wallet-identity guard — the "did the pool wallet get switched?" anchor.
 *
 * The pool trusts whatever wallet answers at the configured Owner API. If that wallet is silently
 * replaced (accidental repoint, restore of the WRONG seed, or theft), coverage/drain detectors
 * fire only if the balances also diverge — a same-value swap would slip through. This guard closes
 * that gap by pinning the wallet's slatepack address at derivation index 0 (deterministic from the
 * seed) and alerting the moment the live wallet's address stops matching the adopted one.
 *
 * A PLANNED switch legitimately changes the address, so the switch wizard calls adoptWalletIdentity
 * after the operator confirms the new wallet — that's what stops the guard from fighting an
 * intentional migration. Absence of a stored row = trust-on-first-use: the first reachable probe
 * adopts the current wallet silently (so adding this guard to a running pool doesn't false-fire).
 */
function getWalletIdentity(db) {
  return db.prepare(
    `SELECT slatepack_address, adopted_at, adopted_by FROM wallet_identity WHERE id = 1`
  ).get() || null;
}

function adoptWalletIdentity(db, address, by) {
  db.prepare(`
    INSERT INTO wallet_identity (id, slatepack_address, adopted_at, adopted_by)
    VALUES (1, ?, unixepoch(), ?)
    ON CONFLICT(id) DO UPDATE SET
      slatepack_address = excluded.slatepack_address,
      adopted_at = excluded.adopted_at,
      adopted_by = excluded.adopted_by
  `).run(String(address), by || null);
  return getWalletIdentity(db);
}

// Probe the live wallet identity and compare against the adopted anchor. Returns
// { reachable, live, expected, match, firstRun, adopted_at, adopted_by }. On first use (no stored
// row) it adopts the live address and returns firstRun:true / match:true. If the wallet is
// unreachable it returns { reachable:false } WITHOUT mutating state — a probe that can't observe
// the wallet must never be read as a mismatch.
async function probeWalletIdentity(db, wallet, opts = {}) {
  if (!wallet || typeof wallet.getSlatepackAddress !== 'function') return { reachable: false };
  let live;
  try {
    live = await wallet.getSlatepackAddress(0);
  } catch (e) {
    return { reachable: false, error: e.message };
  }
  if (!live || typeof live !== 'string') return { reachable: false };

  const row = getWalletIdentity(db);
  if (!row) {
    adoptWalletIdentity(db, live, opts.firstUseBy || 'auto_first_use');
    return { reachable: true, live, expected: live, match: true, firstRun: true };
  }
  return {
    reachable: true,
    live,
    expected: row.slatepack_address,
    match: live === row.slatepack_address,
    firstRun: false,
    adopted_at: row.adopted_at,
    adopted_by: row.adopted_by,
  };
}

module.exports = {
  computeReconciliation, auditWalletSends,
  getWalletIdentity, adoptWalletIdentity, probeWalletIdentity,
  TOL, r9,
};
