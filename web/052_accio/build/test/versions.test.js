"use strict";
// A template's ?version must move whenever its bytes can, including when only
// the renderer changed: versioned assets are served `immutable`, so bytes that
// change under an unchanged version reach returning visitors as the old file.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const BUILD = path.resolve(__dirname, "..");
const SRC = path.resolve(BUILD, "../src");
const INPUTS = ["--src", SRC, "--domain", "accio.example.com", "--https", "--year", "2026"];

// The FILES table entry's version for one path, from a built scripts/boot_globals.js
// (the page's FILES table).
function versionIn(outDir, file) {
    const js = fs.readFileSync(path.join(outDir, "scripts/boot_globals.js"), "utf8");
    const m = js.match(new RegExp('"' + file.replace(/[./]/g, (c) => "\\" + (c === "/" ? "\\/" : c)) + '":\\{"Version":(\\d+)'));
    assert.ok(m, "FILES has an entry for " + file);
    return m[1];
}

test("a change to the renderer alone moves every template's version", (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "accio-ver-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const copy = path.join(tmp, "build");
    fs.cpSync(BUILD, copy, { recursive: true, filter: (p) => path.basename(p) !== "test" });
    const build = (out) => execFileSync(process.execPath, [path.join(copy, "build.js"), ...INPUTS, "--out", out], { stdio: "pipe" });

    build(path.join(tmp, "a"));
    fs.appendFileSync(path.join(copy, "lib/resources.js"), "\n// a renderer-only change\n");
    build(path.join(tmp, "b"));

    const worker = "./scripts/output_worker.js";
    assert.notEqual(versionIn(path.join(tmp, "a"), worker), versionIn(path.join(tmp, "b"), worker));
    const plain = "./scripts/crypto.js";
    assert.equal(versionIn(path.join(tmp, "a"), plain), versionIn(path.join(tmp, "b"), plain), "a plain file's version follows its bytes only");
});
