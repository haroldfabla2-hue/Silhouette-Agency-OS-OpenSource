// REAL code path. Own temporary cwd (continuum snapshot, quota ledger, data/), own Lance dir, own SQLite (per-worker setup file, plus the temp cwd).
// State under test: the embedding provider is UNAVAILABLE (providers-off). Proves what the product preserves and reports when no vector can be produced.
// Proves NOTHING about semantic search or the provider. No doubles, no injected functions, no vectors.
import fs from 'fs';
import os from 'os';
import path from 'path';
const OWN_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'unavail-providers-off-'));
const ORIGINAL_CWD = process.cwd();
process.env.SILHOUETTE_MIGRATIONS_DIR = path.join(ORIGINAL_CWD, 'db', 'migrations', 'sqlite');   // the product's real, hash-verified migration assets (read-only); the default path is cwd-relative and cwd is the temp dir
process.chdir(OWN_TMP);                                                // before ANY product import: snapshot/ledger paths derive from cwd
process.env.SILHOUETTE_LANCEDB_PATH = path.join(OWN_TMP, 'lance');
process.env.SILHOUETTE_PROVIDERS = 'off';
process.env.SILHOUETTE_INFERENCE_MODE = 'cloud-only';              // local models must be REFUSED before any load attempt, not detected afterwards (default 'mixed' would allow the attempt)
console.log('[TEST] SILHOUETTE_INFERENCE_MODE=' + process.env.SILHOUETTE_INFERENCE_MODE);
for (const k of ['GEMINI_API_KEY', 'API_KEY', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3', 'GEMINI_API_KEY_4', 'GEMINI_API_KEY_5', 'GROQ_API_KEY']) delete process.env[k];
import { describe, it, expect, afterAll, vi } from 'vitest';

afterAll(async () => {
    const mod: any = await import('../../services/dreamerService');
    for (let i = 0; i < 100 && !mod.dreamer; i++) await new Promise(r => setTimeout(r, 50));
    mod.dreamer?.stopDreamingLoop();
    const { redisClient } = await import('../../services/redisClient');
    await redisClient.disconnect();
    process.chdir(ORIGINAL_CWD);
});

describe('embedding unavailable (providers-off)', () => {
    // retry: 0 overrides vitest.config retry:1 so a failure is never hidden by a second attempt.
    it('keeps the row pending with a persisted reason, says so per call, reserves no quota, makes no provider attempt', { retry: 0, timeout: 60000 }, async () => {
        // Guards: everything the product writes lands in the temp dir; no credentials present.
        expect(fs.realpathSync(process.cwd())).toBe(fs.realpathSync(OWN_TMP));
        expect(process.env.SILHOUETTE_LANCEDB_PATH!.startsWith(OWN_TMP)).toBe(true);
        for (const k of ['GEMINI_API_KEY', 'API_KEY', 'GEMINI_API_KEY_2', 'GROQ_API_KEY']) expect(process.env[k]).toBeUndefined();

        // Real registration confirmed BEFORE store: real provider module loaded, port registered, provider reports not-ready for the expected reason.
        await import('../../services/geminiService');
        const port = await import('../../services/embeddingResolverPort');
        expect(port.embeddingResolverRegistered()).toBe(true);
        expect(port.probeEmbeddingProvider()).toEqual({ ready: false, reason: 'EXTERNAL_PROVIDERS_DISABLED' });

        const { continuum } = await import('../../services/continuumMemory');
        const { lancedbService } = await import('../../services/lancedbService');
        const { QuotaLedger, quotaLedger } = await import('../../services/quotaLedger');
        const { MemoryTier } = await import('../../types');
        const { incidentRegistry } = await import('../../services/incidentRegistry');
        // Observation (not substitution) of console output: spies call through. Absence of lines is evidence for THIS process only, not a universal proof.
        const captured: string[] = [];
        const originals = { log: console.log.bind(console), warn: console.warn.bind(console), error: console.error.bind(console), info: console.info.bind(console) };
        const spies = (['log', 'warn', 'error', 'info'] as const).map(m => vi.spyOn(console, m).mockImplementation(((...a: any[]) => { captured.push(a.map(String).join(' ')); originals[m](...a); }) as any));
        const MODEL = 'gemini-embedding-001';
        // Proof of no provider call inside the boundary: attempts are recorded in the real default ledger (temp cwd) BEFORE any provider call.
        const attemptsBefore = quotaLedger.status('gemini', MODEL).used;
        const OWNER = 'unavail-test-' + Date.now() + '-' + process.pid;   // own scope => own coverage key: it starts cold and is computed after the store, so no background search can have warmed it
        const marker = 'zafiro-unavailable-providers-off-' + Date.now();

        await continuum.store(marker, MemoryTier.DEEP, ['unavailable-test']);
        const rows = (await lancedbService.pendingEmbeddings(1000)).filter(n => n.content === marker);
        expect(rows).toHaveLength(1);                                   // data kept, still pending
        expect(rows[0].embeddingPending?.reason).toBe('EXTERNAL_PROVIDERS_DISABLED');          // reason persisted WITH the row
        const stored = await lancedbService.getNodeById(rows[0].id);
        expect(stored?.embeddingPending?.reason).toBe('EXTERNAL_PROVIDERS_DISABLED');          // and re-read from disk (still pending, so the marker is meaningful)

        // Cold cache: coverage is UNKNOWN (null), never 0. A background computation then settles; a bounded loop waits for it
        // (other writers, e.g. the identity seed, may keep the system busy; a null is never read as a product failure, only a missing snapshot after N tries is).
        const cold = await continuum.searchWithStatus(marker, { ownerId: OWNER });
        expect(cold.status.mode).toBe('lexical-only');                  // never 'semantic'
        expect(cold.status.reason).toBe('EXTERNAL_PROVIDERS_DISABLED');
        expect(cold.status.pendingRows).toBeNull();                      // own scope, never computed before this call: unknown, not 0
        let warm = cold;
        for (let i = 0; i < 20 && warm.status.pendingRows === null; i++) { await lancedbService.whenCoverageIdle(); warm = await continuum.searchWithStatus(marker, { ownerId: OWNER }); }
        expect(warm.status.pendingRows, 'no coverage snapshot after 20 bounded attempts').not.toBeNull();
        expect(warm.status.mode).toBe('lexical-only');
        expect(warm.status.pendingRows!).toBeGreaterThanOrEqual(1);     // exact-id pending count in scope, as of coverageAgeMs
        expect(warm.status.coverageAgeMs).toBeGreaterThanOrEqual(0);
        expect(warm.status.unprojectedUnderCurrentIdentity).toBeNull(); // no vector => identity unknown => unknown, not 0
        expect(warm.status.legacyUnprojectable).toBeNull();
        expect(warm.nodes.some(n => n.content === marker)).toBe(true);  // text match found, labelled text-only
        expect((await continuum.search(marker, { ownerId: OWNER })).map(n => n.id)).toEqual(warm.nodes.map(n => n.id)); // wrapper unchanged
        expect((await continuum.retrieveWithStatus(marker, undefined, OWNER)).status.mode).toBe('lexical-only');
        expect(continuum.getEmbeddingPathStatus().lastRetrieval?.mode).toBe('lexical-only');   // observable, side-effect-free
        expect(continuum.getEmbeddingPathStatus().searchesByMode.semantic).toBe(0);

        const ledger = new QuotaLedger(path.join(OWN_TMP, 'ledger.json'));
        const before = ledger.status('gemini', MODEL).used;
        const memIncidents = () => incidentRegistry.getOpenIncidents().filter(i => i.source === 'continuum-embeddings' || i.source === 'continuum-search').length;
        const incidentsBefore = memIncidents();
        const pass = await continuum.maybeRunEmbeddingBackfill(ledger);   // default runner, no injection
        expect(pass.ran).toBe(false);
        expect(pass.reason).toContain('EXTERNAL_PROVIDERS_DISABLED');
        expect(ledger.status('gemini', MODEL).used).toBe(before);       // no quota reserved
        expect(memIncidents()).toBe(incidentsBefore);   // memIncidents() is a COUNT (number)   // searching and backfill raise no memory incident (other sources are not asserted: unrelated background work could add them)
        expect(quotaLedger.status('gemini', MODEL).used).toBe(attemptsBefore);       // zero provider attempts in the whole test (ledger)
        // Provider and local-model load, measured separately from the ledger:
        const gem: any = await import('../../services/geminiService');
        expect(gem.getGeminiClient()).toBeNull();                     // no provider client exists, so no provider call was possible
        const local: any = (await import('../../services/localEmbeddingService')).localEmbeddingService;
        expect(local.initPromise).toBeNull();                          // init only starts from getEmbedding(): never called
        expect(local.isReady).toBe(false);
        expect(local.extractor).toBeNull();
        expect(captured.filter(l => /LOCAL_EMBED|xenova|MiniLM|Falling back to Local Embedding/i.test(l))).toEqual([]);
        spies.forEach(sp => sp.mockRestore());
    });
});
