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
//   node run.js --site <dir> --only nostr          the nostr phase alone (a control run; never GREEN)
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
	const a = { site: '', write: false, force: false, chrome: process.env.ACCIO_GOLDEN_CHROME || '', keepProfile: false, only: '', net: '' };
	for (let i = 0; i < argv.length; ++i) {
		const k = argv[i];
		if (k === '--site') a.site = argv[++i] || '';
		else if (k === '--write') a.write = true;
		else if (k === '--force') a.force = true;
		else if (k === '--chrome') a.chrome = argv[++i] || '';
		else if (k === '--only') a.only = argv[++i] || '';
		else if (k === '--net') a.net = argv[++i] || '';
		else if (k === '--help' || k === '-h') { a.help = true; }
		else throw new Error(`unknown argument: ${k}`);
	}
	if (a.only && a.only !== 'nostr') throw new Error('--only takes one phase: nostr');
	if (a.only && a.write) throw new Error('--only cannot record fixtures');
	if (a.net && (!a.only || !NETS.includes(a.net))) throw new Error('--net takes mainnet or testnet, and only with --only');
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
//
// The served policy is the production one plus `report-uri CSP_REPORT_PATH`, a
// directive that reports and enforces nothing. The browser sends a report from
// every context the policy governs, including the web workers and the service
// worker, which the page-level detectors cannot see; the server collects them.
const NGINX_LIB = path.resolve(HERE, '../../../../scripts/lib/052_lib_nginx.sh');
const CSP_REPORT_PATH = '/__golden/csp-report';
// Reports are sent asynchronously: wait this long before reading them.
const REPORT_SETTLE_MS = 1500;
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
	if (/(^|;)\s*report-(uri|to)\b/.test(out['Content-Security-Policy'])) throw new Error('052_lib_nginx.sh: the CSP already reports somewhere; the harness adds its own report-uri');
	return out;
}

// The site's origin as the build wrote it, from the oracle's inputs. The error
// pages carry <base href="<origin>/errors/">.
function snapOrigin() {
	const env = fs.readFileSync(path.join(HERE, 'oracle', 'inputs.env'), 'utf8');
	const d = env.match(/^SNAP_DOMAIN=(\S+)$/m), h = env.match(/^SNAP_HTTPS=(\S+)$/m);
	if (!d || !h) throw new Error('oracle/inputs.env has no SNAP_DOMAIN / SNAP_HTTPS');
	return (h[1] === 'on' ? 'https://' : 'http://') + d[1];
}

// ERROR_PATH/<page> answers with errors/<page>, the way nginx's error_page
// serves one at whatever URL failed. Its <base href> names the production
// origin, so it is pointed at this server instead (the one substitution the
// harness makes in a page): on the box the two are the same origin, and
// base-uri 'self' would otherwise block the base and the test would load the
// page's assets through a different path than production does.
const ERROR_PATH = '/__golden/no-such-page/';

function startServer(root) {
	const rootAbs = path.resolve(root);
	const SITE_HEADERS = siteHeaders();
	SITE_HEADERS['Content-Security-Policy'] += '; report-uri ' + CSP_REPORT_PATH;
	const origin = snapOrigin();
	const server = http.createServer((req, res) => {
		let p;
		try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400).end(); return; }
		if (req.method === 'POST' && p === CSP_REPORT_PATH) {
			let body = '';
			req.on('data', (d) => { if (body.length < 65536) body += d; });
			req.on('end', () => {
				let r;
				try { r = JSON.parse(body)['csp-report'] || {}; } catch { r = { 'violated-directive': 'unparseable report: ' + body.slice(0, 200) }; }
				server.cspReports.push(`${r['effective-directive'] || r['violated-directive'] || '?'} (report) ${r['blocked-uri'] || ''} at ${r['source-file'] || r['document-uri'] || '?'}:${r['line-number'] || 0}`.replace(/ +/g, ' '));
				res.writeHead(204).end();
			});
			return;
		}
		let status = 200, rebase = false;
		if (p.startsWith(ERROR_PATH)) {
			const name = p.slice(ERROR_PATH.length);
			if (!/^[a-z0-9_]+\.html$/.test(name)) { res.writeHead(400).end(); return; }
			p = '/errors/' + name;
			status = /^\d{3}\.html$/.test(name) ? Number(name.slice(0, 3)) : 200;
			rebase = true;
		}
		if (p.endsWith('/')) p += 'index.html';
		const file = path.resolve(rootAbs, '.' + p);
		if (file !== rootAbs && !file.startsWith(rootAbs + path.sep)) { res.writeHead(403).end(); return; }
		fs.readFile(file, (err, data) => {
			if (err) { server.misses.add(p); res.writeHead(404).end(); return; }
			if (rebase && data.length) {
				const from = `<base href="${origin}/errors/">`;
				const text = data.toString('utf8');
				if (text.split(from).length !== 2) { res.writeHead(500).end(); server.misses.add(p + ' (no single ' + from + ')'); return; }
				data = Buffer.from(text.replace(from, `<base href="http://127.0.0.1:${server.address().port}/errors/">`), 'utf8');
			}
			const headers = { ...SITE_HEADERS, 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' };
			// The worker lives in /scripts/ but registers for scope "/", which a
			// browser refuses without this header. Upstream sent it from PHP at
			// request time; a prerendered site needs the web server to send it.
			if (p === '/scripts/service_worker.js') headers['Service-Worker-Allowed'] = '/';
			res.writeHead(status, headers);
			res.end(data);
		});
	});
	// Paths the page asked for and the build does not contain. Printed after
	// each run: a new entry means a reference now points at nothing.
	server.misses = new Set();
	// CSP reports received and not yet read (drainReports).
	server.cspReports = [];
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

// Every securitypolicyviolation the document raises, read back after the
// probes (cspChecks). This listener and DevTools' Audits issues watch the page
// only; a violation inside a worker reaches the harness as a report
// (CSP_REPORT_PATH).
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

// A browser context with one blank tab, attached, its CSP and exception
// detectors on. Every listener filters on the tab's session.
//
// Outbound hosts (tab.external) come from two events: Chromium reports a
// fetch, an XHR or a navigation as Network.requestWillBeSent, but a WebSocket
// handshake only as Network.webSocketCreated, so a page that opens a wss://
// socket is seen by the second alone. tab.sockets keeps every socket URL,
// 127.0.0.1 included, for the run's printout. Only this page's own session
// is attached: a socket opened inside a worker is not seen here.
async function openTab(cdp, shims) {
	const { browserContextId } = await cdp.send('Target.createBrowserContext', { disposeOnDetach: true });
	const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
	const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
	const tab = { browserContextId, targetId, sessionId, external: new Set(), sockets: new Set(), exceptions: [], csp: new Set() };
	const outbound = (url) => {
		try { const u = new URL(url); if (!['127.0.0.1', ''].includes(u.hostname) && /^https?:|^wss?:/.test(u.protocol)) tab.external.add(u.hostname); } catch { /* data: etc */ }
	};
	cdp.on((m) => {
		if (m.sessionId !== sessionId) return;
		if (m.method === 'Audits.issueAdded' && m.params.issue.code === 'ContentSecurityPolicyIssue') {
			const d = m.params.issue.details.contentSecurityPolicyIssueDetails || {};
			const at = d.sourceCodeLocation ? ` at ${d.sourceCodeLocation.url}:${d.sourceCodeLocation.lineNumber + 1}` : '';
			tab.csp.add(`${d.violatedDirective || '?'} (${d.contentSecurityPolicyViolationType || '?'}) ${d.blockedURL || ''}${at}`.replace(/ +/g, ' '));
		}
		if (m.method === 'Network.requestWillBeSent') {
			outbound(m.params.request.url);
		} else if (m.method === 'Network.webSocketCreated') {
			tab.sockets.add(m.params.url);
			outbound(m.params.url);
		} else if (m.method === 'Runtime.exceptionThrown') {
			tab.exceptions.push((m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text || '').split('\n')[0]);
		}
	});
	await cdp.send('Page.enable', {}, sessionId);
	await cdp.send('Runtime.enable', {}, sessionId);
	await cdp.send('Network.enable', {}, sessionId);
	await cdp.send('Audits.enable', {}, sessionId);
	await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: shims }, sessionId);
	return tab;
}

async function closeTab(cdp, tab) {
	await cdp.send('Target.closeTarget', { targetId: tab.targetId }).catch(() => {});
	await cdp.send('Target.disposeBrowserContext', { browserContextId: tab.browserContextId }).catch(() => {});
}

// The shim's record from the current document, into tab.csp.
async function readShim(cdp, tab) {
	const ev = await cdp.send('Runtime.evaluate', { expression: 'JSON.stringify(globalThis.__goldenCsp || [])', returnByValue: true }, tab.sessionId).catch(() => null);
	for (const v of JSON.parse((ev && ev.result && ev.result.value) || '[]')) tab.csp.add(v);
}

// The reports the server holds, after REPORT_SETTLE_MS, into tab.csp.
async function drainReports(server, tab) {
	if (!server) return;
	await new Promise((r) => setTimeout(r, REPORT_SETTLE_MS));
	for (const v of server.cspReports.splice(0)) tab.csp.add(v);
}

async function probeNet(cdp, baseUrl, net, probesSrc, missesOf, server) {
	const tab = await openTab(cdp, RNG_SHIM + FIRST_VISIT_SHIM + CSP_SHIM);
	const { sessionId, external, exceptions, csp } = tab;
	const q = net === 'testnet' ? '?Override+Network+Type=Testnet' : '';
	await cdp.send('Page.navigate', { url: `${baseUrl}${q}` }, sessionId);

	// The app does not reload when the service worker takes control (only on
	// a back/forward-cache restore, or after the user accepts an update), but
	// "ready" still counts only once it has held with no top-level navigation
	// for SETTLE_MS, so a navigation during boot cannot be probed half-way.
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
			await readShim(cdp, tab);
			await drainReports(server, tab);
			throw new Error(`${net}: wallet did not boot within ${BOOT_TIMEOUT_MS / 1000} s.\n  state: ${JSON.stringify(why.result && why.result.value)}\n  page exceptions: ${exceptions.slice(0, 5).join(' | ') || 'none'}\n  404s: ${[...missesOf()].join(', ') || 'none'}\n  CSP violations: ${[...csp].sort().join('\n    ') || 'none'}`);
		}
		await new Promise((r2) => setTimeout(r2, 500));
	}
	// Foreign slates (made by grin-wallet from our own S1) are handed to the
	// page as data; probes.js reads them back with Accio's own decoder.
	const interop = {};
	const s2File = path.join(FIXTURES, 'interop', `${net}_s2.slatepack`);
	if (fs.existsSync(s2File)) interop[net] = fs.readFileSync(s2File, 'utf8').trim();
	await cdp.send('Runtime.evaluate', { expression: `window.__goldenInterop = ${JSON.stringify(interop)};` }, sessionId);
	// Wallet records the untouched app wrote (keystore.js); probe 10 opens them.
	const keystore = {};
	const ksFile = path.join(FIXTURES, `keystore_v1_${net}.json`);
	if (fs.existsSync(ksFile)) keystore[net] = JSON.parse(fs.readFileSync(ksFile, 'utf8'));
	await cdp.send('Runtime.evaluate', { expression: `window.__goldenKeystore = ${JSON.stringify(keystore)};` }, sessionId);
	const inj = await cdp.send('Runtime.evaluate', { expression: probesSrc }, sessionId);
	if (inj.exceptionDetails) throw new Error(`${net}: probes.js failed to load: ${inj.exceptionDetails.exception && inj.exceptionDetails.exception.description}`);
	const res = await cdp.send('Runtime.evaluate', { expression: '__goldenProbes()', awaitPromise: true, returnByValue: true, timeout: 300000 }, sessionId);
	if (res.exceptionDetails) {
		throw new Error(`${net}: probes threw: ${(res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text}`);
	}
	await readShim(cdp, tab);
	await drainReports(server, tab);
	await closeTab(cdp, tab);
	return { values: res.result.value, external: [...external].sort(), sockets: [...tab.sockets].sort(), exceptions, csp: [...csp].sort(), bootMs: Date.now() - t0 };
}

// What an error page must have done once loaded: its scripts ran to the end
// (FILES and Language defined, the readystatechange handler took "loading" off
// the body) and it shows its own heading.
const ERROR_PAGE_EXPR = `(() => {
	const t = (f) => { try { return f(); } catch (e) { return 'throws: ' + String(e).slice(0, 80); } };
	return {
		readyState: document.readyState,
		files: t(() => typeof FILES), language: t(() => typeof Language),
		body_loading: t(() => document.body.classList.contains('loading')),
		heading: t(() => document.querySelector('aside.message h2').textContent.trim()),
		title: document.title,
	};
})()`;

// Every error page the build publishes, loaded as nginx serves one (at the
// URL that failed, under the same headers), in a context of its own so the
// wallet's service worker does not answer for it. A page must raise no CSP
// violation and no exception, and must finish its own scripts.
async function checkErrorPages(cdp, server, siteDir) {
	const dir = path.join(siteDir, 'errors');
	const pages = fs.readdirSync(dir).filter((f) => /\.html$/.test(f)).sort();
	const fails = [];
	const port = server.address().port;
	for (const name of pages) {
		const tab = await openTab(cdp, CSP_SHIM);
		const empty = fs.statSync(path.join(dir, name)).size === 0;
		await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}${ERROR_PATH}${name}` }, tab.sessionId);
		let st = null;
		const t0 = Date.now();
		while (Date.now() - t0 < 30000) {
			const r = await cdp.send('Runtime.evaluate', { expression: ERROR_PAGE_EXPR, returnByValue: true }, tab.sessionId).catch(() => null);
			st = r && r.result && r.result.value;
			if (st && st.readyState === 'complete') break;
			await new Promise((r2) => setTimeout(r2, 250));
		}
		await new Promise((r2) => setTimeout(r2, 500));
		const r = await cdp.send('Runtime.evaluate', { expression: ERROR_PAGE_EXPR, returnByValue: true }, tab.sessionId).catch(() => null);
		st = (r && r.result && r.result.value) || st;
		await readShim(cdp, tab);
		await drainReports(server, tab);
		await closeTab(cdp, tab);
		const own = [];
		if (!st || st.readyState !== 'complete') own.push('did not finish loading');
		else if (!empty && (st.files !== 'object' || st.language !== 'object' && st.language !== 'function' || st.body_loading !== false || !st.heading)) own.push('its scripts did not run: ' + JSON.stringify(st));
		for (const v of [...tab.csp].sort()) own.push('csp: ' + v);
		for (const e of tab.exceptions) own.push('exception: ' + e);
		console.log(`[errors] ${name}: ${own.length ? 'FAIL' : 'ok'}${empty ? ' (empty page)' : ` — "${st && st.heading}"`}`);
		for (const f of own) fails.push(`${name}: ${f}`);
	}
	return fails;
}

// A page the service worker caches ("Cache" in FILES: index.html, and the
// error pages error.html, where a fatal error sends the wallet, and 503.html)
// is served from that cache when the server cannot be reached, so every script
// and stylesheet it loads must be cached too, or the cached page opens without
// its code. Read from the built site: golden's own host is not the one the
// worker serves from its cache, so a browser run cannot reach that path.
function precacheChecks(siteDir) {
	const sw = fs.readFileSync(path.join(siteDir, 'scripts', 'service_worker.js'), 'utf8');
	const m = sw.match(/^const FILES = (\{[^\n]*\});$/m);
	if (!m) return ['scripts/service_worker.js: no FILES table'];
	const files = JSON.parse(m[1]);
	const fails = [];
	for (const [key, entry] of Object.entries(files)) {
		const page = key === './' ? './index.html' : key;
		if (!entry.Cache || !/\.html$/.test(page)) continue;
		const html = fs.readFileSync(path.join(siteDir, page), 'utf8').replace(/<!--[\s\S]*?-->/g, '').replace(/<noscript>[\s\S]*?<\/noscript>/g, '');
		const dir = path.posix.dirname(page.slice(2));
		const refs = [...html.matchAll(/<script\b[^>]*?\ssrc="([^"]+)"|<link\b(?=[^>]*\srel="stylesheet")[^>]*?\shref="([^"]+)"/g)].map((r) => r[1] || r[2]);
		for (const ref of new Set(refs)) {
			if (/^(?:[a-z]+:|\/\/)/i.test(ref)) continue;
			const target = './' + path.posix.normalize(path.posix.join(dir, ref.split('?')[0]));
			if (!files[target]) fails.push(`${page.slice(2)} loads ${target.slice(2)}, which is not in FILES`);
			else if (!files[target].Cache) fails.push(`${page.slice(2)} is cached but loads ${target.slice(2)}, which is not`);
		}
	}
	return fails;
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
	// Probe 11's npubs against test/golden/nostr_identity.js, which loads no
	// Accio code. The other label's npubs are the other network's, so a label
	// swapped between networks fails on both.
	const other = ext[net === 'mainnet' ? 'testnet' : 'mainnet'] || {};
	const nostr = (values.nostr && values.nostr.ok) || {};
	for (const [label, gotNpub, wantNpub] of [
		['seed A npub', nostr.npub_a, want.nostr_npub_seed_a],
		['seed B npub', nostr.npub_b, want.nostr_npub_seed_b],
		['seed A npub under the other label', nostr.npub_a_other_label, other.nostr_npub_seed_a],
		['seed B npub under the other label', nostr.npub_b_other_label, other.nostr_npub_seed_b],
	]) {
		if (wantNpub && gotNpub !== wantNpub) fails.push(`external: ${label} ${gotNpub} != nostr_identity.js's ${wantNpub}`);
	}
	// Properties that must hold outright, whatever was recorded.
	const at = (p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), values);
	const must = [
		['slate.steps.ok.s1_reserialized_identical', true],
		['slate.steps.ok.receiver_signature_set', true],
		['slate.steps.ok.s3_has_payment_proof', true],
		['slatepack.plain_round_trip', true],
		['seed_a.mnemonic_round_trip', true],
		['nostr.ok.table.payment', 'receive'],
		['nostr.ok.table.payment_again', 'drop: seen'],
		['nostr.ok.table.author_not_signer', 'drop: unwrap'],
		['nostr.ok.table.reply_wrong_sender', 'drop: wrong sender'],
		['nostr.ok.table.reply_second', 'drop: consumed'],
		['nostr.ok.budget_500.drop: budget', 500 - 120],
		['nostr.ok.budget_dropped_read_again', 'drop: unwrap'],
		['nostr.ok.after_stop.key_zeroed', true],
	];
	// A payment received while a send waits for its reply must not stall the reply.
	const lockOrder = at('nostr.ok.lock_order');
	if (!Array.isArray(lockOrder) || lockOrder.includes('deadlock') || !lockOrder.includes('reply delivered')) {
		fails.push(`invariant: the reply must reach a send whose wallet lock a pending receive waits on, got ${JSON.stringify(lockOrder)}`);
	}
	if (fs.existsSync(path.join(FIXTURES, 'interop', `${net}_s2.slatepack`))) {
		must.push(['interop.finalize_foreign_s2.ok.receiver_signature_present', true]);
	}
	for (const [p, v] of must) {
		if (at(p) !== v) fails.push(`invariant: ${p} must be ${JSON.stringify(v)}, got ${JSON.stringify(at(p))}`);
	}
	return fails.concat(keystoreChecks(net, values));
}

// The first `n` bytes of a XOR b, as hex.
function xorHex(a, b, n) {
	const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex');
	const out = Buffer.alloc(n);
	for (let i = 0; i < n; ++i) out[i] = x[i] ^ y[i];
	return out.toString('hex');
}

// Audit A-24: under one key, AES-GCM with ONE IV for the seed and the 25th
// word gives one keystream, so the XOR of the two ciphertexts is the XOR of
// the two plaintexts (over the shorter length). That is what a record leaks.
function a24Shaped(record, opened) {
	const encSeed = record.value.EncryptedSeed.hex, encWord = record.value.EncryptedBIP39Salt.hex;
	const n = Math.min(opened.seed.length, opened.word.length) / 2;
	return xorHex(encSeed, encWord, n) === xorHex(opened.seed, opened.word, n);
}

// Key-store properties that hold outright (probe 10 + fixtures/keystore_v1_<net>.json):
// each fixture record opens; each word is the word the Recover screen was
// given; the untouched app's records ARE A-24-shaped (which also proves the
// XOR test can see the leak); and the seed-B record derives golden's own
// seed-B address, so a record restored from that seed gives golden's address.
function keystoreChecks(net, values) {
	const file = path.join(FIXTURES, `keystore_v1_${net}.json`);
	if (!fs.existsSync(file)) return [];
	const fx = JSON.parse(fs.readFileSync(file, 'utf8'));
	const fails = [];
	const v1 = (values.keystore || {}).v1_open || {};
	const words = Object.fromEntries(fx.recovers.map((r) => [r.role, r.word_hex]));
	for (const rec of fx.records) {
		const got = v1[rec.role];
		if (!got || !got.ok) { fails.push(`keystore: v1 record ${rec.role} did not open: ${JSON.stringify(got)}`); continue; }
		if (rec.role in words && got.ok.word !== words[rec.role]) fails.push(`keystore: ${rec.role} opened to word ${got.ok.word}, the Recover screen was given ${words[rec.role]}`);
		if (got.ok.word !== null && !a24Shaped(rec, got.ok)) fails.push(`keystore: v1 record ${rec.role} is not A-24-shaped (the fixture is not what the untouched app writes)`);
	}
	const b = v1.b_no_word && v1.b_no_word.ok;
	if (!b || !values.address_b0 || b.address !== values.address_b0.slatepack) fails.push(`keystore: seed B's record derives ${b && b.address}, golden's seed-B address is ${values.address_b0 && values.address_b0.slatepack}`);
	if (!v1.a_long_word || !v1.a_long_word.ok || (v1.a_long_word.ok.word || '').length <= v1.a_long_word.ok.seed.length) fails.push('keystore: the long word must be longer than the seed');
	if (values.keystore && values.keystore.migrate) fails.push(...keystoreV2Checks(fx, values.keystore));
	return fails;
}

// The separate-IV format (the A-24 fix), checked outright: encrypt sets no
// field in memory; each re-encrypted record opens to what its v1 record
// opened to; the migration writes version 2, a fresh salt, a word IV that is
// not the seed IV (none without a word), and records whose two ciphertexts
// no longer XOR to seed XOR word; and every malformed shape is refused as
// 'Invalid wallet.' before decrypting.
function keystoreV2Checks(fx, ks) {
	const fails = [];
	const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
	for (const rec of fx.records) {
		const role = rec.role, v1 = ks.v1_open[role] && ks.v1_open[role].ok;
		const enc = ks.v2_encrypt[role], open2 = ks.v2_open[role], mig = ks.migrate[role];
		if (!enc || !enc.ok) { fails.push(`keystore: v2_encrypt ${role} failed: ${JSON.stringify(enc)}`); continue; }
		if (!same(enc.ok.memory_before, enc.ok.memory_after)) fails.push(`keystore: encryptSeedAndBip39Salt changed ${role}'s fields in memory (it must set none)`);
		if (enc.ok.bip39_salt_initialization_vector === enc.ok.initialization_vector) fails.push(`keystore: v2_encrypt ${role} drew one IV twice`);
		if (!open2 || !same(open2.ok, v1)) fails.push(`keystore: the v2 record of ${role} does not open to its v1 values: ${JSON.stringify(open2)}`);
		if (!mig || !mig.ok) { fails.push(`keystore: migrate ${role} failed: ${JSON.stringify(mig)}`); continue; }
		const m = mig.ok.record;
		if (m.version !== 2) fails.push(`keystore: migrated ${role} has version ${m.version}`);
		if (m.salt === rec.value.Salt.hex) fails.push(`keystore: migrated ${role} kept the v1 salt`);
		if ((m.encrypted_bip39_salt === null) !== (m.bip39_salt_initialization_vector === null)) fails.push(`keystore: migrated ${role} has a word IV without a word or a word without a word IV`);
		if (m.bip39_salt_initialization_vector !== null && m.bip39_salt_initialization_vector === m.initialization_vector) fails.push(`keystore: migrated ${role} uses the seed IV for the word`);
		if (m.encrypted_bip39_salt !== null && a24Shaped({ value: { EncryptedSeed: { hex: m.encrypted_seed }, EncryptedBIP39Salt: { hex: m.encrypted_bip39_salt } } }, v1)) fails.push(`keystore: migrated ${role} is still A-24-shaped (its ciphertexts XOR to seed XOR word)`);
		if (!same(mig.ok.opened, v1)) fails.push(`keystore: migrated ${role} does not open to its v1 values`);
		if (mig.ok.migrated_again !== false) fails.push(`keystore: a migrated ${role} would be migrated again`);
	}
	const want = {
		word_without_word_iv: 'Invalid wallet.', version_3: 'Invalid wallet.', word_iv_equals_seed_iv: 'Invalid wallet.',
		word_iv_without_word: 'Invalid wallet.', version_absent_is_v1: 'Incorrect password.', encrypt_with_one_iv: 'Invalid BIP39 salt initialization vector.',
	};
	for (const [k, e] of Object.entries(want)) {
		const got = ks.reject && ks.reject[k];
		if (!got || got.error !== e) fails.push(`keystore: reject.${k} must fail with ${JSON.stringify(e)}, got ${JSON.stringify(got)}`);
	}
	return fails;
}

// ── keystore phase ──────────────────────────────────────────────────────────
// The key store as the app uses it, through its screens (keystore.js), in
// fresh browser contexts:
//   1. the v1 fixture records + pepper put into IndexedDB, reload, unlock: the
//      unlock migrates every record (read the moment unlock resolves, so a
//      migration left running in the background fails), each opens to the
//      values its v1 record opened to (probe 10);
//   2. reload + unlock again: nothing moves (no second migration);
//   3. rename a wallet, reload, unlock: a save with no new crypto values
//      writes the same crypto fields back (saveWallet's getter half);
//   4. a fresh profile: create + the three Recovers on THIS build, reload,
//      unlock: the create path writes v2 records that open to the same seeds,
//      words and addresses, and seed B's address is golden's;
//   5. a fresh profile with the v1 records, one save made to fail during the
//      unlock: the unlock still succeeds, every record is still byte-equal v1
//      (one transaction), and the next unlock migrates them. A failed
//      migration must never lock the user out.
const K = require('./keystore.js');
const { nostrPhase } = require('./nostr_phase.js');
const CRYPTO_FIELDS = ['EncryptionVersion', 'Salt', 'NumberOfIterations', 'InitializationVector', 'BIP39SaltInitializationVector', 'EncryptedSeed', 'EncryptedBIP39Salt'];

function hexOf(v) { return v && v.$type === 'Uint8Array' ? v.hex : v; }
function cryptoOf(rec) { return Object.fromEntries(CRYPTO_FIELDS.map((f) => [f, f in rec.value ? hexOf(rec.value[f]) : '(absent)'])); }

// Each record: version 2, the word IV present iff a word is, not the seed IV,
// the two ciphertexts not XORing to seed XOR word; and it opens to `want`.
function v2RecordChecks(label, records, opened, wantByKey) {
	const fails = [];
	const salts = new Set(), ivs = new Set();
	for (const r of records) {
		const c = cryptoOf(r), at = `${label} record ${r.key}`;
		if (c.EncryptionVersion !== 2) fails.push(`${at}: EncryptionVersion ${JSON.stringify(c.EncryptionVersion)}, expected 2`);
		const wordIv = c.BIP39SaltInitializationVector;
		if (wordIv === '(absent)') fails.push(`${at}: no BIP39SaltInitializationVector field`);
		else if ((c.EncryptedBIP39Salt === null) !== (wordIv === null)) fails.push(`${at}: word IV ${wordIv === null ? 'missing for' : 'present without'} a word`);
		if (typeof wordIv === 'string' && wordIv !== '(absent)' && wordIv === c.InitializationVector) fails.push(`${at}: the word uses the seed IV`);
		salts.add(c.Salt); ivs.add(c.InitializationVector); if (typeof wordIv === 'string' && wordIv !== '(absent)') ivs.add(wordIv);
		const o = opened[r.key];
		if (!o || !o.ok) { fails.push(`${at}: does not open: ${JSON.stringify(o)}`); continue; }
		if (c.EncryptedBIP39Salt !== null && a24Shaped({ value: { EncryptedSeed: { hex: c.EncryptedSeed }, EncryptedBIP39Salt: { hex: c.EncryptedBIP39Salt } } }, o.ok)) fails.push(`${at}: A-24-shaped (its ciphertexts XOR to seed XOR word)`);
		const want = wantByKey[r.key];
		if (want && JSON.stringify(o.ok) !== JSON.stringify(want)) fails.push(`${at}: opens to ${JSON.stringify(o.ok).slice(0, 160)}, expected ${JSON.stringify(want).slice(0, 160)}`);
	}
	if (salts.size !== records.length) fails.push(`${label}: two records share a salt`);
	const ivCount = records.reduce((n, r) => { const w = cryptoOf(r).BIP39SaltInitializationVector; return n + 1 + (typeof w === 'string' && w !== '(absent)' ? 1 : 0); }, 0);
	if (ivs.size !== ivCount) fails.push(`${label}: two IVs are equal`);
	return fails;
}

async function keystoreTab(cdp, url) {
	const tab = await openTab(cdp, RNG_SHIM + FIRST_VISIT_SHIM + CSP_SHIM);
	tab.goto = async () => {
		await cdp.send('Page.navigate', { url }, tab.sessionId);
		const t0 = Date.now();
		for (;;) {
			const r = await cdp.send('Runtime.evaluate', { expression: READY_EXPR, returnByValue: true }, tab.sessionId).catch(() => null);
			if (r && r.result && r.result.value === true) break;
			if (Date.now() - t0 > BOOT_TIMEOUT_MS) throw new Error('keystore phase: the wallet did not boot');
			await new Promise((r2) => setTimeout(r2, 300));
		}
		await K.hookUnlock(cdp, tab.sessionId);
	};
	return tab;
}

async function keystorePhase(cdp, base, net) {
	const fxFile = path.join(FIXTURES, `keystore_v1_${net}.json`);
	if (!fs.existsSync(fxFile)) return ['keystore phase: no ' + fxFile];
	const fx = JSON.parse(fs.readFileSync(fxFile, 'utf8'));
	const golden = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${net}.json`), 'utf8'));
	const v1 = golden.keystore.v1_open;
	const wantByKey = Object.fromEntries(fx.records.map((r) => [r.key, v1[r.role].ok]));
	const url = base + (net === 'testnet' ? '?Override+Network+Type=Testnet' : '');
	const fails = [];
	const step = (name, f) => { for (const x of f) fails.push(`${name}: ${x}`); };
	// What each profile opened, over the whole phase: it is the only phase that unlocks a wallet.
	const seen = { external: new Set(), sockets: new Set() };
	const note = (t) => { for (const h of t.external) seen.external.add(h); for (const u of t.sockets) seen.sockets.add(u); };

	// 1-3 and 6: the fixture's v1 records in a fresh profile.
	let tab = await keystoreTab(cdp, url);
	const sid = tab.sessionId;
	try {
		await tab.goto();
		await K.waitFor(cdp, sid, 'the create screen', (s) => s.create);
		await K.loadRecords(cdp, sid, fx);
		const loaded = await K.dumpRecords(cdp, sid);
		if (JSON.stringify(loaded) !== JSON.stringify(fx.records.map((r) => ({ key: r.key, value: r.value })))) step('load', ['the records read back differ from the fixture']);
		await tab.goto();
		await K.raceSave(cdp, sid);
		await K.unlock(cdp, sid);
		const migrated = await K.afterUnlock(cdp, sid);
		step('1 migrate (read when unlock resolved)', v2RecordChecks('migrated', migrated, await K.openRecords(cdp, sid, migrated), wantByKey));
		for (const r of migrated) {
			const old = fx.records.find((x) => x.key === r.key);
			if (cryptoOf(r).Salt === hexOf(old.value.Salt)) step('1 migrate', [`record ${r.key} kept its v1 salt`]);
			const rest = (rec) => JSON.stringify(Object.fromEntries(Object.entries(rec.value).filter(([k]) => !CRYPTO_FIELDS.includes(k))));
			if (rest(r) !== rest(old)) step('1 migrate', [`record ${r.key}: a field other than the encryption moved`]);
		}
		const locked = await K.evaluate(cdp, sid, 'window.__goldenMigrationLocked');
		if (JSON.stringify(locked) !== '[true,true]') step('1 migrate', [`the password was set while the migration ran (locked at its start, end: ${JSON.stringify(locked)})`]);
		// A save of the first wallet issued while the migration held the store (as a sync would) waits
		// for it, then writes from memory: the same encryption fields, or the migration was undone.
		const race = await K.raceResult(cdp, sid);
		const raced = await K.dumpRecords(cdp, sid);
		if (race !== 'saved') step('1 racing save', [`the save racing the migration: ${race}`]);
		else if (JSON.stringify(raced.map(cryptoOf)) !== JSON.stringify(migrated.map(cryptoOf))) step('1 racing save', ['a save that waited for the migration wrote other encryption fields: ' + JSON.stringify(raced.map(cryptoOf)).slice(0, 300)]);
		await tab.goto();
		await K.unlock(cdp, sid);
		const again = await K.afterUnlock(cdp, sid);
		if (JSON.stringify(again.map(cryptoOf)) !== JSON.stringify(migrated.map(cryptoOf))) step('2 second unlock', ['the encryption moved again']);
		await K.rename(cdp, sid, 1, 'golden renamed');
		await tab.goto();
		await K.unlock(cdp, sid);
		const renamed = await K.afterUnlock(cdp, sid);
		if (JSON.stringify(renamed.map(cryptoOf)) !== JSON.stringify(migrated.map(cryptoOf))) step('3 rename', ['a save with no new crypto values changed the crypto fields: ' + JSON.stringify(renamed.map(cryptoOf)).slice(0, 300)]);
		const names = renamed.map((r) => r.value.Name);
		if (names.filter((n) => n === 'golden renamed').length !== 1) step('3 rename', [`the rename did not land on one record: ${JSON.stringify(names)}`]);
		step('3 rename', v2RecordChecks('renamed', renamed, await K.openRecords(cdp, sid, renamed), wantByKey));
		// 6: change the password, then a save from memory (a rename), then the new password unlocks.
		// Reseeded: after step 3's reload the pinned stream would repeat the migration's draws.
		await K.evaluate(cdp, sid, '__goldenRng.reseed("keystore-change-password")');
		await K.changePassword(cdp, sid, K.PASSWORD, K.NEW_PASSWORD);
		await K.rename(cdp, sid, 2, 'golden renamed after the password change');
		await tab.goto();
		await K.unlock(cdp, sid, K.NEW_PASSWORD);
		const changed = await K.afterUnlock(cdp, sid);
		step('6 change password', v2RecordChecks('changed', changed, await K.openRecords(cdp, sid, changed, K.NEW_PASSWORD), wantByKey));
		for (const r of changed) {
			const was = renamed.find((x) => x.key === r.key);
			if (!was || cryptoOf(r).Salt === cryptoOf(was).Salt) step('6 change password', [`record ${r.key} kept its salt`]);
		}
		if (changed.filter((r) => r.value.Name === 'golden renamed after the password change').length !== 1) step('6 change password', ['the rename after the change did not land on one record']);
	} catch (e) {
		step('1-3, 6 v1 records', [e.message]);
	} finally {
		note(tab);
		await closeTab(cdp, tab);
	}

	// 4: the create path, a fresh profile, this build.
	tab = await keystoreTab(cdp, url);
	try {
		const s4 = tab.sessionId;
		await tab.goto();
		await K.evaluate(cdp, s4, '__goldenRng.reseed("keystore-create")');
		await K.createPassword(cdp, s4);
		for (const rec of K.RECOVERS) await K.recover(cdp, s4, rec);
		await tab.goto();
		await K.unlock(cdp, s4);
		const created = await K.afterUnlock(cdp, s4);
		if (created.length !== K.ROLES.length) step('4 create', [`${created.length} records, expected ${K.ROLES.length}`]);
		// The created wallet has a fresh seed; the recovered ones must open to probe 10's values.
		const want4 = Object.fromEntries(created.map((r, i) => [r.key, K.ROLES[i] === 'created' ? undefined : v1[K.ROLES[i]].ok]));
		const opened = await K.openRecords(cdp, s4, created);
		step('4 create', v2RecordChecks('created', created, opened, want4));
		const b = created[K.ROLES.indexOf('b_no_word')];
		if (!b || !opened[b.key] || !opened[b.key].ok || opened[b.key].ok.address !== golden.address_b0.slatepack) step('4 create', [`seed B recovered on this build derives ${b && opened[b.key] && JSON.stringify(opened[b.key])}, golden's seed-B address is ${golden.address_b0.slatepack}`]);
		for (const x of tab.exceptions) step('4 create', ['page exception: ' + x]);
	} catch (e) {
		step('4 create', [e.message]);
	} finally {
		note(tab);
		await closeTab(cdp, tab);
	}

	// 5: a migration whose last save fails (the others already written in its transaction), a fresh profile.
	tab = await keystoreTab(cdp, url);
	try {
		const s5 = tab.sessionId;
		await tab.goto();
		await K.waitFor(cdp, s5, 'the create screen', (s) => s.create);
		await K.loadRecords(cdp, s5, fx);
		await tab.goto();
		await K.failNextSave(cdp, s5, fx.records.length);
		await K.unlock(cdp, s5);
		const kept = await K.afterUnlock(cdp, s5);
		if (await K.evaluate(cdp, s5, 'window.__goldenSaveFailures') !== 1) step('5 failed migration', ['the injected save failure did not fire exactly once']);
		if (JSON.stringify(kept) !== JSON.stringify(fx.records.map((r) => ({ key: r.key, value: r.value })))) step('5 failed migration', ['the records are not byte-equal v1 when the unlock resolves']);
		await tab.goto();
		await K.unlock(cdp, s5);
		const retried = await K.afterUnlock(cdp, s5);
		step('5 failed migration, next unlock', v2RecordChecks('retried', retried, await K.openRecords(cdp, s5, retried), wantByKey));
		for (const x of tab.exceptions) step('5 failed migration', ['page exception: ' + x]);
	} catch (e) {
		step('5 failed migration', [e.message]);
	} finally {
		note(tab);
		await closeTab(cdp, tab);
	}
	console.log(`[${net}] keystore phase WebSockets opened: ${seen.sockets.size ? [...seen.sockets].sort().join(', ') : 'none'}`);
	step('sockets', socketChecks([...seen.sockets]));
	return fails;
}

// The only host a freshly booted page may try is its own onion (Tor detection
// fetches it), taken from the oracle's build inputs. Anything else is a request
// a fresh profile makes on its own, e.g. prices, which are off until the user
// turns them on.
function outboundChecks(external) {
	const onion = siteOnion();
	return external.filter((h) => h !== onion).map((h) => `outbound: a fresh profile tried ${h}; only the site's own onion is expected`);
}

// An unlocked wallet with the default settings may open one WebSocket: its own
// listener, Listener.DEFAULT_LISTENER_ADDRESS, at the site's host + /listen (the
// page's host when served, 127.0.0.1 here; SNAP_DOMAIN in the standalone page,
// which has no host of its own). Any other socket is a rail the user did not
// turn on. Its HTTP requests go to the default node list and are not checked.
function ownSockets() {
	const env = fs.readFileSync(path.join(HERE, 'oracle', 'inputs.env'), 'utf8');
	const m = env.match(/^SNAP_DOMAIN=(\S+)$/m);
	if (!m) throw new Error('oracle/inputs.env has no SNAP_DOMAIN');
	return new Set(['ws://127.0.0.1/listen', `wss://${m[1]}/listen`]);
}
function socketChecks(sockets) {
	const own = ownSockets();
	return sockets.filter((u) => !own.has(u)).map((u) => `an unlocked wallet opened a WebSocket to ${u}; only the site's own listener is expected`);
}

// The onion the page may try (outboundChecks).
function siteOnion() {
	const m = fs.readFileSync(path.join(HERE, 'oracle', 'inputs.env'), 'utf8').match(/^SNAP_ONION=(\S+)$/m);
	if (!m) throw new Error('oracle/inputs.env has no SNAP_ONION');
	return m[1];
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
		console.log('usage: node run.js --site <built site dir> [--write [--force]] [--only nostr [--net mainnet|testnet]] [--chrome <exe>]');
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
		for (const net of (a.only ? [] : NETS)) {
			const r = await probeNet(cdp, base, net, probesSrc, misses, server);
			const fx = path.join(FIXTURES, `${net}.json`);
			console.log(`\n[${net}] booted in ${(r.bootMs / 1000).toFixed(1)} s; blocked outbound hosts: ${r.external.length ? r.external.join(', ') : 'none'}`);
			console.log(`[${net}] WebSockets opened: ${r.sockets.length ? r.sockets.join(', ') : 'none'}`);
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
		for (const net of (a.only ? [] : NETS)) {
			const t0 = Date.now();
			const k = await keystorePhase(cdp, base, net);
			if (k.length) {
				failed += k.length;
				console.log(`\n[${net}] keystore FAIL — ${k.length} problem(s):`);
				for (const line of k) console.log(`  ${line}`);
			} else {
				console.log(`\n[${net}] keystore PASS — v1 records migrate at unlock, once, before the password is set; a save racing it and a rename keep the encryption; the create path writes v2; a failed migration keeps the unlock and rolls back; a changed password unlocks (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
			}
		}
		if (K.dismissed.length) console.log(`[keystore] offline notices dismissed: ${K.dismissed.length} (${[...new Set(K.dismissed)].join(', ')})`);
		const nostrHelpers = { openTab, closeTab, readShim, drainReports, server, RNG_SHIM, FIRST_VISIT_SHIM, CSP_SHIM, READY_EXPR, onion: siteOnion(), ownSockets: ownSockets() };
		for (const net of (a.net ? [a.net] : NETS)) {
			const t0 = Date.now();
			const n = await nostrPhase(cdp, nostrHelpers, base, net, probesSrc);
			if (n.length) {
				failed += n.length;
				console.log(`\n[${net}] nostr FAIL — ${n.length} problem(s):`);
				for (const line of n) console.log(`  ${line}`);
			} else {
				console.log(`\n[${net}] nostr PASS — off opens nothing; on publishes each wallet's relay list, and again on each relay change, leaving the old relay; five refused payments make no transaction; the peer's S1 is answered with a plain S2 it reads and B finalizes; the same wrap again and a re-send make no second transaction; a lock mid-receive leaves no record and the unlock's catch-up receives it once; a send's reply is taken once, only from the key paid, held during a file pick, dropped once a file was chosen, never delivered after a stop; the send dialog ends on the reply and Cancel removes the send; its own pickers hold the reply, a cancel delivers it once and a chosen file wins; a name resolves and __proto__ does not; a forged relay list is not followed; AUTH answered; no secret key in any frame; a burst over the unwrap budget is dropped unopened; lock and off close every socket (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
			}
		}
		if (!single && !a.only) {
			console.log('');
			const e = await checkErrorPages(cdp, server, a.site);
			if (e.length) {
				failed += e.length;
				console.log(`[errors] FAIL — ${e.length} problem(s):`);
				for (const line of e) console.log(`  ${line}`);
			} else {
				console.log('[errors] PASS — every error page loads under the production headers with no CSP violation');
			}
			const pc = precacheChecks(a.site);
			if (pc.length) {
				failed += pc.length;
				console.log(`[precache] FAIL — ${pc.length} problem(s):`);
				for (const line of pc) console.log(`  ${line}`);
			} else {
				console.log('[precache] PASS — every script and stylesheet a cached page loads is cached too');
			}
		}
		if (a.only) console.log(failed ? '\nGOLDEN (nostr phase only): RED' : '\nGOLDEN (nostr phase only): no problem; a partial run is never GREEN');
		else console.log(failed ? '\nGOLDEN: RED' : (a.write ? '\nGOLDEN: fixtures recorded' : '\nGOLDEN: GREEN'));
		return failed ? 1 : 0;
	} finally {
		cleanup();
	}
}

// Run as a script; required as a module, it lends its server, browser and
// DevTools helpers to a tool that records fixtures (keystore_v1_<net>.json).
if (require.main === module) {
	main().then((code) => { process.exitCode = code; }, (err) => { console.error(`golden: ${err.message}`); process.exitCode = 2; });
} else {
	module.exports = { findChrome, startServer, launchChrome, killTree, Cdp, openTab, closeTab, RNG_SHIM, FIRST_VISIT_SHIM, CSP_SHIM, READY_EXPR };
}
