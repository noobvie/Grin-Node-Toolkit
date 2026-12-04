"use strict";
// The template grammar: closed vocabulary, every failure loud.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const template = require("../lib/template.js");
const { names: fragmentNames } = require("../lib/fragments.js");

const echo = (source, arg) => source + ":" + arg;
const run = (text) => template.render(template.parse(text, "t.html"), echo, "t.html");

test("a tag renders its value through its escape", () => {
    assert.equal(run('<a title="{{t.html "a<b"}}">'), '<a title="t:a&lt;b">');
    assert.equal(run('x = "{{res.js "./a\\"b"}}";'), 'x = "res:./a\\"b";');
    assert.equal(run("{{frag.raw \"<li>\"}}"), "frag:<li>");
});

test("a comment renders nothing, across lines", () => {
    assert.equal(run("a{{!-- one\n two {{t.html \"x\"}} --}}b"), "ab");
});

test("the argument is a JSON string literal", () => {
    assert.equal(run('{{dt.html "tab\\there – ü"}}'), "dt:tab\there – ü");
});

for (const [name, text, re] of [
    ["unknown source", '{{nope.html "x"}}', /unknown source 'nope'/],
    ["unknown escape", '{{t.shout "x"}}', /unknown escape 'shout'/],
    ["raw outside json/frag/server", '{{t.raw "x"}}', /raw is only for/],
    ["a stray {{", "a {{ b", /'\{\{' that is not a tag/],
    ["a malformed tag", "{{t.html x}}", /'\{\{' that is not a tag/],
    ["single quotes", "{{t.html 'x'}}", /'\{\{' that is not a tag/],
    ["an unterminated comment", "{{!-- never closed", /'\{\{' that is not a tag/],
]) {
    test("fails on " + name, () => assert.throws(() => run(text), re));
}

test("a value that resolves to nothing fails, naming the line", () => {
    assert.throws(() => template.render(template.parse("\n{{t.html \"x\"}}", "f.html"), () => undefined, "f.html"), /f\.html:2:/);
});

test("every template in src/ parses, and every fragment it names exists", () => {
    const src = path.resolve(__dirname, "../../src");
    const site = JSON.parse(fs.readFileSync(path.join(src, "site.json"), "utf8"));
    for (const rel of [...site.templates, "errors/_layout.html"]) {
        const parts = template.parse(fs.readFileSync(path.join(src, rel), "utf8"), rel);
        for (const p of parts) {
            if (typeof p !== "string" && p.source === "frag") {
                assert.ok(fragmentNames.includes(p.arg), rel + ":" + p.line + ": no fragment '" + p.arg + "'");
            }
        }
    }
});
