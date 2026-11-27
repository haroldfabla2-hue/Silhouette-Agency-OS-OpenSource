// ALGORITHMIC REGRESSION of the read-side survivor selection (collectSurvivors). This is a decision test with injected candidate ids: it is NOT product validation,
// proves nothing about ANN, real vectors, recall or semantic order. Real LanceDB hydration and filters are not exercised here.
import { describe, it, expect } from 'vitest';
import { collectSurvivors, searchCandidateCapFor } from '../../services/embeddingStatePolicy';

const ids = (n: number, p = 'i') => Array.from({ length: n }, (_, k) => `${p}${k}`);
const keepFn = (drop: Set<string>, calls: string[][]) => async (batch: string[]) => { calls.push(batch); return batch.filter(i => !drop.has(i)).map(id => ({ id })); };

describe('collectSurvivors', () => {
    it('no losses: one batch of exactly `limit`, order kept', async () => {
        const calls: string[][] = [];
        const r = await collectSurvivors(ids(50), 5, keepFn(new Set(), calls));
        expect(calls).toEqual([ids(50).slice(0, 5)]);
        expect(r.out.map(x => x.id)).toEqual(ids(50).slice(0, 5));
        expect(r.exhausted).toBe(false); expect(r.dropped).toBe(0);
    });
    it('losses: later batches only ask for the MISSING count, ranking order kept', async () => {
        const calls: string[][] = [];
        const r = await collectSurvivors(ids(20), 5, keepFn(new Set(['i1', 'i2', 'i3']), calls));
        expect(calls.map(c => c.length)).toEqual([5, 3]);
        expect(r.out.map(x => x.id)).toEqual(['i0', 'i4', 'i5', 'i6', 'i7']);
        expect(r.dropped).toBe(3); expect(r.exhausted).toBe(false);
    });
    it('never exceeds limit and skips duplicate candidate ids', async () => {
        const calls: string[][] = [];
        const r = await collectSurvivors(['a', 'a', 'b', 'b', 'c', 'd'], 3, keepFn(new Set(), calls));
        expect(r.out.map(x => x.id)).toEqual(['a', 'b', 'c']);
        expect(calls.flat()).toEqual(['a', 'b', 'c']);
    });
    it('exhausted: candidates run out first, survivors returned, flagged', async () => {
        const calls: string[][] = [];
        const r = await collectSurvivors(ids(6), 5, keepFn(new Set(['i0', 'i1', 'i2', 'i3', 'i4']), calls));
        expect(r.out.map(x => x.id)).toEqual(['i5']);
        expect(r.exhausted).toBe(true); expect(r.dropped).toBe(5);
    });
    it('fewer candidates than limit with no losses is exhausted but dropped 0 (no warning case)', async () => {
        const r = await collectSurvivors(ids(2), 5, keepFn(new Set(), []));
        expect(r.out).toHaveLength(2); expect(r.exhausted).toBe(true); expect(r.dropped).toBe(0);
    });
    it('invalid limit returns empty without calling the fetcher', async () => {
        for (const bad of [0, -1, NaN, Infinity]) {
            const calls: string[][] = [];
            const r = await collectSurvivors(ids(5), bad as number, keepFn(new Set(), calls));
            expect(r.out).toEqual([]); expect(calls).toEqual([]);
        }
    });
    it('a fetcher failure propagates (never hidden)', async () => {
        await expect(collectSurvivors(ids(5), 3, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    });
    it('candidate cap: never below limit, 4x limit between 200 and 1000, hard ceiling 1000 unless limit is larger', () => {
        expect(searchCandidateCapFor(10)).toBe(200);
        expect(searchCandidateCapFor(50)).toBe(200);
        expect(searchCandidateCapFor(100)).toBe(400);
        expect(searchCandidateCapFor(400)).toBe(1000);
        expect(searchCandidateCapFor(5000)).toBe(5000);
    });
});
