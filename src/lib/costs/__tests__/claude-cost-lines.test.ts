import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { extractCostEventsFromLine, extractCostEvents, type ClaudeLineContext } from '../claude-cost-lines.js';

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

describe('extractCostEventsFromLine', () => {
  it('returns one event for a priced assistant line, carrying requestId, token counts and accountKey', () => {
    const [event, ...rest] = extractCostEventsFromLine(assistantLine('req-1'), baseCtx());

    expect(rest).toEqual([]);
    expect(event!.requestId).toBe('req-1');
    expect(event!.input).toBe(100);
    expect(event!.output).toBe(20);
    expect(event!.cacheRead).toBe(0);
    expect(event!.cacheWrite).toBe(0);
    expect(event!.accountKey).toBe('unknown');
  });

  it('returns nothing for a user line', () => {
    const line = JSON.stringify({ type: 'user', timestamp: '2026-12-06T00:00:00.000Z' });
    expect(extractCostEventsFromLine(line, baseCtx())).toEqual([]);
  });

  it('returns nothing for an all-zero usage line', () => {
    const line = JSON.stringify({
      type: 'assistant',
      requestId: 'req-zero',
      message: {
        model: 'claude-haiku-4-5',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    });
    expect(extractCostEventsFromLine(line, baseCtx())).toEqual([]);
  });

  it('returns nothing for malformed JSON', () => {
    expect(extractCostEventsFromLine('{not json', baseCtx())).toEqual([]);
  });

  it('falls back to message.id when messageIdFallback is true and requestId is absent', () => {
    const line = assistantLine(undefined, { id: 'msg_k3a' });

    const [withFallback] = extractCostEventsFromLine(line, baseCtx({ messageIdFallback: true }));
    expect(withFallback?.requestId).toBe('msg_k3a');

    const [withoutFallback] = extractCostEventsFromLine(line, baseCtx());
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

describe('advisor calls and cache-write durations (PAN-7459)', () => {
  const rawLines = readFileSync(join(__dirname, 'fixtures', 'claude', 'advisor-session.jsonl'), 'utf-8').trim().split('\n');

  function fixtureEvents(ctx = baseCtx()) {
    const seen = new Set<string>();
    return rawLines.flatMap((line) => extractCostEventsFromLine(line, ctx)).filter((event) => {
      if (seen.has(event.requestId!)) return false;
      seen.add(event.requestId!);
      return true;
    });
  }

  it('returns 7 requests and 1 advisor call that cost $2.8061 together', () => {
    expect(rawLines.length).toBeGreaterThan(8);
    const events = fixtureEvents();
    const requests = events.filter((event) => event.sessionType !== 'advisor');
    const advisor = events.filter((event) => event.sessionType === 'advisor');
    const sum = (list: typeof events) => list.reduce((total, event) => total + event.cost, 0);

    expect(requests).toHaveLength(7);
    // Each event is rounded to 6 decimals, so the sums may differ from the unrounded $1.378983 and $2.806103 by 1e-6.
    expect(sum(requests)).toBeCloseTo(1.378983, 5);
    expect(advisor).toHaveLength(1);
    expect(advisor[0]).toMatchObject({
      model: 'claude-fable-5-2', provider: 'anthropic', input: 148425, output: 5993, cost: 1.42712,
      requestId: 'req_011CiJNn9kQK6mdZNonQxiGV#advisor-1', issueId: 'PAN-1', agentId: 'agent-pan-1', sessionId: 'sess-1',
    });
    expect(sum(events)).toBeCloseTo(2.806103, 5);
    expect(events.reduce((total, event) => total + event.cacheWrite, 0)).toBe(128583);
    expect(events.reduce((total, event) => total + event.cacheWrite1h!, 0)).toBe(127992);
  });

  it('agrees with a separate count over the raw JSON', () => {
    /** USD per million tokens: input, output, cache read, 5-minute write, 1-hour write. */
    const prices: Record<string, number[]> = {
      'claude-opus-5-6': [4, 20, 0.2, 5, 8],
      'claude-fable-5-2': [8, 40, 0.2, 10, 16],
    };
    const requests = new Map<string, any>();
    for (const line of rawLines) {
      const entry = JSON.parse(line);
      requests.set(entry.requestId, entry.message);
    }
    let total = 0;
    for (const message of requests.values()) {
      for (const step of message.usage.iterations) {
        const price = prices[step.model ?? message.model]!;
        total += step.input_tokens * price[0]! + step.output_tokens * price[1]! + step.cache_read_input_tokens * price[2]!
          + step.cache_creation.ephemeral_5m_input_tokens * price[3]! + step.cache_creation.ephemeral_1h_input_tokens * price[4]!;
      }
    }
    expect(total / 1e6).toBeCloseTo(2.806103, 6);
    expect(fixtureEvents().reduce((sum, event) => sum + event.cost, 0)).toBeCloseTo(total / 1e6, 5);
  });

  it('stores the context of the last step for main transcripts only, never for the advisor', () => {
    const request = 'req_011CiJNn9kQK6mdZNonQxiGV';
    const main = fixtureEvents();
    expect(main.find((event) => event.requestId === request)?.contextTokens).toBe(2 + 147932 + 591);
    expect(main.find((event) => event.sessionType === 'advisor')).not.toHaveProperty('contextTokens');
    for (const event of fixtureEvents(baseCtx({ messageIdFallback: true }))) expect(event).not.toHaveProperty('contextTokens');
  });

  it('leaves cacheWrite1h out when the transcript does not record the duration', () => {
    const line = assistantLine('req-old', { usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 1000 } });
    expect(extractCostEventsFromLine(line, baseCtx())[0]).not.toHaveProperty('cacheWrite1h');
  });

  it('names an advisor call after message.id when the line has no requestId', () => {
    const line = assistantLine(undefined, {
      id: 'msg_1',
      usage: { input_tokens: 1, output_tokens: 1, iterations: [{ type: 'advisor_message', model: 'claude-fable-5-2', input_tokens: 5, output_tokens: 5 }] },
    });
    expect(extractCostEventsFromLine(line, baseCtx()).map((event) => event.requestId)).toEqual([undefined, 'msg_1#advisor-1']);
  });
});
