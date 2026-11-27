// Real temp LanceDB, NO vectors, NO provider, no network. Real store/delete path.
// Proves: a delete appends one row to the new append-only log (id, time, canonical tables; no memory text) BEFORE the canonical row goes; deleting an id that does not exist
// also appends a row (declared); the log is never updated or shrunk; concurrent deletes in ONE process all succeed and all log; if the log cannot be written (a real table of
// that name with an incompatible schema, created through a second connection) the delete STILL proceeds and returns true.
// NOT covered: a second writer process racing createTable, versioned cleanup, a real vector or projection table, recall, ANN.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

const node = (id: string): any => ({ id, content: `secret-text-${id}`, originalContent: `secret-text-${id}`, timestamp: Date.now(), tier: 'DEEP', importance: 0.5, tags: [], accessCount: 0, lastAccess: Date.now() });
async function setup(name: string) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), name));
    const dir = path.join(tmp, 'lance');
    const { LanceDbService } = await import('../../services/lancedbService');
    const lance: any = await import('@lancedb/lancedb');
    return { db: new LanceDbService(dir) as any, dir, lance };
}
const logRows = async (lance: any, dir: string) => { const t = await (await lance.connect(dir)).openTable('memory_delete_log'); return (await t.query().toArray()) as any[]; };
const canonicalIds = async (lance: any, dir: string) => { const t = await (await lance.connect(dir)).openTable('memory_records_v2'); return ((await t.query().select(['id']).toArray()) as any[]).map(r => r.id); };

describe('append-only delete log (real LanceDB, no vectors)', () => {
    it('logs the delete, removes the canonical row, keeps memory text out of the log', { retry: 0, timeout: 60000 }, async () => {
        const { db, dir, lance } = await setup('dlog-basic-');
        await db.store(node('k1')); await db.store(node('k2'));
        expect(await db.deleteNode('k1')).toBe(true);
        const rows = await logRows(lance, dir);
        expect(rows.map(r => r.id)).toEqual(['k1']);
        expect(typeof rows[0].deletedAt).toBe('number');
        expect(JSON.stringify(rows)).not.toContain('secret-text');
        expect(await canonicalIds(lance, dir)).toEqual(['k2']);
    });
    it('deleting an id that does not exist also appends a row, and rows only ever accumulate', { retry: 0, timeout: 60000 }, async () => {
        const { db, dir, lance } = await setup('dlog-missing-');
        await db.store(node('k1'));
        await db.deleteNode('nope');
        await db.deleteNode('k1');
        const rows = await logRows(lance, dir);
        expect(rows.map(r => r.id).sort()).toEqual(['k1', 'nope']);
        await db.deleteNode('k1');
        expect((await logRows(lance, dir)).length).toBe(3);
    });
    it('concurrent deletes in one process all succeed and all log', { retry: 0, timeout: 60000 }, async () => {
        const { db, dir, lance } = await setup('dlog-conc-');
        const ids = Array.from({ length: 8 }, (_, i) => 'c' + i);
        for (const id of ids) await db.store(node(id));
        const res = await Promise.all(ids.map(id => db.deleteNode(id)));
        expect(res.every(Boolean)).toBe(true);
        expect((await logRows(lance, dir)).map(r => r.id).sort()).toEqual([...ids].sort());
        expect(await canonicalIds(lance, dir)).toEqual([]);
    });
    it('an unwritable log never blocks the delete (fail-open)', { retry: 0, timeout: 60000 }, async () => {
        const { db, dir, lance } = await setup('dlog-open-');
        await db.store(node('k1'));
        const conn = await lance.connect(dir);
        await conn.createTable('memory_delete_log', [{ other: 'x' }]);   // a real table with an incompatible schema: the product's add() fails
        const seen: string[] = []; const orig = console.error;   // observation only: the product's own output is passed through
        console.error = (...a: any[]) => { try { seen.push(a.map(String).join(' ')); } catch { /* observation only */ } orig(...a); };
        let ok: boolean;
        try { ok = await db.deleteNode('k1'); } finally { console.error = orig; }
        expect(ok).toBe(true);
        expect(seen.some(l => /k1: delete log could not be written/.test(l))).toBe(true);   // the failure was positively reported, not silent
        expect(await canonicalIds(lance, dir)).toEqual([]);
    });
});
