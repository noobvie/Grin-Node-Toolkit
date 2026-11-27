/**
 * Alert Monitor — Detects pool health issues and triggers alerts
 *
 * Monitors:
 * - Node connectivity & sync status
 * - Wallet health & balance
 * - Stratum metrics (rejection rate, errors)
 * - Block orphan rate
 * - Payout failures
 * - Difficulty spikes
 *
 * Triggers alerts, stores in DB, delivers via email/webhooks
 */

const { computeReconciliation, auditWalletSends, probeWalletIdentity } = require('./reconciliation');
const { REVENUE_ADDRESS_HOLD_S } = require('./config');

// How long a confirmed payout keeps explaining a wallet drop (see checkMoneyIntegrity).
const DRAIN_SETTLE_SECS = 6 * 3600;
// How long the drain comparison may be skipped (an unsure phantom reading, see checkMoneyIntegrity)
// before wallet_drain_check_blind says the theft detector is not looking.
const DRAIN_BLIND_ALERT_S = 3600;

// checkNetworkFeeCost: how many recent miner payouts the average real fee is taken over, and the
// fewest it will judge on (a new pool's first two payouts are not a trend).
const NETWORK_FEE_SAMPLE = 20;
const NETWORK_FEE_MIN_SAMPLE = 5;

const SHARE_RECORD_CLEAR_CHECKS = 5;

class AlertMonitor {
  constructor(config, modules, db) {
    this.config = config;
    this.blockMonitor = modules.blockMonitor;
    this.walletTor = modules.walletTor;
    this.wallet = modules.wallet;               // WalletAPI (Owner-API) — online + balance signal
    this.stratumServer = modules.stratumServer;
    // Back-reference so the stratum server can PUSH an alert rather than wait to be polled
    // (audit §J7-1). A found block that cannot be written to the DB is the most expensive event
    // this pool can have, and it is invisible to every detector in this file — they all read
    // `FROM blocks`, and the row was never inserted. Wired here rather than in index.js because
    // index.js constructs the stratum server ~270 lines before this class exists.
    if (this.stratumServer) this.stratumServer.alertMonitor = this;
    this.withdrawalScheduler = modules.withdrawalScheduler;
    this.alertDelivery = modules.alertDelivery; // wired so alerts are actually delivered
    this.nodeAvailability = modules.nodeAvailability || null;  // shares its fresh node probe
    this.lotteryManager = modules.lotteryManager || null;
    this.prevUnrecordedShares = 0;
    this.quietShareChecks = 0;
    this.unrecordedSinceAlert = 0;
    this.db = db;

    this.monitorInterval = null;
    this.checkIntervalMs = (config.alert_check_interval_secs || 60) * 1000;

    // Money-integrity + withdrawal-anomaly checks force a fresh (slow) wallet→node scan, so they
    // run on a slower cadence than the 60s liveness loop.
    this.moneyCheckIntervalMs = (config.alert_money_check_interval_secs || 300) * 1000;
    this.lastMoneyCheckAt = 0;
    // Snapshot of the wallet's HELD amount (total + locked, see lib/reconciliation.js) between
    // money checks — the basis for the drain detector. `total` alone fell by a payout's whole
    // inputs while it was in flight, so every payout from a big output read as a drain.
    this.prevWalletTotal = null;
    this.prevWalletCheckAt = null;

    // On a CRITICAL money trip (coverage shortfall / integrity drift / wallet drain), auto-freeze
    // the withdrawal scheduler to stop the bleeding. Operator resumes manually. Default on.
    this.autoFreezeOnCritical = config.payout_auto_freeze !== false;
    this.withdrawalScheduler = modules.withdrawalScheduler;

    // Track previous states to avoid duplicate alerts
    this.previousStates = {
      node_status: 'unknown',
      wallet_status: 'unknown',
      stratum_status: 'unknown'
    };

    // Alert thresholds (from config or defaults). `??` (not `||`) so an explicit 0 is honoured.
    const t = config.alert_thresholds || {};
    this.thresholds = {
      wallet_balance_warning_grin: t.wallet_balance_warning_grin ?? 50,
      rejection_rate_warning_percent: t.rejection_rate_warning_percent ?? 1.0,
      error_rate_warning_percent: t.error_rate_warning_percent ?? 5.0,
      difficulty_change_warning_percent: t.difficulty_change_warning_percent ?? 20.0,
      // Money-integrity thresholds.
      wallet_drain_grin: t.wallet_drain_grin ?? 100,            // unexplained wallet drop (GRIN)
      wallet_drain_percent: t.wallet_drain_percent ?? 10,       // …or % of prior wallet total
      large_withdrawal_grin: t.large_withdrawal_grin ?? 500,    // single payout size (GRIN)
      large_withdrawal_percent: t.large_withdrawal_percent ?? 25, // …or % of pool holdings
      payout_surge_percent: t.payout_surge_percent ?? 50,       // 24h payout total as % of holdings
      unrecorded_send_min_grin: t.unrecorded_send_min_grin ?? 1, // out-of-band send floor to freeze on
      // Below this holdings size the pool is "early/small": PERCENT-based warnings (large %, surge %)
      // are unreliable there (a normal payout is a huge fraction), so they fall back to fixed GRIN
      // thresholds only. Prevents nuisance warnings on a young pool. Freeze detectors are unaffected.
      small_pool_floor_grin: t.small_pool_floor_grin ?? 1000
    };

    // Alert enablement — merge over defaults so a partial config can't silently disable the
    // alerts it doesn't mention (and new money alerts default ON).
    const DEFAULT_ENABLED = {
      node_down: true,
      wallet_offline: true,
      wallet_balance_low: true,
      block_orphaned: true,
      payout_failed: true,
      high_rejection_rate: true,
      high_error_rate: false,
      tor_unreachable: true,
      difficulty_spike: false,
      connection_surge: false,
      // Money-integrity / theft detectors.
      coverage_shortfall: true,
      ledger_integrity_drift: true,
      wallet_drain: true,
      unrecorded_wallet_send: true,
      large_withdrawal: true,
      payout_surge: true,
      wallet_identity_changed: true,
      // §J5-8. Every detector above watches for money LEAVING. A distribution pipeline that
      // has stopped is the opposite shape — the wallet fills up while the ledger owes nothing
      // — so it slips past all of them and looks like a healthy, profitable pool.
      distribution_stalled: true,
      // §J7-1. Not a polled detector — pushed by the stratum server the moment a found block
      // cannot be written to the DB. It has no `resolveAlert` on purpose: unlike every check
      // above, this is an EVENT, not a condition, and there is no later observation that could
      // say "the block that was lost is fine now". The row stays active until a human clears it.
      block_record_failed: true,
      // Pushed by the stratum server: submits lost their reply and the chain could not be read
      // to check them. An event a human clears, like block_record_failed.
      block_check_incomplete: true,
      // Node-accepted shares could not be stored, so miners are losing credit. Resolved by the
      // next check with none.
      share_record_failed: true,
      // The daily giveaway is on but its stored rules are invalid, so no draw runs. Resolved once
      // the rules are saved again.
      giveaway_rules_invalid: true,
      // §21.11. Pushed by lib/stratum-pause.js, not polled: a resume / re-bind left a stratum
      // listener down (EADDRINUSE, wg0 gone → EADDRNOTAVAIL). Resolved by the next re-bind that
      // brings every listener up.
      stratum_bind_failed: true,
      // §21.5. The pause row could not be read at boot, so stratum started PAUSED (fail closed)
      // for up to 2 h. An event, like block_record_failed — a human clears it.
      stratum_state_unreadable: true,
      // The flat withdrawal fee no longer covers what payouts really cost on chain (the average
      // REAL network fee of recent payouts has reached it). Warning only: the operator raises
      // withdrawal_fee in admin → Payout settings; nothing is wrong with anyone's money.
      network_fee_cost: true,
      // An operator revenue address was set or changed. Pushed by the admin route, not polled —
      // an EVENT a human clears, like block_record_failed. Critical on purpose: repointing where
      // revenue goes is the first thing a stolen admin session would do.
      operator_revenue_address_changed: true
    };
    this.enabledAlerts = Object.assign({}, DEFAULT_ENABLED, config.alert_types_enabled || {});

    this.log('Initialized');
  }

  start() {
    if (this.monitorInterval) {
      return;
    }

    this.log('Starting alert monitor');
    this.check(); // First check immediately
    this.monitorInterval = setInterval(() => this.check(), this.checkIntervalMs);
  }

  stop() {
    if (this.monitorInterval) {
      clearInterval(this.monitorInterval);
      this.monitorInterval = null;
      this.log('Alert monitor stopped');
    }
  }

  /**
   * Main health check — run periodically
   */
  async check() {
    try {
      // Check node health
      if (this.enabledAlerts.node_down) {
        await this.checkNodeHealth();
      }

      // Check wallet health
      if (this.enabledAlerts.wallet_offline || this.enabledAlerts.wallet_balance_low) {
        await this.checkWalletHealth();
      }

      // Check stratum health
      if (this.enabledAlerts.high_rejection_rate || this.enabledAlerts.high_error_rate) {
        await this.checkStratumHealth();
      }

      // Check payout failures
      if (this.enabledAlerts.payout_failed) {
        await this.checkPayoutHealth();
      }

      // Check for orphaned blocks
      if (this.enabledAlerts.block_orphaned) {
        await this.checkOrphanedBlocks();
      }

      // Blocks found but never credited (§J5-8). Cheap — two indexed counts, no wallet call —
      // so it rides the fast loop rather than the money cadence.
      if (this.enabledAlerts.distribution_stalled) {
        await this.checkDistributionStalled();
      }

      // Guarded here: a failure in either must not skip the money checks further down.
      try {
        if (this.enabledAlerts.share_record_failed) await this.checkShareRecording();
        if (this.enabledAlerts.giveaway_rules_invalid) await this.checkGiveawayRules();
      } catch (err) {
        this.error(`Share/giveaway check failed: ${err.message}`);
      }

      // Money-integrity + withdrawal-anomaly checks — slower cadence (they force a fresh,
      // slow wallet→node scan). This is the custodial theft/tamper tripwire.
      const nowMs = Date.now();
      if (nowMs - this.lastMoneyCheckAt >= this.moneyCheckIntervalMs) {
        this.lastMoneyCheckAt = nowMs;
        if (this.enabledAlerts.coverage_shortfall || this.enabledAlerts.ledger_integrity_drift || this.enabledAlerts.wallet_drain) {
          await this.checkMoneyIntegrity();
        }
        if (this.enabledAlerts.large_withdrawal || this.enabledAlerts.payout_surge) {
          await this.checkWithdrawalAnomalies();
        }
        if (this.enabledAlerts.wallet_identity_changed) {
          await this.checkWalletIdentity();
        }
        if (this.enabledAlerts.network_fee_cost) {
          await this.checkNetworkFeeCost();
        }
      }

    } catch (err) {
      this.error(`Health check failed: ${err.message}`);
    }
  }

  /**
   * Custodial money-integrity checks: coverage shortfall, ledger integrity drift, wallet drain.
   * Reuses the shared reconciliation computation. A CRITICAL trip auto-freezes payouts.
   */
  async checkMoneyIntegrity() {
    let recon;
    try {
      recon = await computeReconciliation(this.db, this.wallet, true);
    } catch (e) {
      this.error(`Money reconciliation failed: ${e.message}`);
      return;
    }
    const c = recon.checks;

    // ── Coverage shortfall (under-funded — possible theft or accounting bug) ──
    if (this.enabledAlerts.coverage_shortfall) {
      if (c.coverage_full_ok === false) {
        await this.triggerAlert('coverage_shortfall', {
          level: 'critical',
          message: `Pool under-funded: wallet held (total + locked) ${recon.wallet.held} GRIN vs owed ${recon.ledger.total_owed} GRIN (unexplained gap ${c.coverage_full_gap} after ${c.network_fees_unbooked} GRIN of network fees not yet booked to the pool fee).`,
          data: { coverage_full_gap: c.coverage_full_gap, network_fees_paid: c.network_fees_paid, network_fees_unbooked: c.network_fees_unbooked, wallet_total: recon.wallet.total, wallet_held: recon.wallet.held, total_owed: recon.ledger.total_owed }
        });
        await this._maybeFreeze(`coverage shortfall ${c.coverage_full_gap} GRIN`);
      } else if (c.coverage_full_ok === true) {
        await this.resolveAlert('coverage_shortfall');
      }
    }

    // ── Ledger integrity drift (a balance moved without a ledger row — bug or tampering) ──
    if (this.enabledAlerts.ledger_integrity_drift) {
      if (c.integrity_ok === false) {
        await this.triggerAlert('ledger_integrity_drift', {
          level: 'critical',
          message: `Ledger integrity drift ${c.integrity_drift} GRIN — a balance moved without a balance_log row (bug or tampering).`,
          data: { integrity_drift: c.integrity_drift }
        });
        await this._maybeFreeze(`integrity drift ${c.integrity_drift} GRIN`);
      } else if (c.integrity_ok === true) {
        await this.resolveAlert('ledger_integrity_drift');
      }
    }

    // ── Wallet drain (unexplained drop in wallet total beyond confirmed payouts) ──
    // The direct "wallet swiped" signal. New block rewards INCREASE total (drop < 0) → no alert;
    // legit payouts are subtracted out. Only an unexplained fall past the threshold fires.
    // A phantom-coin reading that cannot be trusted this tick — a wallet scan ran between the
    // balance read and the output list, or the list could not be read while orphaned-only heights
    // exist — would compare a raw held against an adjusted one: a scan removing N phantom rewards
    // then reads as an N × 60 GRIN drop. Such a tick neither compares nor moves the snapshot.
    // Skipping must not go on unseen: after DRAIN_BLIND_ALERT_S of skipped ticks a warning
    // (wallet_drain_check_blind, on the Grin Wallet card) says so, and the next real comparison
    // resolves it. In memory: a restart takes a fresh snapshot anyway.
    const ph = recon.wallet && recon.wallet.phantom;
    const phantomUnsure = !!ph && (ph.consistent === false || (ph.checked === false && Number(ph.orphan_heights) > 0));
    if (this.enabledAlerts.wallet_drain && recon.wallet.reachable && phantomUnsure) {
      const nowSec = Math.floor(Date.now() / 1000);
      if (this._drainBlindSince == null) this._drainBlindSince = nowSec;
      const blindFor = nowSec - this._drainBlindSince;
      if (blindFor >= DRAIN_BLIND_ALERT_S) {
        await this.triggerAlert('wallet_drain_check_blind', {
          level: 'warning',
          message: `The wallet-drain check has been skipped for ${Math.floor(blindFor / 60)} min: ` +
            (ph.consistent === false ? 'wallet scans keep landing between its two wallet reads'
              : "the pool wallet's output list cannot be read, so phantom coins from orphaned blocks cannot be told apart") +
            '. Until it compares again, an out-of-band wallet drop is not caught by this check (the unrecorded-send audit still runs).',
          data: { since: this._drainBlindSince, consistent: ph.consistent, checked: ph.checked, orphan_heights: ph.orphan_heights }
        });
      }
    }
    if (this.enabledAlerts.wallet_drain && recon.wallet.reachable && !phantomUnsure) {
      const nowSec = Math.floor(Date.now() / 1000);
      if (this.prevWalletTotal != null && this.prevWalletCheckAt != null) {
        // "Explained" outflow = pool payouts confirmed since the last snapshot PLUS everything
        // currently in-flight. Including in-flight absorbs the timing skew between the wallet
        // seeing the on-chain spend and the scheduler marking the withdrawal 'confirmed' — so a
        // legit big payout mid-flight is never mistaken for a drain (biased against false freeze).
        // amount + fee: the wallet spends both on a payout (sender-pays), so the fee is part
        // of the EXPLAINED outflow — without it every payout leaves a small "unexplained" residue.
        // HELD (total + locked) only falls when a send is MINED, which can be minutes after the
        // scheduler marked it confirmed (a Tor payout is confirmed at send) — or hours, for one the
        // payout_unmined watchdog is reposting. So a payout keeps explaining a drop for
        // DRAIN_SETTLE_SECS after its confirmed_at, not only in the window it was confirmed in;
        // without that, a payout confirmed before the last snapshot and mined after it read as an
        // unexplained drain of its full amount. Cost: a theft can hide behind the payouts of the
        // last few hours — the unrecorded_wallet_send audit below is the exact detector for that.
        const paid = this.db.prepare(
          `SELECT COALESCE(SUM(amount + COALESCE(fee,0)),0) AS s FROM withdrawals WHERE status='confirmed' AND confirmed_at > ?`
        ).get(this.prevWalletCheckAt - DRAIN_SETTLE_SECS).s;
        const inFlight = this.db.prepare(
          `SELECT COALESCE(SUM(amount + COALESCE(fee,0)),0) AS s FROM withdrawals
           WHERE status IN ('tor_sending','tor_checking','tor_held','retry_scheduled','slatepack_pending','finalizing')`
        ).get().s;
        // A journaled wallet scan that lowered the raw total removed coins the chain never held.
        // Only the part the phantom check could NOT name is credited: named phantoms
        // (phantom_amount before − phantom_after) were already out of the adjusted held, so
        // crediting them again would hide a real drop of the same size. Scans are taken by id
        // (every finished one after the last credited), never by a time window, so a scan that
        // finishes between this check's wallet reads and its time stamp is credited exactly once.
        let scanned = 0;
        let lastScanId = this._drainScanCreditedId || 0;
        for (const r of this.db.prepare(
          `SELECT id, total_before, total_after, phantom_amount, phantom_after FROM wallet_scans
            WHERE id > ? AND finished_at IS NOT NULL ORDER BY id`
        ).all(lastScanId)) {
          lastScanId = r.id;
          if (r.total_before == null || r.total_after == null) continue;
          const named = r.phantom_amount != null && r.phantom_after != null
            ? Math.max(0, Number(r.phantom_amount) - Number(r.phantom_after)) : 0;
          scanned += Math.max(0, Number(r.total_before) - Number(r.total_after) - named);
        }
        this._drainScanCreditedId = lastScanId;
        const drop = this.prevWalletTotal - recon.wallet.held;
        const unexplained = drop - paid - inFlight - scanned;
        const threshold = Math.max(
          this.thresholds.wallet_drain_grin,
          this.prevWalletTotal * (this.thresholds.wallet_drain_percent / 100)
        );
        if (unexplained > threshold) {
          await this.triggerAlert('wallet_drain', {
            level: 'critical',
            message: `Wallet dropped ${drop.toFixed(4)} GRIN; ${(paid + inFlight).toFixed(4)} explained by pool payouts → ${unexplained.toFixed(4)} unexplained (possible out-of-band send/theft).`,
            data: { drop, explained_by_payouts: paid, explained_in_flight: inFlight, explained_by_scans: scanned, unexplained, threshold }
          });
          await this._maybeFreeze(`unexplained wallet drain ${unexplained.toFixed(4)} GRIN`);
        } else {
          // Audit §J17-3: this else branch was missing, and wallet_drain was the ONLY detector
          // in this file with no resolveAlert() counterpart. triggerAlert() returns early when
          // an active row of the same type already exists — BEFORE deliverAlert() — and
          // acknowledge/snooze leave status='active', so without this the pool's own top theft
          // alarm delivered exactly once for the life of the install and every later drain was
          // a silent occurrence_count bump on a stale message. The auto-freeze above still
          // fired; the notification did not.
          await this.resolveAlert('wallet_drain');
        }
      }
      // Advance the snapshot only when the wallet was reachable (else we'd compare against stale zero).
      // The first snapshot also marks every scan finished so far as already accounted for.
      if (this.prevWalletTotal == null) {
        this._drainScanCreditedId = Number(this.db.prepare(
          'SELECT MAX(id) AS m FROM wallet_scans WHERE finished_at IS NOT NULL').get().m) || 0;
      }
      this.prevWalletTotal = recon.wallet.held;
      this.prevWalletCheckAt = nowSec;
      if (this._drainBlindSince != null) {
        this._drainBlindSince = null;
        await this.resolveAlert('wallet_drain_check_blind');
      }
    }

    // ── Unrecorded wallet send (out-of-band `grin-wallet send` — the DIRECT detector) ──
    if (this.enabledAlerts.unrecorded_wallet_send) {
      await this.checkUnrecordedSends();
    }
  }

  /**
   * Match the wallet's own confirmed outbound sends against the pool's withdrawals. Any send with
   * no matching pool payout is an out-of-band `grin-wallet send` (operator sweep or theft) —
   * invisible to the SQLite ledger. Legit miner payouts always have a withdrawals row, so they
   * match and never trip this. Critical + auto-freeze once the unrecorded total clears a floor.
   */
  async checkUnrecordedSends() {
    let audit;
    try {
      audit = await auditWalletSends(this.db, this.wallet, {});
    } catch (e) {
      this.error(`Wallet-send audit failed: ${e.message}`);
      return;
    }
    if (!audit.reachable) return; // wallet unreachable — skip, don't alarm

    if (audit.unrecorded.length > 0 && audit.total_unrecorded >= this.thresholds.unrecorded_send_min_grin) {
      const top = audit.unrecorded.slice().sort((a, b) => b.amount - a.amount).slice(0, 5);
      const lines = top.map((s) => `${s.amount.toFixed(4)} GRIN @ ${new Date(s.when * 1000).toISOString()}`).join('; ');
      await this.triggerAlert('unrecorded_wallet_send', {
        level: 'critical',
        message: `${audit.unrecorded.length} wallet send(s) totalling ${audit.total_unrecorded.toFixed(4)} GRIN have NO matching pool payout — out-of-band grin-wallet send (sweep or theft). Top: ${lines}`,
        data: { count: audit.unrecorded.length, total_unrecorded: audit.total_unrecorded, sends: top }
      });
      await this._maybeFreeze(`${audit.unrecorded.length} unrecorded wallet send(s), ${audit.total_unrecorded.toFixed(4)} GRIN`);
    } else {
      await this.resolveAlert('unrecorded_wallet_send');
    }
  }

  /**
   * Withdrawal-anomaly checks: a large single payout, or a 24h payout surge. Warning-level
   * (a legit whale cashing out shouldn't freeze the pool — coverage/integrity/drain do that).
   */
  async checkWithdrawalAnomalies() {
    try {
      const totalOwed = this.db.prepare(
        `SELECT COALESCE(SUM(balance),0) + COALESCE(SUM(balance_locked),0) AS t FROM miner_accounts`
      ).get().t;
      const windowStart = Math.floor(Date.now() / 1000) - Math.floor(this.moneyCheckIntervalMs / 1000) - 5;
      // Early/small pool: percentage-based bounds are meaningless when holdings are tiny (a normal
      // payout is a big fraction), so below the floor we use the FIXED GRIN thresholds only. This
      // is purely about warning NOISE — these two checks never freeze payouts.
      const smallPool = totalOwed < this.thresholds.small_pool_floor_grin;

      // Large SINGLE withdrawal created since the last money check (fixed GRIN OR % of holdings).
      if (this.enabledAlerts.large_withdrawal) {
        const fixed = this.thresholds.large_withdrawal_grin;
        const pct = smallPool ? 0 : totalOwed * (this.thresholds.large_withdrawal_percent / 100);
        const trip = pct > 0 ? Math.min(fixed, pct) : fixed; // whichever bound is hit first
        const big = this.db.prepare(
          `SELECT id, grin_address, dest_address, amount FROM withdrawals
           WHERE created_at >= ? AND amount >= ? ORDER BY amount DESC LIMIT 1`
        ).get(windowStart, trip);
        if (big) {
          const extreme = big.amount >= Math.max(fixed, pct); // exceeds BOTH bounds → critical
          // An operator revenue withdrawal's grin_address is the 'pool_fee' bucket; name where the
          // coins actually go, or the alert reads as a payout to nobody.
          const to = big.dest_address ? `operator revenue → ${big.dest_address}` : big.grin_address;
          await this.triggerAlert('large_withdrawal', {
            level: extreme ? 'critical' : 'warning',
            message: `Large withdrawal: ${big.amount.toFixed(4)} GRIN (#${big.id}) to ${to}.`,
            data: { withdrawal_id: big.id, amount: big.amount, address: big.grin_address, fixed_threshold: fixed, percent_threshold: pct }
          });
        } else {
          await this.resolveAlert('large_withdrawal');
        }
      }

      // 24h payout SURGE — total confirmed payouts in the last 24h above a % of pool holdings.
      // Skipped for a small/early pool (percentage is nuisance-noisy there).
      if (this.enabledAlerts.payout_surge && totalOwed > 0 && !smallPool) {
        const paid24 = this.db.prepare(
          `SELECT COALESCE(SUM(amount),0) AS s FROM withdrawals WHERE status='confirmed' AND confirmed_at > unixepoch() - 86400`
        ).get().s;
        const surgeThreshold = totalOwed * (this.thresholds.payout_surge_percent / 100);
        if (paid24 > surgeThreshold) {
          await this.triggerAlert('payout_surge', {
            level: 'warning',
            message: `Payout surge: ${paid24.toFixed(2)} GRIN paid in 24h (> ${this.thresholds.payout_surge_percent}% of ${totalOwed.toFixed(2)} owed).`,
            data: { paid_24h: paid24, threshold: surgeThreshold, total_owed: totalOwed }
          });
        } else {
          await this.resolveAlert('payout_surge');
        }
      }
    } catch (err) {
      this.error(`Withdrawal anomaly check failed: ${err.message}`);
    }
  }

  /**
   * The flat withdrawal fee vs what payouts really cost. Miners pay a FLAT fee (operator decision:
   * never tracked to the chain automatically), and the pool wallet pays the real,
   * weight-based network fee. If Grin's fees rise, every payout starts costing the operator money
   * — silently, because nothing else compares the two. This compares the average real fee of the
   * last NETWORK_FEE_SAMPLE miner payouts with the current flat fee and warns when it has reached
   * it. Read-only, one indexed query; it never changes the fee itself.
   */
  async checkNetworkFeeCost() {
    try {
      const flat = Number(this.config.withdrawal_fee);
      if (!(flat > 0)) return;
      const r = this.db.prepare(`
        SELECT COUNT(*) AS n, COALESCE(AVG(fee),0) AS avg, COALESCE(MAX(fee),0) AS max FROM (
          SELECT fee FROM withdrawals
          WHERE status = 'confirmed' AND fee > 0 AND grin_address != 'pool_fee'
          ORDER BY confirmed_at DESC LIMIT ${NETWORK_FEE_SAMPLE}
        )`).get();
      // Too few payouts to call it a trend: one odd multi-input sweep must not page anyone.
      if (r.n < NETWORK_FEE_MIN_SAMPLE) return;
      if (r.avg >= flat) {
        await this.triggerAlert('network_fee_cost', {
          level: 'warning',
          message: `Payouts now cost more than the withdrawal fee: the last ${r.n} payouts paid ` +
                   `${r.avg.toFixed(4)} GRIN network fee on average (max ${r.max.toFixed(4)}) against a flat ` +
                   `${flat} GRIN withdrawal fee, so each payout is paid partly out of the pool fee. ` +
                   `Raise the Withdrawal Fee in admin → Settings → Payout.`,
          data: { sample: r.n, avg_network_fee: r.avg, max_network_fee: r.max, withdrawal_fee: flat }
        });
      } else {
        await this.resolveAlert('network_fee_cost');
      }
    } catch (err) {
      this.error(`Network-fee cost check failed: ${err.message}`);
    }
  }

  /**
   * Wallet-identity guard — the "did the pool wallet get switched under us?" tripwire. Compares
   * the live wallet's slatepack address (index 0, seed-deterministic) against the adopted anchor.
   * A mismatch = a different wallet is answering at the owner API (accidental repoint, wrong-seed
   * restore, or theft) → CRITICAL + auto-freeze, even if balances happen to match. On first use it
   * adopts silently (TOFU); an unreachable wallet is skipped (never read as a mismatch). A PLANNED
   * switch clears this by re-adopting via POST /api/admin/wallet/adopt-identity (the switch wizard).
   */
  async checkWalletIdentity() {
    let id;
    try {
      id = await probeWalletIdentity(this.db, this.wallet);
    } catch (e) {
      this.error(`Wallet-identity probe failed: ${e.message}`);
      return;
    }
    if (!id.reachable) return; // can't observe the wallet → don't change alert state
    if (id.firstRun) {
      this.log(`Wallet identity adopted on first use: ${id.live}`);
      return;
    }
    if (id.match) {
      await this.resolveAlert('wallet_identity_changed');
      return;
    }
    await this.triggerAlert('wallet_identity_changed', {
      level: 'critical',
      message: `Pool wallet identity CHANGED — the wallet answering the owner API (${id.live}) is not the adopted wallet (${id.expected}). Payouts frozen. If you switched wallets intentionally, complete the wallet-switch wizard to adopt the new wallet; otherwise investigate immediately.`,
      data: { expected: id.expected, live: id.live, adopted_at: id.adopted_at }
    });
    await this._maybeFreeze(`wallet identity changed (unrecognized wallet ${id.live} at owner API)`);
  }

  /**
   * Auto-freeze the withdrawal scheduler on a critical money trip (idempotent — no-op if already
   * frozen or if auto-freeze is disabled).
   */
  async _maybeFreeze(reason) {
    if (!this.autoFreezeOnCritical) return;
    const sched = this.withdrawalScheduler;
    if (!sched || typeof sched.freeze !== 'function') return;
    if (typeof sched.isFrozen === 'function' && sched.isFrozen()) return;
    sched.freeze(reason, 'alert_monitor');
    this.log(`AUTO-FROZE payouts: ${reason}`);
  }

  /**
   * Check if node is reachable and synced
   */
  async checkNodeHealth() {
    try {
      // getStatus() resolves (it doesn't throw) with { ok, synced, peer_count, ... }.
      // lib/node-availability.js probes the same node every 30 s whatever this alert's toggle
      // says; reuse its result while fresh rather than send a second call (index.js wires it).
      const recent = this.nodeAvailability && this.nodeAvailability.recentStatus();
      const status = recent || await this.blockMonitor.grinNode.getStatus();

      if (!status.ok) {
        // Node API unreachable / errored — critical.
        await this.triggerAlert('node_down', {
          level: 'critical',
          message: `Node API unreachable: ${status.error || 'no response'}`,
          data: { error: status.error || null }
        });
        return;
      }

      const isSynced = status.synced === true;
      const peerCount = status.peer_count || 0;

      if (!isSynced) {
        // Node not synced — could be catching up (temporary) or stuck
        await this.triggerAlert('node_down', {
          level: 'warning',
          message: `Node not synced (${status.sync_status}). Height: ${status.height}, Network: ${status.network_height}`,
          data: { height: status.height, network_height: status.network_height, sync_status: status.sync_status }
        });
      } else if (peerCount < 2) {
        // Few peers — connectivity issue
        await this.triggerAlert('node_down', {
          level: 'warning',
          message: `Low peer count: ${peerCount} peers (minimum 3 recommended)`,
          data: { peer_count: peerCount }
        });
      } else {
        // Node healthy — resolve any previous alerts
        await this.resolveAlert('node_down');
      }

    } catch (err) {
      // Node unreachable — critical
      await this.triggerAlert('node_down', {
        level: 'critical',
        message: `Node API unreachable: ${err.message}`,
        data: { error: err.message }
      });
    }
  }

  /**
   * Check wallet balance and connectivity
   */
  async checkWalletHealth() {
    if (!this.wallet || typeof this.wallet.getBalance !== 'function') return; // no wallet wired

    // A successful Owner-API retrieve_summary_info both proves the wallet is reachable AND
    // gives the balance. retrieve_summary_info returns [was_refreshed, WalletInfo] with the
    // amounts as nanoGRIN strings, so convert to GRIN. A throw → wallet offline.
    let info;
    try {
      const summary = await this.wallet.getBalance();
      info = Array.isArray(summary) ? summary[1] : summary;
    } catch (err) {
      await this.triggerAlert('wallet_offline', {
        level: 'critical',
        message: `Wallet unreachable: ${err.message}`,
        data: { error: err.message }
      });
      return;
    }

    await this.resolveAlert('wallet_offline');

    if (this.enabledAlerts.wallet_balance_low) {
      const spendable = Number((info && info.amount_currently_spendable) || 0) / 1e9;
      if (spendable < this.thresholds.wallet_balance_warning_grin) {
        await this.triggerAlert('wallet_balance_low', {
          level: 'warning',
          message: `Wallet spendable balance ${spendable.toFixed(2)} GRIN below warning threshold (${this.thresholds.wallet_balance_warning_grin} GRIN)`,
          data: { spendable, threshold: this.thresholds.wallet_balance_warning_grin }
        });
      } else {
        await this.resolveAlert('wallet_balance_low');
      }
    }
  }

  /**
   * Check stratum metrics (rejection rate, errors)
   */
  async checkStratumHealth() {
    try {
      // getStats() exposes per-session counters (accepted/rejected/stale) in sessions[].
      // Aggregate them for a live rejection rate; stale shares count as "bad".
      const stats = this.stratumServer.getStats();
      const sessions = stats.sessions || [];
      let accepted = 0, bad = 0;
      for (const s of sessions) {
        accepted += s.accepted || 0;
        bad += (s.rejected || 0) + (s.stale || 0);
      }
      const totalShares = accepted + bad;

      if (this.enabledAlerts.high_rejection_rate && totalShares > 0) {
        const rejectionRate = (bad / totalShares) * 100;

        if (rejectionRate > this.thresholds.rejection_rate_warning_percent) {
          await this.triggerAlert('high_rejection_rate', {
            level: 'warning',
            message: `High share rejection rate: ${rejectionRate.toFixed(2)}% (threshold: ${this.thresholds.rejection_rate_warning_percent}%)`,
            data: { rejection_rate: rejectionRate, accepted, rejected: bad }
          });
        } else {
          await this.resolveAlert('high_rejection_rate');
        }
      }

    } catch (err) {
      this.error(`Stratum health check failed: ${err.message}`);
    }
  }

  /**
   * Check for failed payouts
   */
  async checkPayoutHealth() {
    try {
      // Pool-side Tor failures only. A Tor payout is tried ONCE, so every miner
      // whose wallet was offline leaves a tor_failed row — counting those would keep this alert
      // permanently on and train the operator to ignore it. Counted: pool_send_path (the miner's
      // wallet answers but our send could not deliver), pool_busy (pool wallet short) and unknown
      // (a Held payout proven absent, i.e. a send that died on our side). Not counted:
      // wallet_offline / wallet_unreachable / wallet_not_findable (the miner's side), the
      // cleared variant, and legacy NULL rows. Timed by the tor_failed EVENT — a Held payout can
      // resolve days after it was requested. Times are INTEGER unixepoch.
      const stmt = this.db.prepare(`
        SELECT COUNT(DISTINCT w.id) as failed_count, MAX(e.created_at) as last_failure
        FROM withdrawals w
        JOIN withdrawal_events e ON e.withdrawal_id = w.id AND e.to_status = 'tor_failed'
        WHERE w.status = 'tor_failed' AND w.fail_code IN ('pool_send_path', 'pool_busy', 'unknown')
          AND e.created_at > unixepoch() - 86400
      `);
      const result = stmt.get();

      if (result.failed_count > 0) {
        await this.triggerAlert('payout_failed', {
          level: 'warning',
          message: `${result.failed_count} Tor payout${result.failed_count === 1 ? '' : 's'} failed on the POOL's side in the last 24 hours (pool_send_path / pool_busy / unknown)`,
          data: { failed_count: result.failed_count, last_failure: result.last_failure }
        });
      } else {
        await this.resolveAlert('payout_failed');
      }

    } catch (err) {
      this.error(`Payout health check failed: ${err.message}`);
    }
  }

  /**
   * Check for orphaned blocks
   */
  async checkOrphanedBlocks() {
    try {
      // Keyed on orphaned_at (INTEGER unixepoch, set by OrphanDetector.orphanBlock), never
      // found_at: orphans are only marked at confirm depth, ~1 day after the block was found,
      // so a found_at window barely ever saw one.
      const stmt = this.db.prepare(`
        SELECT COUNT(*) as orphaned_count
        FROM blocks
        WHERE status = 'orphaned' AND orphaned_at > unixepoch() - 86400
      `);
      const result = stmt.get();

      if (result.orphaned_count > 0) {
        await this.triggerAlert('block_orphaned', {
          level: 'warning',
          message: `${result.orphaned_count} block${result.orphaned_count === 1 ? '' : 's'} orphaned (detected in the last 24 hours)`,
          data: { orphaned_count: result.orphaned_count }
        });
      } else {
        await this.resolveAlert('block_orphaned');
      }

    } catch (err) {
      this.error(`Orphan block check failed: ${err.message}`);
    }
  }

  // Quiet checks before the alert clears, so an intermittent fault raises one alert, not a stream.
  async checkShareRecording() {
    if (!this.stratumServer) return;
    const total = this.stratumServer.unrecordedShares || 0;
    const fresh = total - this.prevUnrecordedShares;
    this.prevUnrecordedShares = total;
    if (fresh > 0) {
      this.quietShareChecks = 0;
      this.unrecordedSinceAlert += fresh;
      await this.triggerAlert('share_record_failed', {
        level: 'critical',
        message: `${this.unrecordedSinceAlert} share(s) accepted by the node could not be stored, so ` +
          'miners are losing credit. Check the pool database and its disk.',
        data: { unrecorded: this.unrecordedSinceAlert },
        refresh: true,
      });
      return;
    }
    this.quietShareChecks += 1;
    if (this.quietShareChecks >= SHARE_RECORD_CLEAR_CHECKS) {
      this.unrecordedSinceAlert = 0;
      await this.resolveAlert('share_record_failed');
    }
  }

  async checkGiveawayRules() {
    const daily = this.lotteryManager && this.lotteryManager.daily;
    if (!daily) return;
    if (daily.enabled() && !daily.rules()) {
      await this.triggerAlert('giveaway_rules_invalid', {
        level: 'warning',
        message: 'The daily giveaway is on, but its saved rules are invalid, so no draw will run. ' +
          'Open admin → Incentives and save them again. The maximum must stay below one block reward.',
        data: {},
      });
    } else {
      await this.resolveAlert('giveaway_rules_invalid');
    }
  }

  /**
   * Blocks that matured but were never credited — audit §J5-8.
   *
   * This is the gap every other money detector leaves open. `coverage_shortfall` fires when
   * the wallet holds LESS than the ledger owes; a stalled pipeline is the mirror image (the
   * wallet holds MORE, because rewards arrive and are never distributed), and a surplus is
   * the shape of a healthy pool. `ledger_integrity_drift` is ledger-vs-log and cannot see it
   * either — nothing moved, consistently. `checkOrphanedBlocks` only counts 'orphaned'.
   *
   * So the signal has to come from the blocks table itself, and it is unambiguous: a block
   * more than `confirm_depth` deep that is still 'immature' means the maturity sweep is not
   * running (a poisoned nonce row, an unreachable node, a classification refusal), and a
   * block sitting in 'confirmed' means maturity worked but distribution did not.
   *
   * Warning, never a freeze. Freezing payouts would punish miners for a fault that is already
   * withholding their money, and the condition is legitimately transient during a node outage
   * — which is why the immature side is given a full extra confirm_depth of slack.
   */
  async checkDistributionStalled() {
    try {
      const confirmDepth = this.config.network === 'mainnet'
        ? (this.config.confirm_depth_mainnet || 1440)
        : (this.config.confirm_depth_testnet || 100);

      // Tip height from the blocks/shares the pool has seen, not from the node: this check
      // must keep working while the node is unreachable, which is one of the states it exists
      // to report. MAX(block_height) over shares is the pool's own view of the chain head.
      const tipRow = this.db.prepare('SELECT MAX(block_height) AS h FROM shares').get();
      const tip = (tipRow && tipRow.h) || 0;

      // 'confirmed' = matured, distribution owed. distributeConfirmedBlocks runs every 30s,
      // so anything older than STALE_CONFIRMED_S has failed repeatedly, not just once.
      const STALE_CONFIRMED_S = 1800; // 30 min = ~60 missed distribution ticks
      const stuckConfirmed = this.db.prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(reward), 0) AS grin, MIN(height) AS lowest
         FROM blocks
         WHERE status = 'confirmed' AND COALESCE(confirmed_at, found_at) < unixepoch() - ?`
      ).get(STALE_CONFIRMED_S);

      // 'immature' past DOUBLE the confirm depth: the sweep should have judged it long ago.
      // The doubling is deliberate slack for a node outage or a slow resync.
      const stuckImmature = tip > 0
        ? this.db.prepare(
            `SELECT COUNT(*) AS n, COALESCE(SUM(reward), 0) AS grin, MIN(height) AS lowest
             FROM blocks WHERE status = 'immature' AND height <= ?`
          ).get(tip - confirmDepth * 2)
        : { n: 0, grin: 0, lowest: null };

      const total = stuckConfirmed.n + stuckImmature.n;
      if (total === 0) {
        await this.resolveAlert('distribution_stalled');
        return;
      }

      const parts = [];
      if (stuckImmature.n > 0) {
        parts.push(
          `${stuckImmature.n} block(s) still 'immature' more than ${confirmDepth * 2} blocks ` +
          `deep (oldest height ${stuckImmature.lowest}) — the maturity sweep is not completing`
        );
      }
      if (stuckConfirmed.n > 0) {
        parts.push(
          `${stuckConfirmed.n} block(s) 'confirmed' but undistributed for over ` +
          `${Math.round(STALE_CONFIRMED_S / 60)} min (oldest height ${stuckConfirmed.lowest}) — ` +
          `reward distribution is failing`
        );
      }
      const grin = Number((stuckConfirmed.grin + stuckImmature.grin).toFixed(9));

      await this.triggerAlert('distribution_stalled', {
        level: 'critical',
        message:
          `Block rewards are not reaching miners: ${parts.join('; ')}. ` +
          `${grin} GRIN is sitting in the pool wallet uncredited. Check the backend log for ` +
          `'maturity sweep aborted' or 'Reward distribution failed'.`,
        data: {
          stuck_immature: stuckImmature.n,
          stuck_confirmed: stuckConfirmed.n,
          uncredited_grin: grin,
          lowest_height: Math.min(
            ...[stuckImmature.lowest, stuckConfirmed.lowest].filter(v => v !== null && v !== undefined)
          ),
          confirm_depth: confirmDepth,
        },
      });
    } catch (err) {
      this.error(`Distribution stall check failed: ${err.message}`);
    }
  }

  /**
   * Trigger an alert (or update existing one)
   */
  // Resolves false if the alert row could not be stored.
  async triggerAlert(alertType, details) {
    let stored = false;
    try {
      const now = new Date().toISOString();

      // Check if alert already exists and is active
      const stmt = this.db.prepare(`
        SELECT id, occurrence_count FROM alerts
        WHERE type = ? AND status = 'active'
        ORDER BY triggered_at DESC LIMIT 1
      `);
      const existing = stmt.get(alertType);

      // `separate` is for events that each carry their own data, such as a block to enter by hand.
      if (existing && !details.separate) {
        // Update existing alert
        const updateStmt = this.db.prepare(`
          UPDATE alerts
          SET occurrence_count = occurrence_count + 1, last_seen = ?
          WHERE id = ?
        `);
        updateStmt.run(now, existing.id);
        // `refresh` is for a running total: the row keeps the latest figure, with no new delivery.
        if (details.refresh) {
          this.db.prepare('UPDATE alerts SET message = ?, data = ? WHERE id = ?')
            .run(details.message, JSON.stringify(details.data || {}), existing.id);
        }
        return true;
      }

      // Create new alert
      const insertStmt = this.db.prepare(`
        INSERT INTO alerts (type, level, message, data, status, triggered_at, last_seen)
        VALUES (?, ?, ?, ?, 'active', ?, ?)
      `);
      const result = insertStmt.run(
        alertType,
        details.level || 'warning',
        details.message,
        JSON.stringify(details.data || {}),
        now,
        now
      );

      stored = true;
      this.log(`Alert triggered: ${alertType} (level: ${details.level})`);

      // Deliver alert (email, webhook, etc.)
      await this.deliverAlert(result.lastInsertRowid, alertType, details);

    } catch (err) {
      this.error(`Failed to trigger alert: ${err.message}`);
    }
    return stored;
  }

  /**
   * Resolve an alert (mark as resolved)
   */
  async resolveAlert(alertType) {
    try {
      const stmt = this.db.prepare(`
        UPDATE alerts
        SET status = 'resolved', resolved_at = datetime('now')
        WHERE type = ? AND status = 'active'
      `);
      const result = stmt.run(alertType);

      if (result.changes > 0) {
        this.log(`Alert resolved: ${alertType}`);
      }

    } catch (err) {
      this.error(`Failed to resolve alert: ${err.message}`);
    }
  }

  /**
   * Deliver alert via configured channels
   */
  async deliverAlert(alertId, alertType, details) {
    if (!this.alertDelivery || typeof this.alertDelivery.send !== 'function') return;
    try {
      // Hand the alert to AlertDelivery, which fans out to every configured channel
      // (Discord/Slack/Telegram webhooks over HTTPS; email over SMTP via an optional
      // nodemailer dependency — skipped with a log line when it isn't installed).
      // It expects data as a JSON string (formatEmailBody re-parses it).
      await this.alertDelivery.send({
        type: alertType,
        level: details.level || 'warning',
        message: details.message,
        occurrence_count: 1,
        triggered_at: new Date().toISOString(),
        data: JSON.stringify(details.data || {})
      });
    } catch (err) {
      this.error(`Alert delivery failed: ${err.message}`);
    }
  }

  /**
   * Get active alerts
   */
  getActiveAlerts() {
    try {
      const stmt = this.db.prepare(`
        SELECT * FROM alerts
        WHERE status = 'active'
        ORDER BY triggered_at DESC
      `);
      return stmt.all();
    } catch (err) {
      this.error(`Failed to get active alerts: ${err.message}`);
      return [];
    }
  }

  /**
   * Get alert history (resolved)
   */
  getResolvedAlerts(limit = 50) {
    try {
      const stmt = this.db.prepare(`
        SELECT * FROM alerts
        WHERE status = 'resolved'
        ORDER BY resolved_at DESC
        LIMIT ?
      `);
      return stmt.all(limit);
    } catch (err) {
      this.error(`Failed to get resolved alerts: ${err.message}`);
      return [];
    }
  }

  /**
   * Acknowledge alert (admin has seen it)
   */
  acknowledgeAlert(alertId) {
    try {
      const stmt = this.db.prepare(`
        UPDATE alerts
        SET acknowledged_at = datetime('now'), acknowledged_by = 'admin'
        WHERE id = ?
      `);
      stmt.run(alertId);
      this.log(`Alert ${alertId} acknowledged`);
      return true;
    } catch (err) {
      this.error(`Failed to acknowledge alert: ${err.message}`);
      return false;
    }
  }

  /**
   * Snooze alert (hide for N minutes)
   */
  snoozeAlert(alertId, snoozeMinutes = 60) {
    try {
      const snoozeUntil = new Date(Date.now() + snoozeMinutes * 60000).toISOString();
      const stmt = this.db.prepare(`
        UPDATE alerts
        SET snoozed_until = ?
        WHERE id = ?
      `);
      stmt.run(snoozeUntil, alertId);
      this.log(`Alert ${alertId} snoozed for ${snoozeMinutes} minutes`);
      return true;
    } catch (err) {
      this.error(`Failed to snooze alert: ${err.message}`);
      return false;
    }
  }

  log(msg) {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [AlertMonitor] ${msg}`);
  }

  error(msg) {
    const timestamp = new Date().toISOString();
    console.error(`[${timestamp}] [AlertMonitor] ERROR: ${msg}`);
  }

  // The rolling payout alerts the withdrawal scheduler raises, folded into the admin health page's
  // Grin Wallet card (/api/admin/health), because a row in the alerts table alone is shown on no
  // admin page. All but the last are resolved
  // by the scheduler itself, so there is no time window here:
  //   payout_held   (critical) — a Tor payout held > 24 h with an unknown outcome
  //   payout_unmined (warning | critical) — paid but not seen mined after 1 h
  //   tor_send_path (warning) — the miner's wallet answers our probe, grin-wallet could not deliver
  //   slate_finalized_elsewhere (critical | warning) — the slatepack expiry gate found a pool slate
  //     finalized outside the backend: critical while a payout is held, warning for a day after one
  //     settled as paid
  //   slate_expiry_unverified (warning) — an expired slatepack was refunded without that check,
  //     because the grin-wallet build does not record the slate state
  //   slate_refunded_but_mined (critical) — an expired slatepack was refunded AND its slate is
  //     confirmed on chain: the miner may have been paid twice (retryExpiredSlateCancels). Raised
  //     once per payout and resolved by NOTHING automatic — only the operator knows when it has
  //     been reconciled — so it is a MANUAL_RESOLVE_TYPES alert: the card carries its id in
  //     `manual_alerts`, and the page's "Mark reconciled" closes it (resolveManual).
  //   reversed_payout_mined (critical) — a paid payout the operator REVERSED (its cancelled tx
  //     never mined) whose kernel later appeared on chain: the miner was paid twice
  //     (watchReversedKernels). One alert lists every such payout found since it was opened;
  //     MANUAL_RESOLVE_TYPES, like the one above.
  //   reversed_kernel_watch_failing (warning) — that watch failed several passes in a row (node
  //     unsynced, stalled or not answering); resolved by the scheduler on the next pass that works.
  //   payout_rejected (critical) — a paid payout's transaction the node refused twice right after
  //     the pool fluffed it (lib/payout-acceptance.js); resolved once no such payout is left.
  //   wallet_phantom_coins (warning) — the wallet counts rewards of orphaned blocks as spendable
  //     (lib/wallet-scan.js); resolved when the phantom check finds none.
  //   wallet_phantoms_persist (warning) — a good scan left phantom coins in place (the node was not
  //     answering during its refresh, or a block is wrongly recorded as orphaned); resolved when the
  //     phantom check finds none.
  //   wallet_drain_check_blind (warning) — the drain comparison has been skipped for an hour
  //     (unsure phantom reading); resolved by checkMoneyIntegrity's next real comparison.
  //   wallet_scan_overdue (warning) — wallet scans keep failing, or one has been due for a day but
  //     blocked; resolved by the next successful scan.
  // 'critical' = up but wrong: it outranks a degraded card, but never masks a wallet that is
  // actually down ('error'). Admin-only surface — never call this for a public route.
  static foldPayoutAlerts(db, card) {
    if (!card) return card;
    for (const type of ['payout_held', 'payout_unmined', 'tor_send_path', 'slate_finalized_elsewhere',
      'slate_expiry_unverified', 'slate_refunded_but_mined', 'reversed_payout_mined', 'reversed_kernel_watch_failing',
      'payout_rejected', 'wallet_phantom_coins', 'wallet_phantoms_persist', 'wallet_scan_overdue',
      'wallet_drain_check_blind']) {
      const a = db.prepare(
        `SELECT id, level, message, occurrence_count FROM alerts WHERE type = ? AND status = 'active' ORDER BY id DESC LIMIT 1`
      ).get(type);
      if (!a) continue;
      if (a.level === 'critical') { if (card.status !== 'error') card.status = 'critical'; }
      else if (card.status === 'ok') card.status = 'warning';
      let msg = a.message;
      if (MANUAL_RESOLVE_TYPES.includes(type)) {
        // A rolling alert keeps only the LATEST message; say so, or a second payout reads as one.
        const n = Number(a.occurrence_count) || 1;
        if (n > 1) msg += ` (${n} occurrences — this shows the latest; the pool log has each one)`;
        (card.manual_alerts = card.manual_alerts || []).push({ id: a.id, type });
      }
      card.message = [card.message, msg].filter(Boolean).join(' · ');
    }
    return card;
  }

  // The address-change alarm is the operator's only warning that a revenue address they did not
  // set is about to become usable, and the 24 h hold exists so they have time to see it. A stolen
  // admin session that could close (or snooze) it right after making the change would turn the
  // hold into a wait with nobody watching. So for the whole hold it can be neither closed nor
  // snoozed. Returns the unix time the lock ends, or 0 when the type is not locked now.
  static closeLockedUntil(db, alertType) {
    if (alertType !== 'operator_revenue_address_changed') return 0;
    const row = db.prepare('SELECT set_at FROM operator_revenue WHERE id = 1').get();
    if (!row) return 0;
    const until = Number(row.set_at) + REVENUE_ADDRESS_HOLD_S;
    return Math.floor(Date.now() / 1000) < until ? until : 0;
  }

  // Close an alert of a MANUAL_RESOLVE_TYPES type (POST /api/admin/alerts/:alertId/resolve, step-up
  // gated + audited). Any other type is refused: those are resolved by the code that raised them,
  // and closing one by hand would only hide a condition that is still true until the next tick.
  // Returns { ok, alert } or { ok: false, code, error }.
  static resolveManual(db, alertId, actor) {
    const a = db.prepare('SELECT id, type, status, message FROM alerts WHERE id = ?').get(alertId);
    if (!a) return { ok: false, code: 404, error: 'alert not found' };
    if (!MANUAL_RESOLVE_TYPES.includes(a.type)) {
      return { ok: false, code: 409, error: `a ${a.type} alert resolves by itself once its cause is gone — it cannot be closed by hand` };
    }
    if (a.status !== 'active') return { ok: false, code: 409, error: 'this alert is already resolved' };
    const lockedUntil = AlertMonitor.closeLockedUntil(db, a.type);
    if (lockedUntil) {
      return { ok: false, code: 409, error: `this alert stays up until the 24 h revenue-address hold ends (${new Date(lockedUntil * 1000).toISOString()}) — so whoever changed the address cannot also silence the alarm` };
    }
    const r = db.prepare(
      `UPDATE alerts SET status = 'resolved', resolved_at = ?, acknowledged_at = datetime('now'), acknowledged_by = ?
        WHERE id = ? AND status = 'active'`
    ).run(new Date().toISOString(), actor == null ? 'admin' : String(actor), a.id);
    if (r.changes !== 1) return { ok: false, code: 409, error: 'this alert is already resolved' };
    return { ok: true, alert: a };
  }
}

// Alerts nothing resolves automatically: the operator closes them after acting (see resolveManual).
// Keep this list short — every entry is an alarm a click can silence.
// operator_revenue_address_changed: the operator confirms the change was theirs, then closes it.
const MANUAL_RESOLVE_TYPES = ['slate_refunded_but_mined', 'reversed_payout_mined', 'operator_revenue_address_changed'];
AlertMonitor.MANUAL_RESOLVE_TYPES = MANUAL_RESOLVE_TYPES;

module.exports = AlertMonitor;
