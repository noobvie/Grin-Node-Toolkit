// account-settings.js — the account page's own script, external (not inline) so a strict script-src needs no 'unsafe-inline'.
// The 8-space indent is the original block's, kept.
//
// The page loads it as a CLASSIC script at its original position: after num-format.js,
// payout-methods.js and payout-goblin.js (the rail registry must be filled first — see the
// comment above the script tags in the HTML) and before public-shell.js, public-theme.js and
// branding.js. Never add defer / async / type="module": the order and the shared global scope
// are what this code was written against.
        // Theme switching is handled site-wide by /js/public-theme.js.
        //
        // ═════════════════════════════════════════════════════════════════
        // Address-as-identity account view — public endpoints, no login:
        //   GET  /api/account/:addr                    summary (404 = never mined here)
        //   GET  /api/account/:addr/workers            per-rig live + windowed stats
        //   GET  /api/account/:addr/hashrate/history   time-series (?hours=)
        //   GET  /api/account/:addr/earnings           credited sums per period + 30d in/out
        //   GET  /api/account/:addr/balance/log        ledger (?direction=in|out, ?format=csv)
        //   GET  /api/account/:addr/tor-check          wallet reachability hint
        //   GET  /api/public/price                     cached GRIN spot price (USD + BTC)
        //   POST /api/account/:addr/withdraw           request a payout (ownership-gated)
        //   POST /api/account/:addr/withdraw/:id/slatepack   the SAME pending S1 again (ownership-gated)
        // (No public cancel. A Tor payout is tried ONCE: paid, refunded at once when the pool can
        //  prove it did not go out, or Held while it confirms; slatepack refunds when its window
        //  passes. Whenever Tor says no, the Tor pane OFFERS Slatepack — one button, never automatic.)
        // Every payout action and every P-09 donor-profile change sends `proof` — a recent mining
        // IP (v4/v6) or the rig's stratum password — from the single ownership-gate input in P-00
        // (one gate, all actions). Only the Goblin destination register asks for both, in P-04.
        // All DOM writes use textContent or escHtml — addresses/events are external data.
        //
        // Demo mode: the address below renders a built-in sample dataset with no API calls,
        // so the page can be explored on a fresh pool (actions are disabled).
        // ═════════════════════════════════════════════════════════════════

        const ADDR_KEY = 'grinium-my-address';
        const DEMO_ADDR = 'grin1demodemodemodemodemodemo';
        const PAGE_SIZE = 20;          // P-08 withdrawal history
        const LEDGER_PAGE_SIZE = 5;    // P-06/P-07 ledgers: the 5 most recent, older via the pager
        let currentAddr = '';
        let isDemo = false;
        let acctRange = 'month';
        let acctWithdrawalFee = 0;    // flat withdrawal fee (GRIN) from the summary; 0 = pool absorbs it
        const ledger = { in: { page: 0, total: 0 }, out: { page: 0, total: 0 } };
        const wd = { page: 0, total: 0 };   // withdrawal-history pager (P-08)
        // withdrawal id -> kernel excess, filled only by revealProofs() after the ownership gate
        // accepts (audit §J11-2). Cleared on every lookup(), so switching to another address can
        // never show the previous address's proofs. Session-scoped: never persisted.
        let revealedProofs = {};
        // withdrawal id -> grin-wallet PaymentProof object (signed by the miner's own wallet),
        // same source, same gate, same lifecycle as revealedProofs.
        let revealedPaymentProofs = {};
        // The last account summary rendered — the Slatepack offer and the outcome line read the
        // pause, the window and the pending state from it (never recomputed here).
        let lastSummary = null;
        // The last Tor "no" this page saw for the address on screen: 'preflight' (the 409 decline)
        // or 'failed' (a refunded failed send that allows the offer). null = none. The pause needs
        // no entry here — it comes from the summary on every render.
        let torNo = null;

        function $id(id) { return document.getElementById(id); }

        function setMsg(el, text, ok) {
            el.textContent = text || '';
            el.className = 'acct-msg' + (text ? (ok ? ' ok' : ' err') : '');
        }

        function fmtGrin(v) { return Number(v || 0).toFixed(4) + ' ツ'; }

        function fmtGps(gps) {
            if (!isFinite(gps)) return '—';
            if (gps >= 1e6) return (gps / 1e6).toFixed(2) + ' MG/s';
            if (gps >= 1e3) return (gps / 1e3).toFixed(2) + ' kG/s';
            return gps.toFixed(2) + ' G/s';
        }

        // All times UTC (stated once in the page head — no per-value suffix).
        function pad2(n) { return String(n).padStart(2, '0'); }
        function fmtWhen(unixSeconds) {
            if (!unixSeconds) return 'never';
            const d = new Date(unixSeconds * 1000);
            return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate())
                 + ' ' + pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
        }
        // "expires in 27 min" for a pending slatepack. The sweep runs every 60s, so at 0 it says
        // "expiring now" rather than claiming it is already gone.
        function minutesLeft(expiresAt) {
            const mins = Math.ceil((Number(expiresAt) - Date.now() / 1000) / 60);
            return mins > 0 ? 'expires in ' + mins + ' min' : 'expiring now';
        }
        // Compact form for tables: same UTC day → "HH:MM", else "Jul 12 03:19".
        function fmtShort(unixSeconds) {
            if (!unixSeconds) return 'never';
            const d = new Date(unixSeconds * 1000), now = new Date();
            const hm = pad2(d.getUTCHours()) + ':' + pad2(d.getUTCMinutes());
            if (d.getUTCFullYear() === now.getUTCFullYear() && d.getUTCMonth() === now.getUTCMonth() &&
                d.getUTCDate() === now.getUTCDate()) return hm;
            return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) + ' ' + hm;
        }
        // Relative form for P-03's Last share: "42 seconds ago" … "3 days ago". Computed at
        // render, so it is as fresh as the last lookup; the absolute time rides in a title.
        function fmtAgo(unixSeconds) {
            if (!unixSeconds) return 'never';
            const s = Math.max(0, Math.floor(Date.now() / 1000 - Number(unixSeconds)));
            const unit = (n, w) => n + ' ' + w + (n === 1 ? '' : 's') + ' ago';
            if (s < 60) return unit(s, 'second');
            if (s < 3600) return unit(Math.floor(s / 60), 'min');
            if (s < 86400) return unit(Math.floor(s / 3600), 'hour');
            return unit(Math.floor(s / 86400), 'day');
        }

        // "Member for" — coarse elapsed duration since first seen, plus a 🎉 on the
        // yearly anniversary (same UTC month+day, ≥1 year old). Purely cosmetic.
        function fmtAge(unixSeconds) {
            if (!unixSeconds) return '—';
            const from = new Date(unixSeconds * 1000), now = new Date();
            let years = now.getUTCFullYear() - from.getUTCFullYear();
            let months = now.getUTCMonth() - from.getUTCMonth();
            let days = now.getUTCDate() - from.getUTCDate();
            if (days < 0) months -= 1;                 // borrow a month
            if (months < 0) { years -= 1; months += 12; }
            if (years < 0) return 'just now';
            let out;
            if (years >= 1) out = years + (years === 1 ? ' year' : ' years') + (months ? ', ' + months + (months === 1 ? ' month' : ' months') : '');
            else if (months >= 1) out = months + (months === 1 ? ' month' : ' months');
            else {
                const d = Math.max(0, Math.floor((now - from) / 86400000));
                out = d + (d === 1 ? ' day' : ' days');
            }
            // Anniversary: same month+day, at least a full year in.
            if (years >= 1 && now.getUTCMonth() === from.getUTCMonth() && now.getUTCDate() === from.getUTCDate()) {
                out += ' 🎉 ' + years + '-year anniversary today!';
            }
            return out;
        }

        function escHtml(v) {
            return String(v == null ? '' : v)
                .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
        }

        async function getJson(url) {
            const r = await fetch(url, { credentials: 'same-origin' });
            const json = await r.json().catch(() => null);
            if (!r.ok) throw new Error((json && json.error) || ('HTTP ' + r.status));
            return json;
        }

        // ── Lookup ─────────────────────────────────────────────────────────
        async function lookup() {
            const addr = $id('acct-addr').value.trim();
            const msg = $id('acct-msg');
            if (addr.toLowerCase() === DEMO_ADDR) { renderDemo(); return; }
            const wasDemo = isDemo;
            isDemo = false;
            // Accept mainnet grin1… and testnet tgrin1… (the backend validates per-network).
            if (!/^t?grin1[a-z0-9]{20,}$/i.test(addr)) {
                setMsg(msg, 'Enter a valid Grin address (grin1… or tgrin1…)', false);
                return;
            }
            setMsg(msg, 'Loading…', true);
            $id('acct-demo-hint').style.display = 'none';
            try {
                const a = await getJson('/api/account/' + encodeURIComponent(addr));
                if (addr !== currentAddr || wasDemo) forgetPreviousAddress();
                // A failed earnings call must not leave the last address's wins on show.
                if (addr !== currentAddr || wasDemo) renderPrizes(null);
                currentAddr = addr;
                try { localStorage.setItem(ADDR_KEY, addr); } catch (e) {}
                // ?addr= outranks the saved address, so a reload would go back to the demo.
                if (new URLSearchParams(location.search).get('addr') === DEMO_ADDR) {
                    history.replaceState(null, '', location.pathname);
                }

                renderSummary(a);
                $id('acct-view').style.display = '';
                $id('acct-gate').style.display = '';
                setMsg(msg, '', true);
                ledger.in.page = 0; ledger.out.page = 0; wd.page = 0;
                // Drop any revealed kernels — they belong to whichever address was looked up
                // before this one (audit §J11-2).
                revealedProofs = {};
                revealedPaymentProofs = {};
                const pmsg = $id('wd-proof-msg');
                if (pmsg) { pmsg.textContent = ''; pmsg.className = 'msg'; }
                loadChart();
                loadWorkers();
                loadEarnings();
                loadLedger('in');
                loadLedger('out');
                loadWithdrawals();
                // NO automatic Tor check here: running torCheck(addr) on every lookup would
                // build a Tor circuit to the miner's onion and POST check_version on every page
                // view — up to ~30 s of outbound work nobody asked for. The check
                // is on demand ("Check Tor wallet"), and the pay path probes fresh anyway (the
                // withdraw pre-flight gate). resetTorStatus drops the previous address's answer.
                resetTorStatus();
            } catch (e) {
                $id('acct-view').style.display = 'none';
                $id('acct-gate').style.display = 'none';
                $id('acct-lamp').style.display = 'none';
                $id('acct-demo-hint').style.display = '';
                setMsg(msg, e.message === 'Account not found'
                    ? 'No mining account for this address yet — point a miner at the pool first.'
                    : 'Lookup failed: ' + e.message, false);
            }
        }

        // Everything the miner TYPED or was TOLD for the previous address. Runs only when the
        // address changes (a real lookup or the demo) — never on the same address's refresh, which
        // follows a payout and must keep the proof for the next one. A miner with two addresses
        // otherwise carried address A's proof (IP or rig password), amount and Goblin entries into
        // address B's form — and one rig mining to both makes A's IP a VALID proof for B, so a
        // click paid out an amount typed for the other address.
        function forgetPreviousAddress() {
            dpReset();                                   // P-09's typed fields, file and pending text
            torNo = null;                                // another address's Tor answer and offer
            setMsg($id('acct-withdraw-msg'), '', true);
            const proof = $id('acct-ip-proof');
            proof.value = '';
            proof.type = 'password';                     // back to masked, as on a fresh load
            const reveal = $id('acct-proof-reveal');
            if (reveal) { reveal.textContent = 'Show'; reveal.setAttribute('aria-pressed', 'false'); }
            $id('acct-amount').value = '';
            renderNetPreview();
            PayoutMethods.addressChanged();              // the inputs of each rail (Goblin)
        }

        function renderSummary(a) {
            // Placard tiles: short figure, exact one in the tooltip (js/num-format.js). The exact
            // spendable balance is also the "max" chip below, which is what a payout copies.
            PoolFmt.setGrinTile($id('acct-balance'), Number(a.balance || 0));
            PoolFmt.setGrinTile($id('acct-locked'), Number(a.balance_locked || 0));
            PoolFmt.setGrinTile($id('acct-paid'), Number(a.total_paid || 0));
            // The part of Total paid out not yet mined (sent, still confirming or delayed) — the same
            // rows the history table words that way. Hidden when there is none.
            const unminedEl = $id('acct-paid-unmined');
            if (unminedEl) {
                const um = Number(a.total_paid_unmined) || 0;
                unminedEl.textContent = um > 0 ? 'of which ' + PoolFmt.grinTile(um) + ' not yet mined' : '';
                unminedEl.title = um > 0 ? 'Sent but not yet mined on the Grin chain: ' + PoolFmt.grinExact(um) : '';
            }
            $id('acct-hashrate').textContent = fmtGps(a.hashrate_gps || 0);
            // First paint from the account flag; renderWorkers() refines it to x / y once the
            // per-rig data is in (see renderOnlineState).
            renderOnlineState(a.is_online ? 1 : 0, 1);
            $id('acct-since').textContent = fmtWhen(a.created_at);
            $id('acct-age').textContent = fmtAge(a.created_at);
            $id('acct-last-seen').textContent = fmtWhen(a.last_seen_at);
            $id('acct-shares').textContent = Number(a.shares && a.shares.count || 0).toLocaleString('en-US');
            $id('acct-blocks').textContent = Number(a.blocks_found || 0).toLocaleString('en-US');
            $id('acct-last-share').textContent = fmtWhen(a.shares && a.shares.last_share_at);
            // Only one payout can be in flight per address, so this is a plain yes/no.
            $id('acct-pending').textContent = a.pending_withdrawals ? 'Yes — 1 in progress' : 'No';
            const unminedN = Number(a.payouts_unmined_count) || 0;
            $id('acct-paid-count').textContent = Number(a.payouts_count || 0).toLocaleString('en-US') +
                (unminedN > 0 ? ' (' + unminedN.toLocaleString('en-US') + ' not yet mined)' : '');
            $id('acct-min').textContent = fmtGrin(a.min_withdrawal);
            // Donation (design §18.8) — the P-05 row, then the P-09 donor-profile panel. Donor
            // wiring is DOM-only and guarded, so a surprise in either object degrades those two
            // blocks, never the balances and payout controls rendered around them.
            try { renderDonationRow(a); } catch (e) { const r = $id('acct-donate-row'); if (r) r.style.display = 'none'; }
            try { renderDonor(a.donor_profile); } catch (e) { const p = $id('acct-donor'); if (p) p.style.display = 'none'; }
            $id('acct-lamp').style.display = '';

            $id('acct-pool-min').textContent = Number(a.min_withdrawal || 0).toFixed(1);
            acctWithdrawalFee = Number(a.withdrawal_fee || 0);
            // The fee is disclosed by the net preview (shown whenever fee > 0); there is no
            // separate prose note — the explanation is the preview label's title.
            renderNetPreview();
            // min/max autofill chips: min = pool minimum, max = current spendable balance
            $id('acct-amt-min').dataset.v = Number(a.min_withdrawal || 0).toFixed(1);
            // FLOOR to 9 dp, never round (audit §J15-9, closing §J7-3's front-end half).
            // Balances are un-quantised REAL doubles, so toFixed(9) rounds UP about half the
            // time — and the withdrawal CAS is `balance >= ?` with no tolerance, so the chip
            // that says "your full balance" produced a refusal over less than one nanogrin.
            // Flooring strands at most 1 nanogrin and can never overshoot. This does NOT fix
            // an API caller that sends its own toFixed(9); that is §J7-3's option (2) and is
            // still OPEN.
            $id('acct-amt-max').dataset.v =
                (Math.floor((Number(a.balance) || 0) * 1e9) / 1e9).toFixed(9).replace(/0+$/, '').replace(/\.$/, '');
            // Plain number here — the label markup already carries the ツ unit (fmtGrin would double it).
            $id('acct-amt-max-val').textContent = Number(a.balance || 0).toFixed(4);

            // Payout rail status (pool-wide kill-switch state; reason stays operator-side)
            const pstat = $id('acct-payout-status');
            pstat.style.display = '';
            pstat.className = 'pstat ' + (a.payouts_frozen ? 'off' : 'on');
            pstat.textContent = a.payouts_frozen ? 'payouts paused' : 'payouts active';
            pstat.title = a.payouts_frozen
                ? 'The operator has temporarily paused all payouts — balances are safe, try again later.'
                : 'Payouts are operating normally.';

            $id('acct-ip-hint').textContent = proofHintText(a);

            const canWithdraw = (a.balance || 0) >= (a.min_withdrawal || 0)
                && !a.pending_withdrawals && !a.payouts_frozen;
            // Tor paused for this address (the server's paused_until, never a count compared
            // here): Pay to Tor wallet is off; the pause line + Slatepack offer say why.
            const torPaused = !!(a.tor_pause && a.tor_pause.paused_until);
            $id('acct-withdraw').disabled = !canWithdraw || torPaused;
            $id('acct-withdraw').title = torPaused ? 'Tor payouts are paused for this address — see below' : '';

            // Sub-threshold escape hatch: a non-zero balance too small to auto-withdraw can still be
            // paid out manually by the operator on request. The mailto is wired by branding.js
            // (data-brand="contact-link"), which stays hidden if no contact email is configured.
            const subEl = $id('acct-subthreshold');
            if (subEl) {
                const stuck = (a.balance || 0) > 0 && (a.balance || 0) < (a.min_withdrawal || 0);
                $id('acct-sub-min').textContent = Number(a.min_withdrawal || 0).toFixed(1);
                subEl.style.display = stuck ? '' : 'none';
            }
            renderWithdrawReminder(a);

            renderPasswordProof(a.password_proof, a.proofs);

            // Hands the summary to every registered rail: each one toggles its own radio +
            // destination card and renders its own state. Adding a rail needs no edit here.
            lastSummary = a;
            PayoutMethods.applySummary(a, { canWithdraw: canWithdraw });
            renderPending(a.pending_withdrawal);
            renderTorPause(a.tor_pause);
            renderSlatepackOffer(a);
            renderDormancy(a.dormancy);
        }

        // ── Custody reminder ─────────────────────────────────────────────────
        // Keyed on the pool's own min_withdrawal (operator-set), never a fixed amount: the
        // reminder appears exactly when the miner CAN withdraw. Hidden while a payout is in
        // flight or payouts are paused (it would ask for something they cannot do), and on the
        // demo account, whose sample balance would show it to every visitor.
        function renderWithdrawReminder(a) {
            const el = $id('acct-withdraw-reminder');
            if (!el) return;
            const bal = Number(a.balance) || 0;
            const min = Number(a.min_withdrawal) || 0;
            const show = !isDemo && min > 0 && bal >= min
                && !a.pending_withdrawals && !a.payouts_frozen;
            el.style.display = show ? '' : 'none';
        }

        // ── On-record hint ───────────────────────────────────────────────────
        // The pool keeps a SET of proofs per address — up to PROOF_SET_MAX of each kind
        // (design §17.2 #7). The API sends counts only: { ip, pass, max, anchor,
        // last_added_at } — never a value, a hash, a salt or a per-row timestamp. What a
        // miner actually checks here is "are all three of my rigs on record?", which a
        // yes/no could never answer. `last_added_at` is the newest first_seen_at across both
        // kinds and does NOT move when a known rig reconnects, so it reads as "the last time
        // something new was recorded", not as rig activity.
        const NO_PROOF_HINT = 'No proof recorded yet — connect a miner and submit at least one accepted share first.';
        function proofHintText(a) {
            const p = a.proofs;
            if (!p || typeof p !== 'object') {
                // A backend older than the proof-set build, or a cached response: we know
                // WHETHER, not HOW MANY. Render the old sentence rather than zeros — a count
                // the server did not send is not a fact about the account.
                const kinds = [];
                if (a.has_recorded_ip) kinds.push('a mining IP');
                if (a.has_recorded_pass) kinds.push('a rig password');
                return kinds.length
                    ? 'On record for this address: ' + kinds.join(' and ') + '.'
                    : NO_PROOF_HINT;
            }
            const nIp = Number(p.ip) || 0, nPass = Number(p.pass) || 0, max = Number(p.max) || 0;
            if (!nIp && !nPass) {
                // Live set empty but the write-once original survives — it is flagged, never
                // deleted (audit §J3-4), and still verifies. "Nothing recorded" would be a lie
                // to the one miner who most needs to know they can still reach their wallet.
                return (p.anchor || a.has_recorded_ip || a.has_recorded_pass)
                    ? 'Only your original recorded proof is still on record for this address — it works for payouts, but not for your donor profile. Mine a share to put a current one back on record.'
                    : NO_PROOF_HINT;
            }
            const parts = [];
            if (nIp) parts.push(nIp + (nIp === 1 ? ' mining IP' : ' mining IPs'));
            if (nPass) parts.push(nPass + (nPass === 1 ? ' rig password' : ' rig passwords'));
            let out = 'On record for this address: ' + parts.join(' and ');
            // "of each" only when both kinds are named — the cap is per kind either way.
            if (max > 0) out += (nIp && nPass) ? ' (up to ' + max + ' of each)' : ' (up to ' + max + ')';
            if (p.last_added_at) out += ' · last added ' + fmtWhen(p.last_added_at);
            return out;
        }

        // ── Password-proof diagnostics ────────────────────────────────────────
        // Two independent readouts, both counts/verdicts only — no password value ever leaves
        // the server. (1) state: was the LAST rig login's password usable as proof? Until this
        // existed a refused password was completely silent — the rig mined fine and the miner
        // found out on withdrawal day. (2) live: how many DISTINCT passwords are the connected
        // rigs using? Different passwords on different rigs all work now — the pool keeps a SET
        // of up to PROOF_SET_MAX per kind — so this is no longer a consistency check. It has
        // something to report only when the distinct count runs past the cap, at which point
        // the least recently used values start dropping off.
        const PASS_STATE_TEXT = {
            ok:                 ['recorded', "This rig's password is on record and will work as proof."],
            none:               ['not set', 'Your rig connects without a password — set one in the miner config to unlock this as a second proof. Your mining IP still works.'],
            password_too_short: ['too short', 'Your rig password is under 8 characters, so it is not recorded as proof. Set a longer one on the rig.'],
            password_too_long:  ['too long',  'Your rig password is over 128 characters, so it is not recorded as proof. Shorten it on the rig.'],
            trivial_password:   ['too common', 'Your rig password is a known factory default, a single repeated character or a straight digit run like 12345678, so it is not recorded as proof. Set a private PIN on the rig.'],
            password_charset:   ['unsupported characters', 'Your rig password contains characters outside plain letters, digits and keyboard symbols (accented or non-Latin letters, for example). ASIC firmware does not send those reliably, so it is not recorded as proof. Set a numeric PIN on the rig.'],
            password_invalid:   ['unreadable', 'Your rig password could not be read as proof. Set a plain-text password on the rig.']
        };
        function renderPasswordProof(pp, proofs) {
            const el = $id('acct-pass-diag');
            if (!el) return;
            el.innerHTML = '';
            el.style.display = 'none';
            if (!pp) return;

            // 0 = the backend did not send a cap (an older build, or a cached response).
            // Every branch below treats that as "unknown", never as "zero allowed".
            const max = Number(proofs && proofs.max) || 0;
            const lines = [];
            const st = PASS_STATE_TEXT[pp.state];
            if (st) {
                lines.push('<div class="pd-line ' + (pp.state === 'ok' ? 'pd-ok' : 'pd-warn') + '">' +
                    '<b>Password ' + escHtml(st[0]) + '</b>' + escHtml(st[1]) + '</div>');
            }

            // Only worth showing while rigs are actually connected — it is a live reading, not
            // a stored fact, and "0 connected" would just look like a fault.
            const live = pp.live;
            if (live && live.sessions > 0) {
                const rigs = live.sessions + (live.sessions === 1 ? ' rig' : ' rigs') + ' connected';
                if (live.distinct === 0) {
                    // Skipped when the chip already said "not set" — that is the same news twice.
                    // Otherwise NOT redundant: the chip reflects the LAST login, which may be a
                    // rig that has since disconnected.
                    if (pp.state !== 'none') {
                        lines.push('<div class="pd-line pd-warn"><b>None usable</b>' + escHtml(rigs) +
                            (live.sessions === 1
                                ? ', and it is not sending a password that can serve as proof.'
                                : ', none of them sending a password that can serve as proof.') +
                            ' Your mining IP still works.</div>');
                    }
                } else if (max > 0 && live.distinct > max) {
                    // The only failure mode left: more distinct passwords in flight than the
                    // pool stores. Below the cap they all coexist, so there is nothing to warn
                    // about — firing at TWO would tell everyone to run one password everywhere.
                    lines.push('<div class="pd-line pd-warn"><b>Too many passwords</b>' + escHtml(rigs) +
                        ', using <b style="text-transform:none;letter-spacing:0;margin:0">' + live.distinct +
                        '</b> different passwords — more distinct passwords than the pool keeps (' + max +
                        '). The ' + max + ' most recently used are the ones that work.</div>');
                } else if (live.distinct > 1 && max > 0) {
                    lines.push('<div class="pd-line pd-ok"><b>On record</b>' + escHtml(rigs) +
                        ', using <b style="text-transform:none;letter-spacing:0;margin:0">' + live.distinct +
                        '</b> different passwords — ' + (live.distinct === 2 ? 'both are' : 'all of them are') +
                        ' on record.</div>');
                } else if (live.distinct > 1) {
                    // Cap unknown: report the reading without the verdict.
                    lines.push('<div class="pd-line pd-ok"><b>Passwords</b>' + escHtml(rigs) +
                        ', using <b style="text-transform:none;letter-spacing:0;margin:0">' + live.distinct +
                        '</b> different passwords.</div>');
                } else if (live.distinct === 1 && live.unusable > 0) {
                    lines.push('<div class="pd-line pd-warn"><b>Partial</b>' + escHtml(rigs) + ', but ' +
                        live.unusable + ' of them ' + (live.unusable === 1 ? 'sends' : 'send') +
                        ' no usable password. Set one on ' + (live.unusable === 1 ? 'that rig' : 'those rigs') +
                        ' too — it does not have to match the others.</div>');
                } else if (live.distinct === 1) {
                    lines.push('<div class="pd-line pd-ok"><b>Consistent</b>' + escHtml(rigs) +
                        ', all using the same password.</div>');
                }
            }

            // No "Evidence changed" warning (design §17.2 #8). A warning on every displaced
            // stored value would be ordinary churn (an ISP re-lease or a second site rotating the
            // window lights a seven-day alarm about a theft that has not happened). A new value sits
            // BESIDE the old ones instead of pushing one out, so there is no displacement to
            // report. Both facts such a warning would carry still have a home: "last added" is in the on-record hint above, and
            // the "someone else mined to this address" explanation is not shown on the
            // page; it lives only in the HTML comment above the P-04 gate label.

            if (!lines.length) return;
            el.innerHTML = lines.join('');
            el.style.display = '';
        }

        // ── Abandoned-balance countdown for this address ──────────────────────
        // States: active/idle/no_balance → nothing; counting → warn countdown; eligible → urgent;
        // disposed → historical note. The reclaim action is simply "request a payout" while there
        // is still a balance — so the notice points at the withdraw controls already on this page.
        function renderDormancy(d) {
            const el = $id('acct-dormancy');
            if (!el) return;
            el.className = 'dormancy-note';
            el.style.display = 'none';
            if (!d || !d.state) return;

            if (d.state === 'disposed') {
                const when = d.disposed_at ? new Date(d.disposed_at * 1000).toLocaleDateString('en-US', { timeZone: 'UTC' }) : '';
                el.classList.add('is-disposed');
                el.innerHTML = 'This address had a long-dormant balance of <b>' + Number(d.disposed_amount || 0).toFixed(4)
                    + ' ツ</b> swept into the community prize pool' + (when ? ' on ' + escHtml(when) : '')
                    + ' under the pool\'s abandoned-balance policy. This is final. See where swept balances go on the '
                    + '<a href="/donate.html">Prize Pool</a> page. <a href="/page.html?p=terms">Terms</a>';
                el.style.display = '';
                return;
            }
            if (d.state === 'eligible') {
                el.classList.add('is-eligible');
                el.innerHTML = '<b>This balance is due to be swept.</b> It has been idle beyond the '
                    + (d.dormancy_months || 24) + '-month limit. <b>Request a payout now</b> to keep it — that resets '
                    + 'the countdown (even if the payout later fails). Once swept into the community prize pool it '
                    + 'cannot be reclaimed. <a href="/page.html?p=terms">Terms</a>';
                el.style.display = '';
                return;
            }
            if (d.state === 'counting') {
                const days = Number(d.days_until_disposal) || 0;
                el.innerHTML = 'This address is idle. If it stays inactive, this balance becomes eligible to be '
                    + 'swept into the community prize pool in <b>' + days.toLocaleString('en-US') + ' days</b> '
                    + '(after ' + (d.dormancy_months || 24) + ' months of no mining, no payout and no withdrawal request). '
                    + 'Requesting a payout any time before then keeps it and resets this countdown. <a href="/page.html?p=terms">Terms</a>';
                el.style.display = '';
                return;
            }
            // active / idle (policy off) / no_balance → no notice.
        }

        // ── Donation row (P-05) + per-rig badge (P-03) — design §18.3 / §18.8 ──────────────
        // The donation is per SHARE: a `donateN` tag in a rig's worker name donates N % of what
        // that rig earns, and nothing is stored per address. So the row reports the live reading
        // (`donation`: rigs_donating, rigs_online, pct_min, pct_max, workers) and how to change
        // it — rename + restart — and nothing else. All zeros while donations are off.
        const DONATE_RULE = 'A donateN tag in a rig\'s worker name (for example rig01-donate10) donates N % of what that rig ' +
            'earns to the prize pool; your other rigs are unaffected. To change or stop it, rename the rig and restart ' +
            'the miner. It applies from that rig\'s next share (shares from the last hour keep the old tag if a block is found soon).';
        function pctText(min, max) {
            const lo = Number(min) || 0, hi = Number(max) || 0;
            return (lo > 0 && lo !== hi) ? lo + '–' + hi + ' %' : hi + ' %';
        }
        function renderDonationRow(a) {
            const row = $id('acct-donate-row');
            if (!row) return;
            const d = (a && a.donation && typeof a.donation === 'object') ? a.donation : null;
            const dp = (a && a.donor_profile && typeof a.donor_profile === 'object') ? a.donor_profile : null;
            const donating = d ? (Number(d.rigs_donating) || 0) : 0;
            // "paused" only for an address that has donated before: `eligible` is exactly
            // "donations on AND ≥ 1 donation debit" (profileFor). Anyone else sees no row.
            const paused = donating === 0 && !!(dp && dp.eligible);
            row.style.display = (donating > 0 || paused) ? '' : 'none';
            const k = $id('acct-donate-k');
            if (k) k.title = DONATE_RULE;
            row.title = DONATE_RULE;
            const v = $id('acct-donate'), rigs = $id('acct-donate-rigs');
            if (donating > 0) {
                const online = Math.max(donating, Number(d.rigs_online) || 0);
                v.textContent = pctText(d.pct_min, d.pct_max) + ' of new earnings from ' + donating + ' of ' +
                    online + (online === 1 ? ' rig' : ' rigs') + ' online';
                v.style.color = 'var(--warn, inherit)';
                // The donating rigs by name; the % beside each only when they differ.
                const ws = Array.isArray(d.workers) ? d.workers : [];
                const mixed = Number(d.pct_min) !== Number(d.pct_max);
                const shown = ws.slice(0, 6).map(w => String(w && w.name || 'default') +
                    (mixed ? ' (' + (Number(w && w.percent) || 0) + ' %)' : ''));
                const more = ws.length - shown.length;
                rigs.textContent = shown.length ? shown.join(', ') + (more > 0 ? ' +' + more + ' more' : '') : '';
                rigs.style.display = shown.length ? 'block' : 'none';
            } else {
                v.textContent = 'paused — no tagged rig online';
                v.style.color = '';
                rigs.textContent = '';
                rigs.style.display = 'none';
            }
        }
        // P-03 badge. The server sends null for an untagged rig and for every rig while
        // donations are off, 0 for a donate0 rig — which equals no tag (§18.1 #2), so no badge.
        function donateBadge(pct) {
            const n = Number(pct);
            if (pct === null || pct === undefined || !Number.isFinite(n) || n <= 0) return '';
            return '<span class="wbadge" title="' + escHtml('This rig donates ' + n + ' % of what it earns to the prize pool. Rename it and restart the miner to change that.') +
                '">donates ' + escHtml(n) + ' %</span>';
        }

        // ── P-09 Donor profile — design §18.6 / §18.8 ──────────────────────────────────────
        // The server is the check for everything here. The client-side rules below only save a
        // miner a round trip (and a rate-limit slot); they mirror lib/donor-profiles.js — NAME_*
        // and BANNER / MAX_BANNER_BYTES — and must follow it if those ever change.
        const DP_NAME = { min: 2, max: 32, re: /^[A-Za-z0-9 \-_.&']+$/ };
        const DP_BANNER = { minW: 320, maxW: 1600, minH: 80, maxH: 400, minAspect: 2, maxAspect: 8, maxBytes: 300 * 1024 };
        // The exact file shape the server serves (lib/donor-profiles.js FILE_RE; donate.html keeps
        // the same fence). Anything else is never put in an <img src>.
        const DP_BANNER_URL_RE = /^\/uploads\/donors\/[0-9a-f]{16}\.(png|jpg|gif)$/;
        // Server reason codes → plain sentences. The name_* / banner_* / not_a_donor / blocked /
        // donations_off / nothing_* refusals already arrive as sentences in `error`, so only the
        // codes whose `error` is terse, or absent, need a line here.
        const DP_REASONS = {
            no_match: 'That ownership proof did not match this address\'s records. Enter a recent mining IP or the password your rig logs in with at the top of the page.',
            too_many_attempts: 'Too many failed attempts. Wait 5 minutes, then try again.',
            no_recorded_proof: 'Nothing is on record for this address yet. Mine at least one accepted share first.',
            bad_upload: 'The upload could not be read. Choose the image again and retry.'
        };
        // Refusals that would refuse every field alike — the proof, the throttle, or a fact about
        // the address or the pool. dpSave stops at the first one rather than spend the same
        // refused proof on the next field (each failure counts toward the lockout).
        const DP_STOP = new Set(['proof_required', 'no_match', 'too_many_attempts', 'proof_too_recent',
            'anchor_not_accepted_here', 'trivial_password', 'password_too_short', 'password_too_long',
            'password_charset', 'password_invalid', 'no_recorded_proof', 'account_not_found', 'lookup_failed',
            'not_found', 'blocked', 'not_a_donor', 'donations_off']);
        function dpErr(json, status, fallback) {
            if (!json) return fallback + (status ? ' (HTTP ' + status + ')' : '') + '.';
            const r = json.reason;
            if (r && DP_REASONS[r]) return DP_REASONS[r];
            if (r && PROOF_REASONS[r]) return (json.error ? json.error + ' — ' : '') + PROOF_REASONS[r] + '.';
            return json.error || (fallback + '.');
        }

        let dpProfile = null;      // the donor_profile last rendered — the buttons read it
        // What THIS tab submitted, for as long as the server still reports that submission as
        // pending (matched on its submit time). The API never returns a pending name or image,
        // so this is the only place the donor can see what is waiting; a reload forgets it.
        let dpMine = { addr: '', name: null, banner: null, link: null };
        let dpFile = null;         // the chosen banner file + its client-side reading
        let dpPickSeq = 0;         // drops a slow read of a file that was since replaced

        // A new address (or the demo) must not inherit the previous one's typed fields, file or
        // pending text. Called by lookup() only when the address actually changes. (The proof
        // box is P-00's; forgetPreviousAddress clears it.)
        function dpReset() {
            dpMine = { addr: '', name: null, banner: null, link: null };
            dpFile = null;
            dpPickSeq++;
            ['dp-name', 'dp-banner-file', 'dp-link'].forEach(function (id) {
                const el = $id(id); if (el) el.value = '';
            });
            ['dp-name-msg', 'dp-banner-msg', 'dp-link-msg', 'dp-save-msg'].forEach(function (id) { const el = $id(id); if (el) setMsg(el, '', true); });
            ['dp-name-hint', 'dp-banner-hint', 'dp-link-hint'].forEach(function (id) { const el = $id(id); if (el) { el.textContent = ''; el.className = 'dp-hint'; } });
            dpShowPreview(null);
            dpDisarm();
        }

        function dpLine(cls, label, text) {
            return '<div class="dp-line' + (cls ? ' ' + cls : '') + '">' +
                (label ? '<b>' + escHtml(label) + '</b> ' : '') + escHtml(text) + '</div>';
        }
        // The name change limit in words, from the summary's name.change_days (the operator's
        // setting): '' when there is no limit (0), so the caller's sentence simply ends earlier.
        function dpChangeEvery(days, prefix) {
            const d = Number.isSafeInteger(days) && days >= 0 ? days : 7;
            if (d === 0) return '';
            return prefix + (d === 1 ? 'once a day' : 'once every ' + d + ' days');
        }
        // "Rejected" / "Removed" news, with the operator's reason when one was given. The reason
        // IS shown on this page by design (§18.9) — the admin form says so beside the field.
        function dpVerdict(kind, what, v) {
            if (!v) return '';
            const head = what === 'rejected'
                ? 'Your last ' + kind + ' submission' + (v.at ? ', reviewed ' + fmtWhen(v.at) : '') + '.'
                : 'The pool took your ' + kind + ' off the wall' + (v.at ? ' on ' + fmtWhen(v.at) : '') + '.';
            return dpLine('bad', what === 'rejected' ? 'Not approved' : 'Removed', head +
                (v.reason ? ' Reason: ' + String(v.reason) : ' No reason was given.'));
        }
        const dpHasAny = (x) => !!x && (x.state !== 'none' || !!x.pending_at || !!x.rejected || !!x.removed);
        const dpHasLive = (x) => !!x && (x.state === 'shown' || x.state === 'expired');

        function renderDonor(dp) {
            const panel = $id('acct-donor');
            const link = $id('acct-donate-profile');
            dpProfile = (dp && typeof dp === 'object' && dp.name && dp.banner) ? dp : null;
            dp = dpProfile;
            // An older backend sends no `link`: the column is then simply not offered.
            const lk = dp && dp.link && typeof dp.link === 'object' ? dp.link : null;
            const anything = !!dp && (dpHasAny(dp.name) || dpHasAny(dp.banner) || (!!lk && dpHasAny(lk)));
            // Donations off and nothing here: the feature is simply not on this pool.
            const visible = !!dp && !(dp.refusal === 'donations_off' && !anything);
            panel.style.display = visible ? '' : 'none';
            if (link) link.style.display = visible ? 'block' : 'none';
            if (!visible) return;

            const slots = Number.isSafeInteger(dp.banner.slots) ? dp.banner.slots : 5;
            const canSubmit = dp.refusal === null && dp.eligible === true;
            const act = (x) => !!x.pending_at || dpHasLive(x);

            // Lead: why the forms are (or are not) there.
            let lead = '';
            if (dp.refusal === 'donations_off') {
                lead = dpLine('warn', 'Donations are switched off', 'on this pool, so a new name, banner or link cannot be submitted right now. You can still withdraw or remove what is here.');
            } else if (dp.refusal === 'blocked') {
                lead = dpLine('bad', 'Not available', 'This address cannot submit a donor name, banner or link. Contact the pool operator if you think this is a mistake.' +
                    (anything ? ' You can still withdraw or remove what is here.' : ''));
            } else if (dp.refusal === 'not_a_donor' || !dp.eligible) {
                lead = dpLine('', 'Donate from any rig to unlock.', 'Add a donateN tag to a rig\'s worker name, for example rig01-donate10. Once that rig has earned a share of a matured block, you can set your name, banner and link here.');
            } else {
                lead = dpLine('', '', 'Choose the name the donor wall shows for this address' +
                    (slots > 0 ? ', and a banner for when you rank in the top ' + slots + '.' : '.') +
                    ' A name is checked automatically and shows at once if it passes' + dpChangeEvery(dp.name.change_days, '; you can change it ') + '. A banner or a link is reviewed by the pool before it appears. If the pool turns down a banner or a link, or takes anything off the wall, the reason is shown here, on a page anyone with your address can open.');
            }
            $id('dp-lead').innerHTML = lead;

            const body = canSubmit || act(dp.name) || act(dp.banner) || (!!lk && act(lk));
            $id('dp-body').style.display = body ? '' : 'none';

            // ── name ──
            const n = dp.name;
            const nl = [];
            if (n.state === 'shown') nl.push(dpLine('ok', 'Showing', 'on the donor wall as “' + String(n.live || '') + '”.'));
            else if (n.state === 'expired') nl.push(dpLine('warn', 'Expired', 'Your approved name is off the wall because you have not donated for a while. It shows again after your next donation.'));
            // A name is never pending (the check is automatic); a request still waiting from an
            // older version is decided at the pool's next start, so this line can only show between
            // an upgrade and that start.
            if (n.pending_at) {
                nl.push(dpLine('warn', 'Being checked', 'A name submitted ' + fmtWhen(n.pending_at) + ' is waiting for the pool\'s automatic check.'));
            }
            nl.push(dpVerdict('name', 'rejected', n.rejected));
            nl.push(dpVerdict('name', 'removed', n.removed));
            if (Number.isFinite(n.change_available_at) && n.change_available_at > 0) {
                nl.push(dpLine('', 'Next change', dpChangeEvery(n.change_days, 'A donor name can be changed ') + '. You can change yours again from ' + fmtWhen(n.change_available_at) + '.'));
            }
            if (!nl.join('')) nl.push(dpLine('', '', 'No donor name yet. Until you set one, the wall shows your address, masked.'));
            $id('dp-name-lines').innerHTML = nl.join('');
            $id('dp-name-form').style.display = canSubmit ? '' : 'none';
            $id('dp-name-withdraw').style.display = n.pending_at ? '' : 'none';
            $id('dp-name-remove').style.display = dpHasLive(n) ? '' : 'none';

            // ── banner ──
            const b = dp.banner;
            const bl = [];
            const rank = Number.isSafeInteger(b.slot_rank) && b.slot_rank > 0 ? b.slot_rank : null;
            const liveUrl = (b.state === 'shown' && typeof b.live_url === 'string' && DP_BANNER_URL_RE.test(b.live_url)) ? b.live_url : null;
            if (b.state === 'shown') {
                if (slots === 0) bl.push(dpLine('warn', 'Approved, not showing', 'Banners are switched off on this pool right now.'));
                else if (b.showing === true) bl.push(dpLine('ok', 'Showing', 'You are #' + rank + ', inside the top ' + slots + ', so your banner is on the donor wall.'));
                else if (rank) bl.push(dpLine('warn', 'Approved, not showing', 'You are #' + rank + '. Your banner shows while you are in the top ' + slots + '.'));
                else bl.push(dpLine('warn', 'Approved, not showing', 'You are not ranked in the donor league right now. Your banner shows while you are in the top ' + slots + '.'));
            } else if (b.state === 'expired') {
                bl.push(dpLine('warn', 'Expired', 'Your approved banner is off the wall because you have not donated for a while. It shows again after your next donation, while you are in the top ' + slots + '.'));
            }
            const minePend = b.pending_at && dpMine.banner && dpMine.addr === currentAddr && dpMine.banner.at === b.pending_at ? dpMine.banner : null;
            if (b.pending_at) {
                bl.push(dpLine('warn', 'Waiting for review', (minePend ? 'Your ' + minePend.width + ' × ' + minePend.height + ' px banner (preview below), submitted ' : 'A banner submitted ') +
                    fmtWhen(b.pending_at) + '. Nothing shows on the wall until the pool approves it.' +
                    // A new submit replaces the waiting one (script07_design.md §18.4), so "change" is just Save.
                    (canSubmit && slots > 0 ? ' To change it, choose another image and press Save — it replaces this one.' : '')));
            }
            bl.push(dpVerdict('banner', 'rejected', b.rejected));
            bl.push(dpVerdict('banner', 'removed', b.removed));
            if (!bl.join('')) {
                bl.push(slots > 0
                    ? dpLine('', '', 'No banner yet. The top ' + slots + ' donors show one on the wall' + (rank ? ' — you are #' + rank + '.' : '.'))
                    : dpLine('', '', 'Banners are switched off on this pool.'));
            }
            $id('dp-banner-lines').innerHTML = bl.join('');

            const liveBox = $id('dp-banner-live'), liveImg = $id('dp-banner-live-img');
            if (liveUrl) {
                const w = Number(b.width), h = Number(b.height);
                if (Number.isSafeInteger(w) && w > 0 && Number.isSafeInteger(h) && h > 0) { liveImg.width = w; liveImg.height = h; }
                if (liveImg.getAttribute('src') !== liveUrl) liveImg.setAttribute('src', liveUrl);
                liveBox.style.display = '';
            } else {
                liveBox.style.display = 'none';
                liveImg.removeAttribute('src');
            }
            // The preview box: a freshly chosen file wins; otherwise this tab's pending submit.
            if (!(dpFile && dpFile.src)) dpShowPreview(minePend ? { src: minePend.src, width: minePend.width, height: minePend.height, cap: 'Waiting for review — shown from this tab only.' } : null);

            const bannerForm = canSubmit && slots > 0;
            $id('dp-banner-form').style.display = bannerForm ? '' : 'none';
            $id('dp-banner-withdraw').style.display = b.pending_at ? '' : 'none';
            $id('dp-banner-remove').style.display = dpHasLive(b) ? '' : 'none';

            // ── link (design §18.12) ──
            const linkCol = document.querySelector('.dp-col-link');
            if (linkCol) linkCol.style.display = lk ? '' : 'none';
            if (lk) renderDonorLink(lk, canSubmit);

            // One Save for whichever of the three forms is showing.
            $id('dp-save-row').style.display = canSubmit ? '' : 'none';
        }

        // The link column. The live link is public on the wall anyway, so it is shown; a pending
        // URL is never in the summary, so after a reload only its submit time is.
        function renderDonorLink(lk, canSubmit) {
            const ll = [];
            const view = lk.state === 'shown' ? dpLinkView(lk.live) : null;
            if (lk.state === 'shown' && view) ll.push(dpLine('ok', 'Showing', 'on your donor wall card, whatever your rank.'));
            else if (lk.state === 'expired') ll.push(dpLine('warn', 'Expired', 'Your approved link is off the wall because you have not donated for a while. It shows again after your next donation.'));
            const minePend = lk.pending_at && dpMine.link && dpMine.addr === currentAddr && dpMine.link.at === lk.pending_at ? dpMine.link : null;
            if (lk.pending_at) {
                ll.push(dpLine('warn', 'Waiting for review', (minePend ? 'Your link (below), submitted ' : 'A link submitted ') + fmtWhen(lk.pending_at) +
                    '. Nothing shows on the wall until the pool approves it.' +
                    (minePend ? '' : ' Its address is not shown here after a reload, because anyone who knows your address can open this page.') +
                    (canSubmit ? ' To change it, enter another link and press Save — it replaces this one.' : '')));
            }
            ll.push(dpVerdict('link', 'rejected', lk.rejected));
            ll.push(dpVerdict('link', 'removed', lk.removed));
            if (!ll.join('')) ll.push(dpLine('', '', 'No link yet. One link, reviewed by the pool, can sit on your card on the donor wall, whatever your rank. Changing your donor name later sends a live link back to review.'));
            $id('dp-link-lines').innerHTML = ll.join('');

            // This tab's own pending URL, as text only (a pending URL is never in the summary).
            const mine = $id('dp-link-mine');
            mine.textContent = minePend ? minePend.url : '';
            mine.style.display = minePend ? '' : 'none';

            const box = $id('dp-link-live'), a = $id('dp-link-live-a'), tag = $id('dp-link-live-tag');
            if (view) {
                a.href = view.url;                      // a property, never markup
                a.rel = 'nofollow ugc sponsored noopener noreferrer';
                if (view.kind === 'nostr') a.removeAttribute('target'); else a.target = '_blank';
                a.textContent = view.text;
                tag.textContent = view.kind === 'onion' ? 'Tor' : 'Nostr';
                tag.style.display = view.kind === 'web' ? 'none' : '';
                box.style.display = '';
            } else {
                a.removeAttribute('href'); a.textContent = '';
                box.style.display = 'none';
            }

            $id('dp-link-form').style.display = canSubmit ? '' : 'none';
            $id('dp-link-withdraw').style.display = lk.pending_at ? '' : 'none';
            $id('dp-link-remove').style.display = dpHasLive(lk) ? '' : 'none';
        }

        // The second fence on a live link from the summary (the server re-validates on read):
        // https:// or http:// to a v3 .onion, or nostr:npub1… / nprofile1…, no whitespace. The
        // text shown is derived from the URL, not taken from the API.
        const DP_ONION_RE = /^https?:\/\/[a-z2-7]{56}\.onion(:[0-9]{1,5})?(\/[^\s]*)?$/;
        const DP_NOSTR_RE = /^nostr:(npub1|nprofile1)[a-z0-9]{20,400}$/;
        function dpLinkView(l) {
            if (!l || typeof l.url !== 'string' || l.url.length > 200) return null;
            const u = l.url;
            if (DP_NOSTR_RE.test(u)) { const id = u.slice(6); return { url: u, kind: 'nostr', text: id.length > 13 ? id.slice(0, 9) + '…' + id.slice(-4) : id }; }
            if (!/^https?:\/\/[a-z0-9._-]+(:[0-9]{1,5})?(\/[^\s]*)?$/.test(u)) return null;
            let host;
            try { host = new URL(u).host; } catch (e) { return null; }
            if (DP_ONION_RE.test(u)) return { url: u, kind: 'onion', text: host };
            return u.slice(0, 8) === 'https://' ? { url: u, kind: 'web', text: host } : null;
        }
        // Whitespace, controls, soft hyphen, zero-width and bidi controls, the BOM and the
        // backslash (design §18.12 step 2), tested by code point.
        function dpBadLinkChar(s) {
            for (const ch of s) {
                const c = ch.codePointAt(0);
                if (c <= 0x20 || c === 0x5c || (c >= 0x7f && c <= 0xa0) || c === 0xad || (c >= 0x200b && c <= 0x200f) ||
                    c === 0x2028 || c === 0x2029 || (c >= 0x202a && c <= 0x202e) || (c >= 0x2060 && c <= 0x2064) ||
                    (c >= 0x206a && c <= 0x206f) || c === 0xfeff || /\s/.test(ch)) return true;
            }
            return false;
        }
        // Advice only: the pool's validator (lib/donor-profiles.js validateLink) is the check.
        function dpCheckLink(raw) {
            const s = String(raw || '').trim();
            if (!s) return { ok: false, link: s, text: '' };
            if (s.length > 200) return { ok: false, link: s, text: 'At most 200 characters (this is ' + s.length + ').' };
            if (dpBadLinkChar(s)) {
                return { ok: false, link: s, text: 'No spaces, invisible characters or backslashes inside a link.' };
            }
            if (!(/^https:\/\//i.test(s) || /^http:\/\/[a-z2-7]{56}\.onion/i.test(s) || /^nostr:(npub1|nprofile1)/i.test(s))) {
                return { ok: false, link: s, text: 'Use an https:// address, an http:// Tor .onion address, or nostr:npub1… / nostr:nprofile1… (plain http:// to a normal site is not accepted).' };
            }
            return { ok: true, link: s, text: '✓ Looks like an accepted kind of link. The pool checks the address when you submit, and a person reviews it before it shows.' };
        }
        function dpLinkHint() {
            const v = dpCheckLink($id('dp-link').value);
            const el = $id('dp-link-hint');
            el.textContent = v.text;
            el.className = 'dp-hint' + (v.text && !v.ok ? ' bad' : '');
        }

        function dpShowPreview(p) {
            const box = $id('dp-banner-preview'), img = $id('dp-banner-preview-img'), cap = $id('dp-banner-preview-cap');
            if (!box) return;
            if (!p || !p.src) { box.style.display = 'none'; img.removeAttribute('src'); cap.textContent = ''; return; }
            if (p.width > 0 && p.height > 0) { img.width = p.width; img.height = p.height; }
            img.setAttribute('src', p.src);
            cap.textContent = p.cap || '';
            box.style.display = '';
        }

        // Name rules, mirrored from lib/donor-profiles.js validateName: trim, collapse ASCII
        // whitespace, 2–32 chars of A-Z a-z 0-9 space - _ . & ', at least one letter or digit.
        function dpCheckName(raw) {
            const name = String(raw || '').replace(/[ \t\n\r\f\v]+/g, ' ').trim();
            if (!name) return { ok: false, name, text: '' };
            if (name.length < DP_NAME.min || name.length > DP_NAME.max) return { ok: false, name, text: 'Use 2–32 characters (this is ' + name.length + ').' };
            if (!DP_NAME.re.test(name)) return { ok: false, name, text: 'Only letters, digits, spaces and - _ . & \' are allowed — no accents, emoji or other symbols.' };
            if (!/[A-Za-z0-9]/.test(name)) return { ok: false, name, text: 'Include at least one letter or digit.' };
            return { ok: true, name, text: '✓ “' + name + '” fits the rules. The pool checks the words and that no other donor uses it when you submit.' };
        }
        function dpNameHint() {
            const v = dpCheckName($id('dp-name').value);
            const el = $id('dp-name-hint');
            el.textContent = v.text;
            el.className = 'dp-hint' + (v.text && !v.ok ? ' bad' : '');
        }

        // The same three signatures the server sniffs (lib/asset-manager.js SNIFFERS).
        function dpSniff(b) {
            if (b.length > 7 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
                b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'PNG';
            if (b.length > 2 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'JPG';
            if (b.length > 5 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 &&
                (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'GIF';
            return null;
        }
        function dpReadAs(file, how) {
            return new Promise(function (resolve, reject) {
                const fr = new FileReader();
                fr.onload = function () { resolve(fr.result); };
                fr.onerror = function () { reject(fr.error || new Error('read failed')); };
                if (how === 'buf') fr.readAsArrayBuffer(file); else fr.readAsDataURL(file);
            });
        }
        function dpImageSize(src) {
            return new Promise(function (resolve) {
                const im = new Image();
                im.onload = function () { resolve({ w: im.naturalWidth, h: im.naturalHeight }); };
                im.onerror = function () { resolve(null); };
                im.src = src;
            });
        }
        // Size and type are exact, so a failure there blocks the submit. Dimensions are only a
        // WARNING: the browser applies a JPEG's EXIF rotation to naturalWidth/Height and the
        // server reads the raw header, so the two can legitimately disagree — the server decides.
        async function dpPickFile() {
            const seq = ++dpPickSeq;
            const input = $id('dp-banner-file'), hint = $id('dp-banner-hint');
            const f = input.files && input.files[0];
            dpFile = null;
            hint.textContent = ''; hint.className = 'dp-hint';
            dpShowPreview(null);
            if (!f) { renderDonor(dpProfile); return; }
            const kb = Math.ceil(f.size / 1024);
            if (f.size > DP_BANNER.maxBytes) {
                dpFile = { file: f, block: true };
                hint.textContent = 'That file is ' + kb + ' KB. The limit is 300 KB.';
                hint.className = 'dp-hint bad';
                return;
            }
            try {
                const head = new Uint8Array(await dpReadAs(f.slice(0, 16), 'buf'));
                if (seq !== dpPickSeq) return;
                const type = dpSniff(head);
                if (!type) {
                    dpFile = { file: f, block: true };
                    hint.textContent = 'That is not a PNG, JPG or GIF image. SVG and WEBP are not accepted.';
                    hint.className = 'dp-hint bad';
                    return;
                }
                const src = await dpReadAs(f, 'url');
                if (seq !== dpPickSeq) return;
                const dim = await dpImageSize(src);
                if (seq !== dpPickSeq) return;
                dpFile = { file: f, block: false, src: src, w: dim ? dim.w : 0, h: dim ? dim.h : 0, type: type };
                if (!dim) {
                    hint.textContent = type + ' · ' + kb + ' KB. Your browser could not preview it; the pool checks it on upload.';
                    hint.className = 'dp-hint warn';
                    return;
                }
                const probs = [];
                if (dim.w < DP_BANNER.minW || dim.w > DP_BANNER.maxW) probs.push('width must be 320–1600 px');
                if (dim.h < DP_BANNER.minH || dim.h > DP_BANNER.maxH) probs.push('height must be 80–400 px');
                const ar = dim.w / dim.h;
                if (!(ar >= DP_BANNER.minAspect && ar <= DP_BANNER.maxAspect)) probs.push('it must be between 2:1 and 8:1 wide');
                dpShowPreview({ src: src, width: dim.w, height: dim.h, cap: 'Preview at the wall\'s 4:1 proportions — not submitted yet.' });
                hint.textContent = dim.w + ' × ' + dim.h + ' px · ' + type + ' · ' + kb + ' KB' +
                    (probs.length ? ' — the pool will likely refuse this: ' + probs.join('; ') + '.' : ' — ✓ fits the rules.');
                hint.className = 'dp-hint' + (probs.length ? ' warn' : '');
            } catch (e) {
                if (seq !== dpPickSeq) return;
                dpFile = { file: f, block: false };
                hint.textContent = 'Could not read the file here (' + e.message + '); the pool checks it on upload.';
                hint.className = 'dp-hint warn';
            }
        }

        // Re-read the summary for the SAME address and repaint (not lookup(): that resets the
        // ledger pagers and reloads every panel for a change that touched only this one).
        async function dpRefresh(addr) {
            try {
                const a = await getJson('/api/account/' + encodeURIComponent(addr));
                if (addr === currentAddr && !isDemo) renderSummary(a);
            } catch (e) { /* the panel keeps its last state; the message above says what happened */ }
        }

        // One field's request. The answer lands in that field's own message line, except a
        // refusal that would refuse every field (DP_STOP, or the 429 throttle): that one is
        // returned as `stop` for dpSave to show once and end the save on.
        async function dpSendOne(kind, addr, init, fallback, onOk) {
            let r, json;
            try {
                r = await fetch('/api/account/' + encodeURIComponent(addr) + '/donor-profile/' + kind,
                    Object.assign({ method: 'POST', credentials: 'same-origin' }, init));
                json = await r.json().catch(() => null);
            } catch (e) {
                return { ok: false, stop: fallback + ': ' + e.message + '.' };
            }
            if (addr !== currentAddr) return { ok: false, stop: '' };
            if (r.ok && json && json.success) {
                setMsg($id('dp-' + kind + '-msg'), onOk(json), true);
                return { ok: true };
            }
            const text = kind === 'banner' && r.status === 413 && !json
                ? 'That upload is too large for the pool to accept. A banner can be at most 300 KB.'
                : dpErr(json, r.status, fallback);
            if (r.status === 429 || (json && DP_STOP.has(json.reason))) return { ok: false, stop: text };
            setMsg($id('dp-' + kind + '-msg'), text, false);
            return { ok: false };
        }

        // The three senders, keyed by kind. Each clears its own input on success and returns
        // the sentence for its column.
        const DP_SEND = {
            name: function (addr, proof, job) {
                return dpSendOne('name', addr, {
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: job.v.name, proof: proof })
                }, 'The name could not be saved', function (json) {
                    // A name that passes is live at once — the summary re-read shows it.
                    $id('dp-name').value = '';
                    dpNameHint();
                    return 'Done — “' + String(json.name || job.v.name) + '” is on the donor wall now.' +
                        (json.link_review ? ' Your link went back to review so it is judged beside the new name; it is off the wall until the pool approves it.' : '');
                });
            },
            banner: function (addr, proof, job) {
                const picked = job.picked;
                const fd = new FormData();
                fd.append('proof', proof);
                // A fixed filename: the server never reads the client's, so there is no reason to
                // send the one from the donor's disk.
                fd.append('file', picked.file, 'banner');
                return dpSendOne('banner', addr, { body: fd }, 'The banner could not be submitted', function (json) {
                    dpMine = { addr: addr, name: dpMine.addr === addr ? dpMine.name : null,
                               link: dpMine.addr === addr ? dpMine.link : null,
                               banner: picked.src ? { src: picked.src, width: json.width, height: json.height, at: json.submitted_at } : null };
                    dpFile = null;
                    $id('dp-banner-file').value = '';
                    $id('dp-banner-hint').textContent = '';
                    dpShowPreview(null);
                    return 'Submitted (' + json.width + ' × ' + json.height + ' px). The pool reviews it before it appears' +
                        (json.replaced_pending ? '; it replaced the banner that was waiting.' : '.');
                });
            },
            link: function (addr, proof, job) {
                return dpSendOne('link', addr, {
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url: job.v.link, proof: proof })
                }, 'The link could not be submitted', function (json) {
                    // The normalised form the pool stored is what the reviewer will see; show that.
                    dpMine = { addr: addr, name: dpMine.addr === addr ? dpMine.name : null, banner: dpMine.addr === addr ? dpMine.banner : null,
                               link: { url: String(json.url || job.v.link), at: json.submitted_at } };
                    $id('dp-link').value = '';
                    dpLinkHint();
                    return 'Submitted. The pool reviews it before it appears' +
                        (json.replaced_pending ? '; it replaced the link that was waiting.' : '.');
                });
            }
        };

        // ONE save for name, banner and link. Only the fields filled in are sent, each to its own
        // route, name first — a new name sends a live link back to review, so a link saved in the
        // same click is judged beside it. Every filled field is checked here BEFORE any request,
        // so a typo in one never leaves the other two half-applied.
        async function dpSave() {
            if (!currentAddr) return;
            const msg = $id('dp-save-msg'), btn = $id('dp-save');
            // Enter in the name or link box reaches here past the disabled button.
            if (btn.disabled) return;
            if (demoBlock(msg)) return;
            ['dp-name-msg', 'dp-banner-msg', 'dp-link-msg'].forEach(function (id) { setMsg($id(id), '', true); });
            const shown = (id) => $id(id).style.display !== 'none';
            const jobs = [];
            const refuse = (kind, text) => {
                setMsg($id('dp-' + kind + '-msg'), text, false);
                setMsg(msg, 'Nothing was sent — fix the ' + kind + ' above, then save again.', false);
            };
            if (shown('dp-name-form') && $id('dp-name').value.trim()) {
                const v = dpCheckName($id('dp-name').value);
                if (!v.ok) return refuse('name', v.text);
                jobs.push({ kind: 'name', v: v });
            }
            // dpPickFile clears dpFile and fills it after an async read, so a file can be chosen
            // with nothing in dpFile yet — never skip it silently.
            const picked = $id('dp-banner-file').files;
            if (shown('dp-banner-form') && picked && picked.length && !dpFile) {
                return refuse('banner', 'Still reading the image — try again in a moment.');
            }
            if (shown('dp-banner-form') && dpFile && dpFile.file) {
                if (dpFile.block) return refuse('banner', $id('dp-banner-hint').textContent || 'That file cannot be used as a banner.');
                jobs.push({ kind: 'banner', picked: dpFile });
            }
            // The link column is hidden whole on an older backend (renderDonor), and its form
            // then keeps whatever display it last had — so the column is the test, too.
            const linkCol = document.querySelector('.dp-col-link');
            if (shown('dp-link-form') && !(linkCol && linkCol.style.display === 'none') && $id('dp-link').value.trim()) {
                const v = dpCheckLink($id('dp-link').value);
                if (!v.ok) return refuse('link', v.text);
                jobs.push({ kind: 'link', v: v });
            }
            if (!jobs.length) {
                setMsg(msg, 'Nothing to save yet — type a name or a link, or choose a banner image.', false);
                return;
            }
            const proof = getProof(msg);
            if (!proof) return;
            const addr = currentAddr;
            btn.disabled = true;
            setMsg(msg, 'Checking your proof and saving…', true);
            const saved = [], failed = [];
            let stop = null;
            try {
                for (const job of jobs) {
                    const out = await DP_SEND[job.kind](addr, proof, job);
                    if (addr !== currentAddr) return;
                    (out.ok ? saved : failed).push(job.kind);
                    if (out.stop !== undefined) { stop = out.stop; break; }
                }
            } finally { btn.disabled = false; }
            if (stop !== null) {
                setMsg(msg, stop + (saved.length ? ' (Saved before that: ' + saved.join(', ') + '.)' : ' Nothing was saved.'), false);
            } else if (failed.length) {
                setMsg(msg, (saved.length ? 'Saved: ' + saved.join(', ') + '. ' : '') + 'Not saved: ' + failed.join(', ') + ' — see the message under each.', false);
            } else {
                setMsg(msg, 'Saved — the result for each field is shown above.', true);
            }
            if (saved.length) await dpRefresh(addr);
        }

        // Taking the live item off the wall is a public change: the button arms on the first
        // click and acts on a second one within a few seconds (an in-page confirm, no dialog).
        let dpArmed = null;
        function dpDisarm() {
            if (!dpArmed) return;
            clearTimeout(dpArmed.timer);
            const btn = $id('dp-' + dpArmed.kind + '-remove');
            if (btn) btn.textContent = 'Remove from Contribute page';
            dpArmed = null;
        }
        async function dpDelete(kind, which) {
            if (!currentAddr) return;
            const msg = $id('dp-' + kind + '-msg');
            const btn = $id('dp-' + kind + (which === 'pending' ? '-withdraw' : '-remove'));
            if (demoBlock(msg)) return;
            const proof = getProof(msg);
            if (!proof) return;
            if (which === 'live' && !(dpArmed && dpArmed.kind === kind)) {
                dpDisarm();
                btn.textContent = 'Click again to remove';
                dpArmed = { kind: kind, timer: setTimeout(dpDisarm, 6000) };
                setMsg(msg, 'This takes your ' + kind + ' off the Contribute page. Click again to confirm.', true);
                return;
            }
            dpDisarm();
            const addr = currentAddr;
            btn.disabled = true;
            setMsg(msg, 'Checking your proof…', true);
            try {
                const r = await fetch('/api/account/' + encodeURIComponent(addr) + '/donor-profile/' + kind, {
                    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
                    body: JSON.stringify({ which: which, proof: proof })
                });
                const json = await r.json().catch(() => null);
                if (addr !== currentAddr) return;
                if (r.ok && json && json.success) {
                    if (which === 'pending' && dpMine.addr === addr) dpMine[kind] = null;
                    setMsg(msg, which === 'pending'
                        ? 'Deleted. The ' + kind + ' that was waiting will not be reviewed.'
                        : 'Removed. Your ' + kind + ' is off the Contribute page.', true);
                    await dpRefresh(addr);
                } else {
                    setMsg(msg, dpErr(json, r.status, which === 'pending' ? 'The submission could not be deleted' : 'The ' + kind + ' could not be removed'), false);
                }
            } catch (e) {
                setMsg(msg, 'Failed: ' + e.message, false);
            } finally { btn.disabled = false; }
        }

        // ── Built-in payout rails ─────────────────────────────────────────
        // Tor and Slatepack ship with every pool and pay only this address's own wallet, so
        // they carry no destination card and no enablement flag. Third-party rails live in
        // their own file under js/ and register themselves the same way (see payout-goblin.js).
        PayoutMethods.register({
            key: 'tor',
            label: 'Tor',
            radio: 'acct-pay-tor',
            radioLabel: 'acct-pay-tor-label',
            pane: 'acct-pay-tor-pane',
            // The default rail, and the one selected if the chosen rail becomes unavailable.
            // Tor qualifies because it has no isEnabled — it ships with every pool and pays
            // only this address's own wallet, so it can never be switched off underneath us.
            fallback: true,
            statuses: { tor_checking: 'sending (Tor)', tor_sending: 'sending (Tor)', tor_held: 'held — confirming',
                        tor_failed: 'failed — balance returned' },
            // A failed Tor payout is always refunded; P-08 says why, from the public fail_code.
            rowLabel: function (row) {
                return row && row.status === 'tor_failed' ? (TOR_FAIL_SHORT[row.fail_code] || null) : null;
            },
            // tor_checking is the queue: the scheduler picks a new payout up on its next pass
            // (every 60 s), so "sending now" was not yet true for up to a minute. tor_held: the one
            // attempt's outcome is unknown, so the pool reads its wallet until it can tell.
            pendingStatuses: { tor_checking: 'queued — sending starts within a minute', tor_sending: 'sending over Tor now…',
                               tor_held: 'held — the pool is confirming whether it went out; your amount stays reserved and nothing is sent twice' }
        });
        PayoutMethods.register({
            key: 'slatepack',
            label: 'Slatepack',
            radio: 'acct-pay-slatepack',
            radioLabel: 'acct-pay-slatepack-label',
            pane: 'acct-pay-slatepack-pane',
            statuses: { slatepack_pending: 'awaiting response', slatepack_failed: 'failed' },
            pendingStatuses: { slatepack_pending: 'awaiting your response slatepack' },
            onSummary: function (summary) { spSyncPending(summary && summary.pending_withdrawal); }
        });

        // ── Pending payout strip (one-pending-per-address slot) ────────────
        // Statuses the scheduler moves on by itself within minutes — the page polls while one is
        // showing (watchPending). A Held payout (and a legacy retry_scheduled row, which the
        // scheduler migrates on its first pass) settles on the pool's own wallet reads: confirmed
        // on the next pass that sees it mined, refunded only after two "absent" reads ≥ 10 min
        // apart. So it is followed SLOWLY — every 60 s for 30 min, which covers that two-read
        // refund with room to spare — rather than not at all: an unwatched Held row would leave
        // the miner staring at "held" until they thought to reload. Past 30 min it is an
        // operator case (alerted at 24 h) and a reload restarts the watch.
        // slatepack_pending waits on the miner, so polling it would only spend requests.
        const PENDING_IN_FLIGHT = ['tor_checking', 'tor_sending', 'finalizing'];
        const PENDING_SLOW = ['tor_held', 'retry_scheduled'];
        // One word for the placard tile. The tile does not print "#10 · tor", which reads as a
        // queue position ("10th in line"), not as the payout's id. The id stays on the strip,
        // labelled, because it is what the operator asks for.
        const PENDING_TILE = {
            tor_checking: 'Queued', tor_sending: 'Sending', finalizing: 'Settling',
            tor_held: 'Held', retry_scheduled: 'Checking', slatepack_pending: 'Awaiting you'
        };
        function renderPending(p) {
            const strip = $id('acct-pending-strip');
            watchPending(p);
            if (!p) {
                strip.style.display = 'none';
                $id('pl-pending').textContent = 'none';
                return;
            }
            // Rail-specific wording comes from the registry — this page holds no method names.
            let label = PayoutMethods.pendingLabel(p);
            const railName = PayoutMethods.methodLabel(p.method || 'tor');
            // (No "next attempt": nothing re-sends a Tor payout, so a legacy
            // retry_scheduled row's next_retry_at is a time at which nothing happens.)
            let text = 'Pending payout · ' + fmtGrin(p.amount) + ' via ' + railName + ' — ' + label;
            // The time a miner is actually waiting for: the next scheduler pass (≤ 60 s) plus the
            // send itself (the CLI is killed at wallet_send_timeout_ms, 120 s by default).
            if (p.status === 'tor_checking' || p.status === 'tor_sending') {
                text += ' · usually done within 1–3 minutes, this page updates by itself';
            }
            // How long it has been in flight (audit §J15-7). Every in-progress label on this
            // strip — "sending over Tor now…", "broadcasting to the Grin network — almost
            // done" — is written for the seconds-long normal case, and there was nothing to
            // read when it was not. §J4-3 is OPEN: a crash during tor_sending strands the row
            // permanently, the balance stays locked and the withdraw button stays disabled,
            // and the page said "almost done" about it forever. An age does not unstick it,
            // but it is the difference between a miner waiting and a miner reporting it.
            const startedAt = Number(p.created_at || 0);
            const ageMin = startedAt ? Math.floor((Date.now() / 1000 - startedAt) / 60) : 0;
            const inFlight = ['tor_checking', 'tor_sending', 'finalizing'].indexOf(p.status) !== -1;
            // fmtAge() is day-granular (it exists for account age), so it renders a 20-minute-old
            // payout as "0 days". A pending payout is a minutes-to-hours object; format it here.
            const fmtElapsed = function (mins) {
                if (mins < 1) return 'just now';
                if (mins < 60) return mins + (mins === 1 ? ' minute' : ' minutes') + ' ago';
                const h = Math.floor(mins / 60);
                if (h < 48) return h + (h === 1 ? ' hour' : ' hours') + ' ago';
                const d = Math.floor(h / 24);
                return d + (d === 1 ? ' day' : ' days') + ' ago';
            };
            if (startedAt) text += ' · requested ' + fmtElapsed(ageMin);
            if (p.status === 'slatepack_pending' && p.expires_at) text += ' · ' + minutesLeft(p.expires_at);
            if (inFlight && ageMin >= 30) {
                text += ' — this has been in progress for an unusually long time; if it does not '
                      + 'clear, contact the operator with the payout ID below.';
            }
            text += ' · payout ID ' + p.id;
            $id('acct-pending-text').innerHTML = escHtml(text).replace('Pending payout', '<b>Pending payout</b>');
            strip.style.display = 'flex';
            $id('pl-pending').textContent = (PENDING_TILE[p.status] || 'Pending') + ' · ' + railName;
        }

        // ── Live follow-up while a payout is in flight ─────────────────────
        // A Tor payout is queued by the request and SENT by the scheduler a minute or two later,
        // so the request's own answer can only ever say "queued". Without this the strip kept
        // saying "sending over Tor now…" until the miner thought to reload, and the result —
        // paid, held, returned — was never announced at all. Polls the account summary (one
        // cheap GET on the `public` bucket) every 15 s while the pending row is in flight, and
        // reports the outcome once it moves on. Stops after 15 min: past that the strip's own
        // "unusually long" line takes over, and a reload restarts the watch. A Held row is
        // followed at the slow rate above (PENDING_SLOW): sending → held is announced once, and
        // held → paid / refunded is announced like any other outcome.
        const PENDING_POLL_MS = 15000;
        const PENDING_SLOW_POLL_MS = 60000;
        const PENDING_WATCH_MAX_MS = 15 * 60 * 1000;
        const PENDING_SLOW_WATCH_MAX_MS = 30 * 60 * 1000;
        let pendingWatch = null; // { id, addr, method, amount, status, until, timer }

        function stopPendingWatch() {
            if (pendingWatch && pendingWatch.timer) clearTimeout(pendingWatch.timer);
            pendingWatch = null;
        }

        function watchPending(p) {
            if (isDemo) { stopPendingWatch(); return; }
            // A different address on screen: its payout is none of our business now.
            if (pendingWatch && pendingWatch.addr !== currentAddr) stopPendingWatch();
            const fast = !!(p && PENDING_IN_FLIGHT.indexOf(p.status) !== -1);
            const slow = !!(p && PENDING_SLOW.indexOf(p.status) !== -1);
            const w = pendingWatch;
            if (w && (!p || p.id !== w.id)) {
                // It left the pending slot: the history row says how it ended.
                stopPendingWatch();
                announcePayoutOutcome(w, null);
            } else if (w && p.status !== w.status) {
                if (!fast && !slow) {
                    // Parked somewhere this page does not follow.
                    stopPendingWatch();
                    announcePayoutOutcome(w, p);
                } else {
                    // Same payout, new state: sending → held is said once and still followed.
                    if (slow) announcePayoutOutcome(w, p);
                    w.status = p.status;
                    w.until = Date.now() + (slow ? PENDING_SLOW_WATCH_MAX_MS : PENDING_WATCH_MAX_MS);
                }
            }
            if (!fast && !slow) return;
            if (!pendingWatch) {
                pendingWatch = { id: p.id, addr: currentAddr, method: p.method || 'tor', amount: p.amount, status: p.status,
                                 until: Date.now() + (slow ? PENDING_SLOW_WATCH_MAX_MS : PENDING_WATCH_MAX_MS), timer: null };
            }
            if (pendingWatch.timer) clearTimeout(pendingWatch.timer);
            if (Date.now() > pendingWatch.until) return; // leave the watch object: no announce spam
            pendingWatch.timer = setTimeout(pollPending, slow ? PENDING_SLOW_POLL_MS : PENDING_POLL_MS);
        }

        async function pollPending() {
            const w = pendingWatch;
            if (!w || w.addr !== currentAddr || isDemo) return;
            w.timer = null;
            const slow = PENDING_SLOW.indexOf(w.status) !== -1;
            let a;
            try {
                a = await getJson('/api/account/' + encodeURIComponent(w.addr));
            } catch (e) {
                // A blip must not end the watch — try again on the next beat.
                if (pendingWatch === w) w.timer = setTimeout(pollPending, slow ? PENDING_SLOW_POLL_MS : PENDING_POLL_MS);
                return;
            }
            if (pendingWatch !== w || w.addr !== currentAddr) return;
            const p = a.pending_withdrawal || null;
            const same = p && p.id === w.id && p.status === w.status;
            if (same) {
                renderPending(p); // refresh the label + elapsed time; re-arms the timer
                return;
            }
            // It moved on: repaint the whole account once (balances, ledgers, history, the Tor
            // pause), and let renderSummary → renderPending → watchPending announce the outcome.
            renderSummary(a);
            loadLedger('in');
            loadLedger('out');
            loadWithdrawals();
        }

        // Outcome of a watched payout. `stillPending` is its row when it is still pending in a
        // state worth saying (Held), else null and the history row with its id says what happened.
        async function announcePayoutOutcome(w, stillPending) {
            // Only the Tor pane has a message line for this; the Slatepack rail reports its own
            // finalize result in its own panel.
            if (w.method !== 'tor') return;
            if (stillPending) { sayPayoutOutcome(w, null, stillPending); return; }
            let row = null;
            try {
                const data = await getJson('/api/account/' + encodeURIComponent(w.addr) + '/withdrawals?limit=5&offset=0');
                const rows = (data && data.withdrawals) || [];
                for (let i = 0; i < rows.length; i++) if (rows[i].id === w.id) { row = rows[i]; break; }
            } catch (e) { /* fall through to the neutral line */ }
            if (w.addr !== currentAddr) return;
            sayPayoutOutcome(w, row, null);
        }

        // ── Tor outcome wording, keyed on the public fail_code ───────────────
        // The plan's miner-facing copy. `offer` = whether the Slatepack offer follows: never for
        // pool_busy (the pool wallet cannot cover a payout right now, so a Slatepack would be
        // refused the same way — 503) and never for a code this page does not know. The "N of 5"
        // count is not repeated here: the Tor pause line directly below says it (renderTorPause).
        // wallet_offline_cleared is an operator's un-count; the miner's wording does not change.
        const TOR_FAIL_OUTCOME = {
            wallet_offline: { offer: true, text: '✗ Your wallet did not answer over Tor — your balance is back. Start your wallet listener and try again, or get it as a Slatepack now.' },
            wallet_offline_cleared: { offer: true, text: '✗ Your wallet did not answer over Tor — your balance is back. Start your wallet listener and try again, or get it as a Slatepack now.' },
            wallet_unreachable: { offer: true, text: '✗ The payout could not reach your wallet over Tor — your balance is back. Try again, or get it as a Slatepack now.' },
            wallet_not_findable: { offer: true, text: '✗ A fresh Tor connection could not find your wallet — your balance is back. Restart your wallet listener and check that your computer\'s clock is correct, then try again, or get it as a Slatepack now.' },
            pool_send_path: { offer: true, text: '✗ The pool could not deliver over Tor — your balance is back. Please use Slatepack; the operator has been alerted.' },
            pool_busy: { offer: false, tone: '', text: 'Another payment was ahead of yours, so this one could not be sent — your balance is back. Please try again in about 15 minutes.' },
            unknown: { offer: true, text: '✗ This payout did not go out — your balance is back.' }
        };
        const TOR_FAIL_GENERIC = { offer: false, text: '✗ Payout failed — the full amount is back in your balance.' };
        function torFailOutcome(code) {
            return Object.prototype.hasOwnProperty.call(TOR_FAIL_OUTCOME, code) ? TOR_FAIL_OUTCOME[code] : TOR_FAIL_GENERIC;
        }
        // P-08's short form of the same reasons (the rail's rowLabel). Every one was refunded.
        // Kept to two or three words: the Status column is narrow at phone width.
        const TOR_FAIL_SHORT = {
            wallet_offline: 'refunded — wallet offline',
            wallet_offline_cleared: 'refunded — wallet offline',
            wallet_unreachable: 'refunded — unreachable',
            wallet_not_findable: 'refunded — not findable',
            pool_send_path: 'refunded — pool side',
            pool_busy: 'refunded — pool busy',
            unknown: 'refunded — not sent'
        };

        function sayPayoutOutcome(w, row, stillPending) {
            const msg = $id('acct-withdraw-msg');
            if (!msg) return;
            const say = function (text, tone) {
                msg.textContent = text;
                msg.className = 'acct-msg' + (tone ? ' ' + tone : '');
            };
            if (stillPending) {
                // A legacy retry_scheduled row is settled by the same wallet reads (startup migration).
                if (stillPending.status === 'tor_held' || stillPending.status === 'retry_scheduled') {
                    say('Payout held — the pool is confirming whether it went out. Your amount stays reserved; nothing is sent twice. Payout ID ' + stillPending.id + '.', 'warn');
                }
                return;
            }
            if (row && row.status === 'confirmed') {
                // row.amount is the GROSS the balance was charged, not what arrived (the flat
                // withdrawal fee stays behind), so it is named as the payout, not as "received".
                // Sent is not paid: the transaction still has to mine (settlement from the server).
                if (row.settlement === 'mined') {
                    say('✓ Payout of ' + fmtGrin(row.amount) + ' paid to your wallet over Tor — mined on the Grin chain.', 'good');
                } else if (row.settlement === 'delayed') {
                    say('Payout of ' + fmtGrin(row.amount) + ' was sent over Tor but is delayed — the pool is checking it; your funds are safe. Payout ID ' + row.id + '.', 'warn');
                } else {
                    say('Payout of ' + fmtGrin(row.amount) + ' sent over Tor — confirming on the Grin network. It shows as paid ✓ in your history once mined, usually within minutes.', 'ok');
                }
            } else if (row && row.status === 'tor_failed') {
                const o = torFailOutcome(row.fail_code);
                say(o.text, o.tone === undefined ? 'err' : o.tone);
                torNo = o.offer ? 'failed' : null;
                renderSlatepackOffer(lastSummary);
            } else if (row && row.status === 'reversed') {
                say('✗ This payout never confirmed on the Grin network, so the pool cancelled it and returned the full amount, fee included, to your balance. You can request a new payout.', 'err');
            } else if (row && /_failed$/.test(String(row.status))) {
                say('✗ Payout failed — the full amount is back in your balance.', 'err');
            } else {
                say('Your payout has finished processing — see Withdrawal history below for the result.', 'ok');
            }
        }

        // ── Tor pause line (anti-abuse; the server decides, this page only words it) ──
        // tor_pause = { failures_24h, max, paused_until|null } from the summary. Paused ⇔ the
        // server sent paused_until; a count that reached the max without it is NOT a pause here.
        function torPauseLine(tp) {
            if (!tp) return null;
            if (tp.paused_until) {
                return { paused: true, text: 'Tor payouts are paused for this address until ' + fmtWhen(tp.paused_until) +
                         ' UTC after ' + tp.max + ' failed attempts in 24 h.' };
            }
            const n = Number(tp.failures_24h) || 0;
            if (n < 1) return null;
            return { paused: false, text: 'Failed Tor payouts in the last 24 h: ' + n + ' of ' + tp.max };
        }
        function renderTorPause(tp) {
            const el = $id('acct-tor-pause');
            if (!el) return;
            const line = torPauseLine(tp);
            el.textContent = line ? line.text : '';
            el.className = 'tor-pause' + (line && line.paused ? ' is-paused' : '');
        }

        // ── The Slatepack offer after a Tor "no" ─────────────────────────────
        // Which offer to show, if any — from the summary and the last Tor "no" on this page. The
        // pause wins (it is in the summary). A pending payout (Held included), a freeze or a
        // balance below the minimum hide it: the create would only be refused, and a button that
        // is guaranteed to fail is never shown.
        function slatepackOfferMode(a, reason) {
            if (!a) return null;
            if (a.pending_withdrawals || a.pending_withdrawal) return null;
            if (a.payouts_frozen) return null;
            if (!((Number(a.balance) || 0) >= (Number(a.min_withdrawal) || 0))) return null;
            if (a.tor_pause && a.tor_pause.paused_until) return 'paused';
            return (reason === 'preflight' || reason === 'failed') ? reason : null;
        }
        // The terms, before the click. N is the pool's live window from the summary; with none,
        // no number is invented.
        function slatepackOfferTerms(mins) {
            const n = Number(mins);
            const span = (mins != null && Number.isFinite(n) && n > 0) ? n + (n === 1 ? ' minute' : ' minutes') : 'a limited time';
            return 'You\'ll get a slatepack to paste into your wallet (grin-wallet receive); you then have ' + span +
                   ' to paste its reply here. It can\'t be cancelled — if the time runs out, the amount comes back.';
        }
        function renderSlatepackOffer(a) {
            const box = $id('acct-sp-offer');
            if (!box) return;
            // A new pending payout ends the "no" it answered: the offer does not come back when
            // that payout settles, only on the next "no".
            if (a && (a.pending_withdrawals || a.pending_withdrawal)) torNo = null;
            const mode = slatepackOfferMode(a, torNo);
            if (!mode) { box.style.display = 'none'; return; }
            $id('acct-sp-offer-terms').textContent = slatepackOfferTerms(a.slatepack_window_minutes);
            $id('acct-sp-offer-check').style.display = mode === 'preflight' ? '' : 'none';
            box.style.display = '';
        }
        // The one button. Switches the pane to Slatepack (so the S1 box, the copy button and the
        // response field are in view) and runs the EXISTING create — the same POST, the amount and
        // proof already typed, every server gate. Hidden first, so a double click cannot reach it
        // twice; the pause brings it back on the next summary if the create is refused.
        function sendAsSlatepack() {
            const box = $id('acct-sp-offer');
            if (box) box.style.display = 'none';
            torNo = null;
            const radio = $id('acct-pay-slatepack');
            if (radio) radio.checked = true;
            PayoutMethods.sync();
            slatepackCreate();
        }

        // ── P-01 hashrate chart (Day/Week/Month; retention caps at 100 days) ──
        // No per-range `bucket`: /hashrate/history returns RAW 5-min samples thinned to ≤288
        // points, so the real spacing is ~5 min (day) / ~35 min (week) / ~2.5 h (month) — never
        // a daily bucket: declaring 86400 would make the week/month axes print "MMM D" on
        // sub-hour points, repeating the same date across every tick. The chart derives the
        // label format from the timestamps themselves (charts-init.js).
        const RANGES = {
            day:   { hours: 24,  note: 'last 24h' },
            week:  { hours: 168, note: 'last 7 days' },
            month: { hours: 720, note: 'last 30 days' }
        };
        function renderChart(series) {
            const r = RANGES[acctRange] || RANGES.day;
            $id('acct-range-note').textContent = r.note;
            const has = Array.isArray(series) && series.length > 0;
            $id('acct-empty-hashrate').style.display = has ? 'none' : 'flex';
            if (typeof PoolCharts === 'undefined') return;
            PoolCharts.renderTrendLine('acct-hashrate-chart',
                (series || []).map(p => ({ t: p.t, v: p.gps })),
                { label: 'Your hashrate', valueFmt: PoolCharts.fmtGps });
        }
        async function loadChart() {
            if (isDemo) { renderChart(DEMO.series(acctRange)); return; }
            try {
                const r = RANGES[acctRange] || RANGES.day;
                const data = await getJson('/api/account/' + encodeURIComponent(currentAddr) + '/hashrate/history?hours=' + r.hours);
                renderChart((data && data.series) || []);
            } catch (e) { renderChart([]); }
        }

        // Account-wide online state = the P-03 worker LEDs summed, in three states: every
        // rig seen in 24 h is online, none is, or some are (shown as x / y so a dropped rig on a
        // multi-rig account reads as "one rig down", not "miner offline"). Drives the P-05
        // Status row and the header lamp together so they can never disagree. With no worker
        // rows yet (first paint, or nothing mined in 24 h) it is the plain online/offline flag.
        function renderOnlineState(online, total) {
            const st = $id('acct-status'), lamp = $id('acct-lamp'), lt = $id('acct-lamp-text');
            let text, lampText, cls = '', color = '';
            if (total > 0 && online > 0 && online < total) {
                text = 'Partial — ' + online + ' / ' + total + ' online';
                lampText = online + ' of ' + total + ' workers online';
                cls = ' warn'; color = 'var(--warn)';
            } else if (online > 0) {
                text = 'Online ⛏'; lampText = 'Miner online'; color = 'var(--ok)';
            } else {
                text = 'Offline'; lampText = 'Miner offline'; cls = ' warn';
            }
            st.textContent = text;
            st.style.color = color;
            lamp.className = 'master-lamp' + cls;
            lt.textContent = lampText;
        }

        // ── P-03 workers: 10-min + 24h windows merged, LED status ──────────
        function ledClass(w) {
            if (w.online) return 'wled on';
            const day = Math.floor(Date.now() / 1000) - 86400;
            if ((w.last_share_at || 0) > day) return 'wled dead';
            return 'wled';
        }
        function renderWorkers(w10, w24) {
            const tbody = $id('acct-workers');
            const byName = new Map();
            (w24 || []).forEach(w => byName.set(w.worker_name, {
                name: w.worker_name, hr10: 0, hr24: w.hashrate_gps || 0,
                shares: w.share_count || 0, last_share_at: w.last_share_at || 0,
                online: !!w.online, accepted: w.accepted, rejected: w.rejected, stale: w.stale,
                stale_pct: w.stale_pct, reject_pct: w.reject_pct,
                donate_percent: w.donate_percent
            }));
            (w10 || []).forEach(w => {
                const m = byName.get(w.worker_name) || { name: w.worker_name, hr24: 0, shares: w.share_count || 0 };
                m.hr10 = w.hashrate_gps || 0;
                m.online = !!w.online || m.online;
                m.last_share_at = Math.max(m.last_share_at || 0, w.last_share_at || 0);
                if (w.accepted != null) { m.accepted = w.accepted; m.rejected = w.rejected; m.stale = w.stale; }
                if (w.stale_pct != null) m.stale_pct = w.stale_pct;
                if (w.reject_pct != null) m.reject_pct = w.reject_pct;
                // Both windows read the % from the same worker name; take whichever sent one.
                if (w.donate_percent !== undefined) m.donate_percent = w.donate_percent;
                byName.set(w.worker_name, m);
            });
            const ws = [...byName.values()].sort((a, b) => (b.hr24 || 0) - (a.hr24 || 0));

            const online = ws.filter(w => w.online).length;
            $id('pl-workers').textContent = ws.length ? (online + ' / ' + ws.length) : '0';
            if (ws.length) renderOnlineState(online, ws.length);

            renderWorkerCharts(ws);
            if (!ws.length) { tbody.innerHTML = '<tr><td colspan="7">No worker activity in the last 24 hours</td></tr>'; return; }
            const pct = v => v == null ? '—' : Number(v).toFixed(1) + '%';
            const rate = v => (v > 0 ? fmtGps(v) : '—');
            tbody.innerHTML = ws.map(w =>
                '<tr>' +
                '<td><span class="' + ledClass(w) + '" title="' + (w.online ? 'Online' : 'Offline') + '"></span>' + escHtml(w.name || 'default') + donateBadge(w.donate_percent) + '</td>' +
                '<td class="num">' + escHtml(rate(w.hr10)) + '</td>' +
                '<td class="num">' + escHtml(rate(w.hr24)) + '</td>' +
                '<td class="num">' + Number(w.shares || 0).toLocaleString('en-US') + '</td>' +
                '<td class="num">' + pct(w.stale_pct) + '</td>' +
                '<td class="num">' + pct(w.reject_pct) + '</td>' +
                '<td' + (w.last_share_at ? ' title="' + escHtml(fmtWhen(w.last_share_at)) + '"' : '') + '>' +
                    escHtml(fmtAgo(w.last_share_at)) + '</td>' +
                '</tr>').join('');
        }
        async function loadWorkers() {
            const tbody = $id('acct-workers');
            if (isDemo) { renderWorkers(DEMO.workers10, DEMO.workers24); return; }
            tbody.innerHTML = '<tr><td colspan="7">Loading…</td></tr>';
            try {
                const [d10, d24] = await Promise.all([
                    getJson('/api/account/' + encodeURIComponent(currentAddr) + '/workers?window=10'),
                    getJson('/api/account/' + encodeURIComponent(currentAddr) + '/workers?window=1440')
                ]);
                renderWorkers((d10 && d10.workers) || [], (d24 && d24.workers) || []);
            } catch (e) {
                tbody.innerHTML = '<tr><td colspan="7">Worker data unavailable</td></tr>';
            }
        }

        // Per-worker hashrate bars (10-min rates) + aggregate live share-quality doughnut.
        function renderWorkerCharts(ws) {
            ws = Array.isArray(ws) ? ws : [];
            if (typeof PoolCharts !== 'undefined' && PoolCharts.renderBarChart) {
                const wrap = $id('acct-workers-chart-wrap');
                const withRate = ws.filter(w => (Number(w.hr10) || 0) > 0);
                if (withRate.length) {
                    wrap.style.display = '';
                    PoolCharts.renderBarChart('acct-workers-chart',
                        withRate.map(w => w.name || 'default'),
                        withRate.map(w => Number(w.hr10) || 0),
                        { label: 'Hashrate', valueFmt: fmtGps });
                } else {
                    wrap.style.display = 'none';
                }
            }

            let acc = 0, stl = 0, rej = 0, haveLive = false;
            ws.forEach(w => {
                if (w.accepted != null || w.stale != null || w.rejected != null) {
                    haveLive = true;
                    acc += Number(w.accepted) || 0;
                    stl += Number(w.stale) || 0;
                    rej += Number(w.rejected) || 0;
                }
            });
            const empty = $id('acct-quality-empty');
            const total = acc + stl + rej;
            if (!haveLive || total === 0) {
                empty.style.display = '';
                $id('q-valid').textContent = $id('q-stale').textContent = $id('q-reject').textContent = '—';
                return;
            }
            empty.style.display = 'none';
            const pct = v => (v / total * 100).toFixed(1) + '%';
            $id('q-valid').textContent  = acc.toLocaleString('en-US') + ' (' + pct(acc) + ')';
            $id('q-stale').textContent  = stl.toLocaleString('en-US') + ' (' + pct(stl) + ')';
            $id('q-reject').textContent = rej.toLocaleString('en-US') + ' (' + pct(rej) + ')';
            if (typeof PoolCharts !== 'undefined' && PoolCharts.renderDoughnutChart) {
                PoolCharts.renderDoughnutChart('acct-quality-chart',
                    ['Valid', 'Stale', 'Rejected'], [acc, stl, rej],
                    { colors: ['#3fb950', '#d29922', '#f85149'] });
            }
        }

        // ── P-05 earnings table (credits per period × cached spot price) ───
        function renderEarnings(earn, price) {
            const p = (price && price.data) || {};
            const rowsSpec = [
                ['Last 60 minutes', earn.periods.h1],
                ['Last 24 hours', earn.periods.h24],
                ['Last 7 days', earn.periods.d7],
                ['Last 30 days', earn.periods.d30]
            ];
            $id('fx-body').innerHTML = rowsSpec.map(([label, grin]) => {
                const g = Number(grin) || 0;
                const btc = (typeof p.btc === 'number') ? (g * p.btc).toFixed(8) : '—';
                const usd = (typeof p.usd === 'number') ? (g * p.usd).toFixed(2) : '—';
                return '<tr><td>' + label + '</td><td class="grin">' + g.toFixed(4) + '</td><td>' + btc + '</td><td>' + usd + '</td></tr>';
            }).join('');
            renderPrizes(earn.prizes);
            $id('in-sum').textContent = 'Σ 30d +' + Number(earn.in_30d || 0).toFixed(2) + ' ツ';
            $id('out-sum').textContent = 'Σ 30d −' + Number(earn.out_30d || 0).toFixed(2) + ' ツ';
        }
        function renderPrizes(prizes) {
            const el = $id('acct-prizes-text');
            if (!prizes) { el.textContent = 'Draw prizes won: —'; return; }
            const count = Number(prizes.count) || 0;
            el.textContent = count
                ? 'Draw prizes won: ' + count.toLocaleString('en-US') + ' (' + Number(prizes.total_grin).toLocaleString('en-US',
                  { minimumFractionDigits: 4, maximumFractionDigits: 4 }) + ' GRIN in total)'
                : 'Draw prizes won: none yet';
        }
        async function loadEarnings() {
            if (isDemo) { renderEarnings(DEMO.earnings, DEMO.price); return; }
            try {
                const [earn, price] = await Promise.all([
                    getJson('/api/account/' + encodeURIComponent(currentAddr) + '/earnings'),
                    getJson('/api/public/price').catch(() => null)
                ]);
                renderEarnings(earn, price);
            } catch (e) { /* table keeps placeholders */ }
        }

        // ── P-06/P-07 split ledgers (server-paged, 5/page) ─────────────────
        const EVENT_LABEL = {
            'credit/block': 'block reward',
            'credit/streak': 'streak bonus',
            'credit/join_bonus': 'join bonus',
            'credit/prize_award': 'prize',
            'credit/jackpot': 'jackpot',
            'credit/lottery': 'prize won',
            'credit/admin_inject': 'adjustment',
            // A payout shows in Money out ONCE, as its lock at request time (gross, fee included).
            // The confirm-time 'debit' rows only drain the locked balance, so the server filters
            // them out of both split views; 'debit/withdrawal' still labels the admin's manual
            // out-of-band payout, which does draw on spendable balance directly.
            'lock/withdrawal': 'payout requested',
            'debit/withdrawal': 'payout',
            'debit/withdrawal_fee': 'payout fee',
            'debit/donation': 'donation',
            'debit/dormant_sweep': 'balance disposed (abandoned → prize pool)',
            'reversal/withdrawal': 'payout returned',
            // A payout marked paid whose transaction never mined: the pool cancelled it and put
            // the whole amount back, the flat fee as its own line.
            'credit/withdrawal_reversed': 'payout reversed — not mined',
            'credit/withdrawal_fee_reversed': 'payout fee returned',
            'reversal/block': 'orphan clawback',
            'reversal/jackpot': 'jackpot clawback'
        };
        // A payout row names its rail ("payout returned · Tor") from `payout_method`, which the
        // server sets on withdrawal rows only. The registry words it, and falls back to the raw
        // method string for a rail the pool has since removed.
        function eventLabel(row) {
            const base = EVENT_LABEL[row.event_type + '/' + row.reference_type] ||
                   (row.event_type + (row.reference_type ? ' · ' + row.reference_type : ''));
            return row.payout_method ? base + ' · ' + PayoutMethods.methodLabel(row.payout_method) : base;
        }
        function renderLedger(dir, rows, total) {
            const tbody = $id('log-' + dir);
            const st = ledger[dir];
            st.total = total || 0;
            tbody.textContent = '';
            if (!rows.length) {
                const tr = document.createElement('tr');
                const td = document.createElement('td');
                td.colSpan = 4; td.textContent = st.page > 0 ? 'No more entries' : 'No activity yet';
                tr.appendChild(td); tbody.appendChild(tr);
            }
            rows.forEach(row => {
                const tr = document.createElement('tr');
                const sign = dir === 'in' ? '+' : '−';
                // Block-derived rows (reward credit / orphan clawback) carry the block HEIGHT in
                // reference_id (rewards.js + orphan-detector.js) — deep-link the event to it so the
                // miner can independently verify the block on a chain explorer.
                const isBlockRow = row.reference_type === 'block' && row.reference_id;
                [fmtShort(row.created_at), eventLabel(row),
                 sign + Number(row.amount || 0).toFixed(4), Number(row.balance_after || 0).toFixed(4)
                ].forEach((text, i) => {
                    const td = document.createElement('td');
                    if (i >= 2) td.className = 'num' + (i === 2 ? (dir === 'in' ? ' amt-in' : ' amt-out') : '');
                    if (i === 1 && isBlockRow && window.Explorer) {
                        const h = Number(row.reference_id);
                        td.innerHTML = window.Explorer.link('block', h, text + ' · #' + h.toLocaleString('en-US'));
                    } else {
                        td.textContent = text;
                    }
                    tr.appendChild(td);
                });
                tbody.appendChild(tr);
            });
            const pages = Math.max(1, Math.ceil(st.total / LEDGER_PAGE_SIZE));
            $id(dir + '-page-label').textContent = 'Page ' + (st.page + 1) + ' of ' + pages;
            $id(dir + '-prev').disabled = st.page <= 0;
            $id(dir + '-next').disabled = st.page >= pages - 1;
            updateExportLink(dir);
        }
        async function loadLedger(dir) {
            if (isDemo) {
                const all = DEMO.ledger[dir];
                const start = ledger[dir].page * LEDGER_PAGE_SIZE;
                renderLedger(dir, all.slice(start, start + LEDGER_PAGE_SIZE), all.length);
                return;
            }
            const tbody = $id('log-' + dir);
            tbody.innerHTML = '<tr><td colspan="4">Loading…</td></tr>';
            try {
                const data = await getJson('/api/account/' + encodeURIComponent(currentAddr) +
                    '/balance/log?direction=' + dir + '&limit=' + LEDGER_PAGE_SIZE + '&offset=' + (ledger[dir].page * LEDGER_PAGE_SIZE));
                renderLedger(dir, (data && data.log) || [], (data && data.total) || 0);
            } catch (e) {
                tbody.innerHTML = '<tr><td colspan="4">Ledger unavailable</td></tr>';
            }
        }
        function updateExportLink(dir) {
            const a = $id(dir + '-export');
            if (isDemo) { a.href = '#'; return; }
            const days = $id(dir + '-export-days').value;
            a.href = '/api/account/' + encodeURIComponent(currentAddr) +
                '/balance/log?direction=' + dir + '&format=csv' + (days ? '&days=' + days : '');
        }

        // ── Withdrawal history (P-08) — payouts only, from the withdrawals table (kept forever) ──
        // Method and status wording both come from the rail registry. History rows are kept
        // forever, so rows from a rail the pool has since removed still render — the registry
        // falls back to the stored method/status string rather than showing "undefined".
        function renderWithdrawals(rows, total) {
            const tbody = $id('log-wd');
            wd.total = total || 0;
            $id('wd-count').textContent = wd.total + (wd.total === 1 ? ' payout' : ' payouts');
            tbody.textContent = '';
            if (!rows.length) {
                const tr = document.createElement('tr'), td = document.createElement('td');
                td.colSpan = 7; td.textContent = wd.page > 0 ? 'No more entries' : 'No payouts yet';
                tr.appendChild(td); tbody.appendChild(tr);
            }
            rows.forEach(row => {
                const tr = document.createElement('tr');
                // The fee shown is the FLAT withdrawal fee the miner was charged (fee_charged),
                // never row.fee — that is the real chain fee the POOL wallet paid (~0.02), and
                // showing it here contradicted the 0.04 the request form quoted.
                // The fee is taken only when a payout is paid: a pending one shows the fee it
                // WILL take (received follows once it lands), a failed / cancelled / expired one
                // returned the whole amount, so it shows neither. Payouts from before the flat
                // fee carry fee_charged 0, which is what they were charged.
                const fee = Number(row.fee_charged || 0);
                const paid = row.status === 'confirmed';
                // Paid is not received until the transaction mined: an unmined paid row shows what
                // WILL arrive, marked pending in words (not colour only). An older server with no
                // settlement falls back to the kernel proof, like PayoutMethods.statusLabel.
                const mined = paid && (row.settlement ? row.settlement === 'mined' : !!row.has_kernel_proof);
                const pending = PENDING_IN_FLIGHT.indexOf(row.status) !== -1 ||
                                PENDING_SLOW.indexOf(row.status) !== -1 || row.status === 'slatepack_pending';
                const cells = [
                    fmtShort(row.created_at),
                    row.confirmed_at ? fmtShort(row.confirmed_at) : '—',
                    null,   // Method · Status, built below
                    '−' + Number(row.amount || 0).toFixed(4),
                    (paid || pending) ? fee.toFixed(4) : '—',
                    paid ? (Number(row.amount || 0) - fee).toFixed(4) + (mined ? '' : ' pending') : '—'
                ];
                cells.forEach((text, i) => {
                    const td = document.createElement('td');
                    if (i === 2) {
                        // One column for both: the rail name, then its status (text-only DOM).
                        const rail = document.createElement('span');
                        rail.className = 'wd-rail';
                        rail.textContent = PayoutMethods.methodLabel(row.method);
                        td.appendChild(rail);
                        td.appendChild(document.createTextNode(' · ' + PayoutMethods.statusLabel(row)));
                    } else {
                        if (i === 3) td.className = 'num amt-out';
                        else if (i === 4) td.className = 'num';
                        else if (i === 5) {
                            td.className = paid && !mined ? 'num dim' : 'num';
                            if (paid && !mined) td.title = 'Not yet mined — this is what reaches your wallet once the transaction is on the Grin chain';
                        }
                        td.textContent = text;
                    }
                    tr.appendChild(td);
                });
                // Proof: the payout tx's on-chain kernel excess (Grin's payment-proof primitive),
                // deep-linked to a chain explorer. Backfilled once the tx mines — until then (or
                // for pre-feature/Tor-without-owner-API payouts) show a neutral placeholder.
                //
                // The API no longer returns the kernel with the row (audit §J11-2): it sends
                // `has_kernel_proof` only, and the value arrives from the ownership-gated
                // POST …/withdrawals/proofs into revealedProofs. `row.kernel_excess` is still
                // read first so the demo fixture below keeps working unchanged.
                const kernel = row.kernel_excess || revealedProofs[row.id];
                const signed = revealedPaymentProofs[row.id];
                const proof = document.createElement('td');
                if (kernel && window.Explorer) {
                    // Label = the Tx ID itself (truncated, same form as payment-history.html P-05)
                    // so the miner can match it against `grin-wallet txs`; the full kernel rides
                    // in the tooltip. textContent-safe: Explorer.link escapes both.
                    const k = String(kernel);
                    proof.innerHTML = window.Explorer.link('kernel', k,
                        (k.length > 16 ? k.slice(0, 8) + '…' + k.slice(-6) : k) + ' ↗', 'tx-id');
                    if (proof.firstChild && proof.firstChild.nodeType === 1) {
                        proof.firstChild.title = 'Tx ID (kernel) ' + k + ' — open on the Grin chain explorer';
                    }
                    // The signed proof: a real file the miner can hand to anyone. Built as a
                    // Blob client-side from the object the gated route returned — no second
                    // request, no URL that could land in a log, and the pool never serves a
                    // file it did not sign for. Text-only DOM: the proof came from OUR API but
                    // its fields are chain/wallet strings, so nothing is innerHTML'd.
                    if (signed) {
                        proof.appendChild(document.createTextNode(' · '));
                        const dl = document.createElement('a');
                        dl.href = '#';
                        dl.className = 'xplink';
                        dl.textContent = '⬇ file';
                        dl.title = 'Download the signed payment proof (JSON) — your wallet\'s signature over amount + kernel + sender; verify with grin-wallet verify_proof';
                        dl.addEventListener('click', (ev) => { ev.preventDefault(); downloadPaymentProof(row.id, signed); });
                        proof.appendChild(dl);
                    } else if (row.has_payment_proof) {
                        proof.appendChild(document.createTextNode(' · '));
                        const hint = document.createElement('span');
                        hint.className = 'dim';
                        hint.textContent = 'file';
                        hint.title = 'A signed payment proof is on record — press "Reveal proofs" to download it';
                        proof.appendChild(hint);
                    }
                } else if (row.has_kernel_proof) {
                    proof.className = 'dim';
                    proof.textContent = 'hidden';
                    proof.title = 'On-chain proof on record — press "Reveal proofs" with your ownership proof to show it';
                } else {
                    proof.className = 'dim';
                    proof.textContent = row.status === 'confirmed' ? 'pending' : '—';
                    proof.title = row.status === 'confirmed'
                        ? 'On-chain proof appears once the payout tx is mined'
                        : '';
                }
                tr.appendChild(proof);
                tbody.appendChild(tr);
            });
            const pages = Math.max(1, Math.ceil(wd.total / PAGE_SIZE));
            $id('wd-page-label').textContent = 'Page ' + (wd.page + 1) + ' of ' + pages;
            $id('wd-prev').disabled = wd.page <= 0;
            $id('wd-next').disabled = wd.page >= pages - 1;
            $id('wd-export').href = isDemo ? '#'
                : '/api/account/' + encodeURIComponent(currentAddr) + '/withdrawals?format=csv';
        }
        async function loadWithdrawals() {
            if (isDemo) {
                const all = DEMO.withdrawals;
                const start = wd.page * PAGE_SIZE;
                renderWithdrawals(all.slice(start, start + PAGE_SIZE), all.length);
                return;
            }
            const tbody = $id('log-wd');
            tbody.innerHTML = '<tr><td colspan="7">Loading…</td></tr>';
            try {
                const data = await getJson('/api/account/' + encodeURIComponent(currentAddr) +
                    '/withdrawals?limit=' + PAGE_SIZE + '&offset=' + (wd.page * PAGE_SIZE));
                renderWithdrawals((data && data.withdrawals) || [], (data && data.total) || 0);
            } catch (e) {
                tbody.innerHTML = '<tr><td colspan="7">History unavailable</td></tr>';
            }
        }

        // ── Reveal on-chain payment proofs (ownership-gated) ────────────────
        // The kernel excess is the one account-page field that costs an ownership proof
        // (audit §J11-2). It names a specific transaction in the Grin chain, permanently, so
        // serving it beside an address to anyone who asks would be a public
        // address-to-chain index on a coin whose whole point is that no such index exists.
        // The public /api/pool/payments feed carries the kernel too (operator
        // decision, payment-history.html P-05 Tx ID) — but beside a MASKED address and only the
        // last ≤500 payouts. This route is all-time and keyed by the FULL address, so it keeps
        // the gate: removing it would complete the table the mask is there to prevent.
        // The gate is the SAME one every payout action uses — getProof() reads the single
        // proof box at the top of the page — so this adds no new secret for the miner to hold.
        async function revealProofs() {
            const msg = $id('wd-proof-msg');
            if (!currentAddr) return;
            if (demoBlock(msg)) return;
            const proof = getProof(msg);
            if (!proof) return;
            const btn = $id('wd-reveal-proofs');
            btn.disabled = true;
            setMsg(msg, 'Verifying ownership…', true);
            try {
                const r = await fetch('/api/account/' + encodeURIComponent(currentAddr) + '/withdrawals/proofs', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'same-origin',
                    body: JSON.stringify({ proof: proof })
                });
                const json = await r.json().catch(() => null);
                if (r.ok && json && json.proofs) {
                    revealedProofs = json.proofs;
                    revealedPaymentProofs = (json.payment_proofs && typeof json.payment_proofs === 'object') ? json.payment_proofs : {};
                    const n = json.count || 0;
                    const ns = json.payment_proof_count || 0;
                    setMsg(msg, n
                        ? n + (n === 1 ? ' proof' : ' proofs') + ' loaded — the Proof column now shows each Tx ID, linked to the chain explorer' +
                          (ns ? '; ' + ns + ' signed payment proof' + (ns === 1 ? '' : 's') + ' ready to download (⬇ file).' : '.')
                        : 'No on-chain proofs on record yet. They appear once a payout transaction is mined.', true);
                    loadWithdrawals();   // repaint the current page with the kernels merged in
                } else {
                    setMsg(msg, apiErr(json, 'Could not verify ownership'), false);
                }
            } catch (e) {
                setMsg(msg, 'Could not load proofs: ' + e.message, false);
            }
            btn.disabled = false;
        }

        // Save one signed proof as the exact JSON grin-wallet's export_proof would write, so
        // `grin-wallet verify_proof payout-<id>-proof.json` and the explorer's /proof page both
        // accept it unchanged. Object URL is revoked after the click — nothing lingers.
        function downloadPaymentProof(withdrawalId, proof) {
            try {
                const blob = new Blob([JSON.stringify(proof, null, 2) + '\n'], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = 'payout-' + String(withdrawalId).replace(/[^0-9]/g, '') + '-proof.json';
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
            } catch (e) {
                const msg = $id('wd-proof-msg');
                if (msg) setMsg(msg, 'Could not build the proof file: ' + e.message, false);
            }
        }

        // ── Tor wallet check (on demand — the "Check Tor wallet" button) ───
        // GET /tor-check is TRI-STATE and only `online` picks the wording; the raw reason goes in
        // the title for whoever is debugging. Reasons (API_DOC_META in routes/public.js):
        //   true  → reachable · reachable_auth           (a grin-wallet answered, or asked for auth)
        //   false → onion_unreachable · onion_timeout · no_answer · not_wallet · invalid_format
        //   null  → tor_unavailable · derivation_failed · probe_failed   (OUR tor could not look —
        //           says nothing about the wallet; the payout gate fails open on it)
        // Advisory only: "Pay" is never disabled on this answer — the pool re-probes at request
        // time and is the authority (a confident ✗ there is a 409 with nothing locked).
        const TOR_STATUS_TEXT = {
            yes: '✓ Your wallet answered',
            no: '✗ No answer — start your wallet listener, or use Slatepack',
            unknown: 'Couldn\'t check from here — you can still request the payout'
        };
        function setTorStatus(online, reason) {
            const el = $id('acct-tor');
            if (!el) return;
            el.textContent = online === true ? TOR_STATUS_TEXT.yes
                : online === false ? TOR_STATUS_TEXT.no : TOR_STATUS_TEXT.unknown;
            el.className = 'tor-status ' + (online === true ? 'is-yes' : online === false ? 'is-no' : 'is-unknown');
            el.title = reason ? 'reason: ' + reason : '';
        }
        // Bumped on every new check AND every lookup, so a slow probe (up to ~30 s) for the
        // previous address can never write its answer under the one now on screen.
        let torSeq = 0;
        function resetTorStatus() {
            torSeq++;
            const el = $id('acct-tor');
            if (el) { el.textContent = ''; el.title = ''; el.className = 'tor-status'; }
            const btn = $id('acct-tor-check');
            if (btn) btn.disabled = false;
        }
        async function torCheck(addr) {
            const el = $id('acct-tor');
            const btn = $id('acct-tor-check');
            if (!el || !addr) return;
            const seq = ++torSeq;
            if (isDemo) { setTorStatus(true, 'demo'); el.textContent += ' (demo)'; return; }
            if (btn) btn.disabled = true;
            el.textContent = 'Checking… (can take up to 30 s)';
            el.className = 'tor-status';
            el.title = '';
            try {
                // fresh=1: a miner who just started their listener must not get the ✗ from a
                // minute ago. The server serves answers younger than 10 s from cache regardless.
                const r = await getJson('/api/account/' + encodeURIComponent(addr) + '/tor-check?fresh=1');
                if (seq !== torSeq) return;
                setTorStatus(r.online === true ? true : r.online === false ? false : null, r.reason);
            } catch (e) {
                // Rate limit, 5xx or network — we did not look, so never a ✗.
                if (seq !== torSeq) return;
                setTorStatus(null, e.message);
            } finally {
                if (seq === torSeq && btn) btn.disabled = false;
            }
        }

        // ── Mutations (withdraw / slatepack — all ownership-gated) ─────────
        function demoBlock(msgEl) {
            if (!isDemo) return false;
            setMsg(msgEl, 'Demo account — actions are disabled.', false);
            return true;
        }

        // One gate, all actions: returns the trimmed proof (IP or rig password) or '' after
        // showing the "fill the gate" message. Friendlier text for backend reason codes.
        function getProof(msgEl) {
            const proof = $id('acct-ip-proof').value.trim();
            if (!proof) setMsg(msgEl, 'Enter your ownership proof above — a recent mining IP or your rig\'s stratum password.', false);
            return proof;
        }
        const PROOF_REASONS = {
            no_match: 'the IP/password did not match this address\'s records',
            trivial_password: 'that password is too common to count as proof — use your mining IP instead',
            password_too_short: 'a rig password must be at least 8 characters to count as proof — use your mining IP instead',
            password_too_long: 'a rig password longer than 128 characters cannot be used as proof',
            password_charset: 'a rig password with accented or non-Latin characters is never recorded as proof — use your mining IP instead, then set a numeric PIN on the rig',
            password_invalid: 'that proof could not be read — enter a mining IP or your rig password',
            too_many_attempts: 'too many failed attempts — wait 5 minutes',
            no_recorded_proof: 'nothing on record yet — submit at least one accepted share first',
            proof_required: 'enter your ownership proof above',
            account_not_found: 'no mining account for this address'
        };
        function apiErr(json, fallback) {
            if (!json) return fallback;
            const why = json.reason && PROOF_REASONS[json.reason];
            return json.error ? (json.error + (why ? ' — ' + why : (json.reason ? ' (' + json.reason + ')' : ''))) : fallback;
        }

        // Live "what you'll actually receive" line under the amount field. The flat withdrawal
        // fee is identical on all three rails, so this is rail-independent and needs no rerun
        // when the method radio changes. Mirrors the server: net = amount − fee, and the server
        // rejects anything that doesn't cover the fee, so an under-fee amount is flagged here
        // rather than after a failed submit.
        function renderNetPreview() {
            const el = $id('acct-net-preview');
            if (!el) return;
            if (!(acctWithdrawalFee > 0)) { el.style.display = 'none'; return; }

            const raw = ($id('acct-amount').value || '').trim();
            const amt = Number(raw);
            $id('acct-fee-val').textContent = acctWithdrawalFee.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');

            // Before anything is typed, show the fee alone — the miner sees the cost up front
            // instead of only after committing to a number.
            if (raw === '' || !isFinite(amt) || amt <= 0) {
                el.classList.remove('is-short');
                $id('acct-net-val').textContent = '—';
                el.style.display = '';
                return;
            }
            const net = amt - acctWithdrawalFee;
            el.classList.toggle('is-short', !(net > 0));
            $id('acct-net-val').textContent = net > 0 ? net.toFixed(4) : 'too small';
            el.style.display = '';
        }

        // An explicit amount is required (blank no longer means full balance — tap the
        // "max" chip instead). Returns a positive Number, or null after showing why.
        function amountValue(msgEl) {
            const raw = $id('acct-amount').value.trim();
            const amt = Number(raw);
            if (raw === '' || !isFinite(amt) || amt <= 0) {
                setMsg(msgEl, 'Enter an amount — tap min or max above the field to autofill.', false);
                return null;
            }
            return amt;
        }

        async function withdraw() {
            if (!currentAddr) return;
            const btn = $id('acct-withdraw');
            const msg = $id('acct-withdraw-msg');
            if (demoBlock(msg)) return;
            const proof = getProof(msg);
            if (!proof) return;
            const amount = amountValue(msg);
            if (amount === null) return;
            btn.disabled = true;
            // The pre-flight gate probes the wallet INSIDE this request (fresh, up to ~30 s), so
            // say what the wait is rather than a bare "Submitting…".
            setMsg(msg, 'Checking your wallet over Tor, then sending… (up to 30 s)', true);
            msg.title = '';
            try {
                const r = await fetch('/api/account/' + encodeURIComponent(currentAddr) + '/withdraw', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    credentials: 'same-origin',
                    body: JSON.stringify({ method: 'tor', amount: amount, proof: proof })
                });
                const json = await r.json().catch(() => null);
                if (r.ok && json && json.success) {
                    // No "#<id>" here: beside "queued" it read as a place in line. The id is on the
                    // pending strip, labelled "payout ID", for when the operator needs it.
                    setMsg(msg, 'Payout requested — ' + fmtGrin(amount) + ' will be sent to your wallet over Tor. '
                        + 'This usually takes 1–3 minutes; this page shows the result when it is done.', true);
                    lookup(); // refresh balances + pending strip (and start following it)
                } else if (json && json.tor_online === false) {
                    // Pre-flight gate declined it (409). The gate runs BEFORE the balance lock, so
                    // nothing was deducted — and nothing is counted toward the Tor pause.
                    showTorDecline(json);
                    btn.disabled = false;
                } else if (r.status === 429 && json && json.error === 'tor_paused') {
                    // Paused since this page last read the summary. Nothing was locked; re-read it
                    // so the pause line (the server's end time) and the Slatepack offer appear.
                    setMsg(msg, 'Not sent — nothing was deducted.', false);
                    lookup();
                } else {
                    setMsg(msg, apiErr(json, 'Withdrawal failed'), false);
                    btn.disabled = false;
                }
            } catch (e) {
                setMsg(msg, 'Withdrawal failed: ' + e.message, false);
                btn.disabled = false;
            }
        }

        // The pre-flight decline (409 tor_online: false): the plan's wording, then the Slatepack
        // offer with Check again. resetTorStatus first: a Check still in flight must not overwrite
        // this fresher answer, and its button must come back (its own finally no longer will).
        function showTorDecline(json) {
            resetTorStatus();
            const msg = $id('acct-withdraw-msg');
            setMsg(msg, '✗ Your wallet didn\'t answer over Tor — nothing was deducted. Start your wallet listener and check again, or get it as a Slatepack now.', false);
            msg.title = json && json.reason ? 'reason: ' + json.reason : '';
            torNo = 'preflight';
            renderSlatepackOffer(lastSummary);
        }

        // One create at a time from this tab: the Generate button and the Slatepack offer both land
        // here. The server's one-pending rule is still the guard; this only spares the second POST.
        let spCreating = false;
        async function slatepackCreate() {
            if (!currentAddr) return;
            if (spCreating) return;
            const msg = $id('acct-sp-msg');
            if (demoBlock(msg)) return;
            const proof = getProof(msg);
            if (!proof) return;
            const amount = amountValue(msg);
            if (amount === null) return;
            spCreating = true;
            setMsg(msg, 'Generating encrypted slatepack…', true);
            try {
                const r = await fetch('/api/account/' + encodeURIComponent(currentAddr) + '/withdraw', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
                    body: JSON.stringify({ method: 'slatepack', amount: amount, proof: proof })
                });
                const json = await r.json().catch(() => null);
                if (r.ok && json && json.success) {
                    $id('acct-sp-armored').value = json.slatepack || '';
                    $id('acct-sp-out').style.display = '';
                    $id('acct-sp-s1').style.display = '';
                    $id('acct-sp-reshow').style.display = 'none';
                    $id('acct-sp-finalize').dataset.wid = json.withdrawal_id;
                    // The window is short (30 min by default) and miners cannot cancel, so the
                    // deadline is stated up front rather than discovered on a refused finalize.
                    const by = json.expires_at ? ' Respond by ' + fmtShort(json.expires_at) + ' UTC (' +
                        minutesLeft(json.expires_at) + ') — after that it expires and the amount returns to your balance.' : '';
                    setMsg(msg, 'Slatepack created (payout ID ' + json.withdrawal_id + ', ' + json.amount + ' ツ). Copy it, run receive in your wallet, paste the response below.' + by, true);
                    lookup();
                } else {
                    setMsg(msg, apiErr(json, 'Failed'), false);
                }
            } catch (e) { setMsg(msg, 'Failed: ' + e.message, false); }
            finally { spCreating = false; }
        }

        // Copy the armored slatepack. The Clipboard API needs a secure context (the pool is served
        // over HTTPS; plain-http testing is not), so fall back to select + execCommand, and as a
        // last resort leave the text selected with a hint rather than failing silently.
        async function slatepackCopy() {
            const ta = $id('acct-sp-armored');
            const msg = $id('acct-sp-copy-msg');
            const text = ta.value;
            if (!text) { msg.textContent = 'Nothing to copy yet'; return; }
            let copied = false;
            try {
                if (navigator.clipboard && window.isSecureContext) {
                    await navigator.clipboard.writeText(text);
                    copied = true;
                }
            } catch (e) { /* fall through to the legacy path */ }
            if (!copied) {
                ta.focus();
                ta.select();
                try { copied = document.execCommand('copy'); } catch (e) { copied = false; }
            }
            msg.textContent = copied ? '✓ Copied' : 'Copy blocked by the browser — the text is selected, press Ctrl+C';
            setTimeout(() => { if (msg.textContent === '✓ Copied') msg.textContent = ''; }, 2500);
        }

        async function slatepackFinalize() {
            if (!currentAddr) return;
            const msg = $id('acct-sp-final-msg');
            if (demoBlock(msg)) return;
            const wid = $id('acct-sp-finalize').dataset.wid;
            const resp = $id('acct-sp-response').value.trim();
            if (!wid) { setMsg(msg, 'Generate a slatepack first.', false); return; }
            if (!resp) { setMsg(msg, 'Paste the response slatepack from your wallet.', false); return; }
            const proof = getProof(msg);
            if (!proof) return;
            setMsg(msg, 'Finalizing + broadcasting…', true);
            try {
                const r = await fetch('/api/account/' + encodeURIComponent(currentAddr) + '/withdraw/' + encodeURIComponent(wid) + '/finalize', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
                    body: JSON.stringify({ response_slatepack: resp, proof: proof })
                });
                const json = await r.json().catch(() => null);
                // The two outcomes below close the pane, and #acct-sp-final-msg sits INSIDE it —
                // so they report on the pane's outer line, or the miner would never see them.
                const outer = $id('acct-sp-msg');
                if (r.ok && json && json.success) {
                    spClear();
                    setMsg(outer, 'Payout ID ' + wid + ' broadcast — confirming on the Grin network. It shows as paid ✓ in your history once mined.', true);
                    lookup();
                } else if (r.status === 409 && /slatepack_expired/.test(apiErr(json, ''))) {
                    // Too late: the pool already cancelled its side and refunded the balance.
                    // The miner's wallet still holds the receive it made — an incoming tx that
                    // can never confirm — so say how to clear it rather than just "409".
                    spClear();
                    setMsg(outer, 'Payout ID ' + wid + ' expired before your response arrived — the full amount is back in your balance. ' +
                        'Your wallet still lists it as an unconfirmed incoming transaction that will never confirm; remove it with grin-wallet cancel. ' +
                        'You can request a new payout after the cooldown.', false);
                    lookup();
                } else {
                    setMsg(msg, apiErr(json, 'Finalize failed'), false);
                }
            } catch (e) { setMsg(msg, 'Finalize failed: ' + e.message, false); }
        }

        // ── Pending slatepack payout ⇄ pane (called from the rail's onSummary) ──
        // The create response must NOT be the only thing that fills this pane: a reload, a
        // closed tab or a second device would lose the withdrawal id — and Finalize would refuse a
        // perfectly good response ("Generate a slatepack first") until the payout expired. Every
        // lookup re-derives the pane from the summary's pending payout: the response box comes
        // back at once, and the S1 via slatepackReshow(). Manual rail only — a Goblin payout also
        // parks in slatepack_pending, but its response arrives over Nostr, never by paste.
        function spSyncPending(p) {
            const btn = $id('acct-sp-finalize');
            const live = !isDemo && !!p && p.status === 'slatepack_pending' && p.method === 'slatepack';
            // One pending payout per address: a second Generate would only be refused (429).
            $id('acct-sp-create').disabled = live;
            if (!live) {
                if (btn.dataset.wid) spClear();
                return;
            }
            const wid = String(p.id);
            if (btn.dataset.wid !== wid) {
                // A payout this tab did not just create (reload, another device, another address):
                // nothing on screen belongs to it, so start clean and put the miner where it waits.
                spClear();
                btn.dataset.wid = wid;
                const radio = $id('acct-pay-slatepack');
                if (radio) radio.checked = true;   // applySummary's sync() shows the pane after this
            }
            $id('acct-sp-reshow-id').textContent = 'ID ' + wid;
            $id('acct-sp-out').style.display = '';
            const has = !!$id('acct-sp-armored').value;
            $id('acct-sp-s1').style.display = has ? '' : 'none';
            $id('acct-sp-reshow').style.display = has ? 'none' : '';
        }

        function spClear() {
            delete $id('acct-sp-finalize').dataset.wid;
            $id('acct-sp-armored').value = '';
            $id('acct-sp-response').value = '';
            $id('acct-sp-out').style.display = 'none';
            $id('acct-sp-reshow').style.display = 'none';
            $id('acct-sp-copy-msg').textContent = '';
            setMsg($id('acct-sp-msg'), '', true);
            setMsg($id('acct-sp-final-msg'), '', true);
            setMsg($id('acct-sp-reshow-msg'), '', true);
        }

        // Fetch the pending payout's S1 again. The server returns the SAME stored slatepack (never a
        // new slate), only for this address's own pending manual-rail payout, behind the same proof
        // as every payout action — so pressing this twice, or after a receive, changes nothing.
        async function slatepackReshow() {
            if (!currentAddr) return;
            const msg = $id('acct-sp-reshow-msg');
            if (demoBlock(msg)) return;
            const wid = $id('acct-sp-finalize').dataset.wid;
            if (!wid) return;
            const proof = getProof(msg);
            if (!proof) return;
            const addr = currentAddr;
            const btn = $id('acct-sp-reshow-btn');
            btn.disabled = true;
            setMsg(msg, 'Fetching your slatepack…', true);
            try {
                const r = await fetch('/api/account/' + encodeURIComponent(addr) + '/withdraw/' + encodeURIComponent(wid) + '/slatepack', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
                    body: JSON.stringify({ proof: proof })
                });
                const json = await r.json().catch(() => null);
                // The page may have moved on meanwhile (another address looked up, or the payout
                // settled and the pane was cleared) — never paint one payout's S1 onto another.
                if (addr !== currentAddr || $id('acct-sp-finalize').dataset.wid !== wid) return;
                if (r.ok && json && json.success && typeof json.slatepack === 'string' && json.slatepack &&
                    String(json.withdrawal_id) === wid) {
                    $id('acct-sp-armored').value = json.slatepack;
                    $id('acct-sp-s1').style.display = '';
                    $id('acct-sp-reshow').style.display = 'none';
                    setMsg(msg, '', true);
                    const by = json.expires_at ? ' Respond by ' + fmtShort(json.expires_at) + ' UTC (' +
                        minutesLeft(json.expires_at) + ') — after that it expires and the amount returns to your balance.' : '';
                    setMsg($id('acct-sp-msg'), 'Slatepack for payout ID ' + wid + ' (' + fmtGrin(json.amount) + ') — the same one issued when you requested it. ' +
                        'If your wallet already received it, just paste that response below.' + by, true);
                } else if (r.status === 404) {
                    // Settled or expired since this page last looked: refresh shows which.
                    setMsg(msg, apiErr(json, 'This payout is no longer waiting for a slatepack.'), false);
                    lookup();
                } else {
                    setMsg(msg, apiErr(json, 'Could not fetch the slatepack'), false);
                }
            } catch (e) {
                setMsg(msg, 'Could not fetch the slatepack: ' + e.message, false);
            } finally {
                btn.disabled = false;
            }
        }

        // Payout-rail helpers handed to each registered rail module. This is the ENTIRE
        // surface a rail file may use from this page — keeping it explicit is what makes a
        // rail deletable without auditing the rest of the file for hidden coupling.
        const PAYOUT_HOST = {
            setMsg: setMsg,
            escHtml: escHtml,
            fmtWhen: fmtWhen,
            getProof: getProof,
            amountValue: amountValue,
            demoBlock: demoBlock,
            apiErr: apiErr,
            addr: function () { return currentAddr; },
            refresh: function () { lookup(); }
        };

        // ── Demo dataset (address grin1demo…) — explore the page on any pool ──
        const DEMO = (function () {
            const now = Math.floor(Date.now() / 1000);
            function series(range) {
                const cfg = { day: [96, 900], week: [168, 3600], month: [120, 21600] }[range] || [96, 900];
                const out = [];
                for (let i = 0; i < cfg[0]; i++) {
                    const t = now - (cfg[0] - 1 - i) * cfg[1];
                    const dip = (i > cfg[0] * 0.45 && i < cfg[0] * 0.58) ? 1.5 : 0;
                    out.push({ t, gps: Math.max(0.2, 4.8 - dip + Math.sin(i * 0.7) * 0.18 + Math.sin(i * 0.13) * 0.25) });
                }
                return out;
            }
            const workers24 = [
                // ipollo-01 carries a donate10 tag (the name keeps the token, as the API sends it),
                // so the P-03 badge and the P-05 "1 of 2 rigs" row both have something to show.
                { worker_name: 'ipollo-01-donate10', hashrate_gps: 3.18, share_count: 121540, last_share_at: now - 40, online: true, accepted: 121540, stale: 1360, rejected: 300, stale_pct: 0.8, reject_pct: 0.1, donate_percent: 10 },
                { worker_name: 'ipollo-02', hashrate_gps: 1.64, share_count: 62110, last_share_at: now - 95, online: true, accepted: 60806, stale: 744, rejected: 212, stale_pct: 1.4, reject_pct: 0.4, donate_percent: null },
                { worker_name: 'rack-rig', hashrate_gps: 1.02, share_count: 18432, last_share_at: now - 7 * 3600, online: false, accepted: null, stale: null, rejected: null },
                { worker_name: 'garage-rig', hashrate_gps: 0, share_count: 557, last_share_at: now - 4 * 86400, online: false, accepted: null, stale: null, rejected: null }
            ];
            const workers10 = [
                { worker_name: 'ipollo-01-donate10', hashrate_gps: 3.21, share_count: 41, last_share_at: now - 40, online: true, accepted: 121540, stale: 1360, rejected: 300, stale_pct: 0.8, reject_pct: 0.1, donate_percent: 10 },
                { worker_name: 'ipollo-02', hashrate_gps: 1.61, share_count: 20, last_share_at: now - 95, online: true, accepted: 60806, stale: 744, rejected: 212, stale_pct: 1.4, reject_pct: 0.4, donate_percent: null }
            ];
            const logIn = [];
            let bal = 31.221;
            for (let i = 0; i < 28; i++) {
                const amt = (i === 2) ? 2.0 : 1.45 + ((i * 7) % 10) / 100;
                logIn.push({
                    created_at: now - 6 * 3600 - i * 7 * 3600,
                    event_type: 'credit',
                    reference_type: (i === 2) ? 'jackpot' : (i === 1) ? 'lottery' : 'block',
                    amount: amt, balance_after: bal
                });
                bal = Math.max(0.5, bal - amt);
            }
            const logOut = [
                { created_at: now - 3 * 86400, event_type: 'lock', reference_type: 'withdrawal', payout_method: 'tor', amount: 25.0, balance_after: 21.7245 },
                { created_at: now - 4 * 86400, event_type: 'debit', reference_type: 'donation', amount: 0.742, balance_after: 44.9518 },
                { created_at: now - 8 * 86400, event_type: 'lock', reference_type: 'withdrawal', payout_method: 'slatepack', amount: 25.0, balance_after: 18.3306 },
                { created_at: now - 15 * 86400, event_type: 'lock', reference_type: 'withdrawal', payout_method: 'tor', amount: 30.0, balance_after: 12.7981 }
            ];
            return {
                summary: {
                    grin_address: DEMO_ADDR,
                    balance: 31.221, balance_locked: 3.75, total_paid: 183.5, payouts_count: 6,
                    pending_withdrawals: 0, pending_withdrawal: null,
                    is_online: true, last_seen_at: now - 40, created_at: now - 75 * 86400,
                    shares: { count: 184207, last_share_at: now - 40 }, blocks_found: 3,
                    hashrate_gps: 4.82, min_withdrawal: 25.0, withdrawal_fee: 0.04, payouts_frozen: false,
                    // No counted Tor failure in the last 24 h (the 16-day-old one below is outside
                    // the window), and the pool's Slatepack window for the offer's terms.
                    tor_pause: { failures_24h: 0, max: 5, paused_until: null }, slatepack_window_minutes: 30,
                    has_recorded_ip: true, has_recorded_pass: true,
                    // Two rigs online on two DIFFERENT compliant passwords — an ordinary
                    // multi-site setup. Renders the "On record" line, not a warning: that is
                    // the whole point of the set (design §17.2 #8). Raise distinct past
                    // proofs.max to exercise the "Too many passwords" branch.
                    password_proof: { state: 'ok', live: { sessions: 2, distinct: 2, unusable: 0 } },
                    // Counts only — the live API never sends a value, a hash or a salt
                    // (§17.2 #7). Three sites' IPs, two passwords, the write-once original
                    // still on record, and one value added nine days ago. Set ip/pass to 0 to
                    // see the first-run text; drop the whole object to see the older-backend
                    // fallback.
                    proofs: { ip: 3, pass: 2, max: 10, anchor: true, last_added_at: now - 9 * 86400 },
                    // One of two rigs online donates 10 % (design §18.3), and the address has
                    // donated before (the debit in logOut below), so P-09 is unlocked.
                    donation: { rigs_donating: 1, rigs_online: 2, pct_min: 10, pct_max: 10,
                                workers: [{ name: 'ipollo-01-donate10', percent: 10 }] },
                    // A representative P-09 state (§18.6 shape): an approved name on the wall,
                    // a banner waiting for review, and rank 3 of 5 banner slots. Swap in
                    // refusal 'not_a_donor' / eligible false, a `rejected: { reason, at }`, or
                    // a banner.live_url to see the other states.
                    donor_profile: {
                        eligible: true, blocked: false, refusal: null,
                        name: { live: 'Demo Mining Co.', state: 'shown', pending_at: null, rejected: null, removed: null,
                                change_available_at: now + 3 * 86400 },
                        banner: { live_url: null, width: null, height: null, state: 'none', pending_at: now - 2 * 3600,
                                  rejected: null, removed: null, slot_rank: 3, slots: 5, showing: false },
                        // §18.12: a live web link; swap `live` for { url: 'nostr:npub1…' } or a
                        // .onion URL to see the other labels, or set pending_at to see "waiting".
                        link: { live: { url: 'https://example.org/mining', host: 'example.org', kind: 'web' }, state: 'shown',
                                pending_at: null, rejected: null, removed: null }
                    },
                    nostr_payouts_enabled: false, nostr_destination: null
                },
                series, workers10, workers24,
                earnings: { periods: { h1: 0.2604, h24: 6.1418, d7: 41.0317, d30: 172.4402 }, in_30d: 174.4402, out_30d: 50.742, prizes: { count: 4, total_grin: 7.35 } },
                price: { data: { usd: 0.0181, btc: 0.00000028 } },
                ledger: { in: logIn, out: logOut },
                withdrawals: [
                    { created_at: now - 2 * 86400,  confirmed_at: now - 2 * 86400 + 900,  method: 'tor',       status: 'confirmed', amount: 25.0, fee: 0.008, fee_charged: 0.04, kernel_excess: '08b1f6d2c4a3e5079b8c1d2e3f405162738495a6b7c8d9e0f1a2b3c4d5e6f70819' },
                    { created_at: now - 9 * 86400,  confirmed_at: now - 9 * 86400 + 1200, method: 'slatepack', status: 'confirmed', amount: 25.0, fee: 0.008, fee_charged: 0.04, kernel_excess: '09a2e7c3d5b40618ac9d0e1f2031425364758697a8b9cadbecfd0e1f203142536' },
                    { created_at: now - 16 * 86400, confirmed_at: null,                   method: 'tor',       status: 'tor_failed', fail_code: 'wallet_offline', amount: 20.0, fee: 0.0, fee_charged: 0.04 },
                    { created_at: now - 23 * 86400, confirmed_at: now - 23 * 86400 + 800,  method: 'tor',       status: 'confirmed', amount: 30.0, fee: 0.008, fee_charged: 0.04, kernel_excess: '08c3d8e4f60517b2ad0e1f2031425364758697a8b9cadbecfd0e1f2031425364a' },
                    { created_at: now - 38 * 86400, confirmed_at: now - 38 * 86400 + 600,  method: 'nostr',     status: 'confirmed', amount: 28.5, fee: 0.008, fee_charged: 0.04, kernel_excess: '09d4e9f5071628c3be1f20314253647586a7b8c9daebfc0d1e2f3041526374859' },
                    { created_at: now - 52 * 86400, confirmed_at: now - 52 * 86400 + 700,  method: 'tor',       status: 'confirmed', amount: 40.0, fee: 0.008, fee_charged: 0.04, kernel_excess: '08e5f0061728d3c4af203142536475869708b9cadbecfd0e1f2031425364758a6' },
                    { created_at: now - 70 * 86400, confirmed_at: now - 70 * 86400 + 900,  method: 'tor',       status: 'confirmed', amount: 35.0, fee: 0.008, fee_charged: 0.04, kernel_excess: '09f6010728e3d4b5c02031425364758697a8b9c0d1e2f30415263748596a7b8c9' }
                ]
            };
        })();

        function renderDemo() {
            if (currentAddr !== DEMO_ADDR) forgetPreviousAddress();
            isDemo = true;
            currentAddr = DEMO_ADDR;   // demo is never saved to localStorage
            renderSummary(DEMO.summary);
            $id('acct-view').style.display = '';
            $id('acct-gate').style.display = '';
            $id('acct-demo-hint').style.display = 'none';
            setMsg($id('acct-msg'), 'Demo account: sample data, actions are disabled. To leave, enter your own address above.', true);
            ledger.in.page = 0; ledger.out.page = 0; wd.page = 0;
            renderChart(DEMO.series(acctRange));
            renderWorkers(DEMO.workers10, DEMO.workers24);
            renderEarnings(DEMO.earnings, DEMO.price);
            loadLedger('in');
            loadLedger('out');
            loadWithdrawals();
            // Status stays empty until "Check Tor wallet" is pressed, same as a real account;
            // torCheck answers ✓ (demo) without a request. (renderSummary already set Pay from the
            // demo summary — forcing it on here would un-disable a paused demo.)
            resetTorStatus();
        }

        // ── Wiring ─────────────────────────────────────────────────────────
        document.addEventListener('DOMContentLoaded', function () {
            $id('acct-lookup').addEventListener('click', lookup);
            $id('acct-addr').addEventListener('keydown', function (e) { if (e.key === 'Enter') lookup(); });
            $id('acct-withdraw').addEventListener('click', withdraw);
            $id('acct-tor-check').addEventListener('click', function () {
                // The ONLY thing that probes for display — there is no check on page load.
                // No-op until an address is loaded; the demo answers locally.
                if (currentAddr) torCheck(currentAddr);
            });
            // The Slatepack offer (after a Tor "no") and its pre-flight "Check again".
            $id('acct-sp-offer-btn').addEventListener('click', sendAsSlatepack);
            $id('acct-sp-offer-check').addEventListener('click', function () {
                if (currentAddr) torCheck(currentAddr);
            });
            // Decimal-only amount: strip any non-digit/dot and collapse to a single decimal point.
            $id('acct-amount').addEventListener('input', function () {
                const clean = this.value.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1');
                if (clean !== this.value) this.value = clean;
                renderNetPreview();
            });
            $id('acct-sp-create').addEventListener('click', slatepackCreate);
            $id('acct-sp-copy').addEventListener('click', slatepackCopy);
            $id('acct-sp-finalize').addEventListener('click', slatepackFinalize);
            $id('acct-sp-reshow-btn').addEventListener('click', slatepackReshow);
            $id('acct-amt-min').addEventListener('click', function (e) {
                e.preventDefault();
                if (this.dataset.v) $id('acct-amount').value = this.dataset.v;
                renderNetPreview();
            });
            $id('acct-amt-max').addEventListener('click', function (e) {
                e.preventDefault();
                if (this.dataset.v) $id('acct-amount').value = this.dataset.v;
                renderNetPreview();
            });
            // Show/hide the ownership proof (audit §J15-4). Default is hidden; the toggle is
            // per-session and never persisted, so a reload always comes back masked.
            const proofBtn = $id('acct-proof-reveal');
            if (proofBtn) {
                proofBtn.addEventListener('click', function () {
                    const f = $id('acct-ip-proof');
                    const show = f.type === 'password';
                    f.type = show ? 'text' : 'password';
                    this.textContent = show ? 'Hide' : 'Show';
                    this.setAttribute('aria-pressed', show ? 'true' : 'false');
                    f.focus();
                });
            }

            // Wires every registered rail's radio ⇄ pane and lets each rail attach its own
            // listeners.
            PayoutMethods.init(PAYOUT_HOST);

            // Hashrate range toggle
            $id('acct-rangebar').addEventListener('click', function (e) {
                const btn = e.target.closest('.rng-btn');
                if (!btn || btn.disabled) return;
                const r = btn.getAttribute('data-range');
                if (!r || r === acctRange) return;
                acctRange = r;
                this.querySelectorAll('.rng-btn').forEach(b => b.classList.toggle('active', b === btn));
                loadChart();
            });

            // Ledger pagers + export ranges
            ['in', 'out'].forEach(function (dir) {
                $id(dir + '-prev').addEventListener('click', function () {
                    if (ledger[dir].page > 0) { ledger[dir].page--; loadLedger(dir); }
                });
                $id(dir + '-next').addEventListener('click', function () {
                    ledger[dir].page++; loadLedger(dir);
                });
                $id(dir + '-export-days').addEventListener('change', function () { updateExportLink(dir); });
                $id(dir + '-export').addEventListener('click', function (e) {
                    if (isDemo) { e.preventDefault(); setMsg($id('acct-msg'), 'Demo account — export is disabled.', false); }
                });
            });

            // Withdrawal-history (P-08) pager + all-time CSV export
            $id('wd-prev').addEventListener('click', function () {
                if (wd.page > 0) { wd.page--; loadWithdrawals(); }
            });
            $id('wd-next').addEventListener('click', function () {
                wd.page++; loadWithdrawals();
            });
            $id('wd-export').addEventListener('click', function (e) {
                if (isDemo) { e.preventDefault(); setMsg($id('acct-msg'), 'Demo account — export is disabled.', false); }
            });
            $id('wd-reveal-proofs').addEventListener('click', revealProofs);

            // P-09 donor profile
            $id('dp-name').addEventListener('input', dpNameHint);
            $id('dp-name').addEventListener('keydown', function (e) { if (e.key === 'Enter') dpSave(); });
            $id('dp-banner-file').addEventListener('change', dpPickFile);
            $id('dp-link').addEventListener('input', dpLinkHint);
            $id('dp-link').addEventListener('keydown', function (e) { if (e.key === 'Enter') dpSave(); });
            $id('dp-save').addEventListener('click', dpSave);
            // "Ownership proof at the top ↑" (P-04, P-09): centre the gate, so the sticky header
            // never covers it, and put the cursor in the box.
            document.querySelectorAll('.gate-ptr a[href="#acct-gate"]').forEach(function (a) {
                a.addEventListener('click', function (e) {
                    e.preventDefault();
                    $id('acct-gate').scrollIntoView({ block: 'center', behavior: 'smooth' });
                    $id('acct-ip-proof').focus({ preventScroll: true });
                });
            });
            ['name', 'banner', 'link'].forEach(function (kind) {
                $id('dp-' + kind + '-withdraw').addEventListener('click', function () { dpDelete(kind, 'pending'); });
                $id('dp-' + kind + '-remove').addEventListener('click', function () { dpDelete(kind, 'live'); });
            });

            // Deep-link support: ?addr=grin1… takes priority over the last-viewed address
            // stashed in localStorage. Kept because a miner may legitimately bookmark or share
            // their OWN link — but no page on this site emits one any more: the leaderboards,
            // the payouts table and the donor wall do not link here (audit
            // §J11-1/§J11-3), because those links were the pool's full-address source and the
            // crawl path into third-party indexes. This page is `noindex` for the same reason.
            let saved = '';
            try {
                const qp = new URLSearchParams(window.location.search).get('addr');
                if (qp) saved = qp.trim();
            } catch (e) {}
            if (!saved) {
                try { saved = localStorage.getItem(ADDR_KEY) || ''; } catch (e) {}
            }
            if (saved) {
                $id('acct-addr').value = saved;
                lookup();
            }
        });
