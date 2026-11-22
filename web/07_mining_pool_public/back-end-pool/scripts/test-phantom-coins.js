// Phantom-coin regression tests — the root cause of mainnet payout #69: the reward of an
// orphaned pool block stayed "Unspent" in the pool wallet, a payout spent it, and the node refused
// the transaction while grin-wallet logged "successfully posted".
//   P — lib/phantom-coins.js detection and its effect on lib/reconciliation.js
//   S — lib/wallet-scan.js (the scan that removes phantom coins) and WalletAPI.scan
//   A — lib/payout-acceptance.js (the watchdog asks the node, not the wallet's log)
//   N — GrinNodeAPI.unspentOf response parsing
//
// Runs the REAL scheduler, scanner, acceptance check and reconciliation against a throwaway SQLite
// file in the OS temp dir; only the wallet (Owner API), the wallet CLI and the node client are
// stubbed, because those are the process boundaries. Never touches the pool DB.
// Run: node scripts/test-phantom-coins.js
const path = require('path');
const fs = require('fs');
const os = require('os');

const APP = path.resolve(__dirname, '..');
const dbFile = path.join(os.tmpdir(), `pool-phantom-${Date.now()}.sqlite`);

let fetchAnswer = null;
let fetchBodies = [];
const fetchPath = require.resolve('node-fetch', { paths: [APP] });
require.cache[fetchPath] = {
  id: fetchPath, filename: fetchPath, loaded: true,
  exports: async (url, opts) => {
    fetchBodies.push(opts && opts.body ? JSON.parse(opts.body) : null);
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
const WalletAPI = require(path.join(APP, 'lib/wallet.js'));
const { detectPhantomCoins } = require(path.join(APP, 'lib/phantom-coins.js'));
const { computeReconciliation } = require(path.join(APP, 'lib/reconciliation.js'));
const WalletScanner = require(path.join(APP, 'lib/wallet-scan.js'));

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

const config = { network: 'mainnet', withdrawal_fee: 0.04, wallet_send_timeout_ms: 120000 };
const TIP = 4117000;
const H_ORPHAN = 4111749;        // our only block here is orphaned → its reward is a phantom
const H_SHARED = 4111800;        // an orphaned block AND a confirmed one of ours → a real reward
const ADDR = 'grin1' + 'q'.repeat(58);
const KERNEL = '08' + '61'.repeat(32);
const SLATE = 'a175b83f-630a-431c-9b08-b12f492a3023';
const nano = (g) => String(Math.round(g * 1e9));

const reset = () => {
  for (const t of ['withdrawal_events', 'withdrawals', 'balance_log', 'miner_accounts', 'alerts', 'blocks', 'wallet_scans', 'payout_control']) {
    try { db.prepare(`DELETE FROM ${t}`).run(); } catch (_) {}
  }
};
let blockSeq = 0;
const blockRow = (height, status) => {
  db.prepare('INSERT OR IGNORE INTO miner_accounts (grin_address, balance, balance_locked) VALUES (?, 0, 0)').run(ADDR);
  blockSeq++;
  return db.prepare(
    `INSERT INTO blocks (height, hash, nonce, reward, status, found_by, found_at, created_at)
     VALUES (?, ?, ?, 60, ?, ?, unixepoch() - 86400, unixepoch() - 86400)`
  ).run(height, (blockSeq.toString(16) + 'f').padStart(64, '0'), String(blockSeq), status, ADDR);
};
const freeze = () => db.prepare(
  `INSERT OR REPLACE INTO payout_control (id, frozen, reason, frozen_by, frozen_at, updated_at) VALUES (1, 1, 'test', 'test', unixepoch(), unixepoch())`
).run();

const out = (over) => ({ commit: over.commit || ('09' + 'ab'.repeat(32)), output: {
  commit: over.commit || ('09' + 'ab'.repeat(32)), value: nano(over.value != null ? over.value : 60),
  status: over.status || 'Unspent', height: String(over.height), lock_height: String(over.lock != null ? over.lock : over.height + 1441),
  is_coinbase: over.coinbase !== false, tx_log_entry: 1 } });

// A wallet stub whose outputs, balance and tx log the test controls.
function fakeWallet({ outputs = [], total = 1000, spendable = 900, locked = 0, txs = [], scan, stored } = {}) {
  const w = {
    outputs, total, spendable, locked, txs, scans: [], lockHeld: false,
    async listOutputs() { if (w.listThrows) throw new Error('owner API down'); return w.outputs; },
    async getBalance() {
      return [true, { total: nano(w.total), amount_currently_spendable: nano(w.spendable), amount_locked: nano(w.locked),
        amount_immature: '0', amount_awaiting_confirmation: '0', amount_awaiting_finalization: '0', last_confirmed_height: String(TIP) }];
    },
    async getTransactions() { return typeof w.txs === 'function' ? w.txs() : w.txs; },
    async scan(start, opts) { w.scans.push({ start, opts, lockHeld: w.lockHeld }); if (scan) return scan(start); return null; },
    async getStoredTx(id) { return stored ? stored(id) : null; },
    async withSendLock(fn) { w.lockHeld = true; try { return await fn(); } finally { w.lockHeld = false; } },
  };
  return w;
}

function healthyNode(over = {}) {
  return {
    calls: [],
    async getStatus() { if (over.status) return over.status(); return { ok: true, height: TIP, synced: true, sync_status: 'no_sync', peer_count: 8 }; },
    async getHeader(h) { return { height: h, timestamp: new Date(Date.now() - 60000).toISOString() }; },
    async findKernel(k, min) { this.calls.push(['kernel', k, min]); if (over.kernel) return over.kernel(k); return { found: false }; },
    async mempoolHasKernel(k) { this.calls.push(['pool', k]); if (over.pool) return over.pool(k); return { present: false, size: 4 }; },
    async unspentOf(commits) { this.calls.push(['outputs', commits]); if (over.unspent) return over.unspent(commits); return new Set(); },
  };
}

function newScheduler(wallet, node) {
  const s = new WithdrawalScheduler(config, wallet);
  s.grinNode = node;
  s.incentives = { maybePayJoinBonus() {} };
  s.reposts = [];
  s.walletTor = { async repostTx(id) { s.reposts.push(id); return { ok: true, output: 'post_tx: successfully posted tx' }; } };
  return s;
}

(async () => {
  // ─── P: detection + reconciliation ────────────────────────────────────────
  console.log('\n— P: phantom-coin detection and reconciliation —');
  reset();
  blockRow(H_ORPHAN, 'orphaned');
  blockRow(H_SHARED, 'orphaned');
  blockRow(H_SHARED, 'confirmed');
  blockRow(TIP - 50, 'orphaned');                       // a recent orphan, reward still immature
  const PHANTOM = '09' + '70'.repeat(32);
  const outputs = [
    out({ commit: PHANTOM, height: H_ORPHAN }),                               // phantom, mature
    out({ commit: '08' + '11'.repeat(32), height: TIP - 50 }),                // phantom, immature
    out({ commit: '08' + '22'.repeat(32), height: H_SHARED }),                // real (our confirmed block)
    out({ commit: '08' + '33'.repeat(32), height: H_ORPHAN, status: 'Locked' }),   // Locked → a locked phantom (held only)
    out({ commit: '08' + '44'.repeat(32), height: H_ORPHAN, coinbase: false }),    // not a coinbase
    out({ commit: '08' + '55'.repeat(32), height: 4000000 }),                 // no pool block at its height
  ];
  let wallet = fakeWallet({ outputs, total: 1000, spendable: 900 });
  let p = await detectPhantomCoins(db, wallet);
  ok('P1. only Unspent coinbase outputs at an orphaned-only height are phantoms',
    p.checked && p.count === 2 && near(p.amount, 120) && p.coins.some((c) => c.commit === PHANTOM), JSON.stringify(p));
  ok('P2. the mature phantom counts as spendable, the immature one does not', near(p.spendable_amount, 60), JSON.stringify(p));
  wallet.listThrows = true;
  p = await detectPhantomCoins(db, wallet);
  ok('P3. an unreadable output list → checked:false, nothing judged', !p.checked && p.count === 0);
  wallet.listThrows = false;

  let recon = await computeReconciliation(db, wallet, false);
  ok('P4. reconciliation takes the phantom value out of total, held (locked phantom too) and (mature part) spendable',
    near(recon.wallet.total, 880) && near(recon.wallet.held, 820) && near(recon.wallet.spendable, 840) &&
    near(recon.wallet.phantom.locked_amount, 60) &&
    near(recon.wallet.total_raw, 1000) && recon.wallet.phantom.count === 2, JSON.stringify(recon.wallet));
  wallet.listThrows = true;
  recon = await computeReconciliation(db, wallet, false);
  ok('P5. no listing → no adjustment, phantom.checked false',
    near(recon.wallet.total, 1000) && recon.wallet.phantom.checked === false && recon.wallet.total_raw === undefined);
  wallet.listThrows = false;
  // A scan removes the phantoms: the raw total falls by 120, the adjusted held must not move —
  // otherwise the wallet_drain detector reads the repair as a 120 GRIN drop.
  const heldBefore = (await computeReconciliation(db, wallet, false)).wallet.held;
  wallet.outputs = outputs.filter((o) => o.commit !== PHANTOM && o.commit !== '08' + '11'.repeat(32));
  wallet.total = 880; wallet.spendable = 840;
  const heldAfter = (await computeReconciliation(db, wallet, false)).wallet.held;
  ok('P6. the adjusted held is the same before and after a scan removes the phantoms (no false drain)',
    near(heldBefore, heldAfter), `${heldBefore} → ${heldAfter}`);

  // ─── S: the wallet scan ───────────────────────────────────────────────────
  console.log('\n— S: wallet scan —');
  reset();
  blockRow(H_ORPHAN, 'orphaned');
  wallet = fakeWallet();
  let node = healthyNode();
  let s = newScheduler(wallet, node);
  await quiet(() => s.walletScanner.tick());
  ok('S1. an uncovered orphan past depth → one scan, from tip − 2880, inside the send lock',
    wallet.scans.length === 1 && wallet.scans[0].start === TIP - WalletScanner.SCAN_WINDOW_BLOCKS && wallet.scans[0].lockHeld === true,
    JSON.stringify(wallet.scans));
  let row = db.prepare('SELECT * FROM wallet_scans ORDER BY id DESC LIMIT 1').get();
  ok('S2. the scan is journaled: reason orphan, ok, the orphan it covered',
    row && row.reason === 'orphan' && row.ok === 1 && row.orphan_max_id != null && row.start_height === TIP - 2880, JSON.stringify(row));
  await quiet(() => s.walletScanner.tick());
  ok('S3. a covered orphan and a fresh scan → no second scan', wallet.scans.length === 1);

  reset(); blockRow(H_ORPHAN, 'orphaned');
  wallet = fakeWallet(); s = newScheduler(wallet, healthyNode());
  db.prepare(`UPDATE miner_accounts SET balance_locked = 5 WHERE grin_address = ?`).run(ADDR);
  db.prepare(`INSERT INTO withdrawals (grin_address, amount, status, method) VALUES (?, 5, 'tor_checking', 'tor')`).run(ADDR);
  await quiet(() => s.walletScanner.tick());
  ok('S4. a payout in flight → no scan', wallet.scans.length === 0);
  let e = await thrown(() => quiet(() => s.walletScanner.runNow({ adminId: 1 })));
  ok('S5. "Scan wallet now" with a payout in flight → 409, no scan', e && e.code === 409 && wallet.scans.length === 0, e && e.message);
  for (const st of ['slatepack_pending', 'tor_held', 'finalizing']) {
    db.prepare("UPDATE withdrawals SET status = ?").run(st);
    await quiet(() => s.walletScanner.tick());
  }
  ok('S6. slatepack_pending / tor_held / finalizing each block the scan too', wallet.scans.length === 0);

  reset(); blockRow(H_ORPHAN, 'orphaned');
  wallet = fakeWallet(); s = newScheduler(wallet, healthyNode());
  freeze();
  await quiet(() => s.walletScanner.tick());
  ok('S7. payouts frozen → no automatic scan', wallet.scans.length === 0);
  const r = await quiet(() => s.walletScanner.runNow({ adminId: 7 }));
  row = db.prepare('SELECT * FROM wallet_scans ORDER BY id DESC LIMIT 1').get();
  ok('S8. "Scan wallet now" runs while frozen, journaled as manual by the admin',
    r.ran && r.ok && wallet.scans.length === 1 && row.reason === 'manual' && row.triggered_by === 'admin' && row.actor_id === 7, JSON.stringify(row));

  reset(); blockRow(TIP - 5, 'orphaned');
  wallet = fakeWallet(); s = newScheduler(wallet, healthyNode());
  db.prepare(`INSERT INTO wallet_scans (reason, started_at, finished_at, ok, orphan_max_id) VALUES ('daily', unixepoch() - 60, unixepoch() - 60, 1, 0)`).run();
  await quiet(() => s.walletScanner.tick());
  ok('S9. an orphan not yet ORPHAN_SCAN_DEPTH deep → no scan yet', wallet.scans.length === 0);
  s.grinNode = healthyNode({ status: () => ({ ok: true, height: TIP + 10, synced: true, sync_status: 'no_sync', peer_count: 3 }) });
  await quiet(() => s.walletScanner.tick());
  ok('S10. …and a scan once the tip is past it', wallet.scans.length === 1);

  reset(); blockRow(H_ORPHAN, 'orphaned');
  wallet = fakeWallet(); s = newScheduler(wallet, healthyNode({ status: () => ({ ok: true, height: TIP, synced: false, sync_status: 'body_sync', peer_count: 3 }) }));
  await quiet(() => s.walletScanner.tick());
  e = await thrown(() => quiet(() => s.walletScanner.runNow({ adminId: 1 })));
  ok('S11. an unsynced node → no scan, and "Scan wallet now" answers 503', wallet.scans.length === 0 && e && e.code === 503, e && e.message);

  reset(); blockRow(H_ORPHAN, 'orphaned');
  wallet = fakeWallet({ scan: () => { throw new Error('node timeout'); } });
  s = newScheduler(wallet, healthyNode());
  await quiet(() => s.walletScanner.tick());
  await quiet(() => s.walletScanner.tick());
  ok('S12. a failed scan is journaled and not retried inside the back-off',
    wallet.scans.length === 1 && db.prepare('SELECT ok, error FROM wallet_scans').get().ok === 0);
  for (let i = 0; i < 2; i++) {
    db.prepare('UPDATE wallet_scans SET finished_at = finished_at - ?').run(WalletScanner.RETRY_AFTER_FAIL_S + 1);
    await quiet(() => s.walletScanner.tick());
  }
  const overdue = db.prepare("SELECT level FROM alerts WHERE type = 'wallet_scan_overdue' AND status = 'active'").get();
  ok('S13. three failures in a row → wallet_scan_overdue warning', wallet.scans.length === 3 && overdue && overdue.level === 'warning');

  reset();
  db.prepare(`INSERT INTO wallet_scans (reason, started_at, finished_at, ok, orphan_max_id) VALUES ('daily', unixepoch() - 90000, unixepoch() - 90000, 1, 0)`).run();
  wallet = fakeWallet(); s = newScheduler(wallet, healthyNode());
  await quiet(() => s.walletScanner.tick());
  ok('S14. 24 h since the last good scan → a daily scan',
    wallet.scans.length === 1 && db.prepare('SELECT reason FROM wallet_scans ORDER BY id DESC LIMIT 1').get().reason === 'daily');

  // Phantom found → alert + a 'phantom' scan; the scan removes it → alert resolved.
  reset(); blockRow(H_ORPHAN, 'orphaned');
  const maxId = db.prepare('SELECT MAX(id) AS m FROM blocks').get().m;
  db.prepare(`INSERT INTO wallet_scans (reason, started_at, finished_at, ok, orphan_max_id) VALUES ('daily', unixepoch() - 60, unixepoch() - 60, 1, ?)`).run(maxId);
  wallet = fakeWallet({ outputs: [out({ commit: PHANTOM, height: H_ORPHAN })] });
  wallet.scan = async (start) => { wallet.scans.push({ start }); wallet.outputs = []; return null; };
  s = newScheduler(wallet, healthyNode());
  await quiet(() => s.walletScanner.tick());
  const phRow = db.prepare('SELECT reason, phantom_count FROM wallet_scans ORDER BY id DESC LIMIT 1').get();
  const phAlert = db.prepare("SELECT status FROM alerts WHERE type = 'wallet_phantom_coins' ORDER BY id DESC LIMIT 1").get();
  ok('S15. a phantom coin → a phantom scan, then the alert resolves once the scan removed it',
    wallet.scans.length === 1 && phRow.reason === 'phantom' && phRow.phantom_count === 1 && phAlert && phAlert.status === 'resolved',
    JSON.stringify({ phRow, phAlert }));

  // WalletAPI.scan: named params, delete_unconfirmed always false.
  const api = new WalletAPI({ network: 'mainnet', wallet_owner_url: 'http://127.0.0.1:3420' });
  let sent = null;
  api._call = async (method, params, opts) => { sent = { method, params, opts }; return null; };
  await api.scan(TIP - 2880);
  ok('S16. WalletAPI.scan sends scan {start_height, delete_unconfirmed: false} with a long timeout',
    sent.method === 'scan' && sent.params.start_height === TIP - 2880 && sent.params.delete_unconfirmed === false &&
    sent.opts.timeoutMs >= 120000, JSON.stringify(sent));
  e = await thrown(() => api.scan(0));
  ok('S17. a start height below 1 is refused before any call', !!e);

  // ─── A: the node acceptance check ─────────────────────────────────────────
  console.log('\n— A: node acceptance check —');
  const seedConfirmed = (paidAgoS) => {
    db.prepare('INSERT OR IGNORE INTO miner_accounts (grin_address, balance, balance_locked) VALUES (?, 0, 0)').run(ADDR);
    return Number(db.prepare(
      `INSERT INTO withdrawals (grin_address, amount, fee_charged, status, method, slate_id, created_at, confirmed_at)
       VALUES (?, 18705.585626056, 0.04, 'confirmed', 'tor', ?, unixepoch() - ?, unixepoch() - ?)`
    ).run(ADDR, SLATE, paidAgoS + 60, paidAgoS).lastInsertRowid);
  };
  const sentTx = { id: 942, tx_type: 'TxSent', tx_slate_id: SLATE, confirmed: false, kernel_excess: KERNEL };
  const notes = (id) => db.prepare("SELECT note FROM withdrawal_events WHERE withdrawal_id = ? ORDER BY id").all(id).map((r) => r.note);
  const ageChecks = (id, s2) => db.prepare("UPDATE withdrawal_events SET created_at = created_at - ? WHERE withdrawal_id = ?").run(s2, id);

  reset();
  let wid = seedConfirmed(11 * 60);
  wallet = fakeWallet({ txs: [sentTx] });
  node = healthyNode({ pool: () => ({ present: true, size: 5 }) });
  s = newScheduler(wallet, node);
  await quiet(() => s.acceptance.run([sentTx]));
  ok('A1. 11 min after paid the node is asked; in its tx pool → journaled, no repost',
    notes(wid).some((n) => n.startsWith('node-check: in the node tx pool')) && s.reposts.length === 0, JSON.stringify(notes(wid)));

  reset();
  wid = seedConfirmed(5 * 60);
  s = newScheduler(fakeWallet({ txs: [sentTx] }), healthyNode());
  await quiet(() => s.acceptance.run([sentTx]));
  ok('A2. under 10 min after paid → not asked yet', notes(wid).length === 0);

  reset();
  wid = seedConfirmed(11 * 60);
  const stored = () => ({ coms: [{ c: '09' + '70'.repeat(32) }, { c: '08' + 'aa'.repeat(32) }, { c: '08' + 'bb'.repeat(32), p: 'ff' }] });
  wallet = fakeWallet({ txs: [sentTx], stored });
  node = healthyNode({ unspent: () => new Set(['08' + 'aa'.repeat(32)]) });
  s = newScheduler(wallet, node);
  await quiet(() => s.acceptance.run([sentTx]));
  let n1 = notes(wid);
  ok('A3. not on chain, not in the pool → repost at once, ask again → one rejection, not yet a verdict',
    s.reposts.length === 1 && n1.some((n) => n.startsWith('node-check: not in the node')) &&
    n1.filter((n) => n.startsWith('node-check: absent after repost')).length === 1 && !s.acceptance.isRejected(wid), JSON.stringify(n1));
  await quiet(() => s.acceptance.run([sentTx]));
  ok('A4. inside the 10-min spacing → not asked again', s.reposts.length === 1);
  ageChecks(wid, 3700);
  if (s.acceptance._lastLook) s.acceptance._lastLook.clear();
  await quiet(() => s.acceptance.run([sentTx]));
  n1 = notes(wid);
  const rej =db.prepare("SELECT level, message FROM alerts WHERE type = 'payout_rejected' AND status = 'active'").get();
  ok('A5. a second rejection → REJECTED, critical payout_rejected naming the payout',
    s.acceptance.isRejected(wid) && n1.some((n) => n.startsWith('node-check: REJECTED')) && rej && rej.level === 'critical' &&
    rej.message.includes(`#${wid}`), JSON.stringify({ n1, rej }));
  ok('A6. the missing input is named (inputs only — the output with a range proof is not asked about)',
    n1.some((n) => n.startsWith('node-check: missing inputs (1 of 2)') && n.includes('0970')) &&
    node.calls.some((c) => c[0] === 'outputs' && c[1].length === 2), JSON.stringify(n1));
  ok('A7. the admin chain state reads rejected', s.chainStateOf(rowOfW(wid)) === 'rejected');
  db.prepare("INSERT INTO withdrawal_events (withdrawal_id, from_status, to_status, triggered_by, note) VALUES (?, 'confirmed', 'confirmed', 'scheduler', 'repost: old')").run(wid);
  db.prepare("UPDATE withdrawal_events SET created_at = created_at - 7200 WHERE note = 'repost: old'").run();
  ageChecks(wid, 7200);
  const before = s.reposts.length;
  await quiet(() => s._repostUnmined([{ w: rowOfW(wid), tx: sentTx }], Math.floor(Date.now() / 1000)));
  await quiet(() => s.acceptance.run([sentTx]));
  ok('A8. a rejected payout is never reposted again (hourly path or node check)', s.reposts.length === before);
  const s2 = newScheduler(fakeWallet({ txs: [sentTx] }), healthyNode());
  ok('A9. the verdict survives a restart (read back from the journal)', s2.acceptance.isRejected(wid));
  db.prepare("UPDATE withdrawals SET status = 'reversed' WHERE id = ?").run(wid);
  await quiet(() => s2.acceptance.run([sentTx]));
  ok('A10. once the payout is reversed the alert resolves',
    !db.prepare("SELECT 1 FROM alerts WHERE type = 'payout_rejected' AND status = 'active'").get());

  reset();
  wid = seedConfirmed(11 * 60);
  s = newScheduler(fakeWallet({ txs: [sentTx] }), healthyNode({ status: () => ({ ok: true, height: TIP, synced: true, sync_status: 'no_sync', peer_count: 0 }) }));
  await quiet(() => s.acceptance.run([sentTx]));
  ok('A11. a node with no peers → no reading, no repost, no journal', notes(wid).length === 0 && s.reposts.length === 0);
  s.grinNode = healthyNode({ kernel: () => { throw new Error('HTTP 502'); } });
  await quiet(() => s.acceptance.run([sentTx]));
  ok('A12. a node error on the kernel lookup → no reading', notes(wid).length === 0 && s.reposts.length === 0);
  s.grinNode = healthyNode({ kernel: () => ({ found: true, height: TIP - 3 }) });
  await quiet(() => s.acceptance.run([sentTx]));
  ok('A13. the kernel on chain → journaled, no repost',
    notes(wid).some((n) => n.startsWith('node-check: on chain at height')) && s.reposts.length === 0);

  reset();
  wid = seedConfirmed(2 * 3600);
  freeze();
  s = newScheduler(fakeWallet({ txs: [sentTx] }), healthyNode());
  await quiet(() => s.acceptance.run([sentTx]));
  await quiet(() => s._watchUnmined([sentTx]));
  ok('A14. frozen → only looks: "not in the node" journaled, no repost, no rejection, state not_in_pool',
    s.reposts.length === 0 && notes(wid).some((n) => n.startsWith('node-check: not in the node')) &&
    !notes(wid).some((n) => n.startsWith('node-check: absent after repost')) && s.chainStateOf(rowOfW(wid)) === 'not_in_pool',
    JSON.stringify({ notes: notes(wid), state: s.chainStateOf(rowOfW(wid)) }));

  reset();
  wid = seedConfirmed(11 * 60);
  let poolCalls = 0;
  s = newScheduler(fakeWallet({ txs: [sentTx] }), healthyNode({ pool: () => ({ present: ++poolCalls > 1, size: 2 }) }));
  await quiet(() => s.acceptance.run([sentTx]));
  ok('A15. absent, reposted, then in the pool → no rejection counted',
    s.reposts.length === 1 && !notes(wid).some((n) => n.startsWith('node-check: absent after repost')) &&
    notes(wid).some((n) => n.startsWith('node-check: in the node tx pool')));

  reset();
  wid = seedConfirmed(11 * 60);
  s = newScheduler(fakeWallet({ txs: [{ ...sentTx, kernel_excess: null }] }), healthyNode());
  await quiet(() => s.acceptance.run([{ ...sentTx, kernel_excess: null }]));
  ok('A16. an entry without a kernel → not judged', notes(wid).length === 0 && s.reposts.length === 0);

  // A17: only CONSECUTIVE rejections count — an in-pool reading in between starts over.
  reset();
  wid = seedConfirmed(11 * 60);
  s = newScheduler(fakeWallet({ txs: [sentTx] }), healthyNode());
  const jn = (note, agoS) => db.prepare(
    `INSERT INTO withdrawal_events (withdrawal_id, from_status, to_status, triggered_by, note, created_at)
     VALUES (?, 'confirmed', 'confirmed', 'scheduler', ?, unixepoch() - ?)`).run(wid, note, agoS);
  jn('repost: slate x (tx log id 942) 1/24 — ran', 9000);
  jn('node-check: absent after repost (1/2) — the node does not hold the transaction', 9000);
  jn('node-check: in the node tx pool (3 entries)', 8000);
  jn('repost: slate x (tx log id 942) 2/24 — ran', 7200);
  await quiet(() => s.acceptance.run([sentTx]));
  ok('A17. an in-pool reading between two rejections resets the count — no verdict on 1 + 1',
    !s.acceptance.isRejected(wid) && !notes(wid).some((n) => n.startsWith('node-check: REJECTED')), JSON.stringify(notes(wid)));

  // A18: the journal records state CHANGES, not every 10-minute look.
  reset();
  wid = seedConfirmed(11 * 60);
  s = newScheduler(fakeWallet({ txs: [sentTx] }), healthyNode({ pool: () => ({ present: true, size: 3 }) }));
  for (let i = 0; i < 3; i++) {
    await quiet(() => s.acceptance.run([sentTx]));
    ageChecks(wid, 700);
    if (s.acceptance._lastLook) s.acceptance._lastLook.clear();
  }
  ok('A18. three "in the pool" looks → one journal row', notes(wid).filter((n) => n.startsWith('node-check: in the node tx pool')).length === 1,
    JSON.stringify(notes(wid)));

  // A19: the node check reposts at the normal hourly pace — no forced repost every 10 min.
  reset();
  wid = seedConfirmed(11 * 60);
  s = newScheduler(fakeWallet({ txs: [sentTx] }), healthyNode());
  await quiet(() => s.acceptance.run([sentTx]));            // repost 1 + rejection 1
  ageChecks(wid, 900);
  if (s.acceptance._lastLook) s.acceptance._lastLook.clear();
  await quiet(() => s.acceptance.run([sentTx]));            // 15 min later: absent again, but no repost yet
  ok('A19. 15 min after a repost the node check does not repost again (hourly pace)',
    s.reposts.length === 1 && !s.acceptance.isRejected(wid), JSON.stringify({ reposts: s.reposts.length, notes: notes(wid) }));

  // ─── S (review): loop, persistence, in-flight wait ────────────────────────
  console.log('\n— S (review): phantom rescan limit, in-flight wait —');
  reset(); blockRow(H_ORPHAN, 'orphaned');
  const covered = db.prepare('SELECT MAX(id) AS m FROM blocks').get().m;
  db.prepare(`INSERT INTO wallet_scans (reason, started_at, finished_at, ok, orphan_max_id) VALUES ('daily', unixepoch() - 60, unixepoch() - 60, 1, ?)`).run(covered);
  wallet = fakeWallet({ outputs: [out({ commit: PHANTOM, height: H_ORPHAN })] });   // the scan does NOT remove it
  s = newScheduler(wallet, healthyNode());
  for (let i = 0; i < 5; i++) { s.walletScanner._lastPhantomCheck = 0; await quiet(() => s.walletScanner.tick()); }
  const persist = db.prepare("SELECT level FROM alerts WHERE type = 'wallet_phantoms_persist' AND status = 'active'").get();
  ok('S18. a phantom that survives a good scan → at most one scan, then wallet_phantoms_persist (no loop)',
    wallet.scans.length <= 1 && persist && persist.level === 'warning', JSON.stringify({ scans: wallet.scans.length, persist }));
  db.prepare("UPDATE wallet_scans SET finished_at = finished_at - 7 * 3600, started_at = started_at - 7 * 3600").run();
  const n0 = wallet.scans.length;
  s.walletScanner._lastPhantomCheck = 0;
  await quiet(() => s.walletScanner.tick());
  ok('S19. …and one more try once the phantom rescan spacing has passed', wallet.scans.length === n0 + 1);

  reset(); blockRow(H_ORPHAN, 'orphaned');
  wallet = fakeWallet(); s = newScheduler(wallet, healthyNode());
  db.prepare(`UPDATE miner_accounts SET balance_locked = 5 WHERE grin_address = ?`).run(ADDR);
  db.prepare(`INSERT INTO withdrawals (grin_address, amount, status, method) VALUES (?, 5, 'tor_held', 'tor')`).run(ADDR);
  await quiet(() => s.walletScanner.tick());
  const blockedFirst = wallet.scans.length;
  s.walletScanner._dueSince = Math.floor(Date.now() / 1000) - 7 * 3600;
  await quiet(() => s.walletScanner.tick());
  ok('S20. a payout in flight holds the scan back, but not for more than the in-flight wait (the send lock still serialises)',
    blockedFirst === 0 && wallet.scans.length === 1 && wallet.scans[0].lockHeld === true, JSON.stringify(wallet.scans));

  // ─── D: wallet_drain across a scan (transitions, not steady state) ────────
  console.log('\n— D: wallet drain across phantom removal —');
  const AlertMonitor = require(path.join(APP, 'lib/alert-monitor.js'));
  const P3 = [0, 1, 2].map((i) => out({ commit: '09' + String(i).repeat(64).slice(0, 64), height: H_ORPHAN + i }));
  const drainRig = (w) => {
    const freezes = [];
    const sched = { isFrozen: () => freezes.length > 0, freeze: (r) => freezes.push(r) };
    const m = new AlertMonitor({}, { wallet: w, withdrawalScheduler: sched }, db);
    m.enabledAlerts = { ...m.enabledAlerts, coverage_shortfall: false, ledger_integrity_drift: false, unrecorded_wallet_send: false };
    return { m, freezes };
  };
  const drainSeed = () => { reset(); for (let i = 0; i < 3; i++) blockRow(H_ORPHAN + i, 'orphaned'); };

  // D1: the scan finishes between the balance read and the output listing.
  drainSeed();
  wallet = fakeWallet({ outputs: P3.slice(), total: 1000, spendable: 1000 });
  let rig = drainRig(wallet);
  await quiet(() => rig.m.checkMoneyIntegrity());                       // steady: adjusted 820
  const realList = wallet.listOutputs;
  wallet.listOutputs = async () => { wallet.outputs = []; wallet.scanGeneration = (wallet.scanGeneration || 0) + 1; return realList(); };
  await quiet(() => rig.m.checkMoneyIntegrity());                       // raw 1000 read before, list after
  wallet.listOutputs = realList; wallet.total = 820; wallet.spendable = 820;
  await quiet(() => rig.m.checkMoneyIntegrity());                       // raw 820, nothing phantom
  ok('D1. a scan landing between the two wallet reads does not read as a 180 GRIN drain',
    rig.freezes.length === 0 && !db.prepare("SELECT 1 FROM alerts WHERE type = 'wallet_drain' AND status = 'active'").get(),
    JSON.stringify(rig.freezes));

  // D2: one tick where the output listing fails while orphaned-only heights exist.
  drainSeed();
  wallet = fakeWallet({ outputs: P3.slice(), total: 1000, spendable: 1000 });
  rig = drainRig(wallet);
  await quiet(() => rig.m.checkMoneyIntegrity());
  wallet.listThrows = true;
  await quiet(() => rig.m.checkMoneyIntegrity());                       // raw figure for one tick
  wallet.listThrows = false;
  await quiet(() => rig.m.checkMoneyIntegrity());
  ok('D2. a failed output listing for one tick does not freeze payouts', rig.freezes.length === 0, JSON.stringify(rig.freezes));

  // D3: phantom coins LOCKED as inputs of a stuck payout, then marked Spent by a refresh.
  drainSeed();
  wallet = fakeWallet({ outputs: P3.map((o) => ({ ...o, output: { ...o.output, status: 'Locked' } })), total: 820, spendable: 820, locked: 180 });
  rig = drainRig(wallet);
  await quiet(() => rig.m.checkMoneyIntegrity());
  wallet.outputs = []; wallet.locked = 0;
  await quiet(() => rig.m.checkMoneyIntegrity());
  ok('D3. locked phantom inputs marked Spent do not read as a drain', rig.freezes.length === 0, JSON.stringify(rig.freezes));

  // D4: a scan removes coins the pool could not classify (no orphan record) — the journaled scan
  // explains the drop.
  reset();
  wallet = fakeWallet({ outputs: [], total: 1000, spendable: 1000 });
  rig = drainRig(wallet);
  await quiet(() => rig.m.checkMoneyIntegrity());
  db.prepare(`INSERT INTO wallet_scans (reason, started_at, finished_at, ok, total_before, total_after)
              VALUES ('daily', unixepoch(), unixepoch(), 1, 1000, 820)`).run();
  wallet.total = 820; wallet.spendable = 820;
  await quiet(() => rig.m.checkMoneyIntegrity());
  ok('D4. a drop a journaled scan explains is not a drain', rig.freezes.length === 0, JSON.stringify(rig.freezes));

  // DA: a listing that keeps failing must not blind the drain check silently.
  drainSeed();
  wallet = fakeWallet({ outputs: P3.slice(), total: 1000, spendable: 1000 });
  rig = drainRig(wallet);
  await quiet(() => rig.m.checkMoneyIntegrity());
  wallet.listThrows = true;
  await quiet(() => rig.m.checkMoneyIntegrity());
  if (rig.m._drainBlindSince != null) rig.m._drainBlindSince -= 3700;
  await quiet(() => rig.m.checkMoneyIntegrity());
  const blind = db.prepare("SELECT level FROM alerts WHERE type = 'wallet_drain_check_blind' AND status = 'active'").get();
  ok('DA1. an hour of skipped drain comparisons → wallet_drain_check_blind warning', blind && blind.level === 'warning');
  wallet.listThrows = false;
  await quiet(() => rig.m.checkMoneyIntegrity());
  ok('DA2. …resolved by the next good comparison',
    !db.prepare("SELECT 1 FROM alerts WHERE type = 'wallet_drain_check_blind' AND status = 'active'").get());

  // DB: a scan that removed NAMED phantoms (already out of the adjusted held) earns no credit, so a
  // later real drop is still seen.
  drainSeed();
  wallet = fakeWallet({ outputs: P3.slice(), total: 1000, spendable: 1000 });
  rig = drainRig(wallet);
  await quiet(() => rig.m.checkMoneyIntegrity());                      // adjusted 820
  db.prepare(`INSERT INTO wallet_scans (reason, started_at, finished_at, ok, total_before, total_after, phantom_amount, phantom_after)
              VALUES ('phantom', unixepoch(), unixepoch(), 1, 1000, 820, 180, 0)`).run();
  wallet.outputs = []; wallet.total = 670; wallet.spendable = 670;     // the scan, then 150 GRIN gone
  await quiet(() => rig.m.checkMoneyIntegrity());
  ok('DB. a scan removing named phantoms does not explain a real 150 GRIN drop after it', rig.freezes.length === 1,
    JSON.stringify(rig.freezes));

  // DC: a scan that finished before the snapshot time stamp but after the reads is still credited.
  reset();
  wallet = fakeWallet({ outputs: [], total: 1000, spendable: 1000 });
  rig = drainRig(wallet);
  await quiet(() => rig.m.checkMoneyIntegrity());
  db.prepare(`INSERT INTO wallet_scans (reason, started_at, finished_at, ok, total_before, total_after)
              VALUES ('daily', unixepoch() - 30, unixepoch() - 30, 1, 1000, 820)`).run();
  wallet.total = 820; wallet.spendable = 820;
  await quiet(() => rig.m.checkMoneyIntegrity());
  ok('DC. a scan journaled with an earlier finish time is credited once at the next comparison', rig.freezes.length === 0,
    JSON.stringify(rig.freezes));

  // ─── N: GrinNodeAPI.unspentOf ─────────────────────────────────────────────
  console.log('\n— N: GrinNodeAPI.unspentOf —');
  const gn = new GrinNodeAPI({ network: 'mainnet', node_api_url: 'http://127.0.0.1:3413', node_foreign_api_secret: 'x', node_api_secret: 'y' });
  fetchBodies = [];
  fetchAnswer = { jsonrpc: '2.0', id: 1, result: { Ok: [{ commit: '08' + 'AA'.repeat(32) }] } };
  const set = await gn.unspentOf(['08' + 'aa'.repeat(32), '09' + '70'.repeat(32)]);
  ok('N1. get_outputs gets all five params and the answer becomes a lowercase set',
    fetchBodies[0].method === 'get_outputs' && fetchBodies[0].params.length === 5 && set.has('08' + 'aa'.repeat(32)) && set.size === 1,
    JSON.stringify(fetchBodies[0]));
  fetchAnswer = { jsonrpc: '2.0', id: 1, result: { Ok: null } };
  e = await thrown(() => gn.unspentOf(['08' + 'aa'.repeat(32)]));
  ok('N2. a non-list answer throws (the caller then names nothing)', !!e);

  function rowOfW(id) { return db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id); }

  console.log(`\n${pass} passed, ${fail} failed`);
  cleanup();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); cleanup(); process.exit(1); });
