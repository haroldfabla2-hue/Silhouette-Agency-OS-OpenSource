#!/usr/bin/env bash
# Runs INSIDE the no-network container (same containment as run5). Reviewed-candidate memory validation. Not yet run.
# Stages are ordered, each prints its COMPLETE bounded log between BEGIN/END with size and sha256, and its real exit code.
set -u
W=/work; EVID=/tmp/evidence; mkdir -p "$EVID" /tmp/redis
# EVIDENCE EXPORT (runs on EVERY exit, including failures; never changes the exit status): the complete stage files are printed as ONE ASCII (base64) tar.gz with its
# size and sha256 computed HERE, from the files, so the host can re-derive and verify the bytes (the console log transport is not byte-exact and is not the evidence).
export_evidence() {
  local t=/tmp/evidence-export.tar.gz
  tar -C "$EVID" -cf - . 2>/dev/null | gzip -n > "$t" 2>/dev/null || { echo "EVIDENCE-EXPORT-FAILED tar"; return 0; }
  echo "EVIDENCE-TAR-B64-BEGIN sha256=$(sha256sum "$t" | cut -c1-64) bytes=$(wc -c < "$t") files=$(find "$EVID" -type f | wc -l)"
  base64 -w 76 "$t"
  echo "EVIDENCE-TAR-B64-END"
}
trap export_evidence EXIT
die() { echo "ABORT: $*"; exit 9; }
echo "== WORK COPY (candidate, includes node_modules) into capped tmpfs"; df -m "$W" | tail -1
cp -a /src/. "$W"/ || die "copy into capped /work failed (ENOSPC or error)"
mkdir -p /work/base && cp -a /base/. /work/base/ || die "base copy failed"
ln -s /work/node_modules /work/base/node_modules
df -m "$W" | tail -1; cd "$W"

echo "== ISOLATION ASSERTIONS"
IFACES=$(awk -F: 'NR>2{gsub(/ /,"",$1);print $1}' /proc/net/dev | sort | tr '\n' ' '); echo "interfaces: $IFACES"; [ "$IFACES" = "lo " ] || die "interfaces other than lo"
CAPEFF=$(awk '/^CapEff/{print $2}' /proc/self/status); echo "CapEff=$CAPEFF"; [ "$CAPEFF" = "0000000000000000" ] || die "capabilities not empty"
[ "$(id -u)" != "0" ] || die "running as root"
echo "env names present: $(env | cut -d= -f1 | sort | tr '\n' ' ')"
if env | cut -d= -f1 | grep -i -E 'TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|ACCESS_KEY|GEMINI|GROQ|OPENROUTER|ANTHROPIC|OPENAI'; then die "credential or provider-like env name"; fi
ENVFILES=$(find /work -path /work/node_modules -prune -o -path /work/base/node_modules -prune -o -name '.env*' ! -name '*.example' -type f -print); echo "env files in tree: [${ENVFILES}]"; [ -z "$ENVFILES" ] || die ".env file present in tree"
if node -e 'const s=require("net").connect({host:"1.1.1.1",port:443,timeout:3000});s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(1));s.on("timeout",()=>process.exit(1))'; then die "external connect SUCCEEDED"; fi
echo "external connect: denied"; [ ! -e /var/run/docker.sock ] || die "docker socket visible"
for f in node_modules/.bin/tsc node_modules/.bin/vitest node_modules/.bin/vite node_modules/@lancedb/lancedb/package.json node_modules/better-sqlite3/build/Release/better_sqlite3.node; do [ -e "$f" ] || die "dependency missing: $f (no downloads allowed)"; done
echo "dependencies present"; node --version

redis_ping() { node -e 'const s=require("net").connect(6379,"127.0.0.1");s.on("connect",()=>s.write("PING\r\n"));s.on("data",d=>process.exit(String(d).startsWith("+PONG")?0:1));s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),500)'; }
redis_start() { redis-server --bind 127.0.0.1 --port 6379 --protected-mode yes --dir /tmp/redis --pidfile /tmp/redis/r.pid --logfile /tmp/redis/r.log --save "" --appendonly no >>/tmp/redis/stdout.log 2>&1 &
  RPID=$!; local up=0; for i in $(seq 1 50); do if redis_ping; then up=1; break; fi; kill -0 "$RPID" 2>/dev/null || die "redis exited: $(tail -5 /tmp/redis/r.log)"; sleep 0.2; done; [ "$up" = 1 ] || die "redis not ready"; }
redis_stop() { node -e 'const s=require("net").connect(6379,"127.0.0.1");s.on("connect",()=>s.write("SHUTDOWN NOSAVE\r\n"));s.on("close",()=>process.exit(0));s.on("error",()=>process.exit(0));setTimeout(()=>process.exit(0),3000)'
  for i in $(seq 1 25); do kill -0 "$RPID" 2>/dev/null || return 0; sleep 0.2; done; echo "redis did not stop; killing"; kill -9 "$RPID"; rc=1; }
redis_start; redis-server --version

export SILHOUETTE_PROVIDERS=off
# The product defaults to Redis on localhost:6499 (constants.ts), NOT the 6379 this script starts: v14b ran on the in-memory fallback. Point it at the contained Redis, as run5 did.
export REDIS_URL=redis://127.0.0.1:6379 REDIS_PORT=6379
# Local models must be refused from the start (default 'mixed' allows a load attempt even with providers off): applies to EVERY stage and to run.sh.
export SILHOUETTE_INFERENCE_MODE=cloud-only
echo "SILHOUETTE_INFERENCE_MODE=$SILHOUETTE_INFERENCE_MODE SILHOUETTE_PROVIDERS=$SILHOUETTE_PROVIDERS"
unset SILHOUETTE_BOOT_MODE
rc=0; rc_unknown=0; declare -A R
LOGCAP=2000000
run() { name=$1; secs=$2; shift 2; echo "== $name (timeout ${secs}s)"; timeout --kill-after=10 "$secs" "$@" >"$EVID/$name.log" 2>&1; R[$name]=$?
  [ "${R[$name]}" != 124 ] || echo "!!!! STAGE $name TIMED OUT after ${secs}s (exit 124); its partial log follows"
  size=$(wc -c <"$EVID/$name.log"); sum=$(sha256sum "$EVID/$name.log" | cut -c1-64)
  if [ "$size" -gt "$LOGCAP" ]; then echo "!!!! LOG $name TRUNCATED: $size bytes exceeds cap $LOGCAP: stage FAILS rather than hide output"; R[$name]=97; fi
  echo "---- BEGIN LOG $name (bytes=$size sha256=$sum)"; [ "$size" -le "$LOGCAP" ] && cat "$EVID/$name.log"; echo "---- END LOG $name"
  echo "-> $name exit ${R[$name]}"; }
need() { [ "${R[$1]}" = 0 ] || { echo "FAIL: $1 exit ${R[$1]}"; rc=1; }; }
plain() { sed 's/\x1b\[[0-9;]*m//g' "$EVID/$1.log"; }
vsummary() {   # $1 stage, $2 expected files, $3 expected tests. Exact Vitest summary lines only; no retries.
  local fl tl; fl=$(plain "$1" | grep -E '^ *Test Files ' | tr -s ' '); tl=$(plain "$1" | grep -E '^ *Tests ' | tr -s ' ')
  [ "$fl" = " Test Files $2 passed ($2)" ] && [ "$tl" = " Tests $3 passed ($3)" ] || { echo "FAIL $1: summary not exactly 'Test Files $2 passed ($2)' / 'Tests $3 passed ($3)': [$fl] [$tl]"; rc=1; }
  if plain "$1" | grep -qE '\(retry x[0-9]+\)|retried'; then echo "FAIL $1: a retry occurred"; rc=1; fi
}
VT="node_modules/.bin/vitest run --retry=0 --pool=forks --no-file-parallelism"   # per-file process isolation (the tests chdir): NOT --no-isolate

# ---- Stage 1: types. Candidate (memory tsconfig and default) and BASE with the default tsconfig, same flags.
run S1a_tsc_candidate_memory_tsconfig 130 node_modules/.bin/tsc --noEmit --skipLibCheck -p tsconfig.memory-candidate.json
run S1b_tsc_candidate_default 130 node_modules/.bin/tsc --noEmit --skipLibCheck
run S1c_tsc_base_default 130 bash -c 'cd /work/base && node_modules/.bin/tsc --noEmit --skipLibCheck'
# tsc must CONCLUDE: exit!=0 without 'error TS' lines (crash, OOM, timeout, bad tsconfig) is a FAIL; exit 0 with error lines is a FAIL.
for s1 in S1a_tsc_candidate_memory_tsconfig S1b_tsc_candidate_default S1c_tsc_base_default; do
  n=$(grep -c 'error TS' "$EVID/$s1.log"); echo "tsc $s1: exit ${R[$s1]} errors=$n"
  if [ "${R[$s1]}" != 0 ] && [ "$n" = 0 ]; then echo "FAIL $s1: tsc did not conclude (exit ${R[$s1]}, no 'error TS' lines)"; rc=1; fi
  if [ "${R[$s1]}" = 0 ] && [ "$n" != 0 ]; then echo "FAIL $s1: exit 0 but error lines present"; rc=1; fi
done
# The memory tsconfig (every touched source and every new test/entry) must compile with ZERO errors by itself: not replaced by the base comparison.
[ "${R[S1a_tsc_candidate_memory_tsconfig]}" = 0 ] || { echo "FAIL: memory tsconfig typecheck must exit 0 (read together with the delta below; nothing hidden)"; rc=1; }
# Zero errors in any file the candidate adds or modifies, in the default full-project tsc too (no comparison with base).
MANIFEST_TS='^(services/(continuumMemory|lancedbService|geminiService|graphService|embeddingResolverPort|semanticAgentSearch|embeddingStatePolicy|agentIndexRetryPolicy)\.ts|server/controllers/chatController\.ts|server/gateway/wsGateway\.ts|server/routes/v1/memory\.routes\.ts|types\.ts|tests/automated/(memory-embedding-unavailable-providers-off|memory-embedding-unavailable-cloud-only-nokey|lancedb-coverage-ids|lancedb-divergent-pending|memory-divergent-providers-off|fase1-embeddings-honest|embedding-state-policy|memory-search-survivors-policy|lancedb-delete-log)\.test\.ts|tests/real-process/memory-(boot-order|reopen|nolocal|deletelog)/entry\.ts)\('
grep 'error TS' "$EVID/S1b_tsc_candidate_default.log" | grep -E "$MANIFEST_TS" > "$EVID/err.manifest" || true
echo "---- tsc errors located in candidate-touched files (default tsconfig): $(wc -l < "$EVID/err.manifest")"; cat "$EVID/err.manifest"
[ ! -s "$EVID/err.manifest" ] || { echo "FAIL: type errors in candidate-touched files"; rc=1; }
# Multiset delta: positions removed, identical texts kept as COUNTS (a new error with the same text as a base one still shows).
key() { grep 'error TS' "$1" | sed -E 's/\([0-9]+,[0-9]+\)//' | sort | uniq -c | sed -E 's/^ +//'; }
key "$EVID/S1b_tsc_candidate_default.log" > "$EVID/k.cand"; key "$EVID/S1c_tsc_base_default.log" > "$EVID/k.base"
awk 'NR==FNR{ n=$1; $1=""; b[$0]=n; next } { n=$1; $1=""; if (n > (($0 in b)? b[$0] : 0)) print n-(($0 in b)? b[$0] : 0) " more: " $0 }' "$EVID/k.base" "$EVID/k.cand" > "$EVID/err.new"
echo "---- tsc delta: errors (by text and count) that the candidate has MORE of than the base (lines=$(wc -l < "$EVID/err.new"))"; cat "$EVID/err.new"
echo "tsc totals: candidate_default=$(grep -c 'error TS' "$EVID/S1b_tsc_candidate_default.log") base_default=$(grep -c 'error TS' "$EVID/S1c_tsc_base_default.log") (base errors are PRE-EXISTING and stay visible above in S1c; they are not attributed to the candidate nor declared expected)"
[ ! -s "$EVID/err.new" ] || { echo "FAIL: candidate adds type errors vs base"; rc=1; }

# ---- Stage 2: new memory tests, one vitest process, files isolated, fresh Redis.
redis_stop; redis_start
run S2_memory_new 300 $VT tests/automated/memory-embedding-unavailable-providers-off.test.ts tests/automated/memory-embedding-unavailable-cloud-only-nokey.test.ts tests/automated/lancedb-coverage-ids.test.ts tests/automated/lancedb-divergent-pending.test.ts tests/automated/memory-divergent-providers-off.test.ts
need S2_memory_new; vsummary S2_memory_new 5 8
# ---- Stage 2b: NEW v33 tests (read-side survivor selection = algorithmic regression with injected ids, NOT product validation; append-only delete log = real LanceDB, no vectors). Own stage so S2's files, counts and budget are unchanged.
redis_stop; redis_start
run S2b_new_delete_search 80 $VT tests/automated/memory-search-survivors-policy.test.ts tests/automated/lancedb-delete-log.test.ts
need S2b_new_delete_search; vsummary S2b_new_delete_search 2 12
# ---- Stage 3: text tests that read sources.
redis_stop; redis_start
run S3_text 120 $VT tests/automated/fase1-embeddings-honest.test.ts tests/automated/deep-memory-identity.test.ts tests/automated/embedding-state-policy.test.ts
need S3_text; vsummary S3_text 3 29
# ---- Stage 4: real boot order entry (needs local vite build inside /work).
redis_stop; redis_start
run S4_boot_order 360 bash tests/real-process/memory-boot-order/run.sh
need S4_boot_order; grep -q '^OK$' "$EVID/S4_boot_order.log" || { echo "FAIL: boot-order run.sh did not print OK"; rc=1; }
# ---- Stage 6: two SEPARATE real processes (write, then reopen) over one state dir: conservation of pending rows across a process replacement, providers off. Not a semantic or provider-recovery stage.
redis_stop; redis_start
run S6_reopen_pending 600 bash tests/real-process/memory-reopen/run.sh
need S6_reopen_pending; grep -q '^OK$' "$EVID/S6_reopen_pending.log" || { echo "FAIL: reopen run.sh did not print OK"; rc=1; }
# ---- Stage 8: REAL process kill and REAL process concurrency over one state dir: a writer killed with SIGKILL mid-write then a NEW process reopens it (every acknowledged write present once, intact, pending with its reason); and two overlapping writer processes on the SAME state. Process kill, not power loss; no multi-process support is claimed (a failure there is a finding). Providers off, no vectors: the vector paths (N9/N10/orphan) are NOT exercised here.
redis_stop; redis_start
run S8_crash_concurrency 800 bash tests/real-process/memory-crash/run.sh
need S8_crash_concurrency; grep -q '^OK$' "$EVID/S8_crash_concurrency.log" || { echo "FAIL: crash run.sh did not print OK"; rc=1; }
# ---- Stage 9: TWO real processes delete from ONE shared LanceDB store that starts without the delete-log table (third process verifies). Process-level only; no multi-process support is claimed; no vectors, no Redis use, no provider.
redis_stop; redis_start
run S9_delete_log_two_process 120 bash tests/real-process/memory-deletelog/run.sh
need S9_delete_log_two_process; grep -q '^OK$' "$EVID/S9_delete_log_two_process.log" || { echo "FAIL: deletelog run.sh did not print OK"; rc=1; }
# ---- Stage 7: ONE real process, cloud-only, providers off, no keys, no network, started under an INDEPENDENT containment guard (node --import: local-model runtimes and the local model server port are refused before anything loads; the guard is first proven by a control in the same container). Checks no local-model attempt, concept kept as EMBEDDING_PENDING, unchanged re-store untouched, agent index not frozen. Mixed mode is NOT used. Not a provider, semantic or READY stage.
redis_stop; redis_start
run S7_nolocal_cloudonly 460 bash tests/real-process/memory-nolocal/run.sh
need S7_nolocal_cloudonly; grep -q '^OK$' "$EVID/S7_nolocal_cloudonly.log" || { echo "FAIL: nolocal run.sh did not print OK"; rc=1; }
# ---- Stage 5: UNKNOWN expected result (these call real retrieve). Reported as run; never folded into the batch assertion below.
redis_stop; redis_start
run S5_unknown_result 240 $VT tests/automated/fase3-provenance.test.ts tests/automated/services.test.ts
S5=PASS
[ "${R[S5_unknown_result]}" = 0 ] || { echo "S5 (unknown-result stage) FAILED exit ${R[S5_unknown_result]}: real failure, not hidden, not expected"; S5=FAIL; }
if grep -nE 'LOCAL_EMBED|xenova|MiniLM|Falling back to Local Embedding|generativelanguage|api\.groq|openrouter\.ai' "$EVID/S5_unknown_result.log"; then echo "S5 scan: local-model/provider lines present"; S5=FAIL; else echo "S5 scan: 0 local-model/provider lines"; fi

# ---- Batch assertion over the COMPLETE logs of stages 2-4: no local model lines, no provider call lines.
# S7 contributes its log WITHOUT the two blocks that by design NAME the guarded runtime (the guard control's own refused attempts and the printed guard marker);
# the product process log of S7 stays fully scanned, and run.sh itself asserts the marker is exactly the sentinel line.
awk '/^BEGIN (control\.log|guard-marker)/{skip=1} !skip{print} /^END (control\.log|guard-marker)/{skip=0}' "$EVID/S7_nolocal_cloudonly.log" > "$EVID/S7_scan.log"
cat "$EVID"/S2_memory_new.log "$EVID"/S3_text.log "$EVID"/S4_boot_order.log "$EVID"/S6_reopen_pending.log "$EVID"/S8_crash_concurrency.log "$EVID"/S9_delete_log_two_process.log "$EVID"/S2b_new_delete_search.log "$EVID/S7_scan.log" > "$EVID/batch.log"
if grep -nE 'LOCAL_EMBED|xenova|MiniLM|Falling back to Local Embedding' "$EVID/batch.log"; then echo "FAIL: local embedding lines in batch"; rc=1; else echo "batch: 0 local-embedding lines"; fi
if grep -niE 'generativelanguage|api\.groq|openrouter\.ai|ENOTFOUND|EAI_AGAIN' "$EVID/batch.log"; then echo "FAIL: provider/network lines in batch"; rc=1; else echo "batch: 0 provider/network lines"; fi
# COMPLETE listing of every line that shows a CALL reaching the local-embedding route (blocked by cloud-only; a call is not a load). Listed in full, never filtered; it neither fails nor passes the batch by itself:
# the load/initialisation evidence is the S2 assertions (initPromise null, not ready, no extractor) and the S6 per-process checks. The non-strict branch itself stays an open gap (see REVISION).
# PROVENANCE of every scan hit (informational, never changes a verdict, never removes a line from batch.log or from the stage logs): a hit that sits inside a vitest
# FAILING-ASSERTION block (from its ' FAIL ' header to the next separator or summary) is a dump of source text printed by the failure, not a line the running
# product emitted; every other hit is process output. Both kinds are listed in full with their line number, and any hit still fails the batch above.
echo "batch: PROVENANCE of scan hits (line: class)"
sed 's/\x1b\[[0-9;]*m//g' "$EVID/batch.log" | awk '
  / FAIL / { infail=1 }
  /^⎯+/ || /Test Files/ { infail=0 }
  /LOCAL_EMBED|xenova|MiniLM|Falling back to Local Embedding|generativelanguage|api\.groq|openrouter\.ai|ENOTFOUND|EAI_AGAIN/ { printf "%d: %s\n", NR, (infail ? "IN-FAILING-ASSERTION-BLOCK (source/diff text printed by a failing test)" : "PROCESS-OR-TEST-OUTPUT") }' | sort -t: -k2 | uniq -c -f1 | head -40
echo "batch: local-embedding ROUTE-CALL lines (count=$(grep -cE 'Using Local Embedding Fallback|Falling back to Local Embedding|Permanently switching to Local Embedding' "$EVID/batch.log")):"; grep -nE 'Using Local Embedding Fallback|Falling back to Local Embedding|Permanently switching to Local Embedding' "$EVID/batch.log"

echo "== REDIS SHUTDOWN"; redis_stop; if kill -0 "$RPID" 2>/dev/null; then echo "redis still alive"; rc=1; else echo "redis terminated"; fi
echo "== LEFTOVER PROCESSES (read from /proc: the image has no ps)"
seen=0; left=0
if [ ! -d /proc/1 ] || [ ! -r /proc/self/cmdline ]; then echo "FAIL: /proc not inspectable, leftover processes UNKNOWN"; rc=1; else
  for d in /proc/[0-9]*; do pid=${d#/proc/}; [ "$pid" = "$$" ] && continue
    [ -r "$d/cmdline" ] || continue
    cmd=$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null) || continue
    seen=$((seen+1)); [ -n "$cmd" ] || continue
    case "$cmd" in *node*|*vite*|*redis*) echo "LEFTOVER pid=$pid: $cmd"; left=$((left+1));; esac
  done
  echo "processes inspected=$seen leftover node/vite/redis=$left"
  [ "$seen" -gt 0 ] || { echo "FAIL: inspected 0 processes, control is not meaningful"; rc=1; }
  [ "$left" = 0 ] || rc=1
fi
echo "== EVIDENCE HASHES"; (cd "$EVID" && sha256sum S*.log batch.log)
du -sm "$W" | awk '{print "workdir_mb="$1}'
S14=PASS; [ "$rc" = 0 ] || S14=FAIL
echo "STAGES: S1a=${R[S1a_tsc_candidate_memory_tsconfig]} S1b=${R[S1b_tsc_candidate_default]} S1c=${R[S1c_tsc_base_default]} S2=${R[S2_memory_new]} S2b=${R[S2b_new_delete_search]} S3=${R[S3_text]} S4=${R[S4_boot_order]} S6=${R[S6_reopen_pending]} S8=${R[S8_crash_concurrency]} S9=${R[S9_delete_log_two_process]} S7=${R[S7_nolocal_cloudonly]} S5=${R[S5_unknown_result]}"
for st in S2_memory_new S2b_new_delete_search S9_delete_log_two_process S3_text S4_boot_order S6_reopen_pending S8_crash_concurrency S7_nolocal_cloudonly; do [ "${R[$st]}" = 0 ] || echo "NOTE: $st did not pass (exit ${R[$st]}): its empty grep results above are NOT functional validation of the routes it was meant to exercise"; done
echo "RESULT: S1-S4 $S14; S5 (unknown-result stage) $S5"
echo "overall rc=$rc unknown_stage=$S5"
[ "$rc" = 0 ] || exit 1
[ "$S5" = PASS ] || exit 4
exit 0
