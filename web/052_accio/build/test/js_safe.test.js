"use strict";
// The js escape is PHP's escapeString (a backslash before " and \ only), so a
// value with a raw line break, U+2028 / U+2029 or "</" would break out of the
// JS string or the inline <script> it is printed into, and "<!--" or "<script"
// can stop that <script> from closing where it should. The build refuses such a
// value wherever the js escape can print it, naming where it came from; the
// JSON tables (phpJson) escape the "<" of the last two instead.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const template = require("../lib/template.js");
const i18n = require("../lib/i18n.js");

const SRC = path.resolve(__dirname, "../../src");
const UNSAFE = ["a\nb", "a\rb", "a b", "a b", "x</script>", "x</SCRIPT>", "</", "x<!--y", "<script", "a<ScRiPt b", "<!--<script"];

test("assertJsSafe refuses each unsafe character and names the source", () => {
    for (const v of UNSAFE) assert.throws(() => template.assertJsSafe(v, "here"), /^Error: here: /, JSON.stringify(v));
    for (const v of ["a/b<c", "back\\nslash", "<b>bold</b".replace("</", "<"), "%1$s – ©"]) assert.equal(template.assertJsSafe(v, "here"), v);
});

test("phpJson escapes the < of <!-- and <script, and nothing else changes", () => {
    const php = require("../lib/php_compat.js");
    const v = { a: "<!--<script>x</script>", b: "<ScRiPt", c: "a<b <c!-- <!-" };
    const out = php.phpJson(v);
    assert.ok(!/<!--|<script/i.test(out), out);
    assert.deepEqual(JSON.parse(out), v);
    assert.equal(php.phpJson({ c: "a<b <c!-- <!-" }), '{"c":"a<b <c!-- <!-"}');
});

test("a js tag refuses an unsafe value, with the file and line", () => {
    const parts = template.parse('var s = "{{const.js "C"}}";\n', "f.js");
    assert.throws(() => template.render(parts, () => "</script><script>alert(1)", "f.js"), /f\.js:1: \{\{const\.js "C"\}\}: js escape: "<\/" cannot be printed/);
    assert.equal(template.render(parts, () => 'say "hi"', "f.js"), 'var s = "say \\"hi\\"";\n');
});

test("a catalog string or key that cannot be printed in JS fails the load, naming language and key", (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "accio-jssafe-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const write = (id, c) => fs.writeFileSync(path.join(tmp, "i18n", id + ".json"), JSON.stringify(c));
    fs.mkdirSync(path.join(tmp, "i18n"));
    write("en-US", { Constants: { Language: "English" }, Text: {} });
    write("xx-XX", { Constants: { Language: "Test" }, Text: { "Key one": "line break" } });
    assert.throws(() => i18n.load(tmp), /xx-XX "Text" "Key one": U\+2028/);
    write("xx-XX", { Constants: { Language: "Test" }, Text: { "Key </two>": "fine" } });
    assert.throws(() => i18n.load(tmp), /xx-XX "Text" key "Key <\/two>": "<\/"/);
    write("xx-XX", { Constants: { Language: "Te\nst" }, Text: {} });
    assert.throws(() => i18n.load(tmp), /xx-XX "Constants" "Language": U\+000A/);
    write("xx-XX", { Constants: { Language: "Test" }, Text: { "Key one": "fine" } });
    assert.equal(i18n.load(tmp).order.length, 2);
});

test("a site.json constant that cannot be printed in JS is refused, by name", () => {
    assert.throws(() => template.assertConstantsJsSafe({ A: "ok", B: "a\r\nb", N: 5 }), /site\.json constants\.B: U\+000D/);
    template.assertConstantsJsSafe({ A: "ok", N: 5, L: ["x"] });
});

test("the shipped catalogs and constants pass", () => {
    assert.ok(i18n.load(SRC).order.length >= 6);
    template.assertConstantsJsSafe(JSON.parse(fs.readFileSync(path.join(SRC, "site.json"), "utf8")).constants);
});
