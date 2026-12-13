"use strict";
// The vendored nostr-tools bundle against values from outside it. The Nostr rail
// writes no cryptography of its own: NIP-44 v2 (ChaCha20, HMAC, HKDF, padding),
// NIP-59 gift wrapping and the Schnorr signatures are this library's. So the
// library is checked here, in node:vm the way the page loads it, against:
//   - its own registry tarball: the file must be lib/nostr.bundle.js of the
//     nostr-tools 2.26.1 npm package, byte for byte (PROVENANCE.md);
//   - the NIP-44 v2 test vectors, paulmillr/nip44 nip44.vectors.json at
//     671a1f04bcfacaf125b0db68adc45bc9ce0e763b (vendored, sha256 pinned below);
//   - NIP-44's own extended-length vectors and NIP-59's worked example, both
//     from nostr-protocol/nips at f6a79e472742d4fe925337906ce0adf0a771fff9
//     (vendored with their source's sha256; see each file's "source").
// The vector file predates NIP-44's extended length prefix: it lists 65536,
// 100000 and 10000000 bytes as lengths that must not encrypt, and the spec now
// encrypts them with a 6-byte prefix. Those three are checked against the
// spec's own table instead; length 0 must still fail. get_message_keys is not
// run: the bundle does not export that step, and encrypt_decrypt covers it.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC = path.resolve(__dirname, "../../src");
const VECTORS = path.join(__dirname, "vectors");
const BUNDLE = path.join(SRC, "scripts", "nostr-tools-2.26.1.js");
const BUNDLE_SHA256 = "e90f7f4d72b7ae8e165c131f232b35d79b6e42804fbbe59495e78e60263b83c6";
const BUNDLE_BYTES = 255421;
const NIP44_VECTORS_SHA256 = "269ed0f69e4c192512cc779e78c555090cebc7c785b609e338a62afc3ce25040";

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const hex = (h) => Uint8Array.from(Buffer.from(h, "hex"));
// An error from the bundle is made in its own realm, so it is no instanceof this realm's Error.
const anError = (error) => typeof error === "object" && error !== null && typeof error.message === "string" && error.message.length > 0;

// The bundle in a context of its own, with what a page gives it. The library
// tests an event's prototype, so an object it reads is made in its own realm.
function loadBundle() {
    const context = { TextEncoder, TextDecoder, URL, crypto: globalThis.crypto, console };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(BUNDLE, "utf8"), context, { filename: "nostr-tools-2.26.1.js" });
    const nostrTools = vm.runInContext("NostrTools", context);
    const realmJson = vm.runInContext("JSON", context);
    return { NostrTools: nostrTools, inRealm: (value) => realmJson.parse(JSON.stringify(value)) };
}

test("the bundle is lib/nostr.bundle.js of nostr-tools 2.26.1, byte for byte, and runs no generated code", () => {
    const bytes = fs.readFileSync(BUNDLE);
    assert.equal(bytes.length, BUNDLE_BYTES);
    assert.equal(sha256(bytes), BUNDLE_SHA256);
    assert.ok(!/\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(/.test(bytes.toString("utf8")), "eval or Function in the bundle");
});

test("loading the bundle defines NostrTools and touches no socket or network", () => {
    const opened = [];
    const context = { TextEncoder, TextDecoder, URL, crypto: globalThis.crypto, console };
    context.WebSocket = function(url) { opened.push("socket " + url); };
    context.fetch = function(url) { opened.push("fetch " + url); return Promise.reject(new Error("offline")); };
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(BUNDLE, "utf8"), context);
    assert.equal(typeof vm.runInContext("NostrTools.nip59.unwrapEvent", context), "function");
    assert.deepEqual(opened, []);
});

test("NIP-44 v2: the vector file is the one recorded", () => {
    assert.equal(sha256(fs.readFileSync(path.join(VECTORS, "nip44.vectors.json"))), NIP44_VECTORS_SHA256);
});

test("NIP-44 v2: conversation keys, padding, encrypt with the given nonce, decrypt", () => {
    const { NostrTools } = loadBundle();
    const v2 = NostrTools.nip44.v2;
    const vectors = require("./vectors/nip44.vectors.json").v2;
    assert.equal(vectors.valid.get_conversation_key.length, 35);
    for (const v of vectors.valid.get_conversation_key) {
        assert.equal(Buffer.from(v2.utils.getConversationKey(hex(v.sec1), v.pub2)).toString("hex"), v.conversation_key, v.note || v.sec1);
    }
    for (const [length, padded] of vectors.valid.calc_padded_len) assert.equal(v2.utils.calcPaddedLen(length), padded, String(length));
    assert.equal(vectors.valid.encrypt_decrypt.length, 10);
    for (const v of vectors.valid.encrypt_decrypt) {
        const pub2 = NostrTools.getPublicKey(hex(v.sec2));
        const key = v2.utils.getConversationKey(hex(v.sec1), pub2);
        assert.equal(Buffer.from(key).toString("hex"), v.conversation_key);
        assert.equal(v2.encrypt(v.plaintext, key, hex(v.nonce)), v.payload);
        assert.equal(v2.decrypt(v.payload, key), v.plaintext);
    }
    for (const v of vectors.valid.encrypt_decrypt_long_msg) {
        const plaintext = v.pattern.repeat(v.repeat);
        assert.equal(sha256(plaintext), v.plaintext_sha256);
        const payload = v2.encrypt(plaintext, hex(v.conversation_key), hex(v.nonce));
        assert.equal(sha256(payload), v.payload_sha256);
        assert.equal(v2.decrypt(payload, hex(v.conversation_key)), plaintext);
    }
});

test("NIP-44 v2: every invalid case is refused", () => {
    const { NostrTools } = loadBundle();
    const v2 = NostrTools.nip44.v2;
    const vectors = require("./vectors/nip44.vectors.json").v2;
    assert.ok(vectors.invalid.encrypt_msg_lengths.includes(0));
    assert.throws(() => v2.encrypt("", hex(vectors.valid.encrypt_decrypt[0].conversation_key)));
    assert.equal(vectors.invalid.get_conversation_key.length, 8);
    for (const v of vectors.invalid.get_conversation_key) assert.throws(() => v2.utils.getConversationKey(hex(v.sec1), v.pub2), anError, v.note);
    assert.equal(vectors.invalid.decrypt.length, 12);
    for (const v of vectors.invalid.decrypt) assert.throws(() => v2.decrypt(v.payload, hex(v.conversation_key)), anError, v.note);
});

test("NIP-44 v2: the spec's extended-length vectors, the file's three long lengths among them", () => {
    const { NostrTools } = loadBundle();
    const v2 = NostrTools.nip44.v2;
    const ext = require("./vectors/nip44_extended_length.json");
    assert.equal(ext.source_sha256, "b5f89374e4e1dbdee7881e8573b4313b6a89430a9c8d518471599ae0660cf0e2");
    for (const v of ext.vectors) {
        const plaintext = "a".repeat(v.plaintext_len);
        assert.equal(sha256(plaintext), v.plaintext_sha256);
        assert.equal(v2.utils.calcPaddedLen(v.plaintext_len), v.padded_len);
        const payload = v2.encrypt(plaintext, hex(ext.conversation_key), hex(ext.nonce));
        assert.equal(sha256(payload), v.payload_sha256, String(v.plaintext_len));
        assert.equal(v2.decrypt(payload, hex(ext.conversation_key)), plaintext);
    }
    const file = require("./vectors/nip44.vectors.json").v2.invalid.encrypt_msg_lengths.filter((n) => n !== 0);
    assert.deepEqual(file, [65536, 100000, 10000000]);
    for (const n of file) assert.doesNotThrow(() => v2.encrypt("a".repeat(n), hex(ext.conversation_key), hex(ext.nonce)), String(n));
});

test("NIP-59: the spec's worked example unwraps to its rumor, every signature and key as published", () => {
    const { NostrTools, inRealm } = loadBundle();
    const x = require("./vectors/nip59_example.json");
    assert.equal(x.source_sha256, "b46b078ff5b219fd4ab33a53b479b49d4cbd604b88be46d6b978d53d8f8b43a0");
    const rumor = NostrTools.nip59.unwrapEvent(inRealm(x.wrap), hex(x.recipient_private_key));
    assert.deepEqual(JSON.parse(JSON.stringify(rumor)), x.rumor);
    assert.equal(NostrTools.verifyEvent(inRealm(x.wrap)), true);
    assert.equal(NostrTools.verifyEvent(inRealm(x.seal)), true);
    assert.equal(NostrTools.getEventHash(inRealm(x.rumor)), x.rumor.id);
    assert.equal(NostrTools.getPublicKey(hex(x.author_private_key)), x.rumor.pubkey);
    assert.equal(NostrTools.getPublicKey(hex(x.author_private_key)), x.seal.pubkey);
    assert.equal(NostrTools.getPublicKey(hex(x.ephemeral_wrapper_key)), x.wrap.pubkey);
    assert.deepEqual(x.wrap.tags, [["p", NostrTools.getPublicKey(hex(x.recipient_private_key))]]);
    // The wrong key opens nothing; a seal whose signature is broken is refused.
    assert.throws(() => NostrTools.nip59.unwrapEvent(inRealm(x.wrap), hex(x.author_private_key)));
    const forged = inRealm(x.seal);
    forged.sig = forged.sig.replace(/^./, (c) => (c === "0" ? "1" : "0"));
    assert.equal(NostrTools.verifyEvent(forged), false);
});

test("NIP-59: a wrap made here opens, and a rumor whose author is not the seal's signer is refused", () => {
    const { NostrTools, inRealm } = loadBundle();
    const x = require("./vectors/nip59_example.json");
    const author = hex(x.author_private_key), recipient = hex(x.recipient_private_key);
    const recipientPublic = NostrTools.getPublicKey(recipient);
    const wrap = NostrTools.nip59.wrapEvent(inRealm({ kind: 14, content: "hello", tags: [["p", recipientPublic]] }), author, recipientPublic);
    assert.equal(wrap.kind, 1059);
    const rumor = NostrTools.nip59.unwrapEvent(wrap, recipient);
    assert.equal(rumor.content, "hello");
    assert.equal(rumor.pubkey, NostrTools.getPublicKey(author));
    // A seal signed by the author around a rumor that names someone else.
    const other = NostrTools.getPublicKey(hex(x.ephemeral_wrapper_key));
    const lying = inRealm({ kind: 14, content: "hello", tags: [], created_at: 1, pubkey: other });
    lying.id = NostrTools.getEventHash(lying);
    const key = NostrTools.nip44.v2.utils.getConversationKey(author, recipientPublic);
    const seal = NostrTools.finalizeEvent(inRealm({ kind: 13, created_at: 1, tags: [], content: NostrTools.nip44.v2.encrypt(JSON.stringify(lying), key) }), author);
    const wrapped = NostrTools.nip59.createWrap(seal, recipientPublic);
    assert.throws(() => NostrTools.nip59.unwrapEvent(wrapped, recipient), /does not match seal pubkey/);
});
