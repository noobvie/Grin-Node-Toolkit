// Community screen: nodes submitted through the public form, the N-hour clean-up,
// domain blocks and the pause switch.

import { api } from "../api.js";
import { badge, btn, buildTable } from "../table.js";
import { act, ago, clear, confirmAction, el, shortUrl, toast, utc } from "../ui.js";

let root;
let data = { nodes: [], blocks: [], paused: false };

async function reload() {
  const { status, data: d } = await api("GET", "community");
  if (status !== 200) {
    if (status !== 401) toast(d.message || "Could not load the community nodes.", "bad");
    return;
  }
  data = d;
  draw();
}

async function undoBatch(batchId) {
  const res = await act("POST", "audit/undo_batch", { batch_id: batchId });
  if (res.ok) {
    toast("Undone.", "ok");
    await reload();
  }
}

function afterBatch(res, message) {
  const undo = res.data.batch_id
    ? { label: "Undo", run: () => undoBatch(res.data.batch_id) } : null;
  toast(message, "ok", undo);
}

async function mutate(path, body, message) {
  const res = await act("POST", path, body);
  if (res.ok) {
    toast(message, "ok");
    await reload();
  }
  return res;
}

async function removeNode(node) {
  if (await confirmAction("Remove node", "Remove " + shortUrl(node.url) + "? You can undo this from the Audit log.",
    "Remove", true)) await mutate("community/remove", { id: node.id }, "Node removed.");
}

function nodes() {
  const columns = [
    { label: "Network", cls: "c-net", cell: (n) => n.net },
    { label: "Node", cls: "c-name", cell: (n) => el("span", { class: "url", title: n.url, text: shortUrl(n.url) }) },
    { label: "Submitted", cls: "c-checked", cell: (n) => el("span", { title: utc(n.submitted_ts), text: ago(n.submitted_ts) }) },
    { label: "Status", cls: "c-status", cell: (n) => [
      n.verified ? badge("verified", "good") : badge("not verified", "muted"),
      n.fail_count ? badge(n.fail_count + " failed check" + (n.fail_count === 1 ? "" : "s"), "warn") : null] },
    { label: "Source", cls: "c-src", cell: (n) => n.source + (n.sender ? " · " + n.sender : "") },
    { label: "Actions", cls: "c-actions", cell: (n) => el("div", { class: "actions" },
      btn(n.verified ? "Unverify" : "Verify", () => mutate("community/verify", { id: n.id, verified: !n.verified },
        n.verified ? "Node unverified." : "Node verified.")),
      btn("Remove", () => removeNode(n), "danger")) },
  ];
  return buildTable(columns, data.nodes, { empty: "No community nodes." });
}

function blocksList() {
  const columns = [
    { label: "Domain", cls: "c-name", cell: (b) => b.value },
    { label: "Reason", cls: "c-cat", cell: (b) => b.reason || "" },
    { label: "Added", cls: "c-checked", cell: (b) => utc(b.created_ts) },
    { label: "Actions", cls: "c-actions", cell: (b) => btn("Unblock", () => mutate("community/unblock", { id: b.id }, "Domain unblocked.")) },
  ];
  return buildTable(columns, data.blocks, { empty: "No domains blocked." });
}

async function preview(ev) {
  ev.preventDefault();
  const hours = root.querySelector("#recent-hours").value;
  const { status, data: d } = await api("GET", "community/preview?hours=" + encodeURIComponent(hours));
  root.querySelector("#recent-preview").textContent = status === 200
    ? d.count + " unverified submission" + (d.count === 1 ? "" : "s") + " in the last " + d.hours + " h would be removed."
    : (d.message || "Could not count.");
  return status === 200 ? d.count : 0;
}

async function removeRecent(ev) {
  ev.preventDefault();
  const count = await preview(ev);
  const hours = root.querySelector("#recent-hours").value;
  if (!count) return;
  if (!(await confirmAction("Remove recent submissions",
    "Remove " + count + " unverified submission" + (count === 1 ? "" : "s") + " from the last " + hours +
    " hours? Verified nodes are kept. The whole batch can be undone.", "Remove " + count, true))) return;
  const res = await act("POST", "community/remove_recent", { hours: Number(hours) });
  if (res.ok) {
    afterBatch(res, res.data.removed + " node(s) removed.");
    await reload();
  }
}

async function blockDomain(ev) {
  ev.preventDefault();
  const f = ev.target;
  const res = await act("POST", "community/block", {
    domain: f.elements.domain.value, reason: f.elements.reason.value,
    remove_existing: f.elements.remove_existing.checked });
  if (res.ok) {
    f.reset();
    afterBatch(res, "Blocked " + res.data.block.value + (res.data.removed ? "; " + res.data.removed + " node(s) removed." : "."));
    await reload();
  }
}

async function togglePause() {
  await mutate("community/pause", { paused: !data.paused },
    data.paused ? "Submissions resumed." : "Submissions paused.");
}

function draw() {
  const pause = root.querySelector("#pause-box");
  clear(pause);
  pause.append(
    el("p", {}, data.paused ? badge("Submissions paused", "warn") : badge("Submissions open", "good"), " ",
      el("span", { class: "hint", text: data.paused
        ? "The public form answers “temporarily closed”. Support messages and reports are also held." : "Anyone can submit a node; it goes live unverified." })),
    el("button", { type: "button", class: "btn", text: data.paused ? "Resume submissions" : "Pause submissions", onclick: togglePause }));
  const list = root.querySelector("#node-table");
  clear(list);
  list.append(nodes());
  const bl = root.querySelector("#block-table");
  clear(bl);
  bl.append(blocksList());
}

export async function mount(container) {
  root = container;
  clear(root);
  const field = (label, input) => el("label", {}, label, input);
  root.append(
    el("h1", { text: "Community nodes" }),
    el("section", { class: "panel" }, el("h2", { text: "Submissions" }), el("div", { id: "pause-box" })),
    el("section", { class: "panel" },
      el("h2", { text: "Clean up a spam wave" }),
      el("p", { class: "hint", text: "Removes unverified nodes submitted through the form in the last N hours, as one batch you can undo. Asks for your password." }),
      el("form", { class: "inline-form", onsubmit: removeRecent },
        field("Last (hours)", el("input", { id: "recent-hours", type: "number", min: 1, max: 720, value: 24, required: true, inputmode: "numeric" })),
        el("button", { type: "button", class: "btn ghost", text: "Count", onclick: preview }),
        el("button", { type: "submit", class: "btn danger", text: "Remove…" })),
      el("p", { id: "recent-preview", class: "hint", role: "status" })),
    el("section", { class: "panel" },
      el("h2", { text: "Block a domain" }),
      el("p", { class: "hint", text: "Blocks the domain and all its subdomains from the submit form." }),
      el("form", { class: "grid-form", onsubmit: blockDomain },
        field("Domain", el("input", { name: "domain", required: true, maxlength: 253, autocomplete: "off", placeholder: "spam.example" })),
        field("Reason (optional)", el("input", { name: "reason", maxlength: 200, autocomplete: "off" })),
        el("label", { class: "check" }, el("input", { type: "checkbox", name: "remove_existing" }), " Also remove what it already submitted (asks for your password)"),
        el("div", { class: "form-actions" }, el("button", { type: "submit", class: "btn", text: "Block domain" }))),
      el("div", { id: "block-table" })),
    el("h2", { text: "Nodes" }),
    el("div", { id: "node-table" }));
  await reload();
}
