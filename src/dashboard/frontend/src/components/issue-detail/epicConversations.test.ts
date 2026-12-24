/** Which conversations an epic has, and in what order (PAN-7139 D-7). */
import { describe, expect, it } from 'vitest';

import type { Conversation } from '../CommandDeck/conversation-types';
import { epicConversations } from './useIssueConversations';

let id = 0;
const row = (name: string, over: Partial<Conversation> = {}): Conversation => ({
  id: ++id, name, tmuxSession: name, status: 'active', cwd: '/w', issueId: null, createdAt: '2026-12-20T10:00:00Z', endedAt: null, lastAttachedAt: null, sessionAlive: false, ...over,
});
const registry = [{ id: 'ws-2', issueId: 'abc-2' }, { id: 'ws-1', issueId: 'ABC-1' }, { id: 'ws-9', issueId: 'ABC-9' }];
const of = (...rows: Conversation[]) => epicConversations(rows, 'ABC-1', ['ABC-2', 'ABC-3'], registry);

describe('epicConversations', () => {
  it('takes those linked to the epic or a ticket, and those in a workspace of one, each with its ticket', () => {
    const rows = of(
      row('epic', { issueId: 'abc-1' }), row('child', { issueId: 'ABC-2' }), row('in-workspace', { workspaceId: 'ws-2' }), row('in-epic-workspace', { workspaceId: 'ws-1' }),
      row('other', { issueId: 'ABC-9' }), row('other-workspace', { workspaceId: 'ws-9' }), row('none'), row('lane', { issueId: 'ABC-2', laneRole: 'builder' }),
    );
    expect(Object.fromEntries(rows.map(({ name, ticket }) => [name, ticket]))).toEqual({ epic: null, child: 'ABC-2', 'in-workspace': 'ABC-2', 'in-epic-workspace': null });
  });

  it('shows a linked machine\'s row read-only, without a question, and never by its workspace', () => {
    const linked = { origin: 'linked' as const, pendingInputCount: 1 };
    const rows = of(row('@studio/1', { ...linked, issueId: 'ABC-2' }), row('@studio/2', { ...linked, workspaceId: 'ws-2' }));
    expect(rows.map(({ name, readOnly, asks }) => [name, readOnly, asks])).toEqual([['@studio/1', true, null]]);
  });

  it('lists each conversation once', () => {
    const one = row('one', { issueId: 'ABC-1' });
    expect(of(one, { ...one })).toHaveLength(1);
  });

  it('puts a question first, then live ones, then the newest', () => {
    const rows = of(
      row('old', { issueId: 'ABC-1' }), row('new', { issueId: 'ABC-1', createdAt: '2026-12-22T10:00:00Z' }), row('live', { issueId: 'ABC-1', sessionAlive: true }),
      row('asks', { issueId: 'ABC-2', pendingInputCount: 1, pendingAskUserQuestion: { toolUseId: 't', askedAt: '', questions: [] } }),
      row('waits', { issueId: 'ABC-2', approvalWaitingSince: new Date().toISOString() }),
    );
    expect(rows.map((entry) => entry.name)).toEqual(['asks', 'waits', 'live', 'new', 'old']);
    expect(rows[0]!.asks).toBe('Has a question');
    expect(rows[1]!.asks).toMatch(/approval/i);
    expect(rows[2]!.asks).toBeNull();
  });
});
