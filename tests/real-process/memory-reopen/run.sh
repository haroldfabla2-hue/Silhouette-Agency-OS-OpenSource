#!/usr/bin/env bash
# Run ONLY inside the reviewed contained runner, with an authorized run. Providers off, no keys, no network, no npx, cloud-only.
# Two SEPARATE node processes ("write" then "reopen") share one state directory. Each prints its COMPLETE bounded log between BEGIN/END with size, sha256 and the real exit code.
set -u
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"; WORK="$(mktemp -d)"; STATE="$WORK/state"; mkdir -p "$STATE"
CFG="$REPO/vite.reopen.config.ts"; OUTD="$REPO/dist/reopen"
trap 'rm -rf "$CFG" "$OUTD"; rmdir "$REPO/dist" 2>/dev/null' EXIT   # exactly TWO levels under the repo root, like production dist/server and like memory-boot-order (server/config/paths.ts PROJECT_ROOT)
[ "$(id -u)" != "0" ] || { echo "REFUSING: running as root"; exit 3; }
NICS="$(ls /sys/class/net 2>/dev/null | tr '\n' ' ')"; [ "$NICS" = "lo " ] || { echo "REFUSING: network interfaces present: $NICS"; exit 3; }
for k in GEMINI_API_KEY API_KEY GEMINI_API_KEY_2 GEMINI_API_KEY_3 GEMINI_API_KEY_4 GEMINI_API_KEY_5 GROQ_API_KEY; do [ -z "${!k:-}" ] || { echo "REFUSING: $k is set"; exit 3; }; done
[ "${SILHOUETTE_INFERENCE_MODE:-}" = "cloud-only" ] && [ "${SILHOUETTE_PROVIDERS:-}" = "off" ] || { echo "REFUSING: SILHOUETTE_INFERENCE_MODE/SILHOUETTE_PROVIDERS not cloud-only/off"; exit 3; }
VITE="$REPO/node_modules/.bin/vite"; [ -x "$VITE" ] || { echo "REFUSING: local vite missing (no npx download)"; exit 3; }
sed "s#server/index.ts#tests/real-process/memory-reopen/entry.ts#; s#dist/server#dist/reopen#" "$REPO/vite.server.config.ts" > "$CFG"
(cd "$REPO" && timeout --kill-after=10 150 "$VITE" build --config vite.reopen.config.ts) > "$WORK/build.log" 2>&1; BRC=$?
CAP=2000000
BS=$(wc -c < "$WORK/build.log"); [ "$BS" -le "$CAP" ] || { echo "TRUNCATED: build.log $BS bytes exceeds cap $CAP; run failed rather than hide output"; exit 2; }
echo "BEGIN build.log"; cat "$WORK/build.log"; echo "END build.log size=$BS sha256=$(sha256sum "$WORK/build.log" | cut -c1-64)"
[ "$BRC" = "0" ] || { echo "BUILD FAILED rc=$BRC (environment/build, not a memory result)"; exit 2; }
ENTRY="$OUTD/entry.js"; [ -f "$ENTRY" ] || { echo "BUILD OUTPUT MISSING: $ENTRY (listing: $(ls "$OUTD" | head -5 | tr '\n' ' ')); harness defect, not a memory result"; exit 2; }
FAIL=0
for PH in write reopen; do
  ( cd "$STATE" && SILHOUETTE_MIGRATIONS_DIR="$REPO/db/migrations/sqlite" SILHOUETTE_LANCEDB_PATH="$STATE/lance" timeout --kill-after=10 200 node "$ENTRY" "$PH" > "$WORK/$PH.log" 2>&1 ); RC=$?
  OS=$(wc -c < "$WORK/$PH.log"); [ "$OS" -le "$CAP" ] || { echo "TRUNCATED: $PH.log $OS bytes exceeds cap $CAP; run failed"; exit 2; }
  echo "BEGIN $PH.log"; cat "$WORK/$PH.log"; echo "END $PH.log size=$OS sha256=$(sha256sum "$WORK/$PH.log" | cut -c1-64) node_rc=$RC"
  [ "$RC" = "0" ] || { echo "FAIL: $PH process exit code $RC"; FAIL=1; }
  [ "$RC" != "124" ] || echo "FAIL: $PH process TIMED OUT"
  grep -c '^S6-RESULT ' "$WORK/$PH.log" | grep -qx 1 || { echo "FAIL: $PH has no single S6-RESULT line"; FAIL=1; }
  grep -q '^S6-RESULT .*"verdict":"PASS"' "$WORK/$PH.log" || { echo "FAIL: $PH verdict is not PASS"; FAIL=1; }
  echo "INFO $PH: S6-CHECK FAIL lines=$(grep -c '^S6-CHECK .* FAIL ' "$WORK/$PH.log") PASS lines=$(grep -c '^S6-CHECK .* PASS ' "$WORK/$PH.log")"
  grep '^S6-CHECK .* FAIL ' "$WORK/$PH.log"
  echo "INFO $PH: route-call lines=$(grep -c '^S6-ROUTE-CALL-LINE ' "$WORK/$PH.log") local-load pattern lines=$(grep -ciE 'LOCAL_EMBED|xenova|MiniLM' "$WORK/$PH.log")"
  grep -qE 'LOCAL_EMBED|xenova|MiniLM' "$WORK/$PH.log" && { echo "FAIL: local embedding load lines in $PH"; FAIL=1; }
done
echo "INFO state dir after both processes: $(find "$STATE" -type f | wc -l) files, $(du -sk "$STATE" | cut -f1) KB, s6-own.json sha256=$(sha256sum "$STATE/s6-own.json" 2>/dev/null | cut -c1-64)"
[ "$FAIL" = "0" ] && echo OK || exit 1
