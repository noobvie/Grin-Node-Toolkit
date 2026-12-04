"use strict";
// php_compat.js against values recorded from PHP 8.4 (vectors/, recorded once
// from the PHP backend this build replaced).
const test = require("node:test");
const assert = require("node:assert/strict");
const php = require("../lib/php_compat.js");
const esc = require("./vectors/escapes.json");
const tables = require("./vectors/php_json_tables.json");

test("string escapes match PHP", () => {
    for (const v of esc.strings) {
        assert.equal(php.encodeString(v.in), v.encodeString, "encodeString " + JSON.stringify(v.in));
        assert.equal(php.escapeString(v.in), v.escapeString, "escapeString " + JSON.stringify(v.in));
        assert.equal(php.escapeData([v.in]), v.escapeData, "escapeData " + JSON.stringify(v.in));
        assert.equal(php.phpJson(v.in), v.json, "json " + JSON.stringify(v.in));
        assert.equal(php.rawurlencode(v.in), v.rawurlencode, "rawurlencode " + JSON.stringify(v.in));
    }
});

test("json_encode of values matches PHP", () => {
    for (const v of esc.values) {
        assert.equal(php.phpJson(v.in), v.json, "json " + JSON.stringify(v.in));
        assert.equal(php.escapeData(v.in), v.escapeData, "escapeData " + JSON.stringify(v.in));
    }
});

test("json_encode of the resource and attribution tables matches PHP", () => {
    assert.equal(php.phpJson(tables.files.in), tables.files.php);
    assert.equal(php.phpJson(tables.attributions.in), tables.attributions.php);
});

test("vsprintf matches PHP for %% and %N$s", () => {
    for (const v of esc.vsprintf) assert.equal(php.vsprintf(v.format, v.args), v.out, v.format);
});

test("vsprintf throws where PHP throws, and on every specifier it does not reproduce", () => {
    for (const v of esc.vsprintf_edge) {
        // %s and %d succeed in PHP; the templates never use them, so they are
        // outside the closed set and must throw rather than be guessed at.
        assert.throws(() => php.vsprintf(v.format, v.args), undefined, v.format);
    }
});

test("integer number translation is the plain decimal in every catalog", () => {
    for (const v of esc.number_translation) {
        if (v.n === "") assert.equal(v.out, "");
        else assert.equal(String(v.n), v.out, v.lang + " " + v.n);
    }
});

test("sprintf('%.0F') matches PHP", () => {
    for (const v of esc.sprintf_0F) assert.equal(php.sprintf0F(v.in), v.out, JSON.stringify(v.in));
});
