// Exact-id coverage on a real temp LanceDB with NO vectors anywhere: canonical rows come from the real store path (pending), the legacy
// 'memory' table is an ids/json fixture (no vector column) written with the SAME runtime module the product loads ('@lancedb/lancedb').
// Proves: cold = unknown; pending and unprojected by id per owner scope; legacy-only rows flagged ONLY inside the caller's scope.
// NOT covered (needs a vector, so no real route without a provider): orphan projection ids, READY under another identity.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const node = (id: string, ownerId?: string): any => ({ id, content: `c-${id}`, originalContent: `c-${id}`, timestamp: Date.now(), tier: 'DEEP', importance: 0.5, tags: [], accessCount: 0, lastAccess: Date.now(), ...(ownerId ? { ownerId } : {}) });

describe('lancedb coverage by id (no vectors)', () => {
    it('cold cache is unknown; counts by id per owner scope; legacy-only rows flagged only in scope', { retry: 0, timeout: 60000 }, async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-ids-'));
        const dir = path.join(tmp, 'lance');
        const lance: any = await import('@lancedb/lancedb');
        const conn = await lance.connect(dir);
        await conn.createTable('memory', [
            { id: 'legacy-carol', json_data: JSON.stringify(node('legacy-carol', 'carol')) },   // fixture: ids/json only, another owner's legacy-only row
        ]);
        const { LanceDbService } = await import('../../services/lancedbService');
        const db = new LanceDbService(dir);
        await db.store(node('a1', 'alice')); await db.store(node('a2', 'alice')); await db.store(node('b1', 'bob'));   // real pending canonical rows
        const identity = { model: 'id-key-only', version: '1', dimension: 3 };   // names a projection table that does not exist; no vector involved

        expect(db.coverageSnapshot(identity, { ownerId: 'alice' })).toBeNull();   // cold = unknown
        expect(db.coverageSnapshot(null, { ownerId: 'bob' })).toBeNull();
        await db.whenCoverageIdle();
        const alice = db.coverageSnapshot(identity, { ownerId: 'alice' });
        expect(alice).toMatchObject({ pending: 2, unprojected: 2, legacyUnprojectable: false });   // carol's legacy-only row gives alice NO signal
        expect(alice!.ageMs).toBeGreaterThanOrEqual(0);
        expect(alice!.ageMs).toBeLessThan(60_000);
        expect(db.coverageSnapshot(null, { ownerId: 'bob' })).toMatchObject({ pending: 1, unprojected: null, legacyUnprojectable: null });
        const carol = (db.coverageSnapshot(identity, { ownerId: 'carol' }), await db.whenCoverageIdle(), db.coverageSnapshot(identity, { ownerId: 'carol' }));
        expect(carol).toMatchObject({ pending: 0, unprojected: 0, legacyUnprojectable: true });   // her own legacy-only row is flagged for her
    });
});
