import { describe, expect, it } from 'vitest';

import type { Conversation } from '../CommandDeck/ConversationList';
import { issueWorkText, linkedIssueConversations, ticketConversations, type IssueConversation, type IssueWork } from './useIssueConversations';

const worked = (name: string, work: Partial<IssueWork> = {}, overrides: Partial<Conversation> = {}): IssueConversation => ({
  ...row({ name, issueId: null, ...overrides }), issueWork: { reasons: ['cost'], pullRequests: [], alsoWorkedOn: [], ...work },
});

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
    expect(linkedIssueConversations(rows, 'PAN-1', [worked('chat')]).map((entry) => entry.name)).toEqual(['linked', 'chat']);
  });

  it('adds the author from another issue and the rows the list does not have, and keeps the list\'s live state (PAN-7324)', () => {
    const rows = [row({ name: 'author', issueId: 'PAN-2', isWorking: true })];
    const found = linkedIssueConversations(rows, 'PAN-1', [
      worked('agent-pan-1-review', { reasons: ['review'] }, { sessionAlive: false }),
      worked('archived', { reasons: ['commits'] }, { sessionAlive: false, createdAt: '2026-12-01T10:00:00.000Z' }),
      worked('author', { reasons: ['commits'] }, { sessionAlive: false }),
    ]);
    expect(found.map((entry) => [entry.name, entry.sessionAlive])).toEqual([['author', true], ['archived', false], ['agent-pan-1-review', false]]);
    expect(found[0]).toMatchObject({ isWorking: true, issueWork: { reasons: ['commits'] } });
  });
});

describe('conversations that ran in a checkout of the issue (PAN-8029)', () => {
  const home = '/w/feature-abc-123';
  const web = `${home}/.members/web/feature-abc-123`;
  const checkouts = { workspaceIds: ['ws-1'], members: [{ key: 'api', isHome: true, path: home }, { key: 'web', isHome: false, path: `${web}/` }, { key: 'unread', isHome: false }] };
  const found = (rows: Conversation[], work: IssueConversation[] = []) =>
    linkedIssueConversations(rows, 'ABC-123', work, checkouts).map((entry) => [entry.name, entry.checkout]);

  it('lists one whose folder is a checkout or inside one, with the key of the member', () => {
    expect(found([
      row({ name: 'inside', issueId: null, cwd: `${web}/src` }),
      row({ name: 'exact', issueId: null, cwd: web }),
      row({ name: 'in-home', issueId: null, cwd: `${home}/src` }),
      row({ name: 'by-workspace', issueId: null, cwd: '/elsewhere', workspaceId: 'ws-1' }),
      row({ name: 'other-workspace', issueId: null, cwd: '/elsewhere', workspaceId: 'ws-2' }),
    ])).toEqual([['inside', 'web'], ['exact', 'web'], ['in-home', ''], ['by-workspace', '']]);
  });

  it('does not match a sibling path that only shares the prefix', () => {
    expect(found([row({ name: 'sibling', issueId: null, cwd: `${home}4` })])).toEqual([]);
  });

  it('keeps linked-machine rows that name the issue, and never matches them by folder', () => {
    expect(found([
      row({ name: 'remote', issueId: 'abc-123', origin: 'linked', cwd: '/elsewhere' }),
      row({ name: 'remote-cwd', issueId: 'OTHER-9', origin: 'linked', cwd: web }),
    ])).toEqual([['remote', undefined]]);
  });

  it('drops lanes, and a link or work on the issue wins over the folder', () => {
    expect(found([
      row({ name: 'lane', issueId: null, laneRole: 'builder', cwd: web }),
      row({ name: 'both', issueId: 'ABC-123', cwd: web }),
      row({ name: 'spent', issueId: null, cwd: web }),
    ], [worked('spent')])).toEqual([['both', undefined], ['spent', undefined]]);
  });

  it('comes after all others that are equally live', () => {
    expect(found([
      row({ name: 'ended-linked', issueId: 'ABC-123', sessionAlive: false, createdAt: '2026-12-19T12:00:00.000Z' }),
      row({ name: 'live-cwd-new', issueId: null, cwd: web, createdAt: '2026-12-19T11:00:00.000Z' }),
      row({ name: 'live-spent-old', issueId: null, createdAt: '2026-12-18T09:00:00.000Z' }),
      row({ name: 'live-linked-old', issueId: 'ABC-123', createdAt: '2026-12-18T10:00:00.000Z' }),
    ], [worked('live-spent-old')]).map(([name]) => name)).toEqual(['live-linked-old', 'live-spent-old', 'live-cwd-new', 'ended-linked']);
  });
});

describe('issueWorkText (PAN-7324)', () => {
  const text = (work: Partial<IssueWork>) => issueWorkText({ reasons: [], pullRequests: [], alsoWorkedOn: [], ...work });
  it('says what the conversation did, and which other issues it worked on', () => {
    expect(text({ reasons: ['commits', 'pull-request'], pullRequests: [7319], alsoWorkedOn: ['PAN-7304', 'PAN-7293'] })).toBe('Wrote #7319 · also worked on PAN-7304, PAN-7293');
    expect(text({ reasons: ['commits'], alsoWorkedOn: ['A-1', 'A-2', 'A-3', 'A-4', 'A-5'] })).toBe('Wrote commits · also worked on A-1, A-2, A-3 and 2 more');
    expect(text({ reasons: ['review'], pullRequests: [7319, 7320] })).toBe('Reviewed #7319, #7320');
    expect(text({ reasons: ['pull-request'], pullRequests: [7319] })).toBe('Linked to #7319');
    expect(text({ reasons: ['cost'] })).toBe('Has cost on this issue');
    expect(text({ reasons: ['issue', 'cost'] })).toBe('');
  });
});

describe('ticketConversations (PAN-6979)', () => {
  const member = '/w/.members/api/feature-abc-123';
  const match = (rows: Conversation[], work: IssueConversation[] = []) =>
    ticketConversations(rows, 'ABC-123', [member], work).map((entry) => [entry.name, entry.matchedBy, entry.readOnly]);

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
    ], [worked('spent'), worked('both')])).toEqual([['both', 'issue', false], ['spent', 'work', false]]);
  });

  it('orders live first, then issue-linked, then newest', () => {
    expect(match([
      row({ name: 'ended-linked', issueId: 'ABC-123', sessionAlive: false, createdAt: '2026-12-19T12:00:00.000Z' }),
      row({ name: 'live-cwd-new', issueId: null, cwd: member, createdAt: '2026-12-19T11:00:00.000Z' }),
      row({ name: 'live-linked-old', issueId: 'ABC-123', createdAt: '2026-12-18T10:00:00.000Z' }),
    ]).map(([name]) => name)).toEqual(['live-linked-old', 'live-cwd-new', 'ended-linked']);
  });
});
