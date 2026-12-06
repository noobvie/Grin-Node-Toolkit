"use strict";
// Consensus.GRIN_WALLET_TYPE is stored data, not a menu index: every IndexedDB
// wallet and transaction record carries it, the wallet loader selects records by
// [getWalletType(), network], and the settings select's only <option> submits it.
// A different value would hide every wallet a browser already holds. It must be 1.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SRC = path.resolve(__dirname, "../../src");

// Load consensus.js as a web worker would see it, so its top level does not run
// Consensus.initialize() (which reads the page's network settings).
function loadConsensus() {
    class WorkerGlobalScope {}
    const context = { WorkerGlobalScope };
    context.self = new WorkerGlobalScope();
    context.globalThis = context;
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(SRC, "scripts/consensus.js"), "utf8"), context);
    return context.Consensus;
}

test("GRIN_WALLET_TYPE is 1 and getWalletType() returns it", () => {
    const Consensus = loadConsensus();
    assert.equal(Consensus.GRIN_WALLET_TYPE, 1);
    assert.equal(Consensus.getWalletType(), 1);
});

test("the settings wallet-type select offers only value 1", () => {
    const html = fs.readFileSync(path.join(SRC, "index.html"), "utf8");
    const select = html.match(/<select data-private class="walletType">([\s\S]*?)<\/select>/);
    assert.ok(select, "wallet-type <select> not found in index.html");
    const values = [...select[1].matchAll(/<option\b[^>]*\bvalue="([^"]*)"/g)].map((m) => m[1]);
    assert.deepEqual(values, ["1"]);
});
