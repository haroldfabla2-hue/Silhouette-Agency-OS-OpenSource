import { describe, it, expect } from 'vitest';
import { nextEmbeddingState, projectionMatchesContent, projectionMatchesRow, canFlipReady, identityToCarryOver, scopeAllows, canServeWithoutFreshnessCheck } from '../../services/embeddingStatePolicy';
import { agentIndexRetryDelayMs, AGENT_INDEX_RETRY_BASE_MS, AGENT_INDEX_RETRY_MAX_MS } from '../../services/agentIndexRetryPolicy';

// Pure decision functions only: no model, no provider, no vectors are created or faked. They show the DECISIONS; they do not show that LanceDB applies them
// to a real READY row or that a real in-flight embedding race is refused (both need a real vector and are declared as not demonstrable without a provider).
describe('nextEmbeddingState', () => {
  it('keeps READY only for a READY row with exactly the incoming content AND owner and no new vector', () => {
    expect(nextEmbeddingState({ embedding_state: 'READY', content: 'a', ownerId: 'u1' }, { content: 'a', ownerId: 'u1' }, false)).toBe('READY');
    expect(nextEmbeddingState({ embedding_state: 'READY', content: 'a', ownerId: 'system' }, { content: 'a' }, false)).toBe('READY');
  });
  it('a READY row with CHANGED content or CHANGED owner becomes pending (the projection was made from other text or under another owner)', () => {
    expect(nextEmbeddingState({ embedding_state: 'READY', content: 'a', ownerId: 'u1' }, { content: 'b', ownerId: 'u1' }, false)).toBe('EMBEDDING_PENDING');
    expect(nextEmbeddingState({ embedding_state: 'READY', content: 'a', ownerId: 'u1' }, { content: 'a', ownerId: 'u2' }, false)).toBe('EMBEDDING_PENDING');
  });
  it('never invents READY: new row, pending row, unknown state, unreadable prior content or owner, prior unknown (failed read)', () => {
    expect(nextEmbeddingState(null, { content: 'a' }, false)).toBe('EMBEDDING_PENDING');
    expect(nextEmbeddingState(undefined, { content: 'a' }, false)).toBe('EMBEDDING_PENDING');
    expect(nextEmbeddingState({ embedding_state: 'EMBEDDING_PENDING', content: 'a', ownerId: 'u1' }, { content: 'a', ownerId: 'u1' }, false)).toBe('EMBEDDING_PENDING');
    expect(nextEmbeddingState({ embedding_state: 'weird', content: 'a', ownerId: 'u1' }, { content: 'a', ownerId: 'u1' }, false)).toBe('EMBEDDING_PENDING');
    expect(nextEmbeddingState({ embedding_state: 'READY', ownerId: 'u1' }, { content: 'a', ownerId: 'u1' }, false)).toBe('EMBEDDING_PENDING');
    expect(nextEmbeddingState({ embedding_state: 'READY', content: 'a' }, { content: 'a', ownerId: 'u1' }, false)).toBe('EMBEDDING_PENDING');
  });
  it('a write that carries a projectable vector is pending until projection flips it', () => {
    expect(nextEmbeddingState({ embedding_state: 'READY', content: 'a', ownerId: 'u1' }, { content: 'a', ownerId: 'u1' }, true)).toBe('EMBEDDING_PENDING');
  });
});
describe('projection freshness', () => {
  it('content: match, proven mismatch, unverifiable (never treated as stale)', () => {
    expect(projectionMatchesContent(JSON.stringify({ content: 'a' }), 'a')).toBe('match');
    expect(projectionMatchesContent(JSON.stringify({ content: 'a' }), 'b')).toBe('mismatch');
    expect(projectionMatchesContent('not json', 'a')).toBe('unverifiable');
    expect(projectionMatchesContent(JSON.stringify({ other: 1 }), 'a')).toBe('unverifiable');
    expect(projectionMatchesContent(undefined, 'a')).toBe('unverifiable');
  });
  it('owner is part of coherence: a readable owner that differs is a proven mismatch even when content matches; unreadable owner alone is not', () => {
    const j = JSON.stringify({ content: 'a' });
    expect(projectionMatchesRow({ json_data: j, ownerId: 'u1' }, { content: 'a', ownerId: 'u1' })).toBe('match');
    expect(projectionMatchesRow({ json_data: j, ownerId: 'u1' }, { content: 'a', ownerId: 'u2' })).toBe('mismatch');
    expect(projectionMatchesRow({ json_data: j, ownerId: 'system' }, { content: 'a' })).toBe('match');
    expect(projectionMatchesRow({ json_data: j }, { content: 'a', ownerId: 'u2' })).toBe('match');
    expect(projectionMatchesRow({ json_data: 'x', ownerId: 'u1' }, { content: 'a', ownerId: 'u1' })).toBe('match');
    expect(projectionMatchesRow({ json_data: 'x' }, { content: 'a' })).toBe('unverifiable');
    expect(projectionMatchesRow({ json_data: JSON.stringify({ content: 'old' }), ownerId: 'u1' }, { content: 'a', ownerId: 'u1' })).toBe('mismatch');
  });
});
describe('READY flip after an embedding in flight', () => {
  it('flips only if the canonical row is still the exact content and owner that was embedded', () => {
    expect(canFlipReady({ content: 'a', ownerId: 'u1' }, { content: 'a', ownerId: 'u1' })).toBe(true);
    expect(canFlipReady({ content: 'b', ownerId: 'u1' }, { content: 'a', ownerId: 'u1' })).toBe(false);
    expect(canFlipReady({ content: 'a', ownerId: 'u2' }, { content: 'a', ownerId: 'u1' })).toBe(false);
    expect(canFlipReady(null, { content: 'a' })).toBe(false);
    expect(canFlipReady({ ownerId: 'u1' }, { content: 'a', ownerId: 'u1' })).toBe(false);
  });
});
describe('identity carried over a kept READY', () => {
  it('only when the incoming node has none and the prior canonical json has a readable one', () => {
    const id = { model: 'm', version: '1', dimension: 3 };
    expect(identityToCarryOver({}, JSON.stringify({ embeddingIdentity: id }))).toEqual(id);
    expect(identityToCarryOver({ embeddingIdentity: id }, JSON.stringify({ embeddingIdentity: { model: 'x' } }))).toBe(null);
    expect(identityToCarryOver({}, 'not json')).toBe(null);
    expect(identityToCarryOver({}, JSON.stringify({ a: 1 }))).toBe(null);
    expect(identityToCarryOver({}, undefined)).toBe(null);
  });
});
describe('agentIndexRetryDelayMs', () => {
  it('no wait before any failure, doubles from the base, and is capped', () => {
    expect(agentIndexRetryDelayMs(0)).toBe(0);
    expect(agentIndexRetryDelayMs(1)).toBe(AGENT_INDEX_RETRY_BASE_MS);
    expect(agentIndexRetryDelayMs(2)).toBe(2 * AGENT_INDEX_RETRY_BASE_MS);
    expect(agentIndexRetryDelayMs(3)).toBe(4 * AGENT_INDEX_RETRY_BASE_MS);
    expect(agentIndexRetryDelayMs(50)).toBe(AGENT_INDEX_RETRY_MAX_MS);
    expect(agentIndexRetryDelayMs(Number.NaN)).toBe(0);
  });
});
describe('scopeAllows (owner isolation of vector hits, no I/O)', () => {
  it('a recognised owner scope admits that owner and system only; a changed owner is outside the old scope', () => {
    expect(scopeAllows('alice', 'alice')).toBe(true);
    expect(scopeAllows('alice', 'system')).toBe(true);
    expect(scopeAllows('alice', undefined)).toBe(true); // unreadable owner normalizes to system
    expect(scopeAllows('alice', 'bob')).toBe(false);
  });
  it('without a recognised scope nothing is enforced here (the SQL filter already was)', () => {
    expect(scopeAllows(undefined, 'bob')).toBe(true);
    expect(scopeAllows(null, 'bob')).toBe(true);
  });
});
describe('canServeWithoutFreshnessCheck (N9: an unrecognised filter must not be served unchecked)', () => {
  it('serves when the owner scope was recognised or when there is no unrecognised filter', () => {
    expect(canServeWithoutFreshnessCheck('alice', true)).toBe(true);
    expect(canServeWithoutFreshnessCheck(undefined, false)).toBe(true);
    expect(canServeWithoutFreshnessCheck(null, false)).toBe(true);
  });
  it('does not serve a present but unrecognised filter (null scope with a filter): fail closed', () => {
    expect(canServeWithoutFreshnessCheck(null, true)).toBe(false);
    expect(canServeWithoutFreshnessCheck(undefined, true)).toBe(false);
  });
});
