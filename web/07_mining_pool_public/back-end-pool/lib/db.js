const Database = require('./sqlite-compat');
const path = require('path');
const fs = require('fs');

let db = null;

function initDb(dbPath = './pool.sqlite') {
  if (db) return db;

  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // Wait for a held write lock instead of failing the statement instantly (audit §J7-1).
  // Without this, SQLITE_BUSY surfaces as a thrown error the caller has to handle, and the
  // most expensive caller — BlockManager.creditBlock, recording a block the pool just found —
  // swallowed it. WAL means readers never block writers, so contention here is writer-vs-writer:
  // brief, and 5 s covers it.
  //
  // The cost is real and deliberate: DatabaseSync is SYNCHRONOUS and the stratum server shares
  // this event loop, so a statement that waits blocks share submission for every connected miner
  // rather than failing one write. That trade is right for a money write and merely tolerable
  // for a dashboard query, and 5 s is chosen as the ceiling a miner would not notice as a
  // disconnect (stratum has no request timeout that tight) while still bounding the stall.
  //
  // It does NOT rescue a long exclusive lock — a VACUUM against a live pool holds one for
  // minutes, far past any sane busy_timeout. That is why the toolkit's maintenance cron stops
  // the service around it rather than relying on this pragma (scripts/lib/07_lib_pool_ops.sh).
  db.pragma('busy_timeout = 5000');

  createSchema();
  restrictDbFileModes(dbPath);
  return db;
}

// Take the world-read bit off the database file and its WAL siblings (audit §J8-1).
//
// SQLite creates a new database with SQLITE_DEFAULT_FILE_PERMISSIONS (0644) masked by the
// process umask, and systemd's default UMask for a service is 0022 — so pool.db lands 0644.
// That is fine for a file nobody else can reach, but Script 07 deliberately makes the app
// directory traversable AND listable by `others` (`chmod o+rx "$POOL_APP_DIR"` in
// pool_setup_nginx) so nginx can serve custom_assets/ and uploads/. The two decisions
// combine: every local account on the box can read pool.db, which holds the admin bcrypt
// hash, the PLAINTEXT `users.totp_secret`, every miner's address and balance, the
// ownership-proof scrypt hashes and the whole admin audit log.
//
// Never a process-wide `umask(0o077)` instead: asset-manager.js writes uploaded assets with
// an explicit `{ mode: 0o644 }` BECAUSE nginx has to read them, and a umask masks that too —
// the "fix" would silently 403 every white-label logo.
//
// -wal and -shm are chmod'd as well: -wal carries the most recent writes verbatim (a fresh
// admin row, a settings save), so leaving it 0644 would leak exactly the newest secrets.
// Both may not exist yet on a brand-new DB, and chmod is a no-op on Windows dev machines —
// hence the per-file guard rather than one try/catch around the lot.
function restrictDbFileModes(dbPath) {
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (fs.existsSync(f)) fs.chmodSync(f, 0o600);
    } catch (e) {
      console.warn(`[db] could not restrict permissions on ${f}: ${e.message}`);
    }
  }
}

function getDb() {
  if (!db) {
    throw new Error('Database not initialized. Call initDb() first.');
  }
  return db;
}

// Drop admin_audit_log if its columns don't match the canonical shape.
// The pool isn't in production; auditing a fresh table is preferable to
// silently swallowing INSERT errors against a stale schema.
function migrateAdminAuditLog() {
  try {
    const cols = db.prepare("PRAGMA table_info(admin_audit_log)").all();
    if (cols.length === 0) return;
    const expected = new Set(['id', 'admin_id', 'action', 'target_type', 'target_id', 'details', 'ip', 'created_at']);
    const colNames = new Set(cols.map(c => c.name));
    const missing = [...expected].filter(c => !colNames.has(c));
    const obsolete = [...colNames].filter(c => !expected.has(c));
    if (missing.length > 0 || obsolete.length > 0) {
      console.warn(
        `[db] admin_audit_log schema mismatch (missing: [${missing.join(',')}], obsolete: [${obsolete.join(',')}]); dropping and recreating. Existing audit rows will be lost.`
      );
      db.exec('DROP TABLE admin_audit_log');
    }
  } catch (e) {
    console.error(`[db] admin_audit_log migration check failed: ${e.message}`);
  }
}

// Additive, non-destructive: add account-lockout + token-version columns to an
// existing users table (older testnet DBs predate them). Unlike migrateAdminAuditLog
// we never drop users — that would delete admin accounts. ADD COLUMN with a default
// backfills existing rows safely.
function migrateUsers() {
  try {
    const cols = db.prepare("PRAGMA table_info(users)").all();
    if (cols.length === 0) return; // fresh DB: CREATE TABLE below has the columns
    const have = new Set(cols.map(c => c.name));
    const additions = {
      failed_login_attempts: 'INTEGER NOT NULL DEFAULT 0',
      locked_until: 'INTEGER NOT NULL DEFAULT 0',
      token_version: 'INTEGER NOT NULL DEFAULT 0',
      // Optional admin TOTP 2FA. totp_secret = confirmed base32 secret (NULL until enabled);
      // totp_pending_secret = secret mid-enrollment, before the confirm code is entered.
      totp_secret: 'TEXT DEFAULT NULL',
      totp_enabled: 'INTEGER NOT NULL DEFAULT 0',
      totp_pending_secret: 'TEXT DEFAULT NULL',
      // Highest TOTP time-step already accepted for this user. A code is refused unless its
      // matched counter is strictly greater, which is what makes a TOTP code single-use
      // (RFC 6238 §5.2). 0 backfills safely: every real counter is ~5.8e7 and rising, so an
      // existing account is not locked out by the migration. Audit §J2-5.
      totp_last_counter: 'INTEGER NOT NULL DEFAULT 0'
    };
    for (const [name, def] of Object.entries(additions)) {
      if (!have.has(name)) {
        db.exec(`ALTER TABLE users ADD COLUMN ${name} ${def}`);
        console.warn(`[db] users: added missing column ${name}`);
      }
    }
  } catch (e) {
    console.error(`[db] users migration check failed: ${e.message}`);
  }
}

// Additive, non-destructive: add the ownership-gate proof columns to an existing
// miner_accounts table (older DBs predate them). proof_salt is the per-address scrypt salt
// for the ownership-proof SET (design §17, table `miner_proofs` below) — minted lazily on
// an address's first v2 hash, never returned to any client. min_payout is a legacy column
// from the retired per-account payout threshold — kept in the schema, read by nothing.
//
// The ten last_*/prev_*/anchor_* proof columns below are LEGACY as of design §17: they held
// the old 2-slot proof window, and owner-proof.migrateProofSet() copies them into
// `miner_proofs` once at startup and then NULLs them (that NULL is the migration's
// idempotency proof). They stay in the schema — never DROP COLUMN — so a rollback to the
// previous release still finds its columns, and so the migration has somewhere to read from
// on a DB that upgrades late. Nothing writes them any more.
function migrateMinerAccounts() {
  try {
    const cols = db.prepare("PRAGMA table_info(miner_accounts)").all();
    if (cols.length === 0) return; // fresh DB: CREATE TABLE below has the columns
    const have = new Set(cols.map(c => c.name));
    const additions = {
      min_payout: 'REAL DEFAULT NULL',
      // Per-address scrypt salt for the proof set (design §17.2 #3). One salt per address so
      // a verify costs ONE scrypt whatever the set size; minted by owner-proof.getOrCreateSalt
      // with `UPDATE … WHERE proof_salt IS NULL` + re-read, so two rigs' first shares landing
      // together can only ever agree on one value. Never leaves the process.
      proof_salt: 'TEXT DEFAULT NULL',
      last_ip: 'TEXT DEFAULT NULL',
      prev_ip: 'TEXT DEFAULT NULL',
      last_pass_hash: 'TEXT DEFAULT NULL',
      prev_pass_hash: 'TEXT DEFAULT NULL',
      // Why the LAST-SEEN stratum password was or wasn't usable as ownership proof:
      // 'ok' | 'none' (rig sent nothing) | a passwordRejectReason() code. Diagnostic only —
      // never gates anything, and holds no part of the password itself. Without it a refused
      // password is completely silent: the rig mines fine and the miner only discovers there
      // is no password proof on withdrawal day.
      pass_proof_state: 'TEXT DEFAULT NULL',
      is_banned: 'INTEGER NOT NULL DEFAULT 0',
      ban_reason: 'TEXT DEFAULT NULL',
      banned_at: 'INTEGER DEFAULT NULL',
      // Goblin/Nostr payout destination (design §15). nostr_username = display form
      // (name@domain or npub); nostr_npub = the resolved 64-hex pubkey (matched against
      // the seal-sender on an incoming response, and TOFU-re-pinned at send time);
      // nostr_registered_at arms the destination cooldown (a payout is refused until
      // now - registered_at >= nostr_destination_cooldown_hours). Re-registration
      // overwrites all three and resets the clock.
      nostr_username: 'TEXT DEFAULT NULL',
      nostr_npub: 'TEXT DEFAULT NULL',
      nostr_registered_at: 'INTEGER DEFAULT NULL',
      // Previous destination, retained so a hijack cannot dodge the change alert. Replacing a
      // destination DMs the old npub ("your payout destination changed — withdraw via Tor now");
      // without this, an attacker would simply REMOVE first and register fresh, leaving nobody
      // to notify. Removal blanks these in the same UPDATE that blanks nostr_*, but index.js
      // READS the row into `prev` first, so the alert still goes out (see the DELETE route).
      nostr_prev_username: 'TEXT DEFAULT NULL',
      nostr_prev_npub: 'TEXT DEFAULT NULL',
      // LEGACY (design §17) — capture time of each proof-window slot (audit §J3-1). The AND-gate on
      // nostr-destination — the only miner-reachable route that can REDIRECT money — now
      // refuses a leg younger than the destination cooldown, because both legs are written by
      // one call on one accepted share, so a stranger who mines one share to this address
      // otherwise holds both halves of a two-factor check. Timestamps travel with the value
      // on rotation (last→prev carries last_*_at→prev_*_at).
      last_ip_at: 'INTEGER DEFAULT NULL',
      prev_ip_at: 'INTEGER DEFAULT NULL',
      last_pass_at: 'INTEGER DEFAULT NULL',
      prev_pass_at: 'INTEGER DEFAULT NULL',
      // LEGACY (design §17) — anchor slot, the address's FIRST-EVER captured proof of each
      // kind (audit §J3-4). The anchor SURVIVES §17 as `miner_proofs.is_anchor`; only its
      // storage moved.
      // The last-2 window was only two deep and anyone may mine to any address, so two hostile
      // sessions evicted both slots and a miner who had since stopped mining could never
      // re-capture. The anchor is write-once at first capture and is never rotated, so that
      // miner always retains a way to reach their own money. Once EVICTED from the set it is
      // deliberately NOT accepted by requireBothProofs: it can never be revoked, so it must not be able to change where
      // money goes — only to move money to the address's own wallet.
      anchor_ip: 'TEXT DEFAULT NULL',
      anchor_pass_hash: 'TEXT DEFAULT NULL',
      anchor_set_at: 'INTEGER DEFAULT NULL'
    };
    for (const [name, def] of Object.entries(additions)) {
      if (!have.has(name)) {
        db.exec(`ALTER TABLE miner_accounts ADD COLUMN ${name} ${def}`);
        console.warn(`[db] miner_accounts: added missing column ${name}`);
      }
    }
  } catch (e) {
    console.error(`[db] miner_accounts migration check failed: ${e.message}`);
  }
}

// Additive, non-destructive: add impression/click counters + the admin-only sponsor
// memo to an existing ads table (older DBs predate them). Counters are
// coarse aggregates bumped by the public beacon endpoint — no per-visitor rows.
function migrateAds() {
  try {
    const cols = db.prepare("PRAGMA table_info(ads)").all();
    if (cols.length === 0) return; // fresh DB: CREATE TABLE below has the columns
    const have = new Set(cols.map(c => c.name));
    const additions = {
      impressions: 'INTEGER NOT NULL DEFAULT 0',
      clicks: 'INTEGER NOT NULL DEFAULT 0',
      notes: 'TEXT DEFAULT NULL',
      // Native text-ad type (ad_type='text'): a headline + one-line body + CTA button,
      // composed from fields instead of a baked image or a raw HTML snippet.
      headline: 'TEXT DEFAULT NULL',
      body_text: 'TEXT DEFAULT NULL',
      cta_label: 'TEXT DEFAULT NULL'
    };
    for (const [name, def] of Object.entries(additions)) {
      if (!have.has(name)) {
        db.exec(`ALTER TABLE ads ADD COLUMN ${name} ${def}`);
        console.warn(`[db] ads: added missing column ${name}`);
      }
    }
  } catch (e) {
    console.error(`[db] ads migration check failed: ${e.message}`);
  }
}

// Additive, non-destructive: add the per-block stats backing round effort / luck to an existing
// blocks table (older DBs predate them). Both NULL on legacy rows → those blocks are skipped by
// the luck calc. Captured at find time so luck-over-N-blocks stays exact even after raw shares are
// pruned to the PPLNS window:
//   network_difficulty — the block's C32 network difficulty (total_diff[h] − total_diff[h-1])
//   round_shares       — accumulated pool share-difficulty for the round that found the block
function migrateBlocks() {
  try {
    const cols = db.prepare("PRAGMA table_info(blocks)").all();
    if (cols.length === 0) return; // fresh DB: CREATE TABLE below has the columns
    const have = new Set(cols.map(c => c.name));
    const additions = {
      network_difficulty: 'REAL DEFAULT NULL',
      round_shares: 'REAL DEFAULT NULL',
      fees: 'REAL DEFAULT NULL',
      fee_percent: 'REAL DEFAULT NULL',
      orphaned_at: 'INTEGER DEFAULT NULL'
    };
    for (const [name, def] of Object.entries(additions)) {
      if (!have.has(name)) {
        db.exec(`ALTER TABLE blocks ADD COLUMN ${name} ${def}`);
        console.warn(`[db] blocks: added missing column ${name}`);
      }
    }
    if (!have.has('fee_percent')) backfillBlockFeePercent();
    migrateBlocksNonceToText();
  } catch (e) {
    console.error(`[db] blocks migration check failed: ${e.message}`);
  }
}

// One-time, when fee_percent is first added: recover the rate an already-settled block was
// really split at from the pool-fee credit rewards.js booked for it (the only writer of a
// reference_type 'pool_fee' credit). A paid block with no such row — a 0% fee, no attributable
// shares, or a ledger row since pruned by balance_log_keep_days — stays NULL ("not recorded"):
// those cases cannot be told apart, and a guessed rate would be published as fact. Unsettled
// legacy rows stay NULL too; rewards.js charges them the current rate and records it.
// Its own try: a failure here must not skip the nonce rebuild that runs after it.
//
// ONE pass over balance_log (grouped, then joined), never a subquery per block: no index covers
// (reference_type, reference_id), so a correlated subquery scans the whole ledger once per paid
// block. That runs at boot, before stratum is up — on a synthetic in-memory DB, 2,000 paid
// blocks against a 400k-row ledger took 75 s that way, and 29 ms grouped.
function backfillBlockFeePercent() {
  try {
    const r = db.prepare(`
      UPDATE blocks SET fee_percent = ROUND(100.0 * f.fee / blocks.reward, 4)
      FROM (SELECT reference_id AS height, SUM(amount) AS fee FROM balance_log
            WHERE reference_type = 'pool_fee' AND event_type = 'credit'
            GROUP BY reference_id) AS f
      WHERE f.height = blocks.height
        AND blocks.fee_percent IS NULL AND blocks.status = 'paid' AND blocks.reward > 0
    `).run();
    if (r.changes > 0) console.warn(`[db] blocks: fee_percent recovered from the ledger for ${r.changes} settled block(s)`);
  } catch (e) {
    console.error(`[db] blocks: fee_percent backfill skipped: ${e.message}`);
  }
}

// §J5-1: rebuild `blocks` with nonce TEXT if it is still the old INTEGER column.
//
// ⚠ The copy is done ENTIRELY IN SQL. Reading the old rows through JS is precisely what is
// broken — `.all()` throws ERR_OUT_OF_RANGE on any nonce past 2^53 — so a read-modify-write
// migration would fail on exactly the rows that need migrating. SQLite converts internally
// and never materialises a JS number.
//
// Three storage classes can be sitting in that column (INTEGER affinity splits by magnitude):
//   integer  → the exact digits survive; CAST(… AS TEXT) recovers them losslessly.
//   real     → the value was destroyed at INSERT time (a u64 >= 2^63 does not fit a 64-bit
//              signed int, so SQLite stored a double). It is UNRECOVERABLE. Writing back the
//              rounded rendering would be worse than useless: it would compare unequal to the
//              node's own rounding and orphan a live block. Such rows get '' — which
//              block-identity.js reads as "nonce not comparable" (unknown, never mismatch),
//              leaving the intact 64-hex `hash` to carry verification for them.
//   text     → already migrated; nothing to do.
function migrateBlocksNonceToText() {
  const col = db.prepare("PRAGMA table_info(blocks)").all().find(c => c.name === 'nonce');
  if (!col || String(col.type).toUpperCase() === 'TEXT') return;

  const lost = db.prepare("SELECT COUNT(*) AS c FROM blocks WHERE typeof(nonce) = 'real'").get().c;
  const total = db.prepare('SELECT COUNT(*) AS c FROM blocks').get().c;
  console.warn(`[db] blocks.nonce is ${col.type}; rebuilding as TEXT (audit §J5-1). ${total} row(s).`);
  if (lost > 0) {
    console.error(
      `[db] blocks: ${lost} row(s) had a nonce stored as REAL — that value was lost at INSERT ` +
      `time and cannot be recovered. Those blocks will verify by HASH only.`
    );
  }

  // PRAGMA foreign_keys is a no-op inside a transaction, so it is toggled outside one.
  // blocks.found_by references miner_accounts; dropping the table with FKs live would fail.
  db.pragma('foreign_keys = OFF');
  try {
    const rebuild = db.transaction(() => {
      db.exec(`CREATE TABLE blocks_j5_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        height INTEGER NOT NULL,
        hash TEXT NOT NULL UNIQUE,
        nonce TEXT NOT NULL,
        reward REAL NOT NULL,
        fees REAL DEFAULT NULL,
        status TEXT NOT NULL DEFAULT 'immature',
        found_by TEXT NOT NULL REFERENCES miner_accounts(grin_address),
        found_at INTEGER NOT NULL,
        confirmed_at INTEGER DEFAULT NULL,
        network_difficulty REAL DEFAULT NULL,
        round_shares REAL DEFAULT NULL,
        fee_percent REAL DEFAULT NULL,
        orphaned_at INTEGER DEFAULT NULL,
        created_at INTEGER NOT NULL DEFAULT (unixepoch())
      )`);
      // fee_percent and orphaned_at are copied: migrateBlocks adds them before calling this rebuild.
      db.exec(`INSERT INTO blocks_j5_new
        (id, height, hash, nonce, reward, fees, status, found_by, found_at, confirmed_at,
         network_difficulty, round_shares, fee_percent, orphaned_at, created_at)
        SELECT id, height, hash,
               CASE WHEN typeof(nonce) = 'integer' THEN CAST(nonce AS TEXT)
                    WHEN typeof(nonce) = 'text'    THEN nonce
                    ELSE '' END,
               reward, fees, status, found_by, found_at, confirmed_at,
               network_difficulty, round_shares, fee_percent, orphaned_at, created_at
        FROM blocks`);
      db.exec('DROP TABLE blocks');
      db.exec('ALTER TABLE blocks_j5_new RENAME TO blocks');
      // Indexes belonged to the dropped table; the UNIQUE on hash rides along with the schema.
      db.exec('CREATE INDEX IF NOT EXISTS idx_block_height ON blocks(height)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_block_status ON blocks(status)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_block_found_by ON blocks(found_by)');
    });
    rebuild();
    const bad = db.pragma('foreign_key_check');
    if (Array.isArray(bad) && bad.length > 0) {
      console.error(`[db] blocks: ${bad.length} foreign-key violation(s) after the nonce rebuild`);
    }
    console.warn('[db] blocks.nonce rebuilt as TEXT');
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

// Additive, non-destructive: add the slatepack-payout columns to an existing withdrawals table
// (older DBs predate them). `method` distinguishes 'tor' (default) from 'slatepack'; `slate_id`
// records the grin-wallet slate UUID so a pending slatepack can be cancelled/expired and matched
// on finalize. The status column is free-text, so slatepack_* states need no migration.
function migrateWithdrawals() {
  try {
    const cols = db.prepare("PRAGMA table_info(withdrawals)").all();
    if (cols.length === 0) return; // fresh DB: CREATE TABLE below has the columns
    const have = new Set(cols.map(c => c.name));
    const additions = {
      method: "TEXT NOT NULL DEFAULT 'tor'",
      slate_id: 'TEXT DEFAULT NULL',
      // On-chain kernel excess of the finalized payout tx (Grin's payment-proof primitive),
      // backfilled once mined by withdrawal-scheduler.backfillKernelProofs(). NULL until then
      // (or forever, for pre-feature rows / Tor-only deployments without the Owner-API wallet).
      kernel_excess: 'TEXT DEFAULT NULL',
      // Flat withdrawal fee charged to the miner, frozen at request time (see CREATE TABLE).
      // Legacy rows default to 0 — those payouts predate the fee and sent the full amount, so
      // 0 is the historically CORRECT value, not a placeholder.
      fee_charged: 'REAL NOT NULL DEFAULT 0.0',
      // Signed payment proof JSON (see CREATE TABLE). Backfilled by
      // withdrawal-scheduler.backfillPaymentProofs(); older confirmed Tor rows get theirs too,
      // since the wallet keeps the proof for as long as it keeps the transaction.
      payment_proof: 'TEXT DEFAULT NULL',
      // Proof-fetch backoff + "transaction gone" counter (see CREATE TABLE). Legacy rows start clean.
      payment_proof_retry_at: 'INTEGER DEFAULT NULL',
      payment_proof_gone_count: 'INTEGER NOT NULL DEFAULT 0',
      payment_proof_gone_since: 'INTEGER DEFAULT NULL',
      // LEGACY: why a row was parked in retry_scheduled (see CREATE TABLE). Nothing writes it
      // (one Tor attempt, no retry ladder); kept so an old row keeps loading.
      retry_reason: 'TEXT DEFAULT NULL',
      // Why a Tor payout FAILED (public enum) and the operator-only detail behind it (see
      // CREATE TABLE). Legacy rows: NULL / NULL — they predate one-attempt Tor payouts.
      fail_code: 'TEXT DEFAULT NULL',
      fail_detail: 'TEXT DEFAULT NULL',
      // INERT: the step-by-step Tor sender that wrote these two is deleted and
      // NOTHING writes them any more (see CREATE TABLE). Kept, not dropped: an old row may hold
      // a value, and the admin routes still strip tor_final_slate.
      tor_step: 'TEXT DEFAULT NULL',
      tor_final_slate: 'TEXT DEFAULT NULL',
      // Manual slatepack rail: the armored S1 handed to the miner, and the "pool-wallet cancel
      // still owed" flag (see CREATE TABLE). Legacy rows: NULL / 0 — nothing to re-show or cancel.
      slatepack_s1: 'TEXT DEFAULT NULL',
      slate_cancel_pending: 'INTEGER NOT NULL DEFAULT 0',
      // Operator revenue withdrawals (see CREATE TABLE). Legacy rows: NULL / 0 — no row was an
      // operator withdrawal, and NO network fee was ever booked to the ledger before this column,
      // so 0 is the correct value: the first revenue withdrawal books the whole history at once.
      dest_address: 'TEXT DEFAULT NULL',
      fee_booked: 'REAL NOT NULL DEFAULT 0.0',
      // Wallet tx-log id + the reversed row's kernel (see CREATE TABLE). Legacy rows: NULL — the
      // watchdog fills wallet_tx_id for rows it still watches; no legacy row is 'reversed'.
      wallet_tx_id: 'INTEGER DEFAULT NULL',
      reversed_kernel: 'TEXT DEFAULT NULL',
      reversed_kernel_min_height: 'INTEGER DEFAULT NULL'
    };
    for (const [name, def] of Object.entries(additions)) {
      if (!have.has(name)) {
        db.exec(`ALTER TABLE withdrawals ADD COLUMN ${name} ${def}`);
        console.warn(`[db] withdrawals: added missing column ${name}`);
      }
    }
  } catch (e) {
    console.error(`[db] withdrawals migration check failed: ${e.message}`);
  }
}

// Additive, non-destructive: link an existing lottery_draws table to campaigns (older DBs
// predate the campaigns feature). campaign_id NULL = a plain weekly/special draw.
function migrateLotteryDraws() {
  try {
    const cols = db.prepare("PRAGMA table_info(lottery_draws)").all();
    if (cols.length === 0) return; // fresh DB: CREATE TABLE below has the column
    const have = new Set(cols.map(c => c.name));
    if (!have.has('campaign_id')) {
      db.exec(`ALTER TABLE lottery_draws ADD COLUMN campaign_id INTEGER DEFAULT NULL`);
      console.warn(`[db] lottery_draws: added missing column campaign_id`);
    }
    if (!have.has('rules_json')) {
      db.exec(`ALTER TABLE lottery_draws ADD COLUMN rules_json TEXT DEFAULT NULL`);
      console.warn(`[db] lottery_draws: added missing column rules_json`);
    }
  } catch (e) {
    console.error(`[db] lottery_draws migration check failed: ${e.message}`);
  }
}

// Additive, non-destructive: add the sampled network hashrate and the distinct worker
// count to an existing pool_metrics_hourly table (older DBs predate them). NULL = hour
// rolled up before the column existed / node unreachable at rollup time — trend charts
// skip those points (a gap, never a 0).
function migratePoolMetricsHourly() {
  try {
    const cols = db.prepare("PRAGMA table_info(pool_metrics_hourly)").all();
    if (cols.length === 0) return; // fresh DB: CREATE TABLE below has the columns
    const have = new Set(cols.map(c => c.name));
    if (!have.has('network_hashrate_gps')) {
      db.exec(`ALTER TABLE pool_metrics_hourly ADD COLUMN network_hashrate_gps REAL DEFAULT NULL`);
      console.warn(`[db] pool_metrics_hourly: added missing column network_hashrate_gps`);
    }
    if (!have.has('worker_count')) {
      db.exec(`ALTER TABLE pool_metrics_hourly ADD COLUMN worker_count INTEGER DEFAULT NULL`);
      console.warn(`[db] pool_metrics_hourly: added missing column worker_count`);
    }
  } catch (e) {
    console.error(`[db] pool_metrics_hourly migration check failed: ${e.message}`);
  }
}

// Additive, non-destructive: add the multi-region `region` column to an existing
// shares table (older testnet DBs predate it). NOT NULL DEFAULT 'default' backfills
// every existing row, so legacy single-region shares group under 'default'.
function migrateShares() {
  try {
    const cols = db.prepare("PRAGMA table_info(shares)").all();
    if (cols.length === 0) return; // fresh DB: CREATE TABLE below has the column
    const have = new Set(cols.map(c => c.name));
    if (!have.has('region')) {
      db.exec(`ALTER TABLE shares ADD COLUMN region TEXT NOT NULL DEFAULT 'default'`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_share_region ON shares(region, created_at)`);
      console.warn(`[db] shares: added missing column region`);
    }
  } catch (e) {
    console.error(`[db] shares migration check failed: ${e.message}`);
  }
}

// ONE-SHOT unit change, marker-guarded: every share-derived number written before 2026-09-20
// was recorded 16384× too small. shares.difficulty held the session's vardiff placeholder (1.0)
// instead of the job target × the Cuckatoo32 graph weight (the chain's difficulty unit — see
// stratum-protocol.js shareCreditDifficulty), and every figure summed from it inherited the
// error: blocks.round_shares (luck), hashrate_history (account/pool charts, lottery ticket
// weight), miner_hashrate_daily (top-average leaderboard), pool_metrics_hourly and
// pool_region_metrics_hourly (trend charts). All are linear in the share credit, so one
// multiply makes old rows the same unit as new ones.
//
// Why rescale rather than let history read ~0: shares.difficulty is PPLNS weight. A block
// found in the first window after the upgrade would otherwise split its reward across rows in
// two units, paying the pre-upgrade shares 1/16384 of a post-upgrade share for identical work
// — the same skew in a lottery draw's ticket weight. Assumes the job target was 1 for the old
// rows, which is grin's default minimum_share_difficulty and the only value the toolkit ever
// deploys. pool_metrics_hourly.network_hashrate_gps is a NODE sample and is deliberately not
// touched. Runs inside one transaction; a fresh DB just records the marker.
function migrateShareCreditUnit() {
  const MARKER = 'share_credit_c32_units';
  try {
    const done = db.prepare(
      "SELECT value FROM pool_config WHERE section = '_migrations' AND key = ?"
    ).get(MARKER);
    if (done) return;
    const FACTOR = 16384; // C32_GRAPH_WEIGHT — literal on purpose: a migration must not move
                          // with the constant, it records what the OLD rows were short by.
    const tx = db.transaction(() => {
      const n = {};
      n.shares   = db.prepare('UPDATE shares SET difficulty = difficulty * ?').run(FACTOR).changes;
      n.blocks   = db.prepare('UPDATE blocks SET round_shares = round_shares * ? WHERE round_shares IS NOT NULL').run(FACTOR).changes;
      n.history  = db.prepare('UPDATE hashrate_history SET hashrate_gps = hashrate_gps * ?').run(FACTOR).changes;
      n.daily    = db.prepare('UPDATE miner_hashrate_daily SET gps_seconds = gps_seconds * ?').run(FACTOR).changes;
      n.hourly   = db.prepare('UPDATE pool_metrics_hourly SET pool_hashrate_gps = pool_hashrate_gps * ?').run(FACTOR).changes;
      n.regional = db.prepare('UPDATE pool_region_metrics_hourly SET hashrate_gps = hashrate_gps * ?').run(FACTOR).changes;
      db.prepare(`
        INSERT INTO pool_config (section, key, value, value_type)
        VALUES ('_migrations', ?, '1', 'string')
        ON CONFLICT(section, key) DO NOTHING
      `).run(MARKER);
      return n;
    });
    const n = tx();
    const total = Object.values(n).reduce((a, b) => a + b, 0);
    if (total > 0) {
      console.warn(`[db] share credit unit: rescaled pre-2026-09-20 rows ×${FACTOR} — ` +
                   Object.entries(n).map(([k, v]) => `${k}=${v}`).join(' '));
    }
  } catch (e) {
    // Rolled back as a whole; the marker is inside the transaction, so the next boot retries.
    console.error(`[db] share credit unit migration failed: ${e.message}`);
  }
}

// Create every table + index if absent (idempotent, one transaction), then run the additive
// column migrations and the one-time content seeds. Safe to call on every boot.
function createSchema() {
  migrateAdminAuditLog();

  const statements = [
    `CREATE TABLE IF NOT EXISTS miner_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grin_address TEXT NOT NULL UNIQUE,
      balance REAL NOT NULL DEFAULT 0.0,
      balance_locked REAL NOT NULL DEFAULT 0.0,
      is_online INTEGER NOT NULL DEFAULT 0,
      last_seen_at INTEGER DEFAULT NULL,
      min_payout REAL DEFAULT NULL,
      proof_salt TEXT DEFAULT NULL,
      last_ip TEXT DEFAULT NULL,
      prev_ip TEXT DEFAULT NULL,
      last_pass_hash TEXT DEFAULT NULL,
      prev_pass_hash TEXT DEFAULT NULL,
      last_ip_at INTEGER DEFAULT NULL,
      prev_ip_at INTEGER DEFAULT NULL,
      last_pass_at INTEGER DEFAULT NULL,
      prev_pass_at INTEGER DEFAULT NULL,
      anchor_ip TEXT DEFAULT NULL,
      anchor_pass_hash TEXT DEFAULT NULL,
      anchor_set_at INTEGER DEFAULT NULL,
      pass_proof_state TEXT DEFAULT NULL,
      is_banned INTEGER NOT NULL DEFAULT 0,
      ban_reason TEXT DEFAULT NULL,
      banned_at INTEGER DEFAULT NULL,
      nostr_username TEXT DEFAULT NULL,
      nostr_npub TEXT DEFAULT NULL,
      nostr_registered_at INTEGER DEFAULT NULL,
      nostr_prev_username TEXT DEFAULT NULL,
      nostr_prev_npub TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_miner_address ON miner_accounts(grin_address)`,
    `CREATE INDEX IF NOT EXISTS idx_miner_online ON miner_accounts(is_online)`,

    // Ownership-proof SET (design §17.3) — replaces the 2-slot window that lived in
    // miner_accounts. Up to PROOF_SET_MAX live rows per (address, kind); see
    // lib/owner-proof.js for the capture, verify and eviction rules.
    //   hash          'v2$<b64>' (scrypt under the address's proof_salt) or a legacy
    //                 'v1$<salt>$<b64>' row carried over by migrateProofSet().
    //   first_seen_at never updated on a LIVE row. It is what the destination age gate (§J3-1)
    //                 reads, so a refresh that moved it would defeat that gate exactly as window
    //                 rotation did. The one write: an evicted anchor returning restarts it (= now),
    //                 or it would come back as an aged leg nobody earned (script07_implementation.md §17.7).
    //                 NULL = migrated without a known timestamp = treated as OLD.
    //   last_seen_at  refreshed whenever a capture matches this row; the LRU eviction key.
    //   is_anchor     the address's first-ever value of this kind (§J3-4). NEVER deleted —
    //                 when it is the LRU pick of a full set it is flagged evicted_at instead,
    //                 so a miner who has stopped mining keeps a route to their own wallet.
    //   evicted_at    NULL = live. Counts, the cap and the LRU pick range over live rows only.
    //                 Only an anchor row is ever non-live; any other evicted row is deleted.
    `CREATE TABLE IF NOT EXISTS miner_proofs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grin_address TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('ip','pass')),
      hash TEXT NOT NULL,
      first_seen_at INTEGER DEFAULT NULL,
      last_seen_at INTEGER NOT NULL,
      is_anchor INTEGER NOT NULL DEFAULT 0,
      evicted_at INTEGER DEFAULT NULL,
      UNIQUE (grin_address, kind, hash)
    )`,

    `CREATE INDEX IF NOT EXISTS idx_miner_proofs_lru ON miner_proofs (grin_address, kind, evicted_at, last_seen_at)`,

    `CREATE TABLE IF NOT EXISTS blocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      height INTEGER NOT NULL,
      hash TEXT NOT NULL UNIQUE,
      -- TEXT, not INTEGER. A Grin nonce is a full-width u64 and this DB is node:sqlite,
      -- which THROWS ERR_OUT_OF_RANGE reading an INTEGER past 2^53 (better-sqlite3 rounded
      -- silently; the migration off it changed this behaviour). Under INTEGER affinity a
      -- nonce in [2^53,2^63) stored fine and then poisoned every SELECT * on this table
      -- — one row aborted the whole maturity sweep, forever. See audit §J5-1 and memory
      -- reference_nodesqlite_u64_throws. Always bind String(nonce).
      nonce TEXT NOT NULL,
      -- Total coinbase value in GRIN = 60 emission + fees. Grin pays the finder the block
      -- fees on top of the fixed reward, so this is what the wallet actually received and
      -- what PPLNS must split. See audit §J5-10.
      reward REAL NOT NULL,
      -- Transaction fees included in reward, captured from the block's kernels at
      -- found-time. NULL = not captured (node unreachable, or a pre-§J5-10 row).
      fees REAL DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'immature',
      found_by TEXT NOT NULL REFERENCES miner_accounts(grin_address),
      found_at INTEGER NOT NULL,
      confirmed_at INTEGER DEFAULT NULL,
      network_difficulty REAL DEFAULT NULL,
      round_shares REAL DEFAULT NULL,
      -- Pool fee % in force when the block was FOUND; rewards.js splits the reward at this
      -- rate at maturity, so a fee change while the block matures (~1 day) never reaches it.
      -- NULL = a row from before the column whose rate is not on record.
      fee_percent REAL DEFAULT NULL,
      -- unixepoch when the maturity sweep marked the block orphaned. The sweep only runs at
      -- confirm depth (~1 day after found_at), so "orphans lately" must key on THIS, never on
      -- found_at. NULL on every non-orphaned row and on orphans marked before the column.
      orphaned_at INTEGER DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_block_height ON blocks(height)`,
    `CREATE INDEX IF NOT EXISTS idx_block_status ON blocks(status)`,
    `CREATE INDEX IF NOT EXISTS idx_block_found_by ON blocks(found_by)`,

    `CREATE TABLE IF NOT EXISTS shares (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grin_address TEXT NOT NULL REFERENCES miner_accounts(grin_address),
      worker_name TEXT DEFAULT NULL,
      difficulty REAL NOT NULL,
      block_height INTEGER NOT NULL,
      share_hash TEXT NOT NULL UNIQUE,
      region TEXT NOT NULL DEFAULT 'default',
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    // Address + TIME, replacing the old single-column idx_share_address. With only
    // (grin_address), `WHERE grin_address = ? AND created_at > ?` could seek the address but not
    // the window, so every per-address read — the account page's worker breakdown and hashrate,
    // the admin Miners page's rig rows and its "Shares retained" count — walked that miner's whole
    // retained history (~31 h) with a table lookup per share, whatever window it asked for. With
    // the time column it is `SEARCH (grin_address=? AND created_at>?)`: rows in the window only;
    // COUNT/MAX by address become index-only; `ORDER BY created_at` by address needs no temp b-tree.
    // The old index is DROPPED, not kept beside it: EXPLAIN gives identical plans for every shares
    // query with or without it (the composite's leading column serves the equality alone), so
    // keeping it would only add a third index write to every accepted share.
    // ⚠ Built on the first boot after upgrade over the retained ~31 h of shares — a one-off,
    // proportional to the table, before the stratum server starts taking shares.
    `CREATE INDEX IF NOT EXISTS idx_share_address_created ON shares(grin_address, created_at)`,
    `DROP INDEX IF EXISTS idx_share_address`,
    `CREATE INDEX IF NOT EXISTS idx_share_block_height ON shares(block_height)`,
    `CREATE INDEX IF NOT EXISTS idx_share_created ON shares(created_at)`,
    `CREATE INDEX IF NOT EXISTS idx_share_region ON shares(region, created_at)`,

    `CREATE TABLE IF NOT EXISTS hashrate_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grin_address TEXT NOT NULL REFERENCES miner_accounts(grin_address),
      hashrate_gps REAL NOT NULL,
      window_seconds INTEGER NOT NULL DEFAULT 60,
      recorded_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_hashrate_address ON hashrate_history(grin_address, recorded_at DESC)`,
    // Time-leading COVERING index for the POOL-WIDE series (getPoolHistory: WHERE recorded_at > ?
    // GROUP BY recorded_at). idx_hashrate_address cannot serve it — a range predicate on the
    // SECOND column of a composite index can't seek, so that query planned as a full
    // `SCAN hashrate_history` + `USE TEMP B-TREE FOR GROUP BY` over a table that grows by one row
    // per active miner per minute for hashrate_keep_days (100). (Nothing here runs ANALYZE, so
    // there are no stats; given stats SQLite would skip-scan idx_hashrate_address instead — still
    // a whole-index traversal plus the temp b-tree, so not a fix.) With hashrate_gps carried in the
    // index the plan becomes `SEARCH ... USING COVERING INDEX (recorded_at>?)` — no table reads and
    // no temp b-tree (the index is already in GROUP BY order). This matters more than a slow page:
    // better-sqlite3 is synchronous and the stratum server shares this process, so a multi-second
    // scan blocks share submission for every connected miner.
    `CREATE INDEX IF NOT EXISTS idx_hashrate_time ON hashrate_history(recorded_at, hashrate_gps)`,

    // Per-address DAILY rollup of hashrate_history — audit §J12-1.
    //
    // `/api/stratum/top-avg-hashrate` (public, unauthenticated) aggregated the raw table with
    // `WHERE recorded_at > ? GROUP BY grin_address`, which plans as a full
    // `SCAN hashrate_history USING INDEX idx_hashrate_address` + a temp b-tree — and, because
    // the range predicate is on the SECOND column of that index, the ?days parameter never
    // entered the plan at all: ?days=1 cost exactly what ?days=90 cost, the whole 100-day
    // table (144 M rows at the 1000-miner target). node:sqlite is synchronous and the stratum
    // server shares this process, so that is share intake stopped, not a slow page.
    //
    // A covering index is the WRONG fix here and was considered and rejected: the ORDER BY is
    // on a derived aggregate, so no index can avoid visiting every row in the window — an
    // index would only help small ?days values, at the cost of ~9 GB of extra index on a table
    // that is already the largest in the schema (grin_address is 63 bytes and would have to be
    // carried a second time). A rollup makes the read 100× smaller instead of making the scan
    // faster.
    //
    // gps_seconds is SUM(hashrate_gps * window_seconds) for the UTC day — exactly the numerator
    // getTopAvgHashrate needs, so the composite read is a plain SUM with no re-derivation.
    // Size is one row per active miner per day: ~100 k rows at 1000 miners × 100 days, ~10 MB.
    //
    // PRUNED at the same `database.hashrate_keep_days` horizon as its source table (see
    // lib/retention.js) — deliberately, and unlike pool_metrics_hourly/balance_log_daily which
    // are keep-forever. This is per-ADDRESS mining activity, and a summary that outlived the
    // raw rows it came from would retain more about a miner than the pool otherwise does
    // (script07_security_audit_archive.md §G1 / §J11's linkage concerns). A summary must never extend a retention window.
    `CREATE TABLE IF NOT EXISTS miner_hashrate_daily (
      day INTEGER NOT NULL,
      grin_address TEXT NOT NULL,
      gps_seconds REAL NOT NULL DEFAULT 0,
      sample_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (day, grin_address)
    )`,
    // Leading `day` so the leaderboard's `WHERE day >= ? GROUP BY grin_address` range-seeks,
    // and covering (gps_seconds is in the index) so it needs no table reads.
    `CREATE INDEX IF NOT EXISTS idx_mhd_day ON miner_hashrate_daily(day, grin_address, gps_seconds)`,

    // Pool-wide hourly rollup — one row per hour, aggregated across ALL miners, so its size is
    // independent of miner count (~1 MB/year). NEVER pruned (kept out of lib/retention.js) so the
    // public trend charts (miners-stats.html) have Day→All-Time history. Written each hour by
    // HashrateTracker.rollupCompletedHours() from shares/blocks/withdrawals BEFORE those tables
    // prune. No backfill: the series grows from first run forward.
    `CREATE TABLE IF NOT EXISTS pool_metrics_hourly (
      bucket_start      INTEGER PRIMARY KEY,   -- unix ts floored to the hour
      pool_hashrate_gps REAL    NOT NULL DEFAULT 0,  -- avg pool GPS that hour (from shares)
      miner_count       INTEGER NOT NULL DEFAULT 0,  -- distinct miners active that hour
      blocks_found      INTEGER NOT NULL DEFAULT 0,  -- blocks found that hour (by found_at)
      earnings          REAL    NOT NULL DEFAULT 0,  -- block rewards confirmed that hour (by confirmed_at)
      payout            REAL    NOT NULL DEFAULT 0,  -- withdrawals confirmed that hour (by confirmed_at)
      network_hashrate_gps REAL DEFAULT NULL,  -- network GPS sampled at rollup time (NULL = no sample)
      worker_count      INTEGER DEFAULT NULL,  -- distinct (address, worker_name) rigs active that hour (NULL = pre-column hour)
      updated_at        INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    // Per-region companion to pool_metrics_hourly — one row per (hour, region), aggregated
    // from the region tag the stratum listeners stamp on shares. Backs the public
    // "miners per gateway" trend charts, so like its parent it is NEVER pruned (kept out of
    // lib/retention.js); size is bounded by region count (~8) — still a few MB/year.
    `CREATE TABLE IF NOT EXISTS pool_region_metrics_hourly (
      bucket_start  INTEGER NOT NULL,          -- unix ts floored to the hour
      region        TEXT    NOT NULL,          -- shares.region ('default' = single-box/public listener)
      hashrate_gps  REAL    NOT NULL DEFAULT 0,-- avg region GPS that hour (from shares)
      miner_count   INTEGER NOT NULL DEFAULT 0,-- distinct miners active on the region that hour
      shares        INTEGER NOT NULL DEFAULT 0,-- accepted shares that hour
      updated_at    INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (bucket_start, region)
    )`,

    `CREATE TABLE IF NOT EXISTS withdrawals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grin_address TEXT NOT NULL REFERENCES miner_accounts(grin_address),
      amount REAL NOT NULL,
      -- Two DIFFERENT fees, do not conflate:
      --   fee         = the REAL on-chain network fee the pool wallet paid (backfilled after
      --                 send; reconciliation reads it to explain the wallet-vs-ledger gap).
      --   fee_charged = the FLAT withdrawal fee charged to the miner, frozen at request time
      --                 from config.withdrawal_fee so a later settings change can't rewrite history.
      -- The miner receives amount − fee_charged; the ledger debits the full amount and credits
      -- fee_charged to the pool_fee pseudo-account on confirm.
      fee REAL NOT NULL DEFAULT 0.0,
      fee_charged REAL NOT NULL DEFAULT 0.0,
      status TEXT NOT NULL DEFAULT 'tor_checking',
      method TEXT NOT NULL DEFAULT 'tor',
      slate_id TEXT DEFAULT NULL,
      retry_count INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER DEFAULT NULL,
      tor_check_result TEXT DEFAULT NULL,
      cancelled_by INTEGER DEFAULT NULL,
      cancel_reason TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      confirmed_at INTEGER DEFAULT NULL,
      kernel_excess TEXT DEFAULT NULL,
      -- grin-wallet PaymentProof JSON (amount, excess, recipient_address, recipient_sig,
      -- sender_address, sender_sig), fetched from the Owner API once the payout is confirmed.
      -- NULL = not fetched yet; '' = the wallet holds no proof for this tx (the Goblin rail
      -- never requests one, nor did slatepack before it did, or the wallet that sent it is gone),
      -- so the backfill stops asking.
      payment_proof TEXT DEFAULT NULL,
      -- Proof-fetch bookkeeping (withdrawal-scheduler.fetchAndStorePaymentProof): retry_at backs
      -- a failing row off so it cannot hold a backfill slot every tick; gone_count / gone_since
      -- count the wallet's "this transaction does not exist" answers, which settle the row to ''
      -- only after several of them spread over a day (a swapped or recovered wallet).
      payment_proof_retry_at INTEGER DEFAULT NULL,
      payment_proof_gone_count INTEGER NOT NULL DEFAULT 0,
      payment_proof_gone_since INTEGER DEFAULT NULL,
      -- LEGACY since 2026-09-26: why a row was parked in retry_scheduled ('pool_wallet_short' or
      -- NULL). A Tor payout is now tried ONCE, so there is no retry ladder and nothing writes it;
      -- a legacy row is resolved out of retry_scheduled at startup (migrateLegacyTorRetries).
      retry_reason TEXT DEFAULT NULL,
      -- Why a Tor payout ended tor_failed — a PUBLIC-SAFE enum the account page words:
      --   wallet_offline     the miner's onion did not answer a fresh probe after the send failed
      --                      (the ONLY code that counts toward the 5-in-24h Tor pause)
      --   wallet_unreachable the probe could not tell (our Tor could not look)
      --   wallet_not_findable the probe's long-running tor reaches the onion, but the send's fresh
      --                      tor never got check_version answered — the miner's onion is no
      --                      longer findable on the network (not counted, no operator alert)
      --   pool_send_path     the miner's wallet answers the probe, yet grin-wallet could not
      --                      deliver for any other reason — the pool's side (operator alert tor_send_path)
      --   pool_busy          the pool wallet could not cover it (NotEnoughFunds), nothing sent
      --   unknown            a Held payout later proven absent (or refunded by the operator)
      --   wallet_offline_cleared  a wallet_offline the operator un-counted (pause clear)
      --   tx_not_mined       status 'reversed' (any rail): the pool marked it paid, its
      --                      transaction never mined and was cancelled in the pool wallet, and
      --                      the operator returned the amount to the balance
      -- NULL on every other non-Tor row and on legacy Tor rows.
      fail_code TEXT DEFAULT NULL,
      -- The CLI error / output tail behind fail_code (≤ 500 chars). ADMIN-ONLY: it can carry pool
      -- wallet figures (NotEnoughFunds) and must never reach a public route.
      fail_detail TEXT DEFAULT NULL,
      -- INERT since 2026-09-26 — NOTHING writes tor_step or tor_final_slate any more. They were
      -- written by the step-by-step Tor send (tor_send_mode = 'stepwise', F5, design §8.1), which
      -- was deleted that day; the columns stay so an old row keeps loading. tor_step was the step
      -- that attempt last reached (claimed | initiated | locked | delivering | finalizing | posting).
      tor_step TEXT DEFAULT NULL,
      -- The finalized S3 slate (JSON) of such an attempt. It can hold a complete transaction, so
      -- the admin routes still strip it and no public route selects it.
      tor_final_slate TEXT DEFAULT NULL,
      -- Manual slatepack rail only: the armored S1 exactly as first handed to the miner, kept so
      -- a closed tab can fetch it again (POST /api/account/:addr/withdraw/:id/slatepack, which
      -- is ownership-gated and serves it only while the row is slatepack_pending). It is
      -- ENCRYPTED to the miner's own address — only their wallet can open it — and the Goblin
      -- rail's PLAIN-armor S1 is never written here. Cleared when the row confirms or reverses.
      slatepack_s1 TEXT DEFAULT NULL,
      -- 1 = this row was refunded but grin-wallet's cancel_tx for its slate has not succeeded
      -- yet, so the pool wallet may still hold the slate's inputs locked. Set in the SAME
      -- transaction as the expiry refund; cleared once the cancel lands (retryExpiredSlateCancels).
      slate_cancel_pending INTEGER NOT NULL DEFAULT 0,
      -- Operator revenue withdrawals only (grin_address = 'pool_fee', which is a ledger bucket,
      -- not a wallet): the grin1 address the coins are SENT to — the operator's saved revenue
      -- address at request time. NULL on every miner row, where grin_address is the destination.
      dest_address TEXT DEFAULT NULL,
      -- How much of this row's REAL network fee (fee) has been debited from the pool_fee bucket
      -- as a 'network_fee' ledger row. The pool wallet pays every payout's chain fee, but the
      -- ledger books those costs in one batch each time the operator withdraws revenue
      -- (WithdrawalScheduler._bookNetworkFees). fee − fee_booked on confirmed rows = fees the
      -- ledger has not booked yet; reconciliation adds exactly that back to its coverage gaps.
      fee_booked REAL NOT NULL DEFAULT 0.0,
      -- The pool wallet's TxLogEntry id for this payout's slate (grin-wallet txs -i <id>),
      -- recorded by the paid-payout watchdog the first time it finds the slate in the tx log.
      -- Local to THIS wallet: a restored or replaced wallet numbers its log afresh. Admin-only.
      wallet_tx_id INTEGER DEFAULT NULL,
      -- Status 'reversed' only (WithdrawalScheduler.reversePaidPayout): the kernel of the
      -- cancelled transaction. The kernel watch asks the node for it every pass for 60 days after
      -- the reversal, because a cancel frees the inputs in this wallet but a node that still holds the signed
      -- transaction can mine it; if it ever mines, the miner was paid twice (alert
      -- reversed_payout_mined). Admin-only.
      reversed_kernel TEXT DEFAULT NULL,
      -- The lowest height that kernel could sit at (tip at reversal − the payout's age in blocks −
      -- a margin of max(1440, 10 % of that age)), passed as get_kernel's min_height so neither the reversal nor the
      -- watch makes the node scan the whole kernel MMR.
      reversed_kernel_min_height INTEGER DEFAULT NULL
    )`,

    `CREATE INDEX IF NOT EXISTS idx_withdrawal_address ON withdrawals(grin_address, status)`,
    `CREATE INDEX IF NOT EXISTS idx_withdrawal_retry ON withdrawals(status, next_retry_at)`,

    // Journal of pool-wallet scans (lib/wallet-scan.js): one row per Owner v3 `scan`, written when
    // it starts and completed when it returns. A scan removes phantom coins (rewards of orphaned
    // blocks the wallet still counts as Unspent, lib/phantom-coins.js) before a payout selects one.
    //   reason        'orphan' | 'phantom' | 'daily' | 'manual'
    //   orphan_max_id the highest orphaned blocks.id when the scan started; a later orphan
    //                 (a higher id) triggers the next scan
    //   phantom_count / phantom_amount  what the phantom check saw just before the scan
    //   phantom_after the named phantom amount right after it; the drain detector credits only the
    //                 part of the scan's drop it did not name (lib/alert-monitor.js)
    // Admin-only. Moves no money.
    `CREATE TABLE IF NOT EXISTS wallet_scans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reason TEXT NOT NULL,
      triggered_by TEXT NOT NULL DEFAULT 'scheduler',
      actor_id INTEGER DEFAULT NULL,
      start_height INTEGER DEFAULT NULL,
      tip_height INTEGER DEFAULT NULL,
      started_at INTEGER NOT NULL DEFAULT (unixepoch()),
      finished_at INTEGER DEFAULT NULL,
      ok INTEGER NOT NULL DEFAULT 0,
      error TEXT DEFAULT NULL,
      total_before REAL DEFAULT NULL,
      total_after REAL DEFAULT NULL,
      spendable_before REAL DEFAULT NULL,
      spendable_after REAL DEFAULT NULL,
      phantom_count INTEGER DEFAULT NULL,
      phantom_amount REAL DEFAULT NULL,
      phantom_after REAL DEFAULT NULL,
      orphan_max_id INTEGER DEFAULT NULL
    )`,
    // Public payout feed (GET /api/pool/payments: homepage P-07 teletype, every visitor, every
    // 60 s): WHERE status='confirmed' ORDER BY confirmed_at DESC LIMIT n. Without this index the
    // plan is idx_withdrawal_retry + USE TEMP B-TREE FOR ORDER BY — every confirmed payout the
    // pool has EVER made read and sorted per request, on the synchronous DB that also takes
    // shares. With it the plan is a covering-index walk that stops after n rows.
    `CREATE INDEX IF NOT EXISTS idx_withdrawal_confirmed ON withdrawals(status, confirmed_at)`,

    `CREATE TABLE IF NOT EXISTS balance_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      grin_address TEXT NOT NULL REFERENCES miner_accounts(grin_address),
      event_type TEXT NOT NULL,
      amount REAL NOT NULL,
      balance_before REAL NOT NULL,
      balance_after REAL NOT NULL,
      locked_before REAL NOT NULL,
      locked_after REAL NOT NULL,
      reference_type TEXT NOT NULL,
      reference_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_balance_log_address ON balance_log(grin_address, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_balance_log_time ON balance_log(created_at DESC)`,
    // Fortune-board history rows across all addresses (lib/incentives-public.js lists jackpot,
    // join-bonus and award credits from the whole raw window and checks jackpot reversals; without
    // it both scan every raw ledger row). PARTIAL on purpose: without ANALYZE a full
    // (reference_type, event_type, …) index outvotes idx_balance_log_address on per-address
    // 'block' reads and walks every block credit instead. A partial index is only used by a query
    // that repeats its WHERE term verbatim (same IN list, same order — HISTORY_REF_TYPES_SQL in
    // incentives-public.js), so no other plan moves. Streak is left out: its credits are the bulk
    // of all bonus rows and history never lists them.
    `CREATE INDEX IF NOT EXISTS idx_balance_log_history ON balance_log(event_type, created_at)
       WHERE reference_type IN ('jackpot', 'join_bonus', 'prize_award')`,
    // The same for the fortune-board lifetime totals' raw half (created_at >= the rollup horizon,
    // BONUS_REF_TYPES_SQL, streak included). Without it that read walks every raw row since the
    // horizon, which is the whole raw window while the rollup is not running.
    `CREATE INDEX IF NOT EXISTS idx_balance_log_bonus ON balance_log(event_type, created_at)
       WHERE reference_type IN ('jackpot', 'join_bonus', 'prize_award', 'streak')`,

    // Daily rollup of balance_log — one row per (UTC day, address, event_type, reference_type),
    // written by lib/ledger-rollup.js from the retention pass BEFORE raw rows are pruned
    // (verify-before-delete). NEVER pruned: these dimensions exactly reconstruct every lifetime
    // consumer (payments/transparency totals + long-range series, reconciliation flows and the
    // integrity invariant, pool_fee/prize_pool bucket detail) at ~150 MB per 10 years, so the
    // raw ledger can be kept to a short window (database.balance_log_keep_days). Composite-read
    // rule (rollup vs raw split at the rollup horizon) is documented in lib/ledger-rollup.js.
    `CREATE TABLE IF NOT EXISTS balance_log_daily (
      day INTEGER NOT NULL,
      grin_address TEXT NOT NULL,
      event_type TEXT NOT NULL,
      reference_type TEXT NOT NULL,
      total_amount REAL NOT NULL DEFAULT 0,
      event_count INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, grin_address, event_type, reference_type)
    )`,

    `CREATE INDEX IF NOT EXISTS idx_bld_address ON balance_log_daily(grin_address, day)`,
    // Fortune-board rows across all addresses, partial for the same reason as
    // idx_balance_log_history. idx_bld_bonus: the lifetime totals (BONUS_REF_TYPES_SQL, streak
    // included; read once per rollup horizon). idx_bld_history: the history list
    // (HISTORY_REF_TYPES_SQL, no streak). Without them each walks the whole rollup.
    `CREATE INDEX IF NOT EXISTS idx_bld_bonus ON balance_log_daily(event_type, day)
       WHERE reference_type IN ('jackpot', 'join_bonus', 'prize_award', 'streak')`,
    `CREATE INDEX IF NOT EXISTS idx_bld_history ON balance_log_daily(event_type, day)
       WHERE reference_type IN ('jackpot', 'join_bonus', 'prize_award')`,

    `CREATE TABLE IF NOT EXISTS withdrawal_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      withdrawal_id INTEGER NOT NULL REFERENCES withdrawals(id),
      from_status TEXT DEFAULT NULL,
      to_status TEXT NOT NULL,
      triggered_by TEXT NOT NULL,
      actor_id INTEGER DEFAULT NULL,
      note TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_withdrawal_events ON withdrawal_events(withdrawal_id, created_at)`,

    // ── Abandoned-balance disposition (lib/dormancy.js) ──────────────────────────
    // When a miner's address has had NO activity (no share, no successful payout) for
    // dormancy_months AND still holds a balance, the pool sweeps that balance into the
    // community PRIZE POOL (the single prize_pool bucket), where it is later given away
    // through the pool's published draws. Disposition is FINAL (disclosed in the ToS + the
    // payout-page banner): the swept balance is an INTERNAL transfer (debit each source →
    // ONE credit to prize_pool), never operator revenue. These two tables are the
    // never-pruned audit trail behind the public "unclaimed balances" transparency section
    // and the admin dormancy panel — raw balance_log rows prune at 60d, so historical
    // disposition detail lives HERE.
    //
    // One batch row per run; one source row per swept address. The prize-pool inflow is a
    // single balance_log row (grin_address='prize_pool', reference_type='dormant',
    // reference_id=disposition batch id). remainder is always 0 and recipient_count always 1
    // (the prize pool) — columns retained for schema/back-compat with pre-prize-pool batches.
    `CREATE TABLE IF NOT EXISTS dormancy_dispositions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      total_swept REAL NOT NULL,
      remainder REAL NOT NULL DEFAULT 0,
      source_count INTEGER NOT NULL DEFAULT 0,
      recipient_count INTEGER NOT NULL DEFAULT 0,
      dormancy_months INTEGER NOT NULL,
      active_window_days INTEGER NOT NULL,
      triggered_by INTEGER DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE TABLE IF NOT EXISTS dormancy_disposed_sources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      disposition_id INTEGER NOT NULL REFERENCES dormancy_dispositions(id),
      grin_address TEXT NOT NULL,
      amount REAL NOT NULL,
      last_activity_at INTEGER DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_dormancy_src_addr ON dormancy_disposed_sources(grin_address, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_dormancy_src_batch ON dormancy_disposed_sources(disposition_id)`,

    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      failed_login_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER NOT NULL DEFAULT 0,
      token_version INTEGER NOT NULL DEFAULT 0,
      totp_secret TEXT DEFAULT NULL,
      totp_enabled INTEGER NOT NULL DEFAULT 0,
      totp_pending_secret TEXT DEFAULT NULL,
      totp_last_counter INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_user_username ON users(username)`,

    // One-time backup recovery codes for admin 2FA (bcrypt-hashed, single-use). Shown to the
    // admin once at enrollment; let an admin who lost their authenticator still log in.
    `CREATE TABLE IF NOT EXISTS admin_recovery_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      code_hash TEXT NOT NULL,
      used_at INTEGER DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_recovery_user ON admin_recovery_codes(user_id, used_at)`,

    `CREATE TABLE IF NOT EXISTS admin_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id INTEGER REFERENCES users(id),
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      details TEXT,
      ip TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_audit_admin ON admin_audit_log(admin_id, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_target ON admin_audit_log(target_type, target_id, created_at DESC)`,

    `CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      level TEXT NOT NULL DEFAULT 'warning',
      message TEXT NOT NULL,
      data TEXT DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      occurrence_count INTEGER NOT NULL DEFAULT 1,
      triggered_at TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      resolved_at TEXT DEFAULT NULL,
      acknowledged_at TEXT DEFAULT NULL,
      acknowledged_by TEXT DEFAULT NULL,
      snoozed_until TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_alert_type ON alerts(type, status)`,
    `CREATE INDEX IF NOT EXISTS idx_alert_status ON alerts(status, triggered_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_alert_time ON alerts(triggered_at DESC)`,

    // Single-row (id=1) payout kill-switch. When frozen=1 the withdrawal scheduler skips all
    // outbound send paths. Set automatically by AlertMonitor on a critical money trip
    // (coverage shortfall / integrity drift / wallet drain) and manually from any admin
    // Payouts page. A missing row means "not frozen" (scheduler treats absence as unfrozen).
    `CREATE TABLE IF NOT EXISTS payout_control (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      frozen INTEGER NOT NULL DEFAULT 0,
      reason TEXT DEFAULT NULL,
      frozen_by TEXT DEFAULT NULL,
      frozen_at INTEGER DEFAULT NULL,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    // Single-row (id=1) stratum pause state (design §21.1), owned by lib/stratum-pause.js. NOT a
    // pool_config key on purpose: the section Save, the section restore and resetAll all write
    // pool_config wholesale, and none of them may ever flip intake. A missing row = accepting.
    // All times are unix seconds (UTC by construction). `until` is NOT NULL whenever paused=1 —
    // every pause auto-resumes. `reason` is admin-only and never published.
    // ⚠ scripts/lib/07_lib_pool_backup.sh (pbk_pause_stratum) repeats this DDL VERBATIM so a
    // restored pool.db boots paused — change one, change both.
    `CREATE TABLE IF NOT EXISTS stratum_control (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      paused INTEGER NOT NULL DEFAULT 0,
      source TEXT DEFAULT NULL,
      reason TEXT DEFAULT NULL,
      paused_by TEXT DEFAULT NULL,
      since INTEGER DEFAULT NULL,
      settled_at INTEGER DEFAULT NULL,
      until INTEGER DEFAULT NULL,
      planned_start INTEGER DEFAULT NULL,
      planned_end INTEGER DEFAULT NULL,
      planned_reason TEXT DEFAULT NULL,
      planned_by TEXT DEFAULT NULL,
      last_result TEXT DEFAULT NULL,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    // Wallet-identity anchor (single row, id=1). Stores the pool wallet's slatepack address at
    // derivation index 0 — deterministic from the seed, so a stable per-wallet fingerprint. The
    // AlertMonitor compares the live wallet's address against this; a mismatch means the wallet at
    // the owner API is not the one the pool adopted (accidental/malicious swap, or an unannounced
    // switch) → critical alert + auto-freeze. A planned switch re-adopts via the switch wizard.
    // Absence = never adopted; the first reachable money check adopts on first-use (TOFU).
    `CREATE TABLE IF NOT EXISTS wallet_identity (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      slatepack_address TEXT NOT NULL,
      adopted_at INTEGER NOT NULL DEFAULT (unixepoch()),
      adopted_by TEXT DEFAULT NULL
    )`,

    // Operator revenue address (single row, id=1): where "Withdraw operator revenue" sends the
    // pool_fee bucket. Its own table, not a pool_config key, because changing it is a money
    // event, not a setting: step-up, audit row, critical alert, and a 24 h hold (set_at) before
    // a withdrawal may go to the NEW address — a stolen admin session must not be able to repoint
    // and drain in one sitting. prev_address is kept only to name both ends in the alert/audit.
    `CREATE TABLE IF NOT EXISTS operator_revenue (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      address TEXT NOT NULL,
      set_at INTEGER NOT NULL DEFAULT (unixepoch()),
      set_by INTEGER DEFAULT NULL,
      prev_address TEXT DEFAULT NULL
    )`,

    `CREATE TABLE IF NOT EXISTS pool_config (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      section TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      value_type TEXT NOT NULL DEFAULT 'string',
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_by INTEGER REFERENCES users(id),
      UNIQUE(section, key)
    )`,

    `CREATE INDEX IF NOT EXISTS idx_pool_config_section ON pool_config(section)`,
    `CREATE INDEX IF NOT EXISTS idx_pool_config_updated ON pool_config(updated_at DESC)`,

    `CREATE TABLE IF NOT EXISTS pool_assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_type TEXT NOT NULL,
      filename TEXT NOT NULL UNIQUE,
      original_name TEXT,
      mime_type TEXT,
      size_bytes INTEGER,
      uploaded_by INTEGER REFERENCES users(id),
      uploaded_at INTEGER NOT NULL DEFAULT (unixepoch()),
      is_active INTEGER NOT NULL DEFAULT 1
    )`,

    `CREATE INDEX IF NOT EXISTS idx_pool_assets_type ON pool_assets(asset_type, is_active)`,
    `CREATE INDEX IF NOT EXISTS idx_pool_assets_uploaded ON pool_assets(uploaded_at DESC)`,

    // ─── Incentives (Script 07 incentive features) ────────────────────────────
    // Per-address incentive state. Identity-ready (address-keyed) but register-free —
    // there is no account, the grin_address IS the identity.
    // The donor_* columns (design §16.3) held v1's donor name (captured from a
    // `<name>-donateN` login) and its censor state. UNREAD (design §18: donor
    // names are pre-moderated donor_requests rows) and kept only because dropping a
    // column is a later cleanup. donation_percent is dead too (§18.2). migrateMinerIncentives()
    // still adds them to older DBs so both schemas stay identical.
    `CREATE TABLE IF NOT EXISTS miner_incentives (
      grin_address TEXT PRIMARY KEY REFERENCES miner_accounts(grin_address),
      join_bonus_paid INTEGER NOT NULL DEFAULT 0,
      donation_percent REAL NOT NULL DEFAULT 0,
      streak_days INTEGER NOT NULL DEFAULT 0,
      last_active_day INTEGER DEFAULT NULL,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
      donor_name TEXT DEFAULT NULL,
      donor_name_set_at INTEGER DEFAULT NULL,
      donor_censor TEXT DEFAULT NULL,
      donor_censor_word TEXT DEFAULT NULL,
      donor_censor_at INTEGER DEFAULT NULL,
      donor_censor_by INTEGER DEFAULT NULL
    )`,

    // Block-finder jackpots that fell due at maturity while the prize pool could not cover them
    // (IncentivesManager.payBlockFinderJackpot). Keyed by block id, so recording is idempotent per
    // block and an orphan drops exactly its own row; amount is the jackpot in force at maturity.
    // payPendingJackpots pays them oldest first and deletes each row in the same transaction.
    // Not a liability in reconciliation: the GRIN stays in the prize_pool balance until paid.
    `CREATE TABLE IF NOT EXISTS jackpot_pending (
      block_id INTEGER PRIMARY KEY,
      block_height INTEGER NOT NULL,
      grin_address TEXT NOT NULL,
      amount REAL NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    // ─── Donor profiles (design §18.4, §18.12) — name + banner + link ────────────────────
    // A request LOG, not columns: every submission is a row and every decision a status change,
    // so history and audit come free. The two PARTIAL unique indexes are the "one pending + one
    // approved per (address, kind)" rule as a database fact — lib/donor-profiles.js relies on
    // them and turns a constraint hit into a clean 409. `image` holds a banner's bytes while it
    // is PENDING only (never web-reachable, backed up with pool.db) and is NULLed by every
    // decision; an approved banner lives on disk as uploads/donors/<file>. `url` is a link's
    // normalised URL (kind 'link' only). `reason` is shown to the donor on their own account
    // page. The v1 donor_* columns above are left alone. ⚠ One DDL for a fresh install AND the
    // table rebuild (migrateDonorRequests) — the two must store byte-identical schema text.
    DONOR_REQUESTS_DDL,
    ...DONOR_REQUESTS_INDEXES,

    // Addresses the operator has barred from SUBMITTING (§18.6). Blocking also withdraws the
    // address's pending requests; it does not touch a live name/banner (that is a separate remove).
    `CREATE TABLE IF NOT EXISTS donor_blocks (
      grin_address TEXT PRIMARY KEY REFERENCES miner_accounts(grin_address),
      blocked_at INTEGER NOT NULL DEFAULT (unixepoch()),
      blocked_by INTEGER REFERENCES users(id),
      reason TEXT
    )`,

    // Banned donor NAMES (script07_design_games.md §19.17.6): keyed on the name rule's matching form
    // (lib/name-rule.js matchForm — lower-case, separators out, leet folded), so one ban covers
    // every spelling. `name` is the spelling the admin typed, for the list. The pool's own table
    // rather than one banned-names table with a scope column: game nicknames are banned in the
    // games' database (D5), so the pool has exactly one name namespace.
    `CREATE TABLE IF NOT EXISTS banned_donor_names (
      norm      TEXT PRIMARY KEY,
      name      TEXT NOT NULL,
      banned_at INTEGER NOT NULL DEFAULT (unixepoch()),
      banned_by INTEGER REFERENCES users(id),
      reason    TEXT
    )`,

    // One row per lottery draw. seed_height/seed_hash name the block the winners come from. Anyone
    // can look that block up, but entry lists are not published, so outsiders cannot recompute a draw.
    `CREATE TABLE IF NOT EXISTS lottery_draws (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draw_type TEXT NOT NULL,
      event_name TEXT DEFAULT NULL,
      period_start INTEGER NOT NULL,
      period_end INTEGER NOT NULL,
      seed_height INTEGER DEFAULT NULL,
      seed_hash TEXT DEFAULT NULL,
      pot_a_amount REAL NOT NULL DEFAULT 0,
      pot_b_amount REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      campaign_id INTEGER DEFAULT NULL,
      drawn_at INTEGER DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      -- Daily giveaway only: the limits frozen at commit, so a settings change cannot alter a
      -- draw that already named its seed block.
      rules_json TEXT DEFAULT NULL
    )`,

    // The money guard behind "one giveaway per day": the database refuses a second scheduled draw
    // for a day, whatever the scheduler does. An admin Run-now has a non-midnight period_start.
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_lottery_daily_once ON lottery_draws(period_start) WHERE draw_type = 'daily'`,

    `CREATE INDEX IF NOT EXISTS idx_lottery_draws_time ON lottery_draws(created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_lottery_draws_status ON lottery_draws(status)`,

    `CREATE TABLE IF NOT EXISTS lottery_winners (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      draw_id INTEGER NOT NULL REFERENCES lottery_draws(id),
      grin_address TEXT NOT NULL,
      pot TEXT NOT NULL,
      ticket_count INTEGER NOT NULL DEFAULT 0,
      amount REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_lottery_winners_draw ON lottery_winners(draw_id)`,
    `CREATE INDEX IF NOT EXISTS idx_lottery_winners_address ON lottery_winners(grin_address, created_at DESC)`,
    // Newest-first pages of the fortune-board history (lib/incentives-public.js), so a page reads
    // about a page of winners instead of sorting them all.
    `CREATE INDEX IF NOT EXISTS idx_lottery_winners_time ON lottery_winners(created_at)`,

    // Frozen entry set for a committed draw — written at COMMIT time, before the seed block
    // exists. Two jobs (script07_security_audit_archive.md §I8):
    //   1. the ticket allocation can no longer move between commit and reveal, so nobody can
    //      influence the outcome once the seed is pending;
    //   2. a winner is recomputable from (seed_hash, draw_id, these rows in grin_address ASC
    //      order), which the live hashrate_history never allowed. The rows are not published,
    //      because they are per-address work, so this check is the pool's own.
    // Ordering is by grin_address ASC everywhere it is read; pickWeighted walks the array in
    // order, so a different order would give a different winner from identical inputs.
    `CREATE TABLE IF NOT EXISTS lottery_entries (
      draw_id INTEGER NOT NULL REFERENCES lottery_draws(id),
      grin_address TEXT NOT NULL,
      tickets_a INTEGER NOT NULL DEFAULT 0,
      tickets_b INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (draw_id, grin_address)
    )`,


    // Contest campaigns — operator-defined draws with an explicit date-range window and optional
    // per-campaign rule overrides (pot split, min active days, whale cap). A campaign runs one
    // lottery draw at/after ends_at (via the scheduler or a manual "run now"); the resulting
    // lottery_draws row is linked back via draw_id. NULL override columns inherit the global
    // lottery_* settings. Eligibility/scoring uses hashrate_history (retained
    // database.hashrate_keep_days, default 100d), so a multi-day/week window counts real
    // sustained activity — see lib/lottery.js.
    `CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT DEFAULT NULL,
      -- scheduled | drawing | drawn | paid | empty | cancelled
      -- 'drawing' = the draw is COMMITTED to a future seed block but not yet revealed; the
      -- final status + seed_hash land when LotteryManager.resolveDraw() reaches that height.
      status TEXT NOT NULL DEFAULT 'scheduled',
      starts_at INTEGER NOT NULL,
      ends_at INTEGER NOT NULL,                    -- draw fires at/after this time
      recurring TEXT NOT NULL DEFAULT 'none',      -- none | weekly | yearly
      pot_grin REAL NOT NULL DEFAULT 0,            -- fixed pot; 0 = use pot_fraction_percent of the bucket
      pot_fraction_percent REAL DEFAULT NULL,      -- override; NULL = global lottery_pot_fraction_percent
      weighted_percent REAL DEFAULT NULL,          -- Pot A split; NULL = global
      equal_chance_percent REAL DEFAULT NULL,      -- Pot B split; NULL = global
      min_active_days INTEGER DEFAULT NULL,        -- small-miner / anti-sybil gate; NULL = global
      max_ticket_share_percent REAL DEFAULT NULL,  -- whale cap on Pot A tickets; NULL/0 = off
      draw_id INTEGER DEFAULT NULL REFERENCES lottery_draws(id),
      seed_height INTEGER DEFAULT NULL,
      seed_hash TEXT DEFAULT NULL,
      drawn_at INTEGER DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns(status, ends_at)`,

    // ─── Multi-region — operator-declared regional endpoints (Model C) ───
    // One row per region/gateway the pool advertises. `region` matches the tag the central
    // stratum-server stamps on shares (from the per-region listener), so /api/pool/stats/regions
    // can left-join live share aggregates onto these labels. Purely descriptive: the real region
    // wiring is the WireGuard peer + per-region port set up by Script 07 (W) Multi-region).
    `CREATE TABLE IF NOT EXISTS pool_locations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      region TEXT NOT NULL UNIQUE,
      label TEXT DEFAULT NULL,
      country TEXT DEFAULT NULL,
      country_code TEXT DEFAULT NULL,
      api_url TEXT DEFAULT NULL,
      stratum_url TEXT DEFAULT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      lat REAL DEFAULT NULL,
      lng REAL DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,
    // lat/lng: OPERATOR-DECLARED position of the gateway box for the public network map
    // (both set, or both NULL). Typed in by the operator in admin → Regions, never resolved
    // from an IP — a gateway is the pool's own published server (its stratum hostname is on
    // the connect grid), so its city is public already. NULL → the map falls back to the
    // country centroid, which put "Los Angeles" and "New York" 140 km apart in Kansas.

    `CREATE INDEX IF NOT EXISTS idx_pool_locations_active ON pool_locations(is_active)`,

    // ─── Network-map geo layers (COUNTRY-ONLY; feeds /api/pool/topology + /api/network/peers) ──
    // Privacy contract (lib/geoip.js): a miner's transient real IP is resolved to a COUNTRY
    // CODE at its first accepted share and ONLY the country is kept here — never the IP, never
    // a city, never coordinates. The map draws a miner country as the FILLED COUNTRY, with the
    // marker on that country's exact centroid (geoip.countryCentroid) — positions are not
    // scattered/randomized, because the country is published beside them and a jittered point
    // could only land in the wrong one. One row per address; upserted (throttled) so a miner's
    // country stays current without history.
    `CREATE TABLE IF NOT EXISTS miner_geo (
      grin_address TEXT PRIMARY KEY,
      country_code TEXT DEFAULT NULL,
      country      TEXT DEFAULT NULL,
      first_seen   INTEGER NOT NULL DEFAULT (unixepoch()),
      last_seen    INTEGER NOT NULL DEFAULT (unixepoch())
    )`,
    `CREATE INDEX IF NOT EXISTS idx_miner_geo_cc ON miner_geo(country_code)`,

    // Rolling 30-day view of Grin P2P peers seen by THIS pool's node, aggregated to country.
    // peer_key is a truncated UNSALTED sha256(net|ip) — a stable dedup handle so the same peer
    // isn't double counted across snapshots. The raw IP is not stored, but be honest about what
    // that buys: an unsalted digest of an IPv4 is reversible by brute force (2^32), so this is
    // deduplication, NOT anonymisation. That is fine here — Grin P2P addresses are public by
    // construction and these are peers our own node already connected to. Salting would break
    // cross-snapshot dedup, which is the entire point of the column. See security audit §G2.
    // net = 'main' | 'test' (this node's network).
    // Populated by the peer-snapshot collector in index.js; read by /api/network/peers.
    `CREATE TABLE IF NOT EXISTS network_peers (
      peer_key     TEXT PRIMARY KEY,
      country_code TEXT DEFAULT NULL,
      country      TEXT DEFAULT NULL,
      net          TEXT NOT NULL DEFAULT 'main',
      first_seen   INTEGER NOT NULL DEFAULT (unixepoch()),
      last_seen    INTEGER NOT NULL DEFAULT (unixepoch())
    )`,
    `CREATE INDEX IF NOT EXISTS idx_network_peers_seen ON network_peers(last_seen)`,
    `CREATE INDEX IF NOT EXISTS idx_network_peers_cc ON network_peers(country_code, net)`,

    // ─── Ads (operator-managed promotions shown on public pages) ──────────────
    // Two kinds: a self-hosted `banner` (image_url + link_url) or a native `text` ad (headline +
    // body_text + cta_label). A legacy `code` row (html_code) may still exist but is never served
    // or edited — script07_design_games.md §19.17 D22. Each is bound to a named
    // placement (header | sidebar | in-content | footer) with an optional active window + weight.
    `CREATE TABLE IF NOT EXISTS ads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      placement TEXT NOT NULL,
      ad_type TEXT NOT NULL DEFAULT 'banner',
      image_url TEXT DEFAULT NULL,
      link_url TEXT DEFAULT NULL,
      alt_text TEXT DEFAULT NULL,
      html_code TEXT DEFAULT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      weight INTEGER NOT NULL DEFAULT 0,
      start_at INTEGER DEFAULT NULL,
      end_at INTEGER DEFAULT NULL,
      impressions INTEGER NOT NULL DEFAULT 0,
      clicks INTEGER NOT NULL DEFAULT 0,
      notes TEXT DEFAULT NULL,
      headline TEXT DEFAULT NULL,
      body_text TEXT DEFAULT NULL,
      cta_label TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_ads_placement ON ads(placement, is_active, weight DESC)`,

    // ─── Content pages (dynamic CMS) ───────────────────────────────────────────────
    // Operator-authored standalone pages (About / Terms / a custom Rules page, …),
    // served at /page.html?p=<slug>. Unlimited pages; nav_location decides where it's
    // auto-linked (footer | header | none). HTML is operator-trusted (rendered as-is).
    `CREATE TABLE IF NOT EXISTS pages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      html TEXT NOT NULL DEFAULT '',
      is_published INTEGER NOT NULL DEFAULT 1,
      nav_location TEXT NOT NULL DEFAULT 'footer',
      sort_order INTEGER NOT NULL DEFAULT 0,
      seo_title TEXT DEFAULT NULL,
      seo_desc TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_pages_published ON pages(is_published, nav_location, sort_order)`,

    // ─── Blog posts (dated, chronological — the WordPress-style "Posts" content type) ──
    // Distinct from pages: posts have a publish date, appear in a reverse-chronological
    // feed (/blog), have a clean permalink (/blog/<slug>) and a draft|published status.
    `CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      body_html TEXT NOT NULL DEFAULT '',
      excerpt TEXT DEFAULT NULL,
      cover_image TEXT DEFAULT NULL,
      tags TEXT DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      published_at INTEGER DEFAULT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    )`,

    `CREATE INDEX IF NOT EXISTS idx_posts_published ON posts(status, published_at DESC)`,

    // ─── Node availability (design §20; lib/node-availability.js) ──────────────
    // Two observers of the same node, kept side by side and NEVER merged into one row:
    // source 'pool' = the pool's own 30 s probe, source 'recorder' = lines ingested from the
    // node box's event recorder (/opt/grin/node-events/<net>/ledger.jsonl). Only state 'down'
    // counts against an uptime %. `detail` is built from tags and our own words, never from an
    // error message, ≤ 300 chars, IPs masked. recorder_event_id is the recorder's line id: the
    // UNIQUE key is what makes a re-read or a post-truncation replay a no-op (several pool rows
    // share NULL, which SQLite's UNIQUE allows). Pruned after 2 years by lib/retention.js.
    `CREATE TABLE IF NOT EXISTS node_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      network TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('pool', 'recorder')),
      started_at INTEGER NOT NULL,
      ended_at INTEGER DEFAULT NULL,
      duration_s INTEGER DEFAULT NULL,
      state TEXT NOT NULL,
      class TEXT DEFAULT NULL,
      origin TEXT DEFAULT NULL CHECK (origin IS NULL OR origin IN ('transport', 'node_reply', 'auth')),
      detail TEXT DEFAULT NULL,
      recorder_event_id TEXT DEFAULT NULL UNIQUE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_node_events_net_start ON node_events(network, started_at)`,

    // Small per-network key/value state for the same module: the ledger read cursor
    // (rec_inode, rec_offset, rec_last_ts) and the pool probe's first-probe / heartbeat stamps.
    // Its own table rather than pool_config, so the admin settings loader never meets these keys.
    `CREATE TABLE IF NOT EXISTS node_availability_meta (
      network TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT,
      PRIMARY KEY (network, key)
    )`
  ];

  const transaction = db.transaction(() => {
    for (const stmt of statements) {
      db.exec(stmt);
    }
  });

  transaction();

  // Additive column migrations run after the tables exist.
  migrateUsers();
  migrateShares();
  migrateMinerAccounts();
  migrateBlocks();
  migrateWithdrawals();
  migrateLotteryDraws();
  migratePoolMetricsHourly();
  migrateShareCreditUnit(); // after migrateShares/migrateBlocks: it touches columns they add
  migrateLocations();
  migrateMinerIncentives();
  migrateDonorRequests();
  migrateAds();
  migratePagesFromConfig();
  seedShippedPages();   // must follow the legacy migration: same table, own markers
  // The default grinium regional endpoints are seeded once (see seedDefaultRegions,
  // called from index.js with the configured stratum port). The pool server also
  // self-registers its own region via ensureLocalRegion(); extra zones come from
  // regional gateways the operator declares in admin → Regions.
}

// Additive, non-destructive: add the country grouping columns (and the optional
// operator-declared map position) to an existing pool_locations table (older
// DBs predate them). Lets the public connect grid group regional cards under country
// headings + show a flag, and the network map pin a gateway on its real city.
function migrateLocations() {
  try {
    const cols = db.prepare("PRAGMA table_info(pool_locations)").all();
    if (cols.length === 0) return; // fresh DB: CREATE TABLE above has the columns
    const have = new Set(cols.map(c => c.name));
    const additions = {
      country: 'TEXT DEFAULT NULL',
      country_code: 'TEXT DEFAULT NULL',
      lat: 'REAL DEFAULT NULL',
      lng: 'REAL DEFAULT NULL'
    };
    for (const [name, def] of Object.entries(additions)) {
      if (!have.has(name)) {
        db.exec(`ALTER TABLE pool_locations ADD COLUMN ${name} ${def}`);
        console.warn(`[db] pool_locations: added missing column ${name}`);
      }
    }
  } catch (e) {
    console.error(`[db] pool_locations migration check failed: ${e.message}`);
  }
}

// Additive, non-destructive: add the donor-name columns (design §16.3) to an
// existing miner_incentives table (older DBs predate them). All six default to NULL, which
// is the "no name, no censor" state — so every existing donor row reads as a plain donateN
// donor (masked address on the wall). Nothing writes or reads them (design §18: names are
// pre-moderated donor_requests rows); they stay in the schema until a later cleanup drops them.
function migrateMinerIncentives() {
  try {
    const cols = db.prepare("PRAGMA table_info(miner_incentives)").all();
    if (cols.length === 0) return; // fresh DB: CREATE TABLE above has the columns
    const have = new Set(cols.map(c => c.name));
    const additions = {
      donor_name: 'TEXT DEFAULT NULL',
      donor_name_set_at: 'INTEGER DEFAULT NULL',
      donor_censor: 'TEXT DEFAULT NULL',
      donor_censor_word: 'TEXT DEFAULT NULL',
      donor_censor_at: 'INTEGER DEFAULT NULL',
      donor_censor_by: 'INTEGER DEFAULT NULL'
    };
    for (const [name, def] of Object.entries(additions)) {
      if (!have.has(name)) {
        db.exec(`ALTER TABLE miner_incentives ADD COLUMN ${name} ${def}`);
        console.warn(`[db] miner_incentives: added missing column ${name}`);
      }
    }
  } catch (e) {
    console.error(`[db] miner_incentives migration check failed: ${e.message}`);
  }
}

// donor_requests (design §18.4, §18.12). createSchema() and migrateDonorRequests() both run
// THIS text, so a fresh install and a rebuilt table store the same sqlite_master.sql
// (scripts/test-donor-link.js compares them).
const DONOR_REQUESTS_DDL = `CREATE TABLE IF NOT EXISTS donor_requests (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      grin_address TEXT NOT NULL REFERENCES miner_accounts(grin_address),
      kind         TEXT NOT NULL CHECK (kind IN ('name','banner','link')),
      status       TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','replaced','withdrawn','removed')),
      name         TEXT,
      image        BLOB,
      file         TEXT,
      mime TEXT, width INTEGER, height INTEGER, bytes INTEGER, sha256 TEXT,
      submitted_at INTEGER NOT NULL DEFAULT (unixepoch()),
      decided_at   INTEGER, decided_by INTEGER REFERENCES users(id),
      reason       TEXT,
      url          TEXT
    )`;
const DONOR_REQUESTS_INDEXES = [
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_donor_req_pending  ON donor_requests(grin_address, kind) WHERE status = 'pending'`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_donor_req_approved ON donor_requests(grin_address, kind) WHERE status = 'approved'`,
  `CREATE INDEX        IF NOT EXISTS idx_donor_req_status  ON donor_requests(status, submitted_at)`,
];
// Every column, copied as it is (`url` is NULL on a row that predates links).
const DONOR_REQUESTS_COPY_COLS = 'id, grin_address, kind, status, name, image, file, mime, width, height, bytes, sha256, submitted_at, decided_at, decided_by, reason, url';

// Rebuild donor_requests once when its kind CHECK predates 'link' or it has no `url` column
// (design §18.12). SQLite cannot ALTER a CHECK constraint, so the table is rebuilt in ONE
// transaction: a failure anywhere rolls back to the old table, which by then already carries
// `url`. A no-op when the CHECK admits 'link' and the column exists.
//
// ⚠ The OLD table is renamed away and the real one created from DONOR_REQUESTS_DDL — never
// "create _new, then rename it": a RENAME rewrites the stored SQL to a quoted name
// (CREATE TABLE "donor_requests" …), which would differ from a fresh install's text.
// ⚠ Every `id` is copied as it is (audit rows cite request ids), and sqlite_sequence is carried
// over, so AUTOINCREMENT never hands out an id the old table already used.
// ⚠ A RENAME carries the old indexes with it under their own names, so they can only be
// recreated after the old table is dropped. Any index or trigger on the table beyond the
// canonical three is recreated too, from the SQL captured before the rename.
// ⚠ The RENAME also rewrites every VIEW, and every trigger on ANOTHER table, that names
// donor_requests to point at donor_requests_old (SQLite ≥ 3.26) — which is then dropped. None
// exists today; adding one means recreating it here after the rebuild.
function migrateDonorRequests() {
  try {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'donor_requests'").get();
    if (!row || !row.sql) return;
    const check = /CHECK\s*\(\s*kind\s+IN\s*\(([^)]*)\)\s*\)/i.exec(row.sql);
    if (!check) {
      console.error('[db] donor_requests: no kind CHECK found in the stored schema — not rebuilding');
      return;
    }
    // The `url` column goes on FIRST, as its own statement outside the rebuild: every donor read
    // names it, so a rebuild that then fails must still leave a table they can use (the old
    // CHECK alone refuses a link row → `links_unavailable`). A missing column also forces the
    // rebuild below, so the stored text ends up the canonical DDL either way.
    const hasUrl = db.prepare('PRAGMA table_info(donor_requests)').all().some((c) => c.name === 'url');
    if (!hasUrl) db.exec('ALTER TABLE donor_requests ADD COLUMN url TEXT');
    if (hasUrl && /'link'/.test(check[1])) return;

    const total = db.prepare('SELECT COUNT(*) AS c FROM donor_requests').get().c;
    console.warn(`[db] donor_requests: schema predates 'link'; rebuilding the table (design §18.12). ${total} row(s).`);
    const extras = db.prepare(`
      SELECT sql FROM sqlite_master
      WHERE tbl_name = 'donor_requests' AND type IN ('index', 'trigger') AND sql IS NOT NULL
    `).all().map((r) => r.sql);
    const seqRow = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'donor_requests'").get();
    const oldSeq = seqRow ? Number(seqRow.seq) : 0;

    // PRAGMA foreign_keys is a no-op inside a transaction, so it is toggled outside one.
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec('ALTER TABLE donor_requests RENAME TO donor_requests_old');
        db.exec(DONOR_REQUESTS_DDL);
        db.exec(`INSERT INTO donor_requests (${DONOR_REQUESTS_COPY_COLS}) SELECT ${DONOR_REQUESTS_COPY_COLS} FROM donor_requests_old`);
        const copied = db.prepare('SELECT COUNT(*) AS c FROM donor_requests').get().c;
        if (copied !== total) throw new Error(`copied ${copied} of ${total} rows`);
        db.exec('DROP TABLE donor_requests_old');
        // The canonical three first, so a same-named old variant can never stand in for one.
        for (const sql of DONOR_REQUESTS_INDEXES) db.exec(sql);
        for (const sql of extras) {
          const m = /^CREATE\s+(UNIQUE\s+)?(INDEX|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?/i.exec(sql);
          if (m) db.exec(sql.replace(m[0], `CREATE ${m[1] || ''}${m[2].toUpperCase()} IF NOT EXISTS `));
        }
        const cur = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'donor_requests'").get();
        if (!cur && oldSeq > 0) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('donor_requests', ?)").run(oldSeq);
        else if (cur && Number(cur.seq) < oldSeq) db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'donor_requests'").run(oldSeq);
      })();
      const bad = db.pragma('foreign_key_check');
      if (Array.isArray(bad) && bad.length > 0) {
        console.error(`[db] donor_requests: ${bad.length} foreign-key violation(s) after the rebuild`);
      }
      console.warn(`[db] donor_requests rebuilt: kind admits 'link', url column present (${total} row(s) kept)`);
    } finally {
      db.pragma('foreign_keys = ON');
    }
  } catch (e) {
    // The transaction rolled back, so the old table stands with its `url` column: names,
    // banners and the wall keep working, and a link submit is refused before the proofs with
    // `links_unavailable` (linksSupported reads the CHECK). Retried at the next start.
    console.error(`[db] donor_requests rebuild failed — retried at the next start: ${e.message}`);
  }
}

// One-time seed of the dynamic `pages` table from the legacy fixed `pool_config`
// 'pages' section (about/terms/privacy/faq/impressum). Runs exactly once, guarded by a
// persistent marker (see below), so it never clobbers operator edits made through the new
// CMS — and never re-seeds even if the operator later deletes every page. Pages with empty
// HTML in the old config are seeded as unpublished drafts (slug preserved) so the operator
// can fill them in later rather than losing the slot.
function migratePagesFromConfig() {
  try {
    // One-time marker so this NEVER re-runs — not even if the operator later deletes every
    // page (a bare "table is empty" guard would wrongly re-seed the legacy drafts on the
    // next restart). The marker lives in pool_config under a private section.
    const marker = db.prepare(
      "SELECT value FROM pool_config WHERE section = '_migrations' AND key = 'pages_seeded'"
    ).get();
    if (marker) return;
    const stamp = db.prepare(`
      INSERT INTO pool_config (section, key, value, value_type)
      VALUES ('_migrations', 'pages_seeded', '1', 'string')
      ON CONFLICT(section, key) DO NOTHING
    `);
    const titles = {
      about: 'About', terms: 'Terms of Service', privacy: 'Privacy Policy',
      faq: 'FAQ', impressum: 'Impressum',
    };
    const rows = db.prepare(
      "SELECT key, value FROM pool_config WHERE section = 'pages'"
    ).all();
    const byKey = {};
    for (const r of rows) byKey[r.key] = r.value;
    // Fall back to the shipped GRINIUM defaults (about/terms/privacy/faq) when the operator
    // never saved a 'pages' config row, so a fresh install gets real, published pages.
    // Required lazily to avoid a load-order cycle at module top.
    const defaultPages = (require('./pool-settings').defaults || {}).pages || {};
    const insert = db.prepare(`
      INSERT OR IGNORE INTO pages (slug, title, html, is_published, nav_location, sort_order)
      VALUES (?, ?, ?, ?, 'footer', ?)
    `);
    let order = 0;
    const tx = db.transaction(() => {
      for (const slug of Object.keys(titles)) {
        const html = (byKey[slug] || defaultPages[slug] || '').trim();
        // INSERT OR IGNORE: if the operator somehow already created one of these slugs,
        // keep theirs. The marker still records that the seed ran. Non-empty pages are
        // published immediately (footer-linked); empty ones (e.g. impressum) stay drafts.
        insert.run(slug, titles[slug], html, html ? 1 : 0, order++);
      }
      stamp.run();   // commit the seeds + the "done" marker atomically
    });
    tx();
  } catch (e) {
    console.error(`[db] migratePagesFromConfig failed: ${e.message}`);
  }
}

// Pages shipped AFTER the legacy migration above. That function walks a fixed list of five
// slugs and its marker stops it running twice, so a page added to the shipped defaults
// later would never reach a pool that is already installed. Each addition therefore gets
// its OWN generation marker here — the same versioned-seed pattern as the ad creatives in
// lib/ads.js: seeded exactly once, so a page the operator deletes stays deleted and a page
// they edit is never overwritten. To ship another page: add its default HTML to
// pool-settings.js defaults.pages, then append one entry below with a NEW marker.
function seedShippedPages() {
  const ADDITIONS = [
    {
      marker: 'pages_seeded_start_mining',
      slug: 'start-mining',
      title: 'Start Mining',
      // Ahead of About (sort_order 0) in the footer: it is the page a first-time visitor
      // needs, and listEnabled() orders by sort_order before title.
      sort_order: -1,
      seo_title: 'Start Mining Grin — a step-by-step guide for beginners',
      seo_desc: 'Point a Grin ASIC at the pool in about ten minutes: get a grin1 address, '
        + 'set the three miner settings, and understand PPLNS, 1,440-block maturity and how '
        + 'payouts arrive. No account, no KYC.',
    },
  ];
  try {
    const defaultPages = (require('./pool-settings').defaults || {}).pages || {};
    const getMarker = db.prepare(
      "SELECT value FROM pool_config WHERE section = '_migrations' AND key = ?"
    );
    const setMarker = db.prepare(`
      INSERT INTO pool_config (section, key, value, value_type)
      VALUES ('_migrations', ?, '1', 'string')
      ON CONFLICT(section, key) DO NOTHING
    `);
    // INSERT OR IGNORE on the slug: if the operator already made a page with this slug,
    // theirs wins and the marker still records that this generation is done.
    const insert = db.prepare(`
      INSERT OR IGNORE INTO pages
        (slug, title, html, is_published, nav_location, sort_order, seo_title, seo_desc)
      VALUES (?, ?, ?, 1, 'footer', ?, ?, ?)
    `);
    for (const p of ADDITIONS) {
      if (getMarker.get(p.marker)) continue;
      const html = String(defaultPages[p.slug] || '').trim();
      // No shipped body = nothing worth seeding. Leave the marker UNSET so a later release
      // that actually fills the default in still gets its chance.
      if (!html) continue;
      db.transaction(() => {
        insert.run(p.slug, p.title, html, p.sort_order || 0,
          p.seo_title || null, p.seo_desc || null);
        setMarker.run(p.marker);
      })();
    }
    // A shipped page whose DEFAULT text changed. `previous` rebuilds the text the last release
    // shipped from the current default; a stored page still byte-identical to it was never
    // edited, so it takes the new default. An edited page is never touched — the operator is told
    // instead. Each update gets its own marker, set whatever the outcome.
    const UPDATES = [
      {
        // design §18.12: the Terms clause and the Privacy note that cover donor links.
        marker: 'pages_updated_terms_external_links',
        slug: 'terms',
        previous: (cur) => cur.replace(/<h2>10\. External links and user content<\/h2>\n<p>[^\n]*<\/p>\n\n/, '')
          .replace('<h2>11. Contact</h2>', '<h2>10. Contact</h2>'),
        what: 'section 10 "External links and user content"',
      },
      {
        marker: 'pages_updated_privacy_external_links',
        slug: 'privacy',
        previous: (cur) => cur.replace(/<p><strong>External links\.<\/strong>[^\n]*<\/p>\n/, ''),
        what: 'the "External links" paragraph under Third parties',
      },
    ];
    const getPage = db.prepare('SELECT html FROM pages WHERE slug = ?');
    const updatePage = db.prepare('UPDATE pages SET html = ?, updated_at = unixepoch() WHERE slug = ? AND html = ?');
    for (const u of UPDATES) {
      if (getMarker.get(u.marker)) continue;
      const cur = String(defaultPages[u.slug] || '');
      const prev = u.previous(cur);
      // The default does not carry the change (prev === cur): nothing to ship yet, marker unset.
      if (!cur.trim() || prev === cur) continue;
      db.transaction(() => {
        const row = getPage.get(u.slug);
        if (row && row.html === prev.trim()) {
          updatePage.run(cur.trim(), u.slug, prev.trim());
          console.warn(`[db] page "${u.slug}": the shipped default gained ${u.what} — updated (the page was never edited)`);
        } else if (row && row.html !== cur.trim()) {
          console.warn(`[db] page "${u.slug}" was edited, so it was NOT updated: the shipped default gained ${u.what}. Add it by hand in Admin → Pages if you want it.`);
        }
        setMarker.run(u.marker);
      })();
    }
  } catch (e) {
    console.error(`[db] seedShippedPages failed: ${e.message}`);
  }
}

// One-time seed of the default grinium regional endpoints, grouped by country so the
// public connect grid can show "Point your miner at your nearest region" cards under
// country headings. Runs exactly once, guarded by a persistent marker (like
// migratePagesFromConfig), so it never re-seeds even after the operator deletes/edits
// rows in admin → Regions. INSERT OR IGNORE keeps any operator row that already owns a
// region tag. `stratumPort` is the configured public stratum port (default 3333).
// Rows land INACTIVE — nothing public shows a region until the operator enables it (see the
// is_active note at the insert below).
//
// `poolDomain` is the pool's own public hostname (config.subdomain). These are GRINIUM's
// real regional endpoints, so they're seeded ONLY for the actual grinium.com deployment —
// a fork running its own domain must never advertise grinium.com hosts (its miners would
// connect to the wrong pool). Forks get a clean slate and rely on ensureLocalRegion()
// (their own domain as region 1) + admin → Regions to declare more. No marker is stamped
// on the skip path, so once a grinium domain is configured the seed still runs on restart.
// `localRegion` (config.region) is EXCLUDED from the seed. This box's own region is not a plan
// — it is running, right here — and it is registered active by ensureLocalRegion() a moment
// later, from the location the operator gave in 2) Configure. Without this exclusion a grinium
// box whose region tag matches a seed tag (e.g. 'sgn') got an INACTIVE row created here first,
// and ensureLocalRegion only backfills empty columns — it deliberately never re-activates a row,
// so as not to override an operator who switched a region off — leaving the pool's own region
// unpublished: no connect card, no gateway on the map. The exclusion only sees the CURRENT tag:
// a hub that moves to a new tag inherits a DB where that tag was seeded inactive while the old
// one was local — ensureLocalRegion() handles that case (the local-region change rule).
// The default grinium regional endpoints (see seedDefaultRegions). city = label;
// country/country_code drive grouping + flag on the dashboard; lat/lng pin the network-map
// marker on the city. Without a pin a gateway sits on its COUNTRY centroid (+ a ≤1.6° de-stack
// ring), which put Los Angeles and New York 140 km apart in Kansas and Toronto on Hudson Bay.
const SEED_REGIONS = [
  { v: 1, region: 'nyc', label: 'New York',    country: 'United States',  cc: 'US', host: 'nyc.grinium.com', lat: 40.7128, lng: -74.006 },
  { v: 1, region: 'lax', label: 'Los Angeles', country: 'United States',  cc: 'US', host: 'lax.grinium.com', lat: 34.0522, lng: -118.2437 },
  { v: 1, region: 'yyz', label: 'Toronto',     country: 'Canada',         cc: 'CA', host: 'yyz.grinium.com', lat: 43.6532, lng: -79.3832 },
  { v: 1, region: 'ams', label: 'Amsterdam',   country: 'Netherlands',    cc: 'NL', host: 'ams.grinium.com', lat: 52.3676, lng: 4.9041 },
  { v: 2, region: 'sgn', label: 'Saigon',      country: 'Vietnam',        cc: 'VN', host: 'sgn.grinium.com', lat: 10.8231, lng: 106.6297 },
  { v: 3, region: 'hkg', label: 'Hong Kong',   country: 'Hong Kong',      cc: 'HK', host: 'hkg.grinium.com', lat: 22.3193, lng: 114.1694 },
  { v: 3, region: 'sin', label: 'Singapore',   country: 'Singapore',      cc: 'SG', host: 'sin.grinium.com', lat: 1.3521, lng: 103.8198 },
  // cqf = Calais–Dunkerque, the IATA code of the airport nearest OVH Gravelines (~15 km) — not `gra`/`lil`.
  { v: 3, region: 'cqf', label: 'Gravelines',  country: 'France',         cc: 'FR', host: 'cqf.grinium.com', lat: 50.9864, lng: 2.1283 }
];

function seedDefaultRegions(stratumPort, poolDomain, localRegion) {
  try {
    const dom = String(poolDomain || '').toLowerCase();
    if (!(dom === 'grinium.com' || dom.endsWith('.grinium.com'))) return;
    // Versioned seed: v1 nyc/lax/yyz/ams; v2 adds sgn (Saigon); v3 adds hkg/sin/cqf. A 'han'
    // (Hanoi) row once shipped in v1 and is no longer seeded — already-seeded installs keep any
    // han row until the operator removes it via the admin Regions page (the seed never
    // retroactively deletes).
    // The marker value stores the applied version — the legacy marker wrote '1', which
    // reads back as "v1 applied", so an already-seeded install inserts ONLY the newer
    // additions. Rows the operator deleted from an already-applied version are never
    // re-created (that version doesn't re-run).
    // One-time pin backfill for rows seeded before the seed carried coordinates. Only a row
    // still wearing its seed label with no pin at all is touched — a row the operator re-labelled
    // may now be somewhere else. Once only (own marker): a pin the operator later CLEARS in
    // admin → Regions must stay cleared.
    const pinned = db.prepare(
      "SELECT value FROM pool_config WHERE section = '_migrations' AND key = 'regions_pinned'"
    ).get();
    if (!pinned) {
      const pin = db.prepare(
        'UPDATE pool_locations SET lat = ?, lng = ? WHERE region = ? AND label = ? AND lat IS NULL AND lng IS NULL'
      );
      let n = 0;
      db.transaction(() => {
        for (const r of SEED_REGIONS) n += pin.run(r.lat, r.lng, r.region, r.label).changes || 0;
        db.prepare(
          "INSERT INTO pool_config (section, key, value, value_type) VALUES ('_migrations', 'regions_pinned', '1', 'string')"
        ).run();
      })();
      if (n) console.warn(`[db] pinned ${n} seeded region(s) to their city coordinates (network map)`);
    }
    const SEED_VERSION = 3;
    const marker = db.prepare(
      "SELECT value FROM pool_config WHERE section = '_migrations' AND key = 'regions_seeded'"
    ).get();
    const applied = marker ? (parseInt(marker.value, 10) || 1) : 0;
    if (applied >= SEED_VERSION) return;
    const port = stratumPort || 3333;
    const REGIONS = SEED_REGIONS;
    const local = String(localRegion || '').trim().toLowerCase();
    const pending = REGIONS.filter(r => r.v > applied && r.region !== local);
    // Seeded INACTIVE (is_active = 0), deliberately. A seed row is a PLAN, not a running
    // gateway: the host may not exist yet when this fires. Active rows are published — the
    // connect grid tells miners to point their rigs at that hostname, and the network map draws
    // a marker for it — so seeding them active advertised boxes that were never built (and put
    // 5 markers on the globe for a single-box pool). The operator flips each one on in
    // admin → Regions once its gateway is actually deployed (scripts/lib/07_lib_gateway.sh).
    const insert = db.prepare(`
      INSERT OR IGNORE INTO pool_locations
        (region, label, country, country_code, stratum_url, lat, lng, is_active)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0)
    `);
    const stamp = db.prepare(`
      INSERT INTO pool_config (section, key, value, value_type)
      VALUES ('_migrations', 'regions_seeded', ?, 'string')
      ON CONFLICT(section, key) DO UPDATE SET value = excluded.value
    `);
    const tx = db.transaction(() => {
      for (const r of pending) {
        insert.run(r.region, r.label, r.country, r.cc, `${r.host}:${port}`, r.lat, r.lng);
      }
      stamp.run(String(SEED_VERSION)); // seed + "done" marker committed atomically
    });
    tx();
    console.warn(`[db] seeded ${pending.length} default regional endpoints INACTIVE ` +
      `(v${applied}→v${SEED_VERSION}, port ${port}) — enable each in admin → Regions once its gateway is live`);
  } catch (e) {
    console.error(`[db] seedDefaultRegions failed: ${e.message}`);
  }
}

// Register / keep up to date the central box's own region row. `opts` carries the
// operator-supplied location (set in 2) Configure → region_label/country/country_code):
//   { label, country, country_code }
// Backfilling rule mirrors stratum_url: only fill a field that is still empty/NULL, so a
// fresh config edit applies on the next restart but admin → Regions edits are never clobbered.
//
// is_active is NEVER re-asserted on an unchanged region: an operator who switched this box's
// own region off in admin → Regions meant it, and a restart must not undo that. The ONE
// exception is a MOVE — the configured region differs from the last local region this DB saw
// (pool_config `_state`/`local_region`, stamped on every boot that reaches here). A moved hub
// restores the old hub's DB, where its new tag (e.g. 'cqf') was seeded INACTIVE as a plan while
// 'nyc' was local; without this it would come up with no connect card and no map marker. So on a
// change the new local row is activated ONCE and the new tag stamped in the same transaction —
// the next restart sees an unchanged region and the rule above holds again. The OLD local row is
// left as it is: that box may be rebuilt as a gateway for the region it served.
// No stamp yet (a DB from before the stamp existed, or a wiped pool_config) = previous region unknown:
// stamp only, never activate, because an inactive row there is indistinguishable from one the
// operator switched off. A move therefore needs the OLD hub to have run this code once.
function ensureLocalRegion(region, stratumUrl, opts = {}) {
  if (!region || region === 'default') return;
  const label = opts.label || (region.charAt(0).toUpperCase() + region.slice(1));
  const country = opts.country || null;
  const cc = opts.country_code ? String(opts.country_code).toUpperCase() : null;
  try {
    const seen = db.prepare(
      "SELECT value FROM pool_config WHERE section = '_state' AND key = 'local_region'"
    ).get();
    const prev = seen ? String(seen.value || '') : '';
    const moved = prev !== '' && prev !== region;
    const stampLocal = db.prepare(`
      INSERT INTO pool_config (section, key, value, value_type)
      VALUES ('_state', 'local_region', ?, 'string')
      ON CONFLICT(section, key) DO UPDATE SET value = excluded.value
    `);
    const row = db.prepare(
      'SELECT region, label, country, country_code, stratum_url, is_active FROM pool_locations WHERE region = ?'
    ).get(region);
    if (!row) {
      db.transaction(() => {
        db.prepare(
          'INSERT INTO pool_locations (region, label, country, country_code, stratum_url, is_active) VALUES (?, ?, ?, ?, ?, 1)'
        ).run(region, label, country, cc, stratumUrl || null);
        if (prev !== region) stampLocal.run(region);
      })();
      console.warn(`[db] registered local region '${region}'${stratumUrl ? ' (' + stratumUrl + ')' : ''}` +
        (moved ? ` — local region changed from '${prev}'` : ''));
      return;
    }
    if (prev !== region) {
      const activate = moved && !row.is_active;
      db.transaction(() => {
        if (activate) db.prepare('UPDATE pool_locations SET is_active = 1 WHERE region = ?').run(region);
        stampLocal.run(region);
      })();
      if (moved) {
        console.warn(`[db] local region changed '${prev}' → '${region}': ` +
          (activate ? `activated '${region}' (it was inactive)` : `'${region}' already active`) +
          `; '${prev}' left as it is — deactivate or re-point it in admin → Regions`);
      }
    }
    // Backfill only empty fields (the row may predate these columns, or have been created
    // on a pre-nginx first boot when subdomain/location were still blank).
    const sets = [], vals = [];
    if (stratumUrl && !row.stratum_url)      { sets.push('stratum_url = ?');  vals.push(stratumUrl); }
    if (opts.label && !row.label)            { sets.push('label = ?');        vals.push(label); }
    if (country && !row.country)             { sets.push('country = ?');      vals.push(country); }
    if (cc && !row.country_code)             { sets.push('country_code = ?'); vals.push(cc); }
    if (sets.length) {
      vals.push(region);
      db.prepare(`UPDATE pool_locations SET ${sets.join(', ')} WHERE region = ?`).run(...vals);
    }
  } catch (e) {
    console.error(`[db] ensureLocalRegion failed: ${e.message}`);
  }
}

function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

module.exports = {
  initDb,
  getDb,
  closeDb,
  createSchema,
  ensureLocalRegion,
  seedDefaultRegions
};
