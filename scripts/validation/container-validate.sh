#!/usr/bin/env bash
# Runs INSIDE the no-network container. Every assertion aborts for real. Not yet run.
set -u
W=/work; EVID=/tmp/evidence; mkdir -p "$EVID" /tmp/redis
die() { echo "ABORT: $*"; exit 9; }
# /work is a size-capped tmpfs (the only writable project path). Total containment: the copy below fails
# with ENOSPC if the project does not fit; later writes beyond the cap fail the same way.
echo "== WORK COPY into capped tmpfs"
df -m "$W" | tail -1
cp -a /src/. "$W"/ || die "copy into capped /work failed (ENOSPC or error)"
df -m "$W" | tail -1
cd "$W"

echo "== ISOLATION ASSERTIONS"
IFACES=$(awk -F: 'NR>2{gsub(/ /,"",$1);print $1}' /proc/net/dev | sort | tr '\n' ' ')
echo "interfaces: $IFACES"; [ "$IFACES" = "lo " ] || die "interfaces other than lo"
CAPEFF=$(awk '/^CapEff/{print $2}' /proc/self/status); echo "CapEff=$CAPEFF"
[ "$CAPEFF" = "0000000000000000" ] || die "capabilities not empty"
[ "$(id -u)" != "0" ] || die "running as root"
if env | cut -d= -f1 | grep -i -E 'TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|ACCESS_KEY'; then die "credential-like env name"; fi
if node -e 'const s=require("net").connect({host:"1.1.1.1",port:443,timeout:3000});s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(1));s.on("timeout",()=>process.exit(1))'; then die "external connect SUCCEEDED"; fi
echo "external connect: denied"
[ ! -e /var/run/docker.sock ] || die "docker socket visible"

echo "== REDIS (real, loopback only)"
redis-server --bind 127.0.0.1 --port 6379 --protected-mode yes --dir /tmp/redis --pidfile /tmp/redis/r.pid \
  --logfile /tmp/redis/r.log --save "" --appendonly no >/tmp/redis/stdout.log 2>&1 &
RPID=$!
ready=0
for i in $(seq 1 50); do
  if node -e 'const s=require("net").connect(6379,"127.0.0.1");s.on("connect",()=>s.write("PING\r\n"));s.on("data",d=>process.exit(String(d).startsWith("+PONG")?0:1));s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),500)'; then ready=1; break; fi
  kill -0 "$RPID" 2>/dev/null || die "redis exited during startup: $(tail -5 /tmp/redis/r.log)"
  sleep 0.2
done
[ "$ready" = 1 ] || die "redis not ready within 10s"
redis-server --version

# Boundary evidence for the test guards (the test also checks interfaces, CapEff, ro rootfs, /.dockerenv, redis pid/exe/cwd, empty keyspace).
BOUNDARY=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n'); printf '%s' "$BOUNDARY" > /tmp/redis/boundary.nonce
export SILHOUETTE_VALIDATION_BOUNDARY="$BOUNDARY"
export REDIS_URL=redis://127.0.0.1:6379 REDIS_PORT=6379 SILHOUETTE_PROVIDERS=off SILHOUETTE_INFERENCE_MODE=cloud-only
unset SILHOUETTE_BOOT_MODE
rc=0; declare -A R
LOGCAP=400000   # bytes of each test log printed to the job log; truncation is announced explicitly
run() { name=$1; shift; echo "== $name"; "$@" >"$EVID/$name.log" 2>&1; R[$name]=$?
  size=$(wc -c <"$EVID/$name.log"); echo "---- BEGIN LOG $name (bytes=$size cap=$LOGCAP)"
  head -c "$LOGCAP" "$EVID/$name.log"
  if [ "$size" -gt "$LOGCAP" ]; then echo; echo "!!!! LOG $name TRUNCATED: printed $LOGCAP of $size bytes; tail follows"; tail -c 20000 "$EVID/$name.log"; fi
  echo "---- END LOG $name"; echo "-> $name exit ${R[$name]}"; [ "${R[$name]}" = 0 ] || rc=1; }
run A_fs_helper_11 node --test --test-concurrency=1 --test-reporter=tap tests/daemon-state-writer/contracts.node.cjs
run B_admission_6 node --test --test-concurrency=1 --test-reporter=tap tests/daemonStateAdmission.contracts.node.cjs
run C_typecheck node_modules/.bin/tsc --noEmit --skipLibCheck
run D_automated_v3 node_modules/.bin/vitest run --retry=0 tests/automated/daemon-state-persistence.test.ts
run E_real_daemon_redis node_modules/.bin/vitest run --config vitest.real-daemon.config.ts
# Same-scenario observation, candidate and pre-fix daemon, EACH in its own vitest process against its OWN fresh disposable
# Redis (previous instance shut down, new one started; the test's identity guard requires a new pid and an EMPTY keyspace, so
# nothing is flushed and nothing is inherited). The instance used by E is never reused.
redis_stop() {
  node -e 'const s=require("net").connect(6379,"127.0.0.1");s.on("connect",()=>s.write("SHUTDOWN NOSAVE\r\n"));s.on("close",()=>process.exit(0));s.on("error",()=>process.exit(0));setTimeout(()=>process.exit(0),3000)'
  for i in $(seq 1 25); do kill -0 "$RPID" 2>/dev/null || return 0; sleep 0.2; done
  echo "redis did not stop; killing"; kill -9 "$RPID"; rc=1
}
redis_start() {
  redis-server --bind 127.0.0.1 --port 6379 --protected-mode yes --dir /tmp/redis --pidfile /tmp/redis/r.pid \
    --logfile /tmp/redis/r.log --save "" --appendonly no >>/tmp/redis/stdout.log 2>&1 &
  RPID=$!
  local up=0
  for i in $(seq 1 50); do
    if node -e 'const s=require("net").connect(6379,"127.0.0.1");s.on("connect",()=>s.write("PING\r\n"));s.on("data",d=>process.exit(String(d).startsWith("+PONG")?0:1));s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),500)'; then up=1; break; fi
    kill -0 "$RPID" 2>/dev/null || die "redis exited during restart: $(tail -5 /tmp/redis/r.log)"
    sleep 0.2
  done
  [ "$up" = 1 ] || die "redis not ready after restart"
}
echo "== REDIS RESTART for F1"; redis_stop; redis_start
run F1_control_candidate env CONTROL_TARGET=candidate node_modules/.bin/vitest run --config vitest.control.config.ts
echo "== REDIS RESTART for F2"; redis_stop; redis_start
run F2_control_prefix env CONTROL_TARGET=base node_modules/.bin/vitest run --config vitest.control.config.ts
# Batch 2: REAL filesystem faults on the daemon state document. One scenario per process, each on a freshly restarted Redis.
for spec in "G1_fs_eacces_candidate eacces candidate" "G2_fs_eisdir_candidate eisdir candidate" "G3_fs_eacces_prefix eacces base"; do
  set -- $spec
  echo "== REDIS RESTART for $1"; redis_stop; redis_start
  run "$1" env PERSIST_SCENARIO="$2" PERSIST_TARGET="$3" node_modules/.bin/vitest run --config vitest.persistence.config.ts
  plain=$(sed 's/\x1b\[[0-9;]*m//g' "$EVID/$1.log")
  # Exact Vitest summary lines only (the product may legitimately print "SKIPPED" elsewhere).
  files_line=$(printf '%s\n' "$plain" | grep -E '^ *Test Files ' ); tests_line=$(printf '%s\n' "$plain" | grep -E '^ *Tests ')
  [ "$(printf '%s' "$files_line" | tr -s ' ')" = " Test Files 1 passed (1)" ] && [ "$(printf '%s' "$tests_line" | tr -s ' ')" = " Tests 1 passed (1)" ] \
    || { echo "$1: Vitest summary is not exactly 'Test Files 1 passed (1)' / 'Tests 1 passed (1)': [$files_line] [$tests_line]"; rc=1; }
done

# Exact counts from the TAP summary, not just exit codes.
grep -qx '# pass 11' "$EVID/A_fs_helper_11.log" && grep -qx '# fail 0' "$EVID/A_fs_helper_11.log" || { echo "A: TAP summary is not pass 11 / fail 0"; rc=1; }
grep -qx '# pass 6' "$EVID/B_admission_6.log" && grep -qx '# fail 0' "$EVID/B_admission_6.log" || { echo "B: TAP summary is not pass 6 / fail 0"; rc=1; }

echo "== REDIS SHUTDOWN"
node -e 'const s=require("net").connect(6379,"127.0.0.1");s.on("connect",()=>s.write("SHUTDOWN NOSAVE\r\n"));s.on("close",()=>process.exit(0));s.on("error",()=>process.exit(0));setTimeout(()=>process.exit(0),3000)'
for i in $(seq 1 25); do kill -0 "$RPID" 2>/dev/null || break; sleep 0.2; done
if kill -0 "$RPID" 2>/dev/null; then echo "redis still alive"; kill -9 "$RPID"; rc=1; else echo "redis terminated"; fi

echo "== EVIDENCE HASHES"; (cd "$EVID" && sha256sum *.log)
du -sm "$W" | awk '{print "workdir_mb="$1}'
echo "overall rc=$rc"; exit $rc
