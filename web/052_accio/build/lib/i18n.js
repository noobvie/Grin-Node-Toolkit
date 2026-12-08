"use strict";
// The translation catalogs (src/i18n/<id>.json) and the lookups the templates
// need. The catalogs hold the final strings: a lookup rewrites nothing, and a
// template names the key exactly as the catalogs spell it.
const fs = require("fs");
const path = require("path");
const php = require("./php_compat.js");
const { assertJsSafe } = require("./template.js");

const DEFAULT_LANGUAGE = "en-US";
// A text that is only a placeholder ("%1$s") is its own translation.
const PLACEHOLDER = /^%[1-9]\d*\$s$/;
const INTEGER_LIKE = /^(0|-?[1-9][0-9]*)$/;

// JavaScript objects put integer-like keys first whatever order they were
// written in; PHP arrays do not. Such a key would silently reorder a catalog,
// and the order is published (scripts/languages.js), so it is refused.
function assertNoIntegerKeys(obj, where) {
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return;
    for (const k of Object.keys(obj)) {
        if (INTEGER_LIKE.test(k)) throw new Error(where + ": integer-like key " + JSON.stringify(k) + " (JSON reorders it)");
        assertNoIntegerKeys(obj[k], where + "." + k);
    }
}

// Every key and string of a catalog can reach a js escape (the boot scripts'
// per-language cases, scripts/languages.js is JSON and safe by itself), so each
// one is checked here, where the language and key can be named.
function assertStringsJsSafe(obj, where) {
    if (typeof obj === "string") { assertJsSafe(obj, where); return; }
    if (obj === null || typeof obj !== "object") return;
    for (const [k, v] of Object.entries(obj)) {
        assertJsSafe(k, where + " key " + JSON.stringify(k));
        assertStringsJsSafe(v, where + " " + JSON.stringify(k));
    }
}

function load(srcDir) {
    const dir = path.join(srcDir, "i18n");
    const catalogs = {};
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
        const id = f.slice(0, -5);
        const c = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
        assertNoIntegerKeys(c, "i18n/" + f);
        assertStringsJsSafe(c, id);
        if (!c.Constants || typeof c.Constants.Language !== "string") throw new Error("i18n/" + f + ": no Constants.Language");
        catalogs[id] = c;
    }
    if (!catalogs[DEFAULT_LANGUAGE]) throw new Error("i18n/: no " + DEFAULT_LANGUAGE + ".json");
    // One order everywhere (menu, hreflang, languages.js): the UTF-8 bytes of
    // each catalog's own language name — the order PHP's strcoll() gave in the
    // C locale, on every box.
    const order = Object.keys(catalogs).sort((a, b) =>
        php.byteCompare(catalogs[a].Constants.Language, catalogs[b].Constants.Language));
    return new I18n(catalogs, order);
}

class I18n {
    constructor(catalogs, order) {
        this.catalogs = catalogs;
        this.order = order;
    }

    // getTranslatedTypeValue: the language, then its Fallback, then en-US.
    lookup(type, value, language) {
        if (type === "Text" && PLACEHOLDER.test(value)) return { result: value, language };
        for (;;) {
            const c = this.catalogs[language];
            if (c) {
                if (c[type] && Object.prototype.hasOwnProperty.call(c[type], value)) return { result: c[type][value], language };
                if (language !== DEFAULT_LANGUAGE && c.Constants && c.Constants.Fallback !== undefined) language = c.Constants.Fallback;
                else if (language !== DEFAULT_LANGUAGE) language = DEFAULT_LANGUAGE;
                else return { result: type === "Constants" ? "" : value, language };
            } else if (language !== DEFAULT_LANGUAGE) {
                language = DEFAULT_LANGUAGE;
            } else {
                return { result: type === "Constants" ? "" : value, language };
            }
        }
    }

    constant(name, language) {
        return this.lookup("Constants", name, language).result;
    }

    // getTranslation: an argument may be a function of (language, text), as
    // number() returns.
    translate(text, args, language) {
        const t = this.lookup("Text", text, language);
        const resolved = (args || []).map((a) => (typeof a === "function" ? a(t.language, text) : a));
        return php.vsprintf(t.result, resolved);
    }

    // getNumberTranslation for the only values it is ever given: integers (years,
    // HTTP codes) and "" (a page with no number). Every catalog's locale formats
    // an integer with grouping off as its plain ASCII decimal (recorded from PHP
    // intl for all six, build/test/vectors/escapes.json).
    static number(n) {
        if (n === "") return () => "";
        if (!Number.isInteger(n)) throw new Error("number translation: only integers are reproduced, got " + JSON.stringify(n));
        return () => String(n);
    }

    // The catalogs keyed by identifier, in the published order.
    ordered() {
        const o = {};
        for (const id of this.order) o[id] = this.catalogs[id];
        return o;
    }

    // getLanguageCurrencies: the price currencies, then each catalog's own, unique, byte order.
    currencies(base) {
        const list = base.slice();
        for (const id of this.order) {
            const cur = this.catalogs[id].Constants.Currency;
            if (cur !== undefined && !list.includes(cur)) list.push(cur);
        }
        return list.sort(php.byteCompare);
    }

    // getTransactionContributors, PHP array semantics included: a list entry
    // gets the next integer key, a map entry ("name" => link) is stored as
    // link => name. Returns [key, name] pairs; an integer key means "no link".
    contributors() {
        const pairs = [];
        let nextInt = 0;
        const values = () => pairs.map((p) => p[1]);
        for (const id of this.order) {
            const c = this.catalogs[id].Contributors;
            if (c === undefined) continue;
            if (Array.isArray(c)) {
                for (const link of c) {
                    if (!values().includes(link)) pairs.push([nextInt++, link]);
                }
            } else {
                for (const [name, link] of Object.entries(c)) {
                    if (values().includes(name)) continue;
                    const at = pairs.findIndex((p) => p[0] === link);
                    if (at === -1) pairs.push([link, name]);
                    else pairs[at][1] = name;
                }
            }
        }
        // uasort: stable since PHP 8, by value, C-locale order.
        return pairs.map((p, i) => [p, i]).sort((a, b) => php.byteCompare(a[0][1], b[0][1]) || a[1] - b[1]).map((x) => x[0]);
    }
}

module.exports = { load, I18n, DEFAULT_LANGUAGE };
