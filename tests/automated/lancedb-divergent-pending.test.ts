// Real temp LanceDB, NO vectors, NO provider, no network. Canonical rows come from the real store path (pending). A divergent legacy-shaped row is made by a real
// LanceDB update of the canonical `content` column of a real stored row (json_data keeps the old content). The projection-table fixture below has an id column only
// (no vector), written with the same runtime module the product loads; it only gives the delete path something to OBSERVE.
// Proves: divergent rows are returned separately, never as embeddable, and left unchanged; healthy rows behind a block of divergent rows are still reached (exclusion by id);
// a scan that cannot finish says `truncated`; delete removes the canonical row, does NOT delete projection rows, and makes the remaining ones observable.
// NOT covered: a real vector, a real projection table, a second process, the effect on vector recall.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const node = (id: string, ownerId?: string): any => ({ id, content: `c-${id}`, originalContent: `c-${id}`, timestamp: Date.now(), tier: 'DEEP', importance: 0.5, tags: [], accessCount: 0, lastAccess: Date.now(), ...(ownerId ? { ownerId } : {}) });

async function setup(name: string) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), name));
    const dir = path.join(tmp, 'lance');
    const { LanceDbService } = await import('../../services/lancedbService');
    const db: any = new LanceDbService(dir);
    const lance: any = await import('@lancedb/lancedb');
    const reopen = () => new LanceDbService(dir) as any;   // a NEW service instance (fresh handles) like a restarted process: the external update below is not visible to an already-open handle
    return { db, dir, lance, reopen };
}
async function diverge(lance: any, dir: string, id: string) {
    const conn = await lance.connect(dir);
    const t = await conn.openTable('memory_records_v2');
    await t.update({ where: `id = '${id}'`, values: { content: 'changed-column-' + id } });
}

describe('divergent pending rows (real LanceDB, no vectors)', () => {
    it('returns divergent separately and leaves every row unchanged', { retry: 0, timeout: 60000 }, async () => {
        const { db: db0, dir, lance, reopen } = await setup('div-basic-'); let db = db0;
        for (const id of ['h1', 'h2', 'd1']) await db.store(node(id, 'alice'));
        await diverge(lance, dir, 'd1'); db = reopen();
        const before = await db.pendingEmbeddings(100);
        const r = await db.pendingEmbeddingsChecked(10);
        expect(r.nodes.map((n: any) => n.id).sort()).toEqual(['h1', 'h2']);
        expect(r.divergent.map((d: any) => d.id)).toEqual(['d1']);
        expect(r.divergent[0].fields).toContain('content');
        expect(r.truncated).toBe(false);
        const after = await db.pendingEmbeddings(100);
        expect(after.length).toBe(before.length);   // still 3 pending: nothing rewritten or deleted
        expect(await db.countPendingEmbeddings()).toBe(3);
    });
    it('reaches healthy rows behind a block of divergent rows larger than the window', { retry: 0, timeout: 90000 }, async () => {
        const { db: db0, dir, lance, reopen } = await setup('div-starve-'); let db = db0;
        for (let i = 0; i < 22; i++) await db.store(node('x' + i, 'alice'));
        for (let i = 0; i < 22; i++) await diverge(lance, dir, 'x' + i);   // the update rewrites those rows: they now sit in newer fragments
        db = reopen();
        await db.store(node('x22', 'alice')); await db.store(node('x23', 'alice'));   // 2 healthy rows stored AFTER the divergent block; limit 2 => window of 8
        const r = await db.pendingEmbeddingsChecked(2);
        expect(r.nodes.map((n: any) => n.id).sort()).toEqual(['x22', 'x23']);
        expect(r.divergent.length).toBeGreaterThan(0);
        expect(await db.countPendingEmbeddings()).toBe(24);
    });
    it('says truncated when the bounded scan cannot reach a healthy row', { retry: 0, timeout: 120000 }, async () => {
        const { db: db0, dir, lance, reopen } = await setup('div-trunc-'); let db = db0;
        for (let i = 0; i < 40; i++) await db.store(node('y' + i, 'alice'));
        for (let i = 0; i < 40; i++) await diverge(lance, dir, 'y' + i); db = reopen();   // all divergent
        const r = await db.pendingEmbeddingsChecked(1);
        expect(r.nodes.length).toBe(0);
        expect(r.truncated).toBe(true);
        expect(r.divergent.length).toBeGreaterThan(0);
        expect(await db.countPendingEmbeddings()).toBe(40);
    });
    it('delete removes the canonical row, does not delete projection rows, and makes them observable', { retry: 0, timeout: 60000 }, async () => {
        const { db, dir, lance } = await setup('div-del-');
        await db.store(node('k1', 'alice')); await db.store(node('k2', 'alice'));
        const conn = await lance.connect(dir);
        await conn.createTable('memory_vectors_fixture', [{ id: 'k1', note: 'fixture-no-vector' }, { id: 'k2', note: 'fixture-no-vector' }]);
        expect(await db.deleteNode('k1')).toBe(true);
        expect(await db.countPendingEmbeddings()).toBe(1);   // k2 survives
        const vt = await (await lance.connect(dir)).openTable('memory_vectors_fixture');
        expect(await vt.countRows()).toBe(2);   // nothing deleted from the projection table (including k2's valid projection)
        expect(db.orphanProjectionObservations.length).toBe(1);
        expect(db.orphanProjectionObservations[0]).toMatchObject({ id: 'k1', tables: ['memory_vectors_fixture'], unknownTables: [] });
        expect(await db.deleteNode('nope')).toBe(true);
        expect(db.orphanProjectionObservations.length).toBe(1);   // no observation when nothing remains for that id
    });
});
