/**
 * PAN-6056 WI-6: the Claude and Pi reconcilers record events for models with
 * no price row at stored cost 0, so read-time pricing can price them later.
 */
import { describe, expect, it } from 'vitest';

import { calculateCost, getPricing } from '../../cost.js';
import { extractCostEvents, extractPiCostEvents } from '../reconciler.js';

function claudeLine(model: string, requestId: string): string {
  return JSON.stringify({
    type: 'assistant',
    requestId,
    timestamp: '2026-12-05T10:00:00Z',
    message: { model, usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 } },
  });
}

function piLine(provider: string, model: string, id: string): string {
  return JSON.stringify({
    type: 'message',
    id,
    timestamp: '2026-12-05T10:00:00Z',
    message: { role: 'assistant', provider, model, usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0 }, responseId: `resp-${id}` },
  });
}

describe('Claude reconciler unpriced models', () => {
  it('records an unknown model at cost 0 with its token counts', () => {
    const events = extractCostEvents(claudeLine('claude-future-9', 'r1'), 'agent-pan-1', 'PAN-1', 'work', 's1');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ model: 'claude-future-9', cost: 0, input: 1200, output: 300, cacheRead: 400, cacheWrite: 50 });
    expect(events[0]!.warnings).toEqual([expect.objectContaining({ type: 'unpriced-model', model: 'claude-future-9' })]);
  });

  it('leaves a priced model unchanged', () => {
    const [event] = extractCostEvents(claudeLine('claude-sonnet-4-6', 'r2'), 'agent-pan-1', 'PAN-1', 'work', 's1');
    const pricing = getPricing('anthropic', 'claude-sonnet-4-6')!;
    expect(event!.cost).toBe(calculateCost({ inputTokens: 1200, outputTokens: 300, cacheReadTokens: 400, cacheWriteTokens: 50, cacheTTL: '5m' }, pricing));
    expect(event!.cost).toBeGreaterThan(0);
    expect(event!.warnings).toBeUndefined();
  });
});

describe('Pi reconciler unpriced models', () => {
  it('records an unknown model at cost 0 with an unpriced-model warning', () => {
    const [event] = extractPiCostEvents(piLine('mystery', 'future-model-1', 'a'), 'agent-pan-1', 'PAN-1', 'work', 's1');
    expect(event).toMatchObject({ model: 'future-model-1', cost: 0, input: 900, output: 100 });
    expect(event!.warnings).toEqual([expect.objectContaining({ type: 'unpriced-model', model: 'future-model-1' })]);
  });

  it('leaves a priced model unchanged and without warnings', () => {
    const [event] = extractPiCostEvents(piLine('zai', 'glm-5.2', 'b'), 'agent-pan-1', 'PAN-1', 'work', 's1');
    const pricing = getPricing('custom', 'glm-5.2')!;
    expect(event!.cost).toBe(calculateCost({ inputTokens: 900, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, cacheTTL: '5m' }, pricing));
    expect(event!.warnings).toBeUndefined();
  });
});
