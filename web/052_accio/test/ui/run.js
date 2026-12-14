'use strict';
// Accio theme audit: renders the built wallet's screens in headless Chromium at
// three widths and fails on any finding of audit.js (low contrast, upstream
// violet, a light panel, text leaking out of a hidden row). Each screen is
// audited as it stands, then once per on-screen control under the mouse
// (hover) and once with keyboard focus on it (focus).
//
//   node run.js <built site dir> [--viewport desktop,mobile,narrow] [--shots <dir>] [--json <file>]
//
// Exit 0 = no finding, 1 = findings (printed), 2 = could not run (a screen was
// not reached). It reuses the golden harness's server, browser and screen
// helpers (../golden/run.js, ../golden/keystore.js): the same headers, the
// same "no host but 127.0.0.1" browser, the same process clean-up.
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('../golden/run.js');
const K = require('../golden/keystore.js');
const { auditExpr } = require('./audit.js');

const VIEWPORTS = {
	desktop: { width: 1366, height: 860, deviceScaleFactor: 1, mobile: false },
	mobile: { width: 390, height: 844, deviceScaleFactor: 1, mobile: true },
	narrow: { width: 320, height: 640, deviceScaleFactor: 1, mobile: true },
};
const PASSWORD = 'theme audit password';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
	const o = { site: null, viewports: Object.keys(VIEWPORTS), shots: null, json: null };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--viewport') o.viewports = argv[++i].split(',');
		else if (argv[i] === '--shots') o.shots = argv[++i];
		else if (argv[i] === '--json') o.json = argv[++i];
		else if (!o.site) o.site = argv[i];
		else throw new Error('unknown argument ' + argv[i]);
	}
	if (!o.site) throw new Error('usage: node run.js <built site dir> [--viewport a,b] [--shots dir] [--json file]');
	for (const v of o.viewports) if (!VIEWPORTS[v]) throw new Error('unknown viewport ' + v);
	return o;
}

// Every control the user can reach on this screen: visible, inside the
// viewport, not faded out, and the topmost element at its centre. Each is
// tagged data-ui-audit=<n> so the per-control passes can find it again.
const CONTROLS = `(() => [...document.querySelectorAll('button, input, select, a[href], [tabindex]')].filter((e) => {
	if (!e.getClientRects().length) return false;
	const cs = getComputedStyle(e);
	if (cs.visibility === 'hidden' || cs.display === 'none') return false;
	const r = e.getBoundingClientRect();
	if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return false;
	let o = 1;
	for (let x = e; x; x = x.parentElement) o *= Number(getComputedStyle(x).opacity);
	if (o < 0.1) return false;
	const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
	return !!top && (top === e || e.contains(top));
}).map((e, i) => {
	e.setAttribute('data-ui-audit', String(i));
	const r = e.getBoundingClientRect();
	return { i, x: r.left + r.width / 2, y: r.top + r.height / 2 };
}))()`;

async function tab(cdp, vpName, firstVisit) {
	const vp = VIEWPORTS[vpName];
	const t = await R.openTab(cdp, R.RNG_SHIM + (firstVisit ? '' : R.FIRST_VISIT_SHIM) + R.CSP_SHIM);
	const sid = t.sessionId;
	await cdp.send('Emulation.setDeviceMetricsOverride', vp, sid);
	if (vp.mobile) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sid);
	const ev = (e) => K.evaluate(cdp, sid, e);
	return {
		t, sid, ev,
		click: (sel) => ev(`(() => { const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find((b) => b.getClientRects().length > 0); if (!el) throw new Error('no visible ' + ${JSON.stringify(sel)}); el.click(); return true; })()`),
		state: () => K.state(cdp, sid),
		waitFor: (label, pred, ms) => K.waitFor(cdp, sid, label, pred, ms),
		idle: () => K.waitFor(cdp, sid, 'the idle unlocked screen', (s) => s.unlocked && !s.message && !s.loading && s.recoverEnabled),
		ok: () => ev(`document.querySelector('aside.message div.message > div > div > button').click(), true`),
		boot: async (url) => {
			await cdp.send('Page.navigate', { url }, sid);
			const t0 = Date.now();
			for (;;) {
				const r = await cdp.send('Runtime.evaluate', { expression: R.READY_EXPR, returnByValue: true }, sid).catch(() => null);
				if (r && r.result && r.result.value === true) return;
				if (Date.now() - t0 > 120000) throw new Error('the wallet did not boot');
				await sleep(300);
			}
		},
	};
}

async function main() {
	const o = parseArgs(process.argv.slice(2));
	if (o.shots) fs.mkdirSync(o.shots, { recursive: true });
	const server = await R.startServer(o.site);
	const base = `http://127.0.0.1:${server.address().port}/`;
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'accio-ui-'));
	const { child, ws } = R.launchChrome(R.findChrome(), profile);
	const findings = [];
	const missed = [];
	let cdp;
	const cleanup = () => { if (cdp) cdp.close(); R.killTree(child); server.close(); };
	try {
		cdp = new R.Cdp(await ws);
		await cdp.open;
		for (const v of o.viewports) {
			const record = async (a, screen) => {
				await sleep(1200);
				const add = (state) => (f) => findings.push({ viewport: v, screen, state, ...f });
				(await a.ev(auditExpr())).findings.forEach(add('static'));
				const controls = (await a.ev(CONTROLS)).slice(0, 80);
				for (const c of controls) {
					await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y }, a.sid);
					await sleep(250);
					(await a.ev(auditExpr(`[data-ui-audit="${c.i}"]`))).findings.forEach(add('hover'));
				}
				await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 }, a.sid);
				// A key press first, so programmatic focus counts as keyboard focus (:focus-visible).
				await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft' }, a.sid);
				await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft' }, a.sid);
				for (const c of controls) {
					const focused = await a.ev(`(() => { const el = document.querySelector('[data-ui-audit="${c.i}"]'); if (!el || el.disabled) return false; el.focus({ preventScroll: true }); return document.activeElement === el; })()`);
					if (!focused) continue;
					await sleep(200);
					(await a.ev(auditExpr(`[data-ui-audit="${c.i}"]`))).findings.forEach(add('focus'));
				}
				await a.ev('(document.activeElement && document.activeElement.blur && document.activeElement.blur(), true)');
				if (o.shots) {
					const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, a.sid);
					fs.writeFileSync(path.join(o.shots, `${v}_${screen}.png`), Buffer.from(r.data, 'base64'));
				}
				console.log(`[${v}] ${screen}: ${findings.filter((f) => f.viewport === v && f.screen === screen).length} finding(s), ${controls.length} control(s)`);
			};
			const attempt = async (label, fn) => { try { await fn(); } catch (e) { missed.push(`[${v}] ${label}: ${e.message.split('\n')[0]}`); } };

			// A first visit: each notice until OK, then the cookie notice.
			await attempt('first visit', async () => {
				const a = await tab(cdp, v, true);
				await cdp.send('Page.navigate', { url: base }, a.sid);
				for (let i = 0; i < 4; i++) {
					await sleep(3000);
					const st = await a.state();
					if (!st.message) break;
					await record(a, `first_visit_${i}`);
					await a.ok().catch(() => {});
				}
				await record(a, 'cookie_notice');
				await R.closeTab(cdp, a.t);
			});

			// A returning visitor: create, the passphrase, every section, Send, Recover, Lock.
			await attempt('wallet screens', async () => {
				const a = await tab(cdp, v, false);
				try {
					await a.boot(base);
					await a.waitFor('the create screen', (s) => s.create && !s.message);
					await record(a, 'create');
					await a.ev(`(() => { for (const n of ['Password', 'Confirm Password']) { const el = document.querySelector('div.locked div.create form input[name="' + n + '"]'); el.value = ${JSON.stringify(PASSWORD)}; el.dispatchEvent(new Event('input', { bubbles: true })); } document.querySelector('div.locked div.create form button[type=submit]').click(); return true; })()`);
					await a.waitFor('the passphrase', (s) => s.message && s.message.heading === 'New Wallet Passphrase' && s.message.enabled, 120000);
					await record(a, 'passphrase');
					await a.ok();
					await a.idle();
					await sleep(2000);
					await record(a, 'wallet');
					if (await a.ev(`(() => { const b = document.querySelector('div.wallets > button.expand'); return !!b && b.getClientRects().length > 0; })()`)) {
						await a.click('div.wallets > button.expand');
						await record(a, 'wallets_expanded');
						await a.click('div.wallets > button.expand');
					}
					await a.ev(`(() => { const s = document.querySelector('div.wallet.scrollable'); if (s) s.scrollTop = s.scrollHeight; return true; })()`);
					await record(a, 'wallet_scrolled');
					for (const section of ['account', 'settings', 'log', 'about']) {
						await a.idle();
						await a.click(`div.unlocked div.menu button.${section}`);
						await record(a, section);
						await a.ev(`(() => { const s = [...document.querySelectorAll('div.sections .scrollable')].find((e) => e.getClientRects().length && !e.closest('.hide')); if (s) s.scrollTop = s.scrollHeight; return true; })()`);
						await record(a, section + '_scrolled');
					}
					await a.idle();
					await a.click('div.wallets div.list > button');
					await sleep(800);
					await a.click('button.sendPayment');
					await record(a, 'send');
					// Nostr on with payment proofs required: the status block (its warning, the relays, the npub
					// line), then the refusal a bare name gets on Send. The relays cannot be reached here, which
					// changes nothing on screen: the rail runs and shows its npubs while it reconnects.
					await a.idle();
					await a.click('div.unlocked div.menu button.settings');
					for (const setting of ['Enable Nostr', 'Require Payment Proof']) {
						await a.idle();
						await a.click(`div.setting[data-setting="${setting}"] div.value button`);
					}
					await a.idle();
					for (let t0 = Date.now(); !(await a.ev(`!!document.querySelector('div.nostrStatus:not(.hide) span.npub')`)); await sleep(300)) {
						if (Date.now() - t0 > 60000) throw new Error('the npub line did not show');
					}
					await a.ev(`(document.querySelector('div.setting[data-setting="Enable Nostr"]').scrollIntoView({ block: 'start' }), true)`);
					await record(a, 'settings_nostr');
					await a.click('div.wallets div.list > button');
					await sleep(800);
					await a.click('button.sendPayment');
					// The section slides in disabled; a click before it is enabled does nothing.
					for (let t0 = Date.now(); !(await a.ev(`[...document.querySelectorAll('button.send')].some((b) => b.getClientRects().length > 0 && !b.disabled)`)); await sleep(200)) {
						if (Date.now() - t0 > 30000) throw new Error('the Send button stayed disabled');
					}
					await a.ev(`(() => { const el = [...document.querySelectorAll('input.recipientAddress')].find((e) => e.getClientRects().length > 0); el.value = 'alice'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
					await a.click('button.send');
					await a.waitFor('the Nostr refusal', (s) => s.message && s.message.heading === 'Send Error' && s.message.enabled);
					await record(a, 'send_nostr_refused');
					await a.ok();
					await a.idle();
					await a.click('div.wallets button.recover');
					await a.waitFor('the Recover Wallet message', (s) => s.message && s.message.heading === 'Recover Wallet' && s.message.enabled);
					await record(a, 'recover');
					await a.ev(`[...document.querySelectorAll('aside.message div.message > div > div > button')].find((b) => b.textContent.trim() === 'Cancel').click(), true`);
					await a.idle();
					await a.click('div.unlocked div.menu button.lock');
					await a.waitFor('the unlock screen', (s) => s.unlock && !s.message);
					await record(a, 'unlock');
				} finally {
					await R.closeTab(cdp, a.t);
				}
			});

			// The error pages nginx serves, the way golden loads them.
			for (const page of ['404.html', '503.html', 'error.html']) {
				await attempt('error page ' + page, async () => {
					const a = await tab(cdp, v, false);
					await cdp.send('Page.navigate', { url: base + '__golden/no-such-page/' + page }, a.sid);
					await sleep(2000);
					await record(a, 'error_' + page.replace('.html', ''));
					await R.closeTab(cdp, a.t);
				});
			}
		}
	} finally {
		cleanup();
		await sleep(500);
		fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
	}
	if (o.json) fs.writeFileSync(o.json, JSON.stringify({ findings, missed }, null, 1));
	// One line per distinct finding, with where it was seen.
	const seen = new Map();
	for (const f of findings) {
		const k = `${f.kind} [${f.state}] ${f.path}: ${f.detail}`;
		if (!seen.has(k)) seen.set(k, []);
		seen.get(k).push(`${f.viewport}/${f.screen}`);
	}
	for (const [k, where] of seen) console.log(`FINDING ${k}\n        on ${where.slice(0, 4).join(', ')}${where.length > 4 ? ` +${where.length - 4}` : ''}`);
	for (const m of missed) console.log(`NOT REACHED ${m}`);
	if (missed.length) { console.log('\nUI AUDIT: could not run every screen'); return 2; }
	console.log(seen.size ? `\nUI AUDIT: RED (${seen.size} distinct finding(s))` : '\nUI AUDIT: GREEN');
	return seen.size ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (err) => { console.error(`ui audit: ${err.message}`); process.exitCode = 2; });
