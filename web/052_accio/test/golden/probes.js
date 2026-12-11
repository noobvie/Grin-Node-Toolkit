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
   NewProofBuilder, Wallet, Api, __goldenRng */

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
		var ioSteps = await settle(async function() {
			__goldenRng.reseed("interop-S1");
			var idsB2 = keyIds(2, Identifier.NO_HEIGHT);
			var ioIn = big("3000000000"), ioSend = big("1000000000");
			var ioFee = Slate.getRequiredFee(1, 2, 1, Api.DEFAULT_BASE_FEE);
			var ioChange = ioIn.minus(ioSend).minus(ioFee);
			var s1 = new Slate(ioSend, isMainnet, ioFee, height.plus(1), Slate.NO_LOCK_HEIGHT, Slate.NO_RELATIVE_HEIGHT,
				height.plus(1441), out.address_b0.slatepack, out.addresses_a[0].slatepack, []);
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
		});
		io.s1_slatepack = ioSteps.ok ? { ok: ioSteps.ok.s1_slatepack } : ioSteps;
		var foreign = (window.__goldenInterop || {})[isMainnet ? "mainnet" : "testnet"];
		io.foreign_s2_present = typeof foreign === "string" && foreign.length > 0;
		if (ioSteps.ok && io.foreign_s2_present) {
			io.finalize_foreign_s2 = await settle(async function() {
				__goldenRng.reseed("interop-S3");
				var s1 = ioSteps.ok.s1;
				var s2Wire = await Slatepack.decodeSlatepack(foreign);
				var s3 = new Slate(s2Wire, isMainnet, Slate.COMPACT_SLATE_PURPOSE_SEND_RESPONSE, s1);
				if (s1.isCompact() === true && s3.combineOffsets(s1.getOffset()) === false) { throw "combineOffsets failed"; }
				await s3.finalize(ioSteps.ok.sk, ioSteps.ok.nonce, Api.DEFAULT_BASE_FEE, isMainnet, true);
				return {
					receiver_signature_present: s3.getReceiverSignature() !== Slate.NO_RECEIVER_SIGNATURE,
					excess: hex(s3.getExcess()),
					tx: JSON.stringify(s3.getTransaction())
				};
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

		return out;
	};
})();
