"use strict";
// The named logic blocks a template calls with {{frag.raw "name"}}: loops over
// the catalogs, the copyright years, the address scheme. Each returns finished
// text and escapes its own parts — that is why `raw` is allowed for them.
//
// ctx: { i18n, res, site, lang, year, server: { https, domain, onion, origin }, page, srcDir }
//   lang  the build language — always en-US: language is switched client-side
//         from scripts/languages.js, so one render serves every visitor
//   page  the error page being rendered (errors/pages.json), else undefined
const fs = require("fs");
const path = require("path");
const { encodeString: html, escapeString, escapeData, sprintf0F } = require("./php_compat.js");
const { I18n } = require("./i18n.js");
const { assertJsSafe } = require("./template.js");

// The js escape for fragment strings, with the same refusal as a js tag (template.js).
const js = (s, where) => escapeString(assertJsSafe(s, where));

const num = I18n.number;
const t = (ctx, text, args, lang) => ctx.i18n.translate(text, args || [], lang || ctx.lang);

// urlencode() of a language identifier. Identifiers are letters and "-", which
// urlencode leaves alone; anything else is refused rather than encoded wrongly.
const urlId = (id) => {
    if (!/^[A-Za-z-]+$/.test(id)) throw new Error("language identifier needs URL encoding: " + JSON.stringify(id));
    return id;
};

// One `case "<id>":` per language, in the catalogs' order.
const perLanguage = (ctx, body) =>
    ctx.i18n.order.map((id) => 'case "' + js(id, "language id") + '":' + body(id) + "break;").join("");
// A translation printed inside a JS string, named by language and key if refused.
const jsT = (ctx, key, args, id) => js(t(ctx, key, args, id), id + " " + JSON.stringify(key));

const titleCase = (ctx) => (id) => 'document["title"] = "' + jsT(ctx, "Accio", [], id) + '";';
const loadingCase = (ctx) => (id) => 'loadingDisplayText["innerHTML"] = escapeHtml("' + jsT(ctx, "Loading…", [], id) + '");';
const pageTitleCase = (ctx) => (id) => 'document["title"] = "' + jsT(ctx, ctx.page.title, [num(ctx.page.title_argument)], id) + '";';
const pageErrorCase = (ctx) => (id) => 'messageDisplayHeader["innerHTML"] = escapeHtml("' + jsT(ctx, ctx.page.error, [num(ctx.page.error_argument)], id) + '");';
const messageText = (ctx, key, id) => 'messageDisplayText["innerHTML"] = escapeHtml("' + jsT(ctx, key, [], id) + '");';

// The literal script between the PHP blocks of the maintenance branch, kept
// byte for byte: an app and a site get different wording.
const MAINTENANCE_CASE = {
    before: "\t".repeat(14) + "\n" + "\t".repeat(15) + "// Check if is an app\n" + "\t".repeat(15) + "if(isApp() === true) {\n" +
        "\t".repeat(15) + "\n" + "\t".repeat(16) + "// Set message display text to language's translation\n" + "\t".repeat(16),
    middle: "\t".repeat(15) + "}\n" + "\t".repeat(15) + "\n" + "\t".repeat(15) + "// Otherwise\n" + "\t".repeat(15) + "else {\n" +
        "\t".repeat(15) + "\n" + "\t".repeat(16) + "// Set message display text to language's translation\n" + "\t".repeat(16),
    after: "\t".repeat(15) + "}\n" + "\t".repeat(14) + "\n" + "\t".repeat(14),
};
const pageMessageCase = (ctx) => (id) => ctx.page.maintenance
    ? MAINTENANCE_CASE.before + messageText(ctx, "This app is currently down for maintenance.", id) +
      MAINTENANCE_CASE.middle + messageText(ctx, "This site is currently down for maintenance.", id) + MAINTENANCE_CASE.after
    : messageText(ctx, ctx.page.message, id);

const na = (ctx) => '<li><span class="translatable" data-text="' + html("N/A") + '">' + html(t(ctx, "N/A")) + "</span></li>";

// escapeText: a literal % in a text that goes through vsprintf.
const escapeText = (s) => s.replace(/%/g, "%%");

function years(ctx) {
    const cy = ctx.site.constants.COPYRIGHT_YEAR;
    return cy < ctx.year ? [cy, ctx.year] : [cy];
}

const F = {
    alternate_links(ctx) {
        return ctx.i18n.order.map((id) => {
            const href = ctx.server.origin + "/?Language=" + urlId(id);
            let s = '<link rel="alternate" hreflang="' + html(id) + '" href="' + href + '">';
            const ext = ctx.i18n.catalogs[id].Constants["Extension Locale Code"];
            if (ext !== undefined && ext !== id) s += '<link rel="alternate" hreflang="' + html(ext) + '" href="' + href + '">';
            return s;
        }).join("");
    },

    title_cases: (ctx) => perLanguage(ctx, titleCase(ctx)),
    loading_cases: (ctx) => perLanguage(ctx, loadingCase(ctx)),
    page_title_cases: (ctx) => perLanguage(ctx, pageTitleCase(ctx)),
    page_error_cases: (ctx) => perLanguage(ctx, pageErrorCase(ctx)),
    page_message_cases: (ctx) => perLanguage(ctx, pageMessageCase(ctx)),

    // <meta> copyright pair: "<COPYRIGHT_YEAR>–<year>" once the build year is past COPYRIGHT_YEAR.
    copyright_meta(ctx) {
        const y = years(ctx);
        const args = escapeData(y.map(sprintf0F));
        const nums = y.map(num);
        if (y.length === 2) {
            return '<meta class="translatable" name="dcterms.dateCopyrighted" data-text="' + html("%1$s–%2$s") + "\" data-arguments='" + args + "' content=\"" + html(t(ctx, "%1$s–%2$s", nums)) + '">' +
                '<meta class="translatable" name="dcterms.rights" data-text="' + html("© %1$s–%2$s Noobvie. Includes code © 2022–2026 Nicolas Flamel, MIT License.") + "\" data-arguments='" + args + "' content=\"" + html(t(ctx, "© %1$s–%2$s Noobvie. Includes code © 2022–2026 Nicolas Flamel, MIT License.", nums)) + '">';
        }
        return '<meta class="translatable" name="dcterms.dateCopyrighted" data-text="' + html("%1$s") + "\" data-arguments='" + args + "' content=\"" + html(t(ctx, "%1$s", nums)) + '">' +
            '<meta class="translatable" name="dcterms.rights" data-text="' + html("© %1$s Noobvie. Includes code © 2022–2026 Nicolas Flamel, MIT License.") + "\" data-arguments='" + args + "' content=\"" + html(t(ctx, "© %1$s Noobvie. Includes code © 2022–2026 Nicolas Flamel, MIT License.", nums)) + '">';
    },

    copyright_paragraph(ctx) {
        const y = years(ctx);
        const key = y.length === 2 ? "© %1$s–%2$s Noobvie. Includes code © 2022–2026 Nicolas Flamel, MIT License." : "© %1$s Noobvie. Includes code © 2022–2026 Nicolas Flamel, MIT License.";
        return '<p class="copyright translatable" data-text="' + html(key) + "\" data-arguments='" + escapeData(y.map(sprintf0F)) + "'>" + html(t(ctx, key, y.map(num))) + "</p>";
    },

    language_options(ctx) {
        return ctx.i18n.order.map((id) => '<option value="' + html(id) + '"' +
            (ctx.lang === id ? ' selected="selected" disabled="disabled"' : "") + ">" +
            html(ctx.i18n.catalogs[id].Constants.Language) + "</option>").join("");
    },

    // `up`: the error pages live one directory down, so their image paths get a leading ".".
    language_buttons: (ctx) => languageButtons(ctx, ""),
    language_buttons_errors: (ctx) => languageButtons(ctx, "."),

    currency_options(ctx) {
        return ctx.i18n.currencies(ctx.site.price_currencies)
            .map((c) => '<option value="' + html(c) + '">' + html(c) + "</option>").join("");
    },

    // The "Displayed Address Type" option names the scheme the site is served over.
    scheme_label_key: (ctx) => html(ctx.server.https ? "HTTPS" : "HTTP"),
    scheme_label_text: (ctx) => html(t(ctx, ctx.server.https ? "HTTPS" : "HTTP")),

    version_changes_list(ctx) {
        const changes = ctx.site.constants.VERSION_CHANGES;
        if (changes.length === 0) return na(ctx);
        return changes.map((v) => '<li><span class="translatable contextMenu" data-text="' + html(escapeText(v)) + '">' +
            html(t(ctx, escapeText(v))) + "</span></li>").join("");
    },

    version_changes_js(ctx) {
        return ctx.site.constants.VERSION_CHANGES.map((v) => '"' + js(v, "site.json constants.VERSION_CHANGES") + '",').join("");
    },

    contributors_list(ctx) {
        const list = ctx.i18n.contributors();
        if (list.length === 0) return na(ctx);
        return list.map(([link, name]) => Number.isInteger(link)
            ? '<li><span class="contextMenu">' + html(name) + "</span></li>"
            : '<li><a class="contextMenu" href="' + html(link) + '" referrerpolicy="same-origin" target="_blank" rel="nofollow noopener noreferrer">' + html(name) + "</a></li>").join("");
    },

    attributions_empty: (ctx) => (Object.keys(ctx.site.attributions).length === 0 ? na(ctx) : ""),

    // A JS expression: the fixed address when the build knows it, otherwise
    // whatever host the page was loaded from.
    https_server_address: (ctx) => (ctx.server.https ? '"' + js("https://" + ctx.server.domain, "--domain") + '"' : HOST_EXPR),
    tor_server_address: (ctx) => (ctx.server.onion ? '"' + js("http://" + ctx.server.onion, "--onion") + '"' : HOST_EXPR),

    // ── error pages (errors/_layout.html, one render per errors/pages.json entry)
    page_title_arguments: (ctx) => escapeData([sprintf0F(ctx.page.title_argument)]),
    page_error_arguments: (ctx) => escapeData([sprintf0F(ctx.page.error_argument)]),
    page_title_text: (ctx) => html(t(ctx, ctx.page.title, [num(ctx.page.title_argument)])),
    page_error_text: (ctx) => html(t(ctx, ctx.page.error, [num(ctx.page.error_argument)])),
    page_message_text: (ctx) => html(t(ctx, ctx.page.message)),
    // The maintenance page's extra script (an app and a site word it differently).
    maintenance_script: (ctx) => (ctx.page.maintenance ? fs.readFileSync(path.join(ctx.srcDir, "errors/_maintenance.html"), "utf8") : ""),
};

const HOST_EXPR = '"http" + ((location["protocol"] === "https:") ? "s" : "") + "://" + location["hostname"]';

function languageButtons(ctx, up) {
    return ctx.i18n.order.map((id) => {
        const c = ctx.i18n.catalogs[id].Constants;
        return '<button data-language="' + html(id) + '"' + (ctx.lang === id ? ' disabled="disabled"' : "") +
            '><img src="' + up + html(ctx.res.resource(c.Image)) + '"><span>' + html(c.Language) + "</span></button>";
    }).join("");
}

function fragment(name, ctx) {
    if (!Object.prototype.hasOwnProperty.call(F, name)) throw new Error("unknown fragment '" + name + "'");
    return F[name](ctx);
}

module.exports = { fragment, names: Object.keys(F) };
