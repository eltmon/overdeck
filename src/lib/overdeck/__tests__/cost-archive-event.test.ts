import { describe, expect, it } from 'vitest';
import { toCostArchiveEvent } from '../cost-archive-event.js';

describe('toCostArchiveEvent', () => {
  it('maps a Date ts to ISO, sourceFile to source, and keeps effort', () => {
    const ts = new Date('2026-12-05T10:00:00.000Z');
    const out = toCostArchiveEvent({
      ts,
      agentId: 'agent-pan-1',
      issueId: 'PAN-1',
      sessionType: 'work',
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      input: 10,
      output: 20,
      cacheRead: 30,
      cacheWrite: 40,
      cost: 0.5,
      requestId: 'req-1',
      sessionId: 'sess-1',
      sourceFile: '/tmp/session.jsonl',
      effort: 'high',
    });
    expect(out).toEqual({
      ts: '2026-12-05T10:00:00.000Z',
      type: 'cost',
      agentId: 'agent-pan-1',
      issueId: 'PAN-1',
      sessionType: 'work',
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      input: 10,
      output: 20,
      cacheRead: 30,
      cacheWrite: 40,
      cost: 0.5,
      requestId: 'req-1',
      sessionId: 'sess-1',
      source: '/tmp/session.jsonl',
      effort: 'high',
    });
    expect(out).not.toHaveProperty('sourceFile');
  });

  it('keeps a string ts and fills defaults for missing fields', () => {
    const out = toCostArchiveEvent({ ts: '2026-12-01T00:00:00Z' });
    expect(out).toEqual({
      ts: '2026-12-01T00:00:00Z',
      type: 'cost',
      agentId: 'unknown',
      issueId: 'UNKNOWN',
      sessionType: 'unknown',
      provider: 'unknown',
      model: 'unknown',
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    });
  });

  it('uses the current time when ts is missing', () => {
    const out = toCostArchiveEvent({});
    expect(typeof out.ts).toBe('string');
    expect(Number.isNaN(Date.parse(out.ts as string))).toBe(false);
  });
});

describe('toCostArchiveEvent accountKey (PAN-6056)', () => {
  it('keeps accountKey when the event has one and omits it otherwise', () => {
    expect(toCostArchiveEvent({ ts: '2026-12-05T00:00:00Z', accountKey: 'claude:pool' })).toMatchObject({
      accountKey: 'claude:pool',
    });
    expect(toCostArchiveEvent({ ts: '2026-12-05T00:00:00Z' })).not.toHaveProperty('accountKey');
  });
});

describe('toCostArchiveEvent cache durations and corrections (PAN-7459)', () => {
  it('keeps the four fields when set, also at 0, and writes no key for null or missing ones', () => {
    const fields = { cacheWrite1h: 0, contextTokens: 12, correction: 'cache-ttl', cacheWriteKnown: 30 };
    expect(toCostArchiveEvent({ ts: '2026-12-26T00:00:00Z', ...fields })).toMatchObject(fields);
    const plain = toCostArchiveEvent({ ts: '2026-12-26T00:00:00Z', cacheWrite1h: null, contextTokens: null });
    for (const key of Object.keys(fields)) expect(plain).not.toHaveProperty(key);
  });
});
