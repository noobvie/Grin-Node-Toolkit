"use strict";
// src/scripts/nostr_rail.js: the relay client and the inbound pipeline, loaded in
// node:vm with the wallet's own scripts, a clock the test moves and relays the
// test writes, so a back-off of ten minutes takes no time and nothing opens a
// socket. The three relays here behave as real ones do:
//
// - strfry (hoytech/strfry at 4cd3cf6, src/apps/relay/RelayIngester.cpp and
//   AuthSession.h): a subscription for gift wraps is refused with AUTH then
//   CLOSED until the connection has authenticated, with the same challenge each
//   time; one key per connection, a second answer is "already authenticated".
//   With its serviceUrl unset, the default, it refuses every answer, as
//   relay.nostr.net does (observed 2026-12-16);
// - rust-nostr's relay builder 0.44 with auth_dm: a subscription that names a
//   key which didn't authenticate is refused whole;
// - a relay that never asks.
//
// What the page does with the rail is golden's nostr phase.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC = path.resolve(__dirname, "../../src/scripts");
const GOLDEN = path.resolve(__dirname, "../../test/golden/fixtures");
const S1 = JSON.parse(fs.readFileSync(path.join(GOLDEN, "mainnet.json"), "utf8")).interop.s1_slatepack.ok;
const S2 = fs.readFileSync(path.join(GOLDEN, "interop", "mainnet_s2.slatepack"), "utf8").trim();
const RELAY = "wss://relay.one.invalid";
const OTHER = "wss://relay.two.invalid";
const MINUTE = 60 * 1000;

// The wallet's scripts in a realm of their own, on a clock that only moves when told.
function load() {
    const clock = { now: Date.UTC(2026, 11, 16), timers: new Map(), next: 1 };
    const context = {
        TextEncoder, TextDecoder, URL, crypto: globalThis.crypto, console,
        setTimeout: (f, ms) => { clock.timers.set(clock.next, { at: clock.now + ms, f }); return clock.next++; },
        clearTimeout: (id) => { clock.timers.delete(id); },
    };
    context.globalThis = context;
    context.self = context;
    vm.createContext(context);
    context.__now = () => clock.now;
    // The wallet classes the receive path names; the listener itself is the test's
    vm.runInContext(`Date.now = () => __now();
        class Interaction { constructor(index, keyPath, url, type, data, responder) { Object.assign(this, { keyPath, data, responder }); } static get NO_INDEX() { return null; } }
        class Api { static get FOREIGN_API_URL() { return "/v2/foreign"; } static get RECEIVE_TRANSACTION_METHOD() { return "receive_tx"; } }
        class JsonRpc { static get VERSION() { return "2.0"; } static get DEFAULT_ID() { return 1; } }`, context);
    for (const f of ["js-sha256-0.10.0.js", "bignumber.js-9.1.1.js", "common.js", "base58.js", "nostr-tools-2.26.1.js", "nostr_protocol.js", "nostr_rail.js"]) {
        vm.runInContext(fs.readFileSync(path.join(SRC, f), "utf8"), context, { filename: f });
    }
    const get = (name) => vm.runInContext(name, context);
    const NT = get("NostrTools"), P = get("NostrProtocol"), Rail = get("NostrRail"), json = get("JSON");
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
    return {
        NT, P, Rail, clock, settle,
        inRealm: (v) => json.parse(JSON.stringify(v)),
        // Run every timer due in the next ms, in order
        advance: async (ms) => {
            const end = clock.now + ms;
            await settle();
            for (;;) {
                const due = [...clock.timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                clock.timers.delete(due[0]);
                clock.now = Math.max(clock.now, due[1].at);
                due[1].f();
                await settle();
            }
            clock.now = end;
        },
    };
}

// A relay: how it answers is `kind`; every frame it got is in `frames`. It stops
// answering at 2,000, so a client that loops fails its test and doesn't hang it.
class FakeRelay {
    constructor(env, kind) { this.env = env; this.kind = kind; this.sockets = []; this.frames = []; this.events = []; this.challenges = 0; }
    get open() { return this.sockets.filter((s) => s.readyState === 1); }
    sent(type) { return this.frames.filter((f) => f[0] === type); }
    connect() {
        const socket = { readyState: 0, keys: [], subs: new Map(), challenge: "challenge " + this.challenges++ };
        socket.send = (text) => { const frame = JSON.parse(text); this.frames.push(frame); queueMicrotask(() => { if (socket.readyState === 1 && this.frames.length <= 2000) this.answer(socket, frame); }); };
        socket.close = () => { socket.readyState = 3; };
        this.sockets.push(socket);
        queueMicrotask(() => { if (socket.readyState === 0) { socket.readyState = 1; socket.onopen(); if (this.kind === "asks on connect") this.to(socket, ["AUTH", socket.challenge]); } });
        return socket;
    }
    to(socket, message) { if (socket.readyState === 1) socket.onmessage({ data: JSON.stringify(message) }); }
    drop(socket) { socket.readyState = 3; socket.onclose(); }
    allows(socket, event) { return this.kind === "open" || this.kind === "asks on connect" || event.tags.some((t) => t[0] === "p" && socket.keys.includes(t[1])); }
    matches(filter, event) { return filter.kinds.includes(event.kind) && (!filter["#p"] || event.tags.some((t) => t[0] === "p" && filter["#p"].includes(t[1]))) && (!filter.authors || filter.authors.includes(event.pubkey)); }
    add(event) { this.events.push(event); for (const s of this.open) for (const [id, f] of s.subs) if (this.matches(f, event) && this.allows(s, event)) this.to(s, ["EVENT", id, event]); }
    answer(socket, frame) {
        if (frame[0] === "REQ") {
            const [, id, filter] = frame;
            if (filter.kinds.includes(1059)) {
                if (this.kind === "closes") return this.to(socket, ["CLOSED", id, "error: shutting down"]);
                if (this.kind.startsWith("strfry") && socket.keys.length === 0) { this.to(socket, ["AUTH", socket.challenge]); return this.to(socket, ["CLOSED", id, "ERROR: auth-required: requested filter requires authentication"]); }
                if (this.kind === "rust-nostr") {
                    if (socket.keys.length === 0) { this.to(socket, ["AUTH", socket.challenge]); return this.to(socket, ["CLOSED", id, "auth-required: you must auth"]); }
                    if (!filter["#p"].every((k) => socket.keys.includes(k))) return this.to(socket, ["CLOSED", id, "error: you cannot request another user's gift wrap"]);
                }
            }
            socket.subs.set(id, filter);
            for (const e of this.events) if (this.matches(filter, e) && this.allows(socket, e)) this.to(socket, ["EVENT", id, e]);
            this.to(socket, ["EOSE", id]);
        } else if (frame[0] === "EVENT") {
            this.to(socket, ["OK", frame[1].id, true, ""]);
            this.add(frame[1]);
        } else if (frame[0] === "AUTH") {
            const event = frame[1];
            const good = this.env.NT.verifyEvent(this.env.inRealm(event)) && event.tags.some((t) => t[0] === "challenge" && t[1] === socket.challenge);
            if (this.kind === "strfry without serviceUrl") return this.to(socket, ["OK", event.id, false, "error: relay needs serviceUrl to be configured before AUTH can work"]);
            if (this.kind === "strfry" && socket.keys.length !== 0) return this.to(socket, ["OK", event.id, false, "error: already authenticated"]);
            if (good) socket.keys.push(event.pubkey);
            this.to(socket, ["OK", event.id, good, ""]);
        }
    }
}

// A running rail with so many wallets on the given relays ({url: kind}).
async function start(wallets, kinds) {
    const env = load();
    const relays = {};
    for (const url of Object.keys(kinds)) relays[url] = new FakeRelay(env, kinds[url]);
    const receives = [];
    let told = 0;
    const rail = new env.Rail({
        relays: Object.keys(kinds),
        createSocket: (url) => relays[url].connect(),
        triggerReceive: (keyPath, interaction) => { receives.push({ keyPath, slatepack: interaction.data.params[0], responder: interaction.responder }); },
        changed: () => { told++; },
    });
    // As at an unlock: every key is made first, then the rail connects
    const keys = [];
    for (let i = 0; i < wallets; i++) keys.push(rail.addIdentity("wallet " + i, env.NT.generateSecretKey()));
    await rail.start(env.Rail.NO_WALLETS);
    await env.settle();
    const person = () => { const secretKey = env.NT.generateSecretKey(); return { secretKey, publicKey: env.NT.getPublicKey(secretKey) }; };
    const wrap = (from, to, slatepack, createdAt) => {
        const template = env.P.buildRumorTemplate(slatepack, to);
        if (createdAt !== undefined) template.created_at = createdAt;
        return env.inRealm(env.NT.nip59.wrapEvent(template, from.secretKey, to));
    };
    return { ...env, rail, relays, relay: relays[RELAY], receives, keys, goblin: person(), person, wrap, told: () => told, seconds: () => Math.floor(env.clock.now / 1000) };
}

test("a relay that refuses our answer to its challenge is answered once per socket, and asked again later each time", async () => {
    const t = await start(1, { [RELAY]: "strfry without serviceUrl" });
    await t.advance(4000);
    assert.equal(t.relay.sent("AUTH").length, 1);
    assert.equal(t.relay.sent("REQ").length, 1, "the subscription is not sent again after a refused answer");
    await t.advance(60 * MINUTE);
    const sockets = t.relay.sockets.length;
    assert.ok(sockets >= 5 && sockets <= 15, `${sockets} attempts in an hour`);
    assert.equal(t.relay.sent("AUTH").length, sockets, "one answer per socket");
    assert.equal(t.relay.open.length, 1, "one socket open");
    assert.deepEqual([...t.rail.getDeliveringRelays()], []);
    t.rail.stop();
    const frames = t.relay.frames.length;
    await t.advance(60 * MINUTE);
    assert.equal(t.relay.frames.length, frames, "nothing after stop()");
    assert.equal(t.clock.timers.size, 0, "a timer outlives stop()");
});

test("a relay that sends one new challenge after another gets at most three answers on a socket", async () => {
    const t = await start(1, { [RELAY]: "open" });
    for (let i = 0; i < 100; i++) t.relay.to(t.relay.open[0], ["AUTH", "other challenge " + (i % 50)]);
    await t.advance(1000);
    assert.equal(t.relay.sent("AUTH").length, 3);
    t.rail.stop();
});

test("once the relay accepts the answer, the subscription is sent again, once, and not before", async () => {
    const t = await start(1, { [RELAY]: "strfry" });
    await t.advance(1000);
    assert.deepEqual(t.relay.frames.map((f) => f[0]), ["REQ", "AUTH", "REQ"]);
    assert.deepEqual([...t.rail.getDeliveringRelays()], [RELAY]);
    await t.advance(60 * MINUTE);
    assert.equal(t.relay.frames.length, 3, "nothing more is asked of a relay that serves");
    t.rail.stop();
    // A verdict that never comes: the subscription waits for the later attempt
    const silent = await start(1, { [RELAY]: "open" });
    const before = silent.relay.sent("REQ").length;
    silent.relay.answer = () => {};
    silent.relay.to(silent.relay.open[0], ["AUTH", "challenge"]);
    await silent.advance(1000);
    assert.equal(silent.relay.sent("AUTH").length, 1);
    assert.equal(silent.relay.sent("REQ").length, before);
    silent.rail.stop();
});

for (const kind of ["strfry", "rust-nostr", "asks on connect"]) {
    test(`every wallet receives on a relay that asks who reads (${kind}), each on a connection of its own`, async () => {
        const t = await start(3, { [RELAY]: kind });
        await t.advance(1000);
        assert.equal(t.relay.open.length, 3);
        assert.deepEqual([...t.rail.getDeliveringRelays()], [RELAY]);
        for (const key of t.keys) t.relay.add(t.wrap(t.goblin, key, S1));
        await t.advance(1000);
        assert.deepEqual(t.receives.map((r) => r.keyPath), ["wallet 0", "wallet 1", "wallet 2"]);
        // A wallet deleted takes its connection along, and the others keep reading
        t.rail.removeIdentity("wallet 0");
        await t.advance(1000);
        assert.equal(t.relay.open.length, 3, "the relay's first connection stays");
        t.rail.removeIdentity("wallet 1");
        await t.advance(1000);
        assert.equal(t.relay.open.length, 2);
        // A wallet added gets the empty one, on a new socket
        t.keys.push(t.rail.addIdentity("wallet 3", t.NT.generateSecretKey()));
        await t.advance(1000);
        assert.equal(t.relay.open.length, 2);
        t.receives.length = 0;
        for (const key of [t.keys[2], t.keys[3]]) t.relay.add(t.wrap(t.goblin, key, S1));
        await t.advance(1000);
        assert.deepEqual(t.receives.map((r) => r.keyPath), ["wallet 2", "wallet 3"]);
        t.rail.stop();
        assert.equal(t.relay.open.length, 0);
    });
}

test("a relay that never asks keeps one connection for every wallet; one that asks gets eight at most", async () => {
    const open = await start(20, { [RELAY]: "open" });
    await open.advance(1000);
    assert.equal(open.relay.sockets.length, 1);
    for (const key of open.keys) open.relay.add(open.wrap(open.goblin, key, S1));
    assert.equal(open.receives.length, 20);
    open.rail.stop();
    const asks = await start(20, { [RELAY]: "asks on connect" });
    await asks.advance(1000);
    assert.equal(asks.relay.open.length, 8);
    assert.equal(asks.relay.sockets.length, 8);
    for (const key of asks.keys) asks.relay.add(asks.wrap(asks.goblin, key, S1));
    assert.equal(asks.receives.length, 20, "the last connection reads for the wallets left over");
    asks.rail.stop();
    // strfry serves one wallet on the shared connection: the status doesn't call the relay in use
    const strfry = await start(9, { [RELAY]: "strfry" });
    await strfry.advance(1000);
    assert.equal(strfry.relay.open.length, 8);
    assert.deepEqual([...strfry.rail.getDeliveringRelays()], []);
    strfry.rail.stop();
});

test("a payment counts as accepted only where this wallet may read", async () => {
    const t = await start(1, { [RELAY]: "strfry without serviceUrl" });
    await t.advance(1000);
    const send = t.rail.startSend("wallet 0", t.goblin.publicKey, S1).pendingSend;
    await t.advance(1000);
    assert.equal(t.relay.sent("EVENT").length, 1, "the relay still gets it");
    assert.equal(send.isAccepted(), false);
    send.remove();
    // The kind-10050 list is public: there the relay's OK counts
    let published = null;
    t.rail.publishRelayLists().then(() => { published = true; }, () => { published = false; });
    await t.advance(1000);
    assert.equal(published, true);
    t.rail.stop();

    const two = await start(1, { [RELAY]: "strfry without serviceUrl", [OTHER]: "open" });
    await two.advance(1000);
    const other = two.rail.startSend("wallet 0", two.goblin.publicKey, S1);
    let relay = null;
    other.published.then((r) => { relay = r; });
    await two.advance(1000);
    assert.equal(relay, OTHER);
    assert.equal(other.pendingSend.isAccepted(), true);
    // The relay is repaired: at the next attempt it serves, and counts again
    two.relays[RELAY].kind = "strfry";
    two.relays[OTHER].kind = "closes";
    other.pendingSend.remove();
    two.relays[OTHER].drop(two.relays[OTHER].open[0]);
    await two.advance(20000);
    const again = two.rail.startSend("wallet 0", two.goblin.publicKey, S1);
    relay = null;
    again.published.then((r) => { relay = r; });
    await two.advance(1000);
    assert.equal(relay, RELAY);
    two.rail.stop();
});

test("a subscription the relay closes is asked for again with a growing delay, and the rail says when a relay delivers", async () => {
    const t = await start(1, { [RELAY]: "closes" });
    const t0 = t.clock.now;
    const at = [];
    const send = t.relay.answer.bind(t.relay);
    t.relay.answer = (socket, frame) => { if (frame[0] === "REQ") at.push((t.clock.now - t0) / 1000); send(socket, frame); };
    await t.advance(40 * 1000);
    assert.deepEqual(at.slice(0, 3), [5, 15, 35]);
    assert.deepEqual([...t.rail.getDeliveringRelays()], []);
    const told = t.told();
    t.relay.kind = "open";
    t.relay.events.push(t.wrap(t.goblin, t.keys[0], S1));
    await t.advance(40 * 1000);
    assert.equal(t.receives.length, 1, "the payment waiting there is received");
    assert.deepEqual([...t.rail.getDeliveringRelays()], [RELAY]);
    assert.equal(t.told(), told + 1);
    assert.equal(t.relay.sockets.length, 1);
    t.rail.stop();
});

test("a relay that takes a socket and closes it at once is not asked every second", async () => {
    const t = await start(1, { [RELAY]: "open" });
    const answer = t.relay.answer;
    t.relay.answer = (socket) => { if (socket.readyState === 1) t.relay.drop(socket); };
    t.relay.drop(t.relay.open[0]);
    await t.advance(60 * MINUTE);
    assert.ok(t.relay.sockets.length <= 70, `${t.relay.sockets.length} sockets in an hour`);
    t.relay.answer = answer;
    await t.advance(2 * MINUTE);
    const sockets = t.relay.sockets.length;
    t.relay.drop(t.relay.open[0]);
    await t.advance(1000);
    assert.equal(t.relay.sockets.length, sockets + 1, "after a socket that lasted, the first second again");
    t.rail.stop();
});

test("no forged copy of a wrap keeps the real one out", async () => {
    const t = await start(1, { [RELAY]: "open" });
    const stranger = t.person();
    const copies = {
        "another content": (w) => ({ ...w, content: "x" }),
        "a content over the cap": (w) => ({ ...w, content: "x".repeat(70000) }),
        "another recipient": (w) => ({ ...w, tags: [["p", stranger.publicKey]] }),
        "another signature": (w) => ({ ...w, sig: "00".repeat(64) }),
        "no signature": (w) => ({ ...w, sig: undefined }),
        "the signature and more": (w) => ({ ...w, sig: w.sig + "00" }),
        "another time": (w) => ({ ...w, created_at: w.created_at - 1 }),
        "another author": (w) => ({ ...w, pubkey: stranger.publicKey }),
    };
    for (const name of Object.keys(copies)) {
        const real = t.wrap(t.goblin, t.keys[0], S1);
        const before = t.receives.length;
        for (let i = 0; i < 2; i++) assert.match(t.rail.handleWrap(t.inRealm(copies[name](real))), /^drop: /, name);
        assert.equal(t.receives.length, before, name);
        assert.equal(t.rail.handleWrap(t.inRealm(real)), "receive", name);
        assert.equal(t.rail.handleWrap(t.inRealm(real)), "drop: seen", name);
        assert.equal(t.receives.length, before + 1, name);
    }
    t.rail.stop();
});

test("the reply a send waits for is taken whatever the clock says; nothing else is", async () => {
    for (const skew of [11 * 60, -25 * 60 * 60]) {
        const t = await start(1, { [RELAY]: "open" });
        const id = t.P.readSlatepack(S2).id;
        const delivered = [];
        const created = t.seconds() + skew;
        const mallory = t.person();
        assert.equal(t.rail.handleWrap(t.wrap(t.goblin, t.keys[0], S2, created)), "drop: age", "no send is open");
        const send = t.rail.registerPendingSend("wallet 0", id, t.goblin.publicKey);
        send.bind((s) => delivered.push(s));
        assert.equal(t.rail.handleWrap(t.wrap(mallory, t.keys[0], S2, created)), "drop: age", "another key's reply");
        assert.equal(t.rail.handleWrap(t.wrap(t.goblin, t.keys[0], S1, created)), "drop: age", "a payment, with the same slate ID");
        assert.deepEqual(delivered, []);
        assert.equal(t.rail.handleWrap(t.wrap(t.goblin, t.keys[0], S2, created)), "reply");
        assert.equal(t.rail.handleWrap(t.wrap(t.goblin, t.keys[0], S2, created)), "drop: consumed");
        assert.deepEqual(delivered, [S2]);
        send.remove();
        assert.equal(t.rail.handleWrap(t.wrap(t.goblin, t.keys[0], S2, created)), "drop: age");
        // Another send, with another slate ID
        t.rail.registerPendingSend("wallet 0", "ab".repeat(16), t.goblin.publicKey);
        assert.equal(t.rail.handleWrap(t.wrap(t.goblin, t.keys[0], S2, created)), "drop: age");
        assert.equal(t.receives.length, 0);
        t.rail.stop();
    }
});

test("a flood of well-made junk delays a waiting send's reply, and doesn't lose it", async () => {
    const t = await start(2, { [RELAY]: "open" });
    const junk = (key) => { const w = { kind: 1059, created_at: t.seconds(), tags: [["p", key]], content: "x" }; return t.inRealm(t.NT.finalizeEvent(t.inRealm(w), t.NT.generateSecretKey())); };
    const spend = () => { for (let i = 0; i < t.Rail.UNWRAP_BUDGET; i++) assert.equal(t.rail.handleWrap(junk(t.keys[1])), "drop: unwrap"); };
    const id = t.P.readSlatepack(S2).id;
    spend();
    // Nobody waits: over the budget is dropped, unmarked
    const early = t.wrap(t.goblin, t.keys[0], S1);
    assert.equal(t.rail.handleWrap(early), "drop: budget");
    const delivered = [];
    const send = t.rail.registerPendingSend("wallet 0", id, t.goblin.publicKey);
    send.bind((s) => delivered.push(s));
    assert.equal(t.rail.handleWrap(junk(t.keys[1])), "drop: budget", "to a wallet that waits for nothing");
    for (let i = 0; i < 10; i++) assert.equal(t.rail.handleWrap(junk(t.keys[0])), "deferred");
    const reply = t.wrap(t.goblin, t.keys[0], S2);
    assert.equal(t.rail.handleWrap(t.inRealm({ ...reply, content: "x" })), "drop: budget", "its stated ID shows it's forged");
    assert.equal(t.rail.handleWrap(reply), "deferred");
    assert.equal(t.rail.handleWrap(t.inRealm(reply)), "deferred", "the same wrap from another relay");
    assert.deepEqual(delivered, []);
    await t.advance(4000);
    assert.deepEqual(delivered, [S2], "once");
    await t.advance(MINUTE);
    assert.deepEqual(delivered, [S2]);
    assert.equal(t.rail.handleWrap(t.inRealm(reply)), "drop: seen");
    assert.equal(t.rail.handleWrap(early), "receive", "the payment dropped over the budget is still read when it comes again");
    send.remove();
    // What is kept is bounded, and goes when the send ends or the rail stops
    await t.advance(2 * MINUTE);
    spend();
    const second = t.rail.registerPendingSend("wallet 0", id, t.goblin.publicKey);
    for (let i = 0; i < t.Rail.MAXIMUM_DEFERRED_WRAPS; i++) assert.equal(t.rail.handleWrap(junk(t.keys[0])), "deferred");
    assert.equal(t.rail.handleWrap(junk(t.keys[0])), "drop: budget");
    const unwraps = t.rail.statistics.unwraps;
    second.remove();
    await t.advance(5000);
    assert.equal(t.rail.statistics.unwraps, unwraps, "nothing is opened for a send that ended");
    assert.equal(t.rail.deferredWraps.size, 0);
    await t.advance(2 * MINUTE);
    spend();
    t.rail.registerPendingSend("wallet 0", id, t.goblin.publicKey);
    assert.equal(t.rail.handleWrap(junk(t.keys[0])), "deferred");
    t.rail.stop();
    assert.equal(t.rail.deferredWraps.size, 0);
    assert.equal(t.clock.timers.size, 0);
});

test("what is remembered of wraps is bounded, and a forgotten reply is not delivered twice", async () => {
    const t = await start(1, { [RELAY]: "open" });
    Object.defineProperty(t.Rail, "MAXIMUM_SEEN_WRAPS", { value: 3 });
    Object.defineProperty(t.Rail, "MAXIMUM_FORGED_WRAPS", { value: 3 });
    const stranger = t.person();
    // Wraps for nobody here are not remembered at all
    for (let i = 0; i < 50; i++) assert.equal(t.rail.handleWrap(t.inRealm({ kind: 1059, id: i.toString(16).padStart(64, "0"), pubkey: stranger.publicKey, created_at: 1, content: "x", tags: [["p", stranger.publicKey]], sig: "00" })), "drop: recipient");
    assert.equal(t.rail.seenWraps.size, 0);
    const delivered = [];
    const send = t.rail.registerPendingSend("wallet 0", t.P.readSlatepack(S2).id, t.goblin.publicKey);
    send.bind((s) => delivered.push(s));
    const reply = t.wrap(t.goblin, t.keys[0], S2);
    assert.equal(t.rail.handleWrap(reply), "reply");
    for (let i = 0; i < 5; i++) {
        t.rail.handleWrap(t.wrap(stranger, t.keys[0], S2));
        t.rail.handleWrap(t.inRealm({ ...reply, id: "ab".repeat(32), content: "x" + i }));
    }
    assert.equal(t.rail.seenWraps.size, 3);
    assert.equal(t.rail.forgedWraps.size, 3);
    assert.equal(t.rail.handleWrap(t.inRealm(reply)), "drop: consumed", "forgotten, opened again, refused by the send");
    assert.deepEqual(delivered, [S2]);
    t.rail.stop();
});

// A payment comes in; the wallet's listener answers it. Resolves true when the
// payment is recorded: the listener does that once the responder resolves.
async function answerPayment(t) {
    assert.equal(t.rail.handleWrap(t.wrap(t.goblin, t.keys[0], S1)), "receive");
    const responder = t.receives.at(-1).responder;
    let recorded = null;
    responder.respondWithData(null, t.inRealm({ result: { Ok: S2 } })).then(() => { recorded = true; }, () => { recorded = false; });
    await t.advance(1000);
    return { recorded: () => recorded };
}

test("a payment is recorded when any relay took our reply, also one that won't let us read", async () => {
    for (const kind of ["strfry without serviceUrl", "closes", "open"]) {
        const t = await start(1, { [RELAY]: kind });
        await t.advance(1000);
        const answer = await answerPayment(t);
        assert.equal(t.relay.events.filter((e) => e.kind === 1059).length, 1, kind + ": the payer can read the reply");
        assert.equal(answer.recorded(), true, kind);
        t.rail.stop();
    }
});

test("no record when every relay refused our reply or said nothing, and no 'accepted' for a payment", async () => {
    for (const verdict of ["refuses", "says nothing"]) {
        const t = await start(1, { [RELAY]: "open" });
        const answer = t.relay.answer.bind(t.relay);
        t.relay.answer = (socket, frame) => { if (frame[0] !== "EVENT") answer(socket, frame); else if (verdict === "refuses") t.relay.to(socket, ["OK", frame[1].id, false, "blocked: no"]); };
        const received = await answerPayment(t);
        const send = t.rail.startSend("wallet 0", t.goblin.publicKey, S1).pendingSend;
        await t.advance(MINUTE);
        assert.equal(received.recorded(), false, verdict);
        assert.equal(send.isAccepted(), false, verdict);
        t.rail.stop();
    }
});

test("a relay that refused once and serves now counts again", async () => {
    const t = await start(1, { [RELAY]: "strfry without serviceUrl" });
    await t.advance(1000);
    t.relay.kind = "open";
    t.relay.drop(t.relay.open[0]);
    await t.advance(MINUTE);
    const send = t.rail.startSend("wallet 0", t.goblin.publicKey, S1).pendingSend;
    await t.advance(1000);
    assert.equal(send.isAccepted(), true);
    assert.deepEqual([...t.rail.getDeliveringRelays()], [RELAY]);
    t.rail.stop();
});

test("one relay's made-up wraps spend nothing of another's budget", async () => {
    const t = await start(1, { [RELAY]: "open", [OTHER]: "open" });
    let n = 0;
    const forged = () => t.inRealm({ kind: 1059, id: (++n).toString(16).padStart(64, "0"), pubkey: t.goblin.publicKey, created_at: t.seconds(), content: "x" + n, tags: [["p", t.keys[0]]], sig: "00".repeat(64) });
    const fill = (count) => { for (let i = 0; i < count; i++) t.relay.add(forged()); };
    fill(t.Rail.UNWRAP_BUDGET + 10);
    t.relays[OTHER].add(t.wrap(t.goblin, t.keys[0], S1));
    assert.equal(t.receives.length, 1, "the other relay's payment is received");
    const delivered = [];
    const send = t.rail.registerPendingSend("wallet 0", t.P.readSlatepack(S2).id, t.goblin.publicKey);
    send.bind((s) => delivered.push(s));
    fill(t.Rail.MAXIMUM_DEFERRED_WRAPS + 10);
    t.relays[OTHER].add(t.wrap(t.goblin, t.keys[0], S2));
    assert.deepEqual(delivered, [S2], "and its reply");
    t.rail.stop();
});

test("an armour longer than a payment's is never decoded", async () => {
    const t = await start(1, { [RELAY]: "open" });
    assert.ok(S1.length < 2000 && S2.length < 2000 && t.Rail.MAXIMUM_INBOUND_ARMOR_LENGTH >= 2 * Math.max(S1.length, S2.length));
    const decoded = [];
    const read = t.P.readSlatepack;
    t.P.readSlatepack = (s) => { if (typeof s === "string") decoded.push(s.length); return read.call(t.P, s); };
    const long = "BEGINSLATEPACK. " + "2".repeat(28000) + ". ENDSLATEPACK.";
    t.rail.registerPendingSend("wallet 0", "ab".repeat(16), t.goblin.publicKey);
    assert.equal(t.rail.handleWrap(t.wrap(t.goblin, t.keys[0], long)), "drop: slatepack");
    assert.equal(t.rail.handleWrap(t.wrap(t.goblin, t.keys[0], long, t.seconds() - 30 * 60 * 60)), "drop: age");
    assert.deepEqual(decoded, []);
    t.rail.stop();
});

test("senders of earlier hours are forgotten", async () => {
    const t = await start(1, { [RELAY]: "open" });
    for (let i = 0; i < 1000; i++) assert.equal(t.rail.allowSender("sender " + i, t.clock.now), true);
    assert.equal(t.rail.senderTimes.size, 1000);
    await t.advance(61 * MINUTE);
    assert.equal(t.rail.allowSender("another", t.clock.now), true);
    assert.equal(t.rail.senderTimes.size, 1);
    t.rail.stop();
});
