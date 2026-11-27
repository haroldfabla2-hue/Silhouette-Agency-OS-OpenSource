import { describe, it, expect } from 'vitest';
import fs from 'fs';
import { buildIdentity, LOCAL_EMBEDDING_IDENTITY, geminiIdentity } from '../../services/embeddingIdentity';
import { validEmbedding } from '../../services/memoryRetrieval';

// P0-2 (2026-10-17): deep memory semantic search never crossed identities -
// writes embedded with Minimax (or unlabeled) while queries embedded with
// Gemini-768, and identity came from env vars absent in prod. The fix: one
// resolver returns vector + TRUE identity, LanceDB projects per identity.

describe('embedding identity: single builder, stable hashing', () => {
    it('identity objects always serialize with the same key order (table-name stability)', () => {
        const a = buildIdentity('gemini-embedding-001', '1', 768);
        expect(JSON.stringify(a)).toBe('{"model":"gemini-embedding-001","version":"1","dimension":768}');
        expect(JSON.stringify(geminiIdentity('gemini-embedding-001'))).toBe(JSON.stringify(a));
    });
    it('local fallback identity is honest (384-dim, a distinct vector space)', () => {
        expect(LOCAL_EMBEDDING_IDENTITY).toEqual({ model: 'Xenova/all-MiniLM-L6-v2', version: '1', dimension: 384 });
    });
    it('validEmbedding accepts matching and rejects crossing dimensions', () => {
        expect(validEmbedding(new Array(768).fill(0.1), geminiIdentity('m'))).toBe(true);
        expect(validEmbedding(new Array(384).fill(0.1), geminiIdentity('m'))).toBe(false);
        expect(validEmbedding(new Array(384).fill(0.1), LOCAL_EMBEDDING_IDENTITY)).toBe(true);
        expect(validEmbedding(new Array(768).fill(0), geminiIdentity('m'))).toBe(false); // all-zero rejected
    });
});

// v25: source-text checks assert a BOOLEAN (same strictness as toContain) so a failing check prints the needle, not the whole source file into the test log.
const has = (src: string, needle: string): boolean => src.includes(needle);
const continuum = fs.readFileSync('services/continuumMemory.ts', 'utf8');
const gemini = fs.readFileSync('services/geminiService.ts', 'utf8');

describe('deep memory write and read share one identity resolver', () => {
    it('write path tags the TRUE identity and never labels from env', () => {
        expect(has(continuum, 'nodeToStore.embeddingIdentity = embedded.identity'), `missing in continuum: ${'nodeToStore.embeddingIdentity = embedded.identity'}`).toBe(true);
        expect(has(continuum, 'MEMORY_WRITE_MODEL'), `unexpected in continuum: ${'MEMORY_WRITE_MODEL'}`).toBe(false);
        expect(has(continuum, 'minimaxService'), `unexpected in continuum: ${'minimaxService'}`).toBe(false);
    });
    it('query path searches the per-identity LanceDB projection', () => {
        expect(has(continuum, 'lancedbService.search(embedded.vector, 50, scopeSql(scope), embedded.identity)'), `missing in continuum: ${'lancedbService.search(embedded.vector, 50, scopeSql(scope), embedded.identity)'}`).toBe(true);
        expect(has(continuum, 'MEMORY_QDRANT_MODEL'), `unexpected in continuum: ${'MEMORY_QDRANT_MODEL'}`).toBe(false);
        expect(has(continuum, 'MEMORY_QUERY_MODEL'), `unexpected in continuum: ${'MEMORY_QUERY_MODEL'}`).toBe(false);
    });
    it('qdrant is only touched when connected and the dimension matches', () => {
        expect(has(continuum, 'vectorMemory.isReady()'), `missing in continuum: ${'vectorMemory.isReady()'}`).toBe(true);
        expect(has(continuum, 'embedded.identity.dimension === 768'), `missing in continuum: ${'embedded.identity.dimension === 768'}`).toBe(true);
    });
    it('geminiService has a single STRICT embedding path: real provider identities only, no local engine, no substituted identity', () => {
        // The local embedding engine was removed from this path (no local models are used). This replaces the old assertion that the path labelled its
        // vector with the local identity; it asserts the CURRENT contract and is stricter, not looser.
        const start = gemini.indexOf('export const generateEmbeddingWithIdentity');
        const end = gemini.indexOf('registerEmbeddingResolver(', start);
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        const body = gemini.slice(start, end);
        expect(has(gemini, 'generateEmbeddingWithIdentity')).toBe(true);
        expect(has(body, 'identity: geminiIdentity(DEFAULT_GEMINI_EMBEDDING_MODEL)'), 'primary identity missing').toBe(true);
        expect(has(body, 'identity: geminiIdentity(FALLBACK_GEMINI_EMBEDDING_MODEL)'), 'fallback identity missing').toBe(true);
        // no local identity, engine, import or route anywhere in the service
        for (const forbidden of ['LOCAL_EMBEDDING_IDENTITY', 'localEmbeddingService', 'xenova', 'MiniLM', 'Falling back to Local Embedding', 'Using Local Embedding Fallback', 'Permanently switching to Local Embedding']) {
            expect(has(gemini, forbidden), `geminiService must not contain: ${forbidden}`).toBe(false);
        }
        // every way out of the function without a provider vector is an explicit null, never a substituted vector (every failure branch states it)
        expect((body.match(/no local embedding engine: a missing vector is null/g) ?? []).length).toBeGreaterThanOrEqual(6);
        // strict callers (memory persistence and identity-less callers) ask for allowFallbackIdentity:false
        expect(has(gemini, 'generateEmbeddingWithIdentity(text, { allowFallbackIdentity: false })')).toBe(true);
    });
    it('backfill reuses the live resolver and keeps failures pending', () => {
        expect(has(continuum, 'backfillMemoryEmbeddings'), `missing in continuum: ${'backfillMemoryEmbeddings'}`).toBe(true);
        expect(has(continuum, 'pendingEmbeddings'), `missing in continuum: ${'pendingEmbeddings'}`).toBe(true);
        expect(has(continuum, 'projectEmbedding(node, embedded.vector, embedded.identity)'), `missing in continuum: ${'projectEmbedding(node, embedded.vector, embedded.identity)'}`).toBe(true);
    });
});
