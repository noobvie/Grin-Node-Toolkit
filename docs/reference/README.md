# Grin Node Toolkit — documentation index

The durable reference library for this toolkit: **design, architecture and flows.** If you
want to understand how a product works, or why it was built the way it is, start here.

Two things this folder is **not**:

- **Not machine-generated.** Everything here is hand-written prose. The folder name is
  historical; treat it as `docs/reference/`.
- **Not a scratchpad.** Build plans, per-session prompts, review checklists and batch trackers
  are *scaffolding* — they die once every part has been run. They are kept **outside the repo**
  (`D:/tmp/grin-toolkit-plans/`, see its `README.md`). See **Session plans** at the bottom.

---

## Naming

`script<XX>_<type>[_<qualifier>][_<date>].md` — one script per file, never a range.

`<type>` is one of exactly six: `design`, `implementation`, `security_audit`, `analysis`,
`reference`, `report`. **Three of them are core** and stay unqualified — `script##_design.md`,
`script##_implementation.md`, `script##_security_audit.md`. Anything else must carry a
`<qualifier>` so it can never be mistaken for a core file. Work spanning scripts, or about the
repo rather than a script, takes the `script00_` prefix.

Before creating any `.md` here, check whether it belongs inside an existing core file instead.

## Shape of a doc

- **`design`** = what + why + contract. **`implementation`** = as-built + runbook, sections in
  this order: *What shipped* (by subject, never by date) · *Runbook* · *Build notes — obstacles
  & lessons* · *Open items*.
- **Build notes** are the most valuable part for a reader: one entry per real obstacle,
  `### <title>` then **Symptom · Cause · Fix · Lesson** (≤ 8 lines, fixing commit hash where
  known), grouped by subject. Only generalisable lessons — no hostnames, IPs or secrets.
- **Status, not diary.** One `**Status:** designed · built, not VPS-tested · VPS-accepted <date>`
  line per section replaces dated headings. No plan vocabulary (`Part N`, deltas, review rounds).
- **A new feature folds into its SUBJECT section; its obstacles go to Build notes. Never append
  a dated section or a session log** — git holds the history.
- **`§N` numbers are permanent IDs** — code comments and memory cite them. Reorder, never renumber.
- When restructuring, move text by script and check nothing was lost (diff the sorted non-blank
  lines old vs new); a re-org is not a verification, so `Last verified` does not change.

---

## Read the freshness header first

Every doc here opens with a blockquote under its title:

> **Covers code as of:** 2026-06-08 · **Last verified:** never systematically verified
> **Product code last changed:** 2026-09-04 — `scripts/07_*`, `web/07_mining_pool_public/`

- **Covers code as of** — when the doc was last written *against the code*. Often much older
  than its git date, because bulk renames and comment-only sweeps touch files without changing
  a word of substance. In 2026-08 one rename commit gave 12 docs the same date.
- **Last verified** — when someone actually checked **this document** against the code and said
  so. On almost every doc it reads *never systematically verified*, and that is the truth, not
  an oversight: it tells you exactly how much to trust the page. Where a date appears it carries
  its scope and its source, and it is always **partial**. A product's test suite passing does
  not count — that verifies the code, not the prose about it.
- **Product code last changed** — the last real commit to that product's own files. **The gap
  between this and the first line is the number that matters.** A doc covering 2026-06-08 code
  in front of a product last changed 2026-09-04 is three months behind, and says so.

The header is a label, not a promise of accuracy. Nothing here has been through a systematic
doc-vs-code pass. If you change a doc, update its `Last verified`; if you change code a doc
describes, update the doc or move its `Covers code as of` back to honest.

One part of this *is* mechanical. `docs/tools/check_doc_drift.sh` reads every repo file path
named in this folder and reports the ones that do not exist — the failure a read-through
cannot catch, because a filename that is no longer on disk still reads perfectly well in a
sentence. It currently exits non-zero; its own [README](../tools/README.md) explains the
resolver, the allowlist rules, and what is still open.

---

## Nodes, chain data & APIs (Scripts 01–04)

| Doc | What it covers |
|---|---|
| [script01_design_ipv6.md](script01_design_ipv6.md) | IPv6 support for the node builder |
| [script01_implementation.md](script01_implementation.md) | Script 01 as built: fixed-key menu, node table, per-node actions, file layout · key × state runbook · Build notes · Open items (not VPS-tested) |
| [script01_reference_flowchart.md](script01_reference_flowchart.md) | Entry menu + node build flow — chain sync, binary install |
| [script02_reference_flowchart.md](script02_reference_flowchart.md) | Nginx file-server manager flow |
| [script03_design.md](script03_design.md) · [_implementation](script03_implementation.md) | Chain-data sharing: mirrors, landing page, remote pull — design, and as-built + build notes |
| [script03_reference_flowchart.md](script03_reference_flowchart.md) | Chain-data sharing flow |
| [script04_reference_flowchart.md](script04_reference_flowchart.md) | Node Foreign API + stats collector flow, incl. the public Availability section (collector copy) |
| [script04_security_audit.md](script04_security_audit.md) | Public node API exposure |

## Wallets & payments (Script 05 band)

| Doc | What it covers |
|---|---|
| [script05_design.md](script05_design.md) | Hub-level designs for products with no number yet (a stub/pointer by design) |
| [script05_design_goblin.md](script05_design_goblin.md) | Goblin-ecosystem overlap analysis |
| [script05_implementation.md](script05_implementation.md) | Hub 05: fixed-slot menu keys, numbering rules |
| [script051_design.md](script051_design.md) · [_implementation](script051_implementation.md) · [_security_audit](script051_security_audit.md) | **Fidelius** — personal web wallet, keys held **server-side** |
| [script052_design.md](script052_design.md) · [_implementation](script052_implementation.md) · [_security_audit](script052_security_audit.md) | **Accio** — public web wallet, **self-custodial**, vendored upstream. ⚠ Complete but **never run on a VPS** |
| [script053_design.md](script053_design.md) · [_security_audit](script053_security_audit.md) | WooCommerce payment gateway |
| [script059_design.md](script059_design.md) · [_implementation](script059_implementation.md) · [_security_audit](script059_security_audit.md) | **Grin Drop** — giveaway + donation portal |

## Health, stats & explorers (Script 06 band)

| Doc | What it covers |
|---|---|
| [script06_design.md](script06_design.md) · [_implementation](script06_implementation.md) | Global health + price collector, peer map, self-hosted basemap, **06d Tiny Explorer + tools hub**, 06d `/availability` page |
| [script06_implementation_ecosystem_admin.md](script06_implementation_ecosystem_admin.md) | Global Grin Health **web admin** (`/admin/`, hardened public login, TOTP) — listings / categories / community moderation with audit + undo, support inbox (no email), accuracy checks behind `ecosystem.html`, public changelog + notices, page CSP, install / auto-upgrade, `gstats-admin` CLI, VPS acceptance + rollback (built, not VPS-tested) |
| [script06_security_audit.md](script06_security_audit.md) | Collector and public stats exposure |
| [script06b_design.md](script06b_design.md) · [_implementation](script06b_implementation.md) | **GrinScan** explorer — pruned vs archive behaviour |

## Mining (Script 07)

| Doc | What it covers |
|---|---|
| [script07_design.md](script07_design.md) | Public mining pool design, in 13 subject chapters (overview · architecture · stratum · rewards · payments · identity · incentives · multi-region · admin · data · node availability · ports). `§` numbers are permanent IDs — chapter order is not § order |
| [script07_design_games.md](script07_design_games.md) | The `/play/` games platform (design §19) |
| [script07_implementation.md](script07_implementation.md) | Pool as built, by subject · runbooks (incl. hub move §8.7) · Build notes — obstacles & lessons · Open items |
| [script07_implementation_games.md](script07_implementation_games.md) | `/play/` as built, with its own Build notes |
| [script07_reference_solo_flowchart.md](script07_reference_solo_flowchart.md) | Solo private mining flow (`07_grin_mining_solo.sh`); Solo Health node binary change marker (built 2026-10-28, not VPS-tested) |
| [script07_security_audit.md](script07_security_audit.md) | Pool security record, §A–§J17. **Start at the Status roll-up** — open and partial findings only; the roll-up is the whole of it in one table |
| [script07_security_audit_archive.md](script07_security_audit_archive.md) | Closed findings of the Script 07 audit (142, verbatim, by audit section). Open items and the roll-up stay in `script07_security_audit.md` |

## Admin & host (Script 08 band)

| Doc | What it covers |
|---|---|
| [script082_design.md](script082_design.md) · [_implementation](script082_implementation.md) | Provider Access Watch — VPS host-tamper detection |
| [script083_design.md](script083_design.md) · [_implementation](script083_implementation.md) | Host Optimization advisor (read-only report) + Automatic Security Updates, locally (083 key 9) and fleet-wide (081 Mass Deployment key 5) |
| [script086_design.md](script086_design.md) | Diagnostics & Support Bundle — health check, support bundle, log triage; §8 node event recorder design (built, never run); §9 public status page design; §10 mining / stratum latency, key 8 (built 2026-10-28, never run; as-built in the implementation doc §10) |
| [script086_implementation.md](script086_implementation.md) | Node event recorder as built — files, installed footprint, Part 2–5 deltas, the R1 review, classification order, acceptance (§8.15–§8.22; never run); §9 public status page as built, accepted limits (§9.8); §10 key 8 mining / stratum latency as built — the four `086_lib_stratum*.sh` libs, sub-menu, refusals, provenance, A/B runbook, VPS acceptance list (§10; never run) |
| [script089_implementation.md](script089_implementation.md) | Backup & Restore — the backup verifier (menu `V`) as built: per-product profiles, sandboxed decrypt/extract/data checks, any-file mode, freshness, offsite size, weekly cron (built, not VPS-tested) |

## Connectivity (Script 09)

| Doc | What it covers |
|---|---|
| [script09_design.md](script09_design.md) | Connectivity hub — 091 Floonet relay, 092 mwixnet (reserved), 093 Transporter, GoblinPay (PART C) |
| [script09_implementation.md](script09_implementation.md) · [_security_audit](script09_security_audit.md) | As-built + audit for the 09 band |

## Cross-script (`script00_`)

| Doc | What it covers |
|---|---|
| [script00_report_deferred_work.md](script00_report_deferred_work.md) | Two open items left from the shared-node-lib DRY migration (04's local session-name copy, 03's own `@reboot` writer) |
| [script00_report_manual_findings.md](script00_report_manual_findings.md) | Where the code disagrees with the README, CLAUDE.md, menu hints and `docs/reference/` — findings logged while writing the grinnode.org manual that still hold after the 2026-10 re-check |

---

## Known gaps

Honest list of what a reader will look for and not find, so nobody re-derives it:

- **Hub 08 has no design doc.** Seven scripts (`08`, `081`, `084`, `085`, `089`, `08del`, plus
  `08_grin_node_admin.sh` itself) are covered only by `082`/`083`. Biggest hole here.
- **06d Tiny Explorer** has no doc of its own (lives inside `script06_design.md`). **07 solo
  mining** has a flowchart only ([script07_reference_solo_flowchart.md](script07_reference_solo_flowchart.md)), no design.
- **Scripts 01, 02, 04 have a flowchart but no `design`.** The flowcharts describe *what runs*,
  not *why it was built that way*.
- **`051x` (XP-themed Fidelius variant)** has only a menu/path mention in `script05_implementation.md` — no doc of its own.

## Deep detail lives in local memory

This folder holds what generalises. Product internals that only matter while working on that
product (pool admin panel rules, GrinScan archive behaviour, solo block-finder attribution,
Accio patch policy) live in local memory, indexed in `MEMORY.md`, and are pointed at from the
design docs above. `.claude/CLAUDE.md` holds only the rules most tasks need; toolkit-wide
detail (API, secrets, nginx, menus, doc rules) lives in `.claude/context/`, which it indexes.

## Session plans

Multi-session build and review plans are **not kept here.** They go to
`D:/tmp/grin-toolkit-plans/` — outside the repo, not version-controlled. The rule, and why, is
in that directory's `README.md` and in `.claude/commands/research.md` §5.

Short version: a plan is a handoff between chat sessions. When every part has been run, its
durable outcome is folded into the product's `design`/`implementation` doc here, and the plan
file is deleted. A finished plan is not reference material — on 2026-09-06 five of them held
~164 KB in this folder, three long finished, and they were the single biggest reason it read as
a dump.
