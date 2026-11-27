// Audit screen: every change, with undo per row and per batch. A row that changed
// again since is a conflict: the server refuses, and the screen offers a forced
// undo that discards the later change (asks for the password).

import { api } from "../api.js";
import { badge, btn, buildTable } from "../table.js";
import { act, choice, clear, confirmAction, el, toast, utc } from "../ui.js";

const PAGE = 50;
let root;
let rows = [];
let more = false;

async function load(append) {
  const before = append && rows.length ? "&before_id=" + rows[rows.length - 1].id : "";
  const { status, data } = await api("GET", "audit?limit=" + PAGE + before);
  if (status !== 200) {
    if (status !== 401) toast(data.message || "Could not load the log.", "bad");
    return;
  }
  rows = append ? rows.concat(data.rows) : data.rows;
  more = data.rows.length === PAGE;
  draw();
}

async function undo(path, body, what) {
  let res = await act("POST", path, body, true);
  if (!res.ok && res.data && res.data.conflict) {
    const pick = await choice("Changed since",
      res.data.message + " Forcing the undo discards the later change.",
      ["Cancel", "Force undo"], true);
    if (pick !== 1) return;
    res = await act("POST", path, Object.assign({}, body, { force: true }));
  } else if (!res.ok && !res.cancelled) {
    toast(res.data.message || "Request failed.", "bad");
  }
  if (res.ok) {
    toast(res.data.message || what + " undone.", "ok");
    await load(false);
  }
}

async function undoBatch(row) {
  if (await confirmAction("Undo a whole batch",
    "Undo all " + row.batch_size + " changes of this batch? It asks for your password.", "Undo batch", true)) {
    await undo("audit/undo_batch", { batch_id: row.batch_id }, "Batch");
  }
}

function changes(row) {
  if (!row.changes.length) return "";
  return el("ul", { class: "changes" }, row.changes.map((c) => el("li", {},
    el("code", { text: c.field }), ": ",
    c.before === null ? null : el("span", { class: "was", text: c.before }),
    c.before !== null && c.after !== null ? " → " : null,
    c.after === null ? null : el("span", { class: "now", text: c.after }))));
}

function rowActions(row) {
  const out = [];
  if (row.undone) out.push(badge("undone", "muted"));
  else if (row.undoable) out.push(btn("Undo", () => undo("audit/undo", { id: row.id }, "Change"), "",
    row.protected ? "A security setting: asks for your password" : undefined));
  if (row.batch_id && row.batch_size > 1 && !row.undone) out.push(btn("Undo batch (" + row.batch_size + ")", () => undoBatch(row), "danger"));
  return el("div", { class: "actions" }, out);
}

function draw() {
  const table = root.querySelector("#audit-table");
  clear(table);
  table.append(buildTable([
    { label: "When", cls: "c-checked", cell: (r) => utc(r.ts) },
    { label: "Who", cls: "c-src", cell: (r) => r.actor },
    { label: "Action", cls: "c-cat", cell: (r) => r.action },
    { label: "Target", cls: "c-name", cell: (r) => el("span", { class: "url", title: r.target, text: r.target }) },
    { label: "Change", cls: "c-badges", cell: changes },
    { label: "Actions", cls: "c-actions", cell: rowActions },
  ], rows, { empty: "Nothing has been changed yet.", rowClass: (r) => (r.undone ? "is-hidden" : "") }));
  root.querySelector("#audit-more").hidden = !more;
}

export async function mount(container) {
  root = container;
  rows = [];
  more = false;
  clear(root);
  root.append(
    el("h1", { text: "Audit log" }),
    el("p", { class: "hint", text: "Newest first, times in UTC. Undo puts the old values back and is logged too." }),
    el("div", { id: "audit-table" }),
    el("div", { class: "form-actions" },
      el("button", { id: "audit-more", type: "button", class: "btn ghost", text: "Load older", hidden: true,
        onclick: () => load(true) })));
  await load(false);
}
