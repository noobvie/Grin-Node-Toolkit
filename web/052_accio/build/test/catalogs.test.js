"use strict";
// A key missing from a catalog is not an error anywhere: the page silently shows
// the English text. So every string the page and its scripts ask for must be in
// every translated catalog, with the same placeholders. en-US is the source
// language: a key is its own English text.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const SRC = path.resolve(__dirname, "../../src");
const files = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(path.join(d, e.name)) : [path.join(d, e.name)]);
const unescape = (s) => s.replace(/\\(.)/g, "$1");
const placeholders = (s) => (s.match(/%\d\$[a-z]/g) || []).sort().join(" ");
const CATALOGS = fs.readdirSync(path.join(SRC, "i18n")).filter((f) => f.endsWith(".json") && f !== "en-US.json");
const text = (f) => JSON.parse(fs.readFileSync(path.join(SRC, "i18n", f), "utf8")).Text;

const used = new Map();
for (const f of [path.join(SRC, "index.html"), ...files(path.join(SRC, "errors")), ...files(path.join(SRC, "scripts")).filter((f) => f.endsWith(".js"))]) {
    const t = fs.readFileSync(f, "utf8");
    for (const m of [...t.matchAll(/\{\{d?t\.\w+ "((?:[^"\\]|\\.)*)"/g), ...t.matchAll(/get(?:Default)?Translation\('((?:[^'\\]|\\.)*)'/g)]) used.set(unescape(m[1]), path.relative(SRC, f));
}

test("the strings in use are found", () => {
    assert.ok(used.size > 500, "only " + used.size);
    assert.ok(CATALOGS.length >= 5, CATALOGS.join());
});

for (const f of CATALOGS) {
    test(f + " has every string in use", () => {
        const have = text(f);
        assert.deepEqual([...used].filter(([k]) => !(k in have)).map(([k, where]) => where + ": " + k), []);
    });
    test(f + " keeps the placeholders of every string", () => {
        assert.deepEqual(Object.entries(text(f)).filter(([k, v]) => placeholders(k) !== placeholders(v)).map(([k]) => k), []);
    });
}
