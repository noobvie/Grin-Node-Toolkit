"use strict";
// Content-derived versions and hashes (lib/resources.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Resources } = require("../lib/resources.js");

function tree(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accio-res-"));
    for (const [rel, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), body);
    }
    return dir;
}
const TABLE = {
    "./": { versioned: false, cache: true, sri: false },
    "./a.js": { versioned: true, cache: true, sri: true },
    "./t.css": { versioned: true, cache: true, sri: false },
    "./fixed.html": { versioned: false, cache: false, sri: false },
};
const make = (dir, opts = {}) => new Resources(dir, TABLE, Object.assign({ templates: ["t.css"], standalone: false, treeKey: "k1" }, opts));

test("a plain file's version and hash follow its bytes", (t) => {
    const d1 = tree({ "a.js": "one", "t.css": "", "fixed.html": "" });
    const d2 = tree({ "a.js": "two", "t.css": "", "fixed.html": "" });
    t.after(() => { fs.rmSync(d1, { recursive: true }); fs.rmSync(d2, { recursive: true }); });
    const r1 = make(d1), r2 = make(d2);
    assert.ok(Number.isSafeInteger(r1.version("./a.js")) && r1.version("./a.js") > 0);
    assert.notEqual(r1.version("./a.js"), r2.version("./a.js"));
    assert.notEqual(r1.integrity("./a.js"), r2.integrity("./a.js"));
    assert.match(r1.resource("./a.js"), /^\.\/a\.js\?[0-9]+$/);
    assert.match(r1.integrity("./a.js"), /^sha512-[A-Za-z0-9+/]{86}==$/);
    // toFixed() is how scripts/service_worker.js compares a version with the URL.
    assert.equal(r1.version("./a.js").toFixed(), r1.resource("./a.js").split("?")[1]);
});

test("a template's version follows the tree key, not its own bytes", (t) => {
    const d = tree({ "a.js": "x", "t.css": "", "fixed.html": "" });
    t.after(() => fs.rmSync(d, { recursive: true }));
    assert.notEqual(make(d, { treeKey: "k1" }).version("./t.css"), make(d, { treeKey: "k2" }).version("./t.css"));
    assert.equal(make(d).integrity("./t.css"), "");
});

test("unversioned entries print no ?version; standalone prints none at all", (t) => {
    const d = tree({ "a.js": "x", "t.css": "", "fixed.html": "" });
    t.after(() => fs.rmSync(d, { recursive: true }));
    assert.equal(make(d).resource("./fixed.html"), "./fixed.html");
    const sa = make(d, { standalone: true });
    assert.equal(sa.resource("./a.js"), "./a.js");
    assert.equal(sa.integrity("./a.js"), "");
    assert.deepEqual(sa.table()["./a.js"], { Version: 0, Cache: true, Minified: false, Checksum: null });
});

test("the table refuses what cannot work", (t) => {
    const d = tree({ "a.js": "x", "t.css": "", "fixed.html": "" });
    t.after(() => fs.rmSync(d, { recursive: true }));
    const bad = (files, re) => assert.throws(() => new Resources(d, files, { templates: ["t.css"], standalone: false, treeKey: "k" }), re);
    bad({ "./t.css": { versioned: true, cache: true, sri: true } }, /a template cannot have sri/);
    bad({ "./missing.js": { versioned: true, cache: true, sri: false } }, /no such file/);
    bad({ "./a.js": { version: 3, cache: true, sri: false } }, /exactly versioned, cache, sri/);
    bad({ "./": { versioned: true, cache: true, sri: false } }, /cannot be versioned/);
});
