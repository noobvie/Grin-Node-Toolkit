#!/usr/bin/env node
// Independent recomputation of the Nostr identity, the outside value for
// probe 11 (the `nostr` key of fixtures/<net>.json). It loads none of
// Accio's code: the keychain (HMAC-SHA512 master, non-hardened BIP-32
// children), BLAKE2b (RFC 7693, keyed and sized), bech32 (BIP-173) and the
// curve arithmetic (Node's secp256k1 and Ed25519) are written or taken here.
//
// The Nostr key of a wallet is the child key at m/0/3/0 (no switch
// commitment), hashed with BLAKE2b-256 keyed by "Accio Nostr identity v1
// <network>"; the npub is the bech32 "npub" of its x-only public key.
//
// Positive control: the same keychain and BLAKE2b give seed A's slatepack
// address at m/0/1/0 (grin-wallet's address derivation), which must equal the
// value grin-wallet itself printed into fixtures/external.json. Seed A's master
// key must also equal the recorded xprv_a, so both sides start from the same
// root.
//
// Usage: node nostr_identity.js        prints the four npubs as JSON
//        node nostr_identity.js check  also compares them with the fixtures;
//                                      exit 1 on any difference

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// The seeds' BIP-39 entropy: seed A is the zero vector, seed B the 0x7f vector.
const SEEDS = { a: Buffer.alloc(32, 0x00), b: Buffer.alloc(32, 0x7f) };

const CURVE_ORDER = BigInt("0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141");

// ── BLAKE2b (RFC 7693) ─────────────────────────────────────────────────────
const MASK64 = (1n << 64n) - 1n;
const BLAKE2B_IV = [
	0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
	0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n
];
const SIGMA = [
	[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
	[14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
	[11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
	[7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
	[9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
	[2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
	[12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
	[13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
	[6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
	[10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0]
];

const rotr64 = (x, n) => ((x >> n) | (x << (64n - n))) & MASK64;

function blake2bCompress(h, block, counter, last) {
	const m = [];
	for (let i = 0; i < 16; ++i) {
		m.push(block.readBigUInt64LE(i * 8));
	}
	const v = h.concat(BLAKE2B_IV);
	v[12] ^= counter & MASK64;
	v[13] ^= counter >> 64n;
	if (last) {
		v[14] ^= MASK64;
	}
	const g = (a, b, c, d, x, y) => {
		v[a] = (v[a] + v[b] + x) & MASK64; v[d] = rotr64(v[d] ^ v[a], 32n);
		v[c] = (v[c] + v[d]) & MASK64; v[b] = rotr64(v[b] ^ v[c], 24n);
		v[a] = (v[a] + v[b] + y) & MASK64; v[d] = rotr64(v[d] ^ v[a], 16n);
		v[c] = (v[c] + v[d]) & MASK64; v[b] = rotr64(v[b] ^ v[c], 63n);
	};
	for (let r = 0; r < 12; ++r) {
		const s = SIGMA[r % 10];
		g(0, 4, 8, 12, m[s[0]], m[s[1]]);
		g(1, 5, 9, 13, m[s[2]], m[s[3]]);
		g(2, 6, 10, 14, m[s[4]], m[s[5]]);
		g(3, 7, 11, 15, m[s[6]], m[s[7]]);
		g(0, 5, 10, 15, m[s[8]], m[s[9]]);
		g(1, 6, 11, 12, m[s[10]], m[s[11]]);
		g(2, 7, 8, 13, m[s[12]], m[s[13]]);
		g(3, 4, 9, 14, m[s[14]], m[s[15]]);
	}
	for (let i = 0; i < 8; ++i) {
		h[i] ^= v[i] ^ v[i + 8];
	}
}

function blake2b(outLength, input, key = Buffer.alloc(0)) {
	if (outLength < 1 || outLength > 64 || key.length > 64) {
		throw new Error("blake2b: bad length");
	}
	const h = BLAKE2B_IV.slice();
	h[0] ^= 0x01010000n ^ (BigInt(key.length) << 8n) ^ BigInt(outLength);
	let data = Buffer.from(input);
	if (key.length > 0) {
		const keyBlock = Buffer.alloc(128);
		Buffer.from(key).copy(keyBlock);
		data = Buffer.concat([keyBlock, data]);
	}
	let counter = 0n;
	let offset = 0;
	while (data.length - offset > 128) {
		counter += 128n;
		blake2bCompress(h, data.subarray(offset, offset + 128), counter, false);
		offset += 128;
	}
	const lastBlock = Buffer.alloc(128);
	data.copy(lastBlock, 0, offset);
	counter += BigInt(data.length - offset);
	blake2bCompress(h, lastBlock, counter, true);
	const out = Buffer.alloc(64);
	h.forEach((word, i) => out.writeBigUInt64LE(word, i * 8));
	return out.subarray(0, outLength);
}

// ── bech32 (BIP-173) ───────────────────────────────────────────────────────
const BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function bech32Polymod(values) {
	const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
	let chk = 1;
	for (const value of values) {
		const top = chk >>> 25;
		chk = ((chk & 0x1ffffff) << 5) ^ value;
		for (let i = 0; i < 5; ++i) {
			if ((top >>> i) & 1) {
				chk ^= generators[i];
			}
		}
	}
	return chk >>> 0;
}

function bech32Encode(prefix, bytes) {
	const words = [];
	let accumulator = 0;
	let bits = 0;
	for (const byte of bytes) {
		accumulator = (accumulator << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			bits -= 5;
			words.push((accumulator >>> bits) & 31);
		}
	}
	if (bits > 0) {
		words.push((accumulator << (5 - bits)) & 31);
	}
	const expanded = [];
	for (const c of prefix) {
		expanded.push(c.charCodeAt(0) >> 5);
	}
	expanded.push(0);
	for (const c of prefix) {
		expanded.push(c.charCodeAt(0) & 31);
	}
	const polymod = bech32Polymod(expanded.concat(words, [0, 0, 0, 0, 0, 0])) ^ 1;
	const checksum = [];
	for (let i = 0; i < 6; ++i) {
		checksum.push((polymod >>> (5 * (5 - i))) & 31);
	}
	return prefix + "1" + words.concat(checksum).map((w) => BECH32_CHARSET[w]).join("");
}

// ── Keychain ───────────────────────────────────────────────────────────────
const toBig = (bytes) => BigInt("0x" + Buffer.from(bytes).toString("hex"));
const fromBig = (n) => Buffer.from(n.toString(16).padStart(64, "0"), "hex");

function compressedPublicKey(secretKey) {
	const ecdh = crypto.createECDH("secp256k1");
	ecdh.setPrivateKey(secretKey);
	return ecdh.getPublicKey(null, "compressed");
}

// Grin's master key: HMAC-SHA512 keyed "IamVoldemort" over the seed.
function masterKey(seed) {
	const i = crypto.createHmac("sha512", "IamVoldemort").update(seed).digest();
	return { key: i.subarray(0, 32), chainCode: i.subarray(32) };
}

// A non-hardened BIP-32 child.
function childKey(parent, index) {
	const data = Buffer.alloc(37);
	compressedPublicKey(parent.key).copy(data, 0);
	data.writeUInt32BE(index, 33);
	const i = crypto.createHmac("sha512", parent.chainCode).update(data).digest();
	const tweak = toBig(i.subarray(0, 32));
	if (tweak >= CURVE_ORDER) {
		throw new Error("child key: tweak out of range");
	}
	const key = (tweak + toBig(parent.key)) % CURVE_ORDER;
	if (key === 0n) {
		throw new Error("child key: zero");
	}
	return { key: fromBig(key), chainCode: i.subarray(32) };
}

function keyAtPath(seed, indices) {
	let node = masterKey(seed);
	for (const index of indices) {
		node = childKey(node, index);
	}
	return node.key;
}

// ── Identity and address ───────────────────────────────────────────────────
function nostrSecretKey(seed, network) {
	const rootKey = keyAtPath(seed, [0, 3, 0]);
	const secretKey = blake2b(32, rootKey, Buffer.from("Accio Nostr identity v1 " + network, "utf8"));
	const value = toBig(secretKey);
	if (value === 0n || value >= CURVE_ORDER) {
		throw new Error("nostr key: not a valid secret key");
	}
	return secretKey;
}

function npub(seed, network) {
	const xOnly = compressedPublicKey(nostrSecretKey(seed, network)).subarray(1);
	return bech32Encode("npub", xOnly);
}

// grin-wallet's slatepack address: BLAKE2b-256 of the key at m/0/1/<index>
// is an Ed25519 secret key; the address is the bech32 of its public key.
function slatepackAddress(seed, index, network) {
	const secretKey = blake2b(32, keyAtPath(seed, [0, 1, index]));
	const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), secretKey]);
	const publicKey = crypto.createPublicKey(crypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" }));
	const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
	return bech32Encode((network === "mainnet") ? "grin" : "tgrin", raw);
}

// ── Self-checks of the primitives against their published vectors ──────────
function selfTest() {
	// RFC 7693 Appendix A: BLAKE2b-512("abc").
	const abc = blake2b(64, Buffer.from("abc")).toString("hex");
	if (abc !== "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923") {
		throw new Error("self-test: BLAKE2b-512(abc) " + abc);
	}
	// The reference implementation's keyed vector (blake2b-kat.txt, first
	// entry): empty input, key 00..3f, 64-byte output.
	const key = Buffer.from(Array.from({ length: 64 }, (_, i) => i));
	const keyed = blake2b(64, Buffer.alloc(0), key).toString("hex");
	if (keyed !== "10ebb67700b1868efb4417987acf4690ae9d972fb7a590c2f02871799aaa4786b5e996e8f0f4eb981fc214b005f42d2ff4233499391653df7aefcbc13fc51568") {
		throw new Error("self-test: keyed BLAKE2b " + keyed);
	}
	// BIP-173: the bech32 of an empty payload with prefix "a".
	if (bech32Encode("a", []) !== "a12uel5l") {
		throw new Error("self-test: bech32");
	}
}

function compute() {
	selfTest();
	const out = {};
	for (const network of ["mainnet", "testnet"]) {
		out[network] = {
			npub_a: npub(SEEDS.a, network),
			npub_b: npub(SEEDS.b, network),
			slatepack_address_seed_a: slatepackAddress(SEEDS.a, 0, network)
		};
	}
	const master = masterKey(SEEDS.a);
	out.xprv_a = Buffer.concat([master.key, master.chainCode]).toString("hex");
	return out;
}

function check(values) {
	const dir = path.join(__dirname, "fixtures");
	const external = JSON.parse(fs.readFileSync(path.join(dir, "external.json"), "utf8"));
	const failures = [];
	const expect = (label, got, want) => {
		if (got !== want) {
			failures.push(label + ": computed " + got + ", recorded " + want);
		}
	};
	for (const network of ["mainnet", "testnet"]) {
		const fixture = JSON.parse(fs.readFileSync(path.join(dir, network + ".json"), "utf8"));
		expect(network + " xprv_a", values.xprv_a, fixture.xprv_a);
		expect(network + " slatepack address (grin-wallet)", values[network].slatepack_address_seed_a, external[network].slatepack_address_seed_a);
		expect(network + " npub_a (external.json)", values[network].npub_a, external[network].nostr_npub_seed_a);
		expect(network + " npub_b (external.json)", values[network].npub_b, external[network].nostr_npub_seed_b);
		const probe = (fixture.nostr && fixture.nostr.ok) || {};
		expect(network + " npub_a (probe)", values[network].npub_a, probe.npub_a);
		expect(network + " npub_b (probe)", values[network].npub_b, probe.npub_b);
	}
	return failures;
}

const values = compute();
if (process.argv[2] === "check") {
	const failures = check(values);
	for (const failure of failures) {
		console.error("FAIL " + failure);
	}
	console.log(failures.length === 0 ? "nostr identity: all values agree" : "nostr identity: " + failures.length + " difference(s)");
	process.exitCode = (failures.length === 0) ? 0 : 1;
} else {
	console.log(JSON.stringify(values, null, "\t"));
}
