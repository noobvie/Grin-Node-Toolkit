"use strict";
// The PHP behaviours the published bytes depend on, reproduced exactly.
// Each one is checked against vectors recorded from PHP 8.4 (build/test/vectors/).
// Only what the templates use is here; anything outside it throws instead of
// guessing.

// htmlspecialchars($s, ENT_QUOTES), then ` → &#x60;  (encodeString)
function encodeString(s) {
    return String(s).replace(/[&<>"'`]/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;", "`": "&#x60;",
    })[c]);
}

// A backslash before " and \  (escapeString)
function escapeString(s) {
    return String(s).replace(/["\\]/g, "\\$&");
}

// json_encode with PHP's default flags: "/" → "\/", every non-ASCII UTF-16 unit
// → lowercase \uXXXX. JSON.stringify already matches PHP for the control
// characters and the short escapes (\b \f \n \r \t).
// One addition PHP does not make: the "<" of "<!--" or "<script" (any case)
// becomes \u003c. The JSON lands in inline <script>s, where "<!--<script" would
// stop the real "</script>" closing the element ("/" is already escaped, so
// "</script>" itself cannot occur). No input holds either, so this changes no
// published byte; it keeps one from being written.
function phpJson(value) {
    const out = JSON.stringify(value, (key, v) => {
        if (typeof v === "number" && !Number.isInteger(v)) {
            throw new Error("phpJson: non-integer number " + v + " (PHP float output is not reproduced)");
        }
        return v;
    });
    if (out === undefined) throw new Error("phpJson: value has no JSON form");
    return out.replace(/[\u0080-\uffff\/]/g, (c) =>
        c === "/" ? "\\/" : "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
        .replace(/<(?=!--|script)/gi, "\\u003c");
}

// json_encode, then & → &amp; and ' → &#39;  (escapeData, for data-* attributes in '…')
function escapeData(value) {
    return phpJson(value).replace(/&/g, "&amp;").replace(/'/g, "&#39;");
}

// vsprintf for the specifiers the templates use: %% and %N$s. Anything else
// throws, as PHP 8 does for a missing argument or an unknown specifier.
function vsprintf(format, args) {
    return String(format).replace(/%(?:(%)|([1-9][0-9]*)\$s|(.?))/g, (m, pct, n, other) => {
        if (pct) return "%";
        if (n !== undefined) {
            const i = Number(n) - 1;
            if (i >= args.length) throw new Error("vsprintf: missing argument " + n + " for " + JSON.stringify(format));
            return String(args[i]);
        }
        throw new Error("vsprintf: unsupported specifier " + JSON.stringify(m) + " in " + JSON.stringify(format));
    });
}

// sprintf("%.0F", $n) for the values it receives: integers, and "" (→ "0").
function sprintf0F(n) {
    if (n === "") return "0";
    if (!Number.isInteger(n)) throw new Error("sprintf0F: only integers or \"\" are reproduced, got " + JSON.stringify(n));
    return String(n);
}

// rawurlencode: RFC 3986 unreserved characters stay, everything else is %XX
// (uppercase) over the UTF-8 bytes. encodeURIComponent also leaves !'()* alone.
function rawurlencode(s) {
    return encodeURIComponent(String(s)).replace(/[!'()*]/g,
        (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

// strcmp() / strcoll() in the C locale: byte order of the UTF-8 encoding.
function byteCompare(a, b) {
    return Buffer.compare(Buffer.from(String(a), "utf8"), Buffer.from(String(b), "utf8"));
}

module.exports = { encodeString, escapeString, phpJson, escapeData, vsprintf, sprintf0F, rawurlencode, byteCompare };
