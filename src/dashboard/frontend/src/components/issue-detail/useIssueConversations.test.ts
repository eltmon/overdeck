import { describe, expect, it } from 'vitest';

import type { Conversation } from '../CommandDeck/ConversationList';
import { linkedIssueConversations } from './useIssueConversations';

function row(overrides: Partial<Conversation> & { name: string }): Conversation {
  return {
    id: 1,
    tmuxSession: `conv-${overrides.name}`,
    status: 'active',
    cwd: '/repo',
    issueId: 'PAN-1',
    createdAt: '2026-12-19T10:00:00.000Z',
    endedAt: null,
    lastAttachedAt: null,
    sessionAlive: true,
    ...overrides,
  };
}

const names = (rows: Conversation[]) => linkedIssueConversations(rows, 'PAN-1').map((entry) => entry.name);

describe('linkedIssueConversations (PAN-6824)', () => {
  it('keeps the issue\'s rows in any letter case and drops other issues and lanes', () => {
    expect(names([
      row({ name: 'mine', issueId: 'pan-1' }),
      row({ name: 'other', issueId: 'PAN-11' }),
      row({ name: 'unlinked', issueId: null }),
      row({ name: 'lane', laneRole: 'builder' }),
    ])).toEqual(['mine']);
  });

  it('orders live rows first, then newest, whatever is working', () => {
    expect(names([
      row({ name: 'ended-newest', sessionAlive: false, createdAt: '2026-12-19T12:00:00.000Z' }),
      row({ name: 'live-old-working', isWorking: true, createdAt: '2026-12-18T10:00:00.000Z' }),
      row({ name: 'live-new-idle', isWorking: false, createdAt: '2026-12-19T11:00:00.000Z' }),
    ])).toEqual(['live-new-idle', 'live-old-working', 'ended-newest']);
  });

  it('adds conversations with cost on the issue, after linked ones that are equally live (PAN-6829)', () => {
    const rows = [
      row({ name: 'chat', issueId: null, createdAt: '2026-12-19T12:00:00.000Z' }),
      row({ name: 'linked', createdAt: '2026-12-19T09:00:00.000Z' }),
      row({ name: 'unrelated', issueId: null }),
    ];
    expect(linkedIssueConversations(rows, 'PAN-1', ['conv-chat', 'conv-gone']).map((entry) => entry.name)).toEqual(['linked', 'chat']);
  });
});
