const { getDb } = require('./db');
const IncentivesManager = require('./incentives');
const { compareBlockToHeader } = require('./block-identity');
const { parseDonateToken } = require('./stratum-protocol');

class RewardDistributor {
  // grinNode: a GrinNodeAPI. REQUIRED for the pre-credit chain re-verification below — omitting
  // it at the construction site silently turns that check into dead code (audit archive §I3).
  // Left optional so a unit test can construct without a node, but index.js must pass
  // BlockMonitor's instance.
  constructor(config, grinNode = null) {
    this.config = config;
    this.db = getDb();
    this.grinNode = grinNode;
    this.pplnsWindow = 60;
    // Incentive system (prize pool, donations, streak top-ups). No-op unless enabled in admin.
    this.incentives = new IncentivesManager(config);
  }

  async distributeRewards(blockId) {
    try {
      const block = this.db.prepare('SELECT * FROM blocks WHERE id = ?').get(blockId);

      if (!block) {
        throw new Error(`Block ${blockId} not found`);
      }

      if (block.status !== 'confirmed') {
        throw new Error(`Block ${blockId} is not confirmed (status: ${block.status})`);
      }

      // CRITICAL — re-verify against the chain immediately before crediting. This is the
      // second, independent check: OrphanDetector already compared this block when it moved it
      // to 'confirmed', but that ran up to hours earlier, so a reorg (or a compromised
      // block_monitor) in between must not turn into credited balances.
      //
      // get_HEADER, not get_block: a pruned node keeps the full header chain at every height
      // but serves block BODIES only inside the pruning horizon, so get_block is the call that
      // breaks on the standard mainnet-prune deployment. get_header also returns `hash` at the
      // top level — get_block nests it under `.header`, so reading `.hash` off a get_block
      // reply throws a false "hash mismatch" on every block. See audit archive §I3.
      //
      // The comparison itself lives in lib/block-identity.js and is SHARED with
      // orphan-detector.js — two separate comparisons drift apart, and only the other one is
      // destructive on a false mismatch (audit §J5-3).
      if (this.grinNode) {
        try {
          const nodeHeader = await this.grinNode.getHeader(block.height);
          const cmp = compareBlockToHeader(block, nodeHeader);

          // FAIL CLOSED on anything that is not an affirmative match. `unknown` means we
          // could not compare (a legacy row whose nonce was destroyed by the old INTEGER
          // column AND a hash that is not 64-hex) — that is a reason to wait, never a reason
          // to credit. The block stays 'confirmed' and the next tick retries.
          if (cmp.verdict === 'mismatch') {
            throw new Error(
              `[SECURITY ALERT] Block ${block.height} does not match the chain (${cmp.by}): ${cmp.detail}`
            );
          }
          if (cmp.verdict !== 'match') {
            throw new Error(
              `Block ${block.height} could not be verified against the chain: ${cmp.detail}`
            );
          }
          if (cmp.by === 'nonce') {
            // The hash is the comparator this check is meant to run on; the nonce is only
            // ever approximate (see block-identity.js). Landing here is worth reporting.
            console.warn(
              `[WARNING] Block ${block.height} verified by NONCE only — ${cmp.detail}. ` +
              `Report this: the hash comparison is meant to be primary (audit §J5-3).`
            );
          }

          console.log(`[VERIFIED] Block ${block.height} confirmed on blockchain before distribution (by ${cmp.by})`);
        } catch (err) {
          console.error(`[CRITICAL] Blockchain verification failed: ${err.message}`);
          throw new Error(`Blockchain verification failed: ${err.message}`);
        }
      } else {
        // No node = we cannot prove the block we are about to pay for is on-chain. Refuse
        // rather than credit: the block stays 'confirmed' and the next tick retries, which is
        // the safe direction (a delayed payout, never an unverified one).
        throw new Error('Grin node unavailable — refusing to distribute without chain verification');
      }

      const shares = this.getSharesForDistribution(block.height);

      if (shares.length === 0) {
        console.warn(`No shares found for block ${block.height}`);
        // Mark terminal so the monitor doesn't reprocess it every tick. The block
        // matured with no attributable shares — its reward stays in the pool wallet.
        // CAS like the paid path below: only a row still in 'confirmed' may be closed out.
        const closed = this.db.prepare(
          "UPDATE blocks SET status = 'paid' WHERE id = ? AND status = 'confirmed'"
        ).run(blockId);
        if (closed.changes !== 1) {
          return { block_id: blockId, success: false, reason: 'already_settled', shares_count: 0 };
        }
        return {
          block_id: blockId,
          success: false,
          reason: 'no_shares_found',
          shares_count: 0
        };
      }

      const totalDifficulty = shares.reduce((sum, s) => sum + s.difficulty, 0);
      // The rate recorded when the block was FOUND (blocks.js), never the live setting: a block
      // matures ~1 day later, and a fee change in between must not re-price it. Only a row from
      // before fee_percent existed falls back to the live rate — and records it below, so every
      // settled block carries the rate its reward is split at.
      const recordedPct = block.fee_percent === null || block.fee_percent === undefined
        ? NaN : Number(block.fee_percent);
      const feePercent = Number.isFinite(recordedPct) ? recordedPct : Number(this.config.pool_fee_percent) || 0;
      const poolFee = block.reward * (feePercent / 100);
      const minerReward = block.reward - poolFee;

      const distribution = [];

      for (const share of shares) {
        const sharePercent = share.difficulty / totalDifficulty;
        const minerPayout = minerReward * sharePercent;

        distribution.push({
          grin_address: share.grin_address,
          amount: minerPayout,
          share_difficulty: share.difficulty,
          // Donation is per SHARE (design §18.2): the `donateN` token on the worker name this
          // share was mined under, 0 when untagged. The worker name is the only input — nothing
          // is stored per address — so a stranger tagging an address donates only the credit
          // their OWN shares earn, never the owner's.
          donate_pct: (parseDonateToken(share.worker_name) || { percent: 0 }).percent
        });
      }

      // ONE transaction covering the CAS status flip, the miner credits, the pool fee and the
      // incentive rebalance. As four separate write units with the flip last, a crash after the
      // credits commit leaves the block in 'confirmed' — and the monitor's next 30s tick
      // re-credits every miner. See audit archive §I4.
      //
      // The flip goes FIRST inside the transaction: it is the claim. A replay (or a second
      // caller) finds 0 changed rows and throws, rolling the whole thing back before a single
      // balance moves. Ordering it last would leave the same window the bug came from.
      let distributionResult;
      const settle = this.db.transaction(() => {
        const claimed = this.db.prepare(
          "UPDATE blocks SET status = 'paid' WHERE id = ? AND status = 'confirmed'"
        ).run(blockId);
        if (claimed.changes !== 1) {
          const e = new Error(`block ${blockId} is no longer 'confirmed' — already settled`);
          e.alreadySettled = true;
          throw e;
        }
        if (!Number.isFinite(recordedPct)) {
          this.db.prepare('UPDATE blocks SET fee_percent = ? WHERE id = ?').run(feePercent, blockId);
        }
        distributionResult = this.creditBalances(block.height, distribution, minerReward, poolFee);
      });

      try {
        settle();
      } catch (err) {
        if (err.alreadySettled) {
          return { block_id: blockId, success: false, reason: 'already_settled', shares_count: shares.length };
        }
        throw err;
      }

      return {
        block_id: blockId,
        block_height: block.height,
        success: true,
        total_reward: block.reward,
        fee_percent: feePercent,
        pool_fee: poolFee,
        miner_reward: minerReward,
        shares_distributed: shares.length,
        unique_miners: new Set(shares.map(s => s.grin_address)).size,
        distribution_count: distribution.length,
        details: distributionResult
      };
    } catch (err) {
      console.error(`Error distributing rewards for block ${blockId}: ${err.message}`);
      return {
        block_id: blockId,
        success: false,
        error: err.message
      };
    }
  }

  getSharesForDistribution(blockHeight) {
    try {
      const windowStart = Math.max(0, blockHeight - this.pplnsWindow);

      const stmt = this.db.prepare(`
        SELECT * FROM shares
        WHERE block_height >= ? AND block_height <= ?
        ORDER BY created_at ASC
      `);

      return stmt.all(windowStart, blockHeight);
    } catch (err) {
      // RETHROW — never `return []`. An empty result is TERMINAL for the block: the caller
      // reads it as "matured with no attributable shares", CAS-flips the row to 'paid' and
      // keeps the whole reward, with nothing left to retry. Swallowing a SQLITE_BUSY /
      // SQLITE_FULL / I-O error into that branch confiscates a full block reward from the
      // miners on a transient fault. Throwing lands in distributeRewards' outer catch, which
      // leaves the block 'confirmed' for the next 30s tick — delayed, never wrong. See §J5-5.
      console.error(`Error fetching shares for distribution: ${err.message}`);
      throw new Error(`share query failed for block height ${blockHeight}: ${err.message}`);
    }
  }

  creditBalances(blockHeight, distribution, minerReward, poolFee) {
    try {
      const minerMap = new Map();
      // address → Σ (share credit × that share's donate %/100), same order as minerMap so a
      // donate100-only address sums to exactly its gross. Only addresses with a tagged share
      // appear; applyToDistribution clamps each to the address's gross (design §18.2).
      const donateMap = new Map();

      for (const entry of distribution) {
        if (!minerMap.has(entry.grin_address)) {
          minerMap.set(entry.grin_address, 0);
        }
        minerMap.set(entry.grin_address, minerMap.get(entry.grin_address) + entry.amount);
        if (entry.donate_pct > 0) {
          donateMap.set(entry.grin_address,
            (donateMap.get(entry.grin_address) || 0) + entry.amount * (entry.donate_pct / 100));
        }
      }

      const results = [];

      // NOTE: no transaction() here — distributeRewards wraps this whole call (plus the
      // confirmed→paid CAS) in one. Opening a nested one would only create a savepoint and
      // obscure that the caller owns atomicity. Never call this outside that transaction.
      for (const [grinAddress, amount] of minerMap) {
        // Mirror the pool-fee path's INSERT OR IGNORE. balance_log.grin_address is a FK and
        // foreign_keys is ON, so a missing account row would otherwise abort the whole
        // distribution and leave the block retrying every 30s forever. See audit archive §I6.
        this.db.prepare(
          'INSERT OR IGNORE INTO miner_accounts (grin_address, balance) VALUES (?, 0)'
        ).run(grinAddress);

        // Real before/after snapshots, never 0 placeholders. balance_log is the ledger the
        // miner sees at /api/account/:addr/balance/log and the one a disputed payout is
        // reconstructed from; zeros make it unauditable. See audit archive §I5.
        const before = this.db.prepare(
          'SELECT balance, balance_locked FROM miner_accounts WHERE grin_address = ?'
        ).get(grinAddress);

        const credited = this.db.prepare(
          'UPDATE miner_accounts SET balance = balance + ?, updated_at = unixepoch() WHERE grin_address = ?'
        ).run(amount, grinAddress);
        if (credited.changes !== 1) {
          throw new Error(`credit failed for ${grinAddress} — account row missing after ensure`);
        }

        this.db.prepare(`
          INSERT INTO balance_log
          (grin_address, event_type, amount, balance_before, balance_after,
           locked_before, locked_after, reference_type, reference_id)
          VALUES (?, 'credit', ?, ?, ?, ?, ?, 'block', ?)
        `).run(grinAddress, amount, before.balance, before.balance + amount,
               before.balance_locked, before.balance_locked, blockHeight);

        results.push({
          grin_address: grinAddress,
          credited: amount
        });
      }

      // poolFee, not the live config rate: the caller priced this block at its recorded rate.
      if (poolFee > 0) {
        const feeAddress = this.config.pool_fee_address || 'pool_fee';
        const stmt = this.db.prepare(`
          INSERT OR IGNORE INTO miner_accounts (grin_address, balance)
          VALUES (?, 0)
        `);
        stmt.run(feeAddress);

        const feeBefore = this.db.prepare(
          'SELECT balance, balance_locked FROM miner_accounts WHERE grin_address = ?'
        ).get(feeAddress);

        this.db.prepare(
          'UPDATE miner_accounts SET balance = balance + ?, updated_at = unixepoch() WHERE grin_address = ?'
        ).run(poolFee, feeAddress);

        this.db.prepare(`
          INSERT INTO balance_log
          (grin_address, event_type, amount, balance_before, balance_after,
           locked_before, locked_after, reference_type, reference_id)
          VALUES (?, 'credit', ?, ?, ?, ?, ?, 'pool_fee', ?)
        `).run(feeAddress, poolFee, feeBefore.balance, feeBefore.balance + poolFee,
               feeBefore.balance_locked, feeBefore.balance_locked, blockHeight);
      }

      // Incentive rebalancing: divert fee-cut + donations into the prize pool and pay streak
      // top-ups. Called directly — the caller's transaction already covers it, and wrapping it
      // again would only open a savepoint (see the note at the top of this method).
      if (this.incentives && this.incentives.enabled()) {
        this.incentives.applyToDistribution(blockHeight, minerMap, poolFee, donateMap);
      }

      return results;
    } catch (err) {
      console.error(`Error crediting balances: ${err.message}`);
      throw err;
    }
  }

  async rewardStats() {
    try {
      // A reversed paid payout's credits (and pool_fee's un-booked chain fee) hand back money that
      // was already in the ledger, so they are not "credited" in this sense; and the flat fee its
      // confirm credited to pool_fee is taken back out (debit/withdrawal_fee_reversed).
      const totalPaid = this.db.prepare(
        `SELECT COALESCE(SUM(CASE
                  WHEN event_type = 'credit' AND reference_type NOT IN
                       ('withdrawal_reversed', 'withdrawal_fee_reversed', 'network_fee_reversed') THEN amount
                  WHEN event_type = 'debit' AND reference_type = 'withdrawal_fee_reversed' THEN -amount
                END), 0) as total
           FROM balance_log`
      ).get();

      // Exclude reserved pseudo-addresses (pool_fee, prize_pool) from miner-facing stats.
      const reserved = IncentivesManager.RESERVED_ADDRESSES;
      const ph = reserved.map(() => '?').join(',');

      const minerCount = this.db.prepare(
        `SELECT COUNT(*) as count FROM miner_accounts WHERE balance > 0 AND grin_address NOT IN (${ph})`
      ).get(...reserved);

      const topMiners = this.db.prepare(`
        SELECT grin_address, balance FROM miner_accounts
        WHERE balance > 0 AND grin_address NOT IN (${ph})
        ORDER BY balance DESC
        LIMIT 10
      `).all(...reserved);

      return {
        total_credited: totalPaid.total,
        miners_with_balance: minerCount.count,
        top_miners: topMiners
      };
    } catch (err) {
      console.error(`Error fetching reward stats: ${err.message}`);
      return {
        total_credited: 0,
        miners_with_balance: 0,
        top_miners: []
      };
    }
  }
}

module.exports = RewardDistributor;
