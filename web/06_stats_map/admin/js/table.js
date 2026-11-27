// Table builder shared by every screen. The table sits in a .table-wrap; below
// the phone breakpoint admin.css turns each row into a card, labelling every cell
// from its data-label, so the page never scrolls sideways.

import { el } from "./ui.js";

// columns: [{key, label, cls, cell(row) -> Node|string|array of them}]
export function buildTable(columns, rows, opts) {
  const o = opts || {};
  const head = el("tr", {}, columns.map((c) => el("th", { scope: "col", class: c.cls, text: c.label })));
  const body = el("tbody");
  for (const row of rows) {
    const tr = el("tr", { class: o.rowClass ? o.rowClass(row) : "" });
    for (const c of columns) {
      const value = c.cell(row);
      // el() flattens an array and turns strings into text nodes, never HTML.
      tr.append(el("td", { "data-label": c.label, class: c.cls }, value == null ? "" : value));
    }
    body.append(tr);
  }
  if (!rows.length) {
    body.append(el("tr", { class: "empty" }, el("td", { colspan: columns.length, text: o.empty || "Nothing here." })));
  }
  return el("div", { class: "table-wrap" }, el("table", {}, el("thead", {}, head), body));
}

export function badge(text, kind, title) {
  return el("span", { class: "badge " + (kind || ""), text, title });
}

export function btn(label, onclick, kind, title) {
  return el("button", { type: "button", class: "btn small " + (kind || ""), text: label, onclick, title });
}
