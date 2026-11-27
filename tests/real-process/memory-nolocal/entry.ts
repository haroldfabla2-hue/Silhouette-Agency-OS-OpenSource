// S7 real-process (cloud-only, providers OFF, no keys): the embedding entry points never reach a local model, the independent containment guard
// (node --import deny-register.mjs, see run.sh) saw NO attempt to load a local-model runtime or reach a local model server, a concept synced without a
// vector is kept as an EMBEDDING_PENDING row, re-storing unchanged content does not touch the row, a content change keeps ONE row, and the agent index
// does not freeze after a pass that produced no vector. PREPARED, NOT RUN.
// MIXED MODE IS NOT USED: mixed also opens the local LLM route (ollama probes), which the user's decision (16-oct, no local models) rules out.
// What this does NOT show (not claimed): behaviour in mixed mode at runtime; any provider/key behaviour; the provider-failure branches (404, 429, cooldown,
// quota); READY preservation, projection freshness and stale-vector exclusion (they need real vectors; only the pure decision functions are tested);
// agent-index partial success (needs real vectors); Qdrant/768 paths; any other consumer.
// No doubles, no injected functions, no fabricated vectors. Synthetic agents/concepts are INPUT DATA, not substitutes for system behaviour.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const PHASE = 'nolocal';
const BOOT_DEADLINE_MS = 90_000;
const MODEL = 'gemini-embedding-001';
const REASON = 'EXTERNAL_PROVIDERS_DISABLED';
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

const captured: string[] = [];
for (const m of ['log', 'warn', 'error', 'info'] as const) {
  const orig = (console as any)[m].bind(console);
  (console as any)[m] = (...a: any[]) => { try { captured.push(a.map(x => (typeof x === 'string' ? x : (() => { try { return JSON.stringify(x); } catch { return String(x); } })())).join(' ')); } catch { /* observation must not alter behaviour */ } orig(...a); };
}
const unhandled: string[] = [];
process.on('unhandledRejection', (r: any) => { unhandled.push('rejection: ' + String(r?.stack ?? r).slice(0, 400)); console.log('S7-UNHANDLED rejection recorded'); });
process.on('uncaughtException', (e: any) => { unhandled.push('exception: ' + String(e?.stack ?? e).slice(0, 400)); console.log('S7-UNHANDLED exception recorded'); });

const verdicts: Array<{ check: string; ok: boolean }> = [];
function check(name: string, ok: boolean, detail?: unknown) {
  verdicts.push({ check: name, ok });
  let d = ''; try { d = detail === undefined ? '' : ' ' + JSON.stringify(detail); } catch { d = ' [unserializable]'; }
  console.log(`S7-CHECK ${PHASE} ${ok ? 'PASS' : 'FAIL'} ${name}${d}`);
}
function info(name: string, detail: unknown) { let d = ''; try { d = JSON.stringify(detail); } catch { d = '[unserializable]'; } console.log(`S7-INFO ${PHASE} ${name} ${d}`); }
// Recursive canonical form. Date and other non-plain objects are mapped to {} (declared limit, same as S6): content, reason and state are also compared separately.
const canon = (v: any): any => Array.isArray(v) ? v.map(canon) : (v && typeof v === 'object' ? Object.keys(v).sort().reduce((a: any, k) => { a[k] = canon(v[k]); return a; }, {}) : v);
const snap = (n: any) => JSON.stringify(canon(n ?? null));

async function main() {
  check('env: providers off AND cloud-only inference mode', process.env.SILHOUETTE_PROVIDERS === 'off' && process.env.SILHOUETTE_INFERENCE_MODE === 'cloud-only', { providers: process.env.SILHOUETTE_PROVIDERS, mode: process.env.SILHOUETTE_INFERENCE_MODE });
  const keys = ['GEMINI_API_KEY', 'API_KEY', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3', 'GEMINI_API_KEY_4', 'GEMINI_API_KEY_5', 'GROQ_API_KEY'];
  check('env: no provider keys', keys.every(k => !process.env[k]));
  check('env: no local-embedding opt-in variable is set (none exists in this build; listed to prove nothing grants it)', Object.keys(process.env).filter(k => /LOCAL_EMBED|LOCAL_INFERENCE|XENOVA/i.test(k)).length === 0, Object.keys(process.env).filter(k => /LOCAL_EMBED|LOCAL_INFERENCE|XENOVA/i.test(k)));
  check('env: state dir is the contained cwd', (process.env.SILHOUETTE_LANCEDB_PATH ?? '').startsWith(process.cwd()), { lance: process.env.SILHOUETTE_LANCEDB_PATH });

  // ---- Independent containment guard: must be ACTIVE in THIS process, proven by a refused sentinel import (distinct from the real package name).
  const markerPath = process.env.SILHOUETTE_S7_DENY_MARKER ?? '';
  check('guard: preloaded with --import deny-register.mjs and marker path set', process.execArgv.some(a => a.includes('deny-register.mjs')) && markerPath.length > 0, { execArgv: process.execArgv.map(a => path.basename(a)) });
  let probeCode: string | null = null;
  try { await import('@xenova/transformers/__s7_probe__' as string); } catch (e: any) { probeCode = e?.code ?? String(e?.message).slice(0, 60); }
  check('guard: a sentinel import of the local-model runtime namespace is refused in this process (guard active)', probeCode === 'LOCAL_MODEL_LOAD_BLOCKED', probeCode);
  const markerLines = () => (fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8').split('\n').filter(Boolean) : []);
  const nonProbe = () => markerLines().filter(l => !l.includes('__s7_probe__'));
  check('guard: the only marker line so far is our own sentinel probe', markerLines().length === 1 && nonProbe().length === 0, { markerLineCount: markerLines().length });

  const t0 = Date.now();
  const app: any = await import('../../../server/app');
  await import('../../../services/narrativeService');
  let bootSettled = false; let bootError: string | null = null;
  await Promise.race([
    Promise.resolve(app.appInitialization).then(() => { bootSettled = true; }, (e: any) => { bootError = String(e?.message ?? e).slice(0, 300); }),
    sleep(BOOT_DEADLINE_MS),
  ]);
  check('boot: initServer settled within deadline without error', bootSettled && bootError === null, { bootMs: Date.now() - t0, bootSettled, bootError });

  const { continuum } = await import('../../../services/continuumMemory');
  const { lancedbService } = await import('../../../services/lancedbService');
  const port = await import('../../../services/embeddingResolverPort');
  const { quotaLedger } = await import('../../../services/quotaLedger');
  const { incidentRegistry } = await import('../../../services/incidentRegistry');
  const gem: any = await import('../../../services/geminiService');
  const local: any = (await import('../../../services/localEmbeddingService')).localEmbeddingService;
  const { graph } = await import('../../../services/graphService');
  check('provider: resolver registered, not ready for the expected reason', port.embeddingResolverRegistered() === true && port.probeEmbeddingProvider().ready === false && port.probeEmbeddingProvider().reason === REASON, port.probeEmbeddingProvider());

  const pendingAll = async () => (await lancedbService.pendingEmbeddings(10000)) as any[];
  const memIncidents = () => incidentRegistry.getOpenIncidents().filter((i: any) => i.source === 'continuum-embeddings' || i.source === 'continuum-search').length;
  const runId = crypto.randomBytes(6).toString('hex');
  const ledgerB = quotaLedger.status('gemini', MODEL).used; const incB = memIncidents();
  const foreignBefore = (await pendingAll()).map(n => n.id);
  info('foreign pending rows before (recorded, never counted in own oracles)', { count: foreignBefore.length });

  // ---- Embedding entry points, repeated more than three times (the old latch threshold) so a latch-like state would have a chance to show.
  const text = `s7-text-${runId} texto propio de prueba`;
  const idless: any[] = [], strict: any[] = [], nonstrict: any[] = [], pings: any[] = [];
  for (let i = 0; i < 5; i++) {
    idless.push(await gem.generateEmbedding(text + i));
    strict.push(await gem.generateEmbeddingWithIdentity(text + i, { allowFallbackIdentity: false }));
    nonstrict.push(await gem.generateEmbeddingWithIdentity(text + i));
    pings.push(await gem.generateEmbedding('ping'));
  }
  check('embedding: identity-less generateEmbedding returns null (5 calls)', idless.every(v => v === null), idless.map(v => v === null));
  check('embedding: strict identity call returns null (5 calls)', strict.every(v => v === null));
  check('embedding: even the NON-strict call returns null, no substituted vector (5 calls)', nonstrict.every(v => v === null));
  check('embedding: the connection-health style ping is null, not a false "provider answered" (5 calls)', pings.every(v => v === null));
  let strictViaPort: any = 'unset'; let portErr: string | null = null;
  try { strictViaPort = await port.resolveEmbeddingStrict(text + 'port'); } catch (e: any) { portErr = String(e?.code ?? e?.message ?? e).slice(0, 80); }
  check('embedding: the memory port also returns null without throwing', strictViaPort === null && portErr === null, { strictViaPort: strictViaPort === null ? null : 'SET', portErr });

  // ---- Local engine: separate "call reached a blocked route" from "model initialised or loaded". Every route-call line is printed in full.
  const loadRe = /LOCAL_EMBED|xenova|MiniLM|Initializing .*Transformer/i;
  const routeRe = /Using Local Embedding Fallback|Falling back to Local Embedding|Permanently switching to Local Embedding/i;
  const loadLines = captured.filter(l => loadRe.test(l)); const routeLines = captured.filter(l => routeRe.test(l));
  for (const l of routeLines) console.log('S7-ROUTE-CALL-LINE ' + l);

  // ---- graph.syncConceptToVectorStore without a vector: kept, not dropped.
  const cid = `s7-concept-${runId}`;
  const concept = { id: cid, name: `Concepto s7 ${runId}`, description: 'descripcion sintetica de prueba, sin datos personales', tags: ['s7-own', runId] };
  const content1 = `${concept.name}: ${concept.description}`;
  const r1 = await graph.syncConceptToVectorStore(concept);
  const row1: any = await lancedbService.getNodeById(cid);
  check('graph: sync without a vector returns true (the concept is kept, not dropped)', r1 === true, { r1 });
  check('graph: row exists by its own id with exact content and tags', !!row1 && row1.content === content1 && ['s7-own', runId, 'concept', 'neo4j-synced'].every(t => (row1.tags || []).includes(t)), { found: !!row1, contentSha: row1 ? sha(row1.content) : null, tags: row1?.tags });
  check('graph: row is EMBEDDING_PENDING with the explicit reason and no invented identity', row1?.embeddingPending?.reason === REASON && row1?.embeddingIdentity === undefined, { pending: row1?.embeddingPending, identity: row1?.embeddingIdentity ?? null });
  const pend1 = await pendingAll();
  check('graph: its id is in the pending listing exactly once', pend1.filter(n => n.id === cid).length === 1, { count: pend1.filter(n => n.id === cid).length });
  const s1: any = await continuum.searchWithStatus(content1, {});
  check('graph: lexical search finds it, mode lexical-only with reason', s1.nodes.some((n: any) => n.id === cid) && s1.status.mode === 'lexical-only' && s1.status.reason === REASON, { found: s1.nodes.some((n: any) => n.id === cid), mode: s1.status.mode, reason: s1.status.reason });

  const snapBefore = snap(row1);
  const r2 = await graph.syncConceptToVectorStore(concept);
  const row2: any = await lancedbService.getNodeById(cid);
  check('graph: re-sync of the unchanged concept returns true and leaves the row identical (full recursive form, pending timestamp included)', r2 === true && snap(row2) === snapBefore, { r2, same: snap(row2) === snapBefore });

  const changed = { ...concept, description: 'descripcion sintetica modificada por la prueba' };
  const content2 = `${changed.name}: ${changed.description}`;
  const r3 = await graph.syncConceptToVectorStore(changed);
  const row3: any = await lancedbService.getNodeById(cid);
  const pend3 = await pendingAll();
  check('graph: changed content is kept under the SAME id: one row, new content, tags kept, still pending with reason', r3 === true && !!row3 && row3.content === content2 && ['s7-own', runId].every(t => (row3.tags || []).includes(t)) && row3.embeddingPending?.reason === REASON && pend3.filter(n => n.id === cid).length === 1, { r3, contentIsNew: row3?.content === content2, pendingCount: pend3.filter(n => n.id === cid).length });
  info('limit: a change of content while the provider is down leaves any older projection stale until backfill (no projection exists in this run, so it is NOT exercised)', {});

  // ---- lancedb layer: re-storing the SAME stored node (what janitor/recall bookkeeping do) leaves a pending row untouched; READY cases need real vectors (not claimed).
  const rowNow: any = await lancedbService.getNodeById(cid);
  const snapNow = snap(rowNow);
  await lancedbService.store(JSON.parse(JSON.stringify(rowNow)));
  const rowSame: any = await lancedbService.getNodeById(cid);
  check('lancedb: re-store of the same node keeps the pending row identical and pending (no vector involved)', snap(rowSame) === snapNow && rowSame?.embeddingPending?.reason === REASON, { same: snap(rowSame) === snapNow });

  // ---- Agent index (R1): fresh instance of the REAL class; the synthetic agents are input data. Providers off: no vector can be produced.
  const sasMod: any = await import('../../../services/semanticAgentSearch');
  const retry: any = await import('../../../services/agentIndexRetryPolicy');
  const SasCtor = Object.getPrototypeOf(sasMod.semanticAgentSearch).constructor;
  const agentsIn = [0, 1, 2].map(i => ({ id: `s7-agent-${runId}-${i}`, role: 'tester', name: `S7 agent ${i}`, category: 'TEST', tier: 'WORKER', roleType: 'SPECIALIST', capabilities: ['s7'], teamId: 's7' }));
  const idxA = new SasCtor(); const linesBeforeIdx = captured.length;
  await idxA.indexAgents(agentsIn);
  const stA = idxA.getStats(); const idxLines = captured.slice(linesBeforeIdx);
  check('agent index: a pass that produced NO vector is not marked indexed (was: frozen until restart)', stA.isIndexed === false && stA.totalAgents === 0, stA);
  check('agent index: the failed pass schedules a spaced retry (>= base delay ahead) and stops at the first missing vector', stA.failedIndexPasses === 1 && stA.nextIndexAttemptAt >= Date.now() + retry.AGENT_INDEX_RETRY_BASE_MS - 5_000 && idxLines.some(l => /3 still without vector/.test(l)), { failed: stA.failedIndexPasses, waitMs: stA.nextIndexAttemptAt - Date.now() });
  check('agent index: the pass stopped at the FIRST missing vector (no per-agent failure lines, so the description step did not throw)', !idxLines.some(l => /Failed to index agent/.test(l)), { failureLines: idxLines.filter(l => /Failed to index agent/.test(l)).length });
  const idxC = new SasCtor(); const linesBeforeC = captured.length;
  await Promise.all([idxC.indexAgents(agentsIn), idxC.indexAgents(agentsIn), idxC.indexAgents(agentsIn)]);
  const stC = idxC.getStats(); const passLines = captured.slice(linesBeforeC).filter(l => /\[SEMANTIC_SEARCH\].*Indexing 3 agents/.test(l)).length;
  check('agent index: three concurrent callers share ONE pass (single flight): one pass log line, backoff counted once', passLines === 1 && stC.failedIndexPasses === 1, { passLines, failed: stC.failedIndexPasses });
  const found = await idxA.findBestAgents('tarea sintetica s7');
  const stA2 = idxA.getStats();
  check('agent index: search with no vector returns [] and does not start another indexing pass', Array.isArray(found) && found.length === 0 && stA2.failedIndexPasses === 1, { found: found.length, failed: stA2.failedIndexPasses });
  const idxB = new SasCtor(); await idxB.indexAgents([]);
  check('agent index: an empty agent list is a valid fully indexed state with no retry pending', idxB.getStats().isIndexed === true && idxB.getStats().failedIndexPasses === 0, idxB.getStats());

  // ---- Containment guard verdict for the WHOLE process: nothing but our sentinel was attempted.
  check('guard: NO attempt to load a local-model runtime or reach a local model server in the whole process (marker has only our sentinel)', nonProbe().length === 0, nonProbe());

  // ---- After everything above: the local engine was never touched, ledger and incidents unchanged.
  const loadLines2 = captured.filter(l => loadRe.test(l)); const routeLines2 = captured.filter(l => routeRe.test(l));
  check('local model: no initialisation/load line in the whole process', loadLines2.length === 0, loadLines2);
  check('local model: zero route-call lines in the whole process (the non-strict route no longer exists; S6 listed 10 such lines before this change)', routeLines2.length === 0, { count: routeLines2.length, before: routeLines.length });
  check('local model: never initialised (initPromise null, not ready, no extractor), provider client absent', local.initPromise === null && local.isReady === false && local.extractor === null && gem.getGeminiClient() === null, { initPromise: local.initPromise === null, isReady: local.isReady, extractor: local.extractor === null, client: gem.getGeminiClient() === null });
  check('no provider attempt: quota ledger unchanged and no memory incident opened', quotaLedger.status('gemini', MODEL).used === ledgerB && memIncidents() === incB, { ledgerB, ledgerA: quotaLedger.status('gemini', MODEL).used, incB, incA: memIncidents() });
  const foreignAfter = (await pendingAll()).filter(n => n.id !== cid).map(n => n.id);
  info('foreign pending rows after (recorded only)', { before: foreignBefore.length, after: foreignAfter.length, appeared: foreignAfter.filter(x => !foreignBefore.includes(x)).length, disappeared: foreignBefore.filter(x => !foreignAfter.includes(x)).length });
  check('process: no unhandled rejection or exception recorded', unhandled.length === 0, unhandled);

  const failed = verdicts.filter(v => !v.ok).map(v => v.check);
  console.log('S7-RESULT ' + JSON.stringify({ phase: PHASE, verdict: failed.length === 0 ? 'PASS' : 'FAIL', checks: verdicts.length, failed }));
  process.exit(failed.length === 0 ? 0 : 1);
}
main().catch((e: any) => { console.log('S7-FAIL main threw: ' + String(e?.stack ?? e).slice(0, 600)); console.log('S7-RESULT ' + JSON.stringify({ phase: PHASE, verdict: 'FAIL', checks: verdicts.length, failed: ['main threw'] })); process.exit(1); });
