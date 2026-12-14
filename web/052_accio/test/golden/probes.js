// Accio golden probes — runs INSIDE the built wallet page.
//
// Injected by run.js after the page has booted, and evaluated in the page's
// global scope, so it calls the wallet's own classes (Seed, Crypto, Identifier,
// Slate, Slatepack, Tor …) exactly as the app does. It owns no crypto: it
// only drives what the page loaded and records what came out.
//
// Output: one plain JSON object per network, compared key-by-key against
// fixtures/<net>.json. Every value is a string, number, boolean, array or
// object, so a change anywhere shows as a named key.
//
// Randomness: run.js pins crypto.getRandomValues to a seeded PRNG before the
// page's first script runs (see RNG_SHIM in run.js). Each probe that needs
// randomness calls __goldenRng.reseed("<probe name>") first, so a later part
// that adds or removes a random draw at page boot cannot shift any probe's
// values. That is the whole trick that makes slate bytes reproducible.
//
// The seeds are the public BIP-39 test vectors. They are published in the
// BIP-39 spec, so anyone can sweep them: they must never hold funds, and the
// secret keys printed into the fixtures are secret to nobody.

/* global Seed, Crypto, Identifier, Slate, SlateInput, SlateOutput, SlateKernel, SlateParticipant,
   Slatepack, Tor, Consensus, Common, BigNumber, Secp256k1Zkp, Ed25519,
   NewProofBuilder, Wallet, Wallets, Database, Api, Base58, NostrRail, NostrProtocol, NostrTools, __goldenRng */

(function() {
	"use strict";

	// Zero entropy (24 words) and 0x7f entropy (24 words), BIP-39 vectors.
	var SEED_A = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art";
	var SEED_B = "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title";

	var hex = function(bytes) { return Common.toHexString(bytes); };
	var big = function(v) { return new BigNumber(v); };

	// Run fn; record its value, or the error it threw / rejected with. A probe
	// that throws instead of returning, or the reverse, shows as a difference.
	var settle = async function(fn) {
		try {
			return { ok: await fn() };
		} catch (error) {
			return { error: String((error && error.message) ? error.message : error) };
		}
	};

	var xprvOf = async function(mnemonic, useBip39) {
		var seed = new Seed();
		await seed.initialize(mnemonic);
		return seed.getExtendedPrivateKey(Wallet.SEED_KEY, useBip39 === true, "");
	};

	// Serialise whatever Slate.serialize returned: a Uint8Array (binary,
	// slatepack version) or a plain object (JSON versions).
	var slateBytes = function(serialized) {
		return (serialized instanceof Uint8Array) ? { binary: hex(serialized) } : { json: JSON.stringify(serialized) };
	};

	// Key ids the way Wallet.buildOutput walks them.
	var keyIds = function(count, height) {
		var ids = [];
		var id = new Identifier().getChild(height);
		for (var i = 0; i < count; ++i) {
			ids.push(id);
			id = id.removeExtras().getNext(height);
		}
		return ids;
	};

	var buildOutput = async function(xprv, amount, identifier) {
		var builder = new NewProofBuilder();
		await builder.initialize(xprv);
		try {
			var commit = await Crypto.commit(xprv, amount, identifier, Crypto.SWITCH_TYPE_REGULAR);
			var proof = await Crypto.proof(xprv, amount, identifier, Crypto.SWITCH_TYPE_REGULAR, builder);
			return { commit: commit, proof: proof };
		} finally {
			builder.uninitialize();
		}
	};

	var blindSum = async function(xprv, positives, negatives) {
		var pos = [], neg = [];
		for (var p of positives) { pos.push(await Crypto.deriveSecretKey(xprv, p.amount, p.id, Crypto.SWITCH_TYPE_REGULAR)); }
		for (var n of negatives) { neg.push(await Crypto.deriveSecretKey(xprv, n.amount, n.id, Crypto.SWITCH_TYPE_REGULAR)); }
		var sum = Secp256k1Zkp.blindSum(pos, neg);
		if (sum === Secp256k1Zkp.OPERATION_FAILED) { throw "blindSum failed"; }
		return sum;
	};

	// ── Probe 8 helpers: B pays A, the S1 golden sends and its finalize ────
	// Seed B's S1 of 1 GRIN to seed A at height 2500000, randomness pinned:
	// the same bytes every time, so grin-wallet's stored S2 keeps matching it.
	// Another RNG name gives another S1 (another slate ID) from the same keys.
	var interopS1 = async function(isMainnet, xprvB, senderAddress, receiverAddress, rngName) {
		__goldenRng.reseed(rngName || "interop-S1");
		var height = big(2500000);
		var idsB2 = keyIds(2, Identifier.NO_HEIGHT);
		var ioIn = big("3000000000"), ioSend = big("1000000000");
		var ioFee = Slate.getRequiredFee(1, 2, 1, Api.DEFAULT_BASE_FEE);
		var ioChange = ioIn.minus(ioSend).minus(ioFee);
		var s1 = new Slate(ioSend, isMainnet, ioFee, height.plus(1), Slate.NO_LOCK_HEIGHT, Slate.NO_RELATIVE_HEIGHT,
			height.plus(1441), senderAddress, receiverAddress, []);
		var inCommit = await Crypto.commit(xprvB, ioIn, idsB2[0], Crypto.SWITCH_TYPE_REGULAR);
		s1 = await Slate.addInputsAsynchronous(s1, [new SlateInput(SlateInput.PLAIN_FEATURES, inCommit)]);
		var chg = await buildOutput(xprvB, ioChange, idsB2[1]);
		s1 = await Slate.addOutputsAsynchronous(s1, [new SlateOutput(SlateOutput.PLAIN_FEATURES, chg.commit, chg.proof)]);
		s1.createOffset();
		var sum = await blindSum(xprvB, [{ amount: ioChange, id: idsB2[1] }], [{ amount: ioIn, id: idsB2[0] }]);
		var sk = await s1.applyOffset(sum);
		var nonce = Secp256k1Zkp.createSecretNonce();
		await s1.addParticipant(sk, nonce, SlateParticipant.NO_MESSAGE, isMainnet);
		var wireS1 = s1.serialize(isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_INITIAL, true);
		return { s1: s1, sk: sk, nonce: nonce, s1_slatepack: await Slatepack.encodeSlatepack(wireS1) };
	};

	// B finalizes the S1 above with a receiver's S2 slatepack.
	var interopFinalize = async function(isMainnet, sent, s2Slatepack) {
		__goldenRng.reseed("interop-S3");
		var s1 = sent.s1;
		var s2Wire = await Slatepack.decodeSlatepack(s2Slatepack);
		var s3 = new Slate(s2Wire, isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_RESPONSE, s1);
		if (s1.isCompact() === true && s3.combineOffsets(s1.getOffset()) === false) { throw "combineOffsets failed"; }
		await s3.finalize(sent.sk, sent.nonce, Api.DEFAULT_BASE_FEE, isMainnet, true);
		return {
			receiver_signature_present: s3.getReceiverSignature() !== Slate.NO_RECEIVER_SIGNATURE,
			excess: hex(s3.getExcess()),
			tx: JSON.stringify(s3.getTransaction())
		};
	};

	// For the nostr phase (nostr_phase.js), on this page's network: probe 8's
	// S1 as a Slate the wallet can send, and B's finalize of a reply to it.
	var interopOnThisNetwork = async function(rngName) {
		var isMainnet = Consensus.getNetworkType() === Consensus.MAINNET_NETWORK_TYPE;
		var xprvA = await xprvOf(SEED_A, false);
		var xprvB = await xprvOf(SEED_B, false);
		var addressOf = async function(xprv) { return Slatepack.publicKeyToSlatepackAddress(Ed25519.publicKeyFromSecretKey(await Crypto.addressKey(xprv, 0))); };
		return { isMainnet: isMainnet, sent: await interopS1(isMainnet, xprvB, await addressOf(xprvB), await addressOf(xprvA), rngName) };
	};
	window.__goldenNostrInterop = {
		s1: async function(rngName) {
			var r = await interopOnThisNetwork(rngName);
			return r.sent;
		},
		finalize: async function(s2Slatepack) {
			var r = await interopOnThisNetwork();
			var done = await interopFinalize(r.isMainnet, r.sent, s2Slatepack);
			return { id: hex(r.sent.s1.getId().getData()), receiver_signature_present: done.receiver_signature_present };
		}
	};

	// ── Probe 11 helpers: the Nostr rail ───────────────────────────────────
	// A plain slatepack with one byte of its data changed and the checksum
	// made again, so only that byte differs (offset 2 is the mode).
	var slatepackWithByte = function(slatepack, offset, value) {
		var start = slatepack.indexOf(".") + 1;
		var payload = slatepack.substring(start, slatepack.indexOf(".", start)).replace(/[>\n\r\t ]/g, "");
		var data = new Uint8Array(Base58.decode(payload).subarray(Base58.CHECKSUM_LENGTH));
		data[offset] = value;
		var checksum = Base58.getChecksum(data);
		var joined = new Uint8Array(checksum.length + data.length);
		joined.set(checksum, 0);
		joined.set(data, checksum.length);
		return "BEGINSLATEPACK. " + Base58.encode(joined).match(/.{1,15}/g).join(" ") + ". ENDSLATEPACK.";
	};

	// The rail with no relays and a stubbed listener: nothing opens a socket.
	// Date.now and Math.random (NIP-59's timestamps) are pinned for the whole
	// probe and put back after; crypto.getRandomValues is the seeded shim's.
	var nostrProbe = async function(isMainnet, xprvA, xprvB, s1Armor, s2Armor) {
		var realNow = Date.now, realRandom = Math.random;
		var clock = Date.UTC(2026, 11, 1);
		var randomState = 0x2545f491;
		Date.now = function() { return clock; };
		Math.random = function() {
			randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
			return randomState / 4294967296;
		};
		__goldenRng.reseed("nostr");
		var rail = null;
		try {
			var r = {};
			var keyA = await NostrRail.deriveSecretKey(xprvA, isMainnet);
			var keyB = await NostrRail.deriveSecretKey(xprvB, isMainnet);
			var npubOfKey = function(key) { return NostrRail.npubOf(NostrTools.getPublicKey(key)); };
			r.npub_a = npubOfKey(keyA);
			r.npub_b = npubOfKey(keyB);
			r.npub_a_other_label = npubOfKey(await NostrRail.deriveSecretKey(xprvA, !isMainnet));
			r.npub_b_other_label = npubOfKey(await NostrRail.deriveSecretKey(xprvB, !isMainnet));
			r.identity_label = NostrRail.identityLabel(isMainnet);

			// Wallet A runs the rail; G is the Goblin wallet it trades with, M a stranger.
			var pubA = NostrTools.getPublicKey(keyA);
			var keyG = NostrTools.generateSecretKey(), pubG = NostrTools.getPublicKey(keyG);
			var keyM = NostrTools.generateSecretKey(), pubM = NostrTools.getPublicKey(keyM);
			r.goblin_public_key = pubG;
			var receives = [];
			var triggerReceive = function(walletKeyPath, interaction) {
				receives.push({ wallet: walletKeyPath, url: interaction.getUrl(), api: interaction.getApi(), type: interaction.getType(), data: JSON.stringify(interaction.getData()) });
				return receiveHook(walletKeyPath, interaction);
			};
			var receiveHook = function() {};
			rail = new NostrRail({ relays: [], triggerReceive: triggerReceive });
			await rail.start(NostrRail.NO_WALLETS);
			var keyACopy = new Uint8Array(keyA);
			r.identity_public_key_matches = rail.addIdentity(1, keyACopy) === pubA;
			r.rail_npub = rail.getNpub(1);

			var wrapFrom = function(senderKey, template) {
				return NostrTools.nip59.wrapEvent(template, senderKey, pubA);
			};
			var payment = function(armor) { return NostrProtocol.buildRumorTemplate(armor, pubA); };
			var s2Header = NostrProtocol.readSlatepack(s2Armor);
			r.s1_header = NostrProtocol.readSlatepack(s1Armor);
			r.s2_header = s2Header;

			// The fixed wrap and what it opens to.
			var first = wrapFrom(keyG, payment(s1Armor));
			r.wrap = JSON.stringify(first);
			r.unwrapped = JSON.stringify(NostrTools.nip59.unwrapEvent(first, keyA));

			var table = {};
			// A payment is handed to the listener at once, and the same wrap twice
			// (two relays) is dispatched once.
			table.payment = rail.handleWrap(first);
			table.payment_again = rail.handleWrap(first);
			r.receives = receives.slice();

			// Rumor author is not the seal's signer.
			var rumorG = NostrTools.nip59.createRumor(payment(s1Armor), keyG);
			table.author_not_signer = rail.handleWrap(NostrTools.nip59.createWrap(NostrTools.nip59.createSeal(rumorG, keyM, pubA), pubA));
			table.kind_1 = rail.handleWrap(wrapFrom(keyG, { kind: 1, content: NostrProtocol.buildContent(s1Armor), tags: [["p", pubA]] }));
			table.two_armors = rail.handleWrap(wrapFrom(keyG, { kind: 14, content: NostrProtocol.buildContent(s1Armor + "\n\n" + s1Armor), tags: [["p", pubA]] }));
			table.mode_1 = rail.handleWrap(wrapFrom(keyG, payment(slatepackWithByte(s1Armor, 2, 1))));
			var old = payment(s1Armor);
			old.created_at = Math.floor(clock / 1000) - 25 * 60 * 60;
			table.age_25_hours = rail.handleWrap(wrapFrom(keyG, old));
			var stringTime = { kind: 14, content: NostrProtocol.buildContent(s1Armor), tags: [["p", pubA]], created_at: String(Math.floor(clock / 1000)), pubkey: pubG, id: "ab".repeat(32) };
			table.string_created_at = rail.handleWrap(NostrTools.nip59.createWrap(NostrTools.nip59.createSeal(stringTime, keyG, pubA), pubA));
			table.not_for_us = rail.handleWrap(NostrTools.nip59.wrapEvent(payment(s1Armor), keyG, pubM));
			table.own_message = rail.handleWrap(wrapFrom(keyA, payment(s1Armor)));

			// Replies: only to an open send, only from the key it went to, once.
			table.reply_no_send = rail.handleWrap(wrapFrom(keyG, payment(s2Armor)));
			var delivered = [];
			var send = rail.registerPendingSend(1, s2Header.id, pubG);
			table.reply_wrong_sender = rail.handleWrap(wrapFrom(keyM, payment(s2Armor)));
			table.reply_before_bind = rail.handleWrap(wrapFrom(keyG, payment(s2Armor)));
			r.delivered_before_bind = delivered.length;
			send.bind(function(armor) { delivered.push(armor === s2Armor); });
			r.delivered_after_bind = delivered.slice();
			table.reply_second = rail.handleWrap(wrapFrom(keyG, payment(s2Armor)));
			send.remove();
			r.send_gone_after_remove = rail.pendingSends.has(s2Header.id) === false;

			// A file being picked holds the reply: a chosen file discards it, a
			// cancelled pick delivers it.
			delivered.length = 0;
			send = rail.registerPendingSend(1, s2Header.id, pubG);
			send.bind(function(armor) { delivered.push(armor === s2Armor); });
			send.startFilePick();
			table.reply_during_pick_cancelled = rail.handleWrap(wrapFrom(keyG, payment(s2Armor)));
			r.delivered_during_pick = delivered.length;
			send.endFilePick(false);
			r.delivered_after_cancelled_pick = delivered.slice();
			send.remove();
			delivered.length = 0;
			send = rail.registerPendingSend(1, s2Header.id, pubG);
			send.bind(function(armor) { delivered.push(armor === s2Armor); });
			send.startFilePick();
			table.reply_during_pick_chosen = rail.handleWrap(wrapFrom(keyG, payment(s2Armor)));
			send.endFilePick(true);
			r.delivered_after_chosen_pick = delivered.slice();
			send.remove();
			r.table = table;

			// A send holds its wallet's lock until its reply comes, and the reply
			// comes through the same pipeline as a payment received meanwhile: the
			// pipeline must not wait for that receive. Wraps are delivered one at
			// a time and each verdict awaited, as a relay client could.
			var events = [];
			var lock = { held: false, waiting: [] };
			var acquire = function() {
				return new Promise(function(resolve) {
					if (lock.held === false) { lock.held = true; resolve(); } else { lock.waiting.push(resolve); }
				});
			};
			var release = function() {
				var next = lock.waiting.shift();
				if (next) { next(); } else { lock.held = false; }
			};
			receiveHook = function() {
				events.push("receive asked");
				return acquire().then(function() { events.push("receive ran"); release(); });
			};
			await acquire();
			events.push("send holds the lock");
			send = rail.registerPendingSend(1, s2Header.id, pubG);
			send.bind(function() { events.push("reply delivered"); release(); });
			var queued = [wrapFrom(keyG, payment(s1Armor)), wrapFrom(keyG, payment(s2Armor))];
			var pipeline = (async function() {
				for (var w of queued) { events.push("verdict " + await rail.handleWrap(w)); }
			})();
			var timedOut = await Promise.race([pipeline.then(function() { return false; }), new Promise(function(resolve) { setTimeout(function() { resolve(true); }, 2000); })]);
			await new Promise(function(resolve) { setTimeout(resolve, 0); });
			if (timedOut) { events.push("deadlock"); }
			r.lock_order = events;
			send.remove();
			receiveHook = function() {};

			// The unwrap budget, shared by every wallet: a wrap over it is left
			// unmarked, so it is read again once the minute has passed.
			clock += NostrRail.BUDGET_WINDOW_MILLISECONDS + 1000;
			var junk = [];
			for (var i = 0; i < 500; ++i) {
				junk.push({ kind: 1059, id: (i + 1).toString(16).padStart(64, "0"), pubkey: pubM, created_at: Math.floor(clock / 1000), content: "x", tags: [["p", pubA]], sig: "00" });
			}
			var counts = {};
			junk.forEach(function(w) { var v = rail.handleWrap(w); counts[v] = (counts[v] || 0) + 1; });
			r.budget_500 = counts;
			clock += NostrRail.BUDGET_WINDOW_MILLISECONDS + 1000;
			r.budget_dropped_read_again = rail.handleWrap(junk[NostrRail.UNWRAP_BUDGET]);
			r.budget_unwrapped_not_read_again = rail.handleWrap(junk[0]);

			// The limit per sender, counted on messages that opened.
			var keyS = NostrTools.generateSecretKey();
			var perSender = {};
			for (var j = 0; j <= NostrRail.SENDER_LIMIT; ++j) {
				var v = rail.handleWrap(wrapFrom(keyS, { kind: 14, content: "hello " + j, tags: [["p", pubA]] }));
				perSender[v] = (perSender[v] || 0) + 1;
			}
			r.sender_limit = perSender;
			r.statistics = JSON.parse(JSON.stringify(rail.statistics));

			// Stop: the key is zeroed, the session forgotten, nothing handled.
			rail.stop();
			r.after_stop = {
				key_zeroed: keyACopy.every(function(b) { return b === 0; }),
				npub: rail.getNpub(1),
				verdict: rail.handleWrap(first),
				pending_sends: rail.pendingSends.size
			};
			rail = null;
			return r;
		} finally {
			if (rail !== null) { rail.stop(); }
			Date.now = realNow;
			Math.random = realRandom;
		}
	};

	window.__goldenProbes = async function() {
		var out = {};
		var isMainnet = Consensus.getNetworkType() === Consensus.MAINNET_NETWORK_TYPE;
		out.network = Consensus.networkTypeToText(Consensus.getNetworkType());
		out.wallet_type = Consensus.walletTypeToText(Consensus.getWalletType());

		// ── 1. Seed and root keys ──────────────────────────────────────────
		var seedA = new Seed();
		await seedA.initialize(SEED_A);
		out.seed_a = {
			seed: hex(seedA.getSeed()),
			mnemonic_round_trip: (await seedA.getMnemonic()) === SEED_A
		};
		var xprvA = await xprvOf(SEED_A, false);
		var xprvB = await xprvOf(SEED_B, false);
		out.xprv_a = hex(xprvA);
		out.xprv_b = hex(xprvB);
		out.xprv_a_bip39 = await settle(async function() { return hex(await xprvOf(SEED_A, true)); });
		out.root_public_key_a = hex(await Crypto.rootPublicKey(xprvA));
		out.bad_mnemonic = await settle(async function() {
			var s = new Seed(); await s.initialize(SEED_A.replace(/art$/, "zoo")); return hex(s.getSeed());
		});

		// ── 2. Addresses (index 0 is the wallet's slatepack/Tor address) ───
		out.addresses_a = [];
		for (var i = 0; i < 3; ++i) {
			var ak = await Crypto.addressKey(xprvA, i);
			var pub = Ed25519.publicKeyFromSecretKey(ak);
			out.addresses_a.push({
				index: i,
				address_secret_key: hex(ak),
				ed25519_public_key: hex(pub),
				slatepack: Slatepack.publicKeyToSlatepackAddress(pub),
				tor: Tor.publicKeyToTorAddress(pub)
			});
		}
		var pubB = Ed25519.publicKeyFromSecretKey(await Crypto.addressKey(xprvB, 0));
		out.address_b0 = { slatepack: Slatepack.publicKeyToSlatepackAddress(pubB), tor: Tor.publicKeyToTorAddress(pubB) };

		// ── 3. Key identifiers ─────────────────────────────────────────────
		out.key_ids = keyIds(5, Identifier.NO_HEIGHT).map(function(id) { return hex(id.getValue()); });
		// With a height: on Grin the height must NOT enter the id (it does on MWC).
		out.key_ids_height = keyIds(5, big(2500000)).map(function(id) { return hex(id.getValue()); });
		out.identifier_parse = await settle(async function() {
			return new Identifier("0300000000000000000000000400000000").getPaths().map(Number);
		});

		// ── 4. Secret keys, commitments, range proofs ──────────────────────
		var ids = keyIds(3, Identifier.NO_HEIGHT);
		out.commits = [];
		for (var amount of ["1", "1000000000", "60000000000"]) {
			for (var j = 0; j < ids.length; ++j) {
				for (var sw of [Crypto.SWITCH_TYPE_REGULAR, Crypto.SWITCH_TYPE_NONE]) {
					out.commits.push({
						amount: amount, key_id: hex(ids[j].getValue()), switch_type: sw,
						secret_key: hex(await Crypto.deriveSecretKey(xprvA, big(amount), ids[j], sw)),
						commit: hex(await Crypto.commit(xprvA, big(amount), ids[j], sw))
					});
				}
			}
		}
		out.commit_amount_1grin = hex(Crypto.commitAmount(big("1000000000")));
		out.proofs = [];
		for (var pa of ["1", "1500000000"]) {
			var o = await buildOutput(xprvA, big(pa), ids[0]);
			out.proofs.push({ amount: pa, commit: hex(o.commit), proof: hex(o.proof) });
		}

		// ── 5. Address parsing, including the 52-char proof-address rule ───
		var a0 = out.addresses_a[0];
		var otherHrp = isMainnet ? a0.slatepack.replace(/^grin1/, "tgrin1") : a0.slatepack.replace(/^tgrin1/, "grin1");
		var flip = function(s) { var c = s[s.length - 1] === "q" ? "p" : "q"; return s.slice(0, -1) + c; };
		out.parse = {
			slatepack_ok: await settle(async function() { return hex(Slatepack.slatepackAddressToPublicKey(a0.slatepack)); }),
			slatepack_bad_checksum: await settle(async function() { return hex(Slatepack.slatepackAddressToPublicKey(flip(a0.slatepack))); }),
			slatepack_other_network: await settle(async function() { return hex(Slatepack.slatepackAddressToPublicKey(otherHrp)); }),
			tor_ok: await settle(async function() { return hex(Tor.torAddressToPublicKey(a0.tor)); }),
			tor_bad_checksum: await settle(async function() { return hex(Tor.torAddressToPublicKey(flip(a0.tor))); }),
			lengths: { tor: Tor.ADDRESS_LENGTH, slatepack: Slatepack.ADDRESS_LENGTH }
		};
		// The 52-char proof-address rule. 52 is the length of an MQS address
		// (MimbleWimble Coin's transport); a slate format that picks a proof
		// address's encoding by its LENGTH must reject it, never parse it as a
		// 56-char Tor address. Accio has no such format: V4 is the only slate
		// format a Grin wallet builds or reads, and it carries a proof address as
		// its 32-byte public key (binary) or that key in hex (JSON). Writing one
		// goes through Slatepack.slatepackAddressToPublicKey, and reading one can
		// only give back a slatepack address. So a 52-char address (or a 56-char
		// Tor one) must fail on write, in both forms and on either side, and a
		// read must give slatepack lengths.
		var v4S1 = async function(sender, receiver) {
			__goldenRng.reseed("proof-address-v4");
			var amt = big("1500000000"), inAmt = big("2000000000"), h = big(2500000);
			var f = Slate.getRequiredFee(1, 2, 1, Api.DEFAULT_BASE_FEE);
			var chgAmt = inAmt.minus(amt).minus(f);
			var ids2 = keyIds(2, Identifier.NO_HEIGHT);
			var s = new Slate(amt, isMainnet, f, h.plus(1), Slate.NO_LOCK_HEIGHT, Slate.NO_RELATIVE_HEIGHT, h.plus(1441), sender, receiver, []);
			var inCommit = await Crypto.commit(xprvA, inAmt, ids2[0], Crypto.SWITCH_TYPE_REGULAR);
			s = await Slate.addInputsAsynchronous(s, [new SlateInput(SlateInput.PLAIN_FEATURES, inCommit)]);
			var chg = await buildOutput(xprvA, chgAmt, ids2[1]);
			s = await Slate.addOutputsAsynchronous(s, [new SlateOutput(SlateOutput.PLAIN_FEATURES, chg.commit, chg.proof)]);
			s.createOffset();
			var sk = await s.applyOffset(await blindSum(xprvA, [{ amount: chgAmt, id: ids2[1] }], [{ amount: inAmt, id: ids2[0] }]));
			await s.addParticipant(sk, Secp256k1Zkp.createSecretNonce(), SlateParticipant.NO_MESSAGE, isMainnet);
			return s;
		};
		var v4Write = function(sender, receiver, binary) {
			return settle(async function() {
				return slateBytes((await v4S1(sender, receiver)).serialize(isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_INITIAL, binary)).binary ? "written" : "written (json)";
			});
		};
		var spB = out.address_b0.slatepack, garbage52 = "x".repeat(52);
		out.proof_address_v4 = {
			receiver_52_binary: await v4Write(a0.slatepack, garbage52, true),
			receiver_52_json: await v4Write(a0.slatepack, garbage52, false),
			sender_52_binary: await v4Write(garbage52, spB, true),
			sender_52_json: await v4Write(garbage52, spB, false),
			receiver_tor_binary: await v4Write(a0.slatepack, out.address_b0.tor, true),
			read_back: await settle(async function() {
				var wire = (await v4S1(a0.slatepack, spB)).serialize(isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_INITIAL, true);
				var read = new Slate(wire, isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_INITIAL);
				return {
					sender_length: read.getSenderAddress().length,
					receiver_length: read.getReceiverAddress().length,
					sender_equal: read.getSenderAddress() === a0.slatepack,
					receiver_equal: read.getReceiverAddress() === spB
				};
			}),
			// The same slate as JSON (what the Foreign API's receive_tx carries):
			// raddr / saddr are the two 32-byte public keys in hex, and reading
			// them back can only give slatepack addresses.
			read_back_json: await settle(async function() {
				var wire = JSON.parse(JSON.stringify((await v4S1(a0.slatepack, spB)).serialize(isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_INITIAL, false)));
				var read = new Slate(wire, isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_INITIAL);
				return {
					raddr: wire.proof.raddr,
					saddr: wire.proof.saddr,
					raddr_is_receiver_key: wire.proof.raddr === hex(Slatepack.slatepackAddressToPublicKey(spB)),
					saddr_is_sender_key: wire.proof.saddr === hex(Slatepack.slatepackAddressToPublicKey(a0.slatepack)),
					sender_length: read.getSenderAddress().length,
					receiver_length: read.getReceiverAddress().length,
					sender_equal: read.getSenderAddress() === a0.slatepack,
					receiver_equal: read.getReceiverAddress() === spB
				};
			})
		};

		// ── 6. S1 → S2 → S3, A pays B 1.5 GRIN, randomness pinned per step ─
		var height = big(2500000);
		var inAmount = big("2000000000"), sendAmount = big("1500000000");
		var fee = Slate.getRequiredFee(1, 2, 1, Api.DEFAULT_BASE_FEE);
		var change = inAmount.minus(sendAmount).minus(fee);
		var idsA = keyIds(2, Identifier.NO_HEIGHT), idsB = keyIds(1, Identifier.NO_HEIGHT);
		out.slate = { fee: fee.toFixed(), change: change.toFixed() };

		var steps = await settle(async function() {
			// S1 — sender A: one input (its own commitment), one change output.
			// Proof addresses are slatepack form: the V4 binary format stores
			// them as slatepackAddressToPublicKey(...), and throws on Tor form.
			__goldenRng.reseed("S1");
			var s1 = new Slate(sendAmount, isMainnet, fee, height.plus(1), Slate.NO_LOCK_HEIGHT, Slate.NO_RELATIVE_HEIGHT,
				height.plus(1441), out.addresses_a[0].slatepack, out.address_b0.slatepack, []);
			var inCommit = await Crypto.commit(xprvA, inAmount, idsA[0], Crypto.SWITCH_TYPE_REGULAR);
			s1 = await Slate.addInputsAsynchronous(s1, [new SlateInput(SlateInput.PLAIN_FEATURES, inCommit)]);
			var chg = await buildOutput(xprvA, change, idsA[1]);
			s1 = await Slate.addOutputsAsynchronous(s1, [new SlateOutput(SlateOutput.PLAIN_FEATURES, chg.commit, chg.proof)]);
			s1.createOffset();
			var sumA = await blindSum(xprvA, [{ amount: change, id: idsA[1] }], [{ amount: inAmount, id: idsA[0] }]);
			var skA = await s1.applyOffset(sumA);
			var nonceA = Secp256k1Zkp.createSecretNonce();
			await s1.addParticipant(skA, nonceA, SlateParticipant.NO_MESSAGE, isMainnet);
			var r = { s1_id: s1.getId().serialize(), s1_version: String(s1.getVersion()) };
			r.s1 = slateBytes(s1.serialize(isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_INITIAL, true));
			r.s1_json = slateBytes(s1.serialize(isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_INITIAL, false));

			// S2 — receiver B parses S1 bytes (the READ path), adds its output.
			__goldenRng.reseed("S2");
			var s1Wire = Common.fromHexString(r.s1.binary || "");
			var s2 = r.s1.binary ? new Slate(s1Wire, isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_INITIAL)
				: new Slate(JSON.parse(r.s1.json), isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_INITIAL);
			r.s1_read_back_equal = s2.isEqualTo(s1);
			// The READ path, mechanically: what the receiver parsed must serialise
			// back to the exact bytes that were sent.
			r.s1_reserialized_identical = slateBytes(s2.serialize(isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_INITIAL, true)).binary === r.s1.binary;
			var s1Offset = new Uint8Array(s2.getOffset());
			if (s2.isCompact() === true) { s2.createOffset(); }
			var outB = await buildOutput(xprvB, sendAmount, idsB[0]);
			s2 = await Slate.addOutputsAsynchronous(s2, [new SlateOutput(SlateOutput.PLAIN_FEATURES, outB.commit, outB.proof)]);
			var sumB = await blindSum(xprvB, [{ amount: sendAmount, id: idsB[0] }], []);
			var skB = s2.isCompact() === true ? await s2.applyOffset(sumB) : sumB;
			var nonceB = Secp256k1Zkp.createSecretNonce();
			if (s2.isCompact() === true && s2.combineOffsets(s1Offset) === false) { throw "combineOffsets failed"; }
			await s2.addParticipant(skB, nonceB, SlateParticipant.NO_MESSAGE, isMainnet);
			var proofMsg = Slate.getPaymentProofMessage(s2.getAmount(), s2.getExcess(), s2.getSenderAddress());
			var sig = Ed25519.sign(proofMsg, await Crypto.addressKey(xprvB, 0));
			r.receiver_signature_set = s2.setReceiverSignature(sig, isMainnet);
			r.s2 = slateBytes(s2.serialize(isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_RESPONSE, true));

			// S3 — sender A reads S2 against its own S1 and finalizes.
			__goldenRng.reseed("S3");
			var s2Wire = Common.fromHexString(r.s2.binary || "");
			var s3 = new Slate(s2Wire, isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_RESPONSE, s1);
			// A compact S1 travels with a zero offset, so the sender adds its own
			// back before signing — as api.js does before finalize.
			if (s1.isCompact() === true && s3.combineOffsets(s1.getOffset()) === false) { throw "combineOffsets (sender) failed"; }
			await s3.finalize(skA, nonceA, Api.DEFAULT_BASE_FEE, isMainnet, true);
			r.s3_excess = hex(s3.getExcess());
			r.s3_tx = JSON.stringify(s3.getTransaction());
			r.s3_has_payment_proof = s3.hasPaymentProof();
			return r;
		});
		out.slate.steps = steps;

		// ── 7. Slatepack armour: plain and encrypted-to-B, both directions ─
		// Encrypted Grin slatepacks: upstream's decoder rejects every one
		// (the encrypted branch of decodeSlatepack in slatepack.js is unwritten), and its
		// encoder, given keys, writes a form nothing decodes. The app never asks
		// for it on Grin — it answers a plain slatepack plainly — so these keys
		// record a known gap, not a passing feature.
		// Each step is settled on its own, so one failure shows as one named key
		// instead of hiding every value after it.
		var sp = out.slatepack = {};
		var s1Hex = steps.ok ? steps.ok.s1.binary : null;
		var wire = s1Hex ? Common.fromHexString(s1Hex) : null;
		var akA0 = await Crypto.addressKey(xprvA, 0);
		var akB0 = await Crypto.addressKey(xprvB, 0);
		__goldenRng.reseed("slatepack-plain");
		sp.plain = await settle(async function() { return Slatepack.encodeSlatepack(wire); });
		sp.plain_decoded = await settle(async function() { return hex(await Slatepack.decodeSlatepack(sp.plain.ok)); });
		sp.plain_round_trip = sp.plain_decoded.ok === s1Hex;
		sp.plain_is_encrypted = await settle(async function() { return Slatepack.isEncryptedSlatepack(sp.plain.ok); });
		__goldenRng.reseed("slatepack-encrypted");
		sp.encrypted = await settle(async function() { return Slatepack.encodeSlatepack(wire, akA0, pubB); });
		sp.encrypted_is_encrypted = await settle(async function() { return Slatepack.isEncryptedSlatepack(sp.encrypted.ok); });
		sp.encrypted_sender = await settle(async function() { return hex(Slatepack.getSlatepackSenderPublicKey(sp.encrypted.ok)); });
		sp.encrypted_receiver = await settle(async function() { return hex(Slatepack.getSlatepackReceiverPublicKey(sp.encrypted.ok)); });
		sp.encrypted_decoded_by_b = await settle(async function() { return hex(await Slatepack.decodeSlatepack(sp.encrypted.ok, akB0)); });
		sp.encrypted_round_trip = sp.encrypted_decoded_by_b.ok === s1Hex;
		// The wrong key must not open it.
		sp.encrypted_decoded_by_wrong_key = await settle(async function() {
			return hex(await Slatepack.decodeSlatepack(sp.encrypted.ok, await Crypto.addressKey(xprvA, 1)));
		});

		// ── 8. Interop with the reference wallet: B pays A ─────────────────
		// Accio (seed B) builds S1 to seed A; grin-wallet holding seed A
		// received it once and its S2 is stored in fixtures/interop/ (see
		// README). Here Accio reads that FOREIGN S2 and finalizes. The S1 is
		// deterministic, so the stored S2 keeps matching it.
		var io = out.interop = {};
		var ioSteps = await settle(function() {
			return interopS1(isMainnet, xprvB, out.address_b0.slatepack, out.addresses_a[0].slatepack);
		});
		io.s1_slatepack = ioSteps.ok ? { ok: ioSteps.ok.s1_slatepack } : ioSteps;
		var foreign = (window.__goldenInterop || {})[isMainnet ? "mainnet" : "testnet"];
		io.foreign_s2_present = typeof foreign === "string" && foreign.length > 0;
		if (ioSteps.ok && io.foreign_s2_present) {
			io.finalize_foreign_s2 = await settle(function() {
				return interopFinalize(isMainnet, ioSteps.ok, foreign);
			});
		}

		// ── 9. Coinbase: the mining API's build_coinbase answer ─────────────
		// api.js answers build_coinbase (behind the "Enable mining API" setting,
		// not behind any wallet type) with output.serialize(COINBASE_SLATE_VERSION)
		// and kernel.serialize(COINBASE_SLATE_VERSION). That version is V2, so the
		// V2 arms of SlateOutput.serialize and SlateKernel.serialize are live even
		// though every Slate object is V4. The coinbase is rebuilt here the way
		// Wallet.buildCoinbase builds it, from Crypto and Secp256k1Zkp, for the
		// block reward at a fixed height with no fees.
		out.coinbase = await settle(async function() {
			__goldenRng.reseed("coinbase");
			var cbHeight = big(2500000);
			var reward = Consensus.getReward(isMainnet, big(0), cbHeight);
			var cbId = keyIds(1, Identifier.NO_HEIGHT)[0];
			var cb = await buildOutput(xprvA, reward, cbId);
			var excess = Secp256k1Zkp.pedersenCommitSum([cb.commit], [Crypto.commitAmount(reward)]);
			if (excess === Secp256k1Zkp.OPERATION_FAILED) { throw "pedersenCommitSum failed"; }
			var excessPublicKey = Secp256k1Zkp.pedersenCommitToPublicKey(excess);
			if (excessPublicKey === Secp256k1Zkp.OPERATION_FAILED) { throw "pedersenCommitToPublicKey failed"; }
			var secretKey = await blindSum(xprvA, [{ amount: reward, id: cbId }], []);
			var excessSignature = Secp256k1Zkp.createSingleSignerSignature(SlateKernel.signatureMessage(SlateKernel.COINBASE_FEATURES), secretKey,
				Secp256k1Zkp.NO_SECRET_NONCE, excessPublicKey, Secp256k1Zkp.NO_PUBLIC_NONCE, Secp256k1Zkp.NO_PUBLIC_NONCE_TOTAL);
			if (excessSignature === Secp256k1Zkp.OPERATION_FAILED) { throw "createSingleSignerSignature failed"; }
			var kernel = new SlateKernel(SlateKernel.COINBASE_FEATURES, big(0), Slate.NO_LOCK_HEIGHT, Slate.NO_RELATIVE_HEIGHT, excess, excessSignature);
			var output = new SlateOutput(SlateOutput.COINBASE_FEATURES, cb.commit, cb.proof);
			return {
				slate_version: Api.COINBASE_SLATE_VERSION.toFixed(),
				reward: reward.toFixed(),
				key_id: hex(cbId.getValue()),
				output: JSON.stringify(output.serialize(Api.COINBASE_SLATE_VERSION)),
				kernel: JSON.stringify(kernel.serialize(Api.COINBASE_SLATE_VERSION))
			};
		});

		// ── 10. Key store: a wallet record opens to its seed and 25th word ──
		// fixtures/keystore_v1_<net>.json holds wallet records the untouched app
		// wrote through its own create and Recover screens (keystore.js), with
		// the password pepper of that profile and the password. run.js hands
		// this network's file to the page. Each record is read the way the app
		// loads one (Wallets.getWalletFromResult) and opened with the password
		// under the fixture's pepper; the page's own pepper is put back after.
		// The values are test vectors, secret to nobody.
		var ks = (window.__goldenKeystore || {})[isMainnet ? "mainnet" : "testnet"];
		if (ks) {
			out.keystore = await keystoreProbe(ks);
		}

		// ── 11. Nostr rail: identity, one wrap, the inbound verdicts ────────
		// The npubs of seeds A and B under both networks' labels (the other
		// network's must equal the other fixture's), one wrap and what it opens
		// to, and the verdict of every inbound case: the pipeline's checks, the
		// pending send's hold and consume-once, the lock order, the unwrap
		// budget and the limit per sender. Payments are the interop S1 (probe 8)
		// and grin-wallet's S2 for it.
		out.nostr = await settle(async function() {
			if (!ioSteps.ok || !io.foreign_s2_present) { throw "the interop S1 or S2 is missing"; }
			return nostrProbe(isMainnet, xprvA, xprvB, ioSteps.ok.s1_slatepack, foreign);
		});

		return out;
	};

	// A fixture value as the app stored it: tagged Uint8Array / undefined back
	// to themselves (keystore.js writes the tags).
	var untag = function(v) {
		if (v !== null && typeof v === "object") {
			if (v.$type === "Uint8Array") { return Common.fromHexString(v.hex); }
			if (v.$type === "undefined") { return undefined; }
			throw "unknown tag";
		}
		return v;
	};

	var recordOf = function(r) {
		var result = {};
		for (var k of Object.keys(r.value)) { result[k] = untag(r.value[k]); }
		result[Database.KEY_PATH_NAME] = r.key;
		return result;
	};

	// Everything an opened wallet derives from its record: the seed, the 25th
	// word (null when there is none), the extended private key and the key-0
	// slatepack address.
	var openedValues = async function(wallet) {
		var addressKey = await Crypto.addressKey(wallet.extendedPrivateKey, 0);
		return {
			seed: hex(wallet.seed.getSeed()),
			word: (wallet.bip39Salt === Wallet.NO_BIP39_SALT) ? null : hex(wallet.bip39Salt),
			extended_private_key: hex(wallet.extendedPrivateKey),
			address: Slatepack.publicKeyToSlatepackAddress(Ed25519.publicKeyFromSecretKey(addressKey))
		};
	};

	var keystoreProbe = async function(ks) {
		var password = (new TextEncoder()).encode(ks.password);
		var oldPepper = localStorage.getItem(ks.pepper_local_storage_name);
		localStorage.setItem(ks.pepper_local_storage_name, ks.pepper);
		var r = { v1_open: {} };
		try {
			for (var rec of ks.records) {
				r.v1_open[rec.role] = await settle(async function() {
					__goldenRng.reseed("keystore-v1-open-" + rec.role);
					var wallet = Wallets.getWalletFromResult(recordOf(rec));
					await wallet.open(password);
					try {
						return await openedValues(wallet);
					} finally {
						wallet.close();
					}
				});
			}
			if (typeof Wallet.newEncryptionParameters === "function") {
				await keystoreV2(ks, password, r);
			}
		} finally {
			if (oldPepper === null) { localStorage.removeItem(ks.pepper_local_storage_name); }
			else { localStorage.setItem(ks.pepper_local_storage_name, oldPepper); }
		}
		return r;
	};

	// The record fields that hold the encryption, by record name.
	var field = function(name) { return Database.toKeyPath(Wallets["DATABASE_" + name + "_NAME"]); };
	var hexOrNull = function(v) { return (v === null) ? null : hex(v); };

	// A wallet's encryption fields as they sit in memory.
	var encryptionFields = function(wallet) {
		return {
			version: (wallet.getEncryptionVersion() === undefined) ? "undefined" : wallet.getEncryptionVersion(),
			salt: hex(wallet.getSalt()),
			initialization_vector: hex(wallet.getInitializationVector()),
			bip39_salt_initialization_vector: (wallet.getBip39SaltInitializationVector() === undefined) ? "undefined" : hexOrNull(wallet.getBip39SaltInitializationVector()),
			encrypted_seed: hex(wallet.getEncryptedSeed()),
			encrypted_bip39_salt: hexOrNull(wallet.getEncryptedBip39Salt())
		};
	};

	// A record with the values Wallets.getNewEncryptionValues returns in place
	// of its encryption fields, the fields saveWallet writes them to.
	var recordWithEncryption = function(rec, values) {
		var result = recordOf(rec);
		var nv = Wallets.encryptionValuesToNewValues(values);
		result[field("SALT")] = nv[Wallets.NEW_SALT_VALUE];
		result[field("NUMBER_OF_ITERATIONS")] = nv[Wallets.NEW_NUMBER_OF_ITERATIONS_VALUE];
		result[field("INITIALIZATION_VECTOR")] = nv[Wallets.NEW_INITIALIZATION_VECTOR_VALUE];
		result[field("ENCRYPTED_SEED")] = nv[Wallets.NEW_ENCRYPTED_SEED_VALUE];
		result[field("ENCRYPTED_BIP39_SALT")] = nv[Wallets.NEW_ENCRYPTED_BIP39_SALT_VALUE];
		result[field("BIP39_SALT_INITIALIZATION_VECTOR")] = nv[Wallets.NEW_BIP39_SALT_INITIALIZATION_VECTOR_VALUE];
		result[field("ENCRYPTION_VERSION")] = nv[Wallets.NEW_ENCRYPTION_VERSION_VALUE];
		return result;
	};

	var openRecord = async function(result, password) {
		var wallet = Wallets.getWalletFromResult(result);
		await wallet.open(password);
		try {
			return await openedValues(wallet);
		} finally {
			wallet.close();
		}
	};

	// The separate-IV format (audit A-24's fix): each v1 record opened, then
	// re-encrypted the way the migration and change password do it.
	var keystoreV2 = async function(ks, password, r) {
		r.v2_encrypt = {};
		r.v2_open = {};
		r.migrate = {};
		var migrated = {};
		for (var rec of ks.records) {
			// The format byte for byte: new parameters, then the encrypt call.
			// The wallet's fields are read before and after it: encrypt sets none.
			var enc = await settle(async function() {
				__goldenRng.reseed("keystore-v2-encrypt-" + rec.role);
				var wallet = Wallets.getWalletFromResult(recordOf(rec));
				await wallet.open(password);
				try {
					var before = encryptionFields(wallet);
					var p = Wallet.newEncryptionParameters();
					var c = await wallet.encryptSeedAndBip39Salt(password, p[Wallet.ENCRYPTION_PARAMETERS_SALT_NAME], p[Wallet.ENCRYPTION_PARAMETERS_NUMBER_OF_ITERATIONS_NAME], p[Wallet.ENCRYPTION_PARAMETERS_INITIALIZATION_VECTOR_NAME], p[Wallet.ENCRYPTION_PARAMETERS_BIP39_SALT_INITIALIZATION_VECTOR_NAME]);
					var after = encryptionFields(wallet);
					return {
						salt: hex(p[Wallet.ENCRYPTION_PARAMETERS_SALT_NAME]),
						number_of_iterations: p[Wallet.ENCRYPTION_PARAMETERS_NUMBER_OF_ITERATIONS_NAME],
						initialization_vector: hex(p[Wallet.ENCRYPTION_PARAMETERS_INITIALIZATION_VECTOR_NAME]),
						bip39_salt_initialization_vector: hex(p[Wallet.ENCRYPTION_PARAMETERS_BIP39_SALT_INITIALIZATION_VECTOR_NAME]),
						encrypted_seed: hex(c[Wallet.ENCRYPT_SEED_AND_BIP39_SALT_ENCRYPTED_SEED_INDEX]),
						encrypted_bip39_salt: hexOrNull(c[Wallet.ENCRYPT_SEED_AND_BIP39_SALT_ENCRYPTED_BIP39_SALT_INDEX]),
						memory_before: before,
						memory_after: after
					};
				} finally {
					wallet.close();
				}
			});
			r.v2_encrypt[rec.role] = enc;

			// That ciphertext stored as a v2 record (word IV only with a word) opens to the same values.
			r.v2_open[rec.role] = await settle(async function() {
				if (!enc.ok) { throw "no v2_encrypt"; }
				var e = enc.ok;
				return await openRecord(recordWithEncryption(rec, [
					Common.fromHexString(e.salt), e.number_of_iterations, Common.fromHexString(e.initialization_vector),
					Common.fromHexString(e.encrypted_seed), (e.encrypted_bip39_salt === null) ? null : Common.fromHexString(e.encrypted_bip39_salt),
					(e.encrypted_bip39_salt === null) ? null : Common.fromHexString(e.bip39_salt_initialization_vector), 2
				]), password);
			});

			// The migration's own value computation (Wallets.getNewEncryptionValues)
			// on the opened v1 wallet, as the record it writes; it opens to the
			// same values, and a v2 wallet is not chosen for migration again.
			r.migrate[rec.role] = await settle(async function() {
				__goldenRng.reseed("keystore-migrate-" + rec.role);
				var wallet = Wallets.getWalletFromResult(recordOf(rec));
				await wallet.open(password);
				var values;
				try {
					values = await Wallets.getNewEncryptionValues(wallet, password);
				} finally {
					wallet.close();
				}
				var result = recordWithEncryption(rec, values);
				migrated[rec.role] = result;
				var reopened = Wallets.getWalletFromResult(result);
				return {
					record: {
						version: result[field("ENCRYPTION_VERSION")],
						salt: hex(result[field("SALT")]),
						number_of_iterations: result[field("NUMBER_OF_ITERATIONS")],
						initialization_vector: hex(result[field("INITIALIZATION_VECTOR")]),
						bip39_salt_initialization_vector: hexOrNull(result[field("BIP39_SALT_INITIALIZATION_VECTOR")]),
						encrypted_seed: hex(result[field("ENCRYPTED_SEED")]),
						encrypted_bip39_salt: hexOrNull(result[field("ENCRYPTED_BIP39_SALT")])
					},
					opened: await openRecord(result, password),
					migrated_again: reopened.getEncryptionVersion() !== Wallet.SEPARATE_INITIALIZATION_VECTORS_ENCRYPTION_VERSION
				};
			});
		}

		// Shapes the reader must refuse before it decrypts ('Invalid wallet.',
		// never 'Incorrect password.'), and an encrypt with one IV for both.
		var variant = function(role, change) {
			return settle(async function() {
				if (!migrated[role]) { throw "no migrated record"; }
				var result = Object.assign({}, migrated[role]);
				change(result);
				return await openRecord(result, password);
			});
		};
		r.reject = {
			word_without_word_iv: await variant("a_long_word", function(x) { x[field("BIP39_SALT_INITIALIZATION_VECTOR")] = null; }),
			version_3: await variant("a_long_word", function(x) { x[field("ENCRYPTION_VERSION")] = 3; }),
			version_absent_is_v1: await variant("a_long_word", function(x) { delete x[field("ENCRYPTION_VERSION")]; }),
			word_iv_equals_seed_iv: await variant("a_long_word", function(x) { x[field("BIP39_SALT_INITIALIZATION_VECTOR")] = new Uint8Array(x[field("INITIALIZATION_VECTOR")]); }),
			word_iv_without_word: await variant("b_no_word", function(x) { x[field("BIP39_SALT_INITIALIZATION_VECTOR")] = new Uint8Array(Wallet.INITIALIZATION_VECTOR_LENGTH).fill(7); }),
			encrypt_with_one_iv: await settle(async function() {
				var rec = ks.records.filter(function(x) { return x.role === "a_long_word"; })[0];
				var wallet = Wallets.getWalletFromResult(recordOf(rec));
				await wallet.open(password);
				try {
					var iv = new Uint8Array(Wallet.INITIALIZATION_VECTOR_LENGTH).fill(9);
					await wallet.encryptSeedAndBip39Salt(password, new Uint8Array(Wallet.SALT_LENGTH), Wallet.DEFAULT_NUMBER_OF_ITERATIONS, iv, new Uint8Array(iv));
					return "encrypted";
				} finally {
					wallet.close();
				}
			})
		};
	};
})();
