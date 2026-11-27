#!/usr/bin/env bash
# Run ONLY inside the reviewed contained runner, with an authorized run. Providers off, no keys, no network, no npx, cloud-only.
# S8 real processes: (A) writer killed with SIGKILL mid-write, then a NEW process reopens the same state; (B) two writer processes overlapping on the SAME state.
# Process kill only (the OS survives): NOT a power-loss test. A failure in (B) is a finding about concurrent processes, not necessarily a regression: no multi-process support is claimed.
set -u
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"; WORK="$(mktemp -d)"
CFG="$REPO/vite.crash.config.ts"; OUTD="$REPO/dist/crash"
trap 'rm -rf "$CFG" "$OUTD"; rmdir "$REPO/dist" 2>/dev/null; for p in $(jobs -p); do kill -9 "$p" 2>/dev/null; done' EXIT
[ "$(id -u)" != "0" ] || { echo "REFUSING: running as root"; exit 3; }
NICS="$(ls /sys/class/net 2>/dev/null | tr '\n' ' ')"; [ "$NICS" = "lo " ] || { echo "REFUSING: network interfaces present: $NICS"; exit 3; }
for k in GEMINI_API_KEY API_KEY GEMINI_API_KEY_2 GEMINI_API_KEY_3 GEMINI_API_KEY_4 GEMINI_API_KEY_5 GROQ_API_KEY; do [ -z "${!k:-}" ] || { echo "REFUSING: $k is set"; exit 3; }; done
[ "${SILHOUETTE_INFERENCE_MODE:-}" = "cloud-only" ] && [ "${SILHOUETTE_PROVIDERS:-}" = "off" ] || { echo "REFUSING: SILHOUETTE_INFERENCE_MODE/SILHOUETTE_PROVIDERS not cloud-only/off"; exit 3; }
VITE="$REPO/node_modules/.bin/vite"; [ -x "$VITE" ] || { echo "REFUSING: local vite missing (no npx download)"; exit 3; }
sed "s#server/index.ts#tests/real-process/memory-crash/entry.ts#; s#dist/server#dist/crash#" "$REPO/vite.server.config.ts" > "$CFG"
(cd "$REPO" && timeout --kill-after=10 150 "$VITE" build --config vite.crash.config.ts) > "$WORK/build.log" 2>&1; BRC=$?
CAP=2000000
BS=$(wc -c < "$WORK/build.log"); [ "$BS" -le "$CAP" ] || { echo "TRUNCATED: build.log $BS bytes exceeds cap $CAP; run failed rather than hide output"; exit 2; }
echo "BEGIN build.log"; cat "$WORK/build.log"; echo "END build.log size=$BS sha256=$(sha256sum "$WORK/build.log" | cut -c1-64)"
[ "$BRC" = "0" ] || { echo "BUILD FAILED rc=$BRC (environment/build, not a memory result)"; exit 2; }
ENTRY="$OUTD/entry.js"; [ -f "$ENTRY" ] || { echo "BUILD OUTPUT MISSING: $ENTRY; harness defect, not a memory result"; exit 2; }
FAIL=0
show() { # name file rc
  local S; S=$(wc -c < "$2"); [ "$S" -le "$CAP" ] || { echo "TRUNCATED: $1 $S bytes exceeds cap $CAP; run failed"; exit 2; }
  echo "BEGIN $1"; cat "$2"; echo "END $1 size=$S sha256=$(sha256sum "$2" | cut -c1-64) node_rc=$3"
}
runproc() { # statedir runid maxextra name phase args...   (foreground, bounded)
  local SD="$1" RID="$2" ME="$3" NM="$4"; shift 4
  ( cd "$SD" && S8_RUN="$RID" SILHOUETTE_MIGRATIONS_DIR="$REPO/db/migrations/sqlite" SILHOUETTE_LANCEDB_PATH="$SD/lance" timeout --kill-after=10 200 node "$ENTRY" verify "$ME" "$@" > "$WORK/$NM.log" 2>&1 ); local RC=$?
  show "$NM.log" "$WORK/$NM.log" "$RC"
  [ "$RC" = "0" ] || { echo "FAIL: $NM exit code $RC"; FAIL=1; }
  grep -c '^S8-RESULT ' "$WORK/$NM.log" | grep -qx 1 || { echo "FAIL: $NM has no single S8-RESULT line"; FAIL=1; }
  grep -q '^S8-RESULT .*"verdict":"PASS"' "$WORK/$NM.log" || { echo "FAIL: $NM verdict is not PASS"; FAIL=1; }
  echo "INFO $NM: effective max-extra argv=$ME"; echo "INFO $NM: S8-CHECK FAIL lines=$(grep -c '^S8-CHECK .* FAIL ' "$WORK/$NM.log") PASS lines=$(grep -c '^S8-CHECK .* PASS ' "$WORK/$NM.log")"
  grep '^S8-CHECK .* FAIL ' "$WORK/$NM.log"
  grep -qE 'LOCAL_EMBED|xenova|MiniLM' "$WORK/$NM.log" && { echo "FAIL: local embedding load lines in $NM"; FAIL=1; }
}

# ---- Scenario 1: SIGKILL of a writer in the middle of its writes, then a NEW process reopens the same state.
S1="$WORK/state1"; mkdir -p "$S1"; RID1="$(head -c6 /dev/urandom | od -An -tx1 | tr -d ' \n')"; ACK1="$S1/acks-A.jsonl"
( cd "$S1" && S8_RUN="$RID1" SILHOUETTE_MIGRATIONS_DIR="$REPO/db/migrations/sqlite" SILHOUETTE_LANCEDB_PATH="$S1/lance" exec node "$ENTRY" writer A inf "$ACK1" > "$WORK/kill-writer.log" 2>&1 ) &
WPID=$!
for i in $(seq 1 240); do [ -s "$ACK1.ready" ] && break; sleep 0.5; kill -0 "$WPID" 2>/dev/null || break; done
if [ -s "$ACK1.ready" ]; then
  for i in $(seq 1 240); do [ "$(wc -l < "$ACK1" 2>/dev/null || echo 0)" -ge 8 ] && break; sleep 0.25; kill -0 "$WPID" 2>/dev/null || break; done
  ACKS_AT_KILL=$(wc -l < "$ACK1" 2>/dev/null || echo 0)
  if kill -0 "$WPID" 2>/dev/null; then kill -9 "$WPID"; wait "$WPID" 2>/dev/null; KRC=$?; else KRC=alive-not; fi
  echo "INFO kill: acknowledged lines at kill=$ACKS_AT_KILL, wait rc=$KRC (137 = SIGKILL)"
  [ "$KRC" = "137" ] || { echo "FAIL: the writer was not terminated by SIGKILL (rc=$KRC)"; FAIL=1; }
  [ "$ACKS_AT_KILL" -ge 8 ] || { echo "FAIL: fewer than 8 acknowledged writes before the kill ($ACKS_AT_KILL): scenario not exercised"; FAIL=1; }
else
  echo "FAIL: the writer never reached READY (boot problem, see kill-writer.log); scenario not exercised"; FAIL=1; kill -9 "$WPID" 2>/dev/null; wait "$WPID" 2>/dev/null
fi
show "kill-writer.log" "$WORK/kill-writer.log" "killed"
runproc "$S1" "$RID1" 1 verify-after-kill "$ACK1"

# ---- Scenario 2: two REAL processes writing to the SAME state directory at the same time (finite N each).
S2="$WORK/state2"; mkdir -p "$S2"; RID2="$(head -c6 /dev/urandom | od -An -tx1 | tr -d ' \n')"; ACKA="$S2/acks-A.jsonl"; ACKB="$S2/acks-B.jsonl"; NW=12
( cd "$S2" && S8_RUN="$RID2" SILHOUETTE_MIGRATIONS_DIR="$REPO/db/migrations/sqlite" SILHOUETTE_LANCEDB_PATH="$S2/lance" timeout --kill-after=10 200 node "$ENTRY" writer A "$NW" "$ACKA" > "$WORK/two-A.log" 2>&1; echo $? > "$WORK/two-A.rc" ) &
APID=$!
for i in $(seq 1 240); do [ -s "$ACKA.ready" ] && break; sleep 0.5; kill -0 "$APID" 2>/dev/null || break; done
( cd "$S2" && S8_RUN="$RID2" SILHOUETTE_MIGRATIONS_DIR="$REPO/db/migrations/sqlite" SILHOUETTE_LANCEDB_PATH="$S2/lance" timeout --kill-after=10 200 node "$ENTRY" writer B "$NW" "$ACKB" > "$WORK/two-B.log" 2>&1; echo $? > "$WORK/two-B.rc" ) &
BPID=$!
wait "$APID"; wait "$BPID"
for T in A B; do
  RC=$(cat "$WORK/two-$T.rc" 2>/dev/null || echo missing); show "two-$T.log" "$WORK/two-$T.log" "$RC"
  [ "$RC" = "0" ] || { echo "FINDING: concurrent writer $T exit code $RC"; FAIL=1; }
  grep -q '^S8-RESULT .*"verdict":"PASS"' "$WORK/two-$T.log" || { echo "FINDING: concurrent writer $T verdict is not PASS"; FAIL=1; }
  grep '^S8-CHECK .* FAIL ' "$WORK/two-$T.log"
done
runproc "$S2" "$RID2" 0 verify-after-two "$ACKA" "$ACKB"
echo "INFO state1: $(find "$S1" -type f | wc -l) files; state2: $(find "$S2" -type f | wc -l) files"
[ "$FAIL" = "0" ] && echo OK || exit 1
