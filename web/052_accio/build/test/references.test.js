"use strict";
// Every path the built site names must be a file the build published, and no
// built file may name a file the rebuild deleted. A dangling asset reference is
// not cosmetic here: assets load with onerror="processLoadingError(...)", and a
// failed load stops the wallet booting.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const BUILD = path.resolve(__dirname, "..");
const SRC = path.resolve(BUILD, "../src");
const INPUTS = ["--src", SRC, "--domain", "accio.example.com", "--https", "--onion", "a".repeat(56) + ".onion", "--year", "2026"];

// Files deleted from src/ by the rebuild. None may be published again, and no
// published file may still name one: a leftover name is a load that fails.
const REMOVED = [
    "scripts/logo.js", "scripts/tetris.js", "scripts/glMatrix-3.4.1.js", "scripts/glMatrix license.txt",
    "styles/logo.css", "styles/tetris.css", "models/mwc.json", "shaders/logo.vert", "shaders/logo.frag",
    "fonts/mwc/mwc.css", "fonts/mwc/mwc.woff", "fonts/mwc/mwc.woff2",
    "fonts/epic/epic.css", "fonts/epic/epic.woff", "fonts/epic/epic.woff2",
    "scripts/check_for_updates.js", "styles/check_for_updates.css",
    "scripts/maintenance_notification.js", "styles/maintenance_notification.css",
    "scripts/hardware_wallet.js", "scripts/hardware_wallet_definitions.js",
    "scripts/hardware_wallet_usb_transport.js", "scripts/hardware_wallet_bluetooth_transport.js",
    "scripts/protocol_buffers.js", "images/ledger.svg", "images/trezor.svg",
    "images/usb.svg", "images/usb license.txt", "images/bluetooth.svg", "images/bluetooth license.txt",
    "scripts/mqs.js",
    "scripts/SMAZ-0.0.31.js", "scripts/SMAZ-0.0.31.wasm", "scripts/SMAZ license.txt",
    "MWC Wallet license.txt",
    "images/app_icons/app_icon-16x16.png", "images/app_icons/app_icon-24x24.png",
    "images/app_icons/app_icon-32x32.png", "images/app_icons/app_icon-48x48.png",
    "images/app_icons/app_icon-64x64.png", "images/app_icons/app_icon-96x96.png",
    "images/app_icons/app_icon-114x114.png", "images/app_icons/app_icon-120x120.png",
    "images/app_icons/app_icon-128x128.png", "images/app_icons/app_icon-144x144.png",
    "images/app_icons/app_icon-152x152.png", "images/app_icons/app_icon-180x180.png",
    "images/app_icons/app_icon-192x192.png", "images/app_icons/app_icon-192x192-mobile.png",
    "images/app_icons/app_icon-256x256.png", "images/app_icons/app_icon-256x256-mobile.png",
    "images/app_icons/app_icon-384x384.png", "images/app_icons/app_icon-384x384-mobile.png",
    "images/app_icons/app_icon-512x512.png", "images/app_icons/app_icon-512x512-mobile.png",
    "images/touch_icons/touch_icon-57x57.png", "images/touch_icons/touch_icon-76x76.png",
    "images/touch_icons/touch_icon-114x114.png", "images/touch_icons/touch_icon-120x120.png",
    "images/touch_icons/touch_icon-144x144.png", "images/touch_icons/touch_icon-152x152.png",
    "images/touch_icons/touch_icon-167x167.png", "images/touch_icons/touch_icon-180x180.png",
    "images/tile_images/tile_image-70x70.png", "images/tile_images/tile_image-150x150.png",
    "images/tile_images/tile_image-310x150.png", "images/tile_images/tile_image-310x310.png",
];

// Published files that can name other files. Licence texts and binaries are not scanned.
const SCANNED = /\.(html|js|css|xml|webmanifest)$/;

function listFiles(dir, base = dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        return e.isDirectory() ? listFiles(p, base) : [path.relative(base, p).split(path.sep).join("/")];
    });
}

// The relative file references in one file's text: quoted strings and url()
// arguments that start with ./ or ../ and end in a file extension, without
// their ?version or #fragment. Bare directories ("./", "../") are not files.
// JSON-escaped slashes (the FILES and ATTRIBUTIONS tables) are read as slashes.
function references(text) {
    text = text.replace(/\\\//g, "/");
    const found = new Set();
    const add = (raw) => {
        const ref = raw.replace(/[?#].*$/, "");
        if (/^\.\.?\//.test(ref) && /\/[^/]*\.[A-Za-z0-9]+$/.test(ref)) found.add(ref);
    };
    for (const m of text.matchAll(/"(\.\.?\/[^"\n]*)"|'(\.\.?\/[^'\n]*)'/g)) add(m[1] !== undefined ? m[1] : m[2]);
    for (const m of text.matchAll(/url\(\s*(\.\.?\/[^)"'\s]*)\s*\)/g)) add(m[1]);
    return [...found];
}

// Where a reference can point. A browser resolves it against the file that
// holds it, except that a string in a page script (scripts/*.js run by
// index.html) resolves against the page, and the FILES / ATTRIBUTIONS keys are
// site-root paths: so for .html and .js both bases are tried, and a reference
// is dangling only if neither lands on a published file. A stylesheet's url()
// only ever resolves against the stylesheet, so a .css file gets that base
// alone. URL resolution clamps ".." at the root, as a browser does.
function resolves(ref, holder, published) {
    const bases = holder.endsWith(".css") ? ["http://site/" + holder] : ["http://site/" + holder, "http://site/"];
    return bases.some((b) => published.has(decodeURIComponent(new URL(ref, b).pathname.slice(1))));
}

function danglingIn(siteDir) {
    const files = listFiles(siteDir);
    const published = new Set(files);
    const out = [];
    for (const f of files.filter((x) => SCANNED.test(x))) {
        const text = fs.readFileSync(path.join(siteDir, f), "utf8");
        for (const ref of references(text)) if (!resolves(ref, f, published)) out.push(f + " → " + ref);
    }
    return out;
}

test("the scanner finds references and flags a dangling one", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accio-refs-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const put = (rel, body) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), body); };
    put("index.html", '<script src="./scripts/a.js?12"></script><link href="./styles/gone.css">');
    put("scripts/a.js", 'importScripts("../scripts/b.js?3"); var u = "./images/x.svg"; var d = "./";');
    put("scripts/b.js", "");
    // c: resolves against the page root (images/x.svg) but not against the stylesheet (styles/images/x.svg).
    put("styles/s.css", "a { background: url(../images/x.svg?9); } b { background: url(\"../images/none.svg\"); } c { background: url(./images/x.svg); }");
    put("images/x.svg", "");
    assert.deepEqual(references(fs.readFileSync(path.join(dir, "scripts/a.js"), "utf8")).sort(), ["../scripts/b.js", "./images/x.svg"]);
    assert.deepEqual(danglingIn(dir).sort(), ["index.html → ./styles/gone.css", "styles/s.css → ../images/none.svg", "styles/s.css → ./images/x.svg"]);
});

test("the built site names no missing file and no deleted one", (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "accio-refs-"));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const out = path.join(tmp, "site");
    execFileSync(process.execPath, [path.join(BUILD, "build.js"), ...INPUTS, "--out", out], { stdio: "pipe" });

    assert.deepEqual(danglingIn(out), [], "every relative reference resolves to a published file");

    const files = listFiles(out);
    const published = new Set(files);
    const site = JSON.parse(fs.readFileSync(path.join(SRC, "site.json"), "utf8"));
    for (const p of Object.keys(site.files)) {
        if (p !== "./") assert.ok(published.has(p.slice(2)), "site.json files names an unpublished file: " + p);
    }
    for (const [name, a] of Object.entries(site.attributions)) {
        if (a["License Path"]) assert.ok(published.has(a["License Path"].replace(/^\.\//, "")), "attribution " + name + ": no licence file " + a["License Path"]);
    }

    for (const gone of REMOVED) {
        assert.ok(!fs.existsSync(path.join(SRC, gone)), "deleted file is back in src/: " + gone);
        assert.ok(!published.has(gone), "deleted file is published: " + gone);
    }
    for (const f of files.filter((x) => SCANNED.test(x))) {
        const text = fs.readFileSync(path.join(out, f), "utf8").replace(/\\\//g, "/");
        for (const gone of REMOVED) assert.ok(!text.includes(gone), f + " still names deleted " + gone);
    }
});

module.exports = { references, danglingIn };
