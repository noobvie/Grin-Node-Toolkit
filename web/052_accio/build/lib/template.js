"use strict";
// The {{source.escape "arg"}} template grammar (design: script052 § Build).
//
//   {{t.html "About"}}             a tag: a source, the escape for where it lands, and one
//                                  argument written as a JSON string literal
//   {{!-- anything, any lines --}} a comment: renders nothing
//
// The vocabulary is closed. An unknown source or escape, a malformed tag, or a
// "{{" that is not a tag fails the build: a template can never silently print
// its own markup.
const php = require("./php_compat.js");

const SOURCES = new Set(["t", "dt", "res", "sri", "const", "lang", "server", "json", "frag", "page"]);

// Every tag names its own output escape. `raw` is the only unescaped form, and
// only sources whose values are already safe for their context may use it:
// json (PHP's JSON), frag (each fragment escapes its own parts) and server
// (validated at input, see build.js).
const ESCAPES = {
    html: php.encodeString,
    js: (v) => php.escapeString(assertJsSafe(v, "js escape")),
    data: php.escapeData,
    raw: (v) => String(v),
};
const RAW_OK = new Set(["json", "frag", "server"]);

// What the js escape cannot make safe. It is PHP's escapeString, a backslash
// before " and \ only, so a raw line break, U+2028 / U+2029 (line terminators
// to older JS engines) or "</" (which ends an inline <script>) would break out of
// the JS string it lands in. "<!--" and "<script" (any case) are refused too:
// inside an inline <script>, "<!--<script" puts the HTML tokenizer in its
// double-escaped state, where the real "</script>" no longer closes the element.
// Such a value is refused, never escaped: every js tag value here, the
// fragments' strings, and at load every catalog string (i18n.js) and site.json
// constant (assertConstantsJsSafe), since any of those can reach a js escape.
const JS_UNSAFE = /[\n\r\u2028\u2029]|<\/|<!--|<script/i;
function assertJsSafe(value, where) {
    const s = String(value);
    const m = JS_UNSAFE.exec(s);
    if (m) {
        const what = m[0][0] === "<" ? JSON.stringify(m[0]) : "U+" + m[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0");
        throw new Error(where + ": " + what + " cannot be printed inside a JS string");
    }
    return s;
}

function assertConstantsJsSafe(constants) {
    for (const [k, v] of Object.entries(constants)) if (typeof v === "string") assertJsSafe(v, "site.json constants." + k);
}

const TAG = /\{\{(?:!--([\s\S]*?)--\}\}|([a-z]+)\.([a-z]+) ("(?:[^"\\]|\\.)*")\}\})/g;

function lineOf(text, index) {
    return text.slice(0, index).split("\n").length;
}

// text → [string | {source, escape, arg, line}]
function parse(text, file) {
    const parts = [];
    let pos = 0, m;
    TAG.lastIndex = 0;
    while ((m = TAG.exec(text))) {
        const stray = text.indexOf("{{", pos);
        if (stray !== -1 && stray < m.index) {
            throw new Error(file + ":" + lineOf(text, stray) + ": '{{' that is not a tag");
        }
        parts.push(text.slice(pos, m.index));
        pos = m.index + m[0].length;
        if (m[1] !== undefined) continue; // comment
        const [, , source, escape, lit] = m;
        const line = lineOf(text, m.index);
        if (!SOURCES.has(source)) throw new Error(file + ":" + line + ": unknown source '" + source + "'");
        if (!ESCAPES[escape]) throw new Error(file + ":" + line + ": unknown escape '" + escape + "'");
        if (escape === "raw" && !RAW_OK.has(source)) {
            throw new Error(file + ":" + line + ": '" + source + ".raw' — raw is only for " + [...RAW_OK].join(", "));
        }
        parts.push({ source, escape, arg: JSON.parse(lit), line });
    }
    const stray = text.indexOf("{{", pos);
    if (stray !== -1) throw new Error(file + ":" + lineOf(text, stray) + ": '{{' that is not a tag");
    parts.push(text.slice(pos));
    return parts;
}

// resolve(source, arg, tag) → the value before escaping.
function render(parts, resolve, file) {
    let out = "";
    for (const p of parts) {
        if (typeof p === "string") { out += p; continue; }
        let v;
        try {
            v = resolve(p.source, p.arg, p);
        } catch (e) {
            throw new Error(file + ":" + p.line + ": {{" + p.source + "." + p.escape + " " + JSON.stringify(p.arg) + "}}: " + e.message);
        }
        if (v === undefined || v === null) {
            throw new Error(file + ":" + p.line + ": {{" + p.source + " " + JSON.stringify(p.arg) + "}} has no value");
        }
        try {
            out += ESCAPES[p.escape](v);
        } catch (e) {
            throw new Error(file + ":" + p.line + ": {{" + p.source + "." + p.escape + " " + JSON.stringify(p.arg) + "}}: " + e.message);
        }
    }
    return out;
}

module.exports = { parse, render, SOURCES, assertJsSafe, assertConstantsJsSafe };
