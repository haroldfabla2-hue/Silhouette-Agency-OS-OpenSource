// Pure decisions about the embedding state of a canonical memory row. No I/O, no model, no vectors are created here.
// Why: lancedbService.toRecord used to stamp EMBEDDING_PENDING on EVERY write, so re-storing an unchanged READY row (graph re-sync, janitor upsert,
// recall bookkeeping, promotion) degraded it to PENDING for nothing, and a CONTENT or OWNER change left an old projection that still ranked results
// (the projection row carries the owner and the ANN index filters by it, so owner is part of coherence, not only content).

export type PriorRow = { embedding_state?: string | null; content?: string | null; ownerId?: string | null } | null | undefined;
export const normalizeOwner = (o: unknown): string => (typeof o === 'string' && o.length ? o : 'system');

/** State for the canonical row being written.
 *  - A write that carries a projectable vector is PENDING here: projectEmbedding flips it to READY after the projection row is written.
 *  - READY is kept only when the stored row is READY AND its content AND owner are exactly the incoming ones (the existing projection was made from this
 *    text, under this owner). A prior row whose owner is unreadable never keeps READY.
 *  - Everything else (new row, PENDING row, changed content or owner, unknown state, prior unknown because its read failed) is PENDING. READY is never invented. */
export function nextEmbeddingState(prior: PriorRow, incoming: { content: string; ownerId?: string | null }, writeCarriesProjectableVector: boolean): 'READY' | 'EMBEDDING_PENDING' {
    if (writeCarriesProjectableVector) return 'EMBEDDING_PENDING';
    if (prior && prior.embedding_state === 'READY' && typeof prior.content === 'string' && prior.content === incoming.content
        && typeof prior.ownerId === 'string' && normalizeOwner(prior.ownerId) === normalizeOwner(incoming.ownerId)) return 'READY';
    return 'EMBEDDING_PENDING';
}

/** Does a projection row describe the CURRENT canonical row? Content comes from the projection's json_data (written by projectEmbedding from the node at
 *  projection time); the owner from the projection's own ownerId column. 'mismatch' is PROVEN staleness (readable content differs, or a readable owner differs).
 *  'unverifiable' (nothing readable to compare) is never treated as stale. */
export function projectionMatchesRow(proj: { json_data?: unknown; ownerId?: unknown }, current: { content: string; ownerId?: string | null }): 'match' | 'mismatch' | 'unverifiable' {
    let contentResult: 'match' | 'mismatch' | 'unverifiable' = 'unverifiable';
    if (typeof proj.json_data === 'string') {
        try { const p = JSON.parse(proj.json_data); if (p && typeof p.content === 'string') contentResult = p.content === current.content ? 'match' : 'mismatch'; } catch { /* unreadable */ }
    }
    let ownerResult: 'match' | 'mismatch' | 'unverifiable' = 'unverifiable';
    if (typeof proj.ownerId === 'string') ownerResult = normalizeOwner(proj.ownerId) === normalizeOwner(current.ownerId) ? 'match' : 'mismatch';
    if (contentResult === 'mismatch' || ownerResult === 'mismatch') return 'mismatch';
    return contentResult === 'match' || ownerResult === 'match' ? 'match' : 'unverifiable';
}
/** Kept for callers/tests that compare content only. */
export function projectionMatchesContent(projectionJson: unknown, currentContent: string): 'match' | 'mismatch' | 'unverifiable' {
    return projectionMatchesRow({ json_data: projectionJson }, { content: currentContent });
}

/** After a projection (embedded from `projected`) is written, may the canonical row be flipped to READY? Only if the canonical row is STILL that exact
 *  content and owner. If the row changed (or vanished) while the embedding was in flight, the flip is refused: the row stays PENDING and the backfill
 *  (which takes PENDING rows) re-embeds the current text; the stale projection is excluded from semantic hits meanwhile. */
export function canFlipReady(current: { content?: string | null; ownerId?: string | null } | null | undefined, projected: { content: string; ownerId?: string | null }): boolean {
    return !!current && typeof current.content === 'string' && current.content === projected.content && normalizeOwner(current.ownerId) === normalizeOwner(projected.ownerId);
}

/** When READY is kept and the incoming node lacks an embeddingIdentity, the stored identity (read from the prior canonical json) is carried over, so the
 *  canonical json never loses the identity of a projection that is still valid. Returns the identity to add, or null. */
export function identityToCarryOver(incoming: { embeddingIdentity?: unknown }, priorJson: unknown): unknown | null {
    if (incoming.embeddingIdentity || typeof priorJson !== 'string') return null;
    try { const p = JSON.parse(priorJson); return p && p.embeddingIdentity ? p.embeddingIdentity : null; } catch { return null; }
}

/** Owner scope of a vector search ('string' = the recognised owner-scope filter, i.e. that owner plus 'system'; undefined/null = no checkable scope).
 *  A hit is the CURRENT canonical row, so its CURRENT owner must be inside the scope. Unknown scopes are not enforced here (the SQL filter already was). */
export function scopeAllows(scope: string | null | undefined, ownerId: string | null | undefined): boolean {
    if (typeof scope !== 'string') return true;
    const o = normalizeOwner(ownerId);
    return o === scope || o === 'system';
}

/** Whether a vector search may serve its hits when the content/owner freshness check of the projections could NOT be read.
 *  Only a recognised owner scope was already enforced against the CURRENT owner without I/O (see scopeAllows), and a search with no filter at all has nothing to enforce.
 *  A filter that is present but NOT recognised ran only against the PROJECTION, which can be stale after an owner change: without the freshness check its hits cannot be
 *  trusted, so they are not served (fail closed; rows are kept and stay reachable by text). */
export function canServeWithoutFreshnessCheck(scope: string | null | undefined, unrecognisedFilter: boolean): boolean {
    if (typeof scope === 'string') return true;
    return !unrecognisedFilter;
}

/** N10 (hypothetical, legacy rows only): the pending list is hydrated from json_data, but the projection is only written if the COLUMNS (content/owner) still match
 *  the hydrated node (canFlipReady). A legacy row whose json_data and columns disagree would be embedded (a provider attempt), refused as 'skipped', and retried forever.
 *  A row is self-consistent when its json_data content and owner equal its own columns, with the same normalisation canFlipReady uses. Pure: no I/O, writes nothing. */
export function rowSelfConsistent(columns: { content?: unknown; ownerId?: unknown } | null | undefined, node: { content?: unknown; ownerId?: unknown } | null | undefined): boolean {
    if (!columns || !node) return false;
    if (typeof columns.content !== 'string' || typeof node.content !== 'string') return false;
    return columns.content === node.content && normalizeOwner(columns.ownerId) === normalizeOwner(node.ownerId);
}

/** NOT WIRED (no caller, on purpose). Decision for a future orphan-projection sweep: which projection ids may be removed. It is deliberately conservative and is NOT
 *  safe to run across processes (the write queue is per process; an id recreated between the two reads cannot be told from an orphan). Until a real cross-process
 *  exclusion exists and is verified it must stay unwired. Preconditions it enforces (fail closed: returns [] and a reason, never a partial list):
 *  the projection ids were read BEFORE the canonical ids, the canonical read is complete (rows read === count), both canonical tables (v2 and, if it exists, legacy) were
 *  readable and not recreated, and the candidate set is small (absolute cap and share of the projection). */
export function orphanProjectionIds(input: {
    projectionIds: string[]; canonicalIds: string[]; projectionReadFirst: boolean; canonicalComplete: boolean; legacyExpected: boolean; legacyRead: boolean;
    canonicalRecreated: boolean; maxAbsolute: number; maxShare: number;
}): { ids: string[]; reason: string | null } {
    if (!input.projectionReadFirst) return { ids: [], reason: 'READ_ORDER' };
    if (!input.canonicalComplete) return { ids: [], reason: 'CANONICAL_INCOMPLETE' };
    if (input.legacyExpected && !input.legacyRead) return { ids: [], reason: 'LEGACY_UNREAD' };
    if (input.canonicalRecreated) return { ids: [], reason: 'CANONICAL_RECREATED' };
    const canon = new Set(input.canonicalIds);
    const ids = [...new Set(input.projectionIds)].filter(id => !canon.has(id));
    const total = new Set(input.projectionIds).size;
    if (ids.length > input.maxAbsolute || (total > 0 && ids.length / total > input.maxShare)) return { ids: [], reason: 'TOO_MANY_CANDIDATES' };
    return { ids, reason: null };
}

/** Read-side survivor selection (pure ordering logic, no I/O of its own). `ids` are candidates in ranking order. They are taken in batches: the first batch has `limit`
 *  ids, later batches only the number still MISSING. `fetchBatch` hydrates and filters one batch and returns the survivors in that batch's order (the caller owns
 *  every real read and filter). Duplicate ids are skipped, the result never exceeds `limit`, and a non-finite or <= 0 limit returns empty without calling fetchBatch.
 *  `exhausted` is true when the candidates ran out before `limit` survivors existed; `dropped` counts candidates that did not survive. */
export async function collectSurvivors<T extends { id: string }>(ids: string[], limit: number, fetchBatch: (batch: string[]) => Promise<T[]>): Promise<{ out: T[]; exhausted: boolean; dropped: number }> {
    if (!Number.isFinite(limit) || limit <= 0) return { out: [], exhausted: false, dropped: 0 };
    const want = Math.floor(limit);
    const out: T[] = []; const seen = new Set<string>();
    let i = 0; let dropped = 0;
    while (i < ids.length && out.length < want) {
        const size = out.length === 0 && i === 0 ? want : want - out.length;
        const batch: string[] = [];
        while (i < ids.length && batch.length < size) { const id = ids[i++]; if (!seen.has(id)) { seen.add(id); batch.push(id); } }
        if (!batch.length) break;
        const kept = await fetchBatch(batch);
        dropped += batch.length - kept.length;
        out.push(...kept);
    }
    return { out: out.slice(0, want), exhausted: out.length < want && i >= ids.length, dropped };
}

/** Candidate cap for one vector search: never below `limit`, 4x limit clamped to 200..1000. Cost is the ranking size (ANN k / exact top-k), NOT measured here. */
export function searchCandidateCapFor(limit: number): number {
    return Math.max(limit, Math.min(1000, Math.max(200, limit * 4)));
}
