// Real UnifiedDaemon + real Redis on 127.0.0.1. NO vi.mock, NO fakes.
// cwd contract (read from the start-up path, see the review notes): many product modules resolve paths from
// process.cwd() AT IMPORT (SqliteService: db/migrations/sqlite verified by verifiedMigrationAssets, db/silhouette.sqlite;
// plus ~60 other import-time cwd/mkdir sites) and are singletons that stay cached for the whole file. So the whole
// file runs with cwd = the real project root (/work in the container) and never chdirs. Per-test isolation is done on
// the one per-instance path, data/daemon_state.json (resolved per UnifiedDaemon instance), plus Redis FLUSHALL.
// Runs only inside the no-network container (scripts/validation/container-validate.sh).
// Never set SILHOUETTE_BOOT_MODE=acceptance: that mode disables Redis by policy (services/security/bootMode.ts).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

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

async function readState(dir: string) {
  return JSON.parse(await fs.readFile(path.join(dir, 'data', 'daemon_state.json'), 'utf8'));
}
// Invariant: every lock held in Redis belongs to a task attempt that reached persisted state.
async function assertLeasesAccounted(dir: string) {
  const state = await readState(dir);
  for (const k of await lockKeys()) {
    const name = (state.roster as string[]).find(n => `lock:daemon:${n.toLowerCase()}` === k);
    expect(name, `lock ${k} has no roster task`).toBeDefined();
    const t = state.tasks[name!];
    expect(t.runCount + t.errCount, `lock ${k} held without a persisted attempt`).toBeGreaterThanOrEqual(1);
    expect(await pttl(k)).toBeGreaterThan(0);
  }
  return state;
}
const REPO = process.cwd(); // fixed once; asserted in the import precondition below
const STATE_DIR = path.join(REPO, 'data');
async function cleanState() {
  for (const f of await fs.readdir(STATE_DIR).catch(() => [] as string[]))
    if (f === 'daemon_state.json' || f.startsWith('daemon_state.json.tmp-')) await fs.rm(path.join(STATE_DIR, f), { force: true });
}
const freshDir = async () => { await cleanState(); return REPO; }; // same cwd, empty state file
let modulesP: Promise<any> | undefined;
const load = () => (modulesP ??= (async () => ({
  UnifiedDaemon: (await import('../../services/daemon/unifiedDaemon')).UnifiedDaemon,
  redisClient: (await import('../../services/redisClient')).redisClient,
}))());
const created: any[] = [];
const track = <T,>(d: T): T => { created.push(d); return d; };
// Poll an observable condition with a hard deadline; it never replaces an assertion, it only reaches it.
async function until(cond: () => Promise<boolean>, ms: number, what: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(50); }
  throw new Error('TIMEOUT waiting for ' + what);
}

describe('real daemon lifecycle with real Redis', () => {
  beforeAll(async () => { assertContainerBoundary(); await assertDisposableRedis(); });
  beforeEach(async () => { await resp(['CLIENT', 'UNPAUSE']); await resp(['FLUSHALL']); await cleanState(); });
  afterEach(async () => {
    // Every cleanup failure is collected and reported, none is swallowed.
    const errors: string[] = [];
    for (const d of created.splice(0)) {
      if (!d.getRuntimeStatus().running) continue; // already stopped inside the test (and asserted there)
      try { await d.stop(); } catch (e: any) { errors.push('daemon stop failed: ' + (e?.message ?? e)); }
    }
    for (const [label, fn] of [['CLIENT UNPAUSE', () => resp(['CLIENT', 'UNPAUSE'])], ['FLUSHALL', () => resp(['FLUSHALL'])], ['cleanState', cleanState]] as const)
      try { await fn(); } catch (e: any) { errors.push(label + ' failed: ' + (e?.message ?? e)); }
    if (errors.length) throw new Error('CLEANUP ERRORS: ' + errors.join(' | '));
  });
  afterAll(async () => { if (redisIdentityVerified) await resp(['CLIENT', 'UNPAUSE']); });

  it('precondition: cwd is the real project root, real migrations verify, the daemon module imports', async () => {
    expect(process.cwd()).toBe(REPO);
    const { verifiedMigrationAssets } = await import('../../services/migrationAssets');
    expect(verifiedMigrationAssets(path.join(REPO, 'db', 'migrations', 'sqlite')).length).toBeGreaterThan(0);
    const { UnifiedDaemon, redisClient } = await load();
    expect(typeof UnifiedDaemon).toBe('function');
    expect(redisClient).toBeDefined();
    expect(process.cwd()).toBe(REPO);
  });

  it('precondition: Redis observer reaches the real server (7.2)', async () => {
    expect(await resp(['INFO', 'server'])).toMatch(/redis_version:7\.2\./);
  });

  it('stop while acquireLock is genuinely in flight: joins the accepted attempt, keeps the lease, persists it', async () => {
    const dir = await freshDir();
    const { UnifiedDaemon, redisClient } = await load();
    const d = track(new UnifiedDaemon());
    expect(await resp(['CLIENT', 'PAUSE', '6000', 'WRITE'])).toContain('+OK'); // real Redis stalls the SET NX
    await d.start();
    await sleep(1500);
    expect(await lockKeys()).toEqual([]);                    // acquire still in flight
    const stopP = d.stop();
    const first = await Promise.race([stopP.then(() => 'settled'), sleep(1500).then(() => 'pending')]);
    expect(first).toBe('pending');                           // stop must NOT abandon the in-flight attempt
    await stopP;
    expect(d.getRuntimeStatus().running).toBe(false);
    expect(redisClient.isReallyConnected()).toBe(true);      // real connection, not the in-memory fallback
    const keys = await lockKeys();
    expect(keys.length).toBe(1);                             // lease retained, not blind-deleted
    const state = await assertLeasesAccounted(dir);
    const attempts = Object.entries<any>(state.tasks).filter(([, t]) => t.runCount + t.errCount > 0);
    expect(attempts.length).toBe(1);                         // the accepted task and no further task
    expect(keys[0]).toBe(`lock:daemon:${attempts[0][0].toLowerCase()}`);
  });

  it('restart in the same cwd loads the persisted state without losing counters', async () => {
    const dir = await freshDir();
    const { UnifiedDaemon } = await load();
    const d1 = track(new UnifiedDaemon());
    await d1.start();
    // Discriminating observable: a lease for a roster task exists in the real Redis, i.e. a task attempt was accepted.
    await until(async () => (await lockKeys()).length > 0, 20000, 'first accepted task attempt');
    await d1.stop();
    const first = await readState(dir);
    const attempts1 = Object.values<any>(first.tasks).reduce((n, t) => n + t.runCount + t.errCount, 0);
    expect(attempts1, 'first run persisted no attempt: nothing to restore').toBeGreaterThanOrEqual(1);
    const d2 = track(new UnifiedDaemon());
    await d2.start();
    expect(d2.getRuntimeStatus().stateLoad).toBe('ADMITTED');
    await d2.stop();
    const after = await readState(dir);
    for (const [name, t] of Object.entries<any>(first.tasks)) {
      expect(after.tasks[name].runCount).toBeGreaterThanOrEqual(t.runCount);
      expect(after.tasks[name].errCount).toBeGreaterThanOrEqual(t.errCount);
    }
    await assertLeasesAccounted(dir);
  });

  // LABEL: API ownership contract only. It forces no lease, so it is NOT lease coverage.
  it('[no lease coverage] concurrent stop() calls share one operation; start() during stop is refused', async () => {
    const dir = await freshDir();
    const { UnifiedDaemon } = await load();
    const d = track(new UnifiedDaemon());
    await d.start();
    const a = d.stop(); const b = d.stop();
    expect(a).toBe(b);
    await expect(d.start()).rejects.toThrow('DAEMON_STOP_STILL_OWNED');
    await a;
    expect(d.getRuntimeStatus().running).toBe(false);
  });

  // LABEL: ordering smoke only. It may pass without any lease or state file (start can be cancelled before
  // the first tick). It is NOT lease coverage and its result must not be cited as such.
  it('[no lease coverage] stop requested while start/load is settling: ends not running', async () => {
    const dir = await freshDir();
    const { UnifiedDaemon } = await load();
    const d = track(new UnifiedDaemon());
    const s = d.start(); const p = d.stop();
    const settled = await Promise.allSettled([s, p]);
    console.log('[real-test] start settled as', settled[0].status, '; stop settled as', settled[1].status);
    expect(d.getRuntimeStatus().running).toBe(false);
    if ((await lockKeys()).length) await assertLeasesAccounted(dir); // only if a lease happened to exist
  });
});
