#!/usr/bin/env bash
# Accio golden — let the REFERENCE wallet answer Accio's own S1.
#
# Reads the interop S1 slatepack that probes.js recorded in fixtures/<net>.json
# (Accio, seed B, paying seed A), has grin-wallet holding seed A receive it, and
# writes grin-wallet's S2 to fixtures/interop/<net>_s2.slatepack. run.js then
# feeds that S2 back to Accio, which must read it and finalize. It also prints
# grin-wallet's slatepack address for seed A — the value in external.json.
#
# Linux only (on the dev box: WSL Ubuntu-24.04). It needs curl, python3 and
# network access once, to fetch the pinned grin-wallet release:
#   grin-wallet v5.5.0 linux-x86_64, tarball sha256 below — checked before use.
#
# grin-wallet asks a node for its tip even to receive, so a STUB node answers
# get_version and get_tip on 127.0.0.1 (3413 mainnet, 13413 testnet) for the
# few seconds the receive takes. It holds no chain; it is killed on every exit.
#
# Everything lives in $ACCIO_GOLDEN_WORK (default ~/.accio-golden): the binary
# and two throwaway wallets made from seed A, a public BIP-39 test vector whose
# wallet must never hold funds. The passphrase is fixed and public for the same
# reason. Delete the directory when done; nothing else is touched.
#
#   bash grinwallet_oracle.sh            # both networks
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
W="${ACCIO_GOLDEN_WORK:-$HOME/.accio-golden}"
GW_URL="https://github.com/mimblewimble/grin-wallet/releases/download/v5.5.0/grin-wallet-v5.5.0-linux-x86_64.tar.gz"
GW_SHA="5d625e941985da15c96cdbb1f8412e2227e7a3ff024d45cb5939aae2111a2de4"
SEED_A="$(printf 'abandon %.0s' $(seq 23))art"
PASS="golden"

mkdir -p "$W" "$HERE/fixtures/interop"
cd "$W"
[[ -f gw.tgz ]] || curl -fsSL -o gw.tgz "$GW_URL"
echo "$GW_SHA  gw.tgz" | sha256sum -c --quiet - || { echo "grin-wallet tarball checksum mismatch" >&2; exit 1; }
tar xzf gw.tgz grin-wallet
GW="$W/grin-wallet"

stub_pids=()
cleanup() { for p in "${stub_pids[@]}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT INT TERM

# Minimal JSON-RPC node: just enough for a wallet to receive. Height is fixed
# below the S1's height so the slate's TTL is in the future.
start_stub() {
    python3 - "$1" <<'PY' &
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        m = req.get("method")
        if m == "get_version":
            ok = {"node_version": "5.5.0", "block_header_version": 5}
        elif m == "get_tip":
            ok = {"height": 2500000, "last_block_pushed": "00" * 32, "prev_block_to_last": "00" * 32, "total_difficulty": 1}
        else:
            ok = None
        body = json.dumps({"id": req.get("id"), "jsonrpc": "2.0",
                           "result": {"Ok": ok} if ok is not None else {"Err": {"Internal": "stub node"}}}).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
    stub_pids+=("$!")
}

# init -r reads the phrase through a line editor that needs a TTY, so a pty
# drives it; the passphrase prompts read stdin.
init_wallet() {
    local dir="$1" flag="$2"
    python3 - "$GW" "$flag" "$dir" "$SEED_A" "$PASS" <<'PY'
import os, pty, sys, time, select
gw, flag, d, ph, pw = sys.argv[1:6]
argv = [gw] + ([flag] if flag else []) + ["-t", d, "init", "-h", "-r"]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(d); os.execv(gw, argv)
buf = b""
def wait_for(s, t=60):
    global buf
    end = time.time() + t
    while time.time() < end:
        if select.select([fd], [], [], 0.5)[0]:
            try: c = os.read(fd, 4096)
            except OSError: return False
            if not c: return False
            buf += c
            if s in buf.lower(): return True
    return False
for prompt, answer in ((b"phrase", ph), (b"password", pw), (b"confirm", pw)):
    if not wait_for(prompt): sys.exit("init: no prompt " + prompt.decode())
    time.sleep(0.3); os.write(fd, (answer + "\r").encode()); buf = b""
wait_for(b"\x00never", 20)
os.waitpid(pid, 0)
PY
}

for net in mainnet testnet; do
    flag=""; port=3413
    if [[ $net == testnet ]]; then flag="--testnet"; port=13413; fi
    dir="$W/wallet-$net"
    if [[ ! -f "$dir/wallet_data/wallet.seed" ]]; then
        rm -rf "$dir"; mkdir -p "$dir"
        init_wallet "$dir" "$flag"
    fi
    echo "[$net] grin-wallet address for seed A:"
    printf '%s\n' "$PASS" | "$GW" $flag -t "$dir" address 2>/dev/null | grep -E '^t?grin1' || true

    python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["interop"]["s1_slatepack"]["ok"])' \
        "$HERE/fixtures/$net.json" > "$W/$net.s1.slatepack"
    start_stub "$port"; sleep 1
    rm -f "$W/$net.s2.slatepack"
    printf '%s\n' "$PASS" | "$GW" $flag -t "$dir" receive -m -i "$W/$net.s1.slatepack" -u "$W/$net.s2.slatepack" \
        > "$W/$net.receive.log" 2>&1 || { echo "[$net] receive failed:" >&2; grep -v "get_version\|Unable to contact" "$W/$net.receive.log" | tail -5 >&2; exit 1; }
    cleanup; stub_pids=()
    cp "$W/$net.s2.slatepack" "$HERE/fixtures/interop/${net}_s2.slatepack"
    echo "[$net] S2 written → fixtures/interop/${net}_s2.slatepack"
done
