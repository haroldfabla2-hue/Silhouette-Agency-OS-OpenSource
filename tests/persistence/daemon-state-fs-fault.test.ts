// REAL filesystem faults on the daemon state document. Real UnifiedDaemon, real Redis, real kernel errors. NO vi.mock, NO fakes.
// Fault 1 (EACCES at OPEN_EXCLUSIVE): data/ is made read-only (chmod 0500) by the test, non-root user.
// Fault 2 (EISDIR at RENAME, temporary retained): an empty DIRECTORY is placed at data/daemon_state.json after the state load.
// One scenario per process (PERSIST_SCENARIO=eacces|eisdir, PERSIST_TARGET=candidate|base), each against its own freshly
// restarted disposable Redis (script steps G1..G3), own config (vitest.persistence.config.ts). Nothing is flushed or inherited.
// Scope: daemon state persistence only. No embeddings, no leases with owner, no memory stores.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

const REPO = process.cwd();
const DATA = path.join(REPO, 'data');
const DEST = path.join(DATA, 'daemon_state.json');
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
async function until(cond: () => Promise<boolean>, ms: number, what: string) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(50); }
  throw new Error('TIMEOUT waiting for ' + what);
}
// Exact names only: candidate temporaries 'daemon_state.json.tmp-<uuid>' and the pre-fix daemon's 'daemon_state.json.tmp' (no hyphen).
const isStateTmp = (f: string) => f === 'daemon_state.json.tmp' || f.startsWith('daemon_state.json.tmp-');
const tmpFiles = async () => (await fs.readdir(DATA).catch(() => [] as string[])).filter(isStateTmp);
// ONE predicate for both targets, evaluated at the instant stop() has settled: stop reported success, a lease proves an accepted attempt, nothing durable on disk.
const falseSuccessOf = (x: { stopOutcome: string; leaseKeys: string[]; destExists: boolean }) => x.stopOutcome === 'resolved' && x.leaseKeys.length >= 1 && !x.destExists;
async function liftFaults() {            // idempotent; used by tests and by cleanup
  await fs.chmod(DATA, 0o700).catch(() => {});
  const st = await fs.lstat(DEST).catch(() => null);
  if (st?.isDirectory()) await fs.rmdir(DEST);
}
async function resetState() {
  await liftFaults();
  await fs.mkdir(DATA, { recursive: true });
  for (const f of await fs.readdir(DATA)) if (f === 'daemon_state.json' || isStateTmp(f)) await fs.rm(path.join(DATA, f), { force: true });
}
// Independent proof that a fault is really effective (and later really lifted), using the test's own probe, never the product.
async function probeWrite(): Promise<string> {
  const p = path.join(DATA, 'probe-' + crypto.randomUUID());
  try { const h = await fs.open(p, 'wx'); await h.close(); await fs.rm(p); return 'OK'; } catch (e: any) { return e.code; }
}
async function probeRenameOntoDest(): Promise<string> {
  const p = path.join(DATA, 'probe-' + crypto.randomUUID());
  await fs.writeFile(p, 'x');
  try { await fs.rename(p, DEST); return 'OK'; } catch (e: any) { return e.code; } finally { await fs.rm(p, { force: true }); }
}
const created: any[] = [];
const track = <T,>(d: T): T => { created.push(d); return d; };
const lockOf = async () => (await lockKeys());

const SCENARIO = process.env.PERSIST_SCENARIO, TARGET = process.env.PERSIST_TARGET ?? 'candidate';
const BASE_BLOB = '46367c13556b8b5be506ed4a5297e3ce11a4ecee'; // services/daemon/unifiedDaemon.ts at cd0066be67748f5948515bf3d20e6edc36d7b7c0
function baseBlobOfCopy(): string {
  const copy = fsSync.readFileSync(path.join(REPO, 'tests', 'control', 'unifiedDaemon.base.ts'), 'utf8');
  const orig = copy.replace(/(from '|import\(')@\/services\/(daemon\/)?([^']*)(')/g, (_m, a, d, rest, c) => a + (d ? './' : '../') + rest + c);
  const buf = Buffer.from(orig, 'utf8');
  return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');
}
// Only the selected scenario is REGISTERED (no skipped tests that could be read as passes); the script also requires exactly 1 passed, 0 skipped.
const itIf = (cond: boolean): typeof it => (cond ? it : ((..._a: any[]) => undefined) as any);
describe(`daemon state persistence under REAL filesystem faults (scenario=${SCENARIO}, target=${TARGET})`, () => {
  beforeAll(async () => {
    expect(['eacces', 'eisdir']).toContain(SCENARIO); expect(['candidate', 'base']).toContain(TARGET);
    assertContainerBoundary(); await assertDisposableRedis();
    if (TARGET === 'base') expect(baseBlobOfCopy()).toBe(BASE_BLOB);
  });
  beforeEach(async () => { await resp(['CLIENT', 'UNPAUSE']); await resetState(); });
  afterEach(async () => {
    const errors: string[] = [];
    try { await liftFaults(); } catch (e: any) { errors.push('liftFaults: ' + (e?.message ?? e)); }
    for (const d of created.splice(0)) {
      if (d.getRuntimeStatus().running) { try { await d.stop(); } catch (e: any) { errors.push('daemon stop: ' + (e?.message ?? e)); } }
    }
    try { await resp(['CLIENT', 'UNPAUSE']); } catch (e: any) { errors.push('UNPAUSE: ' + (e?.message ?? e)); }
    try { await resetState(); } catch (e: any) { errors.push('resetState: ' + (e?.message ?? e)); }
    const mode = (await fs.stat(DATA)).mode & 0o777;
    if (mode !== 0o700 && mode !== 0o755 && mode !== 0o775) errors.push('data/ mode not restored: ' + mode.toString(8));
    if ((await tmpFiles()).length) errors.push('temporary residue left in data/');
    if (errors.length) throw new Error('CLEANUP ERRORS: ' + errors.join(' | '));
  });
  afterAll(async () => { if (redisIdentityVerified) await resp(['CLIENT', 'UNPAUSE']); });

  itIf(SCENARIO === 'eacces' && TARGET === 'candidate')('EACCES at OPEN_EXCLUSIVE: no file, no partial, debt pending, stop rejects with the real stage; recovery after lifting is durable and verified', async () => {
    const { UnifiedDaemon } = await import('../../services/daemon/unifiedDaemon');
    // Fault must be real BEFORE it is relied on.
    await fs.chmod(DATA, 0o500);
    expect(await probeWrite(), 'fault not effective: probe write succeeded').toBe('EACCES');
    const d: any = track(new UnifiedDaemon());
    await d.start();
    await until(async () => (await lockOf()).length > 0, 30000, 'accepted task attempt (lease) while state cannot be written');
    await until(async () => d.getRuntimeStatus().persistence.failureCount >= 1, 30000, 'a real persistence failure');
    // PENDING, not lost: nothing durable, nothing partial, debt recorded, in-memory attempt exists (lease proves it was accepted).
    expect(fsSync.existsSync(DEST)).toBe(false);
    expect(await tmpFiles()).toEqual([]);
    const pend = d.getRuntimeStatus().persistence;
    expect(pend.persistenceDebt).toBe(true);
    expect(pend.latestDurableSequence).toBe(0);
    // stop() with the fault still active must REJECT with the real failure, not report success.
    const err: any = await d.stop().then(() => null, (e: any) => e);
    const snap1 = { target: TARGET, stopOutcome: err ? 'rejected' : 'resolved', destExists: fsSync.existsSync(DEST), leaseKeys: await lockOf(), tmp: await tmpFiles() };
    const fs1 = falseSuccessOf(snap1);
    console.log('[persist-snapshot] ' + JSON.stringify({ ...snap1, falseSuccess: fs1 }));
    expect(fs1, 'candidate reported a false success').toBe(false);
    expect(err, 'stop() resolved although nothing could be written').not.toBeNull();
    expect(err.message).toBe('DAEMON_STATE_PERSISTENCE_FAILED');
    expect(err.stage).toBe('OPEN_EXCLUSIVE');
    expect(err.cause?.code).toBe('EACCES');
    expect(err.renameCompleted).toBe(false);
    expect(fsSync.existsSync(DEST)).toBe(false);
    expect(d.getRuntimeStatus().persistence.persistenceDebt).toBe(true);
    await sleep(100);                                         // let the daemon clear its failed stop owner

    // Recovery: lift the fault (verified by probe), stop again.
    await fs.chmod(DATA, 0o700);
    expect(await probeWrite()).toBe('OK');
    const receipt: any = await d.stop();
    expect(receipt.kind).toBe('DAEMON_AGGREGATE_RECOVERY_SETTLEMENT');
    expect(receipt.fileSynced && receipt.directorySynced && receipt.readbackVerified).toBe(true);
    // Verify the receipt against the actual bytes with the test's own reader.
    const bytes = await fs.readFile(DEST);
    expect(bytes.length).toBe(receipt.bytes);
    expect(sha(bytes)).toBe(receipt.sha256);
    const state = JSON.parse(bytes.toString('utf8'));
    expect(state.schemaVersion).toBe(1);
    const attempts = Object.values<any>(state.tasks).reduce((n, t) => n + t.runCount + t.errCount, 0);
    expect(attempts, 'recovered file carries no attempt: empty success').toBeGreaterThanOrEqual(1);
    const lease = (await lockOf())[0];
    const owner = (state.roster as string[]).find(n => `lock:daemon:${n.toLowerCase()}` === lease);
    expect(owner, 'lease has no roster task in the recovered file').toBeDefined();
    expect(state.tasks[owner!].runCount + state.tasks[owner!].errCount).toBeGreaterThanOrEqual(1);
    const after = d.getRuntimeStatus().persistence;
    expect(after.persistenceDebt).toBe(false);
    expect(after.failureCount).toBeGreaterThanOrEqual(1);     // history is kept, not erased
    expect(receipt.historyErased).toBe(false);
    expect(await tmpFiles()).toEqual([]);

    // A later instance in the same cwd loads exactly what was recovered and does not lose the counters.
    const d2: any = track(new UnifiedDaemon());
    await d2.start();
    expect(d2.getRuntimeStatus().stateLoad).toBe('ADMITTED');
    await d2.stop();
    const final = JSON.parse(await fs.readFile(DEST, 'utf8'));
    for (const [n, t] of Object.entries<any>(state.tasks)) {
      expect(final.tasks[n].runCount).toBeGreaterThanOrEqual(t.runCount);
      expect(final.tasks[n].errCount).toBeGreaterThanOrEqual(t.errCount);
    }
  });

  itIf(SCENARIO === 'eisdir' && TARGET === 'candidate')('EISDIR at RENAME: temporary retained and reported (never silently deleted), destination untouched, recovery after lifting is durable', async () => {
    const { UnifiedDaemon } = await import('../../services/daemon/unifiedDaemon');
    const d: any = track(new UnifiedDaemon());
    expect(await resp(['CLIENT', 'PAUSE', '6000', 'WRITE'])).toContain('+OK'); // acquireLock stalls so the fault lands AFTER state load
    await d.start();
    await sleep(1500);
    expect(d.getRuntimeStatus().stateLoad).toMatch(/ADMITTED|MISSING/);
    expect(await lockOf()).toEqual([]);
    await fs.mkdir(DEST);                                     // the real fault: a directory where the state file must go
    expect(await probeRenameOntoDest(), 'fault not effective: rename onto destination succeeded').toMatch(/^(EISDIR|ENOTEMPTY|EEXIST)$/);
    await until(async () => (await lockOf()).length > 0, 30000, 'accepted attempt after the stall');
    await until(async () => d.getRuntimeStatus().persistence.failureCount >= 1, 30000, 'a real persistence failure');
    expect((await fs.lstat(DEST)).isDirectory()).toBe(true);  // destination untouched
    const retained = await tmpFiles();
    expect(retained.length, 'no retained temporary after a RENAME failure').toBeGreaterThanOrEqual(1);
    expect(d.getRuntimeStatus().persistence.persistenceDebt).toBe(true);
    const err: any = await d.stop().then(() => null, (e: any) => e);
    expect(err, 'stop() resolved although the destination is unwritable').not.toBeNull();
    expect(err.message).toBe('DAEMON_STATE_PERSISTENCE_FAILED');
    expect(err.stage).toBe('RENAME');
    expect(err.renameCompleted).toBe(false);
    expect(path.basename(err.retainedTemporary)).toMatch(/^daemon_state\.json\.tmp-/);
    expect(fsSync.existsSync(err.retainedTemporary)).toBe(true);
    await sleep(100);

    await fs.rmdir(DEST);                                     // lift the fault
    expect(await probeRenameOntoDest()).toBe('OK');           // probe renamed a file onto DEST: remove it, we need DEST free
    await fs.rm(DEST, { force: true });
    const receipt: any = await d.stop();
    expect(receipt.readbackVerified && receipt.fileSynced && receipt.directorySynced).toBe(true);
    const bytes = await fs.readFile(DEST);
    expect(sha(bytes)).toBe(receipt.sha256);
    expect(bytes.length).toBe(receipt.bytes);
    const state = JSON.parse(bytes.toString('utf8'));
    expect(Object.values<any>(state.tasks).reduce((n, t) => n + t.runCount + t.errCount, 0)).toBeGreaterThanOrEqual(1);
    expect(d.getRuntimeStatus().persistence.persistenceDebt).toBe(false);
    // Residue is reported, not hidden: the earlier retained temporaries are still there for the operator; cleanup removes them.
    expect((await tmpFiles()).length).toBeGreaterThanOrEqual(1);
    await resetState();                                       // afterEach asserts zero residue
  });
  // Same fault, same observation point (the instant stop() has settled), pre-fix daemon. Not an expected-failure marker:
  // it asserts the exact observed outcome of the old code and evaluates the same predicate as for the candidate.
  itIf(SCENARIO === 'eacces' && TARGET === 'base')('pre-fix daemon under EACCES: stop() settles as SUCCESS although nothing is durable', async () => {
    const { UnifiedDaemon } = await import('../control/unifiedDaemon.base');
    await fs.chmod(DATA, 0o500);
    expect(await probeWrite(), 'fault not effective: probe write succeeded').toBe('EACCES');
    const d: any = track(new (UnifiedDaemon as any)());
    await d.start();
    await until(async () => (await lockOf()).length > 0, 30000, 'accepted task attempt (lease) while state cannot be written');
    await sleep(1500);
    const outcome = await Promise.resolve(d.stop()).then(() => 'resolved', () => 'rejected');
    const snap = { target: TARGET, stopOutcome: outcome, destExists: fsSync.existsSync(DEST), leaseKeys: await lockOf(), tmp: await tmpFiles() };
    const falseSuccess = falseSuccessOf(snap);
    console.log('[persist-snapshot] ' + JSON.stringify({ ...snap, falseSuccess }));
    expect(snap.stopOutcome).toBe('resolved');
    expect(snap.destExists, 'CONTROL NOT DISCRIMINATING: pre-fix wrote the state despite the fault').toBe(false);
    expect(snap.leaseKeys.length).toBeGreaterThanOrEqual(1);
    expect(falseSuccess).toBe(true);
    // Recovery is a separate phase: lift the fault, then observe whether the old code ever persists on its own, WITHOUT waiting for an event.
    await fs.chmod(DATA, 0o700);
    expect(await probeWrite()).toBe('OK');
    await sleep(2000);
    console.log('[persist-info] pre-fix after lifting fault, 2s later: destExists=' + fsSync.existsSync(DEST) + ' (observation only, not asserted)');
  });
});
