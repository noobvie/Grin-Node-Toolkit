'use strict';
// The page-side half of the theme audit: one expression, evaluated in the wallet
// page, that reads computed styles and returns { findings }. A finding is
//   contrast  text, a field value or placeholder, or an icon glyph (::before /
//             ::after) under its floor against the background composited from
//             its ancestors (each gradient stop tried, the worst counted):
//             4.5:1 for text, 3:1 for large text and icon glyphs (WCAG 1.4.3,
//             1.4.11). Disabled controls are exempt, as WCAG exempts them.
//   violet    upstream's violet in a colour, background, border, gradient,
//             fill, stroke, outline or shadow.
//   teal      a teal background (a random wallet colour once filled the row).
//   light     a near-white background larger than 40x24 px (upstream's panels;
//             a toggle's knob is smaller).
//   leak      text painted inside the viewport under an ancestor that is
//             visibility: hidden.
//   inline    a colour set in an element's own style (a script's .css() or
//             style.x write): it outranks every stylesheet, so the theme cannot
//             restyle it. A value the theme should show is handed over as a
//             custom property instead (--wallet-color). Seen whatever colour it
//             is, unlike a contrast failure, which depends on the colour drawn.
//   scheme    the root's color-scheme is not dark: the browser then draws its
//             own parts (scrollbars, a select's list) light on the navy page.
//             Whole-page passes only.
// auditExpr() audits the whole body; auditExpr(selector) only the element
// matching selector and its descendants (the hover and focus passes).
function auditExpr(selector) {
	const scope = selector
		? '(() => { const r = document.querySelector(' + JSON.stringify(selector) + '); return r ? [r, ...r.querySelectorAll("*")] : []; })()'
		: 'document.querySelectorAll("body *")';
	return BODY.replace('for (const el of SCOPE) {', 'for (const el of ' + scope + ') {')
		.replace('const WHOLE_PAGE = WHOLE;', 'const WHOLE_PAGE = ' + !selector + ';');
}

const BODY = `(() => {
	const parse = (c) => {
		if (!c) return null;
		const m = c.match(/rgba?\\(([^)]+)\\)/);
		if (!m) return null;
		const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number);
		return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
	};
	const colorsIn = (s) => (s.match(/rgba?\\([^)]+\\)/g) || []).map(parse);
	const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
	const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
	const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
	const over = (top, under) => ({ r: top.r * top.a + under.r * (1 - top.a), g: top.g * top.a + under.g * (1 - top.a), b: top.b * top.a + under.b * (1 - top.a), a: 1 });
	const hex = (c) => '#' + [c.r, c.g, c.b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('') + (c.a !== undefined && c.a < 1 ? '/' + (+c.a).toFixed(2) : '');
	const hsl = (c) => {
		const r = c.r / 255, g = c.g / 255, b = c.b / 255, mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
		if (mx === mn) return { h: 0, s: 0, l };
		const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
		let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
		return { h: h * 60, s, l };
	};
	const violet = (c) => { if (!c || c.a < 0.15) return false; const x = hsl(c); return x.h >= 255 && x.h <= 320 && x.s > 0.35 && x.l > 0.18 && x.l < 0.85; };
	const teal = (c) => { if (!c || c.a < 0.15) return false; const x = hsl(c); return x.h >= 160 && x.h <= 200 && x.s > 0.35 && x.l > 0.2 && x.l < 0.6; };
	const path = (el) => {
		const out = [];
		for (let e = el; e && e !== document.body && out.length < 5; e = e.parentElement) {
			let s = e.tagName.toLowerCase();
			const cls = [...e.classList].filter((k) => !['translatable', 'hide', 'noFocus'].includes(k)).slice(0, 2);
			if (cls.length) s += '.' + cls.join('.');
			out.unshift(s);
		}
		return out.join(' > ');
	};
	const opacityOf = (el) => { let o = 1; for (let e = el; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity); return o; };
	// The background layers under el: own and ancestors' background-color + gradient stops, bottom-up composited.
	const backgrounds = (el) => {
		const layers = [];
		for (let e = el; e; e = e.parentElement) {
			const cs = getComputedStyle(e);
			const bg = parse(cs.backgroundColor);
			const grad = cs.backgroundImage && cs.backgroundImage.includes('gradient') ? colorsIn(cs.backgroundImage) : [];
			if (grad.length || (bg && bg.a > 0)) layers.push({ bg, grad, el: e });
			if (bg && bg.a >= 0.99 && !grad.length) break;
			if (e === document.body) break;
		}
		let base = [{ r: 8, g: 10, b: 22, a: 1 }];
		for (const L of layers.reverse()) {
			let next = base.map((b) => (L.bg && L.bg.a > 0 ? over(L.bg, b) : b));
			if (L.grad.length && L.el !== document.body) {
				const g = [];
				for (const b of next) for (const s of L.grad) g.push(over(s, b));
				next = g;
			}
			base = next;
		}
		return base;
	};
	const findings = [];
	const seen = new Set();
	const add = (kind, el, detail) => { const k = kind + '|' + path(el) + '|' + detail; if (seen.has(k)) return; seen.add(k); findings.push({ kind, path: path(el), detail, text: (el.innerText || el.value || el.placeholder || '').trim().slice(0, 40) }); };
	const visible = (el) => {
		if (!el.getClientRects().length) return false;
		const cs = getComputedStyle(el);
		if (cs.visibility === 'hidden' || cs.display === 'none') return false;
		const r = el.getBoundingClientRect();
		return r.width > 0 && r.height > 0;
	};
	const textOf = (el) => [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
	const check = (el, fg, label, sizeEl) => {
		if (el.closest('button:disabled, input:disabled, select:disabled, .disabled')) return;
		const op = opacityOf(el);
		if (op < 0.1) return;
		const cs = getComputedStyle(sizeEl || el);
		const px = parseFloat(cs.fontSize), bold = Number(cs.fontWeight) >= 700;
		const large = px >= 24 || (bold && px >= 18.66);
		const need = (large || /^::/.test(label)) ? 3 : 4.5;
		const bgs = backgrounds(el);
		const effFg = { ...fg, a: fg.a * op };
		let worst = Infinity, wbg = null;
		for (const b of bgs) { const c = over(effFg, b); const r = ratio(c, b); if (r < worst) { worst = r; wbg = b; } }
		if (worst < need) add('contrast', el, label + ' ' + hex(fg) + ' on ' + hex(wbg) + ' = ' + worst.toFixed(2) + ' (need ' + need + (op < 1 ? ', opacity ' + op.toFixed(2) : '') + ')');
	};
	for (const el of SCOPE) {
		if (['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE', 'BR'].includes(el.tagName)) continue;
		if (!visible(el)) continue;
		const cs = getComputedStyle(el);
		const op = opacityOf(el);
		if (op < 0.1) continue;
		const fg = parse(cs.color);
		const txt = textOf(el);
		if (txt && fg) check(el, fg, 'text');
		const q = el.getBoundingClientRect();
		if (txt && q.bottom > 0 && q.right > 0 && q.top < innerHeight && q.left < innerWidth) {
			for (let e = el.parentElement; e && e !== document.body; e = e.parentElement) {
				if (getComputedStyle(e).visibility !== 'hidden') continue;
				add('leak', el, 'visible text inside a visibility:hidden ' + e.tagName.toLowerCase() + '.' + [...e.classList].join('.'));
				break;
			}
		}
		if (['INPUT', 'TEXTAREA'].includes(el.tagName) && el.type !== 'radio' && el.type !== 'checkbox') {
			if (el.value && fg) check(el, fg, 'value');
			else if (el.placeholder) { const p = parse(getComputedStyle(el, '::placeholder').color); if (p) check(el, p, 'placeholder'); }
		}
		for (const pe of ['::before', '::after']) {
			const ps = getComputedStyle(el, pe);
			if (ps.content && ps.content !== 'none' && ps.content !== 'normal' && ps.content !== '""' && ps.display !== 'none') {
				const pc = parse(ps.color);
				if (pc && ps.content.replace(/"/g, '').trim()) check(el, pc, pe, el);
				for (const c of [parse(ps.backgroundColor), ...colorsIn(ps.backgroundImage || ''), parse(ps.color), parse(ps.borderTopColor)]) if (violet(c)) add('violet', el, pe + ' ' + hex(c));
			}
		}
		const r = el.getBoundingClientRect();
		const bg = parse(cs.backgroundColor);
		for (const [prop, c] of [['color', fg], ['background', bg], ['border', cs.borderTopWidth !== '0px' && cs.borderTopStyle !== 'none' ? parse(cs.borderTopColor) : null], ['fill', parse(cs.fill)], ['stroke', cs.stroke !== 'none' ? parse(cs.stroke) : null], ['outline', cs.outlineStyle !== 'none' ? parse(cs.outlineColor) : null], ['shadow', colorsIn(cs.boxShadow || '')[0]], ...colorsIn(cs.backgroundImage || '').map((c) => ['gradient', c])]) {
			if (violet(c)) add('violet', el, prop + ' ' + hex(c));
			if (teal(c) && prop === 'background') add('teal', el, prop + ' ' + hex(c));
		}
		if (bg && bg.a > 0.5 && lum(bg) > 0.8 && r.width > 40 && r.height > 24) add('light', el, 'background ' + hex(bg));
		for (let i = 0; i < el.style.length; i++) {
			const p = el.style[i], val = el.style.getPropertyValue(p);
			if (p.startsWith('--') || !val) continue;
			if (/(^|-)color$|^(fill|stroke|box-shadow|text-shadow)$/.test(p) || (p === 'background-image' && val.includes('gradient'))) add('inline', el, p + ': ' + val);
		}
	}
	const WHOLE_PAGE = WHOLE;
	if (WHOLE_PAGE) {
		const scheme = getComputedStyle(document.documentElement).colorScheme;
		if (!/\\bdark\\b/.test(scheme)) add('scheme', document.documentElement, 'color-scheme "' + scheme + '": the browser draws its own parts light');
	}
	return { findings };
})()`;

module.exports = { auditExpr };
