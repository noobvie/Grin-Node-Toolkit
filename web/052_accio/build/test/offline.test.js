"use strict";
// The build makes no network request of any kind: what ships is the committed
// src/ and nothing else. Checked here statically, so an edit that adds a
// fetcher fails the tests rather than quietly widening what a build trusts.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const BUILD = path.resolve(__dirname, "..");
const FORBIDDEN_MODULES = ["http", "https", "http2", "net", "tls", "dns", "dgram", "child_process", "worker_threads", "cluster", "inspector"];

function sources(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) return e.name === "test" ? [] : sources(p);
        return e.name.endsWith(".js") ? [p] : [];
    });
}

test("no build source loads a networking or process module, or calls fetch()", () => {
    const files = sources(BUILD);
    assert.ok(files.length >= 6, "found the build sources");
    for (const f of files) {
        const text = fs.readFileSync(f, "utf8");
        for (const m of text.matchAll(/\b(?:require\s*\(\s*|from\s+|import\s*\(\s*)["'](?:node:)?([a-z_0-9/]+)["']/g)) {
            assert.ok(!FORBIDDEN_MODULES.includes(m[1]), path.relative(BUILD, f) + " loads '" + m[1] + "'");
        }
        assert.ok(!/\bfetch\s*\(/.test(text), path.relative(BUILD, f) + " calls fetch()");
        assert.ok(!/\bprocess\.binding\b|\beval\s*\(|\bnew\s+Function\b/.test(text), path.relative(BUILD, f) + " uses a dynamic-code escape hatch");
    }
});
