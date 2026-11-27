#!/usr/bin/env bash
# Run ONLY inside the reviewed contained runner, with an authorized run. Providers off, empty cwd, no keys, no network, no npx.
# Prints the COMPLETE bounded log between BEGIN/END markers with size and sha256, and the real exit code of node.
set -u
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"; WORK="$(mktemp -d)"
CFG="$REPO/vite.boot-order.config.ts"; OUTD="$REPO/dist/boot-order"; trap 'rm -rf "$CFG" "$OUTD"; rmdir "$REPO/dist" 2>/dev/null' EXIT   # exactly TWO levels under the repo root like production dist/server: server/config/paths.ts derives PROJECT_ROOT from import.meta.url ../../ (a shallower dir resolved to / and failed with mkdir /uploads); packages resolve from $REPO/node_modules
[ "$(id -u)" != "0" ] || { echo "REFUSING: running as root"; exit 3; }
NICS="$(ls /sys/class/net 2>/dev/null | tr '\n' ' ')"; [ "$NICS" = "lo " ] || { echo "REFUSING: network interfaces present: $NICS"; exit 3; }
for k in GEMINI_API_KEY API_KEY GEMINI_API_KEY_2 GEMINI_API_KEY_3 GEMINI_API_KEY_4 GEMINI_API_KEY_5 GROQ_API_KEY; do [ -z "${!k:-}" ] || { echo "REFUSING: $k is set"; exit 3; }; done
VITE="$REPO/node_modules/.bin/vite"; [ -x "$VITE" ] || { echo "REFUSING: local vite missing (no npx download)"; exit 3; }
sed "s#server/index.ts#tests/real-process/memory-boot-order/entry.ts#; s#dist/server#dist/boot-order#" "$REPO/vite.server.config.ts" > "$CFG"
(cd "$REPO" && "$VITE" build --config vite.boot-order.config.ts) > "$WORK/build.log" 2>&1; BRC=$?
CAP=2000000
BS=$(wc -c < "$WORK/build.log"); [ "$BS" -le "$CAP" ] || { echo "TRUNCATED: build.log $BS bytes exceeds cap $CAP; run failed rather than hide output"; exit 2; }
echo "BEGIN build.log"; cat "$WORK/build.log"; echo "END build.log size=$(wc -c < "$WORK/build.log") sha256=$(sha256sum "$WORK/build.log" | cut -c1-64)"
[ "$BRC" = "0" ] || { echo "BUILD FAILED rc=$BRC (environment/build, not a memory result)"; exit 2; }
cd "$WORK" && SILHOUETTE_PROVIDERS=off SILHOUETTE_INFERENCE_MODE=cloud-only SILHOUETTE_MIGRATIONS_DIR="$REPO/db/migrations/sqlite" SILHOUETTE_LANCEDB_PATH="$WORK/lance" timeout 120 node "$OUTD/entry.js" > "$WORK/out.log" 2>&1; NRC=$?
OS=$(wc -c < "$WORK/out.log"); [ "$OS" -le "$CAP" ] || { echo "TRUNCATED: out.log $OS bytes exceeds cap $CAP; run failed"; exit 2; }
echo "BEGIN out.log"; cat "$WORK/out.log"; echo "END out.log size=$(wc -c < "$WORK/out.log") sha256=$(sha256sum "$WORK/out.log" | cut -c1-64) node_rc=$NRC"
FAIL=0
[ "$NRC" = "0" ] || { echo "FAIL: node exit code $NRC"; FAIL=1; }
grep -q 'BOOT-ORDER-RESULT' "$WORK/out.log" || { echo "FAIL: no result line"; FAIL=1; }
grep -q 'is not a function' "$WORK/out.log" && { echo "FAIL: 'is not a function' present"; FAIL=1; }
echo "INFO: TypeError lines (any origin, informational): $(grep -c 'TypeError' "$WORK/out.log")"
grep -qE 'LOCAL_EMBED|xenova|MiniLM' "$WORK/out.log" && { echo "FAIL: local embedding lines present"; FAIL=1; }
LINE="$(grep 'BOOT-ORDER-RESULT' "$WORK/out.log" | head -n 1)"
echo "$LINE" | grep -q '"registered":true' || { echo "FAIL: resolver not registered"; FAIL=1; }
echo "$LINE" | grep -q '"pendingWrites":[1-9]' || { echo "FAIL: no pending write observed"; FAIL=1; }
echo "$LINE" | grep -q '"pendingReasons":\["EXTERNAL_PROVIDERS_DISABLED"' || { echo "FAIL: reason not persisted as expected"; FAIL=1; }
[ "$FAIL" = "0" ] && echo OK || exit 1
