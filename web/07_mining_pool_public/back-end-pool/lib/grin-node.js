const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');

// ─── RPC failure classification ───────────────────────────────────────────────
// A node call can fail two very different ways, and callers MUST be able to tell them
// apart: either the node answered and reported an error (a real statement about the
// chain — "no header at that height"), or we never got an answer at all (401 from a
// wrong/unreadable secret, ECONNREFUSED, timeout, an nginx error page). Only the first
// kind says anything about a block.
//
// Every error thrown from here therefore carries `nodeReplied`, and node-reported ones
// also carry `rpcErr` + `notFound`. NEVER re-derive this by string-matching .message:
// every message this module builds for getHeader() contains the word "height", and
// orphan-detector once matched on exactly that — so an unreachable node classified as
// "height_not_found" and orphaned live blocks, reversing miner payouts.

// We never reached a Grin JSON-RPC answer. Says NOTHING about the chain.
//
// `transport` narrows WHY, from the underlying node-fetch 2 error (shapes verified against
// node-fetch 2.7.0, not assumed):
//   'refused' — FetchError type 'system', code ECONNREFUSED: nothing listens on the API port.
//               A dead node AND a node still opening its chain_data look exactly like this;
//               downState() tells them apart.
//   'timeout' — FetchError type 'request-timeout': the port accepted the connection but the
//               node did not answer in time. Something IS running there — typically a node
//               catching up after a start, or compacting.
//   'auth'    — HTTP 401/403: the node is up and rejected our credential (wrong or unreadable
//               secret). Classified from the status code _rpcCall attaches as `httpStatus`, never
//               from the message. A real fault, never "busy" — downState() maps it to 'offline'
//               exactly as it did when this was 'other', so the public lamp does not move.
//               Added for lib/node-availability.js, where auth is NOT downtime (design §20.2).
//   'other'   — everything else: a 5xx, an nginx error page, a non-JSON body.
function transportFailure(message, cause) {
  const err = new Error(message);
  err.nodeReplied = false;
  err.transport = classifyTransport(cause);
  if (cause && Number.isInteger(cause.httpStatus)) err.httpStatus = cause.httpStatus;
  return err;
}

function classifyTransport(cause) {
  if (!cause) return 'other';
  if (cause.type === 'request-timeout') return 'timeout';
  if (cause.code === 'ECONNREFUSED') return 'refused';
  if (cause.httpStatus === 401 || cause.httpStatus === 403) return 'auth';
  return 'other';
}

// Is argv the command line of a grin NODE for `network`? Deliberately narrow:
//   • the executable must be named `grin` and run the node — `grin server …`, or no
//     subcommand at all (the TUI). `grin client …` is a short-lived query, not a node;
//   • the network must be PROVABLE from argv: `--testnet`, or an absolute path under a
//     `mainnet-*`/`testnet-*` node dir. The toolkit launcher (gnc_launch_node_session)
//     always runs `<node_dir>/grin server run` by absolute path, so its nodes qualify.
//     A hand-started `./grin` does not — its cwd (/proc/<pid>/cwd) is unreadable across
//     users — and returns false: an unprovable match must never turn a dead mainnet node
//     amber because a testnet node happens to be booting on the same box.
function isNodeCmdline(argv, network) {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  const exe = String(argv[0]);
  if (path.basename(exe) !== 'grin') return false;
  const rest = argv.slice(1).map(String);
  const sub = rest.find((a) => !a.startsWith('-'));
  if (sub !== undefined && sub !== 'server') return false;
  const flagTestnet = rest.includes('--testnet');
  const m = /\/(mainnet|testnet)-[^/]+\/grin$/.exec(exe);
  if (!flagTestnet && !m) return false;
  const procTestnet = flagTestnet || m[1] === 'testnet';
  return procTestnet === !/^main/i.test(String(network || ''));
}

// Any grin node process for `network` in `procRoot`? Read-only /proc scan; the pool unit
// runs as grinpool with no ProtectProc=, so other users' /proc/<pid>/cmdline is readable.
// On a box mounting /proc with hidepid, other users' PIDs are simply absent — this then
// finds nothing and the caller falls back to 'offline', which is the pre-existing answer.
async function nodeProcessRunning(network, procRoot = '/proc') {
  let entries;
  try { entries = await fs.promises.readdir(procRoot); } catch (_) { return false; }
  const reads = entries.filter((e) => /^\d+$/.test(e)).map((pid) =>
    fs.promises.readFile(path.join(procRoot, pid, 'cmdline'), 'utf8').then(
      (raw) => isNodeCmdline(raw.split('\0').filter((a) => a !== ''), network),
      () => false            // process exited mid-scan, or unreadable → not evidence
    )
  );
  return (await Promise.all(reads)).some(Boolean);
}

// The node answered and reported an error. `payload` is the node's own Err/error object.
//
// `chainStatement` says WHICH layer produced it, and it is the whole point of this function:
//   true  — `result.Err`, the Grin handler's own answer about the chain. Only this may set
//           notFound, because only this means "there is no header at that height".
//   false — a JSON-RPC ENVELOPE error (`data.error`): -32601 Method not found, -32602 Invalid
//           params, a parse error. These describe the CALL, not the chain, and their messages
//           routinely contain the words "not found" — a grin node answers exactly
//           `{"error":{"code":-32601,"message":"Method not found"}}` for a method the endpoint
//           does not carry (documented in CLAUDE.md for get_tip on the Owner API). Deriving
//           notFound from one made verifyBlockOnChain orphan a live block and reverse its
//           payouts on a pure misconfiguration. See audit §J5-2.
function nodeReplyFailure(message, payload, chainStatement = false) {
  const err = new Error(message);
  err.nodeReplied = true;
  err.rpcErr = payload;
  err.chainStatement = chainStatement === true;
  if (!err.chainStatement) {
    // Envelope error: the node replied, but said nothing about any block.
    err.notFound = false;
    return err;
  }
  // Safe to inspect the NODE'S OWN Err payload here (unlike our wrapper message, which always
  // contains "height"). grin reports a missing block/header as a NotFound variant.
  const s = (typeof payload === 'string' ? payload : JSON.stringify(payload === undefined ? '' : payload)).toLowerCase();
  err.notFound = s.includes('notfound') || s.includes('not found');
  return err;
}

class GrinNodeAPI {
  constructor(config) {
    this.nodeUrl = config.node_api_url || 'http://127.0.0.1:13413';
    this.network = config.network || 'testnet';
    this.procRoot = '/proc';   // overridable by tests only

    // The Grin node secures BOTH its Owner (/v2/owner, .api_secret) and Foreign
    // (/v2/foreign, .foreign_api_secret) endpoints with HTTP Basic Auth (grin:<secret>).
    // They live in two separate files in the node directory. We resolve each from, in order:
    //   1. an explicit value in pool.json (node_api_secret / node_foreign_api_secret)
    //   2. an explicit path  (node_api_secret_path / node_foreign_api_secret_path)
    //   3. the live node dir under /opt/grin/node (see _detectNodeDir)
    // Reading by path means there are no copies to keep in sync when the node is rebuilt.
    // The backend is de-rooted (runs as `grinpool`), so it reads the grin-owned secret files
    // through the `grinsecret` group (640), applied by grin_secret_group_grant() on deploy and
    // by the secret-sync timer after a node rebuild.
    this._secretSources = {
      secret: { path: config.node_api_secret_path, file: '.api_secret' },
      foreignSecret: { path: config.node_foreign_api_secret_path, file: '.foreign_api_secret' },
    };
    this._fixedNodeDir = config.node_dir || '';
    this._reloadWarned = new Set();
    this.secret = this._resolveSecret(config.node_api_secret, this._secretPath('secret'));
    this.foreignSecret = this._resolveSecret(config.node_foreign_api_secret, this._secretPath('foreignSecret'));
    // An explicit pool.json value has no file behind it for _reloadSecret() to re-read.
    this._secretSources.secret.pinned = this._usableValue(config.node_api_secret);
    this._secretSources.foreignSecret.pinned = this._usableValue(config.node_foreign_api_secret);
  }

  _secretPath(field) {
    const src = this._secretSources[field];
    return src.path || path.join(this._fixedNodeDir || this._detectNodeDir(), src.file);
  }

  // Which node dir actually serves this network. Mirrors the fallback branch of
  // grin_live_node_dir() in scripts/lib/grin_node_secrets.sh: mainnet prefers the FULL
  // archive when it is present, else the pruned node; testnet is always pruned.
  //
  // Hardcoding `<net>-prune` here was a live trap — a mainnet-full box has no
  // /opt/grin/node/mainnet-prune/.api_secret, so every call went out unauthenticated,
  // the node answered 401, and the pool reported a perfectly healthy node as offline.
  // Detecting at runtime also survives a prune↔full rebuild with no config edit; set
  // `node_dir` in pool.json only to override a non-standard layout.
  _detectNodeDir() {
    const base = '/opt/grin/node';
    const candidates = /^main/i.test(this.network)
      ? [`${base}/mainnet-full`, `${base}/mainnet-prune`]
      : [`${base}/testnet-prune`, `${base}/testnet-full`];
    for (const dir of candidates) {
      try {
        if (fs.existsSync(path.join(dir, '.api_secret'))) return dir;
      } catch (_) { /* unreadable → try the next candidate */ }
    }
    return candidates[0];
  }

  // Prefer an explicit value, then an explicit/default file path. Placeholder values
  // (CHANGE_ME…) and unreadable files resolve to '' so the call simply goes out unauthed
  // (matches a node that has auth disabled) rather than sending a bogus credential.
  //
  // A file that EXISTS but cannot be read is a different animal: it means the grinsecret
  // group grant is missing, and the resulting unauthenticated call gets a 401 that looks
  // exactly like a dead node. Never let that one pass silently — it is not diagnosable
  // from the symptom.
  _resolveSecret(value, p) {
    if (this._usableValue(value)) return String(value).trim();
    try {
      if (p && fs.existsSync(p)) return fs.readFileSync(p, 'utf-8').trim();
      this._warnNoSecret(p, `no such file (wrong node dir? this box may run a different ${this.network} layout)`);
    } catch (err) {
      const denied = err.code === 'EACCES' || err.code === 'EPERM';
      this._warnNoSecret(p, denied
        ? `permission denied — the grinsecret group grant is missing. Fix: chgrp grinsecret "${p}" && chmod 640 "${p}" (or run grin-secret-sync)`
        : (err.code || err.message));
    }
    return '';
  }

  _usableValue(value) {
    return Boolean(value && String(value).trim() && !/^CHANGE_ME/i.test(value));
  }

  // Re-read a secret file after the node refused a call. The file can be repaired or rotated
  // after this process started, and a prune↔full rebuild moves it, so the node dir is resolved
  // again. A failed read warns once per fault: this runs on every refused call while it lasts,
  // and a file that broke after startup has no startup warning to go on.
  _reloadSecret(field) {
    if (this._secretSources[field].pinned) return;
    const p = this._secretPath(field);
    let value;
    try {
      value = fs.readFileSync(p, 'utf-8').trim();
    } catch (err) {
      if (!this._reloadWarned.has(field)) {
        this._reloadWarned.add(field);
        console.error(`[grin-node] the node refused the API secret and ${p} cannot be read: ` +
          `${err.code || err.message}. Run grin-secret-sync.`);
      }
      return;
    }
    this._reloadWarned.delete(field);
    if (!value || value === this[field]) return;
    this[field] = value;
    console.log(`[grin-node] reloaded the API secret from ${p} after the node refused the old one.`);
  }

  // One line at startup, per missing secret. Without it an unresolved secret is completely
  // silent: the call goes out unauthenticated, the node answers 401, and every consumer
  // reports a healthy node as "offline" with nothing anywhere saying why.
  _warnNoSecret(p, why) {
    console.error(
      `[grin-node] no API secret from ${p}: ${why}. Calls to ${this.nodeUrl} will go out ` +
      `UNAUTHENTICATED and a node with auth enabled will answer 401 (which reads as "node down").`
    );
  }

  async getStatus() {
    try {
      const result = await this._ownerRpcCall('get_status', []);
      const tipHeight = result.tip ? result.tip.height : 0;
      // get_status reports sync state as a string ('no_sync' once caught up); while syncing it
      // may carry a sync_info object with the network's highest known height. peer count comes
      // from `connections` (a stringified integer in the node response).
      const syncStatus = result.sync_status || 'unknown';
      const synced = syncStatus === 'no_sync';
      let networkHeight = tipHeight;
      const si = result.sync_info;
      if (si && typeof si === 'object') {
        const hh = si.highest_height || (si.sync_head && si.sync_head.height) || si.current_height;
        if (hh && hh > networkHeight) networkHeight = hh;
      }
      return {
        ok: true,
        height: tipHeight,
        header_height: tipHeight,
        network_height: networkHeight,
        peer_count: parseInt(result.connections, 10) || 0,
        sync_status: syncStatus,
        synced,
        total_difficulty: result.tip ? result.tip.total_difficulty : 0,
        difficulty: result.tip ? result.tip.total_difficulty : 0,
        network: this.network,
        timestamp: Date.now()
      };
    } catch (err) {
      // nodeReplied + http_status are TAGS for lib/node-availability.js (origin node_reply vs
      // transport, and the HTTP code in an admin-only detail). A node-replied failure keeps
      // transport 'other', as before, so downState() and every existing reader see no change.
      return {
        ok: false,
        error: err.message,
        transport: err.transport || 'other',
        nodeReplied: err.nodeReplied === true,
        http_status: Number.isInteger(err.httpStatus) ? err.httpStatus : null,
        timestamp: Date.now()
      };
    }
  }

  // Why a failed getStatus() failed, as a DISPLAY state for the public status strip:
  //   'busy'     — the API port answered TCP but the node did not reply in time;
  //   'starting' — nothing on the API port yet, but a grin node process for this network is
  //                running: it is still opening its chain_data (minutes after a rebuild);
  //   'offline'  — no node process, or any other failure (a 401 from a bad secret included).
  // Display only. Nothing that moves money may read this — a 'busy' node is still a node the
  // pool cannot query, and every money path already treats it as unreachable.
  async downState(status) {
    const t = status && status.transport;
    if (t === 'timeout') return 'busy';
    if (t === 'refused' && await nodeProcessRunning(this.network, this.procRoot)) return 'starting';
    return 'offline';
  }

  // Re-wrap a failure with a friendlier message WITHOUT losing the classification set by
  // _rpcCall. A plain `new Error(...)` here silently drops nodeReplied/notFound, which is
  // what forced callers into string-matching in the first place.
  _rewrap(message, err) {
    const out = new Error(message);
    out.nodeReplied = err && err.nodeReplied === true;
    if (err && err.rpcErr !== undefined) out.rpcErr = err.rpcErr;
    if (err && err.notFound !== undefined) out.notFound = err.notFound;
    return out;
  }

  async getTip() {
    try {
      const result = await this._foreignRpcCall('get_tip', []);
      return {
        height: result.height,
        hash: result.hash,
        total_difficulty: result.total_difficulty
      };
    } catch (err) {
      throw this._rewrap(`Failed to get tip: ${err.message}`, err);
    }
  }

  async getHeader(height) {
    try {
      // Foreign API get_header(height, hash, commit) — all 3 params are required positionally
      // (the last two are Option, passed as null). Sending only [height] → node replies
      // "WrongNumberOfArgs. Expected 3. Actual 1".
      const result = await this._foreignRpcCall('get_header', [height, null, null]);
      return {
        height: result.height,
        hash: result.hash,
        nonce: result.nonce,
        cuckoo_solution: result.cuckoo_solution,
        timestamp: result.timestamp,
        difficulty: result.difficulty,
        total_difficulty: result.total_difficulty
      };
    } catch (err) {
      throw this._rewrap(`Failed to get header for height ${height}: ${err.message}`, err);
    }
  }

  async getBlock(height) {
    try {
      // get_block(height, hash, commit) — same 3-param Foreign API contract as get_header.
      const result = await this._foreignRpcCall('get_block', [height, null, null]);
      return {
        header: {
          height: result.header.height,
          hash: result.header.hash,
          nonce: result.header.nonce,
          timestamp: result.header.timestamp
        },
        inputs: result.inputs || [],
        outputs: result.outputs || [],
        kernels: result.kernels || []
      };
    } catch (err) {
      throw this._rewrap(`Failed to get block ${height}: ${err.message}`, err);
    }
  }

  async getOutputs(commitments) {
    try {
      if (!Array.isArray(commitments)) {
        commitments = [commitments];
      }

      const result = await this._foreignRpcCall('get_outputs', [commitments]);
      return result;
    } catch (err) {
      throw this._rewrap(`Failed to get outputs: ${err.message}`, err);
    }
  }

  // Foreign get_kernel(excess, min_height, max_height): is this kernel on chain? Answers
  // { found: true, height } or { found: false } ONLY on a parsed node answer — {"Ok":…} or the
  // node's own {"Err":"NotFound"}. Anything else (transport, auth, envelope error, another Err)
  // throws, so a caller that refunds on "not found" can never refund on "could not look".
  // `minHeight` bounds the search from below: without it the node walks the whole kernel MMR
  // under its read lock. A NotFound only means "not on THIS node's chain": callers that act on
  // it check the node is synced first (WithdrawalScheduler._trustedNodeTip).
  async findKernel(excess, minHeight = null) {
    const min = Number.isInteger(minHeight) && minHeight >= 0 ? minHeight : null;
    try {
      const r = await this._foreignRpcCall('get_kernel', [String(excess), min, null]);
      return { found: true, height: r && r.height != null ? Number(r.height) : null };
    } catch (err) {
      if (err && err.nodeReplied === true && err.chainStatement === true && err.notFound === true) {
        return { found: false };
      }
      throw this._rewrap(`Failed to look up kernel: ${err.message}`, err);
    }
  }

  // Foreign get_outputs(commits, start_height, end_height, include_proof, include_merkle_proof):
  // which of these commitments are UNSPENT on chain right now. The node answers with the found
  // outputs only, so a commitment missing from the answer is spent or never existed. All five
  // params are sent: the node rejects a shorter positional list (WrongNumberOfArgs).
  // Returns a Set of lowercase commitments; throws unless the node answers with a list.
  async unspentOf(commits) {
    const list = (Array.isArray(commits) ? commits : [commits]).map((c) => String(c).toLowerCase());
    let r;
    try {
      r = await this._foreignRpcCall('get_outputs', [list, null, null, false, false]);
    } catch (err) {
      throw this._rewrap(`Failed to look up outputs: ${err.message}`, err);
    }
    if (!Array.isArray(r)) throw new Error('Failed to look up outputs: the answer is not a list');
    return new Set(r.map((o) => String((o && o.commit) || '').toLowerCase()).filter(Boolean));
  }

  // Foreign get_unconfirmed_transactions: does this node's tx pool hold a transaction carrying
  // this kernel excess? Matched on the serialised pool entries rather than one field path, so a
  // PoolEntry shape change can only make it answer true (refuse), never a silent false.
  // Throws when the node does not answer with a list.
  async mempoolHasKernel(excess) {
    let r;
    try {
      r = await this._foreignRpcCall('get_unconfirmed_transactions', []);
    } catch (err) {
      throw this._rewrap(`Failed to read the node tx pool: ${err.message}`, err);
    }
    if (!Array.isArray(r)) throw new Error('Failed to read the node tx pool: the answer is not a list');
    const needle = String(excess).toLowerCase();
    return { present: JSON.stringify(r).toLowerCase().includes(needle), size: r.length };
  }

  async validateChain() {
    try {
      const result = await this._ownerRpcCall('validate_chain', []);
      return result;
    } catch (err) {
      throw this._rewrap(`Chain validation failed: ${err.message}`, err);
    }
  }

  // Owner API get_connected_peers — the live inbound+outbound peer list. Each entry carries
  // { addr: "ip:port", direction, version, ... }. Used by the network-map peer-snapshot
  // collector, which geolocates each peer's IP to a COUNTRY ONLY (lib/geoip) and discards the
  // address. Returns [] on any error / unreachable node (caller treats empty as "skip").
  async getConnectedPeers() {
    try {
      const result = await this._ownerRpcCall('get_connected_peers', []);
      return Array.isArray(result) ? result : [];
    } catch (_) {
      return [];
    }
  }

  // Owner API get_peers with no address — the node's whole PEER STORE, not just its live
  // connections. This is where the network-map volume is: grin v5.5 `monitor_peers`
  // (servers/src/grin/seed.rs) probes up to 64 random disconnected Healthy peers plus 32–96
  // Unknown ones every ~20 s, a successful handshake writes `last_connected = now` and the
  // real user_agent (p2p/src/peers.rs `add_connected`), and once the node already holds
  // enough outbound peers that probe connection is DROPPED straight after — so those nodes
  // never show up in get_connected_peers at all. Entries with `last_connected: 0` are
  // gossip-only addresses the node never reached. Defunct rows are forgotten 14 days after
  // last_connected (core PEER_EXPIRATION_DAYS); Healthy ones persist. Each row:
  // { addr: "ip:port", flags: "Healthy"|"Defunct"|"Banned"|"Unknown", user_agent,
  //   last_connected: <unix s>, ... }. The arg is Option<SocketAddr>, so params is `[null]` —
  // NOT `[]`: easy-jsonrpc's get_rpc_args rejects a positional list whose length differs
  // from the declared arity (WrongNumberOfArgs) before serde ever sees the Option.
  async getPeerStore() {
    try {
      const result = await this._ownerRpcCall('get_peers', [null]);
      return Array.isArray(result) ? result : [];
    } catch (_) {
      return [];
    }
  }

  async _ownerRpcCall(method, params = []) {
    return this._authedCall(`${this.nodeUrl}/v2/owner`, method, params, 'secret');
  }

  async _foreignRpcCall(method, params = []) {
    return this._authedCall(`${this.nodeUrl}/v2/foreign`, method, params, 'foreignSecret');
  }

  // One retry, and only with a value that differs from the one this call sent. Comparing to
  // what was SENT matters: when calls overlap, another call may already have reloaded the
  // secret. The node refuses a call before running it, so repeating a refused
  // push_transaction cannot send it twice.
  async _authedCall(endpoint, method, params, field) {
    const sent = this[field];
    try {
      return await this._rpcCall(endpoint, method, params, sent);
    } catch (err) {
      if (err.transport !== 'auth') throw err;
      this._reloadSecret(field);
      if (this[field] === sent) throw err;
      return this._rpcCall(endpoint, method, params, this[field]);
    }
  }

  async _rpcCall(endpoint, method, params = [], secret = '') {
    const headers = {
      'Content-Type': 'application/json'
    };

    if (secret) {
      const credentials = Buffer.from(`grin:${secret}`).toString('base64');
      headers['Authorization'] = `Basic ${credentials}`;
    }

    const payload = {
      jsonrpc: '2.0',
      method,
      params,
      id: Math.random().toString(36).substring(7)
    };

    // Phase 1 — TRANSPORT. Anything that fails here means we never obtained a Grin
    // JSON-RPC answer: connection refused, timeout, a 401/403 from a wrong or unreadable
    // secret, a 5xx, or an nginx error page that isn't JSON. None of it says anything
    // about the chain, so it is tagged nodeReplied:false.
    let data;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        timeout: 10000
      });

      if (!response.ok) {
        // 401/403 here is the classic wrong-secret signature, NOT a missing block. The status
        // travels as a tag so classifyTransport() never has to read this message.
        const httpErr = new Error(`HTTP ${response.status}: ${response.statusText}`);
        httpErr.httpStatus = response.status;
        throw httpErr;
      }

      data = await response.json();
    } catch (err) {
      throw transportFailure(`RPC call ${method} failed: ${err.message}`, err);
    }

    // Phase 2 — the node answered. Its Err payload IS a statement about the chain,
    // so these carry nodeReplied:true (+ notFound where the node says so).
    if (data && data.error) {
      // Envelope layer — NOT a statement about the chain (chainStatement stays false).
      throw nodeReplyFailure(`RPC call ${method} failed: RPC error: ${data.error.message}`, data.error);
    }

    // `'Ok' in result`, not truthiness: the node serialises Rust Result<T,E> as {"Ok":T}, and a
    // legitimate T can be falsy — validate_chain and push_transaction both answer {"Ok":null}.
    // A truthiness test fell through both branches and returned the WRAPPER object instead of
    // the unwrapped value, which reads to the caller as a success carrying garbage.
    const res = data ? data.result : undefined;
    if (res && typeof res === 'object') {
      if (Object.prototype.hasOwnProperty.call(res, 'Ok')) return res.Ok;
      if (Object.prototype.hasOwnProperty.call(res, 'Err')) {
        throw nodeReplyFailure(
          `RPC call ${method} failed: RPC error: ${JSON.stringify(res.Err)}`, res.Err, true
        );
      }
    }

    return res;
  }
}

module.exports = GrinNodeAPI;
// Exposed for scripts/test-node-state.js.
module.exports.isNodeCmdline = isNodeCmdline;
module.exports.nodeProcessRunning = nodeProcessRunning;
module.exports.classifyTransport = classifyTransport;
