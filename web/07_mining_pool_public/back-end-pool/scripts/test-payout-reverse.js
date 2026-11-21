// Paid-payout reversal regression tests — WithdrawalScheduler.reversePaidPayout, its ledger
// mirror (_reverseConfirmedLedger), the reversed-kernel watch, the wallet tx-id capture, the
// node lookups behind them (GrinNodeAPI.findKernel / mempoolHasKernel) and the admin route.
//
// A reversal credits a miner for a payout already marked paid, so every gate decides whether a
// miner can be paid twice. Each gate gets an executable refusal test that also proves no money
// moved, and the ledger is checked against the money statement (lib/reconciliation.js).
//
// Runs the REAL scheduler and reconciliation against a throwaway SQLite file in the OS temp dir;
// only the wallet (Owner API) and the node client are stubbed, because those are the process
// boundaries. Never touches the pool DB.
// Run: node scripts/test-payout-reverse.js
const path = require('path');
const fs = require('fs');
const os = require('os');
const { routeSource } = require('./lib/app-source');

const APP = path.resolve(__dirname, '..');
const dbFile = path.join(os.tmpdir(), `pool-reverse-${Date.now()}.sqlite`);

// node-fetch is replaced before grin-node.js loads it, so findKernel / mempoolHasKernel run their
// real response parsing against canned node answers (section N).
let fetchAnswer = null;
const fetchPath = require.resolve('node-fetch', { paths: [APP] });
require.cache[fetchPath] = {
  id: fetchPath, filename: fetchPath, loaded: true,
  exports: async () => {
    const a = typeof fetchAnswer === 'function' ? fetchAnswer() : fetchAnswer;
    if (a instanceof Error) throw a;
    return { ok: true, status: 200, statusText: 'OK', json: async () => a };
  },
};

const { initDb, getDb, createSchema, closeDb } = require(path.join(APP, 'lib/db.js'));
initDb(dbFile);
const db = getDb();
createSchema();

const WithdrawalScheduler = require(path.join(APP, 'lib/withdrawal-scheduler.js'));
const GrinNodeAPI = require(path.join(APP, 'lib/grin-node.js'));
const { computeReconciliation } = require(path.join(APP, 'lib/reconciliation.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};
const cleanup = () => {
  try { closeDb(); } catch (_) {}
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbFile + suffix); } catch (_) {}
  }
};
const quiet = async (fn) => {
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { [console.log, console.warn, console.error] = saved; }
};
const thrown = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-9;

const ADDR = 'grin1' + 'q'.repeat(58);
const OTHER = 'grin1' + 'z'.repeat(58);
const KERNEL = '08' + '61'.repeat(32);
const SLATE = 'a175b83f-630a-431c-9b08-b12f492a3023';
const config = { network: 'mainnet', withdrawal_fee: 0.04, wallet_send_timeout_ms: 120000 };
const A = 10, F = 0.04, N = 0.0235;   // gross payout, flat fee, real chain fee
const REWARD = 100;                    // the miner's one block reward; the wallet holds exactly it

// ─── Harness ─────────────────────────────────────────────────────────────────
const reset = () => {
  for (const t of ['withdrawal_events', 'withdrawals', 'balance_log', 'miner_accounts', 'alerts', 'admin_audit_log']) {
    db.prepare(`DELETE FROM ${t}`).run();
  }
};

// A miner credited one reward, then a payout locked, sent and CONFIRMED through the real confirm
// path (_creditConfirm → _releaseLockAndDebit), so the ledger rows a reversal mirrors are the
// ones production writes. Returns the withdrawal id.
function seedPaid(s, { slate = SLATE, addr = ADDR, fee = N, amount = A, feeCharged = F } = {}) {
  db.prepare('INSERT OR IGNORE INTO miner_accounts (grin_address, balance, balance_locked) VALUES (?, 0, 0)').run(addr);
  db.prepare('UPDATE miner_accounts SET balance = balance + ? WHERE grin_address = ?').run(REWARD, addr);
  db.prepare(`INSERT INTO balance_log (grin_address, event_type, amount, balance_before, balance_after,
              locked_before, locked_after, reference_type, reference_id) VALUES (?, 'credit', ?, 0, ?, 0, 0, 'block', 1)`)
    .run(addr, REWARD, REWARD);
  const id = Number(db.prepare(
    `INSERT INTO withdrawals (grin_address, amount, fee, fee_charged, status, method, slate_id, created_at)
     VALUES (?, ?, ?, ?, 'tor_sending', 'tor', ?, unixepoch() - 7200)`
  ).run(addr, amount, fee, feeCharged, slate).lastInsertRowid);
  db.prepare('UPDATE miner_accounts SET balance = balance - ?, balance_locked = balance_locked + ? WHERE grin_address = ?')
    .run(amount, amount, addr);
  db.prepare(`INSERT INTO balance_log (grin_address, event_type, amount, balance_before, balance_after,
              locked_before, locked_after, reference_type, reference_id) VALUES (?, 'lock', ?, ?, ?, 0, ?, 'withdrawal', ?)`)
    .run(addr, amount, REWARD, REWARD - amount, amount, id);
  s._creditConfirm(id, 'tor_sending', 'Successfully sent');
  db.prepare('UPDATE withdrawals SET confirmed_at = unixepoch() - 7000 WHERE id = ?').run(id);
  return id;
}

const cancelledTx = (over = {}) => ({ id: 942, tx_type: 'TxSentCancelled', tx_slate_id: SLATE, confirmed: false,
  kernel_excess: KERNEL, amount_debited: '18763662336778', amount_credited: '57937210722', ...over });

function newScheduler({ txs = [cancelledTx()], walletReadable = true, node = {} } = {}) {
  const s = new WithdrawalScheduler(config, {
    async getTransactions() {
      if (!walletReadable) throw new Error('owner API down');
      return typeof txs === 'function' ? txs() : txs;
    },
    async getBalance() {
      return [true, { total: String(REWARD * 1e9), amount_locked: '0', amount_currently_spendable: String(REWARD * 1e9) }];
    },
  });
  s.walletTor = { async repostTx() { return { ok: true, output: '' }; } };
  s.incentives = { maybePayJoinBonus() {} };
  // A healthy node by default: synced, peered, tip TIP mined a minute ago. node.status /
  // node.headerAge override it. Only the kernel and pool lookups are recorded in `calls`.
  s.grinNode = {
    calls: [],
    async getStatus() {
      if (node.status) return node.status();
      return { ok: true, height: TIP, synced: true, sync_status: 'no_sync', peer_count: 8 };
    },
    async getHeader(h) {
      const age = node.headerAge != null ? node.headerAge : 60;
      return { height: h, timestamp: new Date(Date.now() - age * 1000).toISOString() };
    },
    async findKernel(k, minHeight) { this.calls.push(['kernel', k, minHeight]); if (node.kernel) return node.kernel(k, minHeight); return { found: false }; },
    async mempoolHasKernel(k) { this.calls.push(['pool', k]); if (node.pool) return node.pool(k); return { present: false, size: 3 }; },
  };
  return s;
}
const TIP = 3400000;

const acct = (a = ADDR) => db.prepare('SELECT balance, balance_locked FROM miner_accounts WHERE grin_address = ?').get(a) || { balance: 0, balance_locked: 0 };
const rowOf = (id) => db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
const ledgerOf = (id) => db.prepare(
  `SELECT grin_address, event_type, reference_type, amount FROM balance_log WHERE reference_id = ?
    AND reference_type IN ('withdrawal_reversed','withdrawal_fee_reversed','network_fee_reversed') ORDER BY id`
).all(id);
const snapshot = () => JSON.stringify({
  a: acct(), p: acct('pool_fee'),
  n: db.prepare('SELECT COUNT(*) AS n FROM balance_log').get().n,
  st: db.prepare('SELECT id, status, kernel_excess FROM withdrawals ORDER BY id').all(),
});

(async () => {
  console.log('\nPaid-payout reversal\n');

  // ── 1. Gates: each refuses with its code and moves no money ──────────────────
  console.log('1. gates');
  {
    const refuse = async (label, code, rx, setup) => {
      reset();
      const ctx = await setup();
      const before = snapshot();
      const e = await thrown(() => quiet(() => ctx.s.reversePaidPayout(ctx.id, { adminId: 7, reason: 'test' })));
      ok(`G. ${label} → ${code}, nothing moved`, !!e && e.code === code && (!rx || rx.test(e.message)) && snapshot() === before,
        e ? `${e.code} ${e.message}` : 'no error');
    };
    await refuse('unknown payout id', 404, /not found/, async () => ({ s: newScheduler(), id: 99999 }));
    await refuse('a payout that is not paid (tor_checking)', 409, /only a paid payout/, async () => {
      const s = newScheduler(); const id = seedPaid(s);
      db.prepare("UPDATE withdrawals SET status = 'tor_checking' WHERE id = ?").run(id); return { s, id };
    });
    await refuse('a paid payout with a kernel on record (mined)', 409, /MINED/, async () => {
      const s = newScheduler(); const id = seedPaid(s);
      db.prepare('UPDATE withdrawals SET kernel_excess = ? WHERE id = ?').run(KERNEL, id); return { s, id };
    });
    await refuse('an operator revenue withdrawal', 409, /operator revenue/, async () => {
      const s = newScheduler(); const id = seedPaid(s, { addr: 'pool_fee' }); return { s, id };
    });
    await refuse('no slate id captured', 409, /no slate id/, async () => {
      const s = newScheduler(); const id = seedPaid(s);
      db.prepare('UPDATE withdrawals SET slate_id = NULL WHERE id = ?').run(id); return { s, id };
    });
    await refuse('the slate is also on another payout row', 409, /another payout/, async () => {
      const s = newScheduler(); const id = seedPaid(s); seedPaid(s, { addr: OTHER }); return { s, id };
    });
    await refuse('no Owner API wallet', 503, /Owner API/, async () => {
      const s = newScheduler(); const id = seedPaid(s); s.wallet = null; return { s, id };
    });
    await refuse('no node client', 503, /node API/, async () => {
      const s = newScheduler(); const id = seedPaid(s); s.grinNode = null; return { s, id };
    });
    await refuse('the wallet tx log cannot be read', 503, /could not be read/, async () => {
      const s = newScheduler({ walletReadable: false }); const id = seedPaid(s); return { s, id };
    });
    await refuse('the slate is still a LIVE unconfirmed TxSent', 409, /live, not cancelled/, async () => {
      const s = newScheduler({ txs: [cancelledTx({ tx_type: 'TxSent' })] }); const id = seedPaid(s); return { s, id };
    });
    await refuse('the slate is a CONFIRMED TxSent', 409, /CONFIRMED/, async () => {
      const s = newScheduler({ txs: [cancelledTx({ tx_type: 'TxSent', confirmed: true })] }); const id = seedPaid(s); return { s, id };
    });
    await refuse('a cancelled entry AND a live TxSent for the slate', 409, /live/, async () => {
      const s = newScheduler({ txs: [cancelledTx(), cancelledTx({ id: 943, tx_type: 'TxSent' })] }); const id = seedPaid(s); return { s, id };
    });
    await refuse('no cancelled entry for the slate', 409, /no cancelled entry/, async () => {
      const s = newScheduler({ txs: [cancelledTx({ tx_slate_id: 'someone-else' })] }); const id = seedPaid(s); return { s, id };
    });
    await refuse('the cancelled entry carries no kernel', 409, /no kernel/, async () => {
      const s = newScheduler({ txs: [cancelledTx({ kernel_excess: null })] }); const id = seedPaid(s); return { s, id };
    });
    await refuse('the kernel IS on chain', 409, /IS on chain at height 3400000/, async () => {
      const s = newScheduler({ node: { kernel: () => ({ found: true, height: 3400000 }) } }); const id = seedPaid(s); return { s, id };
    });
    await refuse('the node cannot answer get_kernel', 503, /could not say/, async () => {
      const s = newScheduler({ node: { kernel: () => { throw new Error('ECONNREFUSED'); } } }); const id = seedPaid(s); return { s, id };
    });
    await refuse("the node's tx pool still holds it", 409, /still holds/, async () => {
      const s = newScheduler({ node: { pool: () => ({ present: true, size: 1 }) } }); const id = seedPaid(s); return { s, id };
    });
    await refuse("the node's tx pool cannot be read", 503, /tx pool could not be read/, async () => {
      const s = newScheduler({ node: { pool: () => { throw new Error('timeout'); } } }); const id = seedPaid(s); return { s, id };
    });
    await refuse("the confirm's ledger debit is gone (pruned)", 409, /not in the raw ledger/, async () => {
      const s = newScheduler(); const id = seedPaid(s);
      db.prepare("DELETE FROM balance_log WHERE reference_id = ? AND event_type = 'debit'").run(id); return { s, id };
    });
  }
  {
    // The pruned-ledger refusal rolls the claim back: the row is still paid, not half-reversed.
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    db.prepare("DELETE FROM balance_log WHERE reference_id = ? AND event_type = 'debit'").run(id);
    await thrown(() => quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' })));
    ok('G. …and that refusal leaves the row confirmed with no fail_code (claim rolled back)',
      rowOf(id).status === 'confirmed' && rowOf(id).fail_code === null && rowOf(id).reversed_kernel === null);
  }

  // ── 2. Happy path: exact ledger rows, balances, row state ────────────────────
  console.log('2. reversal (fee_booked = 0)');
  let recBefore, recAfter;
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    recBefore = await computeReconciliation(db, s.wallet, false);
    const r = await quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 'never mined, cancelled -i 942' }));
    recAfter = await computeReconciliation(db, s.wallet, false);
    const rows = ledgerOf(id);
    ok('2a. returns the full amount, fee included', near(r.returned, A) && near(r.fee_returned, F) && near(r.network_fee_unbooked, 0) &&
      r.wallet_tx_id === 942 && r.kernel === KERNEL, JSON.stringify(r));
    ok('2b. ledger: miner +net, miner +fee, pool_fee −fee — and nothing else',
      rows.length === 3 &&
      rows[0].grin_address === ADDR && rows[0].event_type === 'credit' && rows[0].reference_type === 'withdrawal_reversed' && near(rows[0].amount, A - F) &&
      rows[1].grin_address === ADDR && rows[1].event_type === 'credit' && rows[1].reference_type === 'withdrawal_fee_reversed' && near(rows[1].amount, F) &&
      rows[2].grin_address === 'pool_fee' && rows[2].event_type === 'debit' && rows[2].reference_type === 'withdrawal_fee_reversed' && near(rows[2].amount, F),
      JSON.stringify(rows));
    ok('2c. the miner is back to the whole reward, nothing locked; pool_fee back to 0',
      near(acct().balance, REWARD) && near(acct().balance_locked, 0) && near(acct('pool_fee').balance, 0), JSON.stringify([acct(), acct('pool_fee')]));
    const w = rowOf(id);
    ok("2d. row: status 'reversed', fail_code 'tx_not_mined', kernel kept to watch, wallet tx id recorded, no kernel_excess",
      w.status === 'reversed' && w.fail_code === 'tx_not_mined' && w.reversed_kernel === KERNEL && w.wallet_tx_id === 942 &&
      w.kernel_excess === null && /reversed by the operator/.test(w.fail_detail), JSON.stringify(w));
    const ev = db.prepare("SELECT * FROM withdrawal_events WHERE withdrawal_id = ? AND to_status = 'reversed'").get(id);
    ok('2e. one event: confirmed → reversed, by admin #7, with the reason and the evidence',
      !!ev && ev.from_status === 'confirmed' && ev.triggered_by === 'admin' && Number(ev.actor_id) === 7 &&
      /never mined, cancelled -i 942/.test(ev.note) && /TxSentCancelled/.test(ev.note) && /not on chain/.test(ev.note), JSON.stringify(ev));
    ok('2f. both node questions were asked, about the cancelled entry\'s kernel',
      s.grinNode.calls.length === 2 && s.grinNode.calls.every(([, k]) => k === KERNEL), JSON.stringify(s.grinNode.calls));
    ok('2g. no withdrawal cooldown starts (no reversal/withdrawal row is written)',
      !db.prepare("SELECT 1 FROM balance_log WHERE event_type = 'reversal' AND reference_type = 'withdrawal'").get());
  }

  // ── 3. The money statement: integrity, coverage, flow, fee bucket ────────────
  console.log('3. reconciliation');
  ok('3a. integrity_drift is 0 before AND after', near(recBefore.checks.integrity_drift, 0) && near(recAfter.checks.integrity_drift, 0),
    `${recBefore.checks.integrity_drift} / ${recAfter.checks.integrity_drift}`);
  ok('3b. coverage: before, the cancelled payout over-reads by exactly A − F + N', near(recBefore.checks.coverage_full_gap, A - F + N),
    String(recBefore.checks.coverage_full_gap));
  ok('3c. coverage: after, the gap is exactly 0 (wallet holds what the ledger owes)', near(recAfter.checks.coverage_full_gap, 0),
    String(recAfter.checks.coverage_full_gap));
  ok('3d. flow: paid to miners falls from A − F to 0; nothing shows as money IN',
    near(recBefore.flows.lifetime.out.payouts, A - F) && near(recAfter.flows.lifetime.out.payouts, 0) &&
    near(recAfter.flows.lifetime.in.total, recBefore.flows.lifetime.in.total) && near(recAfter.flows.lifetime.out.payout_network_fees, 0),
    JSON.stringify([recBefore.flows.lifetime, recAfter.flows.lifetime]));
  ok('3e. fee bucket: collected falls by F; balance 0',
    near(recBefore.ledger.buckets.pool_fee.collected, F) && near(recAfter.ledger.buckets.pool_fee.collected, 0) &&
    near(recAfter.ledger.buckets.pool_fee.balance, 0), JSON.stringify(recAfter.ledger.buckets.pool_fee));
  {
    // fee_booked = N: a revenue withdrawal already debited the chain fee from pool_fee.
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    db.transaction(() => s._bookNetworkFees())();
    const before = await computeReconciliation(db, s.wallet, false);
    const r = await quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' }));
    const after = await computeReconciliation(db, s.wallet, false);
    const rows = ledgerOf(id);
    ok('3f. fee_booked = N: pool_fee gets the booked chain fee back (credit network_fee_reversed N)',
      near(r.network_fee_unbooked, N) && rows.length === 4 && rows[3].grin_address === 'pool_fee' &&
      rows[3].event_type === 'credit' && rows[3].reference_type === 'network_fee_reversed' && near(rows[3].amount, N), JSON.stringify(rows));
    ok('3g. fee_booked = N: integrity 0, coverage A − F + N → 0, pool_fee balance 0',
      near(before.checks.integrity_drift, 0) && near(after.checks.integrity_drift, 0) &&
      near(before.checks.coverage_full_gap, A - F + N) && near(after.checks.coverage_full_gap, 0) && near(acct('pool_fee').balance, 0),
      JSON.stringify([before.checks.coverage_full_gap, after.checks.coverage_full_gap, acct('pool_fee')]));
    ok('3h. fee_booked = N: network_fees_booked nets back to 0',
      near(before.ledger.buckets.pool_fee.network_fees_booked, N) && near(after.ledger.buckets.pool_fee.network_fees_booked, 0),
      JSON.stringify(after.ledger.buckets.pool_fee));
  }

  // ── 4. Races ─────────────────────────────────────────────────────────────────
  console.log('4. races');
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    const res = await quiet(() => Promise.allSettled([
      s.reversePaidPayout(id, { adminId: 7, reason: 'a' }), s.reversePaidPayout(id, { adminId: 8, reason: 'b' })]));
    const won = res.filter((x) => x.status === 'fulfilled').length;
    const lost = res.filter((x) => x.status === 'rejected' && x.reason.code === 409).length;
    ok('4a. two reversals at once: exactly one credits, the other is refused (409)',
      won === 1 && lost === 1 && near(acct().balance, REWARD) && ledgerOf(id).length === 3, JSON.stringify(res.map((x) => x.status)));
  }
  {
    // The kernel backfill attaches a kernel WHILE the reversal waits on the node: the guarded claim
    // (kernel_excess IS NULL) must refuse it, so a payout that mined is never also credited back.
    reset();
    let id;
    const s = newScheduler({ node: { kernel: () => { db.prepare('UPDATE withdrawals SET kernel_excess = ? WHERE id = ?').run(KERNEL, id); return { found: false }; } } });
    id = seedPaid(s);
    const before = acct().balance;
    const e = await thrown(() => quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' })));
    ok('4b. a kernel attached mid-reversal → refused (409), no credit, row still confirmed',
      !!e && e.code === 409 && near(acct().balance, before) && rowOf(id).status === 'confirmed' && ledgerOf(id).length === 0,
      e ? e.message : 'no error');
  }

  // ── 5. Watchdog interplay + wallet tx id capture ─────────────────────────────
  console.log('5. watchdog');
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    await quiet(() => s._watchUnmined([cancelledTx()]));
    ok("5a. before: the watchdog reads the row 'cancelled' and raises a critical payout_unmined",
      s.chainStateOf(rowOf(id)) === 'cancelled' &&
      !!db.prepare("SELECT 1 FROM alerts WHERE type = 'payout_unmined' AND status = 'active' AND level = 'critical'").get());
    await quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' }));
    await quiet(() => s._watchUnmined([cancelledTx()]));
    ok('5b. after: the reversed row leaves the watch, and payout_unmined resolves',
      s._unminedCandidates(Math.floor(Date.now() / 1000)).length === 0 &&
      !db.prepare("SELECT 1 FROM alerts WHERE type = 'payout_unmined' AND status = 'active'").get());
    ok('5c. chainStateOf a reversed row is null (no chain badge beside "Reversed")', s.chainStateOf(rowOf(id)) === null);
  }
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    const id2 = seedPaid(s, { addr: OTHER, slate: 'second-slate' });
    s._recordWalletTxIds([
      cancelledTx(),
      { id: 950, tx_type: 'TxSent', tx_slate_id: 'second-slate' },
      { id: 951, tx_type: 'TxSentCancelled', tx_slate_id: 'second-slate' },
      { id: 5, tx_type: 'ConfirmedCoinbase', tx_slate_id: null },
    ]);
    ok('5d. the wallet tx id is recorded per slate; a live TxSent wins over a cancelled entry',
      rowOf(id).wallet_tx_id === 942 && rowOf(id2).wallet_tx_id === 950, JSON.stringify([rowOf(id).wallet_tx_id, rowOf(id2).wallet_tx_id]));
    s._recordWalletTxIds([cancelledTx({ id: 7777 })]);
    ok('5e. …and is written once (a later read — say a restored wallet — never overwrites it)', rowOf(id).wallet_tx_id === 942);
  }

  // ── 6. Reversed-kernel watch ─────────────────────────────────────────────────
  console.log('6. kernel watch');
  {
    reset();
    let mined = false;
    const s = newScheduler({ node: { kernel: () => (mined ? { found: true, height: 3400100 } : { found: false }) } });
    const id = seedPaid(s);
    await quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' }));
    await quiet(() => s.watchReversedKernels());
    ok('6a. while the kernel stays off chain: no alert, no kernel written',
      rowOf(id).kernel_excess === null && !db.prepare("SELECT 1 FROM alerts WHERE type = 'reversed_payout_mined'").get());
    mined = true; s._lastReversedScan = 0;
    await quiet(() => s.watchReversedKernels());
    const alert = db.prepare("SELECT * FROM alerts WHERE type = 'reversed_payout_mined' AND status = 'active'").get();
    ok('6b. once it mines: kernel_excess written, row stays reversed, ONE critical alert naming the payout',
      rowOf(id).kernel_excess === KERNEL && rowOf(id).status === 'reversed' && !!alert && alert.level === 'critical' &&
      /paid twice/.test(alert.message) && new RegExp(`#${id}\\b`).test(alert.message), JSON.stringify(alert));
    const balance = acct().balance;
    s._lastReversedScan = 0;
    await quiet(() => s.watchReversedKernels());
    const a2 = db.prepare("SELECT occurrence_count FROM alerts WHERE type = 'reversed_payout_mined' AND status = 'active'").get();
    ok('6c. a later pass neither re-raises it nor moves money', !!a2 && Number(a2.occurrence_count) === 1 && near(acct().balance, balance),
      JSON.stringify(a2));
    const AlertMonitor = require(path.join(APP, 'lib/alert-monitor.js'));
    ok('6d. only the operator closes it (MANUAL_RESOLVE_TYPES) and it shows on the wallet card',
      AlertMonitor.MANUAL_RESOLVE_TYPES.includes('reversed_payout_mined') &&
      AlertMonitor.foldPayoutAlerts(db, { status: 'ok', message: '' }).status === 'critical');
  }
  {
    reset();
    const s = newScheduler({ node: { kernel: () => { throw new Error('node down'); } } });
    const id = seedPaid(s);
    db.prepare("UPDATE withdrawals SET status = 'reversed', reversed_kernel = ? WHERE id = ?").run(KERNEL, id);
    await quiet(() => s.watchReversedKernels());
    ok('6e. a node that does not answer skips the pass (no write, no alert)',
      rowOf(id).kernel_excess === null && !db.prepare("SELECT 1 FROM alerts WHERE type = 'reversed_payout_mined'").get());
  }

  // ── 7. The admin route ───────────────────────────────────────────────────────
  console.log('7. route');
  {
    const src = routeSource('post', '/api/admin/withdrawals/:id/reverse');
    ok('7a. POST /reverse is step-up gated (freshAdmin)',
      /^\s*(?:app|router)\.post\('\/api\/admin\/withdrawals\/:id\/reverse', freshAdmin,/.test(src));
    ok('7b. it requires the typed id and a reason before calling the scheduler',
      /confirm_id/.test(src) && /a reason is required/.test(src) &&
      src.indexOf('a reason is required') < src.indexOf('reversePaidPayout'));
    ok("7c. it writes an audit row 'withdrawal_reverse' and passes the scheduler's error code through",
      /'withdrawal_reverse'/.test(src) && /err\.code && err\.code >= 400/.test(src));
  }

  // ── 8. Node lookups: only a parsed Ok / NotFound decides (section N) ─────────
  console.log('8. node lookups');
  {
    const node = new GrinNodeAPI({ node_api_url: 'http://127.0.0.1:3413', network: 'mainnet', node_foreign_api_secret: 'x', node_api_secret: 'x' });
    fetchAnswer = { jsonrpc: '2.0', id: 1, result: { Ok: { height: 3400000, mmr_index: 9 } } };
    let r = await node.findKernel(KERNEL);
    ok('8a. get_kernel Ok → found, with its height', r.found === true && r.height === 3400000, JSON.stringify(r));
    fetchAnswer = { jsonrpc: '2.0', id: 1, result: { Err: 'NotFound' } };
    r = await node.findKernel(KERNEL);
    ok("8b. the node's own Err NotFound → not found", r.found === false, JSON.stringify(r));
    fetchAnswer = { jsonrpc: '2.0', id: 1, result: { Err: { Internal: 'lmdb' } } };
    ok('8c. any other node Err → throws (refuse)', !!(await thrown(() => node.findKernel(KERNEL))));
    fetchAnswer = { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } };
    ok('8d. a JSON-RPC envelope error → throws (refuse), never "not found"', !!(await thrown(() => node.findKernel(KERNEL))));
    fetchAnswer = new Error('connect ECONNREFUSED');
    ok('8e. a transport failure → throws (refuse)', !!(await thrown(() => node.findKernel(KERNEL))));
    fetchAnswer = { jsonrpc: '2.0', id: 1, result: { Ok: [{ src: 'Broadcast', tx: { body: { kernels: [{ excess: KERNEL.toUpperCase() }] } } }, { tx: {} }] } };
    r = await node.mempoolHasKernel(KERNEL);
    ok('8f. tx pool holding the kernel → present (case-insensitive), with the pool size', r.present === true && r.size === 2, JSON.stringify(r));
    fetchAnswer = { jsonrpc: '2.0', id: 1, result: { Ok: [] } };
    r = await node.mempoolHasKernel(KERNEL);
    ok('8g. an empty tx pool → not present', r.present === false && r.size === 0);
    fetchAnswer = { jsonrpc: '2.0', id: 1, result: { Err: 'Internal' } };
    ok('8h. a tx pool read the node refuses → throws (refuse)', !!(await thrown(() => node.mempoolHasKernel(KERNEL))));
    fetchAnswer = { jsonrpc: '2.0', id: 1, result: { Ok: { not: 'a list' } } };
    ok('8i. a tx pool answer that is not a list → throws (refuse)', !!(await thrown(() => node.mempoolHasKernel(KERNEL))));
  }

  // ── R. Independent review fixes ──────────────────────────────────────────────
  console.log('R. review fixes');
  const refusedClean = async (label, code, rx, s, id) => {
    const before = snapshot();
    const e = await thrown(() => quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' })));
    ok(`${label} → ${code}, nothing moved`, !!e && e.code === code && (!rx || rx.test(e.message)) && snapshot() === before,
      e ? `${e.code} ${e.message}` : 'no error — it reversed');
  };
  // R1 — a lagging, unsynced or peerless node can answer NotFound for a kernel that mined.
  for (const [label, node, rx] of [
    ['R1a. node status not ok', { status: () => ({ ok: false, error: 'ECONNREFUSED' }) }, /node/i],
    ['R1b. node still syncing', { status: () => ({ ok: true, height: TIP, synced: false, sync_status: 'body_sync', peer_count: 8 }) }, /sync/i],
    ['R1c. node with no peers', { status: () => ({ ok: true, height: TIP, synced: true, sync_status: 'no_sync', peer_count: 0 }) }, /peer/i],
    ['R1d. node tip older than 10 min (stalled)', { headerAge: 11 * 60 }, /stale|old|stalled/i],
  ]) {
    reset();
    const s = newScheduler({ node }); const id = seedPaid(s);
    await refusedClean(label, 503, rx, s, id);
  }
  {
    // R2 — fee_booked must be read INSIDE the ledger transaction, not before the awaits.
    reset();
    let s;
    s = newScheduler({ node: { kernel: () => { db.transaction(() => s._bookNetworkFees())(); return { found: false }; } } });
    const id = seedPaid(s);
    const r = await quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' }));
    const rec = await computeReconciliation(db, s.wallet, false);
    ok('R2. network fees booked while the reversal awaits the node → the booked fee comes back too (pool_fee 0, coverage 0)',
      near(r.network_fee_unbooked, N) && near(acct('pool_fee').balance, 0) && near(rec.checks.coverage_full_gap, 0) &&
      near(rec.checks.integrity_drift, 0), JSON.stringify([r.network_fee_unbooked, acct('pool_fee'), rec.checks.coverage_full_gap]));
  }
  // R3 — a repost must never broadcast a tx reversed (or cancelled) after the watchdog's read.
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    let reposts = 0; s.walletTor.repostTx = async () => { reposts++; return { ok: true, output: '' }; };
    const w = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
    db.prepare("UPDATE withdrawals SET status = 'reversed' WHERE id = ?").run(id);
    await quiet(() => s._repostUnmined([{ w, tx: { id: 942 } }], Math.floor(Date.now() / 1000)));
    ok('R3a. a row that left confirmed after the read is not reposted', reposts === 0, `reposts ${reposts}`);
  }
  {
    reset();
    const s = newScheduler({ txs: [cancelledTx()] }); const id = seedPaid(s);
    let reposts = 0; s.walletTor.repostTx = async () => { reposts++; return { ok: true, output: '' }; };
    const w = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
    await quiet(() => s._repostUnmined([{ w, tx: { id: 942 } }], Math.floor(Date.now() / 1000)));
    ok('R3b. a slate the tx log now shows CANCELLED is not reposted', reposts === 0, `reposts ${reposts}`);
  }
  {
    reset();
    const s = newScheduler({ txs: [cancelledTx({ tx_type: 'TxSent' })] }); const id = seedPaid(s);
    let during = null;
    s.walletTor.repostTx = async () => {
      s.wallet.getTransactions = async () => [cancelledTx()];
      during = await thrown(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' }));
      return { ok: true, output: '' };
    };
    const w = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
    await quiet(() => s._repostUnmined([{ w, tx: { id: 942 } }], Math.floor(Date.now() / 1000)));
    ok('R3c. a reversal while a repost of the row is in flight → refused (409)', !!during && during.code === 409 &&
      /repost/i.test(during.message) && rowOf(id).status === 'confirmed', during ? during.message : 'no error');
  }
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    db.prepare(`INSERT INTO withdrawal_events (withdrawal_id, from_status, to_status, triggered_by, note, created_at)
                VALUES (?, 'confirmed', 'confirmed', 'scheduler', 'repost: slate x (tx log id 942) 1/24 — ran', unixepoch() - 300)`).run(id);
    await refusedClean('R3d. a repost 5 min ago', 409, /repost/i, s, id);
    db.prepare("UPDATE withdrawal_events SET created_at = unixepoch() - 1200 WHERE withdrawal_id = ? AND note LIKE 'repost:%'").run(id);
    const r = await thrown(() => quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' })));
    ok('R3e. …20 min ago → allowed', !r && rowOf(id).status === 'reversed', r ? r.message : '');
  }
  // R4 — get_kernel is bounded below by a height derived from the payout's age.
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    const created = rowOf(id).created_at;
    await quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' }));
    const kcall = s.grinNode.calls.find((c) => c[0] === 'kernel');
    const expect = Math.max(0, TIP - Math.ceil((Math.floor(Date.now() / 1000) - created) / 60) - 1440);
    ok('R4a. the reversal asks get_kernel with min_height = tip − payout age in blocks − 1440, and stores it',
      !!kcall && Number.isInteger(kcall[2]) && Math.abs(kcall[2] - expect) <= 1 && rowOf(id).reversed_kernel_min_height === kcall[2],
      JSON.stringify([kcall, expect, rowOf(id).reversed_kernel_min_height]));
    s._lastReversedScan = 0; s.grinNode.calls = [];
    await quiet(() => s.watchReversedKernels());
    const wcall = s.grinNode.calls.find((c) => c[0] === 'kernel');
    ok('R4b. the watch passes the stored min_height', !!wcall && wcall[2] === rowOf(id).reversed_kernel_min_height, JSON.stringify(wcall));
  }
  {
    reset();
    let failing = true;
    const s = newScheduler({ node: { kernel: () => { if (failing) throw new Error('node down'); return { found: false }; } } });
    const id = seedPaid(s);
    db.prepare("UPDATE withdrawals SET status = 'reversed', reversed_kernel = ?, reversed_kernel_min_height = 1 WHERE id = ?").run(KERNEL, id);
    for (let i = 0; i < 3; i++) { s._lastReversedScan = 0; await quiet(() => s.watchReversedKernels()); }
    const a = db.prepare("SELECT * FROM alerts WHERE type = 'reversed_kernel_watch_failing' AND status = 'active'").get();
    ok('R4c. three failed watch passes in a row → a warning alert', !!a && a.level === 'warning', JSON.stringify(a));
    failing = false; s._lastReversedScan = 0;
    await quiet(() => s.watchReversedKernels());
    ok('R4d. …resolved by the next pass that works',
      !db.prepare("SELECT 1 FROM alerts WHERE type = 'reversed_kernel_watch_failing' AND status = 'active'").get());
  }
  // R5 — the returned credits are not earnings.
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    await quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' }));
    const src = routeSource('get', '/api/account/:addr/earnings');
    let handler = null;
    const app = { get: (_p, ...fns) => { handler = fns[fns.length - 1]; } };
    // eslint-disable-next-line no-new-func
    new Function('__d', `with (__d) {\n${src}\n}`)({ app, router: app, db, rateLimiter: { middleware: () => null },
      LEDGER_DIRECTION_SQL: { in: "event_type = 'credit'", out: "event_type = 'debit'" },
      LotteryManager: { prizeTotals: () => ({}) } });
    const res = { status() { return this; }, json(b) { this.body = b; return this; } };
    await quiet(() => handler({ params: { addr: ADDR }, query: {} }, res));
    ok('R5a. account earnings count the block reward only, not the reversed payout\'s credits',
      !!res.body && near(res.body.periods.d30, REWARD), JSON.stringify(res.body && res.body.periods));
    const RewardDistributor = require(path.join(APP, 'lib/rewards.js'));
    const stats = await quiet(() => RewardDistributor.prototype.rewardStats.call({ db }));
    ok('R5b. admin rewardStats total_credited excludes them too', near(stats.total_credited, REWARD), JSON.stringify(stats));
  }
  // Nits.
  {
    reset();
    let id;
    const s = newScheduler({ txs: () => {
      db.prepare("UPDATE withdrawals SET status = 'reversed' WHERE id = ?").run(id);
      return [cancelledTx({ tx_type: 'TxSent', confirmed: true })];
    } });
    id = seedPaid(s);
    await quiet(() => s.backfillKernelProofs());
    ok('N1. the kernel backfill never writes a kernel onto a row reversed during its wallet read', rowOf(id).kernel_excess === null);
  }
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    db.prepare('UPDATE withdrawals SET confirmed_at = unixepoch() - 100 * 86400, created_at = unixepoch() - 100 * 86400 WHERE id = ?').run(id);
    await quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' }));
    s._lastReversedScan = 0; s.grinNode.calls = [];
    await quiet(() => s.watchReversedKernels());
    ok('N2. the watch window runs from the REVERSAL (a 100-day-old payout reversed today is watched)',
      s.grinNode.calls.some((c) => c[0] === 'kernel'), JSON.stringify(s.grinNode.calls));
  }
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s, { amount: 0.04, feeCharged: 0.04 });
    const e = await thrown(() => quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' })));
    ok('N3a. a confirm that debited nothing is refused as "nothing to return", not as "pruned"',
      !!e && e.code === 409 && /nothing to return/i.test(e.message) && !/pruned/.test(e.message), e ? e.message : 'no error');
  }
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    const realDb = s.db;
    s.db = new Proxy(realDb, { get(t, k) {
      if (k === 'prepare') return (sql) => { if (/INSERT INTO balance_log/.test(sql)) throw new Error('disk I/O error'); return t.prepare(sql); };
      const v = t[k]; return typeof v === 'function' ? v.bind(t) : v;
    } });
    const before = snapshot();
    const e = await thrown(() => quiet(() => s.reversePaidPayout(id, { adminId: 7, reason: 't' })));
    s.db = realDb;
    ok('N3b. an unexpected DB error is reported as a failure (500), not as "changed state meanwhile", and rolls back',
      !!e && e.code === 500 && /disk I\/O error/.test(e.message) && !/meanwhile/.test(e.message) && snapshot() === before,
      e ? `${e.code} ${e.message}` : 'no error');
  }
  {
    const pay = fs.readFileSync(path.join(APP, 'admin-panel/js/payments.js'), 'utf8');
    ok('N4. the admin button needs a slate id, and is also offered past the watch window (chain_state null)',
      /canReverse = w\.status === 'confirmed' && !isRevenue\(w\) && !w\.kernel_excess && !!w\.slate_id &&\s*\(w\.chain_state === 'cancelled' \|\| w\.chain_state == null\)/.test(pay));
  }
  {
    // A1 — the min_height margin grows with the payout's age: over a year, blocks run a few percent
    // faster than 60 s, so a fixed 1440-block margin puts the real kernel BELOW min_height and the
    // node answers NotFound for a kernel that mined.
    reset();
    const YEAR = 365 * 86400;
    const ageBlocks = Math.ceil(YEAR / 60);
    const kernelHeight = TIP - Math.ceil(ageBlocks * 1.02);   // mined 2 % earlier than age/60 predicts
    const s = newScheduler({ node: { kernel: (k, minH) => ((minH == null || minH <= kernelHeight)
      ? { found: true, height: kernelHeight } : { found: false }) } });
    const id = seedPaid(s);
    db.prepare('UPDATE withdrawals SET created_at = unixepoch() - ?, confirmed_at = unixepoch() - ? WHERE id = ?').run(YEAR, YEAR, id);
    await refusedClean('A1. a year-old payout whose kernel mined 2 % earlier than age/60 predicts is still FOUND', 409, /IS on chain/, s, id);
    ok('A1b. …because min_height = tip − ageBlocks − max(1440, ⌈ageBlocks × 0.1⌉)',
      s._kernelMinHeight(TIP, rowOf(id)) === Math.max(0, TIP - ageBlocks - Math.max(1440, Math.ceil(ageBlocks * 0.1))),
      String(s._kernelMinHeight(TIP, rowOf(id))));
  }
  {
    reset();
    const s = newScheduler(); const id = seedPaid(s);
    const src = routeSource('post', '/api/admin/withdrawals/:id/reverse');
    let handler = null;
    const app = { post: (_p, ...fns) => { handler = fns[fns.length - 1]; } };
    const fakeDb = { prepare: (sql) => (/admin_audit_log/.test(sql) ? { run() { throw new Error('audit table locked'); } } : db.prepare(sql)) };
    // eslint-disable-next-line no-new-func
    new Function('__d', `with (__d) {\n${src}\n}`)({ app, router: app, db: fakeDb, freshAdmin: null, withdrawalScheduler: s });
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    await quiet(() => handler({ params: { id: String(id) }, body: { confirm_id: String(id), reason: 'r' }, user: { user_id: 7 }, ip: '127.0.0.1' }, res));
    ok('N5. a failed audit insert does not turn a done reversal into a 500 (200, audit_logged false)',
      res.statusCode === 200 && rowOf(id).status === 'reversed' && res.body && res.body.audit_logged === false,
      JSON.stringify({ code: res.statusCode, body: res.body }));
  }
  {
    const pub = fs.readFileSync(path.join(APP, 'routes/public.js'), 'utf8');
    ok('N6. the public API doc names tx_not_mined', /tx_not_mined/.test(pub));
  }
  {
    const src = fs.readFileSync(path.join(APP, 'lib/withdrawal-scheduler.js'), 'utf8');
    const i = src.indexOf('  async backfillKernelProofs() {');
    const before = src.slice(Math.max(0, i - 400), i);
    ok("N7. backfillKernelProofs' own comment sits directly above it", /backfill|_watchUnmined|kernel/i.test(before) && !/_recordWalletTxIds\(txs\) \{[\s\S]*\}\s*$/.test(before) &&
      !/^\s*\}\s*$/m.test(before.split('\n').slice(-2).join('\n')));
  }
  {
    reset();
    let mined = new Set();
    const s = newScheduler({ node: { kernel: (k) => (mined.has(k) ? { found: true, height: TIP } : { found: false }) } });
    const K2 = '09' + '62'.repeat(32);
    const id1 = seedPaid(s);
    const id2 = seedPaid(s, { addr: OTHER, slate: 'slate-two' });
    db.prepare("UPDATE withdrawals SET status = 'reversed', reversed_kernel = ?, reversed_kernel_min_height = 1 WHERE id = ?").run(KERNEL, id1);
    db.prepare("UPDATE withdrawals SET status = 'reversed', reversed_kernel = ?, reversed_kernel_min_height = 1 WHERE id = ?").run(K2, id2);
    mined.add(KERNEL); s._lastReversedScan = 0; await quiet(() => s.watchReversedKernels());
    mined.add(K2); s._lastReversedScan = 0; await quiet(() => s.watchReversedKernels());
    const a = db.prepare("SELECT * FROM alerts WHERE type = 'reversed_payout_mined' AND status = 'active'").get();
    ok('N8. a second mined reversal within the day keeps BOTH payout ids in the alert',
      !!a && new RegExp(`#${id1}\\b`).test(a.message) && new RegExp(`#${id2}\\b`).test(a.message) &&
      JSON.parse(a.data).rows.length === 2, a ? a.message : 'no alert');
  }

  console.log(`\n${fail ? 'FAILURES' : 'ALL PASS'} — ${pass} passed, ${fail} failed\n`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); cleanup(); process.exit(1); });
