"use strict";
// The resource table (site.json → files): what {{res}} / {{sri}} print and what
// the workers' FILES JSON carries.
//
//   versioned  whether the URL gets a ?<version> cache-buster. Off for URLs that
//              must stay fixed: the page itself, the service worker, the error
//              pages, robots.txt, the manifest.
//   cache      whether the service worker precaches it
//   sri        whether pages load it with an integrity attribute
//
// Neither the version nor the hash is stored: both come from the bytes, so
// editing a file can never ship a stale one. (Assets are served `immutable` for
// two years and checked against SRI — a forgotten hand-kept version meant every
// returning visitor got the old cached bytes against the new hash, and a wallet
// that did not boot.)
//
//   a plain file   version = the first 48 bits of sha256(its bytes), in decimal.
//                  An integer, not hex: scripts/service_worker.js compares
//                  versions with Number.prototype.toFixed().
//   a template     its output differs per deployment and two of them (the slate
//                  and output workers) embed this very table, so it cannot be
//                  hashed from its own output. Its version hashes the whole
//                  src/ tree, the renderer's own code and the build inputs
//                  instead (treeKey in build.js): any change anywhere busts
//                  every template, never too few.
//
// A standalone build prints neither versions nor hashes: everything is inlined,
// so there is no second request to cache-bust and no fetch to verify.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest();
// 48 bits: well inside Number.MAX_SAFE_INTEGER, so it survives JSON and JS intact.
const versionOf = (digest) => Math.max(1, digest.readUIntBE(0, 6));

class Resources {
    // templates: src paths rendered by the build; generated: output-only paths
    // (the error pages); treeKey: a digest of src/ and the build inputs.
    constructor(srcDir, files, { templates, generated = [], standalone, treeKey }) {
        this.srcDir = srcDir;
        this.files = files;
        this.standalone = standalone;
        this.rendered = new Set([...templates, ...generated]);
        this.treeKey = treeKey;
        this.cache = new Map();
        for (const [p, e] of Object.entries(files)) {
            if (!p.startsWith("./")) throw new Error("site.json files: path must start with ./: " + p);
            if (Object.keys(e).sort().join() !== "cache,sri,versioned") throw new Error("site.json files: " + p + " must have exactly versioned, cache, sri");
            if (![e.versioned, e.cache, e.sri].every((v) => typeof v === "boolean")) throw new Error("site.json files: versioned/cache/sri must be booleans: " + p);
            const rel = p.slice(2);
            // A rendered file's bytes differ per deployment, so no fixed hash can match them.
            if (e.sri && this.rendered.has(rel)) throw new Error("site.json files: a template cannot have sri: " + p);
            if (p !== "./" && !this.rendered.has(rel) && !fs.existsSync(path.join(srcDir, rel))) throw new Error("site.json files: no such file in src/: " + p);
            if (p === "./" && e.versioned) throw new Error("site.json files: ./ cannot be versioned");
        }
    }

    memo(key, fn) {
        if (!this.cache.has(key)) this.cache.set(key, fn());
        return this.cache.get(key);
    }

    sri(p) {
        return this.memo("sri " + p, () =>
            crypto.createHash("sha512").update(fs.readFileSync(path.join(this.srcDir, p.slice(2)))).digest("base64"));
    }

    // 0 = no ?version printed.
    version(p) {
        const e = this.files[p];
        if (this.standalone || !e || !e.versioned) return 0;
        return this.memo("ver " + p, () => this.rendered.has(p.slice(2))
            ? versionOf(sha256(Buffer.from("template\0" + p + "\0" + this.treeKey)))
            : versionOf(sha256(fs.readFileSync(path.join(this.srcDir, p.slice(2))))));
    }

    checksum(p) {
        const e = this.files[p];
        return this.standalone || !e || !e.sri ? null : this.sri(p);
    }

    // The path, plus ?<version> when it has one.
    resource(p) {
        const v = this.version(p);
        return p + (v !== 0 ? "?" + v : "");
    }

    // "sha512-<base64>" or "".
    integrity(p) {
        const c = this.checksum(p);
        return c === null ? "" : "sha512-" + c;
    }

    // The FILES table the page and the workers read, in its established shape and
    // key order. "Minified" is always false (no minified files exist) and stays
    // only because the service worker reads it.
    table() {
        const t = {};
        for (const p of Object.keys(this.files)) {
            t[p] = { Version: this.version(p), Cache: this.files[p].cache, Minified: false, Checksum: this.checksum(p) };
        }
        return t;
    }
}

module.exports = { Resources };
