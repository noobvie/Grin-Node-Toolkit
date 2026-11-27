// Notices screen: scheduled banners shown under the header of the public pages.
// Times are UTC, typed as "YYYY-MM-DD HH:MM". The text is plain text; every
// string reaches the page through textContent.

import { api } from "../api.js";
import { badge, btn, buildTable } from "../table.js";
import { act, clear, confirmAction, el, formDialog, toast, utc } from "../ui.js";

const PAGES = ["stats", "index", "ecosystem"];
const PAGE_LABEL = { stats: "Network Stats", index: "Peer Map", ecosystem: "Ecosystem" };
const STATUS_KIND = { active: "good", scheduled: "warn", expired: "muted" };

let root;

function isoMinutes(ts) {
  return ts ? new Date(ts * 1000).toISOString().slice(0, 16).replace("T", " ") : "";
}

async function edit(row) {
  const now = Math.floor(Date.now() / 1000);
  const fields = [
    { name: "text", label: "Text (plain text, up to 300 characters)", type: "textarea", required: true,
      maxlength: 300, value: row ? row.text : "" },
    { name: "level", label: "Level", type: "select", options: ["info", "warn"], value: row ? row.level : "info" },
    ...PAGES.map((p) => ({ name: "page_" + p, label: "Show on " + PAGE_LABEL[p], type: "checkbox",
      value: row ? row.pages.includes(p) : true })),
    { name: "start", label: "Starts (UTC)", value: isoMinutes(row ? row.start_ts : now), required: true,
      hint: "Format 2026-12-01 09:00. Leave as it is to start now." },
    { name: "end", label: "Ends (UTC)", value: row ? isoMinutes(row.end_ts) : "", required: true,
      hint: "Required, so a notice never stays up forever." },
  ];
  const v = await formDialog(row ? "Edit notice" : "New notice", fields, "Save");
  if (!v) return;
  const res = await act("POST", "notices/save", {
    id: row ? row.id : null,
    text: v.text,
    level: v.level,
    pages: PAGES.filter((p) => v["page_" + p]),
    start: v.start,
    end: v.end,
  });
  if (res.ok) {
    toast("Notice saved.", "ok");
    await reload();
  }
}

async function remove(row) {
  if (!(await confirmAction("Delete notice", "Delete this notice? It disappears from the pages at once.", "Delete", true))) return;
  const res = await act("POST", "notices/delete", { id: row.id });
  if (res.ok) {
    toast("Notice deleted. Undo it from the Audit screen.", "ok");
    await reload();
  }
}

function draw(rows) {
  const box = root.querySelector("#notice-table");
  clear(box);
  box.append(buildTable([
    { label: "Status", cell: (r) => badge(r.status, STATUS_KIND[r.status] || "") },
    { label: "Level", cell: (r) => badge(r.level, r.level === "warn" ? "warn" : "") },
    { label: "Text", cls: "c-msg", cell: (r) => r.text },
    { label: "Pages", cell: (r) => r.pages.map((p) => PAGE_LABEL[p]).join(", ") },
    { label: "Window", cell: (r) => utc(r.start_ts) + " → " + utc(r.end_ts) },
    { label: "Actions", cls: "actions", cell: (r) => [btn("Edit", () => edit(r)), btn("Delete", () => remove(r), "danger")] },
  ], rows, { empty: "No notices yet." }));
}

async function reload() {
  const { status, data } = await api("GET", "notices");
  if (status !== 200) {
    if (status !== 401) toast(data.message || "Could not load the notices.", "bad");
    return;
  }
  draw(data.rows);
}

export async function mount(container) {
  root = container;
  clear(root);
  root.append(
    el("h1", { text: "Notices" }),
    el("p", { class: "hint", text: "A banner under the page header, shown only between its start and end (UTC). Plain text only." }),
    el("div", { class: "form-actions" }, btn("+ New notice", () => edit(null))),
    el("div", { id: "notice-table" }));
  await reload();
}
