// REAL code path (divergent pending rows, providers off: receipt and observability). Own temporary cwd (continuum snapshot, quota ledger, data/), own Lance dir, own SQLite (per-worker setup file, plus the temp cwd).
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

describe('divergent pending rows with the provider off', () => {
    it('reports divergent rows in the receipt and as an incident even though the provider is off, reserves no quota, modifies nothing', { retry: 0, timeout: 60000 }, async () => {
        expect(fs.realpathSync(process.cwd())).toBe(fs.realpathSync(OWN_TMP));
        for (const k of ['GEMINI_API_KEY', 'API_KEY', 'GEMINI_API_KEY_2', 'GROQ_API_KEY']) expect(process.env[k]).toBeUndefined();
        await import('../../services/geminiService');
        const port = await import('../../services/embeddingResolverPort');
        expect(port.probeEmbeddingProvider()).toEqual({ ready: false, reason: 'EXTERNAL_PROVIDERS_DISABLED' });
        const { continuum } = await import('../../services/continuumMemory');
        const { lancedbService } = await import('../../services/lancedbService');
        const { quotaLedger } = await import('../../services/quotaLedger');
        const { MemoryTier } = await import('../../types');
        const MODEL = 'gemini-embedding-001';
        const attemptsBefore = quotaLedger.status('gemini', MODEL).used;
        const id = 'divergente-' + Date.now();
        // Real stored row, then a real LanceDB update of its canonical column through another connection; the product's own handle-refresh (the one it uses for stale handles) makes it visible.
        const lance: any = await import('@lancedb/lancedb');
        await lancedbService.store({ id, content: 'c-' + id, originalContent: 'c-' + id, timestamp: Date.now(), tier: MemoryTier.DEEP, importance: 0.5, tags: [], accessCount: 0, lastAccess: Date.now(), ownerId: 'alice' });
        const t = await (await lance.connect(process.env.SILHOUETTE_LANCEDB_PATH!)).openTable('memory_records_v2');
        await t.update({ where: `id = '${id}'`, values: { content: 'columna-cambiada-' + id } });
        await (lancedbService as any).reopenTable('memory_records_v2');
        const checked = await lancedbService.pendingEmbeddingsChecked(50);
        expect(checked.divergent.map((d: any) => d.id)).toContain(id);
        expect(checked.nodes.map((n: any) => n.id)).not.toContain(id);
        const { incidentRegistry } = await import('../../services/incidentRegistry');
        const res = await continuum.maybeRunEmbeddingBackfill();
        expect(res.ran).toBe(false);
        expect(res.reason).toContain('EXTERNAL_PROVIDERS_DISABLED');
        expect(res.reason).toContain('divergent');            // the receipt names the divergent rows even though the provider is off
        expect(quotaLedger.status('gemini', MODEL).used).toBe(attemptsBefore);   // no quota reserved, no provider attempt
        expect(incidentRegistry.getOpenIncidents().some((i: any) => i.source === 'continuum-embeddings-divergent')).toBe(true);
        expect(await lancedbService.countPendingEmbeddings()).toBeGreaterThanOrEqual(1);   // the row is still there, still pending
    });
});
