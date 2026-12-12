"use strict";
// Wallets.saveWallet writes a wallet's WHOLE record from memory, every save
// (sync saves included), at two object literals: one for a wallet that has no
// order yet (the create path) and one for every later save. A field missing
// from either literal is dropped from the record at the next save through it,
// silently. The encryption version and the 25th word's IV are such fields:
// drop one and a migrated record goes back to a shape that no longer opens
// ('Invalid wallet.', and unlock opens every wallet, so the whole profile
// locks). This pins both literals to the same field set, holding those two,
// and the loader (getWalletFromResult) to reading both.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const FILE = path.resolve(__dirname, "../../src/scripts/wallets.js");
const SRC = fs.readFileSync(FILE, "utf8");
const NEW_FIELDS = ["DATABASE_BIP39_SALT_INITIALIZATION_VECTOR_NAME", "DATABASE_ENCRYPTION_VERSION_NAME"];

// The body of the method `name(…) {` up to the next line that closes a class
// member (two tabs and "}").
function method(name) {
    const start = SRC.search(new RegExp("^\\t\\t(?:static )?" + name + "\\([^)]*\\) \\{$", "m"));
    assert.ok(start >= 0, `${name} not found in wallets.js`);
    const end = SRC.indexOf("\n\t\t}\n", start);
    assert.ok(end > start, `${name}: no end`);
    return SRC.slice(start, end);
}

// The object literals passed to Database.saveResult(Wallets.OBJECT_STORE_NAME, {…}).
function literals(body) {
    const out = [];
    const re = /Database\.saveResult\(Wallets\.OBJECT_STORE_NAME, \{/g;
    let m;
    while ((m = re.exec(body)) !== null) {
        let depth = 1, i = m.index + m[0].length;
        for (; i < body.length && depth > 0; ++i) {
            if (body[i] === "{") ++depth;
            else if (body[i] === "}") --depth;
        }
        out.push(body.slice(m.index + m[0].length, i - 1));
    }
    return out;
}

// The record fields a literal writes: its [Database.toKeyPath(Wallets.X)] keys.
function fieldsOf(literal) {
    return [...literal.matchAll(/^\t+\[Database\.toKeyPath\(Wallets\.(DATABASE_[A-Z0-9_]+_NAME)\)\]:/gm)].map((m) => m[1]);
}

test("saveWallet has exactly two record literals", () => {
    assert.equal(literals(method("saveWallet")).length, 2);
});

test("both saveWallet literals write the same fields, the encryption version and word IV among them", () => {
    const [create, later] = literals(method("saveWallet")).map(fieldsOf);
    assert.ok(create.length > 20, `create-path literal: only ${create.length} fields found`);
    assert.deepEqual([...create].sort(), [...later].sort());
    assert.equal(new Set(create).size, create.length, "a field written twice");
    for (const f of NEW_FIELDS) assert.ok(create.includes(f), `${f} missing from the saveWallet literals`);
});

test("each new field takes its value from newValues first, else the wallet's getter", () => {
    for (const lit of literals(method("saveWallet"))) {
        assert.match(lit, /\[Database\.toKeyPath\(Wallets\.DATABASE_BIP39_SALT_INITIALIZATION_VECTOR_NAME\)\]: \(Wallets\.NEW_BIP39_SALT_INITIALIZATION_VECTOR_VALUE in newValues === true\) \? newValues\[Wallets\.NEW_BIP39_SALT_INITIALIZATION_VECTOR_VALUE\] : wallet\.getBip39SaltInitializationVector\(\)/);
        assert.match(lit, /\[Database\.toKeyPath\(Wallets\.DATABASE_ENCRYPTION_VERSION_NAME\)\]: \(Wallets\.NEW_ENCRYPTION_VERSION_VALUE in newValues === true\) \? newValues\[Wallets\.NEW_ENCRYPTION_VERSION_VALUE\] : wallet\.getEncryptionVersion\(\)/);
    }
});

test("getWalletFromResult reads both new fields, absent → none / version 1", () => {
    const body = method("getWalletFromResult");
    assert.match(body, /\(Database\.toKeyPath\(Wallets\.DATABASE_BIP39_SALT_INITIALIZATION_VECTOR_NAME\) in result === true\) \? result\[Database\.toKeyPath\(Wallets\.DATABASE_BIP39_SALT_INITIALIZATION_VECTOR_NAME\)\] : Wallet\.NO_BIP39_SALT_INITIALIZATION_VECTOR/);
    assert.match(body, /\(Database\.toKeyPath\(Wallets\.DATABASE_ENCRYPTION_VERSION_NAME\) in result === true\) \? result\[Database\.toKeyPath\(Wallets\.DATABASE_ENCRYPTION_VERSION_NAME\)\] : Wallet\.SHARED_INITIALIZATION_VECTOR_ENCRYPTION_VERSION/);
});
