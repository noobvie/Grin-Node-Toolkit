// Inbox screen: support messages, problem reports and system items. Message and
// contact text come from the public, so it only ever reaches the page through
// textContent (el's text / text nodes), never as HTML. A sender is a short hash.

import { api } from "../api.js";
import { badge, btn, buildTable } from "../table.js";
import { act, ago, clear, confirmAction, el, formDialog, shortUrl, toast, utc } from "../ui.js";

const STATUS_TABS = [["new", "New"], ["read", "Read"], ["archived", "Archived"], ["all", "All"]];
const KIND_TABS = [["all", "All types"], ["support", "Support"], ["report", "Reports"], ["system", "System"]];

let root;
let state = { status: "new", kind: "all", items: [], counts: {}, kinds: {}, blocks: [], hasMore: false };

async function reload(append) {
  let query = "inbox?status=" + state.status + "&kind=" + state.kind;
  if (append && state.items.length) query += "&before_id=" + state.items[state.items.length - 1].id;
  const { status, data } = await api("GET", query);
  if (status !== 200) {
    if (status !== 401) toast(data.message || "Could not load the inbox.", "bad");
    return;
  }
  state.items = append ? state.items.concat(data.items) : data.items;
  state.counts = data.counts;
  state.kinds = data.kinds;
  state.blocks = data.blocks;
  state.hasMore = data.has_more;
  draw();
  // The header badge counts unread items; keep it in step with what was just done.
  window.dispatchEvent(new CustomEvent("admin:badges"));
}

async function setStatus(item, status) {
  const res = await act("POST", "inbox/status", { id: item.id, status });
  if (res.ok) await reload();
}

async function remove(item) {
  if (!(await confirmAction("Delete message",
    "Delete this message for good? The audit log keeps a note that it was deleted, not its text.", "Delete", true))) return;
  const res = await act("POST", "inbox/delete", { id: item.id });
  if (res.ok) {
    toast("Message deleted.", "ok");
    await reload();
  }
}

async function blockSender(item) {
  const values = await formDialog("Block sender", [
    { name: "days", label: "Days", type: "number", value: "7", required: true, inputmode: "numeric" },
    { name: "reason", label: "Reason (optional)", maxlength: 200 },
  ], "Block", "Refuses new messages, reports and node submissions from sender " + item.sender +
    " for this many days (1–365).");
  if (!values) return;
  const res = await act("POST", "inbox/block", { id: item.id, days: Number(values.days), reason: values.reason });
  if (res.ok) {
    toast("Sender blocked until " + utc(res.data.expires_ts) + ".", "ok");
    await reload();
  }
}

async function unblock(block) {
  const res = await act("POST", "inbox/unblock", { id: block.id });
  if (res.ok) {
    toast("Sender unblocked.", "ok");
    await reload();
  }
}

function messageCell(item) {
  return el("div", {},
    el("div", { class: "msg-text", text: item.message }),
    item.contact ? el("div", { class: "hint msg-contact", text: "Contact: " + item.contact }) : null,
    item.listing_key ? el("div", { class: "hint" }, "Listing: ",
      el("a", { href: "#/listings?q=" + encodeURIComponent(shortUrl(item.listing_key)), text: shortUrl(item.listing_key) })) : null);
}

function actions(item) {
  const out = [];
  if (item.status === "new") out.push(btn("Mark read", () => setStatus(item, "read")));
  if (item.status !== "archived") out.push(btn("Archive", () => setStatus(item, "archived")));
  if (item.status !== "new") out.push(btn("Mark unread", () => setStatus(item, "new"), "ghost"));
  if ((item.kind === "report" || item.kind === "system") && item.listing_key) {
    out.push(el("a", { class: "btn small ghost", href: "#/listings?q=" + encodeURIComponent(shortUrl(item.listing_key)),
      text: "Open listing" }));
  }
  if (item.blockable && !item.blocked) out.push(btn("Block sender", () => blockSender(item), "ghost danger"));
  out.push(btn("Delete", () => remove(item), "danger"));
  return el("div", { class: "actions" }, out);
}

function senderCell(item) {
  if (!item.sender) return el("span", { class: "hint", text: item.kind === "system" ? "system" : "unknown" });
  return el("span", {}, el("code", { text: item.sender }), " ", item.blocked ? badge("blocked", "bad") : null);
}

function blocksList() {
  if (!state.blocks.length) return el("p", { class: "hint", text: "No senders blocked." });
  return buildTable([
    { label: "Sender", cls: "c-name", cell: (b) => el("code", { text: b.sender }) },
    { label: "Reason", cls: "c-cat", cell: (b) => b.reason },
    { label: "Until", cls: "c-checked", cell: (b) => utc(b.expires_ts) },
    { label: "Actions", cls: "c-actions", cell: (b) => btn("Unblock", () => unblock(b)) },
  ], state.blocks, {});
}

function tabs(list, current, count, onpick, label) {
  return el("div", { class: "tabs", role: "group", "aria-label": label },
    list.map(([value, text]) => {
      const n = count(value);
      return el("button", { type: "button", class: "btn small" + (value === current ? "" : " ghost"),
        "aria-pressed": value === current ? "true" : "false",
        text: text + (n === undefined ? "" : " (" + n + ")"), onclick: () => onpick(value) });
    }));
}

function draw() {
  const statusCount = (v) => (v === "all"
    ? Object.values(state.counts).reduce((a, b) => a + b, 0) : state.counts[v]);
  const kindCount = (v) => (v === "all"
    ? Object.values(state.kinds).reduce((a, b) => a + b, 0) : state.kinds[v]);
  const head = root.querySelector("#inbox-filters");
  clear(head);
  head.append(
    tabs(STATUS_TABS, state.status, statusCount, (v) => { state.status = v; reload(); }, "Filter by state"),
    tabs(KIND_TABS, state.kind, kindCount, (v) => { state.kind = v; reload(); }, "Filter by type"));
  const list = root.querySelector("#inbox-table");
  clear(list);
  list.append(buildTable([
    { label: "When", cls: "c-checked", cell: (i) => el("span", { title: utc(i.ts), text: ago(i.ts) }) },
    { label: "Type", cls: "c-status", cell: (i) => [badge(i.kind, i.kind === "report" ? "warn" : ""),
      i.status === "new" ? badge("new", "good") : null] },
    { label: "Message", cls: "c-msg", cell: messageCell },
    { label: "Sender", cls: "c-src", cell: senderCell },
    { label: "Actions", cls: "c-actions", cell: actions },
  ], state.items, { empty: "Nothing here.", rowClass: (i) => (i.status === "new" ? "" : "is-read") }));
  const more = root.querySelector("#inbox-more");
  clear(more);
  if (state.hasMore) more.append(btn("Load older", () => reload(true)));
  const bl = root.querySelector("#inbox-blocks");
  clear(bl);
  bl.append(blocksList());
}

export async function mount(container) {
  root = container;
  state = { status: "new", kind: "all", items: [], counts: {}, kinds: {}, blocks: [], hasMore: false };
  clear(root);
  root.append(
    el("h1", { text: "Inbox" }),
    el("p", { class: "hint", text: "Messages from the Support button (a listing picked in its “About” list makes a report). Nothing is emailed; this screen and the count in the header are the only notice." }),
    el("div", { id: "inbox-filters", class: "toolbar" }),
    el("div", { id: "inbox-table" }),
    el("div", { id: "inbox-more", class: "form-actions" }),
    el("h2", { text: "Blocked senders" }),
    el("div", { id: "inbox-blocks" }));
  await reload();
}
