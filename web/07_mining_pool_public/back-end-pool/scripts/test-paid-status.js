// Paid-status honesty tests — a payout is "paid" on the miner-facing and public pages only once
// its transaction has MINED.
//
// A payout turns 'confirmed' when its send returns, before it mines (payout #69: "paid ✓,
// received 18 705.5" for hours while its transaction could never mine). The server derives one
// public-safe enum per confirmed row, `settlement` (WithdrawalScheduler.settlementOf):
//   mined       a kernel is on record
//   confirming  no kernel yet, nothing wrong seen — or the pool cannot tell yet (unknown)
//   delayed     the paid-payout watchdog or the node check found a problem
//   sent        the pool cannot watch it (no Owner API wallet, no slate id, past the window)
// and every page words a confirmed row from it. These tests pin the derivation matrix (the
// unknown cases must never read 'delayed', nothing reads 'mined' without a kernel), that the
// routes emit only the enum, and the words each surface shows.
//
// Runs the REAL scheduler and payment-history totals against a throwaway SQLite file in the OS
// temp dir, and the REAL payout-methods.js in a vm sandbox. Never touches the pool DB.
// Run: node scripts/test-paid-status.js
const path = require('path');
const fs = require('fs');
const os = require('os');
const vm = require('vm');
const { routeSource } = require('./lib/app-source');

const APP = path.resolve(__dirname, '..');
const WEB = path.resolve(APP, '..');
const dbFile = path.join(os.tmpdir(), `pool-paidstatus-${Date.now()}.sqlite`);

const { initDb, getDb, createSchema, closeDb } = require(path.join(APP, 'lib/db.js'));
initDb(dbFile);
const db = getDb();
createSchema();

const WithdrawalScheduler = require(path.join(APP, 'lib/withdrawal-scheduler.js'));
const HashrateTracker = require(path.join(APP, 'lib/hashrate-tracker.js'));

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
};
const cleanup = () => {
  try { closeDb(); } catch (_) {}
  for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(dbFile + s); } catch (_) {} }
};

const NOW = Math.floor(Date.now() / 1000);
const KERNEL = '08' + 'ab'.repeat(32);
const row = (o = {}) => ({
  id: 1, status: 'confirmed', kernel_excess: null, slate_id: 'slate-1',
  created_at: NOW - 7200, confirmed_at: NOW - 7200, ...o,
});
function sched({ wallet = {}, map, rejected = false } = {}) {
  const s = new WithdrawalScheduler({ network: 'testnet', withdrawal_fee: 0.04 }, wallet);
  if (map !== undefined) s._paidChainState = map;
  s.acceptance = { isRejected: () => rejected };
  return s;
}

(async () => {
  try {
    console.log('\n[S] settlementOf — the one public derivation\n');
    {
      const s = sched();
      ok('S0. the scheduler exposes settlementOf', typeof s.settlementOf === 'function');
      if (typeof s.settlementOf === 'function') {

      ok('S1. a non-confirmed row has no settlement',
        ['tor_failed', 'reversed', 'tor_held', 'slatepack_pending', 'cancelled'].every((st) => s.settlementOf(row({ status: st }), NOW) === null));
      ok('S2. a kernel on record → mined', sched({ map: new Map() }).settlementOf(row({ kernel_excess: KERNEL }), NOW) === 'mined');
      ok('S2b. mined even when the watchdog map says otherwise',
        sched({ map: new Map([[1, 'unmined']]), rejected: true }).settlementOf(row({ kernel_excess: KERNEL }), NOW) === 'mined');

      // Unknown → confirming, never delayed: no scan since start (map undefined), row 2 h old.
      ok('S3. no watchdog scan since start + 2 h old → confirming (unknown, never delayed)',
        sched().settlementOf(row(), NOW) === 'confirming');
      ok('S4. paid < 1 h ago (settling) → confirming',
        sched({ map: new Map() }).settlementOf(row({ created_at: NOW - 600, confirmed_at: NOW - 600 }), NOW) === 'confirming');
      ok('S5. scanned map has the row unmined (≥ 1 h, from a real scan) → delayed',
        sched({ map: new Map([[1, 'unmined']]) }).settlementOf(row(), NOW) === 'delayed');
      ok('S6. 2 h old but the last scan did not cover the row → confirming (unknown)',
        sched({ map: new Map() }).settlementOf(row(), NOW) === 'confirming');
      for (const st of ['cancelled', 'absent', 'not_in_pool']) {
        ok(`S7. watchdog state ${st} → delayed`, sched({ map: new Map([[1, st]]) }).settlementOf(row(), NOW) === 'delayed');
      }
      ok('S8. the node check verdict rejected → delayed', sched({ map: new Map(), rejected: true }).settlementOf(row(), NOW) === 'delayed');
      ok('S9. no slate id (cannot be looked up) → sent', sched({ map: new Map() }).settlementOf(row({ slate_id: null }), NOW) === 'sent');
      ok('S10. no Owner API wallet → sent', sched({ wallet: null, map: new Map() }).settlementOf(row(), NOW) === 'sent');
      ok('S11. older than the 30-day watch window, no kernel → sent',
        sched({ map: new Map() }).settlementOf(row({ created_at: NOW - 40 * 86400, confirmed_at: NOW - 40 * 86400 }), NOW) === 'sent');
      ok('S12. the value is always one of the four public words (or null)',
        [row(), row({ kernel_excess: KERNEL }), row({ slate_id: null }), row({ status: 'tor_failed' })]
          .every((r) => [null, 'mined', 'confirming', 'delayed', 'sent'].includes(s.settlementOf(r, NOW))));
      }
    }

    console.log('\n[R] routes emit only the enum\n');
    {
      const acct = routeSource('get', '/api/account/:addr/withdrawals');
      ok('R1. account withdrawals JSON derives settlement via the scheduler', /settlementOf\(/.test(acct));
      ok('R2. account withdrawals never emits slate_id (selected only to derive settlement)',
        !/slate_id/.test(acct) || /delete\s+\w+\.slate_id|slate_id,\s*\.\.\./.test(acct) || /const\s*\{[^}]*slate_id[^}]*\}\s*=/.test(acct));
      ok('R3. the account CSV appends a settlement column at the END of the header',
        /'id,requested_at_utc,confirmed_at_utc,method,status,amount,withdrawal_fee,received,has_kernel_proof,settlement'/.test(acct));
      const feed = routeSource('get', '/api/pool/payments');
      ok('R4. the public feed derives settlement via the scheduler', /settlementOf\(/.test(feed));
      ok('R5. the public feed never emits slate_id',
        !/slate_id/.test(feed) || /const\s*\{[^}]*slate_id[^}]*\}\s*=/.test(feed));
      const meta = fs.readFileSync(path.join(APP, 'routes/public.js'), 'utf8');
      const feedMeta = meta.split('\n').find((l) => l.trimStart().startsWith("'GET /api/pool/payments':")) || '';
      const acctMeta = meta.split('\n').find((l) => l.trimStart().startsWith("'GET /api/account/:addr/withdrawals':")) || '';
      ok('R6. the API doc names settlement and its four values for the public feed',
        /settlement/.test(feedMeta) && ['mined', 'confirming', 'delayed', 'sent'].every((v) => feedMeta.includes(v)));
      ok('R7. the API doc names settlement for the account withdrawals', /settlement/.test(acctMeta));
    }

    console.log('\n[T] public totals: "of which not yet mined"\n');
    {
      db.prepare("INSERT OR IGNORE INTO miner_accounts (grin_address, balance) VALUES ('grin1aaa', 0)").run();
      const ins = db.prepare(`INSERT INTO withdrawals (grin_address, amount, fee_charged, status, method, slate_id, kernel_excess, created_at, confirmed_at)
                              VALUES ('grin1aaa', ?, 0.04, 'confirmed', 'tor', ?, ?, ?, ?)`);
      ins.run(10.04, 's-a', KERNEL, NOW - 3600, NOW - 3600);             // mined
      ins.run(20.04, 's-b', null, NOW - 3600, NOW - 3600);               // not yet mined, in window
      ins.run(30.04, 's-c', null, NOW - 40 * 86400, NOW - 40 * 86400);   // past the window → 'sent', not counted
      ins.run(40.04, null, null, NOW - 3600, NOW - 3600);                // no slate id → 'sent', not counted
      // The totals count exactly the rows the pages word 'confirming' or 'delayed' — the scheduler's
      // settlementOf, handed to the tracker the way index.js wires it.
      const s = sched({ map: new Map() });
      const t = new HashrateTracker({}, null);
      t.db = db;
      t.unminedPaid = () => s.unminedPaidTotals();
      const totals = t.getPaymentsHistory('month').totals;
      ok('T1. paid_all is unchanged (every confirmed miner row, net of the fee)', Math.abs(totals.paid_all - 100) < 1e-9, JSON.stringify(totals.paid_all));
      ok('T2. unmined_all = the rows settlementOf words confirming/delayed (net of the fee)', Math.abs(Number(totals.unmined_all) - 20) < 1e-9, JSON.stringify(totals.unmined_all));
      ok('T3. unmined_count counts them', totals.unmined_count === 1, JSON.stringify(totals.unmined_count));
      ok('T4. a kernel-less row with no slate id (worded "sent") is not counted', totals.unmined_count === 1 && Math.abs(Number(totals.unmined_all) - 20) < 1e-9);
      const noWallet = sched({ wallet: null, map: new Map() });
      t.unminedPaid = () => noWallet.unminedPaidTotals();
      const t5 = t.getPaymentsHistory('month').totals;
      ok('T5. a pool with no Owner API wallet (every row "sent") reports 0 not yet mined',
        Number(t5.unmined_all) === 0 && t5.unmined_count === 0, JSON.stringify([t5.unmined_all, t5.unmined_count]));
      t.unminedPaid = null;
      const t6 = t.getPaymentsHistory('month').totals;
      ok('T6. without the scheduler hook the tracker claims nothing (0), never a guess',
        Number(t6.unmined_all) === 0 && t6.unmined_count === 0, JSON.stringify([t6.unmined_all, t6.unmined_count]));

      // P-02 rail split: the three grin1aaa rows above are Tor; add one Slatepack and one row
      // with a method the pool does not know, on their own address so section [A] is untouched.
      db.prepare("INSERT OR IGNORE INTO miner_accounts (grin_address, balance) VALUES ('grin1rail', 0)").run();
      const insM = db.prepare(`INSERT INTO withdrawals (grin_address, amount, fee_charged, status, method, created_at, confirmed_at)
                               VALUES ('grin1rail', ?, 0.04, 'confirmed', ?, ?, ?)`);
      insM.run(26, 'slatepack', NOW - 3600, NOW - 3600);
      insM.run(27, 'carrier-pigeon', NOW - 3600, NOW - 3600);
      const h = t.getPaymentsHistory('month');
      ok('T7. methods counts the window\'s payouts per rail, an unknown method under other',
        h.methods && h.methods.tor.count === 3 && h.methods.slatepack.count === 1 &&
        h.methods.nostr.count === 0 && h.methods.manual.count === 0 && h.methods.other.count === 1, JSON.stringify(h.methods));
      ok('T8. methods.amount sums each rail\'s NET amount (gross − fee_charged), like paid_all',
        Math.abs(h.methods.slatepack.amount - 25.96) < 1e-9 && Math.abs(h.methods.tor.amount - 70) < 1e-9, JSON.stringify(h.methods));
      ok('T9. every size band\'s by_method parts sum to its count',
        h.distribution.length > 0 && h.distribution.every((d) =>
          ['tor', 'slatepack', 'nostr', 'manual', 'other'].reduce((s, k) => s + d.by_method[k], 0) === d.count),
        JSON.stringify(h.distribution));
      db.prepare("DELETE FROM withdrawals WHERE grin_address = 'grin1rail'").run();

      console.log('\n[A] account page: "Total paid out" / "Payouts made"\n');
      const u = typeof s.unminedPaidTotals === 'function' ? s.unminedPaidTotals('grin1aaa') : null;
      ok('A1. unminedPaidTotals(address) = that address\'s confirming/delayed rows (gross, net, count)',
        !!u && Math.abs(u.gross - 20.04) < 1e-9 && Math.abs(u.net - 20) < 1e-9 && u.count === 1, JSON.stringify(u));
      const v = typeof s.unminedPaidTotals === 'function' ? s.unminedPaidTotals('grin1nobody') : null;
      ok('A2. another address has none', !!v && v.gross === 0 && v.count === 0, JSON.stringify(v));
      const summary = routeSource('get', '/api/account/:addr');
      ok('A3. the account summary reports the not-yet-mined part of total_paid / payouts_count',
        /unminedPaidTotals\(/.test(summary) && /total_paid_unmined/.test(summary) && /payouts_unmined_count/.test(summary));
      const acctJs = fs.readFileSync(path.join(WEB, 'public_html/js/pages/account-settings.js'), 'utf8');
      const acctHtml = fs.readFileSync(path.join(WEB, 'public_html/account-settings.html'), 'utf8');
      ok('A4. the Total paid out tile has the "not yet mined" sub-line', /id="acct-paid-unmined"/.test(acctHtml) && /total_paid_unmined/.test(acctJs));
      ok('A5. Payouts made says how many are not yet mined', /payouts_unmined_count/.test(acctJs));
    }

    console.log('\n[W] words on the pages\n');
    {
      // payout-methods.js in a sandbox (it attaches window.PayoutMethods).
      const src = fs.readFileSync(path.join(WEB, 'public_html/js/payout-methods.js'), 'utf8');
      const sandbox = { window: {}, document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] } };
      sandbox.window.document = sandbox.document;
      vm.createContext(sandbox);
      vm.runInContext(src, sandbox);
      const PM = sandbox.window.PayoutMethods || sandbox.PayoutMethods;
      ok('W0. payout-methods.js loads in a sandbox', !!PM && typeof PM.statusLabel === 'function');
      const L = (r) => PM.statusLabel({ method: 'tor', status: 'confirmed', ...r });
      ok('W1. mined → "paid ✓"', L({ settlement: 'mined' }) === 'paid ✓', L({ settlement: 'mined' }));
      ok('W2. confirming → "sent — confirming on the network"', L({ settlement: 'confirming' }) === 'sent — confirming on the network');
      ok('W3. delayed → says the pool is checking it and the funds are safe',
        /delayed/.test(L({ settlement: 'delayed' })) && /checking/.test(L({ settlement: 'delayed' })) && /safe/.test(L({ settlement: 'delayed' })));
      ok('W4. sent → "sent" (never "paid")', L({ settlement: 'sent' }) === 'sent');
      ok('W5. an older server with no settlement: paid ✓ only with a kernel proof',
        L({ has_kernel_proof: true }) === 'paid ✓' && L({ has_kernel_proof: false }) !== 'paid ✓');
      ok('W6. no confirmed row reads "paid" unless mined',
        ['confirming', 'delayed', 'sent'].every((v) => !/paid/.test(L({ settlement: v }))));

      const acctPage = fs.readFileSync(path.join(WEB, 'public_html/js/pages/account-settings.js'), 'utf8');
      ok('W7. the live Tor message no longer says "sent to your wallet" for an unmined payout',
        !/' sent to your wallet over Tor\.'/.test(acctPage));
      ok('W8. the live Tor message words the confirming case', /confirming on the Grin network/.test(acctPage));
      ok('W9. the slatepack finalize message no longer says "confirmed. 🎉"', !/broadcast — confirmed\. 🎉/.test(acctPage));
      ok('W10. the received cell shows a not-yet-mined amount as pending', /not yet mined/i.test(acctPage) && /' pending'/.test(acctPage) && /settlement/.test(acctPage));

      const ph = fs.readFileSync(path.join(WEB, 'public_html/js/pages/payment-history.js'), 'utf8');
      ok('W11. payment-history words confirming and delayed from settlement',
        /settlement/.test(ph) && /confirming/.test(ph) && /delayed/.test(ph));
      ok('W12. payment-history shows the "of which not yet mined" figure', /unmined_all/.test(ph));
      const phHtml = fs.readFileSync(path.join(WEB, 'public_html/payment-history.html'), 'utf8');
      ok('W13. payment-history.html has the not-yet-mined sub-line element', /id="ph-paid-unmined"/.test(phHtml));
      const rx = fs.readFileSync(path.join(WEB, 'public_html/js/reactor-dashboard.js'), 'utf8');
      ok('W14. the homepage teletype prints PAID only for a mined payout', /settlement/.test(rx) && /' SENT '/.test(rx));
    }
  } catch (e) {
    fail++;
    console.log(`  FAIL  harness error: ${e.stack || e.message}`);
  } finally {
    cleanup();
    console.log(`\n${fail ? 'FAILED' : 'ALL PASS'} — ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  }
})();
