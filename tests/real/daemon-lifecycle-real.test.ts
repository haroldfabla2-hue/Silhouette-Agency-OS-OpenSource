// Real UnifiedDaemon + real Redis on 127.0.0.1. NO vi.mock, NO fakes. NOT YET RUN: no result is claimed.
// Runs only inside the no-network container (scripts/validation/container-validate.sh).
// Never set SILHOUETTE_BOOT_MODE=acceptance: that mode disables Redis by policy (services/security/bootMode.ts).
import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const HOST = '127.0.0.1';
const PORT = Number(process.env.REDIS_PORT ?? 6379);
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// Independent observer: its own socket speaks RESP; it never uses the product client.
function resp(args: string[]): Promise<string> {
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
async function freshDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'daemon-real-'));
  process.chdir(dir); // STATE_FILE = cwd/data/daemon_state.json, resolved per instance
  return dir;
}
const load = async () => ({
  UnifiedDaemon: (await import('../../services/daemon/unifiedDaemon')).UnifiedDaemon,
  redisClient: (await import('../../services/redisClient')).redisClient,
});

describe('real daemon lifecycle with real Redis', () => {
  let persistedDir = '';
  let persistedState: any;

  it('precondition: Redis observer reaches the real server (7.2)', async () => {
    expect(await resp(['INFO', 'server'])).toMatch(/redis_version:7\.2\./);
  });

  it('stop while acquireLock is genuinely in flight: joins the accepted attempt, keeps the lease, persists it', async () => {
    const dir = await freshDir();
    const { UnifiedDaemon, redisClient } = await load();
    await resp(['FLUSHALL']);
    const d = new UnifiedDaemon();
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
    persistedDir = dir; persistedState = state;
  });

  it('restart in the same cwd loads the persisted state without losing counters', async () => {
    process.chdir(persistedDir);
    const { UnifiedDaemon } = await load();
    const d2 = new UnifiedDaemon();
    await d2.start();
    expect(d2.getRuntimeStatus().stateLoad).toBe('ADMITTED');
    await d2.stop();
    const after = await readState(persistedDir);
    for (const [name, t] of Object.entries<any>(persistedState.tasks)) {
      expect(after.tasks[name].runCount).toBeGreaterThanOrEqual(t.runCount);
      expect(after.tasks[name].errCount).toBeGreaterThanOrEqual(t.errCount);
    }
    await assertLeasesAccounted(persistedDir);
  });

  // LABEL: API ownership contract only. It forces no lease, so it is NOT lease coverage.
  it('[no lease coverage] concurrent stop() calls share one operation; start() during stop is refused', async () => {
    const dir = await freshDir();
    const { UnifiedDaemon } = await load();
    await resp(['FLUSHALL']);
    const d = new UnifiedDaemon();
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
    await resp(['FLUSHALL']);
    const d = new UnifiedDaemon();
    const s = d.start(); const p = d.stop();
    const settled = await Promise.allSettled([s, p]);
    console.log('[real-test] start settled as', settled[0].status, '; stop settled as', settled[1].status);
    expect(d.getRuntimeStatus().running).toBe(false);
    if ((await lockKeys()).length) await assertLeasesAccounted(dir); // only if a lease happened to exist
  });
});
