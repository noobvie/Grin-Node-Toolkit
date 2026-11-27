// Listings screen: one table of every ecosystem listing with its actions.

import { api } from "../api.js";
import { badge, btn, buildTable } from "../table.js";
import { act, ago, choice, clear, confirmAction, el, formDialog, shortUrl, toast, utc } from "../ui.js";

const FILTERS = [
  ["all", "All"], ["shipped", "Shipped"], ["local", "Local"], ["hidden", "Hidden"],
  ["caution", "With caution"], ["down", "Down"], ["review", "Needs review"],
  ["upstream", "Upstream changed"],
];

let state = { rows: [], categories: [], filter: "all", q: "" };
let root;

// Same states as the public page: "unstable" = failed once or twice after
// being up; the page shows it as down only after 3 failed checks in a row.
function status(row) {
  if (row.orphan) return badge("gone upstream", "warn");
  if (row.hidden) return badge("hidden", "muted");
  const up = Number.isFinite(row.uptime_7d) ? row.uptime_7d + "% over 7 days" : "";
  const title = [up, Number.isFinite(row.uptime_30d) ? row.uptime_30d + "% over 30 days" : ""]
    .filter(Boolean).join(" · ") || undefined;
  switch (row.state) {
    case "up": return badge("✓ up", "good", title);
    case "unstable": return badge("~ unstable", "warn", title);
    case "down": return badge("✗ down", "bad", title);
    default: return badge("not checked", "muted");
  }
}

// What the checks found that the operator should look at.
function needsReview(row) {
  return row.manual_expiry_soon || row.parked || !!row.redirects_to || row.unmaintained;
}

function badges(row) {
  const out = [];
  if (row.verified) out.push(badge("verified", "good"));
  if (row.caution) out.push(badge("caution", "warn", row.caution));
  if (row.upstream === "changed") out.push(badge("upstream changed", "warn"));
  if (row.upstream === "removed") out.push(badge("shipped entry removed", "warn"));
  if (row.manual_expiry_soon) {
    out.push(badge("manual date in " + Math.max(0, row.expiry_days) + " d", "warn",
      "The expiry shown is hand-typed (06_domains_exceptions.json). Check the registry and update the file."));
  } else if (row.expiry_source === "manual") {
    out.push(badge("manual date", "muted", "Expiry from 06_domains_exceptions.json, not a live lookup."));
  }
  if (row.parked) out.push(badge("parked page", "bad", "The site showed a parked or for-sale page."));
  if (row.redirects_to) out.push(badge("redirects away", "warn", "Lands on " + row.redirects_to));
  if (row.unmaintained) out.push(badge("unmaintained", "muted", "No release or commit for over 12 months."));
  // One block, so on a phone the badges wrap inside the cell instead of
  // sitting side by side as separate items of the flex cell.
  return out.length ? el("div", { class: "badge-list" }, out) : "";
}

function matches(row) {
  const q = state.q.trim().toLowerCase();
  if (q && !(row.name + " " + row.url + " " + row.category).toLowerCase().includes(q)) return false;
  switch (state.filter) {
    case "shipped": return row.source === "shipped";
    case "local": return row.source === "local";
    case "hidden": return row.hidden;
    case "caution": return !!row.caution;
    case "down": return row.state === "down" || row.state === "unstable";
    case "review": return needsReview(row);
    case "upstream": return !!row.upstream;
    default: return true;
  }
}

async function reload() {
  const { status: code, data } = await api("GET", "listings");
  if (code === 200) {
    state.rows = data.rows;
    state.categories = data.categories;
    draw();
  } else if (code !== 401) {
    toast(data.message || "Could not load the listings.", "bad");
  }
}

async function run(path, body, okMessage) {
  const res = await act("POST", path, body);
  if (res.ok) {
    if (okMessage || res.data.message) toast(res.data.message || okMessage, "ok");
    await reload();
  }
  return res;
}

// A category the server thinks is a typo: let the operator pick.
async function withCategoryCheck(path, body) {
  let res = await act("POST", path, body, true);
  if (!res.ok && res.data && res.data.suggestion) {
    const pick = await choice("Category not recognised", res.data.message,
      ["Cancel", "Use “" + res.data.suggestion + "”", "Create “" + body.category + "”"]);
    if (pick < 1) return null;
    if (pick === 1) body = Object.assign({}, body, { category: res.data.suggestion });
    else body = Object.assign({}, body, { confirm_category: true });
    res = await act("POST", path, body);
  } else if (!res.ok) {
    toast(res.data.message || "Request failed.", "bad");
  }
  if (res.ok) await reload();
  return res;
}

async function editRow(row) {
  const values = await formDialog("Edit listing", [
    { name: "name", label: "Name", value: row.name, required: true, maxlength: 80 },
    { name: "category", label: "Category", value: row.category, required: true, list: "category-list",
      maxlength: 60 },
  ], "Save", row.source === "local"
    ? "To change a local listing's address, delete it and add it again."
    : "Stored as a local change. The shipped list is not edited.");
  if (values) await withCategoryCheck("listings/edit", { key: row.key, name: values.name, category: values.category });
}

async function cautionRow(row) {
  const values = await formDialog("Caution", [
    { name: "text", label: "One sentence shown under the listing", type: "textarea", value: row.caution,
      maxlength: 300, hint: "Leave empty to clear the caution." },
  ], "Save");
  if (values) await run("listings/caution", { key: row.key, text: values.text }, "Caution saved.");
}

async function deleteRow(row) {
  if (await confirmAction("Delete listing", "Delete “" + row.name + "”? You can undo this from the Audit log.",
    "Delete", true)) await run("listings/delete", { key: row.key }, "Listing deleted.");
}

async function revertRow(row) {
  if (await confirmAction("Remove local changes", "Go back to the shipped values for “" + row.name + "”?",
    "Remove changes", true)) await run("listings/revert", { key: row.key }, "Local changes removed.");
}

function actions(row) {
  if (row.orphan) return [btn("Remove leftover", () => revertRow(row), "danger")];
  const out = [
    btn(row.hidden ? "Show" : "Hide", () => run("listings/hide", { key: row.key, hidden: !row.hidden })),
    btn("Caution", () => cautionRow(row)),
    btn(row.verified ? "Unverify" : "Verify", () => run("listings/verified", { key: row.key, verified: !row.verified })),
    btn("Edit", () => editRow(row)),
    btn("Re-check", async (ev) => {
      // A check can take several seconds (one site, its certificate, its domain).
      const b = ev && ev.currentTarget;
      if (b) { b.disabled = true; b.textContent = "Checking…"; }
      const res = await act("POST", "listings/recheck", { key: row.key });
      if (b) { b.disabled = false; b.textContent = "Re-check"; }
      if (res.ok) {
        toast(res.data.message, res.data.up ? "ok" : "bad");
        await reload();
      }
    }, "", "Check this listing now. The page's Updated time stays at the last full run."),
  ];
  if (row.upstream === "changed") {
    out.push(btn("Accept upstream", () => run("listings/accept_upstream", { key: row.key }, "Upstream accepted."), "accent",
      "Take the current shipped entry as the base of your changes"));
  }
  if (row.source === "local") out.push(btn("Delete", () => deleteRow(row), "danger"));
  else if (row.upstream || row.hidden || row.caution || row.verified) {
    out.push(btn("Reset", () => revertRow(row), "ghost", "Drop every local change to this listing"));
  }
  return el("div", { class: "actions" }, out);
}

function nameCell(row) {
  const link = row.orphan || !/^https?:/.test(row.url)
    ? el("span", { class: "url", text: shortUrl(row.url) })
    : el("a", { class: "url", href: row.url, rel: "noopener noreferrer", target: "_blank", title: row.url,
      text: shortUrl(row.url) });
  return el("div", {}, el("strong", { text: row.name }), el("br"), link,
    row.upstream === "changed" && row.shipped
      ? el("div", { class: "hint", text: "Shipped now: " + (row.shipped.name || "") + " · " + (row.shipped.category || "") })
      : null);
}

// Last check time, then the 7-day uptime (30-day on hover) when there is one.
function checkedCell(row) {
  const out = [el("span", { title: utc(row.checked_ts), text: ago(row.checked_ts) })];
  if (Number.isFinite(row.uptime_7d)) {
    out.push(el("br"), el("span", { class: "hint", text: row.uptime_7d + "% 7 d",
      title: Number.isFinite(row.uptime_30d) ? row.uptime_30d + "% over 30 days" : undefined }));
  }
  return out;
}

function draw() {
  const list = root.querySelector("#listing-table");
  const rows = state.rows.filter(matches);
  clear(list);
  list.append(buildTable([
    { label: "Status", cls: "c-status", cell: status },
    { label: "Name", cls: "c-name", cell: nameCell },
    { label: "Category", cls: "c-cat", cell: (r) => r.category_shown || r.category },
    { label: "Source", cls: "c-src", cell: (r) => badge(r.source, "src-" + r.source) },
    { label: "Badges", cls: "c-badges", cell: badges },
    { label: "Checked", cls: "c-checked", cell: checkedCell },
    { label: "Actions", cls: "c-actions", cell: actions },
  ], rows, { empty: "No listing matches.", rowClass: (r) => (r.hidden ? "is-hidden" : "") }));
  root.querySelector("#listing-count").textContent = rows.length + " of " + state.rows.length;
  const dl = root.querySelector("#category-list");
  clear(dl);
  for (const c of state.categories) dl.append(el("option", { value: c.name }));
}

async function addSite(ev) {
  ev.preventDefault();
  const f = ev.target;
  const body = {
    name: f.elements.name.value, url: f.elements.url.value, category: f.elements.category.value,
    type: f.elements.type.value, since: f.elements.since.value,
  };
  const res = await withCategoryCheck("listings/add", body);
  if (res && res.ok) {
    f.reset();
    f.closest("details").open = false;
    toast("Site added. It shows as not checked until the next hourly run.", "ok");
  }
}

function addForm() {
  const field = (label, input, hint) => el("label", {}, label, input, hint ? el("span", { class: "hint", text: hint }) : null);
  return el("details", { class: "panel" },
    el("summary", { text: "+ Add site" }),
    el("form", { onsubmit: addSite, class: "grid-form" },
      field("Name", el("input", { name: "name", required: true, maxlength: 80, autocomplete: "off" })),
      field("Address", el("input", { name: "url", required: true, maxlength: 300, inputmode: "url", autocomplete: "off",
        placeholder: "https://" }), "https required (http only for .onion)."),
      field("Category", el("input", { name: "category", required: true, maxlength: 60, list: "category-list", autocomplete: "off" })),
      field("Type", el("select", { name: "type" }, ["http", "github", "gitea", "stock"].map((t) => el("option", { value: t, text: t })))),
      field("Online since", el("input", { name: "since", maxlength: 12, placeholder: "Jan 2019", autocomplete: "off" }), "Optional."),
      el("div", { class: "form-actions" }, el("button", { type: "submit", class: "btn", text: "Add site" }))));
}

export async function mount(container) {
  root = container;
  // "#/listings?q=host" (from an inbox report) opens with that search applied.
  const hashQ = (location.hash.match(/^#\/listings\?q=([^&]*)/) || [])[1];
  let initialQ = "";
  try { initialQ = hashQ ? decodeURIComponent(hashQ) : ""; } catch (_) { initialQ = ""; }
  state = { rows: [], categories: [], filter: "all", q: initialQ };
  clear(root);
  const search = el("input", { type: "search", value: initialQ, placeholder: "Search name, address or category", "aria-label": "Search listings",
    oninput: (e) => { state.q = e.target.value; draw(); } });
  const filter = el("select", { "aria-label": "Filter listings", onchange: (e) => { state.filter = e.target.value; draw(); } },
    FILTERS.map(([v, l]) => el("option", { value: v, text: l })));
  root.append(
    el("h1", { text: "Listings" }),
    el("p", { class: "hint", text: "Changes show on the public page at once. Shipped listings are never edited: your changes are stored beside them." }),
    addForm(),
    el("div", { class: "toolbar" }, search, filter, el("span", { id: "listing-count", class: "hint" })),
    el("datalist", { id: "category-list" }),
    el("div", { id: "listing-table" }));
  await reload();
}
