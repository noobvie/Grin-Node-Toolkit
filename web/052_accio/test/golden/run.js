#!/usr/bin/env node
// Accio golden harness — the safety net for the rebuild (plan D9).
//
// Serves a BUILT Accio site on 127.0.0.1, opens it in headless Chromium over
// the DevTools protocol, runs probes.js inside the page for mainnet and
// testnet, and compares every value against fixtures/<net>.json. Any changed
// value fails, however clean the code that changed it looks.
//
// Zero npm dependencies, like the gateway: Node's http server, Node's built-in
// WebSocket (Node >= 22) for the DevTools socket, and a Chromium binary.
//
//   node run.js --site <built site dir>            compare (exit 0 = green)
//   node run.js --site <dir> --write               record fixtures (refuses to overwrite)
//   node run.js --site <dir> --write --force       re-record (only when a change is INTENDED)
//
// Chromium: --chrome <exe>, or $ACCIO_GOLDEN_CHROME, or the newest Playwright
// chrome-headless-shell / chromium found under the usual cache directories.
//
// Isolation: the static server binds 127.0.0.1 on an ephemeral port; the
// browser resolves every other host name to NOTFOUND, so the wallet's own
// node, price and update traffic dies inside the browser instead of reaching
// the internet. Attempts are printed, and any host but the site's own onion
// fails the run (outboundChecks). The browser profile is a
// fresh temp dir, deleted on exit, and the browser's whole process tree is
// killed on every exit path.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const HERE = __dirname;
const FIXTURES = path.join(HERE, 'fixtures');
const NETS = ['mainnet', 'testnet'];
const BOOT_TIMEOUT_MS = Number(process.env.ACCIO_GOLDEN_BOOT_MS) || 120000;
const SETTLE_MS = 4000;

// ── args ────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
	const a = { site: '', write: false, force: false, chrome: process.env.ACCIO_GOLDEN_CHROME || '', keepProfile: false };
	for (let i = 0; i < argv.length; ++i) {
		const k = argv[i];
		if (k === '--site') a.site = argv[++i] || '';
		else if (k === '--write') a.write = true;
		else if (k === '--force') a.force = true;
		else if (k === '--chrome') a.chrome = argv[++i] || '';
		else if (k === '--help' || k === '-h') { a.help = true; }
		else throw new Error(`unknown argument: ${k}`);
	}
	return a;
}

// ── Chromium discovery ──────────────────────────────────────────────────────
function findChrome() {
	const roots = [
		process.env.PLAYWRIGHT_BROWSERS_PATH,
		process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright'),
		path.join(os.homedir(), '.cache', 'ms-playwright'),
		path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
	].filter(Boolean);
	const rel = [
		['chrome-headless-shell-win64', 'chrome-headless-shell.exe'],
		['chrome-headless-shell-linux64', 'chrome-headless-shell'],
		['chrome-win', 'chrome.exe'],
		['chrome-linux', 'chrome'],
	];
	for (const root of roots) {
		let dirs;
		try { dirs = fs.readdirSync(root); } catch { continue; }
		dirs = dirs.filter((d) => /^(chromium_headless_shell|chromium)-\d+$/.test(d))
			.sort((x, y) => Number(y.split('-').pop()) - Number(x.split('-').pop()));
		for (const d of dirs) {
			for (const r of rel) {
				const p = path.join(root, d, ...r);
				if (fs.existsSync(p)) return p;
			}
		}
	}
	return '';
}

// ── static server, 127.0.0.1 only ───────────────────────────────────────────
const MIME = {
	'.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm',
	'.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
	'.woff': 'font/woff', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8',
	'.webmanifest': 'application/manifest+json', '.xml': 'application/xml', '.glsl': 'text/plain',
	'.obj': 'text/plain', '.frag': 'text/plain', '.vert': 'text/plain',
};

// The isolation and CSP headers the production vhost sends, read from the
// headers snippet that scripts/lib/052_lib_nginx.sh writes (its HDRS heredoc),
// so there is no second copy to fall out of step. COEP and CSP decide whether
// the WASM, the workers and eval run at all, so the harness must serve them too
// or it tests a page nobody receives. A run fails on any CSP violation
// (cspChecks), which is what makes tightening the policy a golden-gated change.
// ACCIO_GOLDEN_NGINX_LIB points at another copy of the lib (negative controls).
const NGINX_LIB = path.resolve(HERE, '../../../../scripts/lib/052_lib_nginx.sh');
const SITE_HEADER_NAMES = ['X-Content-Type-Options', 'Cross-Origin-Opener-Policy', 'Cross-Origin-Embedder-Policy', 'Content-Security-Policy'];
function siteHeaders() {
	const lib = fs.readFileSync(process.env.ACCIO_GOLDEN_NGINX_LIB || NGINX_LIB, 'utf8');
	const m = lib.match(/<< 'HDRS'[^\n]*\n([\s\S]*?)\nHDRS\n/);
	if (!m) throw new Error('052_lib_nginx.sh: no HDRS heredoc (the headers snippet) found');
	const out = {};
	for (const name of SITE_HEADER_NAMES) {
		const re = new RegExp('^add_header ' + name + ' +"([^"]+)" +always;$', 'gm');
		const found = [...m[1].matchAll(re)];
		if (found.length !== 1) throw new Error(`052_lib_nginx.sh headers snippet: ${found.length} ${name} lines, expected 1`);
		out[name] = found[0][1];
	}
	return out;
}

function startServer(root) {
	const rootAbs = path.resolve(root);
	const SITE_HEADERS = siteHeaders();
	const server = http.createServer((req, res) => {
		let p;
		try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
		if (p.endsWith('/')) p += 'index.html';
		const file = path.resolve(rootAbs, '.' + p);
		if (file !== rootAbs && !file.startsWith(rootAbs + path.sep)) { res.writeHead(403).end(); return; }
		fs.readFile(file, (err, data) => {
			if (err) { server.misses.add(p); res.writeHead(404).end(); return; }
			const headers = { ...SITE_HEADERS, 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' };
			// The worker lives in /scripts/ but registers for scope "/", which a
			// browser refuses without this header. Upstream sent it from PHP at
			// request time; a prerendered site needs the web server to send it.
			if (p === '/scripts/service_worker.js') headers['Service-Worker-Allowed'] = '/';
			res.writeHead(200, headers);
			res.end(data);
		});
	});
	// Paths the page asked for and the build does not contain. Printed after
	// each run: a new entry means a reference now points at nothing.
	server.misses = new Set();
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => resolve(server));
	});
}

// ── browser ─────────────────────────────────────────────────────────────────
function launchChrome(exe, profileDir) {
	const args = [
		'--headless', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`,
		'--no-first-run', '--no-default-browser-check', '--disable-background-networking',
		'--disable-component-update', '--disable-sync', '--disable-extensions',
		'--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
		'about:blank',
	];
	const child = spawn(exe, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
	const ws = new Promise((resolve, reject) => {
		let buf = '';
		const t = setTimeout(() => reject(new Error('Chromium did not print a DevTools URL within 30 s')), 30000);
		child.stderr.on('data', (d) => {
			buf += d.toString();
			const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
			if (m) { clearTimeout(t); resolve(m[1]); }
		});
		child.once('exit', (code) => { clearTimeout(t); reject(new Error(`Chromium exited early (code ${code}): ${buf.slice(-400)}`)); });
	});
	return { child, ws };
}

function killTree(child) {
	if (!child || child.exitCode !== null) return;
	try {
		if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
		else child.kill('SIGKILL');
	} catch { /* already gone */ }
}

// Minimal DevTools-protocol client over Node's global WebSocket.
class Cdp {
	constructor(url) {
		this.nextId = 1; this.pending = new Map(); this.listeners = [];
		this.sock = new WebSocket(url);
		this.open = new Promise((res, rej) => {
			this.sock.addEventListener('open', () => res());
			this.sock.addEventListener('error', (e) => rej(new Error('DevTools socket error: ' + (e.message || 'unknown'))));
		});
		this.sock.addEventListener('message', (ev) => {
			const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
			if (msg.id && this.pending.has(msg.id)) {
				const { resolve, reject } = this.pending.get(msg.id);
				this.pending.delete(msg.id);
				if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data || ''}`.trim()));
				else resolve(msg.result);
			} else if (msg.method) {
				for (const l of this.listeners) l(msg);
			}
		});
	}
	send(method, params = {}, sessionId) {
		const id = this.nextId++;
		const body = { id, method, params };
		if (sessionId) body.sessionId = sessionId;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.sock.send(JSON.stringify(body));
		});
	}
	on(fn) { this.listeners.push(fn); }
	close() { try { this.sock.close(); } catch { /* closed */ } }
}

// Pins crypto.getRandomValues to a seeded xoshiro128** before any page script
// runs. __goldenRng.reseed(label) restarts the stream from the label, which is
// what keeps each probe independent of how many random draws happened before
// it. Test-only: it replaces nothing in the built site, only this tab's crypto.
const RNG_SHIM = `(() => {
	let s = new Uint32Array(4);
	const sm = (x) => { x = (x + 0x9e3779b9) >>> 0; let z = x; z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0; z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0; return [x, (z ^ (z >>> 16)) >>> 0]; };
	const reseed = (label) => {
		let h = 0x811c9dc5;
		for (const ch of String(label)) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
		let x = h;
		for (let i = 0; i < 4; ++i) { const r = sm(x); x = r[0]; s[i] = r[1] || 1; }
	};
	const rotl = (x, k) => ((x << k) | (x >>> (32 - k))) >>> 0;
	const next = () => {
		const r = Math.imul(rotl(Math.imul(s[1], 5) >>> 0, 7), 9) >>> 0;
		const t = (s[1] << 9) >>> 0;
		s[2] ^= s[0]; s[3] ^= s[1]; s[1] ^= s[2]; s[0] ^= s[3]; s[2] ^= t; s[3] = rotl(s[3], 11);
		return r;
	};
	reseed('boot');
	Object.defineProperty(globalThis.crypto, 'getRandomValues', {
		configurable: true, writable: true,
		value: function(arr) {
			const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
			for (let i = 0; i < u8.length; ++i) u8[i] = next() & 0xff;
			return arr;
		},
	});
	Object.defineProperty(globalThis, '__goldenRng', { value: { reseed }, configurable: false });
})();`;

// A fresh profile is a first visit, and on a first visit the app stops on two
// notices that wait for an OK click before it initialises anything. A
// returning user has acknowledged them; these are the localStorage flags that
// say so. If a later part renames a flag, boot times out and the printed state
// shows the notice — rename it here.
const FIRST_VISIT_SHIM = `(() => { try {
	for (const k of ['Private Browsing Message Shown', 'Third-Party Cookies Message Shown', 'Cookie Acceptance Message Acknowledged']) {
		if (localStorage.getItem(k) === null) localStorage.setItem(k, 'true');
	}
} catch (e) { /* opaque origin (about:blank) */ } })();`;

// Every securitypolicyviolation in the document, for cspChecks. DevTools'
// Audits issues see the whole session (both documents across the service
// worker's reload); this second record is read from the final document.
const CSP_SHIM = `(() => { try {
	const seen = [];
	Object.defineProperty(globalThis, '__goldenCsp', { value: seen, configurable: false });
	document.addEventListener('securitypolicyviolation', (e) => {
		seen.push(e.effectiveDirective + ' (event) ' + (e.blockedURI || '') + ' at ' + (e.sourceFile || '?') + ':' + (e.lineNumber || 0));
	});
} catch (e) { /* opaque origin (about:blank) */ } })();`;

const READY_EXPR =`(() => { try {
	const k = new Uint8Array(32).fill(1);
	return typeof Slate !== 'undefined' && !!Slate.worker && typeof Api !== 'undefined'
		&& Secp256k1Zkp.isValidSecretKey(k) === true
		&& Ed25519.publicKeyFromSecretKey(k) !== Ed25519.OPERATION_FAILED
		&& Blake2b.compute(32, k, new Uint8Array([])) !== Blake2b.OPERATION_FAILED
		&& typeof X25519 !== 'undefined';
} catch (e) { return false; } })()`;

// What READY_EXPR is waiting for, piece by piece — printed when boot times out.
const DIAG_EXPR = `(() => {
	const t = (f) => { try { return f(); } catch (e) { return 'throws: ' + String(e).slice(0, 80); } };
	return {
		url: location.href, readyState: document.readyState,
		Slate: t(() => typeof Slate), worker: t(() => !!Slate.worker), Api: t(() => typeof Api),
		secp: t(() => Secp256k1Zkp.isValidSecretKey(new Uint8Array(32).fill(1))),
		ed25519: t(() => typeof Ed25519), x25519: t(() => typeof X25519),
		scripts: document.scripts.length,
		message: t(() => Array.from(document.querySelectorAll('section.message, div.message, aside.message')).map((e) => e.innerText.trim()).filter(Boolean).join(' / ').slice(0, 300)),
		body: t(() => document.body.innerText.trim().replace(/\s+/g, ' ').slice(0, 300)),
	};
})()`;

async function probeNet(cdp, baseUrl, net, probesSrc, missesOf) {
	const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true });
	const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
	const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
	const external = new Set();
	const exceptions = [];
	const csp = new Set();
	cdp.on((m) => {
		if (m.sessionId !== sessionId) return;
		if (m.method === 'Audits.issueAdded' && m.params.issue.code === 'ContentSecurityPolicyIssue') {
			const d = m.params.issue.details.contentSecurityPolicyIssueDetails || {};
			const at = d.sourceCodeLocation ? ` at ${d.sourceCodeLocation.url}:${d.sourceCodeLocation.lineNumber + 1}` : '';
			csp.add(`${d.violatedDirective || '?'} (${d.contentSecurityPolicyViolationType || '?'}) ${d.blockedURL || ''}${at}`.replace(/ +/g, ' '));
		}
		if (m.method === 'Network.requestWillBeSent') {
			try { const u = new URL(m.params.request.url); if (!['127.0.0.1', ''].includes(u.hostname) && /^https?:|^wss?:/.test(u.protocol)) external.add(u.hostname); } catch { /* data: etc */ }
		} else if (m.method === 'Runtime.exceptionThrown') {
			exceptions.push((m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text || '').split('\n')[0]);
		}
	});
	await cdp.send('Page.enable', {}, sessionId);
	await cdp.send('Runtime.enable', {}, sessionId);
	await cdp.send('Network.enable', {}, sessionId);
	await cdp.send('Audits.enable', {}, sessionId);
	await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: RNG_SHIM + FIRST_VISIT_SHIM + CSP_SHIM }, sessionId);
	const q = net === 'testnet' ? '?Override+Network+Type=Testnet' : '';
	await cdp.send('Page.navigate', { url: `${baseUrl}${q}` }, sessionId);

	// The app reloads itself once the first service worker takes control, so
	// "ready" only counts once it has held with no navigation for SETTLE_MS.
	let lastNav = Date.now();
	cdp.on((m) => {
		if (m.sessionId === sessionId && m.method === 'Page.frameNavigated' && !m.params.frame.parentId) lastNav = Date.now();
	});
	const t0 = Date.now();
	for (;;) {
		const r = await cdp.send('Runtime.evaluate', { expression: READY_EXPR, returnByValue: true }, sessionId).catch(() => null);
		if (r && r.result && r.result.value === true && Date.now() - lastNav >= SETTLE_MS) break;
		if (Date.now() - t0 > BOOT_TIMEOUT_MS) {
			const why = await cdp.send('Runtime.evaluate', { expression: DIAG_EXPR, returnByValue: true }, sessionId).catch((e) => ({ result: { value: String(e) } }));
			throw new Error(`${net}: wallet did not boot within ${BOOT_TIMEOUT_MS / 1000} s.\n  state: ${JSON.stringify(why.result && why.result.value)}\n  page exceptions: ${exceptions.slice(0, 5).join(' | ') || 'none'}\n  404s: ${[...missesOf()].join(', ') || 'none'}`);
		}
		await new Promise((r2) => setTimeout(r2, 500));
	}
	// Foreign slates (made by grin-wallet from our own S1) are handed to the
	// page as data; probes.js reads them back with Accio's own decoder.
	const interop = {};
	const s2File = path.join(FIXTURES, 'interop', `${net}_s2.slatepack`);
	if (fs.existsSync(s2File)) interop[net] = fs.readFileSync(s2File, 'utf8').trim();
	await cdp.send('Runtime.evaluate', { expression: `window.__goldenInterop = ${JSON.stringify(interop)};` }, sessionId);
	const inj = await cdp.send('Runtime.evaluate', { expression: probesSrc }, sessionId);
	if (inj.exceptionDetails) throw new Error(`${net}: probes.js failed to load: ${inj.exceptionDetails.exception && inj.exceptionDetails.exception.description}`);
	const res = await cdp.send('Runtime.evaluate', { expression: '__goldenProbes()', awaitPromise: true, returnByValue: true, timeout: 300000 }, sessionId);
	if (res.exceptionDetails) {
		throw new Error(`${net}: probes threw: ${(res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text}`);
	}
	const ev = await cdp.send('Runtime.evaluate', { expression: 'JSON.stringify(globalThis.__goldenCsp || [])', returnByValue: true }, sessionId).catch(() => null);
	for (const v of JSON.parse((ev && ev.result && ev.result.value) || '[]')) csp.add(v);
	await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
	await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
	return { values: res.result.value, external: [...external].sort(), exceptions, csp: [...csp].sort(), bootMs: Date.now() - t0 };
}

// ── comparison ──────────────────────────────────────────────────────────────
function diff(expected, actual, at = '', out = []) {
	if (out.length >= 40) return out;
	const te = Array.isArray(expected) ? 'array' : typeof expected;
	const ta = Array.isArray(actual) ? 'array' : typeof actual;
	if (te !== ta || expected === null || actual === null || te !== 'object' && te !== 'array') {
		if (JSON.stringify(expected) !== JSON.stringify(actual)) {
			const show = (v) => { const s = JSON.stringify(v); return s === undefined ? 'undefined' : (s.length > 90 ? s.slice(0, 90) + '…' : s); };
			out.push(`${at || '(root)'}: expected ${show(expected)}, got ${show(actual)}`);
		}
		return out;
	}
	const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
	for (const k of keys) diff(expected[k], actual[k], at ? `${at}.${k}` : k, out);
	return out;
}

// Checks that are not "same as last time" but "same as the outside world":
// they prove the recorded fixtures were right in the first place.
function externalChecks(net, values) {
	const ext = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'external.json'), 'utf8'));
	const want = ext[net] || {};
	const fails = [];
	const got = values.addresses_a && values.addresses_a[0] && values.addresses_a[0].slatepack;
	if (want.slatepack_address_seed_a && got !== want.slatepack_address_seed_a) {
		fails.push(`external: seed A slatepack address ${got} != grin-wallet's ${want.slatepack_address_seed_a}`);
	}
	// Properties that must hold outright, whatever was recorded.
	const at = (p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), values);
	const must = [
		['slate.steps.ok.s1_reserialized_identical', true],
		['slate.steps.ok.receiver_signature_set', true],
		['slate.steps.ok.s3_has_payment_proof', true],
		['slatepack.plain_round_trip', true],
		['seed_a.mnemonic_round_trip', true],
	];
	if (fs.existsSync(path.join(FIXTURES, 'interop', `${net}_s2.slatepack`))) {
		must.push(['interop.finalize_foreign_s2.ok.receiver_signature_present', true]);
	}
	for (const [p, v] of must) {
		if (at(p) !== v) fails.push(`invariant: ${p} must be ${JSON.stringify(v)}, got ${JSON.stringify(at(p))}`);
	}
	return fails;
}

// The only host a freshly booted page may try is its own onion (Tor detection
// fetches it), taken from the oracle's build inputs. Anything else is a request
// a fresh profile makes on its own, e.g. prices, which are off until the user
// turns them on.
function outboundChecks(external) {
	const env = fs.readFileSync(path.join(HERE, 'oracle', 'inputs.env'), 'utf8');
	const m = env.match(/^SNAP_ONION=(\S+)$/m);
	if (!m) throw new Error('oracle/inputs.env has no SNAP_ONION');
	return external.filter((h) => h !== m[1]).map((h) => `outbound: a fresh profile tried ${h}; only the site's own onion is expected`);
}

// The page must run under the production CSP without breaking it: a violation
// is code the policy blocked, i.e. a page that behaves differently on the box.
function cspChecks(violations) {
	return violations.map((v) => `csp: ${v}`);
}

// ── main ────────────────────────────────────────────────────────────────────
async function main() {
	const a = parseArgs(process.argv.slice(2));
	if (a.help || !a.site) {
		console.log('usage: node run.js --site <built site dir> [--write [--force]] [--chrome <exe>]');
		return a.help ? 0 : 2;
	}
	// A directory is a hosted build, served over http. A single .html file is the
	// standalone artefact, which is made to be opened from disk: file://, no server.
	const single = /.html?$/i.test(a.site) && fs.existsSync(a.site) && fs.statSync(a.site).isFile();
	const indexFile = single ? a.site : path.join(a.site, 'index.html');
	if (!fs.existsSync(indexFile)) throw new Error(`no index.html under ${a.site}`);
	const exe = a.chrome || findChrome();
	if (!exe || !fs.existsSync(exe)) throw new Error('no Chromium found: pass --chrome <exe> or set ACCIO_GOLDEN_CHROME');
	if (typeof WebSocket !== 'function') throw new Error('this Node has no global WebSocket (need Node >= 22)');

	const probesSrc = fs.readFileSync(path.join(HERE, 'probes.js'), 'utf8');
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'accio-golden-'));
	let server, chrome, cdp;
	const cleanup = () => {
		if (cdp) cdp.close();
		killTree(chrome);
		if (server) server.close();
		try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* browser may hold a file briefly */ }
	};
	process.once('SIGINT', () => { cleanup(); process.exit(130); });
	try {
		let base;
		if (single) {
			base = pathToFileURL(path.resolve(a.site)).href;
		} else {
			server = await startServer(a.site);
			base = `http://127.0.0.1:${server.address().port}/index.html`;
		}
		const misses = () => (server ? server.misses : new Set());
		const launched = launchChrome(exe, profile);
		chrome = launched.child;
		cdp = new Cdp(await launched.ws);
		await cdp.open;

		console.log(`site    ${path.resolve(a.site)}`);
		console.log(`index   sha256 ${crypto.createHash('sha256').update(fs.readFileSync(indexFile)).digest('hex')}`);
		console.log(`browser ${exe}`);
		let failed = 0;
		for (const net of NETS) {
			const r = await probeNet(cdp, base, net, probesSrc, misses);
			const fx = path.join(FIXTURES, `${net}.json`);
			console.log(`\n[${net}] booted in ${(r.bootMs / 1000).toFixed(1)} s; blocked outbound hosts: ${r.external.length ? r.external.join(', ') : 'none'}`);
			if (misses().size) console.log(`[${net}] 404s: ${[...misses()].join(', ')}`);
			if (r.exceptions.length) console.log(`[${net}] page exceptions (informational): ${r.exceptions.slice(0, 3).join(' | ')}`);
			if (!single) console.log(`[${net}] CSP violations: ${r.csp.length || 'none'}`);
			const extFails = externalChecks(net, r.values).concat(outboundChecks(r.external), cspChecks(r.csp));
			if (a.write) {
				if (fs.existsSync(fx) && !a.force) throw new Error(`${fx} exists — re-recording needs --force, and a reason`);
				if (extFails.length) throw new Error(`refusing to record fixtures that disagree with the outside world:\n  ${extFails.join('\n  ')}`);
				fs.mkdirSync(FIXTURES, { recursive: true });
				fs.writeFileSync(fx, JSON.stringify(r.values, null, '\t') + '\n');
				console.log(`[${net}] fixtures written → ${fx}`);
				continue;
			}
			if (!fs.existsSync(fx)) throw new Error(`${fx} missing — record it first with --write`);
			const d = diff(JSON.parse(fs.readFileSync(fx, 'utf8')), r.values).concat(extFails);
			if (d.length) {
				failed += d.length;
				console.log(`[${net}] FAIL — ${d.length}${d.length >= 40 ? '+' : ''} difference(s):`);
				for (const line of d) console.log(`  ${line}`);
			} else {
				console.log(`[${net}] PASS — every recorded value matches`);
			}
		}
		console.log(failed ? '\nGOLDEN: RED' : (a.write ? '\nGOLDEN: fixtures recorded' : '\nGOLDEN: GREEN'));
		return failed ? 1 : 0;
	} finally {
		cleanup();
	}
}

main().then((code) => { process.exitCode = code; }, (err) => { console.error(`golden: ${err.message}`); process.exitCode = 2; });
