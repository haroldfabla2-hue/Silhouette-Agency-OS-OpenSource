import type * as lancedb from '@lancedb/lancedb';
const loadLanceRuntime = () => import('@lancedb/lancedb');
import path from 'path';
import fs from 'fs';
import { createHash } from 'node:crypto';
import { MemoryNode, MemoryTier } from '../types';

// Vitest workers must not mutate the same LanceDB directory concurrently.
const DB_PATH = process.env.SILHOUETTE_LANCEDB_PATH || path.resolve(process.cwd(), 'db', process.env.VITEST_WORKER_ID
    ? `silhouette-test-worker-${process.env.VITEST_WORKER_ID}.lancedb`
    : 'silhouette.lancedb');
const DEFAULT_DIMENSIONS = 768; // Hardcoded default to match the original schema

import { validEmbedding, scopeSql, inScope, type EmbeddingIdentity, type MemoryScope } from './memoryRetrieval';
import { rankByCosine, toNumericArray, scanPageRows } from './vectorScan';
import { selectVectorEngine, probeVectorEnvironment, AnnIndex, type UsearchModule, loadUsearchNative } from './vectorEngine';
import Database from 'better-sqlite3';
import { Schema, Field, FixedSizeList, Float32, Utf8, Float64 } from 'apache-arrow';

import { nextEmbeddingState, projectionMatchesRow, canFlipReady, identityToCarryOver, scopeAllows, canServeWithoutFreshnessCheck, rowSelfConsistent, collectSurvivors, searchCandidateCapFor } from './embeddingStatePolicy';

function adjustVectorDimension(vector: number[], targetDim: number = DEFAULT_DIMENSIONS): number[] {
    if (!validEmbedding(vector, { model: 'knowledge', version: '1', dimension: targetDim })) {
        throw new Error('Invalid embedding: dimension, finite values and nonzero magnitude required');
    }
    return vector;
}


/**
 * [Ticket W7] universal_knowledge table — canonical vector dimension.
 * LEGACY_EMBEDDING.dimension is 768 (memoryRetrieval.ts); every knowledge
 * write must carry a valid embedding of this size. The table is created
 * EMPTY with an explicit Arrow schema (never inferred from a first record —
 * the old lazy path would have let an empty vector poison the schema).
 */
export const KNOWLEDGE_VECTOR_DIM = 768;

function knowledgeSchema(): Schema {
    return new Schema([
        new Field('id', new Utf8()),
        new Field('content', new Utf8()),
        new Field('category', new Utf8(), true),
        new Field('source', new Utf8(), true),
        new Field('path', new Utf8(), true),
        new Field('timestamp', new Float64(), true),
        new Field('vector', new FixedSizeList(KNOWLEDGE_VECTOR_DIM, new Field('item', new Float32()))),
    ]);
}

/** ageMs = age of the numbers (they are as of that moment). unprojected null = identity unknown. legacyUnprojectable null = not computed (identity unknown). */
/** 'written' = the projection was written AND the canonical row is READY. 'skipped' = the row is NOT READY after this call (it changed or vanished while the
 * embedding was in flight, so nothing was written, or the READY flip was refused); it stays/is PENDING for the next backfill pass. Never a success. */
export type ProjectionOutcome = 'written' | 'skipped';
export interface CoverageSnapshot { pending: number; unprojected: number | null; legacyUnprojectable: boolean | null; ageMs: number }
/** Single row -> node mapper. The pending marker is meaningful only while the row IS pending: canonical json_data is never rewritten on projection, so a READY row can still carry a stale marker. */
function rowToNode(row: any): MemoryNode {
    const node = JSON.parse(row.json_data) as MemoryNode;
    if (row.embedding_state !== undefined && row.embedding_state !== 'EMBEDDING_PENDING' && node.embeddingPending) delete node.embeddingPending;
    return node;
}
export class LanceDbService {
    private annStatus: ReturnType<typeof selectVectorEngine> | null = null;
    private annModule: UsearchModule | null = null;
    private annSqlite: any = null;
    private annIndexes = new Map<string, AnnIndex>();
    private annInitLogged = false;

    private observationConnection:Promise<lancedb.Connection>|null=null;
    private observationCache=new Map<string,{version:string;node:MemoryNode|null}>();
    private db: lancedb.Connection | null = null;
    private table: lancedb.Table | null = null; // Memory Table
    private legacyTable: lancedb.Table | null = null;
    private ftsReady = new Set<string>();
    private knowledgeTable: lancedb.Table | null = null; // Universal Knowledge Table
    private initialized = false;
    private writeQueue: Promise<void> = Promise.resolve();
    private initPromise: Promise<void> | null = null;

    constructor(private readonly databasePath = DB_PATH) {
        // Lazy initialization - called explicitly from dbLoader or on first use
    }

    /** Explicit initialization (called from dbLoader at startup) */
    private knowledgeTableEnsured = false;

    /**
     * [Ticket W7] Create universal_knowledge EMPTY with an explicit schema,
     * once, with an explicit log line. Root cause of the months-long "table
     * not ready": the only production writer was never wired (dead init) and
     * the lazy create-from-first-record path would have poisoned the schema
     * with an empty vector. Explicit and logged per Alberto's rule; creates
     * nothing if the table already exists.
     */
    public async ensureKnowledgeTable(): Promise<void> {
        if (this.knowledgeTableEnsured) return;
        if (!this.db) await this.init();
        if (!this.db) {
            console.error('[LANCEDB] ensureKnowledgeTable: db unavailable — table NOT created (explicit, no silent skip)');
            return;
        }
        try {
            const names = await this.db.tableNames();
            if (names.includes('universal_knowledge')) {
                this.knowledgeTable = await this.db.openTable('universal_knowledge');
            } else {
                this.knowledgeTable = await this.db.createEmptyTable('universal_knowledge', knowledgeSchema());
                console.log(`[LANCEDB] Created EMPTY 'universal_knowledge' table with explicit schema (vector dim ${KNOWLEDGE_VECTOR_DIM}).`);
            }
            this.knowledgeTableEnsured = true;
        } catch (e) {
            console.error('[LANCEDB] ensureKnowledgeTable failed:', e);
        }
    }

    public async ensureInitialized(): Promise<void> {
        if (this.initialized) return;
        await this.init();
    }

    private init(retries = 3, delayMs = 1000): Promise<void> {
        if (this.initialized) return Promise.resolve();
        if (!this.initPromise) {
            this.initPromise = this.initOnce(retries, delayMs).finally(() => { this.initPromise = null; });
        }
        return this.initPromise;
    }

    private async initOnce(retries = 3, delayMs = 1000) {
        if (this.initialized) return;

        let attempt = 0;
        while (attempt < retries) {
            try {
                if (attempt > 0) {
                    console.log(`[LANCEDB] 🔄 Retry attempt ${attempt + 1}/${retries}...`);
                    await new Promise(r => setTimeout(r, delayMs * Math.pow(2, attempt - 1)));
                } else {
                    console.log(`[LANCEDB] Connecting to: ${DB_PATH}`);
                }

                fs.mkdirSync(path.dirname(this.databasePath), { recursive: true });
                this.db = await (await loadLanceRuntime()).connect(this.databasePath);
                const tableNames = await this.db.tableNames();

                // 1. Memory Table
                if (tableNames.includes('memory')) {
                    this.legacyTable = await this.db.openTable('memory');
                } else {
                    console.log("[LANCEDB] Table 'memory' not found. It will be created on first insert.");
                }

                // 2. Universal Knowledge Table
                if (tableNames.includes('universal_knowledge')) {
                    this.knowledgeTable = await this.db.openTable('universal_knowledge');
                } else {
                    console.log("[LANCEDB] Table 'universal_knowledge' not found. Will be created on ingest.");
                }

                if (tableNames.includes('memory_records_v2')) this.table = await this.db.openTable('memory_records_v2');
                this.initialized = true;
                this.startOptimizeLoop();
                console.log("[LANCEDB] Connected.");
                return;

            } catch (e: any) {
                console.error(`[LANCEDB] Initialization Failed (Attempt ${attempt + 1}/${retries}):`, e.message);
                attempt++;
            }
        }

        // Exhausted retries
        console.error("[LANCEDB] 🚨 FATAL: LanceDB connection completely failed after retries.");
        try {
            const { systemBus } = await import('./systemBus');
            systemBus.emit('PROTOCOL_SYSTEM_ALERT' as any, {
                component: 'LanceDB',
                error: 'Connection Exhaustion',
                severity: 'CRITICAL',
                message: 'LanceDB vector database failed to initialize. Storage may be locked or corrupted.',
                timestamp: Date.now()
            }, 'system-kernel');
        } catch (e) {
            console.error("[LANCEDB] Could not emit SYSTEM_ALERT:", e);
        }
    }

    /** Serialized with canonical writes and projections (same queue), so a projection can no longer be written AFTER the delete of its row (orphan vector).
     * Deletes exactly what it did before (the row in both tables and its ANN entries); nothing extra is removed. Not called from inside the queue. */
    public async deleteNode(id: string): Promise<boolean> {
        const op = this.writeQueue.then(() => this.deleteNodeLocked(id));
        this.writeQueue = op.then(() => undefined, () => undefined);
        return op;
    }
    private async deleteNodeLocked(id: string): Promise<boolean> {
        if (!this.table) await this.init();
        if (!this.table && !this.legacyTable) return false;
        try {
            // [FIX 2026-02] Sanitize ID to prevent SQL injection
            const safeId = id.replace(/'/g, "''");
            // Append-only intent record BEFORE any delete. A new table, rows are only ever added (never updated or deleted). It is evidence only, nothing reads it
            // yet, so it must never BLOCK the user's delete: if it cannot be written (after one reopen+retry) the failure is recorded as its own incident and the
            // delete proceeds. deleteNode's signature and boolean result are unchanged.
            try { await this.appendDeleteLog(id); } catch (e) { await this.reportDeleteLogFailure(id, e); }
            for (const table of [this.table, this.legacyTable]) { if (table) await table.delete(`id = '${safeId}'`); }
            for (const ann of this.annIndexes.values()) {
                try { ann.queueRemove(id); } catch (e) { console.error(`[VECTOR] ANN remove failed for ${id}`, e); ann.markStale(`queueRemove failed: ${(e as Error).message}`); }
            }
            // The canonical row is gone (the user's intent is done). Vector projections are NOT deleted here: a delete by id alone could remove a valid projection of the
            // same id recreated by another process (no cross-process exclusion exists). This only READS, per table, whether projections of this id remain, so an orphan is
            // observable instead of silent. A read failure is reported as unknown for that table (it does not abort the other tables).
            await this.observeOrphanProjections(id, safeId);
            return true;
        } catch (e) {
            console.error(`[LANCEDB] Failed to delete node ${id}`, e);
            return false;
        }
    }

    /** Append-only. One row per delete intent: id, time, which canonical tables exist. Never read for decisions here; it is evidence and input for a future,
     *  separately approved cleanup. It does not hold memory text. */
    /** Times this process lost the createTable race for the delete log and recovered by reopening (diagnostic, read-only). */
    public deleteLogReopened = 0;
    private async appendDeleteLog(id: string): Promise<void> {
        if (!this.db) throw new Error('LanceDB is unavailable');
        const record = { id, deletedAt: Date.now(), canonical: [this.table ? 'memory_records_v2' : '', this.legacyTable ? 'memory' : ''].filter(Boolean).join(',') };
        const names = await this.db.tableNames();
        if (names.includes('memory_delete_log')) { await (await this.db.openTable('memory_delete_log')).add([record]); return; }
        try { await this.db.createTable('memory_delete_log', [record]); }
        catch (createErr) {
            // Another process may have created it between tableNames() and createTable(): reopen and append once. A second failure propagates to the caller.
            try {
                await (await this.db.openTable('memory_delete_log')).add([record]);
                // Positive diagnostic: createTable failed, the table exists, the row was appended after reopening (another process created it first, or an equivalent race).
                this.deleteLogReopened++;
                console.warn(`[LANCEDB] memory_delete_log already existed when this process tried to create it (${(createErr as Error).message}); reopened it and appended the row (reopen count in this process: ${this.deleteLogReopened}).`);
            }
            catch { throw createErr; }
        }
    }
    private async reportDeleteLogFailure(id: string, e: unknown): Promise<void> {
        console.error(`[LANCEDB] ${id}: delete log could not be written (${(e as Error).message}); the delete proceeds (the log is evidence only)`);
        try {
            const { incidentRegistry } = await import('./incidentRegistry');
            incidentRegistry.recordIncident('continuum-delete-log-failed', 'error', 'delete log row could not be written',
                `id ${id}: the append-only delete log failed (${(e as Error).message}); the canonical delete was NOT blocked. No memory text is in this incident.`);
        } catch (ie) { console.error('[LANCEDB] could not record the delete-log incident', ie); }
    }
    /** Orphan projections seen after deletes in this process (ids and table names only). This list is per process and not durable; the incident goes to the incident registry and the leftover rows are the durable evidence. */
    public orphanProjectionObservations: { id: string; tables: string[]; unknownTables: string[]; at: number }[] = [];
    /** Read-only. Never writes or deletes. Each table is read in its own try. */
    private async observeOrphanProjections(id: string, safeId: string): Promise<void> {
        const tables: string[] = []; const unknownTables: string[] = [];
        let names: string[] = [];
        try { names = (await this.db!.tableNames()).filter(n => n.startsWith('memory_vectors_')); }
        catch (e) { unknownTables.push('(table list unreadable)'); console.error(`[LANCEDB] ${id}: could not list projection tables after delete (orphans unknown)`, e); }
        for (const name of names) {
            try { const vt = await this.db!.openTable(name); if ((await vt.countRows(`id = '${safeId}'`)) > 0) tables.push(name); }
            catch (e) { unknownTables.push(name); console.error(`[LANCEDB] ${id}: could not read ${name} after delete (orphan unknown)`, e); }
        }
        if (!tables.length && !unknownTables.length) return;
        this.orphanProjectionObservations.push({ id, tables, unknownTables, at: Date.now() });
        if (this.orphanProjectionObservations.length > 200) this.orphanProjectionObservations.shift();
        console.error(`[LANCEDB] ${id}: canonical row deleted; projection rows remain in [${tables.join(',')}], unknown in [${unknownTables.join(',')}]. Nothing was deleted (no safe cross-process exclusion): they can reduce vector recall until a reviewed cleanup exists.`);
        try {
            const { incidentRegistry } = await import('./incidentRegistry');
            incidentRegistry.recordIncident('continuum-orphan-projection', 'error', 'projection rows remain after a canonical delete',
                `id ${id}: remaining in ${tables.length} table(s), unknown in ${unknownTables.length}. Not deleted (no cross-process exclusion). Incident recorded through the incident registry; the leftover rows are the durable evidence.`);
        } catch { /* observability only */ }
    }

    /** A successful write is confirmed by a read of the same ID and payload. */
    public async store(node: MemoryNode, vector?: number[]): Promise<{ ok: true; id: string; checksum: string; version: number }> {
        if (!node?.id || !node.content?.trim() || node.content === 'undefined') {
            throw new Error('Invalid memory node: refusing persistent write');
        }
        // Serialize writes through first-table creation and upserts in this process.
        const operation = this.writeQueue.then(() => this.writeAndVerify(node, vector));
        this.writeQueue = operation.then(() => undefined, () => undefined);
        return operation;
    }

    /** Stored (state, content, owner, prior canonical json) of canonical rows, read in bounded batches (PRIOR_ROWS_BATCH ids per query).
     * Called inside the serialized write path, so no other write interleaves in this process. A failed read NEVER blocks the write: the prior state is then
     * unknown, which the policy treats as PENDING (the memory is saved; READY is never invented). */
    private static readonly PRIOR_ROWS_BATCH = 200;
    private async priorRows(ids: string[]): Promise<Map<string, { embedding_state?: string; content?: string; ownerId?: string; json_data?: string }>> {
        const out = new Map<string, { embedding_state?: string; content?: string; ownerId?: string; json_data?: string }>();
        if (!this.table || !ids.length) return out;
        try {
            for (let i = 0; i < ids.length; i += LanceDbService.PRIOR_ROWS_BATCH) {
                const chunk = ids.slice(i, i + LanceDbService.PRIOR_ROWS_BATCH);
                const quoted = chunk.map(id => `'${id.replace(/'/g, "''")}'`).join(', ');
                const rows = await this.withCurrentTable('memory_records_v2', () => this.table!.query().where(`id IN (${quoted})`).select(['id', 'embedding_state', 'content', 'ownerId', 'json_data']).limit(chunk.length * 2).toArray());
                for (const r of rows as any[]) out.set(r.id, { embedding_state: r.embedding_state, content: r.content, ownerId: r.ownerId, json_data: r.json_data });
            }
        } catch (e) {
            console.warn(`[LANCEDB] prior row state unreadable (${(e as Error).message}); writing with prior state unknown (rows stay EMBEDDING_PENDING, nothing is dropped)`);
            return new Map();
        }
        return out;
    }
    /** Canonical json for the write. A READY row kept READY must not carry the pending marker (rowToNode strips it for READY rows, and the read-back checksum
     * compares the stripped form) and keeps the identity of its still-valid projection when the incoming node does not carry one. */
    private jsonFor(node: MemoryNode, state: 'READY' | 'EMBEDDING_PENDING', priorJson?: string): string {
        if (state !== 'READY') return JSON.stringify(node);
        const { embeddingPending: _drop, ...rest } = node as MemoryNode & { embeddingPending?: unknown };
        const carried = identityToCarryOver(rest, priorJson);
        return JSON.stringify(carried ? { ...rest, embeddingIdentity: carried } : rest);
    }

    private toRecord(node: MemoryNode, json?: string, state: 'READY' | 'EMBEDDING_PENDING' = 'EMBEDDING_PENDING') {
        const jsonData = json ?? JSON.stringify(node);
        return {
            id: node.id,
            embedding_state: state,
            content: node.content,
            originalContent: node.originalContent || '',
            tags: node.tags.length ? node.tags : [''],
            importance: node.importance,
            timestamp: node.timestamp,
            tier: node.tier,
            ownerId: node.ownerId || 'system',
            accessCount: node.accessCount,
            lastAccess: node.lastAccess,
            stabilityScore: node.stabilityScore || 0,
            json_data: jsonData
        };
    }

    /**
     * Bulk store for seed/import paths: ONE merge transaction for the whole
     * batch instead of a merge + read-back per node. Sequential store() per
     * filler row made the P1 retrieval test exceed its 120s cap on
     * constrained/shared machines (verified 2026-10-15 on an 8GB shared box:
     * 502 stores = 502 merge transactions + 502 read-back queries). Same
     * refusal rules and writeQueue serialization as store().
     */
    public async storeMany(nodes: MemoryNode[]): Promise<{ ok: true; count: number }> {
        for (const node of nodes) {
            if (!node?.id || !node.content?.trim() || node.content === 'undefined') {
                throw new Error('Invalid memory node: refusing persistent write');
            }
        }
        const operation = this.writeQueue.then(() => this.writeManyAndVerify(nodes));
        this.writeQueue = operation.then(() => undefined, () => undefined);
        return operation;
    }

    /**
     * A cached Table handle pins the Lance version it was opened at. The
     * periodic optimizer rewrites fragments during compaction, so a handle
     * opened before a compaction can reference data files that no longer
     * exist; every read or merge through it then fails with
     * LanceError(IO) "Not found" until the process restarts (prod incident
     * 2026-10-23). Reopening binds the current version, so on that exact
     * signature the cached handle is replaced once and the operation retried
     * once. Operation closures must read this.table/this.legacyTable at call
     * time so the retry uses the fresh handle.
     */
    /** Lance commit conflicts (e.g. CreateIndex preempted by a concurrent
     *  compaction Rewrite) are explicitly retryable: re-open the table to
     *  rebase onto the latest version and try again. */
    private static isRetryableCommitConflict(error: unknown): boolean {
        const message = (error as Error)?.message ?? String(error);
        return message.includes('Retryable commit conflict');
    }

    private async reopenTable(tableName: 'memory_records_v2' | 'memory'): Promise<void> {
        const fresh = await this.db!.openTable(tableName);
        if (tableName === 'memory_records_v2') { this.table = fresh; this.ftsReady.delete('v2'); }
        else { this.legacyTable = fresh; this.ftsReady.delete('legacy'); }
    }

    private static isStaleHandleError(error: unknown): boolean {
        const message = String(error);
        return message.includes('LanceError(IO)') && /not found/i.test(message);
    }

    private async withCurrentTable<T>(tableName: 'memory_records_v2' | 'memory', operation: () => Promise<T>): Promise<T> {
        try {
            return await operation();
        } catch (error) {
            if (!this.db || !LanceDbService.isStaleHandleError(error)) throw error;
            console.warn(`[LANCEDB] Cached handle for '${tableName}' references pruned fragments; reopening and retrying once.`);
            await this.reopenTable(tableName);
            return await operation();
        }
    }

    private async writeManyAndVerify(nodes: MemoryNode[]): Promise<{ ok: true; count: number }> {
        await this.ensureInitialized();
        if (!this.db) throw new Error('LanceDB is unavailable');
        if (nodes.length === 0) return { ok: true, count: 0 };
        const prior = await this.priorRows(nodes.map(n => n.id));
        const records = nodes.map(n => { const st = nextEmbeddingState(prior.get(n.id), n, false); return this.toRecord(n, this.jsonFor(n, st, prior.get(n.id)?.json_data), st); });
        if (!this.table) {
            const names = await this.db.tableNames();
            this.table = names.includes('memory_records_v2')
                ? await this.db.openTable('memory_records_v2')
                : await this.db.createTable('memory_records_v2', records);
        } else {
            // Same atomic merge as store(): update on id match, insert otherwise.
            await this.withCurrentTable('memory_records_v2', () => this.table!.mergeInsert('id')
                .whenMatchedUpdateAll()
                .whenNotMatchedInsertAll()
                .execute(records));
        }
        this.ftsReady.delete('v2');
        // Read-back spot check on the batch edges (first + last). Full per-row
        // read-back is exactly what makes bulk seeding slow; store() keeps it
        // for single writes.
        for (const edge of [nodes[0], nodes[nodes.length - 1]]) {
            const stored = await this.getNodeById(edge.id);
            if (!stored) throw new Error(`LanceDB bulk read-back verification failed for ${edge.id}`);
        }
        return { ok: true, count: nodes.length };
    }

    private async writeAndVerify(node: MemoryNode, vector?: number[]): Promise<{ ok: true; id: string; checksum: string; version: number }> {
        await this.ensureInitialized();
        if (!this.db) throw new Error('LanceDB is unavailable');
        const carriesVector = !!(vector && node.embeddingIdentity && validEmbedding(vector, node.embeddingIdentity));
        const prior = (await this.priorRows([node.id])).get(node.id);
        const state = nextEmbeddingState(prior, node, carriesVector);
        const json = this.jsonFor(node, state, prior?.json_data);
        const checksum = createHash('sha256').update(json).digest('hex');
        const record = this.toRecord(node, json, state);
        if (!this.table) {
            const names = await this.db.tableNames();
            this.table = names.includes('memory_records_v2')
                ? await this.db.openTable('memory_records_v2')
                : await this.db.createTable('memory_records_v2', [record]);
        } else {
            // Atomic merge rather than delete + add, which loses the old row on add failure.
            await this.withCurrentTable('memory_records_v2', () => this.table!.mergeInsert('id')
                .whenMatchedUpdateAll()
                .whenNotMatchedInsertAll()
                .execute([record]));
        }
        this.ftsReady.delete('v2');
        // Unknown legacy vectors are never guessed into a model collection.
        if (vector && node.embeddingIdentity && validEmbedding(vector, node.embeddingIdentity)) {
            try { await this.projectEmbeddingInner(node, vector, node.embeddingIdentity, true); }
            catch (error) { console.warn('[LANCEDB] Vector projection pending; canonical memory preserved', error); }
        }
        const stored = await this.getNodeById(node.id);
        if (!stored || createHash('sha256').update(JSON.stringify(stored)).digest('hex') !== checksum) {
            throw new Error(`LanceDB read-back verification failed for ${node.id}`);
        }
        return { ok: true, id: node.id, checksum, version: node.timestamp };
    }

    public async getNodeById(id: string): Promise<MemoryNode | null> {
        await this.ensureInitialized();
        const safeId = id.replace(/'/g, "''");
        for (const tableName of ['memory_records_v2', 'memory'] as const) {
            const rows = await this.withCurrentTable(tableName, async () => {
                const current = (tableName === 'memory_records_v2' ? this.table : this.legacyTable);
                if (!current) return [];
                return current.query().where(`id = '${safeId}'`).limit(2).toArray();
            });
            if (rows.length > 1) throw new Error(`Duplicate memory ID in LanceDB: ${id}`);
            if (rows.length) return rowToNode(rows[0]);
        }
        return null;
    }

    /**
     * Batched hydration of ranked ids from the canonical tables.
     * One filtered query per table instead of one full scan per id:
     * Lance has no secondary index on `id`, so N point lookups cost N full
     * table scans (the 2026-10-18 production meltdown: 50 lookups/search x
     * queued searches pinned the tokio threads at ~300% CPU).
     */
    private async getNodesByIds(ids: string[]): Promise<Map<string, MemoryNode>> {
        const found = new Map<string, MemoryNode>();
        if (!ids.length) return found;
        for (const tableName of ['memory_records_v2', 'memory'] as const) {
            const missing = ids.filter(id => !found.has(id));
            if (!missing.length) continue;
            const quoted = missing.map(id => `'${id.replace(/'/g, "''")}'`).join(', ');
            const rows = await this.withCurrentTable(tableName, async () => {
                const current = (tableName === 'memory_records_v2' ? this.table : this.legacyTable);
                if (!current) return [];
                return current.query().where(`id IN (${quoted})`).limit(missing.length * 2).toArray();
            });
            const seen = new Set<string>();
            for (const row of rows) {
                if (seen.has(row.id)) throw new Error(`Duplicate memory ID in LanceDB: ${row.id}`);
                seen.add(row.id);
                if (!found.has(row.id)) found.set(row.id, rowToNode(row));
            }
        }
        return found;
    }

    /**
     * Periodic compaction WITHOUT version pruning. Inserts and merge-inserts
     * append one fragment each; with no compaction the canonical table had
     * accumulated 4157 fragments and every query opened thousands of files.
     * Data and history are preserved: old versions are never deleted here
     * (Alberto's rule: backup and ask before deleting anything).
     * Set LANCEDB_OPTIMIZE_INTERVAL_MINUTES=0 to disable; default 360 (6h).
     */
    private optimizeTimer: ReturnType<typeof setInterval> | null = null;
    private optimizeRunning = false;
    /**
     * Compaction WITHOUT version pruning (Alberto's approved design for this
     * loop: "compact only, no version prune"; his standing rule is backup and
     * ask before deleting anything). `cleanupOlderThan` is a DELETE threshold:
     * versions committed before that instant are removed, and the binding's
     * default (7 days) still prunes history. The epoch instant removes only
     * "versions older than 1970", i.e. nothing - compaction runs, no version
     * or fragment is ever deleted automatically. The old '2999-01-01' value
     * had the semantics inverted and deleted every unreferenced file at each
     * compaction, breaking every cached handle (prod incident 2026-10-23).
     * Any future retention policy is Alberto's explicit decision, not a code
     * default. Disk growth is bounded by table size and reviewed in audits.
     */
    private static readonly OPTIMIZE_NEVER_PRUNE_BEFORE = new Date(0);

    private startOptimizeLoop(): void {
        if (this.optimizeTimer) return;
        const raw = process.env.LANCEDB_OPTIMIZE_INTERVAL_MINUTES;
        const minutes = raw === undefined ? 360 : Number(raw);
        if (!Number.isFinite(minutes) || minutes <= 0) {
            console.log('[LANCEDB] Periodic optimize disabled (LANCEDB_OPTIMIZE_INTERVAL_MINUTES).');
            return;
        }
        this.optimizeTimer = setInterval(() => { void this.runOptimizeOnce(); }, minutes * 60_000);
        this.optimizeTimer.unref?.();
        console.log(`[LANCEDB] Periodic optimize every ${minutes} minutes (compact only, no version prune).`);
    }

    public async runOptimizeOnce(): Promise<void> {
        if (this.optimizeRunning || !this.db) return;
        this.optimizeRunning = true;
        try {
            const names = await this.db.tableNames();
            for (const n of names.filter(x => x === 'memory_records_v2' || x === 'memory_delete_log' || x.startsWith('memory_vectors_'))) {
                const t = await this.db.openTable(n);
                await t.optimize({ cleanupOlderThan: LanceDbService.OPTIMIZE_NEVER_PRUNE_BEFORE, deleteUnverified: false });
                console.log(`[LANCEDB] Optimize completed for ${n} (compact only, no version prune).`);
            }
        } catch (e) {
            console.warn('[LANCEDB] Optimize failed; will retry on next interval.', e);
        } finally {
            this.optimizeRunning = false;
        }
    }

    private vectorTableName(identity: EmbeddingIdentity): string {
        return 'memory_vectors_' + createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24);
    }
    /** Public projection (backfill). EVERY write of a projection (projection table, ANN queue, READY flip) runs INSIDE the canonical write queue, after a
     * check that the canonical row is still exactly the content and owner that was embedded. A projection embedded from text/owner that has since changed is
     * NOT written at all (it can no longer overwrite a newer projection, nor leave the ANN with the old vector); the row keeps whatever state the newer
     * canonical write gave it (PENDING unless that write projected itself) and the backfill re-embeds the current text. The provider call itself is outside
     * the queue (it is made by the caller before this method); only local writes are serialized. Scope: one process (another process is not serialized). */
    public async projectEmbedding(node: MemoryNode, vector: number[], identity: EmbeddingIdentity): Promise<ProjectionOutcome> {
        return this.projectEmbeddingInner(node, vector, identity, false);
    }
    private async projectEmbeddingInner(node: MemoryNode, vector: number[], identity: EmbeddingIdentity, insideWriteQueue: boolean): Promise<ProjectionOutcome> {
        if (!validEmbedding(vector, identity)) throw new Error('Invalid or incompatible embedding');
        await this.ensureInitialized();
        if (!this.db) throw new Error('LanceDB is unavailable');
        if (insideWriteQueue) return this.projectLocked(node, vector, identity);
        const op = this.writeQueue.then(() => this.projectLocked(node, vector, identity));
        this.writeQueue = op.then(() => undefined, () => undefined);
        return op;
    }
    private async currentCanonicalIdentity(node: MemoryNode): Promise<{ content?: string | null; ownerId?: string | null } | null> {
        if (!this.table) return null;
        const safeId = node.id.replace(/'/g, "''");
        const rows = (await this.withCurrentTable('memory_records_v2', () => this.table!.query().where(`id = '${safeId}'`).select(['id', 'content', 'ownerId']).limit(2).toArray())) as any[];
        return rows.length === 1 ? (rows[0] as any) : null;
    }
    /** Must run inside the write queue. */
    private async projectLocked(node: MemoryNode, vector: number[], identity: EmbeddingIdentity): Promise<ProjectionOutcome> {
        if (!this.db) throw new Error('LanceDB is unavailable');
        // A failed read THROWS (nothing was written, state unchanged, the backfill retries); it never writes blind.
        const before = await this.currentCanonicalIdentity(node);
        if (!canFlipReady(before, { content: node.content, ownerId: node.ownerId })) {
            console.warn(`[LANCEDB] ${node.id}: row changed (or is gone) while its embedding was in flight; projection NOT written (the backfill re-embeds the current text)`);
            return 'skipped';
        }
        const name = this.vectorTableName(identity);
        // The PROJECTION row is new data, so it is written without the pending marker. The canonical json_data is never rewritten here.
        const { embeddingPending: _stale, ...cleanNode } = node as MemoryNode & { embeddingPending?: unknown };
        const record = { id: node.id, vector, ownerId: node.ownerId || 'system', json_data: JSON.stringify(cleanNode) };
        const names = await this.db.tableNames();
        const table = names.includes(name) ? await this.db.openTable(name) : await this.db.createTable(name, [record]);
        // Intent-first: the durable ANN pending row is written BEFORE the
        // canonical projection, so a crash between the two is replayed on the
        // next open (pending flush) instead of silently desyncing the index.
        let ann: AnnIndex | null = null;
        if (this.ensureAnnEngine()) {
            try {
                ann = await this.annIndexFor(name, identity.dimension, () => this.projectionRows(table), await table.countRows(), table);
                ann.queueUpsert(node.id, node.ownerId || 'system', vector);
            } catch (e) {
                console.error(`[VECTOR] ANN queue failed for ${node.id} (${(e as Error).message}); exact scan covers this memory until rebuild`);
                ann?.markStale(`queueUpsert failed: ${(e as Error).message}`);
            }
        }
        await table.mergeInsert('id').whenMatchedUpdateAll().whenNotMatchedInsertAll().execute([record]);
        return (await this.flipReadyIfCurrent(node)) ? 'written' : 'skipped';
    }
    /** Inside the write queue. Re-reads the row (defense in depth) and flips only if it is still the embedded content and owner. */
    private async flipReadyIfCurrent(node: MemoryNode): Promise<boolean> {
        if (!this.table) return false;
        const safeId = node.id.replace(/'/g, "''");
        const current = await this.currentCanonicalIdentity(node);
        if (!canFlipReady(current, { content: node.content, ownerId: node.ownerId })) {
            console.warn(`[LANCEDB] ${node.id}: row changed right after its projection was written; staying EMBEDDING_PENDING`);
            return false;
        }
        await this.withCurrentTable('memory_records_v2', () => this.table!.update({ where: `id = '${safeId}'`, values: { embedding_state: 'READY' } }));
        return true;
    }
    public async pendingEmbeddings(limit = 100): Promise<MemoryNode[]> {
        await this.ensureInitialized();
        if (!this.table) return [];
        const rows = await this.withCurrentTable('memory_records_v2', () => this.table!.query().where("embedding_state = 'EMBEDDING_PENDING'").limit(limit).toArray());
        return rows.map(r => rowToNode(r));
    }
    /** Same rows as pendingEmbeddings, split by self-consistency (json_data vs its own content/owner columns). Reads only; writes and deletes nothing. A divergent
     *  row stays EMBEDDING_PENDING and is returned in `divergent` (ids and which fields differ, never content) so the caller can skip the provider call and report it. */
    public async pendingEmbeddingsChecked(limit = 100): Promise<{ nodes: MemoryNode[]; divergent: { id: string; fields: string[] }[]; truncated: boolean }> {
        await this.ensureInitialized();
        if (!this.table) return { nodes: [], divergent: [], truncated: false };
        // Unordered window of up to 4x limit. If it holds fewer than `limit` healthy rows and was full, the divergent ids found so far are EXCLUDED by id in the next
        // read (read-only, independent of row order), so healthy rows behind a divergent block are reached. Bounded: 6 rounds, 400 excluded ids; if that bound is hit
        // with healthy < limit, `truncated` is true (rows may remain unreached this pass) instead of claiming completeness.
        const window = Math.min(1000, Math.max(limit, limit * 4));
        const nodes: MemoryNode[] = []; const divergent: { id: string; fields: string[] }[] = [];
        const seen = new Set<string>(); let truncated = false;
        for (let round = 0; round < 6; round++) {
            const excl = divergent.map(d => `'${d.id.replace(/'/g, "''")}'`);
            const where = excl.length ? `embedding_state = 'EMBEDDING_PENDING' AND id NOT IN (${excl.join(',')})` : "embedding_state = 'EMBEDDING_PENDING'";
            const rows = (await this.withCurrentTable('memory_records_v2', () => this.table!.query().where(where).limit(window).toArray())) as any[];
            let newDivergent = 0;
            for (const r of rows) {
                const rid = String(r.id);
                if (seen.has(rid)) continue; seen.add(rid);
                let node: MemoryNode;
                try { node = rowToNode(r); } catch { divergent.push({ id: rid, fields: ['json_data'] }); newDivergent++; continue; }
                if (rowSelfConsistent({ content: r.content, ownerId: r.ownerId }, node)) { if (nodes.length < limit) nodes.push(node); }
                else { divergent.push({ id: String(r.id ?? node.id), fields: [typeof r.content === 'string' && r.content === (node as any).content ? null : 'content', (typeof r.ownerId === 'string' ? r.ownerId : 'system') === (node.ownerId || 'system') ? null : 'ownerId'].filter((x): x is string => !!x) }); newDivergent++; }
            }
            if (nodes.length >= limit || rows.length < window || newDivergent === 0) break;
            if (divergent.length >= 400 || round === 5) { truncated = true; break; }
        }
        return { nodes, divergent, truncated };
    }
    /** Pending rows, optionally limited by an owner scope filter (scopeSql). Counts only; no row content. */
    public async countPendingEmbeddings(filter?: string): Promise<number> {
        await this.ensureInitialized();
        if (!this.table) return 0;
        const where = filter && filter !== 'true' ? `(${filter}) AND embedding_state = 'EMBEDDING_PENDING'` : "embedding_state = 'EMBEDDING_PENDING'";
        return this.withCurrentTable('memory_records_v2', () => this.table!.countRows(where));
    }
    private coverageCache = new Map<string, { at: number; value: Omit<CoverageSnapshot, 'ageMs'> }>();
    private coverageInFlight = new Map<string, Promise<void>>();
    private coverageNextAttempt = new Map<string, number>();
    /** Minimum time between recomputations of one key (also the backoff after a failed computation). Bounds the scan load: at most
     * one background computation per key per interval, however many searches or writes happen. */
    static readonly COVERAGE_REFRESH_MIN_MS = 15_000;
    /** A snapshot older than this is no longer enough for a clean 'semantic' (the status reports COVERAGE_STALE). */
    static readonly COVERAGE_FRESH_MAX_MS = 60_000;

    /** HOT PATH, synchronous, no I/O: returns the last snapshot WITH its age, or null (= unknown) if none exists yet. Starts at most
     * one background refresh per key per COVERAGE_REFRESH_MIN_MS. Writes do not discard the snapshot (that made the healthy state flap);
     * they only age it. Writes by this or other processes are therefore visible with up to REFRESH_MIN + computation time of lag. */
    public coverageSnapshot(identity: EmbeddingIdentity | null, scope: { ownerId?: string }): CoverageSnapshot | null {
        const key = `${identity ? this.vectorTableName(identity) : 'none'}|${scope.ownerId ?? ''}`;
        const now = Date.now();
        const hit = this.coverageCache.get(key);
        if ((!hit || now - hit.at >= LanceDbService.COVERAGE_REFRESH_MIN_MS) && !this.coverageInFlight.has(key) && now >= (this.coverageNextAttempt.get(key) ?? 0)) {
            const task = this.computeCoverage(identity, scope)
                .then(value => { this.coverageCache.set(key, { at: Date.now(), value }); })
                .catch(e => { this.coverageNextAttempt.set(key, Date.now() + LanceDbService.COVERAGE_REFRESH_MIN_MS); console.error('[LANCEDB] coverage computation failed (status stays unknown or ages):', e); })
                .finally(() => { this.coverageInFlight.delete(key); });
            this.coverageInFlight.set(key, task);
        }
        return hit ? { ...hit.value, ageMs: now - hit.at } : null;
    }
    public async whenCoverageIdle(): Promise<void> { while (this.coverageInFlight.size) await Promise.allSettled([...this.coverageInFlight.values()]); }

    /** Counts/ids only, never content returned. identity null (no query vector): ONLY a scoped pending count, no scans, no legacy table.
     * With an identity: exact id-level coverage. unprojected = scoped canonical ids NOT in that identity's projection table (orphan
     * projection ids cannot hide a missing row). Id correspondence only: it does NOT prove a stored vector matches the row's CURRENT content.
     * legacyUnprojectable = the legacy 'memory' table holds rows absent from memory_records_v2 AND inside the caller's owner scope (owner read from the
     * row's own json, only for those legacy-only rows). Such rows are returned by text paths but never projected. No existence signal about other scopes. */
    private async computeCoverage(identity: EmbeddingIdentity | null, scope: { ownerId?: string }): Promise<Omit<CoverageSnapshot, 'ageMs'>> {
        await this.ensureInitialized();
        if (!this.db) throw new Error('LanceDB is unavailable');
        const filter = scopeSql(scope);
        const scoped = filter !== 'true' ? filter : null;
        if (!identity) return { pending: await this.countPendingEmbeddings(scoped ?? undefined), unprojected: null, legacyUnprojectable: null };
        const idsOf = async (table: any, where: string | null, extra: string[] = []) => {
            const total = await table.countRows();
            let q = table.query();
            if (where) q = q.where(where);
            return (await q.select(['id', ...extra]).limit(Math.max(total, 1)).toArray()) as Array<{ id: string; embedding_state?: string }>;
        };
        const canon = this.table ? await this.withCurrentTable('memory_records_v2', () => idsOf(this.table, scoped, ['embedding_state'])) : [];
        const pending = canon.filter(r => r.embedding_state === 'EMBEDDING_PENDING').length;
        const name = this.vectorTableName(identity);
        const projIds = new Set<string>();
        if ((await this.db.tableNames()).includes(name)) for (const r of await idsOf(await this.db.openTable(name), scoped)) projIds.add(r.id);
        let unprojected = 0;
        for (const r of canon) if (!projIds.has(r.id)) unprojected++;
        let legacyUnprojectable = false;
        if (this.legacyTable) {
            const allCanon = this.table ? new Set((await this.withCurrentTable('memory_records_v2', () => idsOf(this.table, null))).map(r => r.id)) : new Set<string>();
            const legacyOnly = (await this.withCurrentTable('memory', () => idsOf(this.legacyTable, null))).map(r => r.id).filter(id => !allCanon.has(id));
            for (let i = 0; i < legacyOnly.length && !legacyUnprojectable; i += 200) {
                const list = legacyOnly.slice(i, i + 200).map(id => `'${id.replace(/'/g, "''")}'`).join(',');
                const rows = await this.withCurrentTable('memory', async () => this.legacyTable!.query().where(`id IN (${list})`).select(['id', 'json_data']).limit(200).toArray());
                for (const row of rows) {
                    let owner: string | undefined;
                    try { owner = (JSON.parse(row.json_data) as MemoryNode).ownerId; } catch { owner = undefined; }   // unreadable owner = treated as in scope (never hide)
                    if (!scope.ownerId || !owner || owner === 'system' || owner === scope.ownerId) { legacyUnprojectable = true; break; }
                }
            }
        }
        return { pending, unprojected, legacyUnprojectable };
    }
    /** Engine selection happens once and is logged loudly: which engine, why, and what this machine offers. */
    private ensureAnnEngine(): boolean {
        if (this.annStatus) return this.annStatus.kind === 'usearch-native';
        const probe = probeVectorEnvironment('/proc/cpuinfo', path.dirname(this.databasePath));
        this.annModule = loadUsearchNative();
        this.annStatus = selectVectorEngine(process.env, () => this.annModule, probe);
        console.log(`[VECTOR] engine=${this.annStatus.kind} - ${this.annStatus.reason} | cpu="${probe.cpuModel}" ram=${probe.ramTotalMB}MB diskFree=${probe.diskFreeMB ?? '?'}MB`);
        if (this.annStatus.kind === 'usearch-native' && this.annModule) {
            const annDir = path.join(DB_PATH, 'ann');
            fs.mkdirSync(annDir, { recursive: true });
            this.annSqlite = new Database(path.join(annDir, 'ann-keys.sqlite'));
            this.annSqlite.pragma('journal_mode = WAL');
        }
        return this.annStatus.kind === 'usearch-native';
    }

    /** Extract the owner scope from a scopeSql() filter; null when the filter is not a scope filter (falls back to exact scan). */
    private static ownerScopeFromFilter(filter?: string): string | null | undefined {
        if (!filter) return undefined;
        if (filter.trim() === 'true') return undefined;
        const m = /^\(`ownerId` = '((?:[^']|'')+)' OR `ownerId` = 'system'\)$/.exec(filter.trim());
        return m ? m[1].replace(/''/g, "'") : null;
    }

    private async annIndexFor(name: string, dimensions: number, rowProvider: () => Promise<{ id: string; vector: number[]; ownerId: string }[]>, projectedCount: number, table: any): Promise<AnnIndex> {
        let idx = this.annIndexes.get(name);
        if (!idx) {
            idx = new AnnIndex({ dir: path.join(DB_PATH, 'ann'), name, dimensions, Index: this.annModule!.Index, sqlite: this.annSqlite, probe: this.annStatus?.probe });
            this.annIndexes.set(name, idx);
            const idsProvider = async () => (await table.query().select(['id']).toArray()).map((r: any) => r.id as string);
            await idx.open(projectedCount, rowProvider, idsProvider);
        }
        return idx;
    }

    /** Bounded top-k merge: keeps at most `limit` entries, so the exact fallback never holds more than one page plus k winners in memory. */
    private static mergeTopK(top: { id: string; _score: number }[], page: { id: string; _score: number }[], limit: number): { id: string; _score: number }[] {
        const merged = top.concat(page);
        merged.sort((a, b) => b._score - a._score);
        return merged.slice(0, limit);
    }

    /** Projection rows for (re)building an identity's ANN index from the source of truth. */
    private async projectionRows(table: any): Promise<{ id: string; vector: number[]; ownerId: string }[]> {
        const rows = await table.query().toArray();
        const out: { id: string; vector: number[]; ownerId: string }[] = [];
        for (const r of rows as any[]) {
            const vector = toNumericArray(r.vector);
            if (vector) out.push({ id: r.id, vector, ownerId: r.ownerId || 'system' });
        }
        return out;
    }

    /** Read-side compensation (A4a). A vector hit can be lost after ranking: no canonical row (orphan), outside the owner scope, or stale content/owner.
     *  The index is ranked ONCE with k = candidate cap (one ANN call, or one exact scan: no re-scan), then hydrated and filtered in batches of `limit` ids in
     *  ranking order until `limit` survivors exist or the candidates run out. Without losses only the first batch is hydrated (same hydration cost as before).
     *  The result never exceeds `limit` and never holds a duplicate id. If the candidates run out first the survivors are returned with ONE warning per call;
     *  that is NOT full recall and the order is the index's own, not a verified semantic order. Nothing is written or deleted. */
    public static searchCandidateCap(limit: number): number { return searchCandidateCapFor(limit); }
    /** Short-search diagnostics PER projection table (counts and last warning time; no ids, no content). Read with searchShortStats(). */
    private searchShort = new Map<string, { short: number; dropped: number; warnedAt: number }>();
    public searchShortStats(): Record<string, { short: number; dropped: number }> {
        const o: Record<string, { short: number; dropped: number }> = {};
        for (const [k, v] of this.searchShort) o[k] = { short: v.short, dropped: v.dropped };
        return o;
    }
    public async search(queryVector: number[], limit = 10, filter?: string, identity?: EmbeddingIdentity): Promise<MemoryNode[]> {
        if (!Number.isFinite(limit) || limit <= 0) return [];
        const cap = LanceDbService.searchCandidateCap(limit);
        let ranked = await this.rankCandidates(queryVector, cap, filter, identity, false);
        if (!ranked) return [];
        let res;
        try { res = await this.survivors(ranked, limit); }
        catch (e) {
            // Previous behavior preserved: a hydration failure on the ANN path falls back to the exact scan ONCE; a second failure (or any exact-path failure) propagates.
            if (!ranked.fromAnn) throw e;
            console.error(`[VECTOR] hydration after ANN failed (${(e as Error).message}); falling back to exact partitioned scan`);
            ranked = await this.rankCandidates(queryVector, cap, filter, identity, true);
            if (!ranked) return [];
            res = await this.survivors(ranked, limit);
        }
        if (res.exhausted && res.out.length < limit && res.dropped > 0) {
            // Counted always, PER TABLE; logged at most once a minute per table (a noisy table never hides another one). No ids, no content.
            const st = this.searchShort.get(ranked.tableName) ?? { short: 0, dropped: 0, warnedAt: 0 };
            st.short++; st.dropped += res.dropped;
            this.searchShort.set(ranked.tableName, st);
            const now = Date.now();
            if (now - st.warnedAt >= 60_000) {
                st.warnedAt = now;
                console.warn(`[VECTOR] search short on ${ranked.tableName}: ${res.out.length} of ${limit} (${cap} candidates ranked, ${res.dropped} dropped: no canonical row / scope / stale). Recall may be incomplete. Short searches on this table so far: ${st.short}.`);
            }
        }
        return res.out;
    }
    private async survivors(ranked: { table: any; tableName: string; ids: string[]; ownerScope: string | null | undefined }, limit: number) {
        return collectSurvivors(ranked.ids, limit, async (batch) => {
            // Batched hydration (#193): one IN query per batch, never N full scans.
            const byId = await this.getNodesByIds(batch);
            const hydrated = batch.map(id => byId.get(id)).filter((n): n is MemoryNode => !!n);
            return this.withoutStaleProjection(ranked.table, hydrated, ranked.ownerScope, ranked.ownerScope === null);
        });
    }
    /** Ranking only (no hydration): ordered candidate ids from the ANN or the exact scan. Same routing and fallbacks as before. */
    private async rankCandidates(queryVector: number[], limit: number, filter?: string, identity?: EmbeddingIdentity, forceExact = false): Promise<{ table: any; tableName: string; ids: string[]; ownerScope: string | null | undefined; fromAnn: boolean } | null> {
        if (!identity || !validEmbedding(queryVector, identity)) return null;
        await this.ensureInitialized();
        if (!this.db) return null;
        const name = this.vectorTableName(identity);
        if (!(await this.db.tableNames()).includes(name)) return null;
        const table = await this.db.openTable(name);
        const rowCount = await table.countRows();
        const ownerScope = LanceDbService.ownerScopeFromFilter(filter);
        // Unknown (non-scope) filters go to the exact path BEFORE the ANN:
        // the ANN key map only understands owner scope, so routing anything
        // else there would silently bypass the filter (isolation risk).
        if (!forceExact && ownerScope !== null && this.ensureAnnEngine()) {
            try {
                const ann = await this.annIndexFor(name, identity.dimension, () => this.projectionRows(table), rowCount, table);
                if (!ann.isStale()) {
                    const hits = ann.search(queryVector, limit, ownerScope);
                    return { table, tableName: name, ids: hits.map(h => h.id), ownerScope, fromAnn: true };
                }
            } catch (e) {
                console.error(`[VECTOR] ANN search failed for ${name} (${(e as Error).message}); falling back to exact partitioned scan`);
            }
        }
        if (ownerScope === null && filter) {
            console.warn(`[VECTOR] filter "${filter}" is not a scope filter; exact partitioned scan handles it`);
        }
        // Exact fallback, STREAMING top-k over pages: RAM stays bounded (one
        // page + k winners) and NO row is ever dropped, at any table size
        // (eternal memory: a cap must never hide data).
        const pageRows = scanPageRows();
        let top: { id: string; _score: number }[] = [];
        if (rowCount <= pageRows) {
            // Single page (every realistic table today): unpaged query, same
            // shape the scan has always used.
            let scan = table.query();
            if (filter) scan = scan.where(filter);
            const rows = await scan.toArray();
            top = rankByCosine(rows as { vector: unknown; id: string }[], queryVector, limit);
        } else {
            console.warn(`[VECTOR] ${name}: exact scan of ${rowCount} rows in pages of ${pageRows} - correct at any size, slower at large scale`);
            for (let offset = 0; offset < rowCount; offset += pageRows) {
                let scan = table.query().limit(pageRows).offset(offset);
                if (filter) scan = scan.where(filter);
                const rows = await scan.toArray();
                const pageRanked = rankByCosine(rows as { vector: unknown; id: string }[], queryVector, limit);
                top = LanceDbService.mergeTopK(top, pageRanked, limit);
            }
        }
        return { table, tableName: name, ids: top.map(r => r.id), ownerScope, fromAnn: false };
    }

    /** A vector hit ranks by the projection's vector but returns the CURRENT canonical node. If the projection was made from different content, the hit is
     * excluded from the SEMANTIC list (nothing is deleted; the row stays reachable by text and is reprojected when a real provider is available).
     * Content AND owner are compared. Only PROVEN mismatches are dropped: unreadable projections are kept (no silent loss on legacy rows). One batched read per search. */
    private async withoutStaleProjection(table: any, nodes: MemoryNode[], ownerScope?: string | null, unrecognisedFilter: boolean = false): Promise<MemoryNode[]> {
        // Isolation first, no I/O: the hit is the CURRENT canonical row; if its owner is outside the requested scope it is never returned (an owner change after
        // the projection was made must not leak the row into the old owner's results). Only a recognised owner-scope filter can be checked here.
        const inScope = nodes.filter(n => scopeAllows(ownerScope, n.ownerId));
        if (inScope.length !== nodes.length) console.warn(`[VECTOR] ${nodes.length - inScope.length} vector hit(s) outside the requested owner scope dropped (rows kept)`);
        nodes = inScope;
        if (!nodes.length) return nodes;
        const proj = new Map<string, { json_data?: unknown; ownerId?: unknown }>();
        try {
            for (let i = 0; i < nodes.length; i += LanceDbService.PRIOR_ROWS_BATCH) {
                const chunk = nodes.slice(i, i + LanceDbService.PRIOR_ROWS_BATCH);
                const quoted = chunk.map(n => `'${n.id.replace(/'/g, "''")}'`).join(', ');
                const rows: any[] = await table.query().where(`id IN (${quoted})`).select(['id', 'json_data', 'ownerId']).limit(chunk.length * 2).toArray();
                for (const r of rows) proj.set(r.id as string, { json_data: r.json_data, ownerId: r.ownerId });
            }
        } catch (e) {
            if (!canServeWithoutFreshnessCheck(ownerScope, unrecognisedFilter)) { console.warn(`[VECTOR] projection freshness check failed (${(e as Error).message}) and the filter is not a recognised owner scope: its hits ran only against the projection and cannot be trusted, so none are returned (rows kept; reachable by text)`); return []; }
            console.warn(`[VECTOR] projection freshness check failed (${(e as Error).message}); hits returned without the content freshness check (owner scope was already enforced)`); return nodes;
        }
        const kept = nodes.filter(n => !proj.has(n.id) || projectionMatchesRow(proj.get(n.id)!, { content: n.content, ownerId: n.ownerId }) !== 'mismatch');
        if (kept.length !== nodes.length) console.warn(`[VECTOR] ${nodes.length - kept.length} vector hit(s) excluded: projection content or owner differs from the current row (rows kept; reachable by text)`);
        return kept;
    }

    /**
     * Finds semantically similar nodes to the given existing node ID.
     */
    public async findSimilarNodes(nodeId: string, limit: number = 5): Promise<(MemoryNode & { similarity?: number })[]> {
        const node = await this.getNodeById(nodeId);
        if (!node?.embeddingIdentity || !node.embeddingVector) return [];
        const neighbors = await this.search(Array.from(node.embeddingVector), limit + 1, undefined, node.embeddingIdentity);
        return neighbors.filter(n => n.id !== nodeId).slice(0, limit);
    }

    public async searchByContent(textQuery: string, limit = 20, scope: MemoryScope = {}): Promise<MemoryNode[]> {
        if (!textQuery.trim()) return [];
        await this.ensureInitialized();
        const nodes = new Map<string, MemoryNode>();
        for (const [name, table] of [['legacy', this.legacyTable], ['v2', this.table]] as const) {
            if (!table) continue;
            const tableName = name === 'v2' ? 'memory_records_v2' : 'memory';
            const rows = await this.withCurrentTable(tableName, async () => {
                let current = (name === 'v2' ? this.table : this.legacyTable)!;
                if (!this.ftsReady.has(name)) {
                    // [FIX] FTS index builds conflict with the periodic
                    // compaction Rewrite (retryable commit conflict): rebase
                    // onto a fresh handle and retry, bounded. Without this,
                    // one conflict left the index unbuilt and EVERY content
                    // search retried - and failed - forever (prod 2026-10-23).
                    const maxAttempts = 3;
                    for (let attempt = 1; ; attempt++) {
                        try {
                            // Re-read the handle each attempt: a conflict
                            // rebase replaces this.table/legacyTable.
                            current = (name === 'v2' ? this.table : this.legacyTable)!;
                            await current.createIndex('content', { config: (await loadLanceRuntime()).Index.fts(), replace: true });
                            this.ftsReady.add(name);
                            break;
                        } catch (e) {
                            if (!LanceDbService.isRetryableCommitConflict(e) || attempt >= maxAttempts) throw e;
                            console.warn(`[LANCEDB] FTS createIndex conflict on '${tableName}' (attempt ${attempt}/${maxAttempts}); rebasing on fresh handle.`);
                            await this.reopenTable(tableName);
                        }
                    }
                }
                return current.query().where(scopeSql(scope)).fullTextSearch(textQuery).limit(limit * 3).toArray();
            });
            for (const row of rows) {
                const node = rowToNode(row);
                if (inScope(node, scope)) nodes.set(node.id, node);
            }
        }
        return [...nodes.values()].slice(0, limit);
    }

    /** Observation-only path: no initialization, optimization, FTS creation,
     * embedding, provider call, access update or corpus truncation. Caller-bounded results. Reads
     * existing canonical tables; legacy then v2, with v2 winning duplicate IDs. */
    public async getRecentObservations(tag:string|string[],limit:number,excludedIds:string[]=[]):Promise<MemoryNode[]>{
        const tags=Array.isArray(tag)?tag:[tag];
        if(!tags.length || !tags.every(t=>typeof t==='string' && t.length>0) || !Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error('Observation tags and bounded limit required');
        // Absence is an empty corpus; an unreadable or non-directory storage
        // path is not. This is a shape check, not protection against TOCTOU.
        let storage: fs.Stats;
        try { storage = fs.statSync(this.databasePath); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
        if (!storage.isDirectory()) throw new Error('Observation storage path must be a directory');
        const db=this.db??await (this.observationConnection??=loadLanceRuntime().then(runtime=>runtime.connect(this.databasePath)).catch(error=>{this.observationConnection=null;throw error;}));
        const names=await db.tableNames();
        const tables=[];
        for(const name of ['memory','memory_records_v2']){
            if(names.includes(name)){const table=await db.openTable(name);tables.push({name,table,version:await table.version()});}
        }
        const version=JSON.stringify(tables.map(t=>[t.name,t.version]));
        const key=JSON.stringify([tag,[...excludedIds].sort()]);
        const cached=this.observationCache.get(key);
        if(limit===1 && cached?.version===version)return cached.node ? [cached.node] : [];
        const excluded=new Set(excludedIds);
        const candidates=new Map<string,MemoryNode>();
        for(const {table} of tables){
            const total=await table.countRows();
            const page=scanPageRows();
            for(let offset=0;offset<total;offset+=page){
                const rows=await table.query().limit(page).offset(offset).toArray();
                for(const row of rows){
                    const node=rowToNode(row);
                    // Include all IDs before selecting tag so a v2 update can
                    // remove a tag present in the legacy row.
                    if(!excluded.has(node.id)&&tags.every(t=>node.tags.includes(t)))candidates.set(node.id,node);
                    else candidates.delete(node.id);
                }
            }
        }
        const selected=[...candidates.values()]
            .sort((a,b)=>b.timestamp-a.timestamp||a.id.localeCompare(b.id)).slice(0,limit);
        this.observationCache.clear(); // cache only latest query, never grow with requests
        if(limit===1)this.observationCache.set(key,{version,node:selected[0]??null});
        return selected;
    }

    public async getLatestObservation(tag:string,excludedIds:string[]=[]):Promise<MemoryNode|null>{
        return (await this.getRecentObservations(tag,1,excludedIds))[0]??null;
    }

    public async getAllNodes(): Promise<MemoryNode[]> {
        if (!this.table) await this.init();
        if (!this.table && !this.legacyTable) {
            console.warn("[LANCEDB] getAllNodes: Table not initialized.");
            return [];
        }
        try {
            const unique = new Map<string, MemoryNode>();
            for (const tableName of ['memory', 'memory_records_v2'] as const) {
                const rows = await this.withCurrentTable(tableName, async () => {
                    const current = (tableName === 'memory_records_v2' ? this.table : this.legacyTable);
                    if (!current) return [];
                    return current.query().limit(await current.countRows()).toArray();
                });
                for (const row of rows) { const node = rowToNode(row); unique.set(node.id, node); }
            }
            return [...unique.values()];
        } catch (e) {
            console.error("[LANCEDB] getAllNodes Failed", e);
            return [];
        }
    }

    public async getNodesByTier(tier: MemoryTier, limit: number = 1000): Promise<MemoryNode[]> {
        await this.ensureInitialized();
        return (await this.getAllNodes()).filter(n => n.tier === tier)
            .sort((a, b) => b.timestamp - a.timestamp).slice(0, limit);
    }

    // Helper to delete/cleanup if needed
    public async drop() {
        if (this.db) {
            await this.db.dropTable('memory');
            this.table = null;
        }
    }

    // --- UNIVERSAL KNOWLEDGE METHODS ---

    public async storeKnowledge(item: any): Promise<void> {
        if (!this.db) await this.init();
        if (!this.db) {
            console.error(`[LANCEDB] storeKnowledge REFUSED (db unavailable) for item ${item?.id ?? '?'} — explicit, not silent`);
            return;
        }
        // [Ticket W7] Every knowledge write MUST carry a valid embedding.
        // An empty/invalid vector was the latent schema poison: the first
        // record defines nothing now (explicit schema), but an invalid vector
        // would still violate the FixedSizeList(768) column on insert.
        const vec = item?.vector;
        if (!Array.isArray(vec) || vec.length !== KNOWLEDGE_VECTOR_DIM || !vec.every((n: any) => Number.isFinite(n))) {
            console.error(`[LANCEDB] storeKnowledge REFUSED for item ${item?.id ?? '?'}: vector must be ${KNOWLEDGE_VECTOR_DIM} finite numbers (got ${Array.isArray(vec) ? vec.length : 'non-array'})`);
            return;
        }
        await this.ensureKnowledgeTable();

        try {
            if (!this.knowledgeTable) {
                const tableNames = await this.db.tableNames();
                if (tableNames.includes('universal_knowledge')) {
                    this.knowledgeTable = await this.db.openTable('universal_knowledge');
                } else {
                    // Create Table
                    this.knowledgeTable = await this.db.createTable('universal_knowledge', [item]);
                    console.log("[LANCEDB] Created 'universal_knowledge' table.");
                    return;
                }
            }

            // Upsert
            try {
                const safeId = String(item.id).replace(/'/g, "''");
                await this.knowledgeTable.delete(`id = '${safeId}'`);
            } catch (e) {
                console.error("[LANCEDB] Knowledge Upsert deletion ignored:", e);
            }

            await this.knowledgeTable.add([item]);
            // console.log(`[LANCEDB] Stored Knowledge: ${item.path}`);

        } catch (error) {
            console.error(`[LANCEDB] Failed to store knowledge: ${item.path}`, error);
        }
    }

    public async searchKnowledge(queryVector: number[], limit: number = 5): Promise<any[]> {
        if (!this.knowledgeTable) {
            // Try to init if missing
            if (this.db) {
                const tableNames = await this.db.tableNames();
                if (tableNames.includes('universal_knowledge')) {
                    this.knowledgeTable = await this.db.openTable('universal_knowledge');
                }
            }
            if (!this.knowledgeTable) {
                console.warn("[LANCEDB] Knowledge table not ready.");
                return [];
            }
        }

        try {
            const adjustedVector = adjustVectorDimension(queryVector);
            const rowCount = await this.knowledgeTable.countRows();
            const pageRows = scanPageRows();
            let top: any[] = [];
            for (let offset = 0; offset < rowCount; offset += pageRows) {
                const page = await this.knowledgeTable.query().limit(pageRows).offset(offset).toArray();
                const pageRanked = rankByCosine(page as { vector: unknown }[], adjustedVector, limit);
                top = LanceDbService.mergeTopK(top, pageRanked as any, limit);
            }
            return top.map(({ _score, ...row }: any) => ({ ...row, _distance: 1 - _score }));
        } catch (e) {
            console.error("[LANCEDB] Knowledge Search Failed", e);
            return [];
        }
    }
}

export const lancedbService = new LanceDbService();
