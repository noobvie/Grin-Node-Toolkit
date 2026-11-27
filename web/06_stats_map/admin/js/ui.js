// Shared UI helpers: DOM builder, toasts, dialogs and the mutation wrapper that
// asks for a fresh password (step-up) when the server says so. Every string
// reaches the page through textContent or an attribute value, never as HTML.

import { api } from "./api.js";

export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === false || v === null || v === undefined) continue;
    if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
    else if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (v === true) node.setAttribute(k, "");
    else node.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

export function utc(ts) {
  if (!ts) return "—";
  return new Date(ts * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export function ago(ts) {
  if (!ts) return "never";
  const s = Math.max(0, Math.round(Date.now() / 1000 - ts));
  if (s < 90) return "just now";
  if (s < 5400) return Math.round(s / 60) + " min ago";
  if (s < 129600) return Math.round(s / 3600) + " h ago";
  return Math.round(s / 86400) + " d ago";
}

export function shortUrl(url) {
  return String(url || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
}

// ── Toasts ────────────────────────────────────────────────────────────────────

export function toast(message, kind, undo) {
  const box = document.getElementById("toasts");
  if (!box) return;
  const item = el("div", { class: "toast " + (kind || "ok"), role: "status" }, el("span", { text: message }));
  if (undo) {
    item.append(el("button", { type: "button", class: "btn small", text: undo.label, onclick: () => {
      item.remove();
      undo.run();
    } }));
  }
  const close = el("button", { type: "button", class: "btn small ghost", "aria-label": "Dismiss", text: "×",
    onclick: () => item.remove() });
  item.append(close);
  box.append(item);
  setTimeout(() => item.remove(), undo ? 20000 : 6000);
}

// ── Dialogs ───────────────────────────────────────────────────────────────────

function openDialog(dialog) {
  document.body.append(dialog);
  dialog.addEventListener("close", () => dialog.remove());
  dialog.showModal();
}

// fields: [{name, label, type, value, hint, options, required, maxlength}]
// Resolves with {name: value} or null when cancelled.
export function formDialog(title, fields, submitLabel, intro) {
  return new Promise((resolve) => {
    let result = null;
    const msg = el("p", { class: "msg", role: "alert" });
    const form = el("form", { method: "dialog" });
    form.append(el("h2", { text: title }));
    if (intro) form.append(el("p", { class: "hint", text: intro }));
    const inputs = {};
    for (const f of fields) {
      let input;
      if (f.type === "select") {
        input = el("select", { name: f.name }, f.options.map((o) => el("option", { value: o, text: o })));
        input.value = f.value || f.options[0];
      } else if (f.type === "checkbox") {
        input = el("input", { type: "checkbox", name: f.name, checked: !!f.value });
      } else if (f.type === "textarea") {
        input = el("textarea", { name: f.name, rows: 3, maxlength: f.maxlength, required: f.required });
        input.value = f.value || "";
      } else {
        input = el("input", { name: f.name, type: f.type || "text", maxlength: f.maxlength,
          required: f.required, list: f.list, autocomplete: "off", inputmode: f.inputmode });
        input.value = f.value || "";
      }
      inputs[f.name] = input;
      const label = f.type === "checkbox"
        ? el("label", { class: "check" }, input, " ", f.label)
        : el("label", {}, f.label, input);
      form.append(label);
      if (f.hint) form.append(el("p", { class: "hint", text: f.hint }));
    }
    form.append(msg);
    const cancel = el("button", { type: "button", class: "btn ghost", text: "Cancel" });
    const ok = el("button", { type: "submit", class: "btn", text: submitLabel || "OK" });
    form.append(el("div", { class: "dialog-actions" }, cancel, ok));
    const dialog = el("dialog", {}, form);
    cancel.addEventListener("click", () => dialog.close());
    form.addEventListener("submit", () => {
      result = {};
      for (const f of fields) {
        const i = inputs[f.name];
        result[f.name] = f.type === "checkbox" ? i.checked : i.value;
      }
    });
    dialog.addEventListener("close", () => resolve(result));
    openDialog(dialog);
    const first = form.querySelector("input:not([type=checkbox]), textarea, select");
    if (first) first.focus();
  });
}

// buttons: [label, ...]; resolves with the clicked index, or -1 when dismissed.
export function choice(title, text, buttons, danger) {
  return new Promise((resolve) => {
    let picked = -1;
    const actions = el("div", { class: "dialog-actions" });
    const dialog = el("dialog", {}, el("h2", { text: title }), el("p", { text }), actions);
    buttons.forEach((label, i) => {
      const last = i === buttons.length - 1;
      actions.append(el("button", { type: "button",
        class: "btn" + (i === 0 ? " ghost" : "") + (last && danger ? " danger" : ""), text: label,
        onclick: () => { picked = i; dialog.close(); } }));
    });
    dialog.addEventListener("close", () => resolve(picked));
    openDialog(dialog);
  });
}

export async function confirmAction(title, text, label, danger) {
  return (await choice(title, text, ["Cancel", label], danger)) === 1;
}

// ── Mutations ─────────────────────────────────────────────────────────────────

async function askStepUp() {
  const values = await formDialog("Confirm your password", [
    { name: "password", label: "Password", type: "password", required: true },
    { name: "totp", label: "Authenticator code (if enrolled)", inputmode: "numeric", maxlength: 8 },
  ], "Confirm", "This action needs you to confirm your identity again.");
  if (!values) return false;
  const { status, data } = await api("POST", "stepup", values);
  if (status === 200 && data.ok) return true;
  toast(data.message || "Could not confirm.", "bad");
  return false;
}

// One API call. A 403 step_up_required opens the password dialog and retries
// once. Returns {ok, status, data}; failures are toasted unless `quiet`.
export async function act(method, path, body, quiet) {
  let res = await api(method, path, body);
  if (res.status === 403 && res.data.step_up_required) {
    if (!(await askStepUp())) return { ok: false, status: 403, data: res.data, cancelled: true };
    res = await api(method, path, body);
  }
  const ok = res.status >= 200 && res.status < 300 && res.data.ok !== false;
  if (!ok && !quiet) toast(res.data.message || "Request failed.", "bad");
  if (ok && res.data.rendered === false && res.data.render_error) toast(res.data.render_error, "warn");
  return { ok, status: res.status, data: res.data };
}
