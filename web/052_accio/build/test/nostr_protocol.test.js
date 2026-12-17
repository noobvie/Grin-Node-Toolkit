"use strict";
// src/scripts/nostr_protocol.js, the Goblin payment-message protocol and the
// checks of the Nostr rail that need no socket, loaded in node:vm with the
// wallet's own Base58 (and its js-sha256, BigNumber and Common) and the vendored
// nostr-tools bundle, as the page loads them.
//
// Goblin's side is read from its source, not restated: vectors/goblin_protocol.rs
// is 2ro/goblin src/nostr/protocol.rs at bc62dd68ebd7a7d09ee753ecb5ea209266e21730,
// byte for byte (sha256 pinned below). Its PREAMBLE, its size caps and its own
// test inputs (the tests in that file, named here) are taken from it. The real
// slatepacks are golden's: the wallet's S1 and grin-wallet v5.5.0's S2 to it.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC = path.resolve(__dirname, "../../src");
const GOLDEN = path.resolve(__dirname, "../../test/golden/fixtures");
const GOBLIN_RS = path.join(__dirname, "vectors", "goblin_protocol.rs");
const GOBLIN_RS_SHA256 = "14be36da11c03e66028d40152d5e8bcca12bf63e4d2b0019cf53282094a6c54c";

// Values from the vm realm are compared as JSON: their prototypes are that realm's.
const plain = (value) => JSON.parse(JSON.stringify(value));
const hex = (h) => Uint8Array.from(Buffer.from(h, "hex"));

function load() {
    const context = { TextEncoder, TextDecoder, URL, crypto: globalThis.crypto, console };
    context.globalThis = context;
    context.self = context;
    vm.createContext(context);
    for (const f of ["js-sha256-0.10.0.js", "bignumber.js-9.1.1.js", "common.js", "base58.js", "nostr-tools-2.26.1.js", "nostr_protocol.js"]) {
        vm.runInContext(fs.readFileSync(path.join(SRC, "scripts", f), "utf8"), context, { filename: f });
    }
    const realmJson = vm.runInContext("JSON", context);
    return {
        P: context.NostrProtocol,
        Base58: context.Base58,
        NostrTools: vm.runInContext("NostrTools", context),
        inRealm: (value) => realmJson.parse(JSON.stringify(value)),
    };
}

// Goblin's protocol.rs, read once: a Rust string constant, a usize constant, the PACK test input.
const goblin = (() => {
    const bytes = fs.readFileSync(GOBLIN_RS);
    const text = bytes.toString("utf8");
    const constant = (name) => {
        const m = text.match(new RegExp("pub const " + name + ": usize = (\\d+) \\* (\\d+);"));
        return Number(m[1]) * Number(m[2]);
    };
    // A Rust "\" at the end of a line inside a string skips the line break and the next line's leading whitespace.
    const pack = text.match(/const PACK: &str = "([\s\S]*?)";/)[1].replace(/\\\n\s*/g, "");
    return {
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
        preamble: text.match(/pub const PREAMBLE: &str =\s*"([^"]*)";/)[1],
        maxWrap: constant("MAX_WRAP_CONTENT"),
        maxRumor: constant("MAX_RUMOR_CONTENT"),
        maxSlatepack: constant("MAX_SLATEPACK"),
        pack,
    };
})();

const fixture = JSON.parse(fs.readFileSync(path.join(GOLDEN, "mainnet.json"), "utf8"));
const S1 = fixture.interop.s1_slatepack.ok;
const S2 = fs.readFileSync(path.join(GOLDEN, "interop", "mainnet_s2.slatepack"), "utf8").trim();

// The slatepack with one byte of its binary data changed and its checksum made right again.
function withByte(P, Base58, slatepack, offset, value) {
    const payload = slatepack.substring(slatepack.indexOf(".") + 1, slatepack.indexOf(".", slatepack.indexOf(".") + 1)).replace(/[>\n\r\t ]/g, "");
    const data = Uint8Array.from(Base58.decode(payload).subarray(Base58.CHECKSUM_LENGTH));
    data[offset] = value;
    const checksum = Base58.getChecksum(data);
    const encoded = Base58.encode(Uint8Array.from([...checksum, ...data]));
    return "BEGINSLATEPACK. " + encoded.match(/.{1,15}/g).join(" ") + ". ENDSLATEPACK.";
}

test("the Goblin source copy is the one recorded", () => {
    assert.equal(goblin.sha256, GOBLIN_RS_SHA256);
});

test("PREAMBLE, the caps and the content layout are Goblin's, byte for byte", () => {
    const { P } = load();
    assert.equal(P.PREAMBLE, goblin.preamble);
    assert.equal(Buffer.from(P.PREAMBLE, "utf8").toString("hex"), Buffer.from(goblin.preamble, "utf8").toString("hex"));
    assert.ok(P.PREAMBLE.includes("—"), "the dash is an em dash");
    assert.equal(P.MAXIMUM_WRAP_CONTENT_BYTES, goblin.maxWrap);
    assert.equal(P.MAXIMUM_RUMOR_CONTENT_BYTES, goblin.maxRumor);
    assert.equal(P.MAXIMUM_SLATEPACK_BYTES, goblin.maxSlatepack);
    // build_payment_content: format!("{}\n\n{}", PREAMBLE, slatepack.trim())
    assert.equal(P.buildContent("  " + S1 + "\n"), goblin.preamble + "\n\n" + S1);
    const recipient = "ab".repeat(32);
    assert.deepEqual(plain(P.buildRumorTemplate(S1, recipient)), { kind: 14, content: goblin.preamble + "\n\n" + S1, tags: [["p", recipient], ["goblin", "1"]] });
});

test("Goblin's own extraction tests (protocol.rs), on the same inputs", () => {
    const { P } = load();
    // extracts_single_slatepack
    const got = P.extractSlatepack(goblin.preamble + "\n\n" + goblin.pack);
    assert.equal(got, goblin.pack);
    assert.ok(got.startsWith("BEGINSLATEPACK.") && got.endsWith("ENDSLATEPACK."));
    // rejects_no_slatepack
    for (const c of ["hi there, no payment here", "", "BEGINSLATEPACK. truncated junk"]) assert.equal(P.extractSlatepack(c), null, c);
    // rejects_two_slatepacks
    assert.equal(P.extractSlatepack(goblin.pack + " " + goblin.pack), null);
    // rejects_oversize
    assert.equal(P.extractSlatepack("BEGINSLATEPACK. " + "A".repeat(goblin.maxSlatepack + 1) + " ENDSLATEPACK."), null);
    assert.equal(P.extractSlatepack("x".repeat(goblin.maxRumor + 1)), null);
    // builds_content_with_preamble
    const c = P.buildContent(goblin.pack);
    assert.ok(c.startsWith(goblin.preamble));
    assert.notEqual(P.extractSlatepack(c), null);
});

test("sizes are UTF-8 bytes, as Goblin's len() counts them, not UTF-16 units", () => {
    const { P } = load();
    assert.equal(P.utf8Length("—"), 3);
    // 11 000 three-byte characters: 33 000 bytes, over the 32 KiB content cap, though .length is 11 000.
    assert.equal(P.extractSlatepack(S1 + "€".repeat(11000)), null);
    assert.notEqual(P.extractSlatepack(S1 + "€".repeat(10000)), null);
    // An armor of 32 030 bytes in 16 030 UTF-16 units: under the content cap, over the 30 KiB armor cap.
    const armor = "BEGINSLATEPACK. " + "é".repeat(16000) + " ENDSLATEPACK.";
    assert.ok(P.utf8Length(armor) <= goblin.maxRumor && armor.length <= goblin.maxSlatepack && P.utf8Length(armor) > goblin.maxSlatepack);
    assert.equal(P.extractSlatepack(armor), null);
});

test("the header read: real slatepacks give their mode, state and slate ID", () => {
    const { P } = load();
    const s1 = plain(P.readSlatepack(S1));
    const s2 = plain(P.readSlatepack(S2));
    assert.deepEqual(s1, { mode: 0, state: 1, id: s1.id });
    assert.deepEqual(s2, { mode: 0, state: 2, id: s1.id }, "grin-wallet's S2 answers golden's S1: the same slate ID");
    assert.match(s1.id, /^[0-9a-f]{32}$/);
    // The wallet's plain armor round trip, and its known-broken "encrypted" form, whose mode byte is not 0.
    assert.deepEqual(plain(P.readSlatepack(fixture.slatepack.plain.ok)).mode, 0);
    assert.notEqual(plain(P.readSlatepack(fixture.slatepack.encrypted.ok)).mode, 0);
});

test("the mode-0 precheck: a mode-1 slatepack, a wrong checksum, a bad frame, a cut payload", () => {
    const { P, Base58 } = load();
    const mode1 = withByte(P, Base58, S1, 2, 1);
    assert.deepEqual(plain(P.readSlatepack(mode1)), { mode: 1, state: null, id: null });
    assert.deepEqual(plain(P.readSlatepack(withByte(P, Base58, S1, 2, 0))), plain(P.readSlatepack(S1)), "the helper itself changes nothing else");
    // Goblin's PACK is framing test data: its check code is wrong.
    assert.equal(P.readSlatepack(goblin.pack), null);
    assert.equal(P.readSlatepack(S1.replace("BEGINSLATEPACK", "BEGINSLATEPAC")), null);
    assert.equal(P.readSlatepack(S1.replace("ENDSLATEPACK", "ENDSLATEPAX")), null);
    assert.equal(P.readSlatepack(S1.replace(/\. ENDSLATEPACK\.$/, " ENDSLATEPACK.")), null);
    assert.equal(P.readSlatepack(S1.replace(/^(BEGINSLATEPACK\. \S+) \S+/, "$1")), null, "a word dropped breaks the checksum");
    assert.equal(P.readSlatepack(S1.replace(/^BEGINSLATEPACK\. (\S)/, "BEGINSLATEPACK. 0")), null, "0 is not base58");
    assert.equal(P.readSlatepack(null), null);
});

test("the rumor shape: each field the rail reads has the type it assumes", () => {
    const { P, inRealm } = load();
    const good = { kind: 14, created_at: 1700000000, content: "x", tags: [["p", "ab".repeat(32)]], pubkey: "cd".repeat(32), id: "ef".repeat(32) };
    assert.equal(P.checkRumorShape(inRealm(good)), true);
    const bad = {
        "a string created_at": { created_at: "1700000000" },
        "a string kind": { kind: "14" },
        "a fractional kind": { kind: 14.5 },
        "content not a string": { content: 1 },
        "a tag value not a string": { tags: [["p", 1]] },
        "a tag not an array": { tags: ["p"] },
        "tags not an array": { tags: {} },
        "an upper-case pubkey": { pubkey: "CD".repeat(32) },
        "a short pubkey": { pubkey: "cd".repeat(31) },
        "an unsafe created_at": { created_at: 2 ** 60 },
    };
    for (const [name, change] of Object.entries(bad)) assert.equal(P.checkRumorShape(inRealm({ ...good, ...change })), false, name);
    for (const v of [null, [], "x", 1]) assert.equal(P.checkRumorShape(v), false, JSON.stringify(v));
});

test("the age window: 24 hours back, 10 minutes ahead, whole seconds only", () => {
    const { P } = load();
    const now = 1700000000;
    assert.equal(P.isWithinAgeWindow(now - 86400, now), true);
    assert.equal(P.isWithinAgeWindow(now - 86401, now), false, "24 h + 1 s");
    assert.equal(P.isWithinAgeWindow(now + 600, now), true);
    assert.equal(P.isWithinAgeWindow(now + 601, now), false);
    assert.equal(P.isWithinAgeWindow(String(now), now), false, "a string compares as a number in JS: refused");
    assert.equal(P.isWithinAgeWindow("9999999999", now), false);
    assert.equal(P.isWithinAgeWindow(now + 0.5, now), false);
});

test("the destination grammar: npub, name@domain, and what keeps its meaning", () => {
    const { P, NostrTools } = load();
    const decode = NostrTools.nip19.decode;
    const key = "82341f882b6eabcd2ba7f1ef90aad961cf074af15b9ef44a09f9d2a8fbfbe6a2";
    const npub = NostrTools.nip19.npubEncode(key);
    const dest = (t) => plain(P.parseDestination(t, decode));
    assert.deepEqual(dest(npub), { type: "npub", publicKey: key });
    assert.deepEqual(dest("  " + npub.toUpperCase() + " "), { type: "npub", publicKey: key }, "bech32 allows one case");
    assert.deepEqual(dest(npub.slice(0, -1) + (npub.endsWith("q") ? "p" : "q")), { type: "refused", reason: "npub" }, "bad checksum");
    assert.deepEqual(dest(npub.slice(0, 10) + npub.slice(10).toUpperCase()), { type: "refused", reason: "npub" }, "mixed case");
    assert.deepEqual(dest(NostrTools.nip19.noteEncode(key).replace(/^note1/, "npub1")), { type: "refused", reason: "npub" });
    assert.deepEqual(dest("alice@goblin.st"), { type: "nip05", name: "alice", domain: "goblin.st", address: "alice@goblin.st" });
    assert.deepEqual(dest("Alice@Goblin.st"), { type: "nip05", name: "alice", domain: "goblin.st", address: "alice@goblin.st" }, "lower-cased");
    assert.deepEqual(dest("_@goblin.st"), { type: "nip05", name: "_", domain: "goblin.st", address: "_@goblin.st" }, "the root name only when typed");
    for (const t of ["__proto__@x", "alice@localhost", "a b@c.st", "alice@goblin.st/x", "alice@1.2.3.4", "@goblin.st", "alice@", "alice@@goblin.st", "alice@-x.st"]) {
        assert.deepEqual(dest(t), { type: "refused", reason: "name" }, t);
    }
    assert.deepEqual(dest("__proto__@goblin.st").type, "nip05", "the grammar allows it; the answer check refuses what it returns");
    assert.deepEqual(dest("alice"), { type: "refused", reason: "bare name" });
    assert.deepEqual(dest("goblin.st"), { type: "other" }, "a bare domain is never read as _@domain");
    for (const t of ["grin1lnhnr06l9gk03mxhq9hrsalyx8jnvcj8k64rrrtk8wlmsa5qm8dqn6q2wj", "tgrin1abc", "http://alice:pw@host.example", "https://x.y", "", "  "]) {
        assert.deepEqual(dest(t), { type: "other" }, t);
    }
});

test("the destination grammar: what Goblin copies (nprofile) and shows as a QR code (nostr:), and no other Nostr entity", () => {
    const { P, NostrTools } = load();
    const { decode, npubEncode, nprofileEncode, noteEncode, neventEncode, naddrEncode, nsecEncode } = NostrTools.nip19;
    const key = "82341f882b6eabcd2ba7f1ef90aad961cf074af15b9ef44a09f9d2a8fbfbe6a2";
    const dest = (t) => plain(P.parseDestination(t, decode));
    const pays = { type: "npub", publicKey: key };
    const refused = { type: "refused", reason: "name" };
    const npub = npubEncode(key);
    const nprofile = nprofileEncode({ pubkey: key, relays: ["wss://relay.floonet.dev", "wss://evil.example"] });
    for (const t of [nprofile, "nostr:" + nprofile, "nostr:" + npub, "NOSTR:" + npub, ("nostr:" + nprofile).toUpperCase(), ("nostr:" + npub).toUpperCase(), "  nostr:" + nprofile + " \n", nprofileEncode({ pubkey: key })]) {
        // The key alone: the relays an nprofile names are not returned
        assert.deepEqual(dest(t), pays, t);
    }
    assert.deepEqual(dest("nostr:" + npub.slice(0, -1) + (npub.endsWith("q") ? "p" : "q")), { type: "refused", reason: "npub" }, "bad checksum after nostr:");
    for (const t of [nprofile.slice(0, -1) + (nprofile.endsWith("q") ? "p" : "q"), nprofile.slice(0, 20) + nprofile.slice(20).toUpperCase(), "nprofile1", "nostr:", "nostr:alice", "nostr:alice@goblin.st", "nostr:https://x.y", "nostr:nostr:" + npub,
        noteEncode(key), "nostr:" + noteEncode(key), neventEncode({ id: key }), naddrEncode({ identifier: "x", pubkey: key, kind: 30023 })]) {
        assert.deepEqual(dest(t), refused, t);
    }
    // A secret key is refused wherever it stands, before anything could send it to a name's server or show it
    const nsec = nsecEncode(hex("01".repeat(32)));
    for (const t of [nsec, nsec.toUpperCase(), "nostr:" + nsec, nsec + "@goblin.st", "https://njump.me/" + nsec, "nsec1 " + nsec.slice(5), nsec.slice(0, 5) + "\u200b" + nsec.slice(5), nsec.slice(0, 20) + "\n" + nsec.slice(20), "ncryptsec1" + "q".repeat(60)]) {
        const got = dest(t);
        assert.deepEqual(got, refused, t.slice(0, 12));
        assert.ok(!JSON.stringify(got).toLowerCase().includes("sec1"), "a secret key in the answer");
    }
    // A name that only looks like one keeps its meaning
    assert.equal(dest("nprofile1@goblin.st").type, "nip05");
    assert.equal(dest("nsec@goblin.st").type, "nip05");
});

test("a NIP-05 answer: only a 64-character lower-case hex key resolves", () => {
    const { P, inRealm } = load();
    const key = "ab".repeat(32);
    assert.equal(P.checkNip05Answer(inRealm({ pubkey: key, relays: [] })), key);
    assert.equal(P.checkNip05Answer(Object.prototype), null, "names[\"__proto__\"] is Object.prototype");
    assert.equal(P.checkNip05Answer({ pubkey: Object.prototype }), null);
    assert.equal(P.checkNip05Answer(Object.create({ pubkey: key })), null, "inherited");
    for (const v of ["AB".repeat(32), "ab".repeat(31), "zz".repeat(32), 1, null]) assert.equal(P.checkNip05Answer({ pubkey: v }), null, String(v));
    assert.equal(P.checkNip05Answer(null), null);
});

test("relay URLs: wss:// to a host name, at most three, written the way Goblin writes them", () => {
    const { P } = load();
    const f = (urls) => plain(P.filterRelayUrls(urls));
    assert.deepEqual(f(P.DEFAULT_RELAYS), ["wss://relay.floonet.dev", "wss://relay.nostr.net", "wss://offchain.pub"]);
    for (const u of ["wss://127.0.0.1:7777", "wss://2130706433", "ws://relay.example", "https://relay.example", "wss://localhost", "wss://x.localhost", "wss://printer.local",
        "wss://[::1]", "wss://user:pw@relay.example", "wss://relay", "not a url", 7, null]) {
        assert.deepEqual(f([u]), [], String(u));
    }
    assert.deepEqual(f(["wss://Relay.Example/", "wss://relay.example", "wss://relay.example/path?q=1#frag"]), ["wss://relay.example", "wss://relay.example/path?q=1"]);
    assert.deepEqual(f(["wss://a.example", "wss://b.example", "wss://c.example", "wss://d.example"]), ["wss://a.example", "wss://b.example", "wss://c.example"]);
    assert.deepEqual(plain(P.unionRelays(["wss://them.example"], P.DEFAULT_RELAYS)), ["wss://them.example", "wss://relay.floonet.dev", "wss://relay.nostr.net", "wss://offchain.pub"]);
});

test("a recipient's kind-10050: signed by the recipient, the newest wins, its relays filtered", () => {
    const { P, NostrTools, inRealm } = load();
    const recipient = hex("11".repeat(32)), other = hex("22".repeat(32));
    const recipientKey = NostrTools.getPublicKey(recipient), otherKey = NostrTools.getPublicKey(other);
    const list = (sk, at, relays) => NostrTools.finalizeEvent(inRealm(P.buildRelayListTemplate(relays, at)), sk);
    const old = list(recipient, 100, ["wss://old.example"]);
    const newer = list(recipient, 200, ["wss://new.example", "wss://127.0.0.1:7777", "wss://two.example"]);
    assert.deepEqual(plain(P.pickRelayList([old, newer], recipientKey, NostrTools.verifyEvent)), ["wss://new.example", "wss://two.example"]);
    assert.deepEqual(plain(P.pickRelayList([newer, old], recipientKey, NostrTools.verifyEvent)), ["wss://new.example", "wss://two.example"]);
    // Signed by another key: under its own name it is not the recipient's, under the recipient's it does not verify.
    const foreign = list(other, 300, ["wss://evil.example"]);
    assert.equal(foreign.pubkey, otherKey);
    assert.deepEqual(plain(P.pickRelayList([old, foreign], recipientKey, NostrTools.verifyEvent)), ["wss://old.example"]);
    const forged = inRealm({ ...plain(foreign), pubkey: recipientKey });
    assert.deepEqual(plain(P.pickRelayList([old, forged], recipientKey, NostrTools.verifyEvent)), ["wss://old.example"]);
    assert.deepEqual(plain(P.pickRelayList([forged], recipientKey, NostrTools.verifyEvent)), []);
    assert.deepEqual(plain(P.pickRelayList([inRealm({ ...plain(newer), kind: 10051 })], recipientKey, NostrTools.verifyEvent)), []);
    assert.deepEqual(plain(P.pickRelayList("x", recipientKey, NostrTools.verifyEvent)), []);
});

test("templates and filters the rail sends", () => {
    const { P } = load();
    assert.deepEqual(plain(P.buildRelayListTemplate(["wss://a.example"], 5)), { kind: 10050, created_at: 5, tags: [["relay", "wss://a.example"]], content: "" });
    assert.deepEqual(plain(P.buildAuthenticationTemplate("wss://a.example", "c", 5)), { kind: 22242, created_at: 5, tags: [["relay", "wss://a.example"], ["challenge", "c"]], content: "" });
    assert.deepEqual(plain(P.giftWrapFilter(["ab"], 9)), { kinds: [1059], "#p": ["ab"], since: 9 });
    assert.deepEqual(plain(P.relayListFilter("ab")), { kinds: [10050], authors: ["ab"] });
    assert.deepEqual(plain(P.parseRelayMessage('["OK","x",true,""]')), ["OK", "x", true, ""]);
    for (const m of ["{}", "[]", "[1]", "not json", "x".repeat(2 * 65536 + 1), null]) assert.equal(P.parseRelayMessage(m), null, String(m).slice(0, 20));
});
