// Accio golden: the key store, driven through the wallet's own screens.
//
// Probes (probes.js) call the wallet's classes, but the app instance that owns
// the wallets is never stored where a probe can reach it, so whatever the app
// does with a wallet RECORD (create it, unlock it, migrate it, save it again)
// can only be tested the way a person does it: through the create, unlock and
// Recover screens. This module drives those screens over the DevTools protocol
// and reads the records back from IndexedDB.
//
// Used by run.js (the keystore phase) and by the tool that recorded
// fixtures/keystore_v1_<net>.json on the untouched tree (see README).
'use strict';

// The two BIP-39 test vectors probes.js uses (seed A: zero entropy, seed B:
// 0x7f entropy, both 24 words). Public: they must never hold funds.
const SEED_A = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';
const SEED_B = 'legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title';

// The three Recovers, in order. A 25th word is the REST of the line after 24
// words (Common.splitRemaining), so neither word holds whitespace. The long
// word is 40 bytes, longer than the 32-byte seed, so both encryptions cover the
// whole seed. The short one is non-ASCII: the app encodes the word as UTF-8
// without NFKD, and the fixture pins those bytes. Seed B is recovered as a
// "Grin wallet" (BIP-39 box unticked), the derivation golden's address_b0 uses.
const LONG_WORD = 'AccioGoldenKeystore-40-bytes-of-ASCII-ok';
const SHORT_WORD = 'grïn€';
const RECOVERS = [
	{ role: 'a_long_word', passphrase: SEED_A + ' ' + LONG_WORD, bip39: true, word: LONG_WORD },
	{ role: 'a_short_word', passphrase: SEED_A + ' ' + SHORT_WORD, bip39: true, word: SHORT_WORD },
	{ role: 'b_no_word', passphrase: SEED_B, bip39: false, word: null },
];
// The create screen makes one wallet of its own (a fresh seed) with the
// password; it is the first record.
const ROLES = ['created'].concat(RECOVERS.map((r) => r.role));
const PASSWORD = 'golden keystore password';
const NEW_PASSWORD = 'golden keystore password, changed';

if (Buffer.byteLength(LONG_WORD) !== 40) throw new Error('keystore.js: LONG_WORD must be 40 bytes');

// ── page helpers ─────────────────────────────────────────────────────────────
async function evaluate(cdp, sessionId, expression, awaitPromise = false) {
	const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, timeout: 120000 }, sessionId);
	if (r.exceptionDetails) throw new Error(`page: ${(r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text}`);
	return r.result.value;
}

// What the screen shows, read from the DOM the app draws.
const STATE_EXPR = `(() => {
	const vis = (el) => !!el && el.getClientRects().length > 0 && !el.closest('.hide');
	const q = (s) => document.querySelector(s);
	const msg = q('aside.message');
	const buttons = msg ? [...msg.querySelectorAll('div.message > div > div > button')] : [];
	return {
		create: vis(q('div.locked div.create form')) && !q('div.locked div.create form button[type=submit]').disabled,
		unlock: vis(q('div.locked div.unlock form')) && !q('div.locked div.unlock form button[type=submit]').disabled,
		unlocked: vis(q('div.unlocked')) && !q('div.unlocked').classList.contains('hide'),
		message: vis(msg) ? {
			heading: (msg.querySelector('h2') || {}).textContent || '',
			text: ((msg.querySelector('p') || {}).innerText || '').slice(0, 300),
			buttons: buttons.filter((b) => vis(b)).map((b) => b.textContent.trim()),
			enabled: buttons.some((b) => vis(b) && !b.disabled),
		} : null,
		recoverEnabled: !!q('div.wallets button.recover') && !q('div.wallets button.recover').disabled,
		walletButtons: document.querySelectorAll('div.wallets div.list > button').length,
		loading: document.body.classList.contains('loading') || !!q('div.locked form button.loading') || (vis(msg) && !!q('aside.message button.loading')),
	};
})()`;

async function state(cdp, sid) { return evaluate(cdp, sid, STATE_EXPR); }

// Notices the app shows because the harness lets it reach no node and no
// listener (every host but 127.0.0.1 fails to resolve). They are dismissed
// with their one OK button and counted, and say nothing about the key store.
const OFFLINE_NOTICES = ['Listener Error', 'Node Error'];
const dismissed = [];

async function waitFor(cdp, sid, label, pred, timeoutMs = 60000) {
	const t0 = Date.now();
	let st;
	for (;;) {
		st = await state(cdp, sid);
		if (pred(st)) return st;
		if (st.message && OFFLINE_NOTICES.includes(st.message.heading) && st.message.enabled && st.message.buttons.length === 1 && st.message.buttons[0] === 'OK' && !st.loading) {
			dismissed.push(st.message.heading);
			await evaluate(cdp, sid, clickExpr(MESSAGE_BUTTON, 0)).catch(() => {});
			await new Promise((r) => setTimeout(r, 300));
			continue;
		}
		if (Date.now() - t0 > timeoutMs) throw new Error(`keystore: timed out waiting for ${label}; screen: ${JSON.stringify(st)}`);
		await new Promise((r) => setTimeout(r, 200));
	}
}

// Type into an input the way a person does (value + input event), so the
// app's own listeners see it.
function typeExpr(selector, value) {
	return `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('no ' + ${JSON.stringify(selector)}); el.focus(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`;
}

function clickExpr(selector, index = 0) {
	return `(() => { const els = document.querySelectorAll(${JSON.stringify(selector)}); const el = els[${index}]; if (!el) throw new Error('no ' + ${JSON.stringify(selector)} + ' #' + ${index}); if (el.disabled) throw new Error('disabled: ' + ${JSON.stringify(selector)}); el.click(); return true; })()`;
}

const MESSAGE_BUTTON = 'aside.message div.message > div > div > button';

// Click the message's button whose text is `text`, once the message shows it.
async function answerMessage(cdp, sid, heading, text) {
	const st = await waitFor(cdp, sid, `the "${heading}" message`, (s) => s.message && s.message.heading === heading && s.message.enabled && s.message.buttons.includes(text) && !s.loading);
	await evaluate(cdp, sid, clickExpr(MESSAGE_BUTTON, st.message.buttons.indexOf(text)));
}

// ── the screens ──────────────────────────────────────────────────────────────

// First visit: the create screen. Set the password; the app unlocks and makes
// its first wallet, then shows that wallet's passphrase until OK.
async function createPassword(cdp, sid, password = PASSWORD) {
	await waitFor(cdp, sid, 'the create screen', (s) => s.create && !s.message);
	await evaluate(cdp, sid, typeExpr('div.locked div.create form input[name="Password"]', password));
	await evaluate(cdp, sid, typeExpr('div.locked div.create form input[name="Confirm Password"]', password));
	await evaluate(cdp, sid, clickExpr('div.locked div.create form button[type=submit]'));
	await answerMessage(cdp, sid, 'New Wallet Passphrase', 'OK');
	return waitFor(cdp, sid, 'the unlocked screen', (s) => s.unlocked && !s.message && s.recoverEnabled && !s.loading && s.walletButtons === 1);
}

// Wallets → Recover: the passphrase, its origin ("Grin wallet" or "BIP39
// wallet"), Continue; done once the new wallet's button is in the list and the
// screen is enabled again.
async function recover(cdp, sid, rec) {
	const before = (await waitFor(cdp, sid, 'an idle unlocked screen', (s) => s.unlocked && !s.message && s.recoverEnabled && !s.loading)).walletButtons;
	await evaluate(cdp, sid, clickExpr('div.wallets button.recover'));
	await waitFor(cdp, sid, 'the Recover Wallet message', (s) => s.message && s.message.heading === 'Recover Wallet' && s.message.enabled);
	await evaluate(cdp, sid, typeExpr('aside.message span.input input', rec.passphrase));
	await evaluate(cdp, sid, clickExpr('aside.message input[type="radio"]', rec.bip39 ? 1 : 0));
	const checked = await evaluate(cdp, sid, `document.querySelector('aside.message input[type="radio"]:checked').value`);
	if (checked !== (rec.bip39 ? '1' : '0')) throw new Error(`keystore: origin radio is ${checked}`);
	await answerMessage(cdp, sid, 'Recover Wallet', 'Continue');
	const st = await waitFor(cdp, sid, `the recovered wallet (${rec.role})`, (s) => (s.message && s.message.heading !== 'Recover Wallet' && !OFFLINE_NOTICES.includes(s.message.heading)) || (s.unlocked && !s.message && s.recoverEnabled && !s.loading && s.walletButtons === before + 1), 120000);
	if (st.message) throw new Error(`keystore: Recover (${rec.role}) answered "${st.message.heading}": ${st.message.text}`);
}

// The unlock screen: type the password, Unlock, wait for the unlocked screen.
// Resolves with the screen state, or throws with the error message shown.
async function unlock(cdp, sid, password = PASSWORD) {
	await waitFor(cdp, sid, 'the unlock screen', (s) => s.unlock && !s.message);
	await evaluate(cdp, sid, typeExpr('div.locked div.unlock form input[name="Password"]', password));
	await evaluate(cdp, sid, clickExpr('div.locked div.unlock form button[type=submit]'));
	const st = await waitFor(cdp, sid, 'the unlock to finish', (s) => (s.message && s.message.enabled && !OFFLINE_NOTICES.includes(s.message.heading)) || (s.unlocked && !s.loading && !s.message), 120000);
	if (st.message) throw new Error(`keystore: unlock answered "${st.message.heading}": ${st.message.text}`);
	return st;
}

// Wallets list → the wallet's button → Rename: a save that sets the name only,
// so every other field of the record comes from the wallet's getters.
async function rename(cdp, sid, index, name) {
	await waitFor(cdp, sid, 'an idle unlocked screen', (s) => s.unlocked && !s.message && s.recoverEnabled && !s.loading);
	await evaluate(cdp, sid, clickExpr('div.wallets div.list > button', index));
	const visibleRename = `[...document.querySelectorAll('button.rename')].filter((b) => b.getClientRects().length > 0 && !b.closest('.hide') && !b.disabled)`;
	const t0 = Date.now();
	while (!(await evaluate(cdp, sid, `${visibleRename}.length === 1`))) {
		if (Date.now() - t0 > 30000) throw new Error('keystore: no Rename button shown');
		await waitFor(cdp, sid, 'the wallet section', () => true);
		await new Promise((r) => setTimeout(r, 200));
	}
	await evaluate(cdp, sid, `${visibleRename}[0].click()`);
	await waitFor(cdp, sid, 'the Rename message', (s) => s.message && s.message.heading === 'Rename' && s.message.enabled);
	await evaluate(cdp, sid, typeExpr('aside.message span.input input', name));
	await answerMessage(cdp, sid, 'Rename', 'Continue');
	await answerMessage(cdp, sid, 'Wallet Renamed', 'OK');
	await waitFor(cdp, sid, 'an idle unlocked screen', (s) => s.unlocked && !s.message && s.recoverEnabled && !s.loading);
}

// Observe, without delaying it, what the store holds the moment the app's
// unlock resolves: a read-only transaction started in that continuation sees
// every write committed before it. Read back with afterUnlock().
// It also records whether the wallets are locked (no password set) when the
// migration starts and when it ends (window.__goldenMigrationLocked), and,
// once raceSave() armed it, has the first wallet saved the way a sync saves it
// (no new values) as soon as the migration's transaction holds the store: that
// save waits for the store and must then read the migrated fields from memory.
async function hookUnlock(cdp, sid) {
	await evaluate(cdp, sid, `(() => {
		const orig = Wallets.prototype.unlock;
		Wallets.prototype.unlock = function(password) {
			return orig.call(this, password).then((v) => { window.__goldenAfterUnlock = ${DUMP_EXPR.replace(/\n\t*/g, ' ')}; return v; });
		};
		const origMigrate = Wallets.prototype.migrateEncryption;
		Wallets.prototype.migrateEncryption = function(password) {
			const self = this;
			window.__goldenMigrationLocked = [self.isLocked()];
			window.__goldenMigrating = self;
			return origMigrate.call(this, password).then((v) => { window.__goldenMigrationLocked.push(self.isLocked()); window.__goldenMigrating = null; return v; });
		};
		const origCreate = Database.createTransaction;
		Database.createTransaction = function(stores, type) {
			const created = origCreate.apply(this, arguments);
			const wallets = window.__goldenMigrating;
			if (wallets && window.__goldenRaceArmed === true && stores === Wallets.OBJECT_STORE_NAME && type === Database.READ_AND_WRITE_MODE) {
				window.__goldenRaceArmed = false;
				window.__goldenRace = created.then(() => wallets.saveWallet(Object.values(wallets.wallets)[0])).then(() => 'saved', (e) => 'failed: ' + e);
			}
			return created;
		};
		return true;
	})()`);
}

async function afterUnlock(cdp, sid) { return evaluate(cdp, sid, 'window.__goldenAfterUnlock', true); }

// Arm the racing save for the next migration; raceResult() waits for it.
async function raceSave(cdp, sid) { await evaluate(cdp, sid, 'window.__goldenRaceArmed = true; window.__goldenRace = null; true'); }
async function raceResult(cdp, sid) { return evaluate(cdp, sid, 'window.__goldenRace', true); }

// Make the nth save into a caller's transaction on the Wallets store (during an
// unlock, the migration's saves) reject at once, without a request, once;
// window.__goldenSaveFailures counts it. Failing the LAST one means the others
// were already written in the same transaction, so the records only stay
// version 1 if the abort rolls them back. Saves issued in parallel would fail
// differently: the abort would run with the others still pending and
// Database.abortTransaction fails (a fatal error) if any is.
async function failNextSave(cdp, sid, nth = 1) {
	await evaluate(cdp, sid, `(() => {
		window.__goldenSaveFailures = 0;
		window.__goldenFailNextSave = true;
		let seen = 0;
		const orig = Database.saveResult;
		Database.saveResult = function(store, result, keyPath, transaction) {
			if (window.__goldenFailNextSave === true && store === Wallets.OBJECT_STORE_NAME && transaction !== Database.CREATE_NEW_TRANSACTION && ++seen === ${Number(nth)}) {
				window.__goldenFailNextSave = false;
				window.__goldenSaveFailures++;
				return Promise.reject('golden: injected save failure');
			}
			return orig.apply(this, arguments);
		};
		return true;
	})()`);
}

// Account → Change Password: current, new, confirm; done once "Password
// Changed" is acknowledged.
async function changePassword(cdp, sid, current, next) {
	await waitFor(cdp, sid, 'an idle unlocked screen', (s) => s.unlocked && !s.message && !s.loading);
	await evaluate(cdp, sid, clickExpr('div.unlocked div.menu button.account'));
	const shown = `(() => { const b = document.querySelector('button.changePassword'); return !!b && b.getClientRects().length > 0 && !b.closest('.hide') && !b.disabled; })()`;
	const t0 = Date.now();
	while (!(await evaluate(cdp, sid, shown))) {
		if (Date.now() - t0 > 30000) throw new Error('keystore: no Change Password button shown');
		await new Promise((r) => setTimeout(r, 200));
	}
	await evaluate(cdp, sid, typeExpr('input.currentPassword', current));
	await evaluate(cdp, sid, typeExpr('input.newPassword', next));
	await evaluate(cdp, sid, typeExpr('input.confirmNewPassword', next));
	await evaluate(cdp, sid, clickExpr('button.changePassword'));
	const st = await waitFor(cdp, sid, 'the change-password answer', (s) => s.message && s.message.enabled && !OFFLINE_NOTICES.includes(s.message.heading), 120000);
	if (st.message.heading !== 'Password Changed') throw new Error(`keystore: change password answered "${st.message.heading}": ${st.message.text}`);
	await answerMessage(cdp, sid, 'Password Changed', 'OK');
}

// Open dumped records in the page (Wallets.getWalletFromResult + open, the
// fixture's password; the page holds the fixture's pepper): what each derives.
async function openRecords(cdp, sid, records, password = PASSWORD) {
	return evaluate(cdp, sid, `(async () => {
		${TAG_FNS}
		const out = {};
		for (const r of ${JSON.stringify(records)}) {
			const result = {};
			for (const k of Object.keys(r.value)) result[k] = untag(r.value[k], r.key + '.' + k);
			result[Database.KEY_PATH_NAME] = r.key;
			const wallet = Wallets.getWalletFromResult(result);
			try {
				await wallet.open(new TextEncoder().encode(${JSON.stringify(password)}));
				const ak = await Crypto.addressKey(wallet.extendedPrivateKey, 0);
				const hex = (b) => Common.toHexString(b);
				out[r.key] = { ok: { seed: hex(wallet.seed.getSeed()), word: wallet.bip39Salt === null ? null : hex(wallet.bip39Salt), extended_private_key: hex(wallet.extendedPrivateKey), address: Slatepack.publicKeyToSlatepackAddress(Ed25519.publicKeyFromSecretKey(ak)) } };
				wallet.close();
			} catch (e) {
				out[r.key] = { error: String((e && e.message) || e) };
			}
		}
		return out;
	})()`, true);
}

// ── records ──────────────────────────────────────────────────────────────────

// A record's values keep their types through JSON: a Uint8Array becomes
// {"$type":"Uint8Array","hex":…}, undefined {"$type":"undefined"}; null,
// numbers, booleans and strings are themselves; an absent field stays absent.
// Anything else is refused, so nothing is put back in a shape the app never wrote.
const TAG_FNS = `
	const tag = (v, at) => {
		if (v instanceof Uint8Array) return { $type: 'Uint8Array', hex: Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('') };
		if (v === undefined) return { $type: 'undefined' };
		if (v === null || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') return v;
		throw new Error('keystore: unexpected value type at ' + at + ': ' + Object.prototype.toString.call(v));
	};
	const untag = (v, at) => {
		if (v !== null && typeof v === 'object') {
			if (v.$type === 'Uint8Array' && /^([0-9a-f]{2})*$/.test(v.hex)) {
				const u = new Uint8Array(v.hex.length / 2);
				for (let i = 0; i < u.length; ++i) u[i] = parseInt(v.hex.substr(i * 2, 2), 16);
				return u;
			}
			if (v.$type === 'undefined') return undefined;
			throw new Error('keystore: unknown tag at ' + at);
		}
		return v;
	};`;

// Every record of the Wallets store, read with IndexedDB itself (not the
// app's Database class), with its key, in key order.
const DUMP_EXPR = `new Promise((resolve, reject) => {
	${TAG_FNS}
	const open = indexedDB.open('Database');
	open.onerror = () => reject(new Error('keystore: indexedDB.open failed'));
	open.onsuccess = () => {
		const db = open.result;
		const out = [];
		const cur = db.transaction('Wallets', 'readonly').objectStore('Wallets').openCursor();
		cur.onerror = () => { db.close(); reject(new Error('keystore: cursor failed')); };
		cur.onsuccess = () => {
			const c = cur.result;
			if (!c) { db.close(); resolve(out); return; }
			const value = {};
			for (const k of Object.keys(c.value)) value[k] = tag(c.value[k], c.key + '.' + k);
			out.push({ key: c.key, value });
			c.continue();
		};
	};
})`;

async function dumpRecords(cdp, sid) { return evaluate(cdp, sid, DUMP_EXPR, true); }

// Put fixture records back through the page's own Database.saveResult (strict
// durability), and the fixture's password pepper into localStorage. The app
// loads wallets at boot, so the caller reloads afterwards.
async function loadRecords(cdp, sid, fixture) {
	const expr = `(async () => {
		${TAG_FNS}
		const records = ${JSON.stringify(fixture.records)};
		localStorage.setItem(${JSON.stringify(fixture.pepper_local_storage_name)}, ${JSON.stringify(fixture.pepper)});
		for (const r of records) {
			const value = {};
			for (const k of Object.keys(r.value)) value[k] = untag(r.value[k], r.key + '.' + k);
			const key = await Database.saveResult('Wallets', value, r.key, Database.CREATE_NEW_TRANSACTION, Database.STRICT_DURABILITY);
			if (key !== r.key) throw new Error('keystore: saved under key ' + key + ', expected ' + r.key);
		}
		return records.length;
	})()`;
	return evaluate(cdp, sid, expr, true);
}

module.exports = { SEED_A, SEED_B, LONG_WORD, SHORT_WORD, RECOVERS, ROLES, PASSWORD, NEW_PASSWORD, STATE_EXPR, dismissed, state, waitFor, evaluate, createPassword, recover, unlock, rename, changePassword, hookUnlock, afterUnlock, raceSave, raceResult, failNextSave, openRecords, dumpRecords, loadRecords };
