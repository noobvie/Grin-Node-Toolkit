"use strict";
// The standalone artefact: one index.html with every image, font, WASM blob,
// stylesheet, worker and script folded in, so the wallet runs from a file://
// page with no server and no network.
//
// It works on a rendered tree (rendered with versions and SRI off) and edits it
// in place, in eight phases whose ORDER is load-bearing:
//   A  strip the head links that only make sense on a served site
//   B  images             → data: URIs inside index.html
//   C  WASM, startup logo → data: URIs inside the .js that loads them
//   D  fonts              → data: URIs inside each stylesheet
//   E  workers' importScripts() → the imported file's text
//   F  workers            → <script type="javascript/worker"> + a Blob URL
//   G  stylesheets        → <style> in index.html
//   H  scripts            → <script> in index.html
// C/D/E must precede F/G/H: once a file is folded into the page it is no
// longer a file anyone can substitute into. F precedes H because it rewrites
// the very scripts (slate.js, output.js, camera.js) that H inlines.
//
// Every asset list is DISCOVERED from the rendered files, never written down,
// so renaming or adding an asset needs no change here.
//
// The phases were first written as sed/awk (upstream's build.sh is the spec,
// web/052_accio/docs/upstream-standalone-build.sh.reference). Their line-based
// semantics are kept exactly, because the output is pinned byte for byte:
//   • a pattern never matches across a newline ([^\n], never ".")
//   • sed's `r FILE` inserts the file's bytes raw, adding no newline
//   • awk's `print` ends every line it prints with "\n"
const fs = require("fs");
const path = require("path");
const { byteCompare } = require("./php_compat.js");

const MIME = {
    ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".gif": "image/gif", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
    ".otf": "font/otf", ".wasm": "application/wasm", ".json": "application/json",
    ".vert": "text/plain", ".frag": "text/plain", ".glsl": "text/plain", ".txt": "text/plain",
};
// Not inlined on purpose. `.js` is load-bearing: `"." + getResource("./scripts/slate_worker.js")`
// is the body of Slate.WORKER_FILE_LOCATION, and phase F rewrites that CONSTANT
// into a Blob URL; inline the path here and phase F has nothing left to point at.
const NOINLINE = new Set([".js", ".css", ".html", ".php", ".webmanifest", ".xml", ".map"]);

const read = (f) => fs.readFileSync(f, "latin1");      // byte-transparent strings
const write = (f, s) => fs.writeFileSync(f, s, "latin1");
const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const b64 = (f) => {
    const s = fs.readFileSync(f).toString("base64");
    if (s === "") throw new Error("base64 produced nothing for " + f); // a data: URI of zero bytes fails only in the browser
    return s;
};
const uniqSorted = (arr) => [...new Set(arr)].sort(byteCompare);
const allMatches = (text, re) => [...text.matchAll(re)].map((m) => m[0]);
const replaceAll = (text, from, to) => text.split(from).join(to);

// The lines of a file, sed-style: the text after the last "\n" (if any) is a
// final line without a newline.
function splitLines(text) {
    const lines = text.split("\n");
    const lastHasNewline = lines[lines.length - 1] === "";
    if (lastHasNewline) lines.pop();
    return { lines, lastHasNewline };
}
const joinLines = ({ lines, lastHasNewline }) => lines.join("\n") + (lastHasNewline && lines.length ? "\n" : "");

function makeWarner(log) {
    const warned = new Set();
    return {
        warn: log,
        // An extension that is neither inlinable nor known-not-to-be: upstream added an asset type.
        skip(ref) {
            const ext = path.extname(ref).toLowerCase();
            if (NOINLINE.has(ext) || warned.has(ext)) return;
            warned.add(ext);
            log("no MIME mapping for '" + ext + "' — " + ref + " left as a runtime fetch");
        },
    };
}

// ── A ─────────────────────────────────────────────────────────────────────
const STRIP = [
    /<link rel="preload"[^\n]*>/, /--><link rel="prefetch"[^\n]*><!--/, /<link [^\n]* rel="manifest"[^\n]*>/,
    /<meta name="msapplication-config"[^\n]*>/, /<meta name="msapplication-starturl"[^\n]*>/,
    /<link rel="alternate"[^\n]*>/, /<link rel="canonical"[^\n]*>/,
];
function stripHead(index) {
    const l = splitLines(read(index));
    l.lines = l.lines.filter((line) => !STRIP.some((re) => re.test(line)));
    write(index, joinLines(l));
}

// ── B ─────────────────────────────────────────────────────────────────────
function inlineImages(root, index, w, origin) {
    let text = read(index), n = 0;
    // A link the visitor opens (the privacy policy) goes to the hosted site, as the
    // licence links do: browsers refuse to open a data: URL as a page.
    text = text.replace(/(<a [^>\n]*href=")\.(\/[^"\n]+")/g, (m, before, rest) => before + origin + rest);
    const refs = uniqSorted(allMatches(text, /(src|href)="\.\/[^"\n]+"/g).map((m) => m.replace(/^(src|href)="/, "").slice(0, -1)));
    for (const ref of refs) {
        const file = path.join(root, ref.slice(2));
        if (!isFile(file)) continue;
        const mime = MIME[path.extname(ref).toLowerCase()];
        if (!mime) { w.skip(ref); continue; }
        text = replaceAll(text, '"' + ref + '"', '"data:' + mime + ";base64," + b64(file) + '"');
        n++;
    }
    write(index, text);
    return n;
}

// ── C ─────────────────────────────────────────────────────────────────────
const scriptsOf = (root) => fs.readdirSync(path.join(root, "scripts")).filter((f) => f.endsWith(".js"))
    .sort(byteCompare).map((f) => path.join(root, "scripts", f));

// The path a `static get CONST()` returns, from the getter line and the four
// after it. Two forms: return "./x"; and return "." + getResource("./x");
function getterPath(lines) {
    for (const line of lines) {
        let m = line.match(/^[^\n]*return "(\.\/[^"]*)"[^\n]*$/);
        if (m) return m[1];
        m = line.match(/^[^\n]*return "\." \+ getResource\("(\.[^"]*)"\)[^\n]*$/);
        if (m) return m[1];
    }
    return "";
}
// `grep -A4 "static get CONST()"`: each matching line and the four after it.
function getterWindows(file, cnst) {
    const { lines } = splitLines(read(file));
    const out = [];
    let until = -1;
    lines.forEach((line, i) => {
        if (line.includes("static get " + cnst + "()")) until = i + 4;
        if (i <= until) out.push(line);
    });
    return out;
}
// The CLASS is half the key: WORKER_FILE_LOCATION is declared in three classes
// with three different paths. Resolve in the file that declares the class; fall
// back to the whole tree only when the answer is unambiguous.
function resolveConst(root, cls, cnst, w) {
    const decl = new RegExp("^[ \\t\\r\\v\\f]*class[ \\t\\r\\v\\f]+" + cls + "[ \\t\\r\\v\\f]*(\\{|extends[ \\t\\r\\v\\f])", "m");
    const owner = scriptsOf(root).find((f) => decl.test(read(f)));
    if (owner) {
        const hit = getterPath(getterWindows(owner, cnst));
        if (hit) return hit;
    }
    const hits = uniqSorted(scriptsOf(root).flatMap((f) => {
        const win = getterWindows(f, cnst);
        return win.map((l) => getterPath([l])).filter(Boolean);
    }));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) w.warn(cls + "." + cnst + " resolves to " + hits.length + " different paths across scripts/ — refusing to guess");
    return "";
}
function inlineJsResources(root, w) {
    let n = 0;
    for (const js of scriptsOf(root)) {
        let text = read(js);
        const subs = [];
        for (const expr of uniqSorted(allMatches(text, /"\." \+ getResource\("\.\/[^"\n]+"\)/g))) {
            const ref = expr.match(/getResource\("(\.[^"]*)"\)/)[1];
            const file = path.join(root, ref.slice(2));
            if (!isFile(file)) continue;
            const mime = MIME[path.extname(ref).toLowerCase()];
            if (!mime) { w.skip(ref); continue; }
            subs.push([expr, '"data:' + mime + ";base64," + b64(file) + '"']);
        }
        for (const expr of uniqSorted(allMatches(text, /"\." \+ getResource\([A-Za-z_][A-Za-z0-9_]*\.[A-Z0-9_]+\)/g))) {
            const [, cls, cnst] = expr.match(/getResource\(([A-Za-z_][A-Za-z0-9_]*)\.([A-Z0-9_]*)\)/);
            const ref = resolveConst(root, cls, cnst, w);
            if (!ref) { w.warn("could not resolve " + cls + "." + cnst + " — " + path.basename(js) + " will fetch it at runtime"); continue; }
            const file = path.join(root, ref.slice(2));
            if (!isFile(file)) continue;
            const mime = MIME[path.extname(ref).toLowerCase()];
            if (!mime) { w.skip(ref); continue; }
            subs.push([expr, '"data:' + mime + ";base64," + b64(file) + '"']);
        }
        for (const [from, to] of subs) { text = replaceAll(text, from, to); n++; }
        if (subs.length) write(js, text);
    }
    return n;
}

// ── D ─────────────────────────────────────────────────────────────────────
// url("…") in every stylesheet, resolved RELATIVE TO THAT STYLESHEET (the font
// CSS reaches back up with ../../).
function walk(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
}
function inlineCss(root, w) {
    let n = 0;
    for (const css of walk(root).filter((f) => f.endsWith(".css")).sort(byteCompare)) {
        let text = read(css);
        const refs = uniqSorted(allMatches(text, /url\("[^"\n]+"\)/g).map((m) => m.slice(5, -2)));
        for (const ref of refs) {
            if (/^(data:|http:|https:|\/\/)/.test(ref)) continue;
            const abs = path.resolve(path.dirname(css), ref);
            if (!isFile(abs)) continue;
            const mime = MIME[path.extname(ref).toLowerCase()];
            if (!mime) { w.skip(ref); continue; }
            text = replaceAll(text, 'url("' + ref + '")', 'url("data:' + mime + ";base64," + b64(abs) + '")');
            n++;
        }
        write(css, text);
    }
    return n;
}

// ── E ─────────────────────────────────────────────────────────────────────
// A worker's importScripts() lines become the imported files' text, repeated
// until nothing changes (an import may import more). The SERVICE worker is not
// a Worker — it is registered by URL and never runs from a file:// page — so it
// is left alone in E and F.
const workersOf = (root) => scriptsOf(root).filter((f) => /_worker\.js$/.test(f) && path.basename(f) !== "service_worker.js");
function inlineWorkerImports(root, w) {
    let n = 0;
    for (const worker of workersOf(root)) {
        const wdir = path.dirname(worker);
        for (let pass = 1; pass <= 5; pass++) {
            const text = read(worker);
            const refs = uniqSorted(allMatches(text, /importScripts\("[^"\n]+"\);/g).map((m) => m.slice(15, -3)));
            const map = new Map();
            for (const ref of refs) {
                // importScripts() resolves against the worker's own URL.
                const file = ref.startsWith("/") ? path.join(root, ref) : path.join(wdir, ref.startsWith("./") ? ref.slice(2) : ref);
                if (!isFile(file)) {
                    w.warn(path.basename(worker) + " imports '" + ref + "' which is not in the tree — it will call importScripts() with no network to serve it");
                    continue;
                }
                map.set('importScripts("' + ref + '");', read(file));
                n++;
            }
            if (map.size === 0) break;
            // sed '/importScripts("X");/r FILE' + '/…/d': the WHOLE line goes, the file's bytes take its place.
            const l = splitLines(text);
            let out = "";
            l.lines.forEach((line, i) => {
                const hit = [...map.keys()].find((k) => line.includes(k));
                if (hit !== undefined) out += map.get(hit);
                else out += line + (i < l.lines.length - 1 || l.lastHasNewline ? "\n" : "");
            });
            write(worker, out);
        }
        const left = (read(worker).match(/importScripts\("/g) || []).length;
        if (left > 0) w.warn(path.basename(worker) + " still has " + left + " importScripts() call(s) after 5 passes — an import cycle, or a dependency that is not in the tree");
    }
    return n;
}

// ── F ─────────────────────────────────────────────────────────────────────
// A Worker needs a URL and a file:// page has none to give: park the worker's
// source in a <script type="javascript/worker"> (a type no browser runs) and
// rewrite <Class>.WORKER_FILE_LOCATION into a Blob URL built from it.
function inlineWorkers(root, index, w) {
    let n = 0;
    for (const worker of workersOf(root)) {
        const base = path.basename(worker, ".js");               // slate_worker
        const owner = base.replace(/_worker$/, "");               // slate
        const cls = owner[0].toUpperCase() + owner.slice(1);      // Slate
        const ownerFile = path.join(root, "scripts", owner + ".js");
        if (!isFile(ownerFile)) { w.warn(base + " has no scripts/" + owner + ".js — left as a separate file"); continue; }
        if (!read(ownerFile).includes(cls + ".WORKER_FILE_LOCATION")) { w.warn(owner + ".js does not name " + cls + ".WORKER_FILE_LOCATION — skipped"); continue; }

        // 1. open the block on its own line before the owner's <script> line. The
        //    owner's tag line holds a ">" inside it, so the match must be greedy
        //    across it (".*" in sed, here [^\n]*), never [^>]*.
        const open = '--><script id="' + base + '" type="javascript/worker">';
        const ownerTag = new RegExp('--><script [^\\n]*"\\./scripts/' + owner + '\\.js"[^\\n]*><!--');
        let l = splitLines(read(index));
        l.lines = l.lines.flatMap((line) => (ownerTag.test(line) ? [open, line] : [line]));
        let text = joinLines(l);
        // Proof it fired, before the irreversible step 3 points live code at the id.
        if (!text.includes('id="' + base + '"')) {
            w.warn("no <script> tag for " + owner + ".js in the page — " + base + " left as a file");
            continue;
        }
        // 2. fill it and close it: the worker's bytes after the line, then "</script><!--".
        const blockLine = new RegExp('--><script [^>\\n]*"' + base + '"[^>\\n]*>');
        const src = read(worker);
        l = splitLines(text);
        text = l.lines.map((line, i) => {
            const nl = i < l.lines.length - 1 || l.lastHasNewline ? "\n" : "";
            return blockLine.test(line) ? line + nl + src + "</script><!--\n" : line + nl;
        }).join("");
        write(index, text);
        // 3. point the owner at the block instead of at a file.
        const blob = 'window["URL"].createObjectURL(new Blob([document.getElementById("' + base + '")["textContent"]], {"type": "application/javascript"}))';
        write(ownerFile, replaceAll(read(ownerFile), cls + ".WORKER_FILE_LOCATION", blob));
        n++;
    }
    return n;
}

// ── G + H ─────────────────────────────────────────────────────────────────
// <link href="./x.css"> → <style>…</style>, <script src="./x.js"> → <script>…,
// keeping upstream's `--> … <!--` whitespace-swallowing comment wrapper per line.
function inlinePage(root, index) {
    const text = read(index);
    const map = [];
    for (const ref of uniqSorted(allMatches(text, /<link[^>\n]*href="\.\/[^"\n]+\.css"/g).map((m) => m.match(/\.\/[^"]+\.css/)[0]))) {
        if (isFile(path.join(root, ref.slice(2)))) map.push({ ref, kind: "style" });
    }
    for (const ref of uniqSorted(allMatches(text, /<script[^>\n]*src="\.\/[^"\n]+\.js"/g).map((m) => m.match(/\.\/[^"]+\.js/)[0]))) {
        if (isFile(path.join(root, ref.slice(2)))) map.push({ ref, kind: "script" });
    }
    const { lines } = splitLines(text);
    let out = "";
    for (const line of lines) {
        // A tag, not a mention: the worker sources folded in by F may contain a matching literal.
        const hit = map.find(({ ref, kind }) => line.includes('"' + ref + '"') &&
            (kind === "style" ? line.includes("<link") && line.includes("href=") : line.includes("<script") && line.includes("src=")));
        if (!hit) { out += line + "\n"; continue; }
        const wrapped = /^[ \t\r\v\f]*-->/.test(line);
        const tag = hit.kind === "style" ? "style" : "script";
        out += (wrapped ? "-->" : "") + "<" + tag + ">\n";
        for (const c of splitLines(read(path.join(root, hit.ref.slice(2)))).lines) out += c + "\n";
        out += "</" + tag + ">" + (wrapped ? "<!--" : "") + "\n";
    }
    write(index, out);
    return map.length;
}

// Folds the rendered tree at `root` into its index.html, in place. Returns the
// artefact's bytes. `origin` is the hosted site's, for links that leave the page.
// `log(msg)` receives warnings and progress lines.
function fold(root, origin, log) {
    const index = path.join(root, "index.html");
    const w = makeWarner(log);
    stripHead(index);
    log("inlined " + inlineImages(root, index, w, origin) + " image reference(s) into index.html");
    log("inlined " + inlineJsResources(root, w) + " script resource(s) (WASM, the startup logo)");
    log("inlined " + inlineCss(root, w) + " font/image reference(s) into stylesheets");
    log("inlined " + inlineWorkerImports(root, w) + " importScripts() dependency/ies into the workers");
    log("inlined " + inlineWorkers(root, index, w) + " web worker(s) as Blob sources");
    log("folded " + inlinePage(root, index) + " stylesheet(s)/script(s) into the page");
    const out = fs.readFileSync(index);
    const left = (out.toString("latin1").match(/(src|href)="\.\/[^"\n]+"/g) || []).length;
    if (left > 0) log(left + " relative reference(s) remain — those features need a server");
    return out;
}

module.exports = { fold };
