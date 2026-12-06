import { describe, expect, it } from 'vitest';

import { extractCostEventFromLine, extractCostEvents, type ClaudeLineContext } from '../claude-cost-lines.js';

function baseCtx(overrides: Partial<ClaudeLineContext> = {}): ClaudeLineContext {
  return { agentId: 'agent-pan-1', issueId: 'PAN-1', sessionType: 'work', sessionId: 'sess-1', ...overrides };
}

function assistantLine(requestId: string | undefined, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'assistant',
    ...(requestId !== undefined ? { requestId } : {}),
    timestamp: '2026-12-06T00:00:00.000Z',
    message: {
      model: 'claude-haiku-4-5',
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      ...extra,
    },
  });
}

describe('extractCostEventFromLine', () => {
  it('returns one event for a priced assistant line, carrying requestId, token counts and accountKey', () => {
    const event = extractCostEventFromLine(assistantLine('req-1'), baseCtx());

    expect(event).not.toBeNull();
    expect(event!.requestId).toBe('req-1');
    expect(event!.input).toBe(100);
    expect(event!.output).toBe(20);
    expect(event!.cacheRead).toBe(0);
    expect(event!.cacheWrite).toBe(0);
    expect(event!.accountKey).toBe('unknown');
  });

  it('returns null for a user line', () => {
    const line = JSON.stringify({ type: 'user', timestamp: '2026-12-06T00:00:00.000Z' });
    expect(extractCostEventFromLine(line, baseCtx())).toBeNull();
  });

  it('returns null for an all-zero usage line', () => {
    const line = JSON.stringify({
      type: 'assistant',
      requestId: 'req-zero',
      message: {
        model: 'claude-haiku-4-5',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    expect(extractCostEventFromLine(line, baseCtx())).toBeNull();
  });

  it('returns null for malformed JSON', () => {
    expect(extractCostEventFromLine('{not json', baseCtx())).toBeNull();
  });

  it('falls back to message.id when messageIdFallback is true and requestId is absent', () => {
    const line = assistantLine(undefined, { id: 'msg_k3a' });

    const withFallback = extractCostEventFromLine(line, baseCtx({ messageIdFallback: true }));
    expect(withFallback?.requestId).toBe('msg_k3a');

    const withoutFallback = extractCostEventFromLine(line, baseCtx());
    expect(withoutFallback?.requestId).toBeUndefined();
  });
});

describe('extractCostEvents', () => {
  it('returns exactly one event given one valid assistant line, one malformed line and one user line', () => {
    const content = [assistantLine('req-1'), '{not json', JSON.stringify({ type: 'user' })].join('\n');

    const events = extractCostEvents(content, 'agent-pan-1', 'PAN-1', 'work', 'sess-1');

    expect(events).toHaveLength(1);
    expect(events[0]!.requestId).toBe('req-1');
  });

  it('never sets messageIdFallback, so a missing requestId stays undefined', () => {
    const content = assistantLine(undefined, { id: 'msg_k3a' });

    const events = extractCostEvents(content, 'agent-pan-1', 'PAN-1', 'work', 'sess-1');

    expect(events).toHaveLength(1);
    expect(events[0]!.requestId).toBeUndefined();
  });
});
