// Accio golden: the nostr phase — the rail through the page, against a relay
// and a Goblin peer that run here, on 127.0.0.1.
//
// Probe 11 holds the rail's verdicts at class level, with no socket. This
// phase turns the rail on the way a person does (Settings: the relay list,
// then "Enable Nostr") in a fresh profile and drives it over real WebSockets:
//
//   - a NIP-01 relay (with NIP-42 AUTH when asked, and the NIP-05 answer of a
//     name server), written here on Node's http server;
//   - a "Goblin peer": the vendored nostr-tools bundle in node:vm, Goblin's
//     PREAMBLE read from Goblin's own protocol.rs (build/test/vectors), and
//     Goblin's inbound rules (M3: one armour, mode 0) written here, not taken
//     from nostr_protocol.js.
//
// The page reaches them through NOSTR_SHIM, injected like RNG_SHIM: the page's
// WebSocket maps wss://relay.golden.invalid to the relay's port, and its fetch
// maps https://names.golden.invalid/ to the same port. The product's relay
// filter is untouched (it refuses IP literals, and keeps refusing them); the
// browser still resolves no host but 127.0.0.1.
//
// No stub node: the receive path asks the node only for the height, to check
// the S1's expiry, and skips that check while the height is unknown, which it
// is here. The send dialog needs a synced, funded wallet, so the send side is
// driven below the screens: the page's own rail and the app's own Api and
// Message objects (captured by a prototype hook), with a stand-in for the send
// screen's REPLACE handler.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const vm = require('vm');
const K = require('./keystore.js');

const HERE = __dirname;
const FIXTURES = path.join(HERE, 'fixtures');
const BUNDLE = path.resolve(HERE, '../../src/scripts/nostr-tools-2.26.1.js');
const GOBLIN_RS = path.resolve(HERE, '../../build/test/vectors/goblin_protocol.rs');
const RELAY_HOST = 'relay.golden.invalid';
const RELAY_URL = 'wss://' + RELAY_HOST;
// A second relay name for step 2b's change of relays; the shim maps it to the same server on another path.
const RELAY2_HOST = 'relay2.golden.invalid';
const RELAY2_URL = 'wss://' + RELAY2_HOST;
const NAMES_HOST = 'names.golden.invalid';
const EVIL_RELAY_URL = 'wss://evil.golden.invalid';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── the library, in a realm of its own ──────────────────────────────────────
function loadBundle() {
	const context = { TextEncoder, TextDecoder, URL, crypto: globalThis.crypto, console };
	context.globalThis = context;
	vm.createContext(context);
	vm.runInContext(fs.readFileSync(BUNDLE, 'utf8'), context, { filename: 'nostr-tools-2.26.1.js' });
	const realmJson = vm.runInContext('JSON', context);
	// The library tests an event's prototype, so an event it reads is made in its realm.
	return { NT: vm.runInContext('NostrTools', context), inRealm: (v) => realmJson.parse(JSON.stringify(v)) };
}

// Goblin's PREAMBLE, from Goblin's source (P13-1 pinned the file's sha256).
function goblinPreamble() {
	const m = fs.readFileSync(GOBLIN_RS, 'utf8').match(/pub const PREAMBLE: &str =\s*"([^"]*)";/);
	if (!m) throw new Error('nostr phase: no PREAMBLE in ' + GOBLIN_RS);
	return m[1];
}

// ── slatepack armour, read the way Goblin reads it ──────────────────────────
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s) {
	let n = 0n;
	for (const c of s) { const i = B58.indexOf(c); if (i < 0) throw new Error('base58'); n = n * 58n + BigInt(i); }
	let h = n.toString(16); if (h.length % 2) h = '0' + h;
	let z = 0; while (s[z] === '1') z++;
	return Buffer.concat([Buffer.alloc(z), n === 0n ? Buffer.alloc(0) : Buffer.from(h, 'hex')]);
}
function b58encode(buf) {
	let n = BigInt('0x' + (buf.toString('hex') || '0')), s = '';
	while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
	for (const b of buf) { if (b !== 0) break; s = '1' + s; }
	return s;
}
const sha256d = (b) => crypto.createHash('sha256').update(crypto.createHash('sha256').update(b).digest()).digest();
// An armour's binary data: a 4-byte checksum (double SHA-256 of the data), then the data.
function armourData(armour) {
	const start = armour.indexOf('.') + 1;
	const payload = armour.substring(start, armour.indexOf('.', start)).replace(/[>\n\r\t ]/g, '');
	const raw = b58decode(payload);
	const data = raw.subarray(4);
	return { data, checksumOk: sha256d(data).subarray(0, 4).equals(raw.subarray(0, 4)) };
}
// The armour with one data byte changed and the checksum made again (offset 2 is the mode).
function armourWithByte(armour, offset, value) {
	const data = Buffer.from(armourData(armour).data);
	data[offset] = value;
	const joined = Buffer.concat([sha256d(data).subarray(0, 4), data]);
	return 'BEGINSLATEPACK. ' + b58encode(joined).match(/.{1,15}/g).join(' ') + '. ENDSLATEPACK.';
}
// Goblin's inbound rules on a message's content (M3): exactly one armour, under 30 KiB, mode 0.
function goblinReads(content) {
	const armours = content.match(/BEGINSLATEPACK\.[\s\S]*?ENDSLATEPACK\./g) || [];
	if (Buffer.byteLength(content) > 32 * 1024) return { ok: false, why: 'content over 32 KiB' };
	if (armours.length !== 1) return { ok: false, why: `${armours.length} armours` };
	if (Buffer.byteLength(armours[0]) > 30 * 1024) return { ok: false, why: 'armour over 30 KiB' };
	const d = armourData(armours[0]);
	if (!d.checksumOk) return { ok: false, why: 'bad checksum' };
	if (d.data[2] !== 0) return { ok: false, why: `mode ${d.data[2]}` };
	return { ok: true, armour: armours[0] };
}

// ── a NIP-01 relay on a hand-written RFC 6455 server ───────────────────────
class Conn {
	constructor(socket, relay, role) {
		this.socket = socket; this.relay = relay; this.role = role;
		this.buf = Buffer.alloc(0); this.frag = []; this.subs = new Map(); this.authed = new Set();
		this.challenge = crypto.randomBytes(16).toString('hex'); this.open = true;
		socket.on('data', (d) => this.onData(d));
		socket.on('close', () => { this.open = false; relay.conns.delete(this); });
		socket.on('error', () => {});
	}
	frame(op, payload) {
		const p = Buffer.from(payload);
		let h;
		if (p.length < 126) h = Buffer.from([0x80 | op, p.length]);
		else if (p.length < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = 126; h.writeUInt16BE(p.length, 2); }
		else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(p.length), 2); }
		if (this.open) this.socket.write(Buffer.concat([h, p]));
	}
	send(msg) { this.frame(1, JSON.stringify(msg)); }
	close() { if (this.open) { this.frame(8, Buffer.alloc(0)); this.socket.end(); this.open = false; this.relay.conns.delete(this); } }
	onData(d) {
		this.buf = Buffer.concat([this.buf, d]);
		for (;;) {
			if (this.buf.length < 2) return;
			const fin = this.buf[0] & 0x80, op = this.buf[0] & 0x0f, masked = this.buf[1] & 0x80;
			let len = this.buf[1] & 0x7f, off = 2;
			if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
			else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
			const m = masked ? 4 : 0;
			if (this.buf.length < off + m + len) return;
			const payload = Buffer.from(this.buf.subarray(off + m, off + m + len));
			if (masked) { const k = this.buf.subarray(off, off + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= k[i & 3]; }
			this.buf = this.buf.subarray(off + m + len);
			if (op === 8) { this.close(); return; }
			if (op === 9) { this.frame(10, payload); continue; }
			if (op === 1 || op === 0) {
				this.frag.push(payload);
				if (fin) { const text = Buffer.concat(this.frag).toString('utf8'); this.frag = []; this.relay.onMessage(this, text); }
			}
		}
	}
}

class Relay {
	constructor(lib) {
		this.NT = lib.NT; this.inRealm = lib.inRealm;
		this.events = []; this.conns = new Set(); this.pageFrames = []; this.pageConnections = 0; this.pathConnections = {};
		this.auth = false; this.okDelayMs = 0; this.names = {}; this.nip05 = [];
		// Who may read gift wraps on the page's sockets: anyone (null), 'one key' as strfry serves them (a
		// subscription refused with AUTH and CLOSED until the connection has authenticated, the same challenge each
		// time, the first key kept), or 'nobody' as strfry without its serviceUrl set, the default: every answer refused.
		this.readers = null; this.wrapRequests = 0; this.answers = 0;
	}
	start() {
		this.server = http.createServer((req, res) => {
			const u = new URL(req.url, 'http://x');
			if (u.pathname === '/.well-known/nostr.json') {
				this.nip05.push(req.url);
				res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cache-Control': 'no-store' });
				res.end(JSON.stringify({ names: this.names }));
				return;
			}
			res.writeHead(404).end();
		});
		this.server.on('upgrade', (req, socket) => {
			const key = req.headers['sec-websocket-key'];
			const role = req.url === '/peer' ? 'peer' : 'page';
			const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
			socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
			const c = new Conn(socket, this, role);
			// The path names the relay the page asked for: /page is RELAY_URL, /page2 is RELAY2_URL.
			c.path = req.url;
			this.conns.add(c);
			if (role === 'page') { this.pageConnections++; this.pathConnections[c.path] = (this.pathConnections[c.path] || 0) + 1; if (this.auth) c.send(['AUTH', c.challenge]); }
		});
		return new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', () => resolve(this.server.address().port)); });
	}
	stop() { for (const c of [...this.conns]) { try { c.socket.destroy(); } catch { /* gone */ } } this.server.close(); }
	openPageSockets(p) { return [...this.conns].filter((c) => c.role === 'page' && c.open && (p === undefined || c.path === p)).length; }
	verify(ev) { try { return this.NT.verifyEvent(this.inRealm(ev)) === true; } catch { return false; } }
	matches(f, ev) {
		if (f.ids && !f.ids.includes(ev.id)) return false;
		if (f.kinds && !f.kinds.includes(ev.kind)) return false;
		if (f.authors && !f.authors.includes(ev.pubkey)) return false;
		if (typeof f.since === 'number' && ev.created_at < f.since) return false;
		if (typeof f.until === 'number' && ev.created_at > f.until) return false;
		for (const k of Object.keys(f)) if (k[0] === '#') { const vals = ev.tags.filter((t) => t[0] === k.slice(1)).map((t) => t[1]); if (!f[k].some((v) => vals.includes(v))) return false; }
		return true;
	}
	mayRead(conn, ev) { return conn.role === 'peer' || this.readers === null || ev.kind !== 1059 || ev.tags.some((t) => t[0] === 'p' && conn.authed.has(t[1])); }
	// Stores without checking: the peer's way of planting a forged event.
	plant(ev) { this.events.push(ev); this.broadcast(ev); }
	broadcast(ev) { for (const c of this.conns) for (const [id, fs2] of c.subs) if (fs2.some((f) => this.matches(f, ev)) && this.mayRead(c, ev)) c.send(['EVENT', id, ev]); }
	onMessage(conn, text) {
		if (conn.role === 'page') this.pageFrames.push(text);
		let msg; try { msg = JSON.parse(text); } catch { return; }
		if (!Array.isArray(msg)) return;
		const authed = conn.role === 'peer' || !this.auth || conn.authed.size > 0;
		if (msg[0] === 'EVENT') {
			const ev = msg[1];
			if (!ev || !this.verify(ev)) { conn.send(['OK', ev && ev.id, false, 'invalid: bad signature']); return; }
			if (!authed) { conn.send(['OK', ev.id, false, 'auth-required: this relay serves only who it knows']); return; }
			// A copy already held is sent on again: a second relay delivering the same wrap.
			if (!this.events.some((e) => e.id === ev.id)) this.events.push(ev);
			this.broadcast(ev);
			const ok = () => conn.send(['OK', ev.id, true, '']);
			if (this.okDelayMs) setTimeout(ok, this.okDelayMs); else ok();
		} else if (msg[0] === 'REQ') {
			const id = msg[1], filters = msg.slice(2);
			if (!authed) { conn.send(['CLOSED', id, 'auth-required: this relay serves only who it knows']); return; }
			if (conn.role === 'page' && filters.some((f) => (f.kinds || []).includes(1059))) {
				this.wrapRequests++;
				if (this.readers !== null && conn.authed.size === 0) { conn.send(['AUTH', conn.challenge]); conn.send(['CLOSED', id, 'ERROR: auth-required: requested filter requires authentication']); return; }
			}
			conn.subs.set(id, filters);
			for (const ev of this.events) if (filters.some((f) => this.matches(f, ev)) && this.mayRead(conn, ev)) conn.send(['EVENT', id, ev]);
			conn.send(['EOSE', id]);
		} else if (msg[0] === 'CLOSE') {
			conn.subs.delete(msg[1]);
		} else if (msg[0] === 'AUTH') {
			const ev = msg[1];
			this.answers++;
			if (this.readers === 'nobody') { conn.send(['OK', ev && ev.id, false, 'error: relay needs serviceUrl to be configured before AUTH can work']); return; }
			if (this.readers === 'one key' && conn.authed.size > 0) { conn.send(['OK', ev && ev.id, false, 'error: already authenticated']); return; }
			const tag = (n) => ((ev && ev.tags || []).find((t) => t[0] === n) || [])[1];
			const good = ev && ev.kind === 22242 && this.verify(ev) && tag('challenge') === conn.challenge && tag('relay') === RELAY_URL;
			if (good) { conn.authed.add(ev.pubkey); this.authEvents = (this.authEvents || []).concat([ev]); }
			conn.send(['OK', ev && ev.id, !!good, good ? '' : 'auth-required: bad answer']);
		}
	}
}

// ── the Goblin peer ─────────────────────────────────────────────────────────
class Peer {
	constructor(lib, port, label) {
		this.NT = lib.NT; this.inRealm = lib.inRealm; this.port = port;
		this.sk = Uint8Array.from(crypto.createHash('sha256').update('accio golden ' + label).digest());
		this.pk = this.NT.getPublicKey(this.sk);
		this.received = []; this.replyWith = null; this.replied = []; this.oks = new Map(); this.preamble = goblinPreamble();
	}
	async open() {
		this.ws = new WebSocket(`ws://127.0.0.1:${this.port}/peer`);
		await new Promise((res, rej) => { this.ws.addEventListener('open', res); this.ws.addEventListener('error', () => rej(new Error('peer: no socket'))); });
		this.ws.addEventListener('message', (m) => this.onMessage(JSON.parse(m.data)));
		this.ws.send(JSON.stringify(['REQ', 'wraps', { kinds: [1059], '#p': [this.pk] }]));
	}
	close() { try { this.ws.close(); } catch { /* closed */ } }
	publish(ev) {
		return new Promise((resolve) => { this.oks.set(ev.id, resolve); this.ws.send(JSON.stringify(['EVENT', ev])); setTimeout(() => resolve(false), 10000); });
	}
	relayList(urls, signer = this.sk, createdAt = Math.floor(Date.now() / 1000)) {
		return this.NT.finalizeEvent(this.inRealm({ kind: 10050, created_at: createdAt, tags: urls.map((u) => ['relay', u]), content: '' }), signer);
	}
	content(armour) { return this.preamble + '\n\n' + armour.trim(); }
	payment(armour, to) { return { kind: 14, content: this.content(armour), tags: [['p', to], ['goblin', '1']] }; }
	wrap(template, to, signer = this.sk) { return this.NT.nip59.wrapEvent(this.inRealm(template), signer, to); }
	onMessage(msg) {
		if (msg[0] === 'OK' && this.oks.has(msg[1])) { this.oks.get(msg[1])(msg[2] === true); this.oks.delete(msg[1]); return; }
		if (msg[0] !== 'EVENT' || msg[1] !== 'wraps') return;
		let rumor;
		try { rumor = this.NT.nip59.unwrapEvent(this.inRealm(msg[2]), this.sk); } catch (e) { this.received.push({ error: e.message }); return; }
		const read = rumor.kind === 14 ? goblinReads(rumor.content) : { ok: false, why: 'kind ' + rumor.kind };
		this.received.push({ from: rumor.pubkey, at: Date.now(), ...read });
		// Goblin answers a payment at once (M4: AutoReceive): the reply goes back as soon as the S1 is read.
		if (read.ok && this.replyWith) {
			const r = this.replyWith;
			const answer = this.payment(r.armour, rumor.pubkey);
			if (r.createdAt !== undefined) answer.created_at = r.createdAt;
			const w = this.wrap(answer, rumor.pubkey, r.signer || this.sk);
			// Each automatic reply's wrap ID, so a step can ask for the verdict on its own reply.
			this.replied.push(w.id);
			this.publish(w);
		}
	}
}

// ── the page side ───────────────────────────────────────────────────────────
function nostrShim(port) {
	return `(() => {
	const RealWebSocket = globalThis.WebSocket, realFetch = globalThis.fetch;
	const map = (url) => { try { const u = new URL(String(url)); if (u.protocol === 'wss:' && u.port === '') { if (u.hostname === ${JSON.stringify(RELAY_HOST)}) return 'ws://127.0.0.1:${port}/page'; if (u.hostname === ${JSON.stringify(RELAY2_HOST)}) return 'ws://127.0.0.1:${port}/page2'; } } catch (e) { /* not a URL */ } return url; };
	const Shimmed = function(url, protocols) { return (protocols === undefined) ? new RealWebSocket(map(url)) : new RealWebSocket(map(url), protocols); };
	Shimmed.prototype = RealWebSocket.prototype;
	for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Object.defineProperty(Shimmed, k, { value: RealWebSocket[k] });
	globalThis.WebSocket = Shimmed;
	globalThis.fetch = function(input, init) {
		try { const u = new URL(typeof input === 'string' ? input : input.url); if (u.protocol === 'https:' && u.hostname === ${JSON.stringify(NAMES_HOST)}) return realFetch('http://127.0.0.1:${port}' + u.pathname + u.search, init); } catch (e) { /* not a URL */ }
		return realFetch.apply(this, arguments);
	};
})();`;
}

// Hooks put in after boot: the rail control the app makes (its start() runs at
// every unlock) and every verdict the inbound pipeline gives.
const HOOKS_EXPR = `(() => {
	const g = window.__goldenNostr = { control: null, verdicts: [] };
	const start = NostrRailControl.prototype.start;
	NostrRailControl.prototype.start = function() { g.control = this; return start.apply(this, arguments); };
	const handle = NostrRail.prototype.handleWrap;
	NostrRail.prototype.handleWrap = function(wrap) { const v = handle.call(this, wrap); g.verdicts.push({ id: wrap && wrap.id, verdict: String(v) }); return v; };
	return true;
})()`;

const TX_COUNT_EXPR = `new Promise((resolve, reject) => {
	const r = indexedDB.open('Database');
	r.onerror = () => reject(new Error('no database'));
	r.onsuccess = () => { const db = r.result; const c = db.transaction(['Transactions']).objectStore('Transactions').count(); c.onsuccess = () => { db.close(); resolve(c.result); }; c.onerror = () => reject(new Error('no count')); };
})`;

async function nostrPhase(cdp, H, base, net, probesSrc) {
	const fails = [];
	const step = (name, f) => { for (const x of [].concat(f)) fails.push(`${name}: ${x}`); };
	const check = (name, ok, why) => { if (!ok) step(name, why); };
	const fx = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${net}.json`), 'utf8'));
	const ext = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'external.json'), 'utf8'))[net];
	const s1 = fx.interop.s1_slatepack.ok;
	const s2 = fs.readFileSync(path.join(FIXTURES, 'interop', `${net}_s2.slatepack`), 'utf8').trim();
	const lib = loadBundle();
	const NT = lib.NT;
	const relay = new Relay(lib);
	const port = await relay.start();
	const goblin = new Peer(lib, port, 'goblin peer ' + net);
	const stranger = new Peer(lib, port, 'stranger ' + net);
	const pubA = NT.nip19.decode(ext.nostr_npub_seed_a).data;
	const url = base + (net === 'testnet' ? '?Override+Network+Type=Testnet' : '');
	let tab;
	const ev = (e, wait = false) => K.evaluate(cdp, tab.sessionId, e, wait);
	const until = async (label, fn, ms = 30000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + label); await sleep(200); } };
	const verdictOf = (id) => until(`the verdict on wrap ${id.slice(0, 12)}`, async () => { const v = (await ev('window.__goldenNostr.verdicts')).filter((x) => x.id === id); return v.length ? v.map((x) => x.verdict) : null; }, 20000);
	const txCount = () => ev(TX_COUNT_EXPR, true);
	const idle = () => K.waitFor(cdp, tab.sessionId, 'an idle unlocked screen', (s) => s.unlocked && !s.message && s.recoverEnabled && !s.loading);
	const clickVisible = (sel) => ev(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find((b) => b.getClientRects().length > 0); if (!el) throw new Error('no visible ' + ${JSON.stringify(sel)}); el.click(); return true; })()`);
	// The messages the wallet shows on its own (a payment received), each answered with its OK as a person
	// would; their headings are returned. Its OK enables the screen again, which nothing else does.
	const acknowledge = async () => {
		const seen = [];
		for (;;) {
			const st = await K.state(cdp, tab.sessionId);
			if (!st.message) return seen;
			if (!st.message.enabled || st.loading) { await sleep(200); continue; }
			seen.push(st.message.heading);
			await ev(`(() => { const b = [...document.querySelectorAll('aside.message button')].find((x) => x.getClientRects().length > 0 && x.textContent.trim() === 'OK'); if (!b) throw new Error('no OK button'); b.click(); return true; })()`);
			await sleep(500);
		}
	};
	const toggle = async (setting) => { await idle(); await clickVisible('div.unlocked div.menu button.settings'); await idle(); await clickVisible(`div.setting[data-setting="${setting}"] div.value button`); await idle(); };
	const sent = { wraps: 0 };
	const deliver = async (wrapEvent) => { sent.wraps++; await goblin.publish(wrapEvent); return verdictOf(wrapEvent.id); };
	try {
		await goblin.open();
		await stranger.open();
		await goblin.publish(goblin.relayList([RELAY_URL]));
		tab = await H.openTab(cdp, H.RNG_SHIM + H.FIRST_VISIT_SHIM + H.CSP_SHIM + nostrShim(port));
		await cdp.send('Page.navigate', { url }, tab.sessionId);
		await until('the wallet to boot', async () => (await cdp.send('Runtime.evaluate', { expression: H.READY_EXPR, returnByValue: true }, tab.sessionId).catch(() => null) || { result: {} }).result.value === true, 120000);
		await ev(probesSrc);
		await ev(HOOKS_EXPR);
		await ev('__goldenRng.reseed("nostr-phase")');
		await K.createPassword(cdp, tab.sessionId);
		await K.recover(cdp, tab.sessionId, { role: 'a_grin', passphrase: K.SEED_A, bip39: false, word: null });

		// 1. Rail off (the default): no socket, no npub.
		await sleep(3000);
		check('1 rail off', relay.pageConnections === 0, `the relay saw ${relay.pageConnections} connection(s) from the page`);
		check('1 rail off', !(await ev(`!!document.querySelector('div.nostrStatus span.npub')`)), 'an npub is on screen');

		// 2. The relay list typed in Settings, then "Enable Nostr": each unlocked wallet publishes its kind-10050.
		await idle();
		await clickVisible('div.unlocked div.menu button.settings');
		await idle();
		await ev(`(() => { const el = document.querySelector('div.setting[data-setting="Nostr Relays"] input'); el.focus(); el.value = ${JSON.stringify(RELAY_URL)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.blur(); return true; })()`);
		await idle();
		check('2 relay typed, rail off', relay.pageConnections === 0, 'a socket opened before Nostr was enabled');
		await toggle('Enable Nostr');
		const lists = await until('two kind-10050 lists', async () => { const l = relay.events.filter((e) => e.kind === 10050 && e.pubkey !== goblin.pk); return l.length >= 2 ? l : null; });
		for (const l of lists) check('2 enable', JSON.stringify(l.tags) === JSON.stringify([['relay', RELAY_URL]]) && l.content === '' && relay.verify(l), `a kind-10050 that is not [relay ${RELAY_URL}]: ${JSON.stringify(l).slice(0, 200)}`);
		check('2 enable', lists.some((l) => l.pubkey === pubA), `no kind-10050 from seed A's npub ${ext.nostr_npub_seed_a}`);
		check('2 enable', await until('the npub line', () => ev(`[...document.querySelectorAll('div.nostrStatus span.npub')].map((e) => e.textContent).includes(${JSON.stringify(ext.nostr_npub_seed_a)})`)), 'seed A\'s npub is not on screen');
		const kpA = await ev(`(() => { const r = window.__goldenNostr.control.getRail(); for (const [kp, id] of r.identities) if (id.publicKey === ${JSON.stringify(pubA)}) return kp; return null; })()`);
		check('2 enable', kpA !== null, 'the rail has no identity for seed A');

		// 2b. The relays changed while Nostr is on: each wallet publishes a kind-10050 naming the new relay, every
		//     socket to the old one closes and none opens again. Then back to the first relay, the same way, for
		//     the steps after this one.
		const walletKeys = new Set(lists.map((l) => l.pubkey));
		const typeRelays = async (u) => {
			await idle();
			await clickVisible('div.unlocked div.menu button.settings');
			await idle();
			await ev(`(() => { const el = document.querySelector('div.setting[data-setting="Nostr Relays"] input'); el.focus(); el.value = ${JSON.stringify(u)}; el.dispatchEvent(new Event('input', { bubbles: true })); el.blur(); return true; })()`);
			await idle();
		};
		const listsNaming = (u) => relay.events.filter((e) => e.kind === 10050 && walletKeys.has(e.pubkey) && JSON.stringify(e.tags) === JSON.stringify([['relay', u]]));
		const moveRelays = async (label, to, from, toPath, fromPath) => {
			const had = new Map([...walletKeys].map((k) => [k, listsNaming(to).filter((e) => e.pubkey === k).length]));
			await typeRelays(to);
			const fresh = await until(`a new kind-10050 naming ${to} from each wallet`, async () => ([...walletKeys].every((k) => listsNaming(to).filter((e) => e.pubkey === k).length > had.get(k)) ? true : null), 20000).catch(() => false);
			const published = [...walletKeys].filter((k) => listsNaming(to).filter((e) => e.pubkey === k).length > had.get(k)).length;
			check(label, fresh, `${published} of ${walletKeys.size} wallet(s) published a kind-10050 naming ${to}`);
			check(label, listsNaming(to).every((l) => l.content === '' && relay.verify(l)), `a kind-10050 naming ${to} with content or a bad signature`);
			const closed = await until(`the sockets to ${from} to close`, async () => relay.openPageSockets(fromPath) === 0, 10000).catch(() => false);
			check(label, closed, `${relay.openPageSockets(fromPath)} socket(s) still open to ${from}`);
			const opened = await until(`a socket to ${to}`, async () => relay.openPageSockets(toPath) > 0, 10000).catch(() => false);
			check(label, opened, `no socket to ${to}`);
			const before = relay.pathConnections[fromPath] || 0;
			await sleep(3000);
			check(label, (relay.pathConnections[fromPath] || 0) === before, `a socket opened to ${from} after the change`);
		};
		await moveRelays('2b relays changed', RELAY2_URL, RELAY_URL, '/page2', '/page');
		await moveRelays('2b relays changed back', RELAY_URL, RELAY2_URL, '/page', '/page2');

		// 3. Payments that must not be received: each its verdict, and no transaction.
		const now = Math.floor(Date.now() / 1000);
		const strangerKey = stranger.sk;
		const rumorG = NT.nip59.createRumor(lib.inRealm(goblin.payment(s1, pubA)), goblin.sk);
		const stringTime = { kind: 14, content: goblin.content(s1), tags: [['p', pubA]], created_at: String(now), pubkey: goblin.pk, id: 'ab'.repeat(32) };
		const old = goblin.payment(s1, pubA); old.created_at = now - 25 * 60 * 60;
		const refused = {
			mode_1: [goblin.wrap(goblin.payment(armourWithByte(s1, 2, 1), pubA), pubA), 'drop: mode'],
			two_armours: [goblin.wrap({ kind: 14, content: goblin.content(s1 + '\n\n' + s1), tags: [['p', pubA], ['goblin', '1']] }, pubA), 'drop: slatepack'],
			author_not_signer: [NT.nip59.createWrap(NT.nip59.createSeal(rumorG, strangerKey, pubA), pubA), 'drop: unwrap'],
			age_25_hours: [goblin.wrap(old, pubA), 'drop: age'],
			string_created_at: [NT.nip59.createWrap(NT.nip59.createSeal(lib.inRealm(stringTime), goblin.sk, pubA), pubA), 'drop: shape'],
		};
		for (const [name, [w, want]] of Object.entries(refused)) {
			const v = await deliver(w);
			check('3 refused ' + name, JSON.stringify(v) === JSON.stringify([want]), `verdict ${JSON.stringify(v)}, expected ["${want}"]`);
		}
		await sleep(3000);
		check('3 refused', (await txCount()) === 0, `${await txCount()} transaction(s) recorded`);

		// 4. The interop S1 from the peer: received, answered with a plain S2 the peer reads by Goblin's rules,
		//    which B finalizes with the receiver's signature.
		const payment = goblin.wrap(goblin.payment(s1, pubA), pubA);
		check('4 payment', JSON.stringify(await deliver(payment)) === '["receive"]', 'not received');
		const reply = await until('the S2 at the peer', async () => goblin.received.find((r) => r.from === pubA), 60000).catch((e) => ({ error: e.message }));
		check('4 payment', reply.ok === true, `the peer refused the reply: ${JSON.stringify(reply).slice(0, 200)}`);
		if (reply.ok) {
			const fin = await ev(`window.__goldenNostrInterop.finalize(${JSON.stringify(reply.armour)})`, true).catch((e) => ({ error: e.message }));
			check('4 payment', fin.receiver_signature_present === true, `B's finalize of the reply: ${JSON.stringify(fin).slice(0, 200)}`);
			const header = armourData(reply.armour).data;
			check('4 payment', reply.armour !== s2, 'the reply is grin-wallet\'s stored S2, not Accio\'s');
			check('4 payment', header.length > 0, 'empty reply');
		}
		check('4 payment', (await until('one transaction', async () => ((await txCount()) === 1 ? 1 : null), 30000).catch(() => 0)) === 1, `${await txCount()} transaction(s), expected 1`);
		await until('the payment received message', async () => (await K.state(cdp, tab.sessionId)).message, 30000).catch(() => null);
		const shown4 = await acknowledge();
		check('4 payment', JSON.stringify(shown4) === '["Payment Received"]', `the wallet showed ${JSON.stringify(shown4)}, expected one "Payment Received"`);
		await idle();

		// 5. The same wrap again (a second relay): seen, no second transaction; a new wrap of the same S1 (a
		//    Goblin re-send): received, and the slate ID makes it harmless.
		// Step 4's verdict on this wrap is already recorded, so wait for the second.
		sent.wraps++;
		await goblin.publish(payment);
		const again = await until('the second verdict on the same wrap', async () => { const v = (await ev('window.__goldenNostr.verdicts')).filter((x) => x.id === payment.id); return v.length >= 2 ? v.map((x) => x.verdict) : null; }, 20000).catch(() => 'none');
		check('5 same wrap', JSON.stringify(again) === '["receive","drop: seen"]', `verdicts ${JSON.stringify(again)}`);
		const resend = await deliver(goblin.wrap(goblin.payment(s1, pubA), pubA));
		check('5 re-send', JSON.stringify(resend) === '["receive"]', `verdict ${JSON.stringify(resend)}`);
		await sleep(4000);
		check('5 same wrap / re-send', (await txCount()) === 1, `${await txCount()} transaction(s), expected 1`);
		const shown5 = await acknowledge();
		check('5 same wrap / re-send', shown5.length === 0, `the wallet showed ${JSON.stringify(shown5)} for a payment it already had`);
		await idle();

		// 5a. A forged copy of a payment's wrap, its ID on another content, comes first, as a hostile relay would send
		//     it: the real wrap is still received. Then the rail forgets that wrap, as it does once 10,000 newer ones
		//     came: sent again it is opened again, and the wallet refuses the slate it already has.
		const verdictsOf = async (id, count) => until(`${count} verdict(s)`, async () => { const v = (await ev('window.__goldenNostr.verdicts')).filter((x) => x.id === id).map((x) => x.verdict); return v.length >= count ? v : null; }, 10000).catch((e) => e.message);
		const genuine = goblin.wrap(goblin.payment(s1, pubA), pubA);
		relay.plant({ ...genuine, content: genuine.content.slice(4) });
		await verdictsOf(genuine.id, 1);
		relay.events = relay.events.filter((e) => e.id !== genuine.id);
		sent.wraps++;
		await goblin.publish(genuine);
		const v5a = await verdictsOf(genuine.id, 2);
		check('5a forged copy first', JSON.stringify(v5a) === '["drop: unwrap","receive"]', `verdicts ${JSON.stringify(v5a)}`);
		await ev(`(() => { const seen = window.__goldenNostr.control.getRail().seenWraps; for (const id of [...seen]) if (id !== ${JSON.stringify(genuine.id)}) seen.delete(id); return true; })()`);
		await ev('(() => { window.__goldenMaximum = Object.getOwnPropertyDescriptor(NostrRail, "MAXIMUM_SEEN_WRAPS"); Object.defineProperty(NostrRail, "MAXIMUM_SEEN_WRAPS", { configurable: true, get: () => 2 }); return true; })()');
		for (let i = 0; i < 2; i++) await deliver(goblin.wrap({ kind: 1, content: 'newer ' + i, tags: [['p', pubA]] }, pubA));
		sent.wraps++;
		await goblin.publish(genuine);
		const v5d = await verdictsOf(genuine.id, 3);
		check('5a forgotten wrap', JSON.stringify(v5d) === '["drop: unwrap","receive","receive"]', `verdicts ${JSON.stringify(v5d)}`);
		await ev('(() => { if (window.__goldenMaximum) Object.defineProperty(NostrRail, "MAXIMUM_SEEN_WRAPS", window.__goldenMaximum); else delete NostrRail.MAXIMUM_SEEN_WRAPS; return true; })()');
		await sleep(4000);
		const shown5a = await acknowledge();
		check('5a no second receive', (await txCount()) === 1 && shown5a.length === 0, `${await txCount()} transaction(s), expected 1; the wallet showed ${JSON.stringify(shown5a)}`);
		await idle();

		// 5b. A lock during a receive: another S1; once the wallet built its reply, and before the responder sends
		//     it, the Lock button is pressed and the reply waits until the rail is gone. The responder refuses, so
		//     no reply and no record. Unlocked again with Nostr on, the catch-up reads the payment and receives it.
		const midS1 = await ev(`(async () => {
			const sent = await window.__goldenNostrInterop.s1('mid-receive');
			const P = NostrResponder.prototype, orig = P.respondWithData, control = window.__goldenNostr.control;
			P.respondWithData = function(index, response) {
				P.respondWithData = orig;
				const self = this;
				document.querySelector('div.unlocked div.menu button.lock').click();
				return new Promise((resolve) => { const t0 = Date.now(); const t = setInterval(() => { if (control.getRail() === null || Date.now() - t0 > 20000) { clearInterval(t); window.__goldenNostr.midReceive = control.getRail() === null ? 'locked' : 'not locked'; resolve(orig.call(self, index, response)); } }, 20); });
			};
			return sent.s1_slatepack;
		})()`, true);
		const peerBefore = goblin.received.length;
		check('5b lock mid-receive', JSON.stringify(await deliver(goblin.wrap(goblin.payment(midS1, pubA), pubA))) === '["receive"]', 'not received');
		const locked = await until('the lock mid-receive', async () => ev('window.__goldenNostr.midReceive || null'), 30000).catch(() => 'never');
		await K.waitFor(cdp, tab.sessionId, 'the unlock screen', (st) => st.unlock && !st.message);
		await sleep(3000);
		check('5b lock mid-receive', locked === 'locked' && (await txCount()) === 1 && goblin.received.length === peerBefore, `${locked}, ${await txCount()} transaction(s), ${goblin.received.length - peerBefore} reply(ies) at the peer`);
		// The catch-up can receive before the unlock settles, so its message may be the unlock's answer.
		await K.unlock(cdp, tab.sessionId).catch((e) => { if (!/unlock answered "Payment Received"/.test(e.message)) throw e; });
		const caught = await until('the payment received by the catch-up', async () => ((await txCount()) === 2 && goblin.received.length > peerBefore), 60000).catch(() => false);
		check('5b catch-up', caught, `${await txCount()} transaction(s), ${goblin.received.length - peerBefore} reply(ies) at the peer after the unlock`);
		await until('the payment received message', async () => (await K.state(cdp, tab.sessionId)).message, 30000).catch(() => null);
		const shownCaught = await acknowledge();
		check('5b catch-up', JSON.stringify(shownCaught) === '["Payment Received"]', `the wallet showed ${JSON.stringify(shownCaught)}, expected one "Payment Received"`);
		await idle();

		// 6. Sending, through the page's own rail: registered before it is published (the relay holds its OK
		//    back, so the peer's immediate reply comes first), the reply only from the key paid, once, and held
		//    while a file is picked.
		const pageSend = (name, body) => ev(`(async () => {
			const g = window.__goldenNostr, rail = g.control.getRail(), out = { delivered: [] }, v0 = g.verdicts.length;
			const sent = await window.__goldenNostrInterop.s1();
			const started = rail.startSend(${JSON.stringify(kpA)}, ${JSON.stringify(goblin.pk)}, sent.s1_slatepack);
			const ps = started.pendingSend;
			const s2 = ${JSON.stringify(s2)};
			const wait = (ms) => new Promise((r) => setTimeout(r, ms));
			${body}
			ps.remove();
			out.pending = rail.pendingSends.size;
			return out;
		})()`, true).catch((e) => ({ error: e.message }));
		relay.okDelayMs = 1500;
		goblin.replyWith = { armour: s2 };
		const r6a = await pageSend('reply', `
			ps.bind((a) => out.delivered.push(a === s2));
			out.accepted = await ps.getDelivery();
			for (let i = 0; i < 50 && out.delivered.length === 0; i++) await wait(100);`);
		check('6 reply', JSON.stringify(r6a.delivered) === '[true]', `delivered ${JSON.stringify(r6a)}`);
		check('6 reply', r6a.accepted === true, `the relay's OK was not seen: ${JSON.stringify(r6a.accepted)}`);
		check('6 reply', r6a.pending === 0, 'the send was not removed');
		const replyVerdicts = (await ev('window.__goldenNostr.verdicts')).slice(-1).map((x) => x.verdict);
		check('6 reply', JSON.stringify(replyVerdicts) === '["reply"]', `the reply's verdict: ${JSON.stringify(replyVerdicts)}`);
		goblin.replyWith = { armour: s2, signer: strangerKey };
		const r6b = await pageSend('wrong sender', `
			ps.bind((a) => out.delivered.push(a === s2));
			await ps.getDelivery();
			for (let i = 0; i < 30; i++) await wait(100);`);
		check('6 wrong sender', JSON.stringify(r6b.delivered) === '[]', `a reply from another key was delivered: ${JSON.stringify(r6b)}`);
		const wrongVerdicts = (await ev('window.__goldenNostr.verdicts')).slice(-1).map((x) => x.verdict);
		check('6 wrong sender', JSON.stringify(wrongVerdicts) === '["drop: wrong sender"]', `verdict ${JSON.stringify(wrongVerdicts)}`);
		goblin.replyWith = { armour: s2 };
		const r6c = await pageSend('pick cancelled', `
			ps.bind((a) => out.delivered.push(a === s2));
			ps.startFilePick();
			await ps.getDelivery();
			for (let i = 0; i < 30; i++) await wait(100);
			out.during = out.delivered.length;
			ps.endFilePick(false);`);
		check('6 pick cancelled', r6c.during === 0 && JSON.stringify(r6c.delivered) === '[true]', `held ${r6c.during}, delivered ${JSON.stringify(r6c.delivered)}`);
		const r6d = await pageSend('pick chosen', `
			ps.bind((a) => out.delivered.push(a === s2));
			ps.startFilePick();
			await ps.getDelivery();
			for (let i = 0; i < 30; i++) await wait(100);
			ps.endFilePick(true);
			await wait(300);`);
		check('6 pick chosen', JSON.stringify(r6d.delivered) === '[]', `a reply was delivered after a file was chosen: ${JSON.stringify(r6d)}`);
		// 6f. A file chosen before the reply comes (the file is still being read): the file won, so the reply is
		//     dropped as consumed, never delivered.
		const replied6f = goblin.replied.length;
		const r6f = await pageSend('reply after a file was chosen', `
			ps.bind((a) => out.delivered.push(a === s2));
			ps.startFilePick();
			ps.endFilePick(true);
			await ps.getDelivery();
			for (let i = 0; i < 30; i++) await wait(100);`);
		const v6f = goblin.replied.length > replied6f ? await verdictOf(goblin.replied[goblin.replied.length - 1]).catch(() => 'none') : 'no reply sent';
		check('6f file chosen first', JSON.stringify(r6f.delivered) === '[]' && JSON.stringify(v6f) === '["drop: consumed"]', `delivered ${JSON.stringify(r6f.delivered)}, the reply's verdict ${JSON.stringify(v6f)}, expected ["drop: consumed"]`);
		// 6g. A reply dated far from this browser's clock, as when that clock is wrong: the send it answers takes it.
		//     Step 3 holds the same age against a payment.
		goblin.replyWith = { armour: s2, createdAt: Math.floor(Date.now() / 1000) - 25 * 60 * 60 };
		const r6g = await pageSend('reply with another clock', `
			ps.bind((a) => out.delivered.push(a === s2));
			await ps.getDelivery();
			for (let i = 0; i < 50 && out.delivered.length === 0; i++) await wait(100);`);
		check('6g another clock', JSON.stringify(r6g.delivered) === '[true]', `delivered ${JSON.stringify(r6g.delivered)}, verdict ${JSON.stringify(await verdictOf(goblin.replied[goblin.replied.length - 1]).catch(() => 'none'))}`);
		goblin.replyWith = { armour: s2 };
		// 6e. A reply held across a stop: it comes during a file pick, then the rail stops as a lock stops it; the
		//     pick ending and the dialog binding afterwards deliver nothing. The rail is then started again, as an
		//     unlock starts it, and its catch-up (every wrap read again) is left to settle.
		const r6e = await pageSend('held across a stop', `
			ps.startFilePick();
			for (let i = 0; i < 100 && !g.verdicts.slice(v0).some((x) => x.verdict === 'held'); i++) await wait(100);
			out.held = g.verdicts.slice(v0).some((x) => x.verdict === 'held');
			g.control.stop();
			ps.endFilePick(false);
			ps.bind((a) => out.delivered.push(a === s2));
			await wait(500);`);
		check('6e held across a stop', r6e.held === true && JSON.stringify(r6e.delivered) === '[]', `held ${r6e.held}, delivered ${JSON.stringify(r6e.delivered)} after the rail stopped`);
		goblin.replyWith = null;
		await ev('window.__goldenNostr.control.start()', true);
		const restarted = await until('the rail running again', async () => (await ev('(() => { const r = window.__goldenNostr.control.getRail(); return r !== null && r.isRunning(); })()')) && relay.openPageSockets('/page') > 0, 20000).catch(() => false);
		check('6e held across a stop', restarted, 'the rail did not start again');
		let settled = -1;
		await until('the catch-up to settle', async () => { const n = (await ev('window.__goldenNostr.verdicts.length')); if (n === settled) return true; settled = n; await sleep(2000); return null; }, 60000).catch(() => null);
		relay.okDelayMs = 0;

		// 7. The send dialog's own code (api.js's modal branch), driven with the app's Api and Message: the
		//    reply over Nostr ends the dialog as a response file would; Cancel removes the send.
		goblin.replyWith = { armour: s2 };
		const apiCall = (cancel) => ev(`(async () => {
			const control = window.__goldenNostr.control, wallets = control.wallets, api = wallets.api, message = api.message;
			const sent = await window.__goldenNostrInterop.s1();
			const wallet = wallets.getWallet(${JSON.stringify(kpA)});
			$(message).on(Message.REPLACE_EVENT + '.golden', function(event, type) {
				if (type === Api.GET_TRANSACTION_RESPONSE_MESSAGE) {
					message.show('Golden Nostr', 'golden', true, function() {}, Language.getDefaultTranslation('Cancel'), 'Open Response File', true, Message.VISIBLE_STATE_UNLOCKED);
				}
			});
			const out = {};
			const call = api.getSlateResponse(${JSON.stringify(NT.nip19.npubEncode(goblin.pk))}, wallet, sent.s1, Consensus.getNetworkType() === Consensus.MAINNET_NETWORK_TYPE, true, function() { return false; });
			${cancel ? `const cancelButton = () => [...document.querySelectorAll('aside.message:not(.hide) button')].filter((b) => b.getClientRects().length > 0)[0];
			for (let i = 0; i < 200 && !(cancelButton() && !cancelButton().disabled && document.querySelector('aside.message h2').textContent === 'Golden Nostr'); i++) await new Promise((r) => setTimeout(r, 100));
			out.pendingWhileOpen = control.getRail().pendingSends.size;
			out.cancelText = cancelButton() ? cancelButton().textContent.trim() : null;
			cancelButton().click();` : ''}
			try {
				const s = await Promise.race([call, new Promise((r, j) => setTimeout(() => j(new Error('no answer in 60 s')), 60000))]);
				out.id = Common.toHexString(s.getId().getData());
				out.receiverSignature = s.getReceiverSignature() !== Slate.NO_RECEIVER_SIGNATURE;
			} catch (e) {
				out.rejected = (e === Common.CANCELED_ERROR) ? 'canceled' : String(e && e.message || e);
			}
			$(message).off(Message.REPLACE_EVENT + '.golden');
			message.hide();
			out.pending = control.getRail().pendingSends.size;
			out.wantId = Common.toHexString(sent.s1.getId().getData());
			return out;
		})()`, true).catch((e) => ({ error: e.message }));
		const r7 = await apiCall(false);
		check('7 dialog reply', r7.id === r7.wantId && r7.receiverSignature === true && r7.pending === 0, JSON.stringify(r7));
		goblin.replyWith = null;
		const r7c = await apiCall(true);
		check('7 dialog cancel', r7c.rejected === 'canceled' && r7c.cancelText === 'Cancel' && r7c.pendingWhileOpen === 1 && r7c.pending === 0, JSON.stringify(r7c));
		const late = await deliver(goblin.wrap(goblin.payment(s2, pubA), pubA));
		check('7 dialog cancel', JSON.stringify(late) === '["drop: no send"]', `a reply after Cancel: ${JSON.stringify(late)}`);
		await idle();

		// 7d. api.js's own file pickers, opened by clicking "Open Response File" (a click with a user gesture). The
		//     input branch runs with showOpenFilePicker hidden, under CDP's file chooser interception, which keeps
		//     the chooser open until the test fills or cancels it. The showOpenFilePicker branch runs with a
		//     stand-in picker the test settles, because CDP aborts that picker at once (measured: AbortError
		//     within 50 ms) and cannot fill it. In each: a reply that comes while the picker is open is held;
		//     a cancel delivers it once and the reply ends the dialog; a chosen S2 file ends the dialog and the
		//     held reply is never delivered. A chosen file that is no response ends the dialog too: the dialog
		//     never offers a second pick.
		const refusedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'accio-golden-7d-'));
		const refusedFile = path.join(refusedDir, 'not_a_response.txt');
		fs.writeFileSync(refusedFile, 'This file is not a response.\n');
		const s2File = path.join(FIXTURES, 'interop', `${net}_s2.slatepack`);
		try {
			await ev(`(() => { const g = window.__goldenNostr; g.deliveries = 0; window.__goldenRealFsa = window.showOpenFilePicker; const bind = NostrPendingSend.prototype.bind; NostrPendingSend.prototype.bind = function(deliver) { return bind.call(this, function(slatepack) { g.deliveries++; return deliver(slatepack); }); }; return true; })()`);
			const choosers = [];
			cdp.on((m) => { if (m.sessionId === tab.sessionId && m.method === 'Page.fileChooserOpened') choosers.push(m.params); });
			await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true }, tab.sessionId);
			const npub = NT.nip19.npubEncode(goblin.pk);
			const pickCase = async (name, picker, ending) => {
				const label = '7d ' + name;
				await ev(`(async () => {
					const control = window.__goldenNostr.control, wallets = control.wallets, api = wallets.api, message = api.message;
					const d = window.__golden7d = { settled: false, deliveries: window.__goldenNostr.deliveries };
					window.showOpenFilePicker = ${picker === 'input' ? 'undefined' : 'function() { return new Promise((resolve, reject) => { d.picker = { resolve, reject }; }); }'};
					const sent = await window.__goldenNostrInterop.s1();
					d.wantId = Common.toHexString(sent.s1.getId().getData());
					$(message).on(Message.REPLACE_EVENT + '.golden', function(event, type) {
						if (type === Api.GET_TRANSACTION_RESPONSE_MESSAGE) {
							message.show('Golden Nostr', 'golden', true, function() {}, Language.getDefaultTranslation('Cancel'), 'Open Response File', true, Message.VISIBLE_STATE_UNLOCKED);
						}
					});
					api.getSlateResponse(${JSON.stringify(npub)}, wallets.getWallet(${JSON.stringify(kpA)}), sent.s1, Consensus.getNetworkType() === Consensus.MAINNET_NETWORK_TYPE, true, function() { return false; }).then(function(s) {
						d.id = Common.toHexString(s.getId().getData());
						d.receiverSignature = s.getReceiverSignature() !== Slate.NO_RECEIVER_SIGNATURE;
						d.settled = true;
					}, function(e) {
						d.rejected = (e === Common.CANCELED_ERROR) ? 'canceled' : String(e && e.message || e);
						d.settled = true;
					});
					const second = () => [...document.querySelectorAll('aside.message:not(.hide) button')].filter((b) => b.getClientRects().length > 0)[1];
					for (let i = 0; i < 200 && !(second() && !second().disabled && document.querySelector('aside.message h2').textContent === 'Golden Nostr'); i++) await new Promise((r) => setTimeout(r, 100));
					return true;
				})()`, true);
				const choosersBefore = choosers.length;
				const click = await cdp.send('Runtime.evaluate', { expression: `(() => { const b = [...document.querySelectorAll('aside.message:not(.hide) button')].filter((x) => x.getClientRects().length > 0)[1]; if (!b || b.disabled) throw new Error('no enabled second button'); b.click(); return b.textContent.trim(); })()`, returnByValue: true, userGesture: true }, tab.sessionId);
				if (click.exceptionDetails) throw new Error(`${label}: ${click.exceptionDetails.exception ? click.exceptionDetails.exception.description : click.exceptionDetails.text}`);
				check(label, click.result.value === 'Open Response File', `the second button reads ${JSON.stringify(click.result.value)}`);
				const open = picker === 'input'
					? await until('the file chooser', async () => (choosers.length > choosersBefore ? choosers[choosers.length - 1] : null), 10000).catch(() => null)
					: await until('the stand-in picker', () => ev('!!(window.__golden7d && window.__golden7d.picker)'), 10000).catch(() => null);
				if (!open) { step(label, 'the picker did not open'); return null; }
				const reply = goblin.wrap(goblin.payment(s2, pubA), pubA);
				sent.wraps++;
				await goblin.publish(reply);
				const verdict = await verdictOf(reply.id).catch(() => 'none');
				await sleep(1000);
				const during = await ev('({ settled: window.__golden7d.settled, deliveries: window.__goldenNostr.deliveries - window.__golden7d.deliveries })');
				check(label, JSON.stringify(verdict) === '["held"]' && during.settled === false && during.deliveries === 0, `while the picker is open: the reply's verdict ${JSON.stringify(verdict)} (expected ["held"]), ${during.deliveries} delivered, dialog ${during.settled ? 'ended' : 'open'}`);
				if (picker === 'input') {
					if (ending === 'cancel') {
						// The browser fires "cancel" on the input when its chooser is dismissed (measured with interception's cancel option).
						const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: open.backendNodeId }, tab.sessionId);
						await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId, functionDeclaration: 'function() { this.dispatchEvent(new Event("cancel", { bubbles: true })); }' }, tab.sessionId);
					} else {
						await cdp.send('DOM.setFileInputFiles', { files: [ending === 'file' ? s2File : refusedFile], backendNodeId: open.backendNodeId }, tab.sessionId);
					}
				} else if (ending === 'cancel') {
					await ev('window.__golden7d.picker.reject(new DOMException("The user aborted a request.", "AbortError")), true');
				} else {
					await ev(`window.__golden7d.picker.resolve([{ getFile: () => Promise.resolve(new File([${JSON.stringify(s2)}], 'response.slatepack')) }]), true`);
				}
				const ended = await until('the dialog to end', () => ev('window.__golden7d.settled'), 60000).catch(() => false);
				const d = await ev(`(() => {
					const control = window.__goldenNostr.control, api = control.wallets.api, message = api.message, d = window.__golden7d;
					$(message).off(Message.REPLACE_EVENT + '.golden');
					message.hide();
					// A chosen file leaves the loading shown by the click; the send screen hides it once the send ends.
					api.application.hideLoading();
					return { id: d.id, wantId: d.wantId, receiverSignature: d.receiverSignature, rejected: d.rejected, deliveries: window.__goldenNostr.deliveries - d.deliveries, pending: control.getRail().pendingSends.size };
				})()`);
				d.ended = ended;
				d.choosers = choosers.length - choosersBefore;
				await idle();
				return d;
			};
			const finalized = (d) => d && d.ended === true && d.id === d.wantId && d.receiverSignature === true && d.pending === 0;
			const c1 = await pickCase('input, cancelled', 'input', 'cancel');
			check('7d input, cancelled', finalized(c1) && c1.deliveries === 1, `the held reply must be delivered once and end the dialog: ${JSON.stringify(c1)}`);
			const c2 = await pickCase('input, S2 file chosen', 'input', 'file');
			check('7d input, S2 file chosen', finalized(c2) && c2.deliveries === 0, `the file must end the dialog and the held reply never be delivered: ${JSON.stringify(c2)}`);
			const c3 = await pickCase('input, a file that is no response', 'input', 'refused');
			check('7d input, a file that is no response', c3 && c3.ended === true && c3.rejected !== undefined && c3.rejected !== 'canceled' && c3.deliveries === 0 && c3.pending === 0 && c3.choosers === 1, `the dialog must end on the file's error, with one chooser and nothing delivered: ${JSON.stringify(c3)}`);
			const c4 = await pickCase('showOpenFilePicker, cancelled', 'fsa', 'cancel');
			check('7d showOpenFilePicker, cancelled', finalized(c4) && c4.deliveries === 1, `the held reply must be delivered once and end the dialog: ${JSON.stringify(c4)}`);
			const c5 = await pickCase('showOpenFilePicker, S2 file chosen', 'fsa', 'file');
			check('7d showOpenFilePicker, S2 file chosen', finalized(c5) && c5.deliveries === 0, `the file must end the dialog and the held reply never be delivered: ${JSON.stringify(c5)}`);
			console.log(`[${net}] nostr 7d: a file that is no response ended the dialog with ${JSON.stringify(c3 && c3.rejected)}`);
		} finally {
			await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false }, tab.sessionId).catch(() => {});
			await ev('(() => { if (window.__goldenRealFsa) window.showOpenFilePicker = window.__goldenRealFsa; return true; })()').catch(() => {});
			fs.rmSync(refusedDir, { recursive: true, force: true });
		}

		// 8. Names: NIP-05 through the page's fetch; "__proto__" finds no key.
		relay.names = { goblin: goblin.pk };
		const resolve = (name) => ev(`(async () => { const c = window.__goldenNostr.control; try { return { ok: await c.resolveDestination(c.parseDestination(${JSON.stringify(name)})) }; } catch (e) { return { error: String(e && e.message || e) }; } })()`, true);
		const named = await resolve('goblin@' + NAMES_HOST);
		check('8 name', named.ok === NT.nip19.npubEncode(goblin.pk), JSON.stringify(named));
		const proto = await resolve('__proto__@' + NAMES_HOST);
		check('8 __proto__', proto.error === 'That Nostr name doesn\'t lead to a key.', JSON.stringify(proto));
		// What Goblin's Receive screen gives out, an nprofile (NIP-19), and its QR code, the same after "nostr:": the
		// npub shown to confirm is its key's. A secret key is refused, and not shown again.
		const nprofile = NT.nip19.nprofileEncode(lib.inRealm({ pubkey: goblin.pk, relays: [EVIL_RELAY_URL] }));
		for (const text of [nprofile, 'nostr:' + nprofile, ('nostr:' + nprofile).toUpperCase()]) {
			const profile = await resolve(text);
			check('8 nprofile', profile.ok === NT.nip19.npubEncode(goblin.pk), `${text.slice(0, 18)}…: ${JSON.stringify(profile)}`);
		}
		const secret = NT.nip19.nsecEncode(Uint8Array.from(crypto.createHash('sha256').update('accio golden nsec').digest()));
		for (const text of [secret, 'nostr:' + secret]) {
			const refusal = await ev(`JSON.stringify(window.__goldenNostr.control.parseDestination(${JSON.stringify(text)}))`);
			check('8 nsec', JSON.parse(refusal).type === 'refused' && !refusal.includes(secret.slice(5, 20)), refusal.split(secret).join('(the nsec)'));
		}
		check('8 name', relay.nip05.length === 2, `${relay.nip05.length} NIP-05 request(s), expected 2`);

		// 9. A recipient's kind-10050 is read only if the recipient signed it: a newer list naming another relay,
		//    signed by another key, must not be followed.
		const forged = goblin.relayList([EVIL_RELAY_URL], strangerKey, Math.floor(Date.now() / 1000) + 5);
		relay.plant({ ...forged, pubkey: goblin.pk });
		goblin.replyWith = { armour: s2 };
		const r9 = await pageSend('forged list', `ps.bind((a) => out.delivered.push(a === s2)); out.accepted = await ps.getDelivery(); for (let i = 0; i < 30 && out.delivered.length === 0; i++) await wait(100);`);
		check('9 forged 10050', r9.accepted === true && JSON.stringify(r9.delivered) === '[true]', JSON.stringify(r9));
		check('9 forged 10050', ![...tab.sockets].some((u) => u.includes('evil')), `a socket to the forged list's relay: ${[...tab.sockets].join(', ')}`);
		goblin.replyWith = null;

		// 10. NIP-42: the relay now answers every page socket with AUTH. The rail restarts (off, on) and must
		//     authenticate, then subscribe and publish.
		relay.auth = true;
		relay.authEvents = [];
		await toggle('Enable Nostr');
		await until('the page sockets to close', async () => relay.openPageSockets() === 0, 15000);
		const listsBefore = relay.events.filter((e) => e.kind === 10050 && e.pubkey === pubA).length;
		await toggle('Enable Nostr');
		await until('an AUTH from seed A', async () => relay.authEvents.some((e) => e.pubkey === pubA), 20000).catch(() => null);
		check('10 auth', relay.authEvents.some((e) => e.pubkey === pubA), 'seed A did not answer the AUTH challenge');
		const authed = await until('a kind-10050 after AUTH', async () => relay.events.filter((e) => e.kind === 10050 && e.pubkey === pubA).length > listsBefore, 20000).catch(() => false);
		check('10 auth', authed, 'no kind-10050 accepted after AUTH');
		const k1 = await deliver(goblin.wrap({ kind: 1, content: 'hello', tags: [['p', pubA]] }, pubA)).catch((e) => [e.message]);
		check('10 auth', JSON.stringify(k1) === '["drop: kind"]', `after AUTH the subscription delivered ${JSON.stringify(k1)}`);
		relay.auth = false;

		// 10b. A relay that serves one key per connection: every wallet reads there, each over a socket of its own, with
		//      one answer to the challenge and one more subscription after it. The first socket also answers for a wallet
		//      whose kind-10050 is on its way there, so up to one answer per wallet more.
		const statusText = () => ev(`(document.querySelector('div.nostrStatus') || { textContent: '' }).textContent`);
		const NOT_DELIVERING = 'Nostr relays not delivering messages to every wallet now: ' + RELAY_URL;
		const restartWith = async (readers) => {
			await toggle('Enable Nostr');
			await until('the page sockets to close', async () => relay.openPageSockets() === 0, 15000);
			relay.readers = readers; relay.wrapRequests = 0; relay.answers = 0;
			await toggle('Enable Nostr');
			await sleep(3000);
		};
		await restartWith('one key');
		const pubs = [...walletKeys];
		const toEach = await Promise.all(pubs.map((k) => deliver(goblin.wrap({ kind: 1, content: 'to each', tags: [['p', k]] }, k)).catch(() => 'no verdict')));
		check('10b one key per socket', JSON.stringify(toEach) === JSON.stringify(pubs.map(() => ['drop: kind'])), `a message to each of ${pubs.length} wallets: ${JSON.stringify(toEach)}`);
		check('10b one key per socket', relay.openPageSockets() === pubs.length && relay.answers >= pubs.length && relay.answers < 2 * pubs.length && relay.wrapRequests === 2 * pubs.length, `${relay.openPageSockets()} socket(s), ${relay.answers} answer(s), ${relay.wrapRequests} subscription(s) for ${pubs.length} wallets`);
		check('10b status', (await statusText()).includes(RELAY_URL) && !(await statusText()).includes(NOT_DELIVERING), await statusText());

		// 10c. A relay that refuses every answer: no loop, its OK to a payment doesn't count as delivered, and the
		//      status says so. Once it's repaired the rail reads there again by itself.
		await restartWith('nobody');
		check('10c no loop', relay.answers >= pubs.length && relay.answers < 2 * pubs.length && relay.wrapRequests === pubs.length, `${relay.answers} answer(s), ${relay.wrapRequests} subscription(s) in 3 s for ${pubs.length} wallets`);
		const r10c = await pageSend('a relay nobody reads', `out.accepted = await ps.getDelivery();`);
		check('10c not accepted', r10c.accepted === false, JSON.stringify(r10c));
		check('10c status', (await statusText()).includes(NOT_DELIVERING), await statusText());
		relay.readers = 'one key';
		const waiting = goblin.wrap({ kind: 1, content: 'waiting', tags: [['p', pubA]] }, pubA);
		sent.wraps++;
		await goblin.publish(waiting);
		const readAgain = await until('the message that waited', async () => ev(`window.__goldenNostr.verdicts.some((x) => x.id === ${JSON.stringify(waiting.id)} && x.verdict === 'drop: kind')`), 60000).catch((e) => e.message);
		check('10c repaired', readAgain === true, `the rail did not read there again: ${readAgain}`);
		check('10c repaired', await until('the status', async () => !(await statusText()).includes(NOT_DELIVERING), 30000).catch(() => false), await statusText());
		await restartWith(null);
		check('10c one socket', relay.openPageSockets() === 1 && relay.answers === 0, `${relay.openPageSockets()} socket(s), ${relay.answers} answer(s) on a relay that never asks`);

		// 11. Nothing secret left the page: the identity's key in no frame the relay received, in any form.
		const keys = await ev(`[...window.__goldenNostr.control.getRail().identities.values()].map((i) => Common.toHexString(i.secretKey))`);
		const forms = [];
		for (const k of keys) {
			const b = Buffer.from(k, 'hex');
			forms.push(k, k.toUpperCase(), NT.nip19.nsecEncode(Uint8Array.from(b)), b.toString('base64'), b.toString('base64url'));
		}
		const leaks = forms.filter((f) => relay.pageFrames.some((t) => t.includes(f)) || relay.nip05.some((t) => t.includes(f)));
		check('11 secret key', keys.length >= 2 && leaks.length === 0, keys.length < 2 ? `${keys.length} identities read` : `a secret key form in an outbound frame: ${leaks.map((f) => f.slice(0, 8) + '…').join(', ')}`);

		// 12. The unwrap budget: 125 wraps in a burst, each one the rail must unwrap (a kind-1 rumor, dropped
		//     after it). No more than 120 are unwrapped in a minute; the rest are dropped unopened.
		const burst = [];
		for (let i = 0; i < 125; i++) burst.push(stranger.wrap({ kind: 1, content: 'burst ' + i, tags: [['p', pubA]] }, pubA));
		await Promise.all(burst.map((w) => stranger.publish(w)));
		sent.wraps += burst.length;
		const ids = new Set(burst.map((w) => w.id));
		const burstVerdicts = await until('a verdict on every wrap of the burst', async () => { const v = (await ev('window.__goldenNostr.verdicts')).filter((x) => ids.has(x.id)); return v.length >= burst.length ? v : null; }, 60000).catch(() => []);
		const overBudget = burstVerdicts.filter((x) => x.verdict === 'drop: budget').length;
		const opened = burstVerdicts.filter((x) => x.verdict === 'drop: kind').length;
		check('12 budget', burstVerdicts.length === burst.length && overBudget >= 5 && opened <= 120 && opened + overBudget === burst.length, `${burstVerdicts.length} verdict(s): ${opened} unwrapped, ${overBudget} over the budget`);

		// 12b. The budget is spent: a wallet that waits for a reply still gets it, once, a moment later.
		goblin.replyWith = { armour: s2 };
		const r12b = await pageSend('reply over the budget', `
			ps.bind((a) => out.delivered.push(a === s2));
			await ps.getDelivery();
			for (let i = 0; i < 100 && out.delivered.length === 0; i++) await wait(100);
			await wait(1000);`);
		const v12b = await verdictOf(goblin.replied[goblin.replied.length - 1]).catch(() => 'none');
		check('12b reply over the budget', JSON.stringify(r12b.delivered) === '[true]' && JSON.stringify(v12b) === '["deferred"]', `delivered ${JSON.stringify(r12b)}, verdict ${JSON.stringify(v12b)}`);
		goblin.replyWith = null;

		// 13. Lock: every socket closes. Unlock with Nostr on: the rail is back. Nostr off: every socket closes.
		await idle();
		await clickVisible('div.unlocked div.menu button.lock');
		await K.waitFor(cdp, tab.sessionId, 'the unlock screen', (s) => s.unlock && !s.message);
		const closed = await until('the page sockets to close', async () => relay.openPageSockets() === 0, 10000).catch(() => false);
		check('13 lock', closed, `${relay.openPageSockets()} page socket(s) still open after lock`);
		check('13 lock', (await ev('window.__goldenNostr.control.getRail() === null')) === true, 'a rail runs after lock');
		await K.unlock(cdp, tab.sessionId);
		const back = await until('a page socket after unlock', async () => relay.openPageSockets() > 0, 20000).catch(() => false);
		check('13 unlock', back, 'no socket after unlocking with Nostr on');
		await toggle('Enable Nostr');
		const off = await until('the page sockets to close', async () => relay.openPageSockets() === 0, 10000).catch(() => false);
		check('13 rail off', off, `${relay.openPageSockets()} page socket(s) open with Nostr off`);
		const count = relay.pageConnections;
		await sleep(3000);
		check('13 rail off', relay.pageConnections === count, 'a socket opened with Nostr off');
		check('13 rail off', !(await ev(`!!document.querySelector('div.nostrStatus:not(.hide) span.npub')`)), 'an npub is on screen with Nostr off');

		// Every socket the page opened: its listener and the test relay, nothing else.
		const allowed = (u) => u === `ws://127.0.0.1:${port}/page` || u === `ws://127.0.0.1:${port}/page2` || H.ownSockets.has(u);
		step('sockets', [...tab.sockets].filter((u) => !allowed(u)).map((u) => `the page opened a WebSocket to ${u}; only its listener and the test relay are expected`));
		// An unlocked wallet asks its default node list over HTTP, unchecked as in the keystore phase, and opens its own
		// listener (the standalone page's is on SNAP_DOMAIN); any other host fails.
		const nodeHosts = new Set(await ev(`Node.prototype.getAddresses.call({ usingCustomNode: () => false }, Consensus.getNetworkType() === Consensus.MAINNET_NETWORK_TYPE).map((a) => new URL(a).hostname)`));
		const listenerHosts = new Set([...H.ownSockets].map((u) => new URL(u).hostname));
		step('outbound', [...tab.external].filter((h) => h !== H.onion && !nodeHosts.has(h) && !listenerHosts.has(h)).map((h) => `the page tried ${h}`));
		for (const x of tab.exceptions) step('page exception', [x]);
		await H.readShim(cdp, tab);
		await H.drainReports(H.server, tab);
		step('csp', [...tab.csp].map((v) => 'csp: ' + v));
		console.log(`[${net}] nostr phase: ${relay.pageConnections} relay connection(s) from the page, ${sent.wraps} wrap(s) sent by the peer, ${goblin.received.length} message(s) the peer read, sockets: ${[...tab.sockets].sort().join(', ')}`);
	} catch (e) {
		step('nostr phase', [e.message]);
	} finally {
		if (tab) await H.closeTab(cdp, tab);
		goblin.close();
		stranger.close();
		relay.stop();
	}
	return fails;
}

module.exports = { nostrPhase };
