import { describe, expect, it } from 'vitest';

import type { Conversation } from '../conversation-types';
import type { ThreadRow } from '../conversation-thread';
import { resolveConversationStatus, type ConversationStatusInput } from '../conversationStatus';
import { conversationRowName } from '../conversationRowName';
import { threadRowOf } from './threadRowFixture';

const CONV: Conversation = {
  id: 1, name: 'conv-1', tmuxSession: 'conv-1', status: 'ended', cwd: '/tmp', issueId: null, createdAt: '2026-08-01T00:00:00.000Z',
  endedAt: null, lastAttachedAt: null, sessionAlive: false, title: 'Keep the exported files',
};

function nameOf(conv: Partial<Conversation> = {}, { row, status, leaving }: { row?: Partial<ThreadRow<Conversation>>; status?: Partial<ConversationStatusInput>; leaving?: 'archive' | 'stop' } = {}) {
  const full = { ...CONV, ...conv };
  return conversationRowName({ ...threadRowOf(full), ...row }, resolveConversationStatus({
    ...full, isAwaitingPermission: false, isCompacting: false, usageLimited: false, offlineLinked: false, ...status,
  }), leaving);
}

describe('conversationRowName (PAN-8428)', () => {
  it.each<[string, Partial<Conversation>, Parameters<typeof nameOf>[1]]>([
    ['Working', { isWorking: true, sessionAlive: true }, { status: { currentTool: 'Bash' } }],
    ['Working', { sessionAlive: true }, { status: { isCompacting: true } }],
    ['Idle', { sessionAlive: true }, {}],
    ['Ended', {}, {}],
    ['Agent stalled', { sessionAlive: true }, { status: { stalledSince: '2026-08-01T00:00:00Z' } }],
    ['Waiting for approval, 6 min', {}, { status: { approvalWaitingSince: '2026-08-01T00:00:00Z', nowMs: Date.parse('2026-08-01T00:06:00Z') } }],
    ['Archived', { sessionAlive: true }, { row: { kind: 'archived' } }],
    ['Archiving…', { isWorking: true }, { leaving: 'archive' }],
    ['Stopping…', { isWorking: true }, { leaving: 'stop' }],
  ])('ends with the state "%s"', (state, conv, options) => {
    expect(nameOf(conv, options)).toBe(`Keep the exported files, ${state}`);
  });

  it('starts with what is unread, where the row shows the mark', () => {
    expect(nameOf({ unread: true })).toBe('Unread. Keep the exported files, Ended');
    expect(nameOf({}, { row: { unreadInside: true } })).toBe('Unread conversation inside. Keep the exported files, Ended');
    expect(nameOf({ unread: true }, { row: { kind: 'archived' } })).toBe('Keep the exported files, Archived');
    expect(nameOf({ unread: true, laneKey: 'site/login' }, { row: { kind: 'lane' } })).toBe('site/login, Ended');
  });

  it('tells a builder from its critic under one lane key', () => {
    const lane = (laneRole: 'builder' | 'critic', laneIteration: number) => nameOf({ laneKey: 'site/login', laneRole, laneIteration }, { row: { kind: 'lane' } });
    expect(lane('builder', 1)).toBe('site/login Builder 1, Ended');
    expect(lane('critic', 2)).toBe('site/login Critic 2, Ended');
  });

  it('uses the name of a conversation without a title', () => {
    expect(nameOf({ title: null })).toBe('conv-1, Ended');
  });
});
