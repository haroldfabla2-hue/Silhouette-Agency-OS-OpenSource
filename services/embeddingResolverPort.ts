// Port between memory persistence/search and the embedding provider. No product imports.
// Why: continuumMemory used to destructure exports of a dynamic import('./geminiService') while that module can still be
// evaluating (static cycle geminiService -> continuumMemory). Under vite-node that yields a partial namespace (TypeError);
// under native ESM the same import() waits for evaluation. The provider now registers ITSELF when its module has defined
// the resolver, and callers use only the registration, never the module namespace.
// Before registration the caller gets an explicit EMBEDDING_RESOLVER_NOT_READY (never a TypeError, never a fake vector,
// never a local model).
import type { EmbeddingIdentity } from './embeddingIdentity';

export type EmbeddingResult = { vector: number[]; identity: EmbeddingIdentity };
export type EmbeddingResolver = (text: string, opts?: { allowFallbackIdentity?: boolean; preReserved?: boolean }) => Promise<EmbeddingResult | null>;
/** Side-effect-free readiness of the REAL provider: never calls the network, never loads a model. */
export type ProviderAvailability = () => { available: boolean; reason: string | null };

export class EmbeddingResolverNotReady extends Error {
    readonly code = 'EMBEDDING_RESOLVER_NOT_READY';
    readonly loadError: string | null;
    constructor(loadError: string | null = null) { super('EMBEDDING_RESOLVER_NOT_READY'); this.loadError = loadError; }
}

/** Guard against waiting forever if the provider module never registers. It is NOT evidence about the cycle:
 * the services/server graph has no top-level await (grep), so a wait normally ends when the in-flight evaluation ends.
 * Configurable; 5 s has no empirical basis. */
export const DEFAULT_RESOLVER_READY_GUARD_MS = 5000;
function guardMs(): number {
    const n = Number(process.env.EMBEDDING_RESOLVER_READY_GUARD_MS);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_RESOLVER_READY_GUARD_MS;
}

let resolver: EmbeddingResolver | null = null;
let availability: ProviderAvailability | null = null;
let markReady: () => void = () => {};
const ready = new Promise<void>(resolve => { markReady = resolve; });
const registeredListeners: Array<() => void> = [];

export function registerEmbeddingResolver(next: EmbeddingResolver, probe?: ProviderAvailability): void {
    if (typeof next !== 'function') throw new Error('EMBEDDING_RESOLVER_INVALID');
    if (resolver && resolver !== next) throw new Error('EMBEDDING_RESOLVER_ALREADY_REGISTERED');
    const first = resolver === null;
    resolver = next;
    if (probe) availability = probe;
    markReady();
    // Listeners only SCHEDULE work (they must not run it inside module evaluation); a throwing listener never breaks registration.
    if (first) for (const l of registeredListeners.splice(0)) { try { l(); } catch (e) { console.error('[EMBEDDING-PORT] registration listener failed:', e); } }
}
export function embeddingResolverRegistered(): boolean { return resolver !== null; }
/** Runs once, the first time a resolver registers. Not called if it already registered. */
export function onEmbeddingResolverRegistered(listener: () => void): void { if (!resolver) registeredListeners.push(listener); }

/** Real readiness for recovery decisions: registered AND the provider reports it can answer. No network, no model load. */
export function probeEmbeddingProvider(): { ready: boolean; reason: string | null } {
    if (!resolver) return { ready: false, reason: 'EMBEDDING_RESOLVER_NOT_READY' };
    if (!availability) return { ready: true, reason: null };
    try { const a = availability(); return { ready: a.available, reason: a.available ? null : (a.reason ?? 'PROVIDER_UNAVAILABLE') }; }
    catch (e: any) { return { ready: false, reason: 'PROVIDER_PROBE_FAILED' }; }
}

/** Memory persistence and search policy: ONE identity space, never a substituted model (allowFallbackIdentity is always false).
 * Returns null when the real provider cannot answer. `load` only triggers the provider module's evaluation (for processes
 * that import memory without the server graph); its exports are never read. A failed load is reported at once with its error. */
export async function resolveEmbeddingStrict(text: string, opts?: { preReserved?: boolean; load?: () => Promise<unknown>; readyGuardMs?: number }): Promise<EmbeddingResult | null> {
    if (!resolver) {
        if (opts?.load) {
            try { await opts.load(); }
            catch (e: any) { throw new EmbeddingResolverNotReady(String(e?.message ?? e).slice(0, 200)); }
        }
        if (!resolver) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const guard = new Promise<void>(resolve => { timer = setTimeout(resolve, opts?.readyGuardMs ?? guardMs()); timer.unref?.(); });
            await Promise.race([ready, guard]);
            if (timer) clearTimeout(timer);
        }
        if (!resolver) throw new EmbeddingResolverNotReady(null);
    }
    return resolver(text, { preReserved: opts?.preReserved, allowFallbackIdentity: false });
}
