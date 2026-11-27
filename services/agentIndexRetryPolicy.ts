// Pure retry spacing for the in-memory agent index (semanticAgentSearch). No I/O, no clock access, no provider.
// After a pass that left agents without a vector, the next attempt waits: 1 min, 2, 4, 8 ... capped at 15 min. This bounds the embedding calls
// (quota) when the provider is down or limited, and still retries without a restart once it is back.
export const AGENT_INDEX_RETRY_BASE_MS = 60_000;
export const AGENT_INDEX_RETRY_MAX_MS = 15 * 60_000;
export function agentIndexRetryDelayMs(consecutiveFailedPasses: number): number {
    if (!Number.isFinite(consecutiveFailedPasses) || consecutiveFailedPasses < 1) return 0;
    const exp = Math.min(Math.floor(consecutiveFailedPasses) - 1, 20);
    return Math.min(AGENT_INDEX_RETRY_BASE_MS * 2 ** exp, AGENT_INDEX_RETRY_MAX_MS);
}
