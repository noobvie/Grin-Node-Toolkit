'use strict';

// grin-wallet Owner API v3 client with ECDH session.
//
// Protocol (ref: https://github.com/grincc/grin-wallet-api-tutorial):
//   1. init_secure_api  — plaintext, exchange secp256k1 pubkeys
//   2. ECDH             — derive shared AES-256 key from keypair
//   3. open_wallet      — encrypted, unlocks the wallet for this session
//   4. all other calls  — AES-256-GCM encrypted request/response envelopes
//
// The encrypted_request_v3 envelope:
//   params: { nonce: "<12-byte hex>", body_enc: "<base64(ciphertext + gcm_tag)>" }
// The encrypted response has the same shape inside result.Ok.

const crypto = require('crypto');
const fetch  = require('node-fetch');
const fs     = require('fs');
// The one Grin address shape check (a dependency-free leaf module, so lib/ may share it).
const { GRIN_ADDR_RE } = require('../routes/_shared/grin-address');

class WalletAPI {
  constructor(config) {
    this.network         = config.network || 'testnet';
    this.walletDir       = config.wallet_dir || config.grin_wallet_dir || '';
    this.ownerPort       = config.wallet_owner_port || (this.network === 'mainnet' ? 3420 : 13420);
    this.ownerUrl        = `http://127.0.0.1:${this.ownerPort}/v3/owner`;
    this.ownerSecretPath = `${this.walletDir}/.owner_api_secret`;
    this.passFile        = config.wallet_pass_file || '';
    // Session state — reset on error, re-established on next call
    this.aesKey      = null;
    this.sessionOpen = false;
    this.token       = null; // keychain mask returned by open_wallet
  }

  // --- Public methods -------------------------------------------------------

  // refresh=false reads the wallet's locally-cached balance instantly (no node scan, no
  // LMDB write-lock) — use it for liveness/dashboard polls. refresh=true forces a full
  // wallet→node output scan (slow; can exceed the 10s node-fetch timeout on a fresh/busy
  // wallet → false "Down") — reserve it for the custodial reconciliation check.
  // (Mirrors the Grin Drop pattern in 059_drop/server/app.js.)
  // `minConf` sets what counts as spendable: 1 for the Owner-API rails, 10 to see what the Tor
  // rail's CLI `send` (default --min_conf 10) can actually select.
  async getBalance(refresh = false, minConf = 1) {
    try {
      // retrieve_summary_info params: [keychain_mask, refresh_from_node, min_confirmations]
      // (the mask slot is filled in by _call from the open_wallet token)
      const result = await this._call('retrieve_summary_info', [null, !!refresh, minConf]);
      return result;
    } catch (err) {
      console.error(`[Wallet] Balance error: ${err.message}`);
      throw new Error('Wallet balance check failed');
    }
  }

  async getTransactionInfo(txId) {
    try {
      // retrieve_txs params: [keychain_mask, refresh_from_node, tx_id, tx_slate_id]
      const result = await this._call('retrieve_txs', [null, true, txId, null]);
      return result;
    } catch (err) {
      throw new Error(`Failed to get transaction info: ${err.message}`);
    }
  }

  // Full wallet transaction log (TxLogEntry[]) — the wallet's own record of every send/receive.
  // Used by the wallet-send audit (lib/reconciliation.js) to catch OS-level `grin-wallet send`
  // operations that bypass the pool ledger. retrieve_txs returns [was_refreshed, entries]; we
  // return just the entries array. refresh=true forces a fresh node scan (slow).
  async getTransactions(refresh = true) {
    const result = await this._call('retrieve_txs', [null, !!refresh, null, null]);
    return Array.isArray(result) ? result[1] : (result && result.txs) || [];
  }

  // The signed payment proof for a sent transaction — grin-wallet's PaymentProof
  // { amount, excess, recipient_address, recipient_sig, sender_address, sender_sig }, the same
  // object `grin-wallet export_proof` writes and `verify_proof` reads. Only exists for a tx that
  // REQUESTED one (the Tor CLI rail does by default for a slatepack destination; the manual
  // slatepack rail passes paymentProofRecipient to initSendTx; the Goblin rail requests none).
  // The wallet does not check confirmation, so the caller asks only for rows the kernel backfill
  // has already seen confirmed. refresh=false reads the local tx log.
  // Params: [keychain_mask, refresh_from_node, tx_id, tx_slate_id].
  async retrievePaymentProof(slateId, refresh = false) {
    return this._call('retrieve_payment_proof', [null, !!refresh, null, String(slateId)]);
  }

  // The wallet's slatepack address at a derivation index (default 0). Deterministic from the
  // seed, so index 0 is a stable per-wallet fingerprint used as the pool's wallet-identity anchor
  // (lib/reconciliation.js probeWalletIdentity → AlertMonitor swap guard). grin-wallet Owner v3
  // `get_slatepack_address` serialises the SlatepackAddress directly to its bech32 string.
  async getSlatepackAddress(index = 0) {
    const result = await this._call('get_slatepack_address', [null, index]);
    return typeof result === 'string' ? result : (result && (result.slatepack_address || result.address)) || null;
  }

  // --- Slatepack send flow (Owner API v3) -----------------------------------
  //
  // The interactive (no-Tor) payout, secured by ENCRYPTION rather than transport:
  // the slate is armored as a slatepack *encrypted to the miner's grin address* (an ed25519
  // SlatepackAddress — the same key used as the Tor .onion). Only the wallet holding that
  // address's private key can decrypt + `receive`, so a non-owner who triggers the payout gets
  // an undecryptable blob → no theft. The IP gate (owner-proof.js) only throttles who can trigger.
  //
  // Every method's first param is the keychain-mask token from open_wallet (params[0], or
  // `token` for a named-params call); call sites leave it null and _call() substitutes the
  // live session token (same as 059 Drop's ownerApiSession —
  // passing an actual null gets "Supplied keychain mask is invalid" from the LMDB backend).
  //
  // The five send-path calls — init_send_tx, tx_lock_outputs, finalize_tx, post_tx, cancel_tx —
  // go out with NAMED params. The names are the Rust parameter names in owner_rpc.rs, identical
  // in v5.4.1 and v5.5.0 (their doctests): init_send_tx {token,args}, tx_lock_outputs /
  // finalize_tx {token,slate}, post_tx {token,slate,fluff}, cancel_tx {token,tx_id,tx_slate_id}.
  // Named params cannot be misordered; create_slatepack_message's positional order was wrong
  // once and broke every slatepack payout (memory reference_grinwallet_owner_v3_params).

  // 1a. Build an unconfirmed send slate. amountGrin → nanoGRIN (u64; pool payouts stay well
  //     under 2^53 so a JS number is safe). Returns a VersionedSlate. Selects coins and saves the
  //     private context; it writes NO lock and NO tx-log entry (tx_lock_outputs does both).
  //
  //     `paymentProofRecipient` (a grin1/tgrin1 address) requests a signed payment proof: the
  //     recipient's wallet signs it on `receive`, and finalize_tx refuses a reply whose signature
  //     does not verify against that address. The manual slatepack rail passes the miner's own
  //     address — the key its S1 is encrypted to, so the one wallet able to open the slate is the
  //     one able to sign. The Goblin rail passes nothing (no proof). Anti-theft on both rails is
  //     still the encryption / DM layer (design §8); the proof is dispute evidence only. A
  //     malformed address throws BEFORE any coins are selected — it never falls back to null.
  //
  //     ttl_blocks stays null ON PURPOSE (design §8.1.2): on every refresh the wallet cancels any
  //     unconfirmed tx whose ttl_cutoff_height has passed — posted-but-not-mined ones included
  //     (owner.rs update_wallet_state, "Step 5") — which would unlock a payout already on its way.
  //
  //     60 s timeout, not the 10 s default: v5.5.0 refreshes outputs from the node inside init.
  //
  //     `changeOutputs` (1–3) splits the change into that many equal outputs — the scheduler asks
  //     for more while the wallet holds few spendable outputs, so concurrent payouts stop
  //     queueing behind one locked coin (WithdrawalScheduler._changeOutputCount).
  async initSendTx(amountGrin, { minimumConfirmations = 1, changeOutputs = 1, paymentProofRecipient = null } = {}) {
    const n = Number(changeOutputs);
    if (paymentProofRecipient !== null && paymentProofRecipient !== undefined &&
        !GRIN_ADDR_RE.test(String(paymentProofRecipient))) {
      throw new Error('payment proof recipient is not a grin1/tgrin1 address');
    }
    const args = {
      src_acct_name: null,
      amount: Math.round(Number(amountGrin) * 1e9),
      minimum_confirmations: minimumConfirmations,
      max_outputs: 500,
      num_change_outputs: Number.isInteger(n) && n >= 1 && n <= 3 ? n : 1,
      selection_strategy_is_use_all: false,
      target_slate_version: null,
      payment_proof_recipient_address: paymentProofRecipient ? String(paymentProofRecipient) : null,
      ttl_blocks: null,
      estimate_only: null,
      late_lock: null
    };
    return this._call('init_send_tx', { token: null, args }, { timeoutMs: 60000 });
  }

  // How many outputs a send at `minConf` could select right now: Unspent, not an immature
  // coinbase, at least `minConf` deep (grin's num_confirmations = 1 + tip − height). Both reads use
  // the wallet's CACHED view (refresh=false) — this is a hint for how to split change, so a stale
  // count costs nothing. retrieve_outputs takes NAMED params (v5.5.0 owner_rpc.rs doctest).
  async countSpendableOutputs(minConf = 1) {
    const summary = await this.getBalance(false, minConf);
    const info = Array.isArray(summary) ? summary[1] : (summary || {});
    const tip = Number(info.last_confirmed_height);
    const res = await this._call('retrieve_outputs', { token: null, include_spent: false, refresh_from_node: false, tx_id: null });
    const list = Array.isArray(res) ? res[1] : null;
    if (!Number.isFinite(tip) || !Array.isArray(list)) throw new Error('unexpected retrieve_outputs shape');
    let n = 0;
    for (const m of list) {
      const o = (m && m.output) || {};
      if (o.status !== 'Unspent') continue;
      if (o.is_coinbase && Number(o.lock_height) > tip) continue;
      if (1 + tip - Number(o.height) < minConf) continue;
      n++;
    }
    return n;
  }

  // The wallet's outputs as `retrieve_outputs` returns them: [{ output: OutputData, commit }]
  // (OutputData value / height / lock_height arrive as strings or numbers, status as
  // 'Unspent' | 'Locked' | 'Unconfirmed' | 'Spent' | 'Reverted', is_coinbase as a bool). refresh=false
  // reads the wallet's own DB and asks the node nothing. Throws on an unexpected shape.
  async listOutputs({ includeSpent = false, refresh = false } = {}) {
    const res = await this._call('retrieve_outputs',
      { token: null, include_spent: !!includeSpent, refresh_from_node: !!refresh, tx_id: null });
    const list = Array.isArray(res) ? res[1] : null;
    if (!Array.isArray(list)) throw new Error('unexpected retrieve_outputs shape');
    return list;
  }

  // Owner v3 scan(token, start_height, delete_unconfirmed). grin-wallet v5.5 owner::scan first
  // re-checks EVERY non-spent output against the node (update_outputs with update_all = true,
  // owner.rs), which is what marks a coin the chain no longer has (an orphaned block's coinbase)
  // as Spent; then it walks the chain from start_height to restore missing outputs.
  // delete_unconfirmed = true would also UNLOCK every locked output found on chain and cancel its
  // transaction (internal/scan.rs) — a live payout's inputs — so this client never sends true.
  //
  // scanGeneration / scanRunning let a reader that takes two wallet reads in a row
  // (lib/reconciliation.js: the balance, then the output list) tell whether a scan ran between them.
  async scan(startHeight, { timeoutMs = 300000 } = {}) {
    const h = Number(startHeight);
    if (!Number.isInteger(h) || h < 1) throw new Error(`bad scan start height ${startHeight}`);
    this.scanGeneration = (this.scanGeneration || 0) + 1;
    this.scanRunning = true;
    try {
      return await this._call('scan', { token: null, start_height: h, delete_unconfirmed: false }, { timeoutMs });
    } finally {
      this.scanRunning = false;
      this.scanGeneration++;
    }
  }

  // The stored (finalized) transaction of a tx-log entry, as Owner v3 get_stored_tx returns it: a
  // V4 slate whose `coms` lists the inputs (no `p`) and the outputs (with a range proof `p`), or
  // null when the wallet keeps no transaction for it. Read-only; nothing is posted from it.
  async getStoredTx(txLogId) {
    return this._call('get_stored_tx', { token: null, id: Number(txLogId), slate_id: null });
  }

  // 1b. Lock the inputs the slate spends (must run before sharing the slate). Writes the TxSent
  //     entry and the output locks in one batch commit, so either both happen or neither.
  async txLockOutputs(slate) {
    return this._call('tx_lock_outputs', { token: null, slate });
  }

  // In-process send lock: serialises "select coins → lock them" across every rail. init_send_tx
  // selects coins without locking them and lock_output does not check for an existing lock
  // (selection.rs lock_tx_context), so two init calls interleaved before either lock can pick the
  // SAME inputs, and then one of the two transactions can never mine (design §8.1.1). The Slatepack
  // and Goblin creates hold it around init → lock; the Tor rail holds it for its whole `grin-wallet
  // send` (a child of this process, which selects at start and locks after the Tor round trip). A
  // promise chain: each fn starts after the previous one settles, whether it resolved or threw.
  async withSendLock(fn) {
    const prev = this._sendLock || Promise.resolve();
    let release;
    const mine = new Promise((r) => { release = r; });
    this._sendLock = prev.then(() => mine);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  // 1c. Armor + ENCRYPT the slate to the recipient address(es). recipients = [SlatepackAddress];
  //     a non-empty recipients list is what triggers age-encryption to those keys; [] gives plain
  //     armor (the Goblin/Nostr rail). Returns the `BEGINSLATEPACK…ENDSLATEPACK` string.
  //     Owner v3 signature: create_slatepack_message(token, slate, sender_index: Option<u32>,
  //     recipients: Vec<SlatepackAddress>). It sends NAMED params (as 051 Fidelius and the 053
  //     bridge do), which cannot be misordered: POSITIONAL [token, sender_index, recipients, slate]
  //     makes the wallet read the number 0 as the slate, and every slatepack and Goblin payout
  //     fails with `InvalidArgStructure "slate" at position 1`. The key names must match the Rust
  //     parameter names exactly.
  //     sender_index stays 0, not null: the miner's response slatepack is then encrypted back to
  //     the pool's index-0 address, which finalize decodes with secret_indices [0].
  async createSlatepackMessage(slate, recipients, senderIndex = 0) {
    return this._call('create_slatepack_message',
      { token: null, slate, sender_index: senderIndex, recipients });
  }

  // 2. Decode the miner's returned (response) slatepack back into a slate.
  async slateFromSlatepackMessage(message, secretIndices = [0]) {
    return this._call('slate_from_slatepack_message', [null, message, secretIndices]);
  }

  // 3a. Finalize the round-tripped slate (adds the sender's partial signature). The Owner
  //     finalize NEVER posts (owner.rs finalize_tx → foreign_finalize(…, false)); post_tx does.
  async finalizeTx(slate) {
    return this._call('finalize_tx', { token: null, slate });
  }

  // 3b. Broadcast the finalized tx to the node (fluff = don't wait for dandelion aggregation).
  async postTx(slate, fluff = false) {
    return this._call('post_tx', { token: null, slate, fluff });
  }

  // Cancel a pending tx by its slate UUID and release the wallet-side output locks taken by
  // tx_lock_outputs. Used when a slatepack payout expires unfinalized. tx_id null, matched on
  // the slate UUID. Needs a reachable node ("Can't contact running Grin node. Not Cancelling.").
  async cancelTx(slateId) {
    return this._call('cancel_tx', { token: null, tx_id: null, tx_slate_id: slateId });
  }

  // Bech32 charset: lowercase except b, i, o, 1 → [ac-hj-np-z02-9]
  validateGrinAddress(address, network = 'testnet') {
    if (!address) return false;
    const prefix = network === 'mainnet' ? 'grin1' : 'tgrin1';
    if (!address.startsWith(prefix)) return false;
    const body = address.slice(prefix.length);
    return body.length > 0 && /^[ac-hj-np-z02-9]+$/.test(body) &&
           address.length >= 48 && address.length <= 62;
  }

  // --- Session management ---------------------------------------------------

  // Establish ECDH session and open the wallet.
  // Called automatically by _call() if no session exists.
  async initSession() {
    // 1. Generate ephemeral secp256k1 keypair
    const ecdh = crypto.createECDH('secp256k1');
    ecdh.generateKeys();
    const ourPubkey = ecdh.getPublicKey('hex', 'compressed');

    // 2. init_secure_api — plaintext call, returns server's compressed pubkey
    const serverPubkey = await this._plainCall('init_secure_api', { ecdh_pubkey: ourPubkey });
    if (!serverPubkey || typeof serverPubkey !== 'string') {
      throw new Error('init_secure_api returned unexpected value');
    }

    // 3. AES-256 key = the ECDH shared secret AS-IS. grin-wallet uses the shared point's
    //    32-byte X-coordinate directly as the key (NO extra hash); Node's computeSecret()
    //    already returns exactly that X-coordinate. A sha256() over it corrupts the key,
    //    and the wallet then rejects every encrypted call with "EncryptedBody: decryption
    //    failed" (no balance, no payouts). Matches the known-good
    //    051_fidelius/server.js ownerApiSession() implementation.
    this.aesKey = ecdh.computeSecret(Buffer.from(serverPubkey, 'hex'));

    // 4. open_wallet — first encrypted call; unlocks the wallet for this session.
    //    It returns the keychain-mask token every subsequent Owner call must carry;
    //    each open_wallet re-masks the seed, so any previously issued token dies here.
    const password = this._readPassword();
    this.token = await this._encryptedCall('open_wallet', [null, password]);

    this.sessionOpen = true;
  }

  _readPassword() {
    if (!this.passFile || !fs.existsSync(this.passFile)) return '';
    return fs.readFileSync(this.passFile, 'utf-8').trim();
  }

  // Ensure session is open before making a call; re-init if it was dropped.
  // The keychain mask is always the `token` param in Owner API v3 — filled with the live
  // open_wallet token here (and re-filled on retry, since re-init rotates it). Two param
  // shapes are accepted: a positional array (token is params[0]) or a named object (token is
  // params.token). Named params are order-proof; every send-path call uses them (see the
  // Slatepack send flow above).
  // `timeoutMs` is the HTTP timeout of this one call (default 10 s, _plainCall's); only a call
  // that is known to be slow (init_send_tx's node refresh) raises it.
  async _call(method, params, { timeoutMs } = {}) {
    if (!this.sessionOpen) {
      await this.initSession();
    }
    this._fillToken(params);
    const opts = timeoutMs ? { timeoutMs } : undefined;
    try {
      return await this._encryptedCall(method, params, opts);
    } catch (err) {
      // Session may have expired (wallet restarted) — invalidate and retry once. Match
      // case-insensitively: node-fetch surfaces a 401 as "HTTP 401: Unauthorized" (capital
      // U), a stale ECDH session surfaces as a "decryption failed" body, and a stale token
      // (the boot/watchdog unlock re-ran open_wallet, rotating the mask) surfaces as
      // "keychain mask is invalid" — all mean the session must be re-established.
      const m = String(err.message || '').toLowerCase();
      if (m.includes('unauthorized') || m.includes('session') ||
          m.includes('decryption failed') || m.includes('keychain mask')) {
        this.aesKey      = null;
        this.sessionOpen = false;
        await this.initSession();
        this._fillToken(params);
        return this._encryptedCall(method, params, opts);
      }
      throw err;
    }
  }

  // Write the live token into either param shape _call accepts (see above).
  _fillToken(params) {
    if (Array.isArray(params)) params[0] = this.token;
    else params.token = this.token;
  }

  // --- Wire-level helpers ---------------------------------------------------

  // Plaintext JSON-RPC call to /v3/owner (used only for init_secure_api).
  async _plainCall(method, params, { timeoutMs = 10000 } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (fs.existsSync(this.ownerSecretPath)) {
      const secret = fs.readFileSync(this.ownerSecretPath, 'utf-8').trim();
      headers['Authorization'] = `Basic ${Buffer.from(`grin:${secret}`).toString('base64')}`;
    }

    const res = await fetch(this.ownerUrl, {
      method:  'POST',
      headers,
      body:    JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
      timeout: timeoutMs
    });

    if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    const data = await res.json();
    if (data.error) throw new Error(`RPC error: ${data.error.message}`);
    if (data.result && data.result.Err) throw new Error(`Wallet error: ${JSON.stringify(data.result.Err)}`);
    return data.result && data.result.Ok !== undefined ? data.result.Ok : data.result;
  }

  // Encrypt a JSON-RPC call, send it, decrypt the response.
  async _encryptedCall(method, params, opts) {
    if (!this.aesKey) throw new Error('No ECDH session — call initSession() first');

    // Build and encrypt the inner payload
    const inner    = JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 });
    const nonce    = crypto.randomBytes(12);
    const cipher   = crypto.createCipheriv('aes-256-gcm', this.aesKey, nonce);
    const ctBuf    = Buffer.concat([cipher.update(inner, 'utf8'), cipher.final()]);
    const tag      = cipher.getAuthTag();
    const bodyEnc  = Buffer.concat([ctBuf, tag]).toString('base64');

    // Send via encrypted_request_v3 envelope
    const envResult = await this._plainCall('encrypted_request_v3', {
      nonce:    nonce.toString('hex'),
      body_enc: bodyEnc
    }, opts);

    // Decrypt response envelope
    if (!envResult || !envResult.nonce || !envResult.body_enc) {
      throw new Error('Invalid encrypted response from wallet');
    }
    const respNonce = Buffer.from(envResult.nonce, 'hex');
    const respBuf   = Buffer.from(envResult.body_enc, 'base64');
    // GCM auth tag is the last 16 bytes
    const respCt    = respBuf.slice(0, -16);
    const respTag   = respBuf.slice(-16);

    const decipher  = crypto.createDecipheriv('aes-256-gcm', this.aesKey, respNonce);
    decipher.setAuthTag(respTag);
    const decrypted = Buffer.concat([decipher.update(respCt), decipher.final()]).toString('utf8');

    const innerResp = JSON.parse(decrypted);
    if (innerResp.error) throw new Error(`Wallet RPC error: ${innerResp.error.message}`);
    if (innerResp.result && innerResp.result.Err) {
      throw new Error(`Wallet error: ${JSON.stringify(innerResp.result.Err)}`);
    }
    return innerResp.result && innerResp.result.Ok !== undefined
      ? innerResp.result.Ok
      : innerResp.result;
  }
}

module.exports = WalletAPI;
