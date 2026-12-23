import { describe, expect, it } from 'vitest';

import type { Conversation } from '../CommandDeck/ConversationList';
import { linkedIssueConversations, ticketConversations } from './useIssueConversations';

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

describe('ticketConversations (PAN-6979)', () => {
  const member = '/w/.members/api/feature-abc-123';
  const match = (rows: Conversation[], costSessions: string[] = []) =>
    ticketConversations(rows, 'ABC-123', [member], costSessions).map((entry) => [entry.name, entry.matchedBy, entry.readOnly]);

  it('gathers a local unlinked conversation whose cwd is inside a member worktree', () => {
    expect(match([
      row({ name: 'inside', issueId: null, cwd: `${member}/src` }),
      row({ name: 'exact', issueId: null, cwd: member }),
    ])).toEqual([['inside', 'member-cwd', false], ['exact', 'member-cwd', false]]);
  });

  it('does not match a sibling path that only shares the prefix', () => {
    expect(match([row({ name: 'sibling', issueId: null, cwd: '/w/.members/api/feature-abc-1234' })])).toEqual([]);
  });

  it('keeps linked-machine rows that name the ticket, read-only, and never matches them by cwd', () => {
    expect(match([
      row({ name: 'remote', issueId: 'abc-123', origin: 'linked', cwd: '/elsewhere' }),
      row({ name: 'remote-cwd', issueId: 'OTHER-9', origin: 'linked', cwd: member }),
    ])).toEqual([['remote', 'issue', true]]);
  });

  it('drops lanes, and the first matching rule wins once per conversation', () => {
    expect(match([
      row({ name: 'lane', issueId: 'ABC-123', laneRole: 'builder' }),
      row({ name: 'both', issueId: 'ABC-123', cwd: member }),
      row({ name: 'spent', issueId: null, cwd: '/other' }),
    ], ['conv-spent', 'conv-both'])).toEqual([['both', 'issue', false], ['spent', 'cost', false]]);
  });

  it('orders live first, then issue-linked, then newest', () => {
    expect(match([
      row({ name: 'ended-linked', issueId: 'ABC-123', sessionAlive: false, createdAt: '2026-12-19T12:00:00.000Z' }),
      row({ name: 'live-cwd-new', issueId: null, cwd: member, createdAt: '2026-12-19T11:00:00.000Z' }),
      row({ name: 'live-linked-old', issueId: 'ABC-123', createdAt: '2026-12-18T10:00:00.000Z' }),
    ]).map(([name]) => name)).toEqual(['live-linked-old', 'live-cwd-new', 'ended-linked']);
  });
});
