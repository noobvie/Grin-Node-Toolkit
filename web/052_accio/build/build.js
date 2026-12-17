#!/usr/bin/env node
"use strict";
// Accio site build: web/052_accio/src/ → a hosted site tree, or the standalone
// single-file wallet. Zero npm dependencies, no network (build/test checks it).
//
//   node build/build.js --out <empty dir>          --domain <host> [--https] [--onion <x.onion>] [--year <YYYY>]
//   node build/build.js --standalone <file.html>   --domain <host> [--https] [--onion <x.onion>] [--year <YYYY>]
//   node build/build.js --print-version
//
//   --src <dir>   the source tree (default: ../src next to this file)
//   --year        the copyright line's last year (default: the current UTC year)
//
// The bash side (scripts/lib/052_lib_build.sh) stages src/, calls this, then
// writes the manifest, BUILD_INFO and swaps the tree in. The last stdout line
// of a build is machine-read: "rendered=N copied=N excluded=N".
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const php = require("./lib/php_compat.js");
const template = require("./lib/template.js");
const i18nLib = require("./lib/i18n.js");
const { Resources } = require("./lib/resources.js");
const { fragment } = require("./lib/fragments.js");
const standalone = require("./lib/standalone.js");

function fail(msg) {
    process.stderr.write("build.js: " + msg + "\n");
    process.exit(1);
}

function parseArgs(argv) {
    const o = { src: path.resolve(__dirname, "../src"), https: false, onion: "", year: new Date().getUTCFullYear() };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const val = () => { if (i + 1 >= argv.length) fail(a + " needs a value"); return argv[++i]; };
        switch (a) {
            case "--src": o.src = path.resolve(val()); break;
            case "--out": o.out = path.resolve(val()); break;
            case "--standalone": o.standalone = path.resolve(val()); break;
            case "--domain": o.domain = val(); break;
            case "--https": o.https = true; break;
            case "--onion": o.onion = val(); break;
            case "--year": o.year = Number(val()); break;
            case "--print-version": o.printVersion = true; break;
            default: fail("unknown argument " + a);
        }
    }
    return o;
}

const siteOrigin = (o) => "http" + (o.https ? "s" : "") + "://" + php.rawurlencode(o.domain);

// The domain is printed unescaped into URLs, robots.txt and the service
// worker, so it is validated here instead of escaped there: a hostname is
// letters, digits, dots and hyphens (rawurlencode leaves all of them alone).
function validate(o) {
    if (!!o.out === !!o.standalone) fail("give exactly one of --out or --standalone");
    if (!o.domain || !/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(o.domain)) fail("--domain must be a hostname, got " + JSON.stringify(o.domain));
    // Only the shape the build needs (it lands in a JS string). The full v3 rule
    // (56 base32 chars) is enforced where the address is minted and served:
    // 052_lib_nginx.sh and 052_lib_gateway.sh.
    if (o.onion && !/^[a-z2-7]+\.onion$/.test(o.onion)) fail("--onion must be an onion hostname, got " + JSON.stringify(o.onion));
    if (!Number.isInteger(o.year) || o.year < 2000 || o.year > 9999) fail("--year must be a four-digit year");
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));

// Every file under dir, as "/"-separated paths relative to it, in byte order.
function listFiles(dir, base = dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) return listFiles(p, base);
        if (!e.isFile()) fail("not a regular file in src/: " + path.relative(base, p));
        return [path.relative(base, p).split(path.sep).join("/")];
    }).sort(php.byteCompare);
}

// The renderer's own code: build.js and lib/ (test/ cannot change an output).
function rendererFiles() {
    return ["build.js", ...listFiles(path.join(__dirname, "lib")).map((f) => "lib/" + f)];
}

// Everything a template's output can depend on: every src/ file, the
// renderer's own code (path and bytes of each) and the build inputs. A
// template's version is derived from it (see lib/resources.js). The renderer
// is in it because a change there alone can change a template's bytes — the
// workers embed the FILES table that lib/resources.js shapes — and a template
// whose bytes change under an unchanged version is served `immutable` to
// returning visitors as the old file.
function treeKey(o) {
    const h = crypto.createHash("sha256");
    const add = (label, file) => h.update(label + "\0")
        .update(crypto.createHash("sha256").update(fs.readFileSync(file)).digest()).update("\0");
    for (const rel of listFiles(o.src)) add(rel, path.join(o.src, rel));
    for (const rel of rendererFiles()) add("build/" + rel, path.join(__dirname, rel));
    h.update(JSON.stringify({ domain: o.domain, https: o.https, onion: o.onion, year: o.year }));
    return h.digest("hex");
}

function isBuildOnly(rel, buildOnly) {
    return buildOnly.some((b) => (b.endsWith("/") ? rel.startsWith(b) : rel === b));
}

// The kinds of file a template can be (robots.txt aside — licence .txt files
// legitimately contain "{{"). A non-template of these kinds must not
// contain "{{": it would be published as markup.
const TEMPLATE_KINDS = /\.(html|js|css|xml|webmanifest)$/;

function render(o, outDir, isStandalone) {
    const site = readJson(path.join(o.src, "site.json"));
    template.assertConstantsJsSafe(site.constants);
    const pages = readJson(path.join(o.src, "errors/pages.json"));
    const i18n = i18nLib.load(o.src);
    // The error pages are rendered from errors/_layout.html, so they exist only in the output.
    const generated = Object.keys(pages).map((n) => "errors/" + n);
    const res = new Resources(o.src, site.files, {
        templates: site.templates, generated, standalone: isStandalone, treeKey: treeKey(o),
    });
    const lang = i18nLib.DEFAULT_LANGUAGE;
    const origin = siteOrigin(o);
    const server = { https: o.https, domain: o.domain, onion: o.onion, origin };
    const ctxBase = { i18n, res, site, lang, year: o.year, server };

    const resolve = (ctx) => (source, arg) => {
        switch (source) {
            case "t": return i18n.translate(arg, [], lang);
            case "dt": return arg;
            case "res": return res.resource(arg);
            case "sri": return res.integrity(arg);
            case "const": {
                const v = site.constants[arg];
                if (typeof v !== "string" && typeof v !== "number") throw new Error("no such constant in site.json");
                return String(v);
            }
            case "lang": {
                if (arg === "id") return lang;
                const v = i18n.constant(arg, lang);
                if (v === "") throw new Error("the build language has no constant " + JSON.stringify(arg));
                return v;
            }
            case "server":
                if (arg === "origin") return server.origin;
                if (arg === "domain") return php.rawurlencode(server.domain);
                throw new Error("no such server value");
            case "json":
                if (arg === "files") return php.phpJson(res.table());
                if (arg === "attributions") return php.phpJson(site.attributions);
                if (arg === "languages") return php.phpJson(i18n.ordered());
                throw new Error("no such JSON table");
            case "frag": return fragment(arg, ctx);
            case "page":
                if (!ctx.page) throw new Error("page values exist only in errors/_layout.html");
                if (!["title", "error", "message"].includes(arg)) throw new Error("no such page value");
                return ctx.page[arg];
        }
        throw new Error("unhandled source");
    };
    const renderFile = (rel, ctx) => {
        const text = fs.readFileSync(path.join(o.src, rel), "utf8");
        return template.render(template.parse(text, rel), resolve(ctx), rel);
    };
    const put = (rel, data) => {
        const dst = path.join(outDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, data);
    };

    for (const t of site.templates) {
        if (!fs.existsSync(path.join(o.src, t))) fail("site.json templates: no such file " + t);
        if (isBuildOnly(t, site.build_only)) fail("site.json templates: " + t + " is also build-only");
    }
    let rendered = 0, copied = 0, excluded = 0;
    for (const rel of listFiles(o.src)) {
        if (isBuildOnly(rel, site.build_only)) { excluded++; continue; }
        if (site.templates.includes(rel)) {
            put(rel, renderFile(rel, ctxBase));
            rendered++;
            continue;
        }
        const bytes = fs.readFileSync(path.join(o.src, rel));
        if (TEMPLATE_KINDS.test(rel) && bytes.includes("{{")) fail(rel + " contains '{{' but is not in site.json templates");
        put(rel, bytes);
        copied++;
    }
    for (const [name, page] of Object.entries(pages)) {
        if (!/^[a-z0-9_]+\.html$/.test(name)) fail("errors/pages.json: bad page name " + name);
        put("errors/" + name, renderFile("errors/_layout.html", Object.assign({}, ctxBase, { page })));
        rendered++;
    }
    return { rendered, copied, excluded };
}

function main() {
    const o = parseArgs(process.argv.slice(2));
    if (o.printVersion) {
        process.stdout.write(readJson(path.join(o.src, "site.json")).constants.VERSION_NUMBER + "\n");
        return;
    }
    validate(o);
    if (o.out) {
        if (fs.existsSync(o.out) && fs.readdirSync(o.out).length) fail("--out must be empty or absent: " + o.out);
        fs.mkdirSync(o.out, { recursive: true });
        const n = render(o, o.out, false);
        process.stdout.write("rendered=" + n.rendered + " copied=" + n.copied + " excluded=" + n.excluded + "\n");
        return;
    }
    // Standalone: render with versions and SRI off into a scratch tree beside
    // the artefact, fold it into one page, keep only the page.
    const work = o.standalone + ".work";
    fs.rmSync(work, { recursive: true, force: true });
    try {
        const n = render(o, work, true);
        const log = (m) => process.stderr.write("  " + m + "\n");
        const page = standalone.fold(work, siteOrigin(o), log);
        if (page.includes("{{")) fail("the artefact still contains '{{'");
        fs.writeFileSync(o.standalone, page);
        process.stdout.write("rendered=" + n.rendered + " copied=" + n.copied + " excluded=" + n.excluded + "\n");
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
}

try {
    main();
} catch (e) {
    fail(e.message);
}
