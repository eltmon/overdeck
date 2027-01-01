/**
 * PAN-4641 WI-3 — a conversation's usage-limit state and the outcome of a
 * scheduled delivery, read from injected transcript tails.
 */
import { describe, expect, it } from 'vitest';

import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { UsageLimitHoldEntry, UsageLimitHoldSnapshot } from '@overdeck/contracts';

import {
  accountLimitFromHold,
  conversationSupportsScheduledMessages,
  deliveryOutcomeFromTranscriptTail,
  harnessHasUsageLimitReader,
  readConversationUsageLimit,
  readDeliveryOutcome,
  transcriptEndsOnUsageLimit,
  usageLimitDetectionFor,
  type UsageLimitDeps,
} from '../conversation-usage-limit.js';
import type { LegacyConversation } from '../conversations.js';

function conv(overrides: Partial<LegacyConversation> = {}): LegacyConversation {
  return { name: 'conv-x', harness: 'claude-code', origin: 'local', ...overrides } as LegacyConversation;
}

function jsonl(records: ReadonlyArray<unknown>): string {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

function textOf(text: string): ReadonlyArray<{ type: 'text'; text: string }> {
  return [{ type: 'text', text }];
}

function limitRecord(timestamp: string, resetsAt = 1788354000): Record<string, unknown> {
  return {
    type: 'assistant',
    timestamp,
    isApiErrorMessage: true,
    apiErrorStatus: 429,
    error: 'rate_limit',
    quotaLimits: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' },
    message: { role: 'assistant', content: textOf("You've hit your session limit · resets 9am (America/New_York)") },
  };
}

function reply(timestamp: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'assistant', timestamp, message: { role: 'assistant', content: textOf('Done.') }, ...extra };
}

function userRecord(timestamp: string): Record<string, unknown> {
  return { type: 'user', timestamp, message: { role: 'user', content: 'continue' } };
}

function deps(text: string, now: number): UsageLimitDeps {
  return {
    resolveSessionFile: async () => '/fake/session.jsonl',
    readTail: async () => ({ text, cutFirstLine: false }),
    now: () => now,
  };
}

const RESET_MS = 1788354000 * 1000; // 2026-09-02T13:00:00Z

describe('readConversationUsageLimit', () => {
  const tail = jsonl([userRecord('2026-09-02T09:00:00.000Z'), limitRecord('2026-09-02T09:00:05.000Z')]);

  it('reports limited with a future reset', async () => {
    expect(await readConversationUsageLimit(conv(), deps(tail, RESET_MS - 60_000))).toEqual({
      limited: true,
      resetsAt: '2026-09-02T13:00:00.000Z',
      window: 'five_hour',
      source: 'quota-limits',
      errorAt: '2026-09-02T09:00:05.000Z',
    });
  });

  it('reports limited: false once the reset has passed', async () => {
    expect(await readConversationUsageLimit(conv(), deps(tail, RESET_MS + 1)))
      .toMatchObject({ limited: false, resetsAt: '2026-09-02T13:00:00.000Z' });
  });

  it('returns null for a normal last turn', async () => {
    const normal = jsonl([limitRecord('2026-09-02T09:00:05.000Z'), userRecord('2026-09-02T13:01:00.000Z'), reply('2026-09-02T13:01:05.000Z')]);
    expect(await readConversationUsageLimit(conv(), deps(normal, RESET_MS))).toBeNull();
  });

  it('returns null for a harness without detection, and for Kimi Code, without reading a transcript', async () => {
    let reads = 0;
    const counting: UsageLimitDeps = { ...deps(tail, RESET_MS), readTail: async () => { reads += 1; return { text: tail, cutFirstLine: false }; } };
    expect(await readConversationUsageLimit(conv({ harness: 'pi' }), counting)).toBeNull();
    expect(await readConversationUsageLimit(conv({ harness: 'kimi-code' }), counting)).toBeNull();
    expect(await readConversationUsageLimit(conv({ origin: 'vault' }), counting)).toBeNull();
    expect(reads).toBe(0);
  });

  it('PAN-4918 D-12: transcriptEndsOnUsageLimit is false for Kimi Code without reading, and true for a limit tail', async () => {
    let reads = 0;
    const readTail = async () => { reads += 1; return { text: tail, cutFirstLine: false }; };
    expect(await transcriptEndsOnUsageLimit('kimi-code', '/fake/session.jsonl', readTail)).toBe(false);
    expect(reads).toBe(0);
    expect(await transcriptEndsOnUsageLimit('claude-code', '/fake/session.jsonl', readTail)).toBe(true);
    const resumed = jsonl([limitRecord('2026-09-02T09:00:05.000Z'), userRecord('2026-09-02T09:10:00.000Z')]);
    expect(await transcriptEndsOnUsageLimit('claude-code', '/fake/session.jsonl', async () => ({ text: resumed, cutFirstLine: false }))).toBe(false);
  });

  // PAN-6057 reader-registry.ac3
  it('reads a Codex conversation from its rollout', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/codex-usage-limit-rollout.jsonl', import.meta.url));
    const codexDeps: UsageLimitDeps = { resolveSessionFile: async () => fixture, now: () => Date.parse('2026-09-02T14:00:00.000Z') };
    expect(await readConversationUsageLimit(conv({ harness: 'codex' }), codexDeps)).toEqual({
      limited: true,
      resetsAt: new Date(1788374899 * 1000).toISOString(),
      window: 'five_hour',
      source: 'rollout-rate-limits',
      errorAt: '2026-09-02T13:58:53.815Z',
    });
  });

  // PAN-6057 reader-registry.ac4
  it('reads an ACP conversation ending in a limit prompt_failed', async () => {
    const acpTail = jsonl([
      { timestamp: '2026-09-02T09:00:00.000Z', role: 'user', content: 'hi', event: 'prompt_queued' },
      { timestamp: '2026-09-02T09:00:05.000Z', role: 'system', content: 'Usage limit reached for this plan.', event: 'prompt_failed' },
    ]);
    expect(await readConversationUsageLimit(conv({ harness: 'opencode' }), deps(acpTail, RESET_MS))).toEqual({
      limited: true,
      resetsAt: null,
      window: null,
      source: null,
      errorAt: '2026-09-02T09:00:05.000Z',
    });
  });

  // PAN-6057 reader-registry.ac1
  it('maps harnesses to their detection kind', () => {
    expect(usageLimitDetectionFor('claude-code')).toBe('claude');
    expect(usageLimitDetectionFor('codex')).toBe('codex');
    expect(usageLimitDetectionFor('opencode')).toBe('acp');
    expect(usageLimitDetectionFor('grok')).toBe('acp');
    expect(usageLimitDetectionFor('kimi-code')).toBe('kimi-pane');
    expect(usageLimitDetectionFor('pi')).toBeNull();
    expect(harnessHasUsageLimitReader('codex')).toBe(true);
    expect(harnessHasUsageLimitReader('pi')).toBe(false);
  });

  // PAN-6057 reader-registry.ac2
  it('refuses scheduling for codex conversations and vault browse copies', () => {
    expect(conversationSupportsScheduledMessages(conv())).toBe(true);
    expect(conversationSupportsScheduledMessages(conv({ harness: 'codex' }))).toBe(false);
    expect(conversationSupportsScheduledMessages(conv({ origin: 'vault' }))).toBe(false);
  });
});

describe('deliveryOutcomeFromTranscriptTail', () => {
  const sentAtMs = Date.parse('2026-09-02T13:01:00.000Z');

  it('is waiting when only the pasted user record is newer', () => {
    const text = jsonl([limitRecord('2026-09-02T09:00:05.000Z'), userRecord('2026-09-02T13:01:01.000Z')]);
    expect(deliveryOutcomeFromTranscriptTail(text, false, sentAtMs)).toEqual({ kind: 'waiting' });
  });

  it('is waiting when nothing is newer than the paste', () => {
    const text = jsonl([limitRecord('2026-09-02T09:00:05.000Z')]);
    expect(deliveryOutcomeFromTranscriptTail(text, false, sentAtMs)).toEqual({ kind: 'waiting' });
  });

  it('is confirmed by a newer normal assistant record, past a trailing tool result', () => {
    const text = jsonl([
      userRecord('2026-09-02T13:01:01.000Z'),
      reply('2026-09-02T13:01:05.000Z'),
      userRecord('2026-09-02T13:01:06.000Z'),
    ]);
    expect(deliveryOutcomeFromTranscriptTail(text, false, sentAtMs)).toEqual({ kind: 'confirmed' });
  });

  it('is limited-again on a newer usage-limit error record', () => {
    const text = jsonl([userRecord('2026-09-02T13:01:01.000Z'), limitRecord('2026-09-02T13:01:02.000Z', 1788372000)]);
    expect(deliveryOutcomeFromTranscriptTail(text, false, sentAtMs)).toEqual({
      kind: 'limited-again',
      usageLimit: { resetsAt: '2026-09-02T18:00:00.000Z', window: 'five_hour', source: 'quota-limits' },
    });
  });

  it('ignores sidechain records', () => {
    const text = jsonl([userRecord('2026-09-02T13:01:01.000Z'), reply('2026-09-02T13:01:05.000Z', { isSidechain: true })]);
    expect(deliveryOutcomeFromTranscriptTail(text, false, sentAtMs)).toEqual({ kind: 'waiting' });
  });

  it('ignores records older than the paste', () => {
    const text = jsonl([reply('2026-09-02T13:00:30.000Z')]);
    expect(deliveryOutcomeFromTranscriptTail(text, false, sentAtMs)).toEqual({ kind: 'waiting' });
  });

  it('readDeliveryOutcome reads through the injected tail', async () => {
    const text = jsonl([userRecord('2026-09-02T13:01:01.000Z'), reply('2026-09-02T13:01:05.000Z')]);
    expect(await readDeliveryOutcome(conv(), sentAtMs, deps(text, sentAtMs))).toEqual({ kind: 'confirmed' });
  });
});

describe('readDeliveryOutcome of an agent with another transcript (PAN-8248)', () => {
  const sentAtMs = Date.parse('2026-09-02T13:01:00.000Z');
  const before = '2026-09-02T13:00:59.000Z';
  const after = '2026-09-02T13:01:05.000Z';
  const row = (role: 'user' | 'assistant', createdAt: string) => ({ role, createdAt });
  const read = (harness: 'pi' | 'codex', overrides: UsageLimitDeps) => readDeliveryOutcome(conv({ harness }), sentAtMs, {
    resolveSessionFile: async () => '/fake/session.jsonl',
    readTail: async () => { throw new Error('read as a Claude Code transcript'); },
    ...overrides,
  });

  describe.each(['pi', 'codex'] as const)('%s', (harness) => {
    it('is confirmed by an answer after the paste', async () => {
      const readMessages = async () => [row('assistant', before), row('user', after), row('assistant', after)];
      expect(await read(harness, { readMessages })).toEqual({ kind: 'confirmed' });
    });

    it.each<[string, UsageLimitDeps]>([
      ['only an older answer', { readMessages: async () => [row('assistant', before), row('user', after)] }],
      ['no transcript', { resolveSessionFile: async () => null, readMessages: async () => [row('assistant', after)] }],
      ['a transcript that cannot be read', { readMessages: async () => { throw new Error('EIO'); } }],
      ['a transcript that cannot be found', { resolveSessionFile: async () => { throw new Error('EIO'); } }],
    ])('is waiting with %s', async (_case, overrides) => {
      expect(await read(harness, overrides)).toEqual({ kind: 'waiting' });
    });
  });

  it('reads a real Pi transcript', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pan-8248-pi-'));
    try {
      const sessions = join(home, '.overdeck', 'agents', 'conv-x', 'sessions');
      mkdirSync(sessions, { recursive: true });
      const path = join(sessions, '2026-06-15T18-00-00-000Z_sess-1.jsonl');
      copyFileSync(fileURLToPath(new URL('../../../dashboard/server/services/__tests__/pi-conversation-parser.fixture.jsonl', import.meta.url)), path);
      const outcome = (sentAt: string) => readDeliveryOutcome(conv({ harness: 'pi' }), Date.parse(sentAt), { resolveSessionFile: async () => path });
      expect(await outcome('2026-06-15T18:00:02.500Z')).toEqual({ kind: 'confirmed' });
      expect(await outcome('2026-06-15T19:00:00.000Z')).toEqual({ kind: 'waiting' });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// PAN-6034 FR-19: a new conversation's limit falls back to the usage-limit hold.
describe('accountLimitFromHold', () => {
  const NOW = Date.parse('2026-12-05T12:00:00Z');
  const hold = (entries: Array<Partial<UsageLimitHoldEntry>>): UsageLimitHoldSnapshot => ({
    entries: entries.map((entry, i) => ({
      id: `conv-${i}`,
      kind: 'conversation',
      session: `conv-${i}`,
      label: `conv ${i}`,
      issueId: null,
      role: null,
      resumeMode: 'auto',
      window: 'session',
      headline: 'limit',
      resetsAt: null,
      resetsAtText: null,
      resetSource: null,
      since: '2026-12-05T11:00:00Z',
      state: 'waiting',
      ...entry,
    }) as UsageLimitHoldEntry),
    run: null,
    autoResumeEnabled: true,
  });

  it('returns null for an empty hold', () => {
    expect(accountLimitFromHold(hold([]), NOW)).toBeNull();
  });

  it('takes the latest future reset', () => {
    const limit = accountLimitFromHold(hold([
      { resetsAt: '2026-12-05T14:00:00Z', window: 'session', resetSource: 'quota-limits', since: '2026-12-05T11:00:00Z' },
      { resetsAt: '2026-12-06T09:00:00Z', window: 'weekly', resetSource: 'pane-text', since: '2026-12-05T11:30:00Z' },
    ]), NOW);
    expect(limit).toEqual({ limited: true, resetsAt: '2026-12-06T09:00:00Z', window: 'weekly', source: 'message-text', errorAt: '2026-12-05T11:30:00Z' });
  });

  it('ignores past resets, and reports an unknown reset as limited', () => {
    expect(accountLimitFromHold(hold([{ resetsAt: '2026-12-05T11:00:00Z' }]), NOW)).toBeNull();
    expect(accountLimitFromHold(hold([
      { resetsAt: '2026-12-05T11:00:00Z' },
      { resetsAt: null, since: '2026-12-05T11:45:00Z' },
    ]), NOW)).toEqual({ limited: true, resetsAt: null, window: null, source: null, errorAt: '2026-12-05T11:45:00Z' });
  });

  it("ignores another provider's held session", () => {
    expect(accountLimitFromHold(hold([{ resetsAt: '2026-12-06T09:00:00Z', provider: 'codex', detection: 'transcript' }]), NOW)).toBeNull();
  });
});
