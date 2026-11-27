// S8 real-process: a REAL process killed with SIGKILL while it is writing, and TWO real processes writing to the SAME state directory. PREPARED, NOT RUN.
// Built with vite SSR like production (two levels under the repo root) and run with native node ESM by run.sh. Real Redis (contained), providers OFF, cloud-only, no keys, no network.
//
// WHAT THIS CAN SHOW: a write that the process ACKNOWLEDGED (continuum.store returned, then the ack line was fsynced) is still there, intact, still pending and with its
// persisted reason after the process was killed with SIGKILL (no shutdown code runs) and the state was reopened by a new process; no acknowledged row is duplicated; no row is
// half-written (every own row has exactly the content shape that was generated); the reopened store accepts and returns a new write. For two overlapping writer processes: every
// write acknowledged by either process is present exactly once and intact after both ended, and no store call threw.
// WHAT THIS CANNOT SHOW (not claimed): durability across an OS or power failure (SIGKILL of the process keeps the OS page cache), a crash at a chosen instruction (the kill lands
// wherever the loop happens to be; the in-flight write at the kill is recorded, never required), the vector projection or any READY row (needs a real vector from a real provider),
// semantic search, N9/N10/orphan behaviour, volume, a product contract for several simultaneous server processes (none is claimed by this file: a failure here is a finding, not a regression),
// or the product behind app.listen. No doubles, no injected functions, no fabricated vectors. Oracles are bound to the ids/contents written by THIS run (own set, matched by run id).
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const PHASE = process.argv[2];                 // 'writer' | 'verify'
const RUN_ID = process.env.S8_RUN || '';
const REASON = 'EXTERNAL_PROVIDERS_DISABLED';
const MODEL = 'gemini-embedding-001';
const BOOT_DEADLINE_MS = 90_000;
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const SUFFIX = ' memoria sintetica de prueba, sin datos personales';
const shapeRe = (tag: string) => new RegExp('^s8-synthetic-' + RUN_ID + '-' + tag + '-(\\d+)-([0-9a-f]{16})' + SUFFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$');

const captured: string[] = [];
for (const m of ['log', 'warn', 'error', 'info'] as const) {
  const orig = (console as any)[m].bind(console);
  (console as any)[m] = (...a: any[]) => { try { captured.push(a.map(x => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ')); } catch { /* observation only */ } orig(...a); };
}
const unhandled: string[] = [];
process.on('unhandledRejection', (r: any) => { unhandled.push('rejection: ' + String(r?.stack ?? r).slice(0, 400)); console.log('S8-UNHANDLED rejection recorded'); });
process.on('uncaughtException', (e: any) => { unhandled.push('exception: ' + String(e?.stack ?? e).slice(0, 400)); console.log('S8-UNHANDLED exception recorded'); });

const verdicts: Array<{ check: string; ok: boolean }> = [];
function check(name: string, ok: boolean, detail?: unknown) {
  verdicts.push({ check: name, ok });
  let d = ''; try { d = detail === undefined ? '' : ' ' + JSON.stringify(detail); } catch { d = ' [unserializable]'; }
  console.log(`S8-CHECK ${PHASE} ${ok ? 'PASS' : 'FAIL'} ${name}${d}`);
}
function info(name: string, detail: unknown) { let d = ''; try { d = JSON.stringify(detail); } catch { d = '[unserializable]'; } console.log(`S8-INFO ${PHASE} ${name} ${d}`); }

function appendDurably(file: string, line: string) {
  const fd = fs.openSync(file, 'a'); fs.writeSync(fd, line + '\n'); fs.fsyncSync(fd); fs.closeSync(fd);
}

async function boot() {
  const t0 = Date.now();
  const app: any = await import('../../../server/app');
  await import('../../../services/narrativeService');
  let settled = false; let err: string | null = null;
  await Promise.race([Promise.resolve(app.appInitialization).then(() => { settled = true; }, (e: any) => { err = String(e?.message ?? e).slice(0, 300); }), sleep(BOOT_DEADLINE_MS)]);
  check('boot: initServer settled within deadline without error', settled && err === null, { bootMs: Date.now() - t0, settled, err });
  const { continuum } = await import('../../../services/continuumMemory');
  const { lancedbService } = await import('../../../services/lancedbService');
  const { quotaLedger } = await import('../../../services/quotaLedger');
  const types: any = await import('../../../types');
  const gem: any = await import('../../../services/geminiService');
  const local: any = (await import('../../../services/localEmbeddingService')).localEmbeddingService;
  const keys = ['GEMINI_API_KEY', 'API_KEY', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3', 'GEMINI_API_KEY_4', 'GEMINI_API_KEY_5', 'GROQ_API_KEY'];
  check('env: providers off + cloud-only + no provider keys + run id', process.env.SILHOUETTE_PROVIDERS === 'off' && process.env.SILHOUETTE_INFERENCE_MODE === 'cloud-only' && keys.every(k => !process.env[k]) && /^[0-9a-f]{12}$/.test(RUN_ID));
  return { continuum, lancedbService, quotaLedger, types, gem, local };
}

async function main() {
  if (PHASE !== 'writer' && PHASE !== 'verify') { console.log('S8-FAIL bad phase argument: ' + PHASE); process.exit(2); }
  const { continuum, lancedbService, quotaLedger, types, gem, local } = await boot();
  const ledgerBefore = quotaLedger.status('gemini', MODEL).used;

  if (PHASE === 'writer') {
    const tag = process.argv[3]; const count = process.argv[4] === 'inf' ? Infinity : parseInt(process.argv[4], 10); const ackFile = process.argv[5];
    if (!/^[A-Z]$/.test(tag || '') || !(count > 0) || !ackFile) { console.log('S8-FAIL bad writer arguments'); process.exit(2); }
    appendDurably(ackFile + '.ready', 'READY ' + tag + ' pid=' + process.pid);
    console.log(`S8-READY ${tag} pid=${process.pid}`);
    let acked = 0; let threw = 0; const throwMsgs: string[] = [];
    for (let i = 0; i < count; i++) {
      const content = `s8-synthetic-${RUN_ID}-${tag}-${i}-${crypto.randomBytes(8).toString('hex')}${SUFFIX}`;
      try { await continuum.store(content, types.MemoryTier.DEEP, ['s8-own', RUN_ID, tag]); }
      catch (e: any) { threw++; throwMsgs.push(String(e?.message ?? e).slice(0, 200)); continue; }
      appendDurably(ackFile, JSON.stringify({ tag, i, content }));   // ACK only after store RETURNED
      acked++;
      if (i % 4 === 0) console.log(`S8-ACK ${tag} ${i}`);
    }
    check('writer: no store call threw', threw === 0, { threw, throwMsgs });
    check('writer: every write acknowledged', acked === count, { acked, count });
    check('writer: no provider attempt recorded in the quota ledger', quotaLedger.status('gemini', MODEL).used === ledgerBefore);
  } else {
    const maxExtra = parseInt(process.argv[3] ?? '', 10);
    if (!(maxExtra >= 0)) { console.log('S8-FAIL bad verify arguments: max extra'); process.exit(2); }
    info('effective maximum of unacknowledged own rows (argv, not environment)', { maxExtra });
    const ackFiles = process.argv.slice(4);
    const acks: Array<{ tag: string; i: number; content: string }> = [];
    for (const f of ackFiles) {
      const raw = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
      const lines = raw.split('\n').filter(l => l.length > 0);
      for (const l of lines) { try { acks.push(JSON.parse(l)); } catch { check('verify: ack file line is complete JSON (each ack was fsynced whole)', false, { file: path.basename(f), line: l.slice(0, 80) }); } }
    }
    info('acknowledged writes read from the ack files', { files: ackFiles.map(f => path.basename(f)), acks: acks.length });
    check('verify: there are acknowledged writes to verify', acks.length > 0, { acks: acks.length });
    const all: any[] = await lancedbService.pendingEmbeddings(10000);
    const ownAll = all.filter(n => typeof n.content === 'string' && n.content.startsWith(`s8-synthetic-${RUN_ID}-`));
    const byContent = new Map<string, any[]>(); for (const n of ownAll) { const a = byContent.get(n.content) ?? []; a.push(n); byContent.set(n.content, a); }
    const missing = acks.filter(a => !byContent.has(a.content));
    const dup = acks.filter(a => (byContent.get(a.content)?.length ?? 0) > 1);
    check('verify: every acknowledged write is present (nothing acknowledged was lost)', missing.length === 0, { acks: acks.length, missing: missing.map(m => `${m.tag}-${m.i}`) });
    check('verify: no acknowledged write is duplicated', dup.length === 0, { dup: dup.map(m => `${m.tag}-${m.i}`) });
    check('verify: every acknowledged row is still pending with the persisted reason', acks.every(a => (byContent.get(a.content) ?? []).every(n => n.embeddingPending?.reason === REASON)));
    let direct = true;
    for (const a of acks) { for (const n of byContent.get(a.content) ?? []) { const s: any = await lancedbService.getNodeById(n.id); if (!s || s.content !== a.content) direct = false; } }
    check('verify: every acknowledged row read by id from the store has identical content', direct);
    const tags = [...new Set(acks.map(a => a.tag))];
    const shapeBad = ownAll.filter(n => !tags.some(t => shapeRe(t).test(n.content)));
    check('verify: every own row has exactly the generated content shape (no half-written row)', shapeBad.length === 0, { bad: shapeBad.map(n => String(n.content).slice(0, 90)) });
    const ackSet = new Set(acks.map(a => a.content));
    const extra = ownAll.filter(n => !ackSet.has(n.content));
    info('own rows that were written but never acknowledged (the write in flight at the kill; recorded, allowed, each must be intact)', { count: extra.length, rows: extra.map(n => String(n.content).slice(0, 60)) });
    check('verify: unacknowledged own rows are at most one per killed writer (sequential writes)', extra.length <= maxExtra, { extra: extra.length, allowed: maxExtra });
    const post = `s8-synthetic-${RUN_ID}-Z-0-${crypto.randomBytes(8).toString('hex')}${SUFFIX}`;
    let postOk = true; try { await continuum.store(post, types.MemoryTier.DEEP, ['s8-own', RUN_ID, 'Z']); } catch { postOk = false; }
    const after: any[] = await lancedbService.pendingEmbeddings(10000);
    const postRow = after.find(n => n.content === post);
    check('verify: the reopened store accepts a new write and returns it, pending with the reason', postOk && !!postRow && postRow.embeddingPending?.reason === REASON);
    const r: any = await continuum.searchWithStatus(acks.length ? acks[0].content : post, { ownerId: 's8-' + RUN_ID });
    check('verify: lexical search still finds an acknowledged row', r.nodes.some((n: any) => acks.length ? n.content === acks[0].content : n.content === post), { mode: r.status?.mode, reason: r.status?.reason });
    check('verify: no provider attempt recorded in the quota ledger', quotaLedger.status('gemini', MODEL).used === ledgerBefore);
  }
  const loadRe = /LOCAL_EMBED|xenova|MiniLM|Initializing .*Transformer/i;
  const routeRe = /Using Local Embedding Fallback|Falling back to Local Embedding|Permanently switching to Local Embedding/i;
  check('local model: no initialisation/load line and no route-call line', !captured.some(l => loadRe.test(l) || routeRe.test(l)));
  check('local model: never initialised, provider client absent', local.initPromise === null && local.isReady === false && local.extractor === null && gem.getGeminiClient() === null);
  check('process: no unhandled rejection or exception recorded', unhandled.length === 0, unhandled);
  const failed = verdicts.filter(v => !v.ok).map(v => v.check);
  console.log('S8-RESULT ' + JSON.stringify({ phase: PHASE, verdict: failed.length === 0 ? 'PASS' : 'FAIL', checks: verdicts.length, failed }));
  process.exit(failed.length === 0 ? 0 : 1);
}
main().catch((e: any) => { console.log('S8-FAIL main threw: ' + String(e?.stack ?? e).slice(0, 600)); console.log('S8-RESULT ' + JSON.stringify({ phase: PHASE, verdict: 'FAIL', checks: verdicts.length, failed: ['main threw'] })); process.exit(1); });
