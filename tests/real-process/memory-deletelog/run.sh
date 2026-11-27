#!/usr/bin/env bash
# Run ONLY inside the reviewed contained runner, with an authorized run. No keys, no network, no npx, no provider, no Redis needed.
# S9: (A) seed a LanceDB store in one process, (B) TWO real processes delete from it at the same time while the delete-log table does not exist yet, (C) a third process verifies.
# Whole-stage budget 120 s (see workflow header): build 45 s, seed and verify 20 s each, each deleter 30 s. No multi-process support is claimed: a failure is a finding, not a regression.
set -u
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"; WORK="$(mktemp -d)"
CFG="$REPO/vite.deletelog.config.ts"; OUTD="$REPO/dist/deletelog"
trap 'rm -rf "$CFG" "$OUTD"; rmdir "$REPO/dist" 2>/dev/null; for p in $(jobs -p); do kill -9 "$p" 2>/dev/null; done' EXIT
[ "$(id -u)" != "0" ] || { echo "REFUSING: running as root"; exit 3; }
NICS="$(ls /sys/class/net 2>/dev/null | tr '\n' ' ')"; [ "$NICS" = "lo " ] || { echo "REFUSING: network interfaces present: $NICS"; exit 3; }
for k in GEMINI_API_KEY API_KEY GEMINI_API_KEY_2 GEMINI_API_KEY_3 GEMINI_API_KEY_4 GEMINI_API_KEY_5 GROQ_API_KEY; do [ -z "${!k:-}" ] || { echo "REFUSING: $k is set"; exit 3; }; done
[ "${SILHOUETTE_INFERENCE_MODE:-}" = "cloud-only" ] && [ "${SILHOUETTE_PROVIDERS:-}" = "off" ] || { echo "REFUSING: SILHOUETTE_INFERENCE_MODE/SILHOUETTE_PROVIDERS not cloud-only/off"; exit 3; }
VITE="$REPO/node_modules/.bin/vite"; [ -x "$VITE" ] || { echo "REFUSING: local vite missing (no npx download)"; exit 3; }
sed "s#server/index.ts#tests/real-process/memory-deletelog/entry.ts#; s#dist/server#dist/deletelog#" "$REPO/vite.server.config.ts" > "$CFG"
(cd "$REPO" && timeout --kill-after=5 45 "$VITE" build --config vite.deletelog.config.ts) > "$WORK/build.log" 2>&1; BRC=$?
CAP=2000000
BS=$(wc -c < "$WORK/build.log"); [ "$BS" -le "$CAP" ] || { echo "TRUNCATED: build.log $BS bytes exceeds cap $CAP; run failed rather than hide output"; exit 2; }
echo "BEGIN build.log"; cat "$WORK/build.log"; echo "END build.log size=$BS sha256=$(sha256sum "$WORK/build.log" | cut -c1-64)"
[ "$BRC" = "0" ] || { echo "BUILD FAILED rc=$BRC (environment/build, not a memory result)"; exit 2; }
ENTRY="$OUTD/entry.js"; [ -f "$ENTRY" ] || { echo "BUILD OUTPUT MISSING: $ENTRY; harness defect, not a memory result"; exit 2; }
FAIL=0
show() { local S; S=$(wc -c < "$2"); [ "$S" -le "$CAP" ] || { echo "TRUNCATED: $1 $S bytes exceeds cap $CAP; run failed"; exit 2; }
  echo "BEGIN $1"; cat "$2"; echo "END $1 size=$S sha256=$(sha256sum "$2" | cut -c1-64) node_rc=$3"; }
SD="$WORK/state"; mkdir -p "$SD"
envrun() { ( cd "$SD" && SILHOUETTE_MIGRATIONS_DIR="$REPO/db/migrations/sqlite" SILHOUETTE_LANCEDB_PATH="$SD/lance" timeout --kill-after=5 ${T:-20} node "$ENTRY" "$@" ); }
IDS_A="s9-A-1 s9-A-2 s9-A-3 s9-A-4"; IDS_B="s9-B-1 s9-B-2 s9-B-3 s9-B-4"
envrun seed $IDS_A $IDS_B > "$WORK/seed.log" 2>&1; RC=$?; show seed.log "$WORK/seed.log" "$RC"
[ "$RC" = 0 ] && grep -q '^S9-RESULT .*"verdict":"PASS"' "$WORK/seed.log" || { echo "FAIL: seed"; FAIL=1; }
GO="$SD/go"; RA="$SD/ready-A"; RB="$SD/ready-B"
T=30 envrun deleter A "$GO" "$RA" $IDS_A > "$WORK/del-A.log" 2>&1 & PA=$!
T=30 envrun deleter B "$GO" "$RB" $IDS_B > "$WORK/del-B.log" 2>&1 & PB=$!
for i in $(seq 1 100); do [ -s "$RA" ] && [ -s "$RB" ] && break; sleep 0.2; done
if [ -s "$RA" ] && [ -s "$RB" ]; then : > "$GO"; else echo "FAIL: a deleter never reached READY: scenario not exercised"; FAIL=1; : > "$GO"; fi
wait "$PA"; RCA=$?; wait "$PB"; RCB=$?
show del-A.log "$WORK/del-A.log" "$RCA"; show del-B.log "$WORK/del-B.log" "$RCB"
for T in A B; do
  RCX=$([ "$T" = A ] && echo $RCA || echo $RCB)
  [ "$RCX" = 0 ] || { echo "FINDING: deleter $T exit code $RCX"; FAIL=1; }
  grep -c '^S9-RESULT ' "$WORK/del-$T.log" | grep -qx 1 || { echo "FINDING: deleter $T has no single S9-RESULT"; FAIL=1; }
  grep -q '^S9-RESULT .*"verdict":"PASS"' "$WORK/del-$T.log" || { echo "FINDING: deleter $T verdict is not PASS"; FAIL=1; }
  grep '^S9-CHECK .* FAIL ' "$WORK/del-$T.log"
done
echo "INFO race: $(grep -h 'createTable race observed' "$WORK"/del-A.log "$WORK"/del-B.log | tr '\n' ' ')  (reported only; not required)"
echo "INFO overlap: $(grep -h 'log table missing at start' "$WORK"/del-A.log "$WORK"/del-B.log | tr '\n' ' ')"
envrun verify $IDS_A $IDS_B > "$WORK/verify.log" 2>&1; RCV=$?; show verify.log "$WORK/verify.log" "$RCV"
[ "$RCV" = 0 ] && grep -q '^S9-RESULT .*"verdict":"PASS"' "$WORK/verify.log" || { echo "FINDING: verify"; FAIL=1; }
grep '^S9-CHECK .* FAIL ' "$WORK/verify.log"
grep -qE 'LOCAL_EMBED|xenova|MiniLM|generativelanguage' "$WORK"/*.log && { echo "FAIL: local-model or provider lines"; FAIL=1; }
[ "$FAIL" = "0" ] && echo OK || exit 1
