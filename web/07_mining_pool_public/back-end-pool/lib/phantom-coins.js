/**
 * Phantom coins: block rewards the pool wallet still counts as Unspent although the block that
 * paid them was orphaned, so the chain never held (or no longer holds) the coin.
 *
 * How one arises (grin-wallet v5.5): the wallet sees our block's coinbase on chain and marks it
 * Unspent; the block then loses a reorg. A normal wallet refresh re-checks only outputs tied to an
 * OUTSTANDING transaction (map_wallet_outputs with update_all = false, internal/updater.rs), and a
 * confirmed coinbase is not one, so the coin stays "spendable" until a full scan (owner::scan runs
 * update_outputs with update_all = true). A send that selects it builds a transaction no node
 * will ever accept: mainnet payout #69 spent a 60 GRIN coinbase of orphaned block 4111749.
 *
 * Detection is local and cheap: the wallet's own output list (refresh_from_node = false, no node
 * call) matched against the heights where the pool recorded an ORPHANED block of its own and no
 * other block of its own. Our coinbase can only exist on the main chain at a height where our
 * block is on the main chain, so an Unspent coinbase at such a height is not a real coin.
 * A coinbase with no pool block row at its height is not judged (the pool may predate it).
 */

const r9 = (v) => parseFloat((Number(v) || 0).toFixed(9));

// Heights where the pool's only block(s) are orphaned. One query, no wallet involved.
function orphanedOnlyHeights(db) {
  const rows = db.prepare(
    `SELECT DISTINCT height FROM blocks WHERE status = 'orphaned'
       AND height NOT IN (SELECT height FROM blocks WHERE status != 'orphaned')`
  ).all();
  return new Set(rows.map((r) => Number(r.height)).filter((h) => Number.isInteger(h) && h > 0));
}

// → { checked, orphan_heights, count, amount, spendable_amount, locked_amount,
//     coins: [{ commit, height, value, status }] }
// `amount` = the Unspent phantoms' value in GRIN (it counts in the wallet's total and held);
// `spendable_amount` = the Unspent part past coinbase maturity at the wallet's last known height
// (what also inflates its spendable figure); `locked_amount` = phantoms already LOCKED as inputs of
// a pending payout (they count in held through `amount_locked`, and the refresh that marks them
// Spent would otherwise read as a drop). `orphan_heights` = how many orphaned-only heights the pool
// has, so a caller can tell "nothing to find" from "could not look". checked:false when the wallet
// cannot be read — the caller then adjusts nothing. Never throws.
async function detectPhantomCoins(db, wallet) {
  const none = { checked: false, orphan_heights: 0, count: 0, amount: 0, spendable_amount: 0, locked_amount: 0, coins: [] };
  let heights;
  try { heights = orphanedOnlyHeights(db); } catch (e) { return none; }
  none.orphan_heights = heights.size;
  if (!wallet || typeof wallet.listOutputs !== 'function') return none;
  if (!heights.size) return { ...none, checked: true };
  let list;
  let tip = null;
  try {
    list = await wallet.listOutputs({ includeSpent: false, refresh: false });
    if (typeof wallet.getBalance === 'function') {
      const s = await wallet.getBalance(false);
      const info = Array.isArray(s) ? s[1] : (s || {});
      const t = Number(info.last_confirmed_height);
      tip = Number.isFinite(t) && t > 0 ? t : null;
    }
  } catch (e) {
    return none;
  }
  if (!Array.isArray(list)) return none;
  const coins = [];
  let amount = 0;
  let spendable = 0;
  let locked = 0;
  for (const m of list) {
    const o = (m && m.output) || {};
    if ((o.status !== 'Unspent' && o.status !== 'Locked') || o.is_coinbase !== true) continue;
    const h = Number(o.height);
    if (!heights.has(h)) continue;
    const value = Number(o.value) / 1e9;
    if (!Number.isFinite(value) || value <= 0) continue;
    coins.push({ commit: (m && m.commit) || o.commit || null, height: h, value: r9(value), status: o.status });
    if (o.status === 'Locked') { locked += value; continue; }
    amount += value;
    if (tip != null && Number(o.lock_height) <= tip) spendable += value;
  }
  const unspent = coins.filter((c) => c.status === 'Unspent').length;
  return { checked: true, orphan_heights: heights.size, count: unspent, amount: r9(amount), spendable_amount: r9(spendable),
    locked_amount: r9(locked), coins };
}

module.exports = { detectPhantomCoins, orphanedOnlyHeights };
