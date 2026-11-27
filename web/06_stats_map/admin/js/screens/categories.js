// Categories screen: rename (display name only) and reorder with up/down
// buttons, which work on a phone as well as with a mouse.

import { api } from "../api.js";
import { badge, btn } from "../table.js";
import { act, clear, el, formDialog, toast } from "../ui.js";

let root;
let rows = [];
let dirty = false;

async function reload() {
  const { status, data } = await api("GET", "categories");
  if (status !== 200) {
    if (status !== 401) toast(data.message || "Could not load the categories.", "bad");
    return;
  }
  rows = data.rows;
  dirty = false;
  draw();
}

function move(i, delta) {
  const j = i + delta;
  if (j < 0 || j >= rows.length) return;
  [rows[i], rows[j]] = [rows[j], rows[i]];
  dirty = true;
  draw();
  const focus = root.querySelectorAll(".cat-row")[j];
  if (focus) focus.querySelector(delta < 0 ? ".up" : ".down").focus();
}

async function rename(row) {
  const values = await formDialog("Rename category", [
    { name: "display", label: "Shown on the page as", value: row.display || row.name, required: true, maxlength: 60,
      hint: "Listings keep their category. Only the heading changes. Clear it back to “" + row.name + "” to undo." },
  ], "Rename");
  if (!values) return;
  const display = values.display.trim() === row.name ? "" : values.display;
  const res = await act("POST", "categories/rename", { name: row.name, display });
  if (res.ok) {
    toast("Category renamed.", "ok");
    await reload();
  }
}

async function save() {
  const res = await act("POST", "categories/order", { order: rows.map((r) => r.name) });
  if (res.ok) {
    toast(res.data.changed ? "Order saved." : "Order unchanged.", "ok");
    await reload();
  } else if (res.status === 409) {
    await reload();
  }
}

function draw() {
  const list = root.querySelector("#cat-list");
  clear(list);
  rows.forEach((row, i) => {
    list.append(el("li", { class: "cat-row" },
      el("div", { class: "cat-main" },
        el("strong", { text: row.shown }),
        row.display ? el("span", { class: "hint", text: " (key: " + row.name + ")" }) : null,
        row.locked ? badge("fixed name", "muted", "The public page's script keys on this name") : null,
        el("span", { class: "hint", text: " · " + row.count + " listing" + (row.count === 1 ? "" : "s") })),
      el("div", { class: "actions" },
        el("button", { type: "button", class: "btn small up", "aria-label": "Move " + row.shown + " up", text: "↑",
          disabled: i === 0, onclick: () => move(i, -1) }),
        el("button", { type: "button", class: "btn small down", "aria-label": "Move " + row.shown + " down", text: "↓",
          disabled: i === rows.length - 1, onclick: () => move(i, 1) }),
        row.locked ? null : btn("Rename", () => rename(row)))));
  });
  const saveBtn = root.querySelector("#cat-save");
  saveBtn.disabled = !dirty;
  root.querySelector("#cat-dirty").textContent = dirty ? "Unsaved order." : "";
}

export async function mount(container) {
  root = container;
  clear(root);
  root.append(
    el("h1", { text: "Categories" }),
    el("p", { class: "hint", text: "The page shows categories in this order. Renaming changes the heading only; the shipped list is never edited." }),
    el("ul", { id: "cat-list", class: "cat-list" }),
    el("div", { class: "form-actions" },
      el("button", { id: "cat-save", type: "button", class: "btn", text: "Save order", onclick: save }),
      el("span", { id: "cat-dirty", class: "hint", role: "status" })));
  await reload();
}
