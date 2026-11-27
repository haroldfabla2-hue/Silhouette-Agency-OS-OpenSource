// SAME-SCENARIO CONTROL for the E test "stop while acquireLock is genuinely in flight".
// One scenario, two targets selected by CONTROL_TARGET: 'candidate' (services/daemon/unifiedDaemon) and 'base' (the pre-fix
// daemon, tests/control/unifiedDaemon.base.ts). Each target runs in its OWN vitest process against its OWN freshly started
// disposable Redis (see the script). No vi.mock, no fakes, no it.fails, nothing is flushed.
// The observation point is the same for both: the instant the stop call has SETTLED, whatever its signature
// (`await Promise.resolve(d.stop())`; a sync undefined and a promise are treated alike). At that instant we record
// { lease keys in Redis, attempts persisted on disk, running } and evaluate ONE postcondition (stopSettledPostcondition),
// the same conditions test E asserts after `await stop`. The candidate must satisfy it; the pre-fix daemon must violate it
// in a specific way. Allowed claim: a candidate-vs-base difference in THIS scenario, no attribution to a particular change.
// The guards between the markers below are a verbatim copy of test E's guards (E itself is unchanged).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';

// ---- BEGIN verbatim copy of E guards ----
const HOST = '127.0.0.1';
const PORT = Number(process.env.REDIS_PORT ?? 6379);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));


// ---- BOUNDARY AND REDIS IDENTITY GUARDS (run in beforeAll, before ANY connection or destructive command) ----
// Honest limit: nothing inside a process can prove it is isolated. These checks reject the accidental run (a developer
// laptop or a shared Redis) by requiring several independent pieces of evidence from the dedicated container, none of
// which is a single variable. A deliberate forgery is out of scope.
const REDIS_DIR = '/tmp/redis';
function assertContainerBoundary() {
  const fail = (m: string) => { throw new Error('REFUSING TO RUN OUTSIDE THE DEDICATED VALIDATION CONTAINER: ' + m); };
  const nonceEnv = process.env.SILHOUETTE_VALIDATION_BOUNDARY ?? '';
  let nonceFile = '';
  try { nonceFile = fsSync.readFileSync(path.join(REDIS_DIR, 'boundary.nonce'), 'utf8').trim(); } catch { fail('no ' + REDIS_DIR + '/boundary.nonce'); }
  if (!/^[0-9a-f]{32}$/.test(nonceEnv) || nonceEnv !== nonceFile) fail('boundary nonce missing or different from the one written by the container script');
  if (process.env.REDIS_URL !== 'redis://127.0.0.1:6379' || HOST !== '127.0.0.1' || PORT !== 6379) fail('REDIS_URL/REDIS_PORT is not the loopback default set by the container script');
  if (process.cwd() !== '/work') fail('cwd is not /work');
  if (!fsSync.existsSync('/.dockerenv')) fail('/.dockerenv absent');
  const ifaces = fsSync.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).map(l => l.split(':')[0].trim()).filter(Boolean).sort();
  if (ifaces.join(',') !== 'lo') fail('network interfaces other than lo: ' + ifaces.join(','));
  const capEff = /^CapEff:\s*(\S+)/m.exec(fsSync.readFileSync('/proc/self/status', 'utf8'))?.[1];
  if (capEff !== '0000000000000000') fail('capabilities not empty');
  if (typeof process.getuid === 'function' && process.getuid() === 0) fail('running as root');
  const rootMount = fsSync.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').map(l => l.split(' ')).find(f => f[4] === '/');
  if (!rootMount || !rootMount[5].split(',').includes('ro')) fail('root filesystem is not read-only');
}
let redisIdentityVerified = false;
// Read-only commands only. Proves the listener on 127.0.0.1:6379 is the instance the container script started.
async function assertDisposableRedis() {
  const fail = (m: string) => { throw new Error('REFUSING TO USE THIS REDIS (not the disposable instance of the container script): ' + m); };
  const info = await resp(['INFO', 'server']);
  const pid = /process_id:(\d+)/.exec(info)?.[1];
  const port = /tcp_port:(\d+)/.exec(info)?.[1];
  if (!/redis_version:7\.2\./.test(info)) fail('not Redis 7.2');
  if (port !== '6379' || !pid) fail('port/pid not reported');
  const pidFile = fsSync.readFileSync(path.join(REDIS_DIR, 'r.pid'), 'utf8').trim();
  if (pidFile !== pid) fail('server process_id ' + pid + ' != pidfile ' + pidFile);
  // Redis rewrites its argv (process title), so identify the process by its executable and working directory instead.
  const exe = fsSync.readlinkSync(`/proc/${pid}/exe`);
  const cwd = fsSync.readlinkSync(`/proc/${pid}/cwd`);
  if (!exe.endsWith('/redis-server') || cwd !== REDIS_DIR) fail('process ' + pid + ' exe=' + exe + ' cwd=' + cwd);
  const dir = (await resp(['CONFIG', 'GET', 'dir'])).match(/\$\d+\r\n([^\r]+)\r\n$/)?.[1];
  if (dir !== REDIS_DIR) fail('CONFIG dir ' + dir);
  const ks = await resp(['INFO', 'keyspace']);
  if (/db\d+:keys=/.test(ks)) fail('instance already holds keys: ' + ks.replace(/\s+/g, ' ').slice(0, 120));
  redisIdentityVerified = true;
}
const DESTRUCTIVE = new Set(['FLUSHALL', 'FLUSHDB', 'CLIENT', 'DEL', 'CONFIG', 'SHUTDOWN']);

// Independent observer: its own socket speaks RESP; it never uses the product client.
function resp(args: string[]): Promise<string> {
  if (DESTRUCTIVE.has(args[0].toUpperCase()) && !(args[0].toUpperCase() === 'CONFIG' && args[1]?.toUpperCase() === 'GET') && !redisIdentityVerified)
    return Promise.reject(new Error('DESTRUCTIVE_COMMAND_BEFORE_IDENTITY_VERIFIED: ' + args[0]));
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: HOST, port: PORT });
    let buf = '';
    const timer = setTimeout(() => { s.destroy(); reject(new Error('OBSERVER_TIMEOUT')); }, 10000);
    s.on('data', d => { buf += d.toString(); if (buf.endsWith('+PONG\r\n')) { clearTimeout(timer); s.end(); resolve(buf.slice(0, -7)); } });
    s.on('error', e => { clearTimeout(timer); reject(e); });
    const enc = (a: string[]) => `*${a.length}\r\n` + a.map(x => `$${Buffer.byteLength(x)}\r\n${x}\r\n`).join('');
    s.write(enc(args) + enc(['PING']));
  });
}
const lockKeys = async (): Promise<string[]> =>
  [...(await resp(['KEYS', 'lock:daemon:*'])).matchAll(/\$\d+\r\n(lock:daemon:[^\r\n]+)\r\n/g)].map(m => m[1]);
const pttl = async (k: string) => Number((await resp(['PTTL', k])).replace(/[^0-9-]/g, ''));
// ---- END verbatim copy of E guards ----

const TARGET = process.env.CONTROL_TARGET;
const BASE_COMMIT = 'cd0066be67748f5948515bf3d20e6edc36d7b7c0';
const BASE_BLOB = '46367c13556b8b5be506ed4a5297e3ce11a4ecee'; // git blob of services/daemon/unifiedDaemon.ts at BASE_COMMIT
// Exact inverse of the only edit made to the copy (import prefixes '@/services/...' <-> './' and '../'). Any other
// difference changes the blob hash and the base target refuses to run.
function baseBlobOfCopy(): string {
  const copy = fsSync.readFileSync(path.join(process.cwd(), 'tests', 'control', 'unifiedDaemon.base.ts'), 'utf8');
  const orig = copy.replace(/(from '|import\(')@\/services\/(daemon\/)?([^']*)(')/g,
    (_m, a, d, rest, c) => a + (d ? './' : '../') + rest + c);
  const buf = Buffer.from(orig, 'utf8');
  return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');
}
const STATE_FILE = path.join(process.cwd(), 'data', 'daemon_state.json');
async function cleanState() {
  const dir = path.dirname(STATE_FILE);
  for (const f of await fs.readdir(dir).catch(() => [] as string[]))
    if (f === 'daemon_state.json' || f.startsWith('daemon_state.json.tmp')) await fs.rm(path.join(dir, f), { force: true });
}
async function until(cond: () => Promise<boolean>, ms: number, what: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(50); }
  throw new Error('TIMEOUT waiting for ' + what);
}
// Durable attempts and the roster-independent accounting: attempts per task name, from the persisted state file only.
async function persistedAttempts(): Promise<Record<string, number>> {
  try {
    const s = JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
    const out: Record<string, number> = {};
    for (const [n, t] of Object.entries<any>(s.tasks ?? {})) out[n] = (t.runCount || 0) + (t.errCount || 0);
    return out;
  } catch { return {}; }
}
type Snapshot = { target: string; leaseKeys: string[]; attemptsByTask: Record<string, number>; running: boolean };
// ONE postcondition for "stop has settled while an accepted acquireLock was in flight" (same conditions as test E):
// exactly one lease is held, exactly one attempt is persisted, and the lease belongs to that persisted attempt.
function stopSettledPostcondition(s: Snapshot): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const attempted = Object.entries(s.attemptsByTask).filter(([, n]) => n > 0);
  if (s.running) reasons.push('running=true');
  if (s.leaseKeys.length !== 1) reasons.push(`leaseKeys=${s.leaseKeys.length} (need 1)`);
  if (attempted.length !== 1) reasons.push(`persistedAttemptTasks=${attempted.length} (need 1)`);
  if (s.leaseKeys.length === 1 && attempted.length === 1 && s.leaseKeys[0] !== `lock:daemon:${attempted[0][0].toLowerCase()}`)
    reasons.push('lease does not belong to the persisted attempt');
  return { ok: reasons.length === 0, reasons };
}

describe(`same-scenario control, target=${TARGET}`, () => {
  let d: any;
  beforeAll(async () => {
    expect(['candidate', 'base'], 'CONTROL_TARGET must be candidate or base').toContain(TARGET);
    assertContainerBoundary();
    await assertDisposableRedis();          // fresh pid, empty keyspace: nothing inherited from any earlier process
    if (TARGET === 'base') expect(baseBlobOfCopy()).toBe(BASE_BLOB);
    await cleanState();
  });
  afterAll(async () => {
    // Only this process's own resources: the pause on its own disposable Redis and its own state file. No FLUSHALL.
    if (redisIdentityVerified) await resp(['CLIENT', 'UNPAUSE']);
    await cleanState();
  });

  it('observation at the instant stop() has settled', async () => {
    const mod = TARGET === 'base' ? await import('./unifiedDaemon.base') : await import('../../services/daemon/unifiedDaemon');
    d = new (mod as any).UnifiedDaemon();
    expect(await resp(['CLIENT', 'PAUSE', '6000', 'WRITE'])).toContain('+OK'); // real Redis stalls the SET NX
    await d.start();
    await sleep(1500);
    expect(await lockKeys()).toEqual([]);                    // acquire in flight (same precondition as E)

    await Promise.resolve(d.stop());                         // settled, regardless of sync/async signature
    const snap: Snapshot = {
      target: TARGET!, leaseKeys: await lockKeys(), attemptsByTask: await persistedAttempts(), running: d.getRuntimeStatus().running,
    };
    const verdict = stopSettledPostcondition(snap);
    console.log('[control-snapshot] ' + JSON.stringify({ ...snap, postconditionOk: verdict.ok, reasons: verdict.reasons }));

    if (TARGET === 'candidate') {
      expect(verdict.reasons, 'candidate must satisfy the settle-time postcondition').toEqual([]);
    } else {
      // Pre-fix daemon: at the settle instant there is no lease and no durable attempt although the accepted SET is still
      // in flight. Exact tuple, evaluated at the same instant and with the same predicate; no later/eventual observation.
      expect(snap.running).toBe(false);
      expect(snap.leaseKeys, 'CONTROL NOT DISCRIMINATING: base already holds a lease at settle').toEqual([]);
      expect(Object.values(snap.attemptsByTask).reduce((a, b) => a + b, 0), 'CONTROL NOT DISCRIMINATING: base persisted an attempt at settle').toBe(0);
      expect(verdict.ok).toBe(false);
      expect(verdict.reasons).toEqual(['leaseKeys=0 (need 1)', 'persistedAttemptTasks=0 (need 1)']);
    }

    if (TARGET === 'base') {
      // Not part of the claim: let the pre-fix daemon's unjoined work settle so nothing writes while cleanup runs.
      let last = -1; let since = Date.now();
      await until(async () => {
        const a = Object.values(await persistedAttempts()).reduce((x, y) => x + y, 0);
        if (a !== last) { last = a; since = Date.now(); }
        return last >= 1 && Date.now() - since > 1500;
      }, 60000, 'pre-fix unjoined work to settle');
      console.log('[control-info] pre-fix daemon, after settle: attempts on disk=' + last + ' (observation only, not asserted)');
    }
  });
});
