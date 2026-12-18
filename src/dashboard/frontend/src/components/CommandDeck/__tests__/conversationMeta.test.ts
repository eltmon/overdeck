import { describe, expect, it } from 'vitest';
import { conversationMetaSlots, shortActivityTime } from '../conversationMeta';
import { resolveConversationStatus } from '../conversationStatus';
import { shortModel } from '../modelLabels';
import type { Conversation } from '../ConversationList';

const now = new Date('2026-11-15T12:00:00.000Z');
const base: Conversation = {
  id: 1,
  name: 'c',
  tmuxSession: 'conv-c',
  status: 'ended',
  cwd: '/tmp',
  issueId: null,
  createdAt: '2026-11-15T09:00:00.000Z',
  endedAt: null,
  lastAttachedAt: null,
  sessionAlive: false,
};
const flags = { isAwaitingPermission: false, isCompacting: false, usageLimited: false, offlineLinked: false };
const slots = (overrides: Partial<Conversation>, usageLimited = false) => {
  const conv = { ...base, ...overrides };
  return conversationMetaSlots(conv, resolveConversationStatus({ ...conv, ...flags, usageLimited }), now);
};

describe('conversationMetaSlots (PAN-6564)', () => {
  it('shows the status word, else the bare relative time, in ACTIVITY', () => {
    expect(slots({ pendingInputCount: 1, isWorking: true }).activity.text).toBe('Needs you');
    // PAN-6057 limited-marks.ac1: a held conversation reads Limited, before Needs you.
    expect(slots({ pendingInputCount: 1 }, true).activity.text).toBe('Limited');
    expect(slots({ isWorking: true }).activity.text).toBe('Working');
    expect(slots({}).activity.text).toBe('3h');
    expect(slots({ lastAttachedAt: '2026-11-15T11:00:00.000Z' }).activity.text).toBe('1h');
  });

  it('titles an idle row with its last activity and an ended row with its end', () => {
    const idle = slots({ sessionAlive: true, lastActivityAt: '2026-11-15T11:55:00.000Z' });
    expect(idle.activity).toEqual({ text: '5m', title: 'Idle — last activity 5m ago' });
    expect(slots({}).activity.title).toBe('Ended — last activity 3h ago');
    expect(slots({ isWorking: true }).activity.title).toBe('Thinking');
  });

  it('shortens a date in another year to month and year', () => {
    expect(shortActivityTime('Mar 14, 2025')).toBe('Mar 2025');
    expect(shortActivityTime('Mar 14')).toBe('Mar 14');
    expect(shortActivityTime('44m ago')).toBe('44m');
    expect(shortActivityTime('yesterday')).toBe('yesterday');
  });

  it('leaves DIFF empty when no files changed', () => {
    expect(slots({ changeTotals: { files: 0, additions: 0, deletions: 0, uncommittedFiles: 0, commitsLocal: 0 } }).diff).toBeNull();
    expect(slots({}).diff).toBeNull();
  });

  it('shows the diff as +added −removed, with files and uncommitted in its tooltip', () => {
    expect(slots({ changeTotals: { files: 2, additions: 86, deletions: 1, uncommittedFiles: 1, commitsLocal: 0 } }).diff)
      .toEqual({ text: '+86 −1', title: '2 files changed · 1 not committed' });
    expect(slots({ changeTotals: { files: 1, additions: 3, deletions: 0, uncommittedFiles: 0, commitsLocal: 0 } }).diff?.title)
      .toBe('1 file changed');
  });

  it('shows the cost in compact form, and nothing for a zero cost', () => {
    expect(slots({ totalCost: 1.234 }).cost?.text).toBe('$1.23');
    expect(slots({ totalCost: 12345 }).cost?.text).toBe('$12.35K');
    expect(slots({ totalCost: 0.0043 }).cost?.text).toBe('$0.0043');
    expect(slots({ totalCost: 123456 }).cost?.title).toBe('Total cost $123,456 (cache-discount aware)');
    expect(slots({ totalCost: 0 }).cost).toBeNull();
    expect(slots({}).cost).toBeNull();
  });

  it('never names the harness or model', () => {
    const result = slots({ harness: 'codex', model: 'gpt-5.5', totalCost: 1, branch: 'main', totalTokens: 2_500_000 });
    expect(JSON.stringify(result)).not.toMatch(/Codex|GPT|gpt/);
    expect(result.title).toBe('Branch main · 2.5M tokens');
  });

  it('shortModel trims the vendor prefix and date suffix', () => {
    expect(shortModel('claude-sonnet-4-6-20260101')).toBe('sonnet-4-6');
  });
});
