// S6 real-process: conservation and reopening of EMBEDDING_PENDING rows across two separate node processes. PREPARED, NOT RUN.
// Built with vite SSR like production (two levels under the repo root, so PROJECT_ROOT resolves inside the contained /work) and run with native node ESM,
// twice, by run.sh: phase "write" then phase "reopen", SAME cwd/Lance/SQLite directory, SEPARATE processes. Real Redis (contained), providers OFF, cloud-only, no keys, no network.
//
// WHAT THIS CAN SHOW: rows written while no embedding can be produced are kept, still pending, with their persisted reason and their own content, after the
// process is replaced by a new one; recovery attempts made with the provider unavailable change nothing and reserve no quota.
// WHAT THIS CANNOT SHOW (not claimed): that a pending row is ever PROJECTED (needs a real vector from a real provider), semantic search, recovery after a provider returns,
// behaviour with a provider key, a crash (the write process exits normally, it is NOT killed mid-write), volume, or the product behind app.listen.
// No doubles, no injected functions, no fabricated vectors. Oracles are bound to the IDs and contents WRITTEN BY THIS RUN (own set); every other pending row
// ("foreign", e.g. product seeds written during boot) is recorded and reported separately and is never counted in the own N.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const PHASE = process.argv[2];
const N = 5;
const BOOT_DEADLINE_MS = 90_000;
const AUTONOMY_WINDOW_MS = 40_000;   // time after boot completes during which the 3 s / 5 s / 30 s boot timers had the chance to fire before autonomy state is read
const MODEL = 'gemini-embedding-001';
const REASON = 'EXTERNAL_PROVIDERS_DISABLED';
const OWN_FILE = path.join(process.cwd(), 's6-own.json');
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// ---- Observation only: every console line is kept (calls through, nothing is filtered from the process output).
const captured: string[] = [];
for (const m of ['log', 'warn', 'error', 'info'] as const) {
  const orig = (console as any)[m].bind(console);
  (console as any)[m] = (...a: any[]) => { try { captured.push(a.map(x => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ')); } catch { /* observation must not alter behaviour */ } orig(...a); };
}
// Not swallowing: handlers RECORD the event and the final verdict FAILS if any was recorded. (Without a handler node would end the process with rc 1 at once and
// the remaining observations would be lost; the recorded event is still a failure, not an expected result.)
const unhandled: string[] = [];
process.on('unhandledRejection', (r: any) => { unhandled.push('rejection: ' + String(r?.stack ?? r).slice(0, 400)); console.log('S6-UNHANDLED rejection recorded'); });
process.on('uncaughtException', (e: any) => { unhandled.push('exception: ' + String(e?.stack ?? e).slice(0, 400)); console.log('S6-UNHANDLED exception recorded'); });

const verdicts: Array<{ check: string; ok: boolean }> = [];
function check(name: string, ok: boolean, detail?: unknown) {
  verdicts.push({ check: name, ok });
  let d = ''; try { d = detail === undefined ? '' : ' ' + JSON.stringify(detail); } catch { d = ' [unserializable]'; }
  console.log(`S6-CHECK ${PHASE} ${ok ? 'PASS' : 'FAIL'} ${name}${d}`);
}
function info(name: string, detail: unknown) { let d = ''; try { d = JSON.stringify(detail); } catch { d = '[unserializable]'; } console.log(`S6-INFO ${PHASE} ${name} ${d}`); }

async function main() {
  if (PHASE !== 'write' && PHASE !== 'reopen') { console.log('S6-FAIL bad phase argument: ' + PHASE); process.exit(2); }
  // Guards: contained, no credentials, local inference refused by policy.
  check('env: providers off + cloud-only', process.env.SILHOUETTE_PROVIDERS === 'off' && process.env.SILHOUETTE_INFERENCE_MODE === 'cloud-only', { providers: process.env.SILHOUETTE_PROVIDERS, mode: process.env.SILHOUETTE_INFERENCE_MODE });
  const keys = ['GEMINI_API_KEY', 'API_KEY', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3', 'GEMINI_API_KEY_4', 'GEMINI_API_KEY_5', 'GROQ_API_KEY'];
  check('env: no provider keys', keys.every(k => !process.env[k]));
  check('env: state dir is the contained cwd', fs.realpathSync(process.cwd()) === fs.realpathSync(path.dirname(OWN_FILE)) && (process.env.SILHOUETTE_LANCEDB_PATH ?? '').startsWith(process.cwd()), { lance: process.env.SILHOUETTE_LANCEDB_PATH });

  // ---- Real boot (same imports server/index.ts runs first), then bounded wait for initServer to settle.
  const t0 = Date.now();
  const app: any = await import('../../../server/app');
  await import('../../../services/narrativeService');
  let bootSettled = false; let bootError: string | null = null;
  await Promise.race([
    Promise.resolve(app.appInitialization).then(() => { bootSettled = true; }, (e: any) => { bootError = String(e?.message ?? e).slice(0, 300); }),
    sleep(BOOT_DEADLINE_MS),
  ]);
  const bootMs = Date.now() - t0; const bootDoneAt = Date.now();
  check('boot: initServer settled within deadline without error', bootSettled && bootError === null, { bootMs, bootSettled, bootError });

  const { continuum } = await import('../../../services/continuumMemory');
  const { lancedbService } = await import('../../../services/lancedbService');
  const port = await import('../../../services/embeddingResolverPort');
  const { quotaLedger } = await import('../../../services/quotaLedger');
  const { incidentRegistry } = await import('../../../services/incidentRegistry');
  const types: any = await import('../../../types');
  const gem: any = await import('../../../services/geminiService');
  const local: any = (await import('../../../services/localEmbeddingService')).localEmbeddingService;
  check('provider: resolver registered, reports not ready for the expected reason', port.embeddingResolverRegistered() === true && port.probeEmbeddingProvider().ready === false && port.probeEmbeddingProvider().reason === REASON, port.probeEmbeddingProvider());

  const pendingAll = async () => (await lancedbService.pendingEmbeddings(10000)) as any[];
  const memIncidents = () => incidentRegistry.getOpenIncidents().filter((i: any) => i.source === 'continuum-embeddings' || i.source === 'continuum-search').length;
  const searchOwn = async (content: string, owner: string) => { const r: any = await continuum.searchWithStatus(content, { ownerId: owner }); return { found: r.nodes.some((n: any) => n.content === content), mode: r.status.mode, reason: r.status.reason }; };

  if (PHASE === 'write') {
    const baseline = await pendingAll();
    const foreignBefore = baseline.map(n => ({ id: n.id, contentSha: sha(n.content), reason: n.embeddingPending?.reason ?? null }));
    info('foreign pending rows BEFORE own writes (product seeds etc.; not part of own N)', { count: foreignBefore.length, rows: foreignBefore });
    const runId = crypto.randomBytes(6).toString('hex');
    const ledgerBefore = quotaLedger.status('gemini', MODEL).used;
    const contents: string[] = [];
    for (let i = 0; i < N; i++) contents.push(`s6-synthetic-${runId}-${i}-${crypto.randomBytes(8).toString('hex')} memoria sintetica de prueba, sin datos personales`);
    for (const c of contents) await continuum.store(c, types.MemoryTier.DEEP, ['s6-own', runId]);
    const after = await pendingAll();
    const set = new Set(contents);
    const own = after.filter(n => set.has(n.content));
    check('write: exactly N own rows are pending (matched by own content)', own.length === N && new Set(own.map(n => n.id)).size === N, { own: own.length, N });
    check('write: every own row carries the persisted reason', own.every(n => n.embeddingPending?.reason === REASON), own.map(n => n.embeddingPending?.reason ?? null));
    let reread = true;
    for (const n of own) { const s: any = await lancedbService.getNodeById(n.id); if (!s || s.content !== n.content || s.embeddingPending?.reason !== REASON) reread = false; }
    check('write: every own row re-read from the store by id: same content, still pending', reread);
    const searches: any[] = [];
    for (const c of contents) searches.push(await searchOwn(c, 's6-' + runId));
    check('write: lexical search finds every own row, mode lexical-only with reason', searches.every(s => s.found && s.mode === 'lexical-only' && s.reason === REASON), searches);
    const ledgerAfter = quotaLedger.status('gemini', MODEL).used;
    check('write: no provider attempt recorded in the quota ledger', ledgerAfter === ledgerBefore, { ledgerBefore, ledgerAfter });
    const foreignAfter = after.filter(n => !set.has(n.content));
    info('pending totals after own writes', { total: after.length, own: own.length, foreign: foreignAfter.length, ownSharePerLine: 'own is bound by id/content; total is global and includes foreign rows' });
    fs.writeFileSync(OWN_FILE, JSON.stringify({ runId, N, own: own.map(n => ({ id: n.id, content: n.content, contentSha: sha(n.content) })), foreignBeforeIds: foreignBefore.map(f => f.id), foreignAfterIds: foreignAfter.map(n => n.id), ledgerBefore, ledgerAfter }));
    const fd = fs.openSync(OWN_FILE, 'r'); fs.fsyncSync(fd); fs.closeSync(fd);
  } else {
    check('reopen: state file from the write process exists', fs.existsSync(OWN_FILE));
    const rec = JSON.parse(fs.readFileSync(OWN_FILE, 'utf8')) as { runId: string; N: number; own: Array<{ id: string; content: string; contentSha: string }>; foreignAfterIds: string[] };
    check('reopen: state file lists N own rows', rec.own.length === N && rec.N === N, { n: rec.own.length });
    const nowAll = await pendingAll();
    const byId = new Map(nowAll.map(n => [n.id, n]));
    const ownIds = new Set(rec.own.map(o => o.id));
    check('reopen: every own id is still pending after the process was replaced', rec.own.every(o => byId.has(o.id)), { present: rec.own.filter(o => byId.has(o.id)).length, N });
    check('reopen: own contents identical (hash) and reason persisted', rec.own.every(o => { const n = byId.get(o.id); return !!n && sha(n.content) === o.contentSha && n.content === o.content && n.embeddingPending?.reason === REASON; }));
    let direct = true;
    for (const o of rec.own) { const s: any = await lancedbService.getNodeById(o.id); if (!s || s.content !== o.content) direct = false; }
    check('reopen: every own row read by id from the store', direct);
    const foreignNow = nowAll.filter(n => !ownIds.has(n.id));
    const prev = new Set(rec.foreignAfterIds); const nowIds = new Set(foreignNow.map(n => n.id));
    info('foreign pending rows now (not part of own N; recorded, not asserted)', { total: nowAll.length, own: rec.own.length, foreign: foreignNow.length, foreignFromWriteProcessMissingNow: [...prev].filter(x => !nowIds.has(x)).length, foreignNewSinceWriteProcess: [...nowIds].filter(x => !prev.has(x)).length });
    const searches: any[] = [];
    for (const o of rec.own) searches.push(await searchOwn(o.content, 's6-' + rec.runId));
    check('reopen: lexical search finds every own row, mode lexical-only with reason', searches.every(s => s.found && s.mode === 'lexical-only' && s.reason === REASON), searches);

    // Recovery attempts with the provider unavailable. Default runners only (no injected function).
    const ledgerB = quotaLedger.status('gemini', MODEL).used; const incB = memIncidents();
    const pass = await continuum.maybeRunEmbeddingBackfill();
    check('reopen: scheduled backfill declines before reserving quota', pass.ran === false && String(pass.reason).includes(REASON), pass);
    const pendBefore = await pendingAll();
    const canon = (v: any): any => Array.isArray(v) ? v.map(canon) : (v && typeof v === 'object' ? Object.keys(v).sort().reduce((a: any, k) => { a[k] = canon(v[k]); return a; }, {}) : v);
    const snap = (n: any) => JSON.stringify(canon(n ?? null));   // recursive canonical form: nested fields (embeddingPending attempts/timestamps) are included
    const ownSnapBefore = new Map<string, string>(); for (const o of rec.own) { const n = pendBefore.find(x => x.id === o.id); ownSnapBefore.set(o.id, n ? snap(n) : 'ABSENT'); }
    const LIMIT = 1000;
    const bf = await continuum.backfillMemoryEmbeddings(LIMIT);
    const pendAfter = await pendingAll(); const afterById = new Map(pendAfter.map(n => [n.id, n]));
    check('reopen: direct backfill projects nothing', bf.projected === 0, bf);
    // Only legitimate concurrency is tolerated: a foreign row may be added by boot seeds between the reads. The count is bounded by both reads; own rows are asserted separately and exactly.
    const lo = Math.min(LIMIT, pendBefore.length), hi = Math.min(LIMIT, pendAfter.length);
    check('reopen: direct backfill failed count lies between the pending counts read before and after the call, and covers at least the N own rows', bf.failed >= Math.min(lo, hi) && bf.failed <= Math.max(lo, hi) && bf.failed >= N, { failed: bf.failed, lo, hi, N });
    check('reopen: every failure carries the single explicit reason and the reason counts add up to failed', JSON.stringify(bf.failureReasons) === JSON.stringify({ [REASON]: bf.failed }), { reasons: bf.failureReasons, failed: bf.failed });
    check('reopen: own rows identical field by field (full recursively serialised row, nested fields included) before and after both recovery attempts', rec.own.every(o => { const n = afterById.get(o.id); return !!n && snap(n) === ownSnapBefore.get(o.id); }), { changed: rec.own.filter(o => { const n = afterById.get(o.id); return !n || snap(n) !== ownSnapBefore.get(o.id); }).map(o => o.id) });
    const beforeIds = new Set(pendBefore.map(n => n.id));
    info('pending rows that appeared or disappeared during the backfill call (recorded, never hidden)', { appeared: pendAfter.filter(n => !beforeIds.has(n.id)).map(n => ({ id: n.id, reason: n.embeddingPending?.reason })), disappeared: pendBefore.filter(n => !afterById.has(n.id)).map(n => n.id) });
    check('reopen: after both recovery attempts every own row is still pending, content and reason unchanged', rec.own.every(o => { const n = afterById.get(o.id); return !!n && n.content === o.content && n.embeddingPending?.reason === REASON; }), { ownStillPending: rec.own.filter(o => afterById.has(o.id)).length, totalBefore: pendBefore.length, totalAfter: pendAfter.length });
    check('reopen: recovery attempts changed no quota ledger count and opened no memory incident', quotaLedger.status('gemini', MODEL).used === ledgerB && memIncidents() === incB, { ledgerB, ledgerA: quotaLedger.status('gemini', MODEL).used, incB, incA: memIncidents() });
  }

  // ---- Both phases: wait so that boot timers (3 s, 5 s, 30 s) had the chance to fire, then READ the real state. No default or generic init phrase is used to infer OFF.
  await sleep(Math.max(0, AUTONOMY_WINDOW_MS - (Date.now() - bootDoneAt)));
  const windowMs = Date.now() - bootDoneAt;
  const cfgMod: any = await import('../../../server/config/configLoader');
  const pol: any = await import('../../../services/daemon/autonomyPolicy');
  const flags: any = cfgMod.configLoader.getConfig().autonomy;
  info('autonomy config as read from the product (configLoader.getConfig().autonomy)', flags);
  check('autonomy: master and sub-flags are false in the real config read', flags && flags.enabled === false && flags.allowEvolution === false && flags.enableNarrative === false && flags.enableIntrospection === false, flags);
  const tasks = Object.keys(pol.PROACTIVE_TASK_FLAGS);
  const allowed: Record<string, boolean> = {}; for (const t of tasks) allowed[t] = pol.isTaskAllowedByAutonomy(t, flags);
  check('autonomy: policy allows none of the proactive tasks under that config', tasks.length > 0 && tasks.every(t => allowed[t] === false), allowed);
  const dreamerMod: any = await import('../../../services/dreamerService');
  const schedMod: any = await import('../../../services/schedulerService');
  const dreamInterval = (dreamerMod.dreamer as any)?.dreamInterval; const schedInterval = (schedMod.schedulerService as any)?.checkInterval;
  const rootsOpen = (await import('../../../services/lifecycle/desktopWork') as any).desktopRootsOpen?.();
  // Handles are INFO only: a null handle can also come from desktopRootsOpen()==false or PowerManager, so it is not proof of the autonomy gate.
  info('interval handles (INFO, not proof of the autonomy gate)', { dreamInterval: dreamInterval === undefined ? 'MISSING' : dreamInterval === null ? null : 'SET', checkInterval: schedInterval === undefined ? 'MISSING' : schedInterval === null ? null : 'SET', desktopRootsOpen: rootsOpen });
  const has = (s: string) => captured.filter(l => l.includes(s));
  // POSITIVE evidence of the right gate: the loader branch that says "NOT started" because of the autonomy ceiling must have executed, and the fail-closed "unreadable" branches must not have.
  const dreamNot = has('Dreaming loop NOT started: autonomy.enabled=false'); const evoNot = has('Self-evolution loops NOT started: autonomy ceiling'); const schedNot = has('Scheduler not started: scheduler/autonomy ceiling disabled');
  const unreadable = captured.filter(l => /autonomy config unreadable \(fail-closed\)/.test(l));
  check('autonomy: loader executed the dreamer branch "NOT started: autonomy.enabled=false" (positive line seen)', dreamNot.length >= 1, { seen: dreamNot.length });
  check('autonomy: loader executed the self-evolution branch "NOT started: autonomy ceiling" (positive line seen)', evoNot.length >= 1, { seen: evoNot.length });
  check('autonomy: no "autonomy config unreadable (fail-closed)" branch was taken (that would be a read failure, not the OFF gate)', unreadable.length === 0, unreadable);
  const sched: any = schedMod.schedulerService; const sc: any = cfgMod.configLoader.getConfig();
  info('scheduler config as read', { schedulerEnabled: sc.scheduler?.enabled, autonomyEnabled: sc.autonomy?.enabled });
  check('autonomy: scheduler gate read directly: executionAllowed() === false, caused by config scheduler.enabled/autonomy.enabled not both true (not by an unrelated early return)', typeof sched.executionAllowed === 'function' && sched.executionAllowed() === false && !(sc.scheduler?.enabled === true && sc.autonomy?.enabled === true), { executionAllowedIsFunction: typeof sched.executionAllowed, result: typeof sched.executionAllowed === 'function' ? sched.executionAllowed() : 'MISSING' });
  info('scheduler "not started" loader line (can also be produced when desktopRootsOpen() is false; hence the direct gate read above)', { seen: schedNot.length });
  const started = ['Scheduled analysis every', 'Scheduled evolution every', 'Autonomous Scheduler Started', 'Autonomous Scheduler online', 'Running initial self-evolution analysis', 'Learning Loop scheduled', 'Tool Evolution scheduled'];
  const startedHits = started.filter(s => has(s).length > 0);
  check(`autonomy: none of the ${started.length} loop-start lines that exist in the code appeared in a ${Math.round(windowMs / 1000)} s window after boot`, startedHits.length === 0, { startedHits, windowMs });
  info('heartbeat (armed unconditionally by startHeartbeat; each tick re-reads autonomy: see REVISION, not asserted here)', { startedLine: has('Autonomous Heartbeat Started').length });
  info('active resources', (process as any).getActiveResourcesInfo?.().reduce((a: Record<string, number>, k: string) => { a[k] = (a[k] || 0) + 1; return a; }, {}) ?? 'unavailable');

  // ---- Local model: separate "blocked call" from real "initialisation/load". Every route-call line is printed in full.
  const loadRe = /LOCAL_EMBED|xenova|MiniLM|Initializing .*Transformer/i;
  const routeRe = /Using Local Embedding Fallback|Falling back to Local Embedding|Permanently switching to Local Embedding/i;
  const loadLines = captured.filter(l => loadRe.test(l)); const routeLines = captured.filter(l => routeRe.test(l));
  for (const l of routeLines) console.log('S6-ROUTE-CALL-LINE ' + l);
  info('local-embedding route-call lines (call reached the blocked route; not a load)', { count: routeLines.length });
  check('local model: no initialisation/load line', loadLines.length === 0, loadLines);
  check('local model: never initialised (initPromise null, not ready, no extractor), provider client absent', local.initPromise === null && local.isReady === false && local.extractor === null && gem.getGeminiClient() === null, { initPromise: local.initPromise === null, isReady: local.isReady, extractor: local.extractor === null, client: gem.getGeminiClient() === null });
  info('embedding path (process counters, not durable state)', continuum.getEmbeddingPathStatus());
  check('process: no unhandled rejection or exception recorded', unhandled.length === 0, unhandled);

  const failed = verdicts.filter(v => !v.ok).map(v => v.check);
  console.log('S6-RESULT ' + JSON.stringify({ phase: PHASE, verdict: failed.length === 0 ? 'PASS' : 'FAIL', checks: verdicts.length, failed }));
  process.exit(failed.length === 0 ? 0 : 1);
}
main().catch((e: any) => { console.log('S6-FAIL main threw: ' + String(e?.stack ?? e).slice(0, 600)); console.log('S6-RESULT ' + JSON.stringify({ phase: PHASE, verdict: 'FAIL', checks: verdicts.length, failed: ['main threw'] })); process.exit(1); });
