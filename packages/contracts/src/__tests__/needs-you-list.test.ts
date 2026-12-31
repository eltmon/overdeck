/** PAN-7283: the one Needs you list — what is in it, what stands for what, and what a tab may take out. */
import { describe, expect, it } from 'vitest';
import type { FeedEntryRow, FeedIssueRow } from '../activity-feed';
import { type AgentQuestion, type AgentRequestRow, feedDecisions, isSignInGroupId, type NeedsYouDecision, subjectDecision, subjectsBesideHold } from '../needs-you-decisions';
import { agentPendingInputSubjects, conversationPendingInputSubjects, NEEDS_YOU_ACTION, type PendingInputSubject } from '../needs-you-input';
import type { AgentSnapshot } from '../types';
import { buildNeedsYouList, countNeedsYou, dismissedNeedsYouItems, flywheelNeedsYouRows, type NeedsYouListSources, type NeedsYouResolution, openNeedsYouItems } from '../needs-you-list';

const PROJECTS: Record<string, string> = { PAN: 'overdeck' };
const list = (overrides: Partial<NeedsYouListSources> = {}) => buildNeedsYouList({
  subjects: [],
  decisions: [],
  derived: {},
  flywheelRows: [],
  titles: new Map([['PAN-1', 'Export pipeline']]),
  projectOf: { issue: (id) => PROJECTS[id.split('-')[0]!], conversation: (name) => (name === 'chat' ? 'krux' : undefined) },
  ...overrides,
});
const keys = (items: readonly { key: string }[]) => items.map((item) => item.key);

const issueRow = (issueId: string, extra: Partial<FeedIssueRow> = {}) => ({
  kind: 'issue', key: `issue:${issueId}`, issueId, projectKey: null, title: null, stage: 'could-not-start', summary: 'The work agent could not start.',
  at: '2026-12-24T02:00:00.000Z', trail: [], needsYou: true, prNumber: null, retry: 'agent-start', link: null, ...extra,
}) as FeedIssueRow;
const entry = (id: string, family: FeedEntryRow['family'] = 'other', message = 'Something waits. Look at it.') =>
  ({ kind: 'entry', key: `entry:${id}`, family, source: 's', level: 'warning', message, details: null, at: '2026-12-24T03:00:00.000Z', since: '', needsYou: true, link: null }) as FeedEntryRow;
const decision = (id: string, extra: Partial<NeedsYouDecision> = {}): NeedsYouDecision => ({ id, source: 'agent', label: id, kinds: [], since: '', blocking: false, ...extra });
const asks = (agentId: string, issueId?: string, extra: Partial<PendingInputSubject> = {}): PendingInputSubject => ({
  agentId, source: 'agent', kinds: ['askUserQuestion'], permissionRequestIds: [], since: '', ...(issueId ? { issueId } : {}),
  pendingAskUserQuestion: { toolUseId: `tu-${agentId}`, questions: [{ question: `${agentId}?` }] } as unknown as PendingInputSubject['pendingAskUserQuestion'],
  ...extra,
});
const resolved = (overrides: Partial<NeedsYouResolution> = {}): NeedsYouResolution => ({
  answeredToolUseIds: new Set(), dismissedSubjectIds: new Set(), resolvedPlanToolUseIds: new Set(), dismissedPlanSubjectIds: new Set(), ...overrides,
});

describe('every entry names what a person can do (PAN-7478)', () => {
  const agent = (id: string, pendingInputKinds: string[]) => ({ id, issueId: 'PAN-1', pendingInputKinds, hasPendingQuestion: true }) as unknown as AgentSnapshot;

  it('shows the action of a decision, not its state', () => {
    const items = list({ decisions: [decision('d', { kinds: ['harnessUpdateFailed'] }), decision('new', { kinds: ['fromANewerMachine'] })] });
    expect(items.map((item) => item.ask)).toEqual(['Run the update command', 'fromANewerMachine']);
    for (const action of Object.values(NEEDS_YOU_ACTION)) expect(action).not.toBe('');
  });

  it('makes no item of a plan that is still being drafted, but one of a plan that waits for approval', () => {
    const subjects = agentPendingInputSubjects([agent('drafts', ['enterPlanMode']), agent('waits', ['exitPlanMode']), agent('newer', ['fromANewerMachine'])], []);
    expect(subjects.map((subject) => subject.agentId)).toEqual(['newer', 'waits']);
    expect(conversationPendingInputSubjects([{ name: 'drafts', pendingInputKinds: ['enterPlanMode'] }])).toEqual([]);
    expect(conversationPendingInputSubjects([{ name: 'both', pendingInputKinds: ['enterPlanMode'], heldKickoff: { since: '' } }])[0]!.kinds).toEqual(['heldKickoff']);
    // An older linked machine still reports it.
    const machine = { environmentId: 'env', label: 'Desk', conversations: [], agents: [agent('drafts', ['enterPlanMode']), agent('waits', ['exitPlanMode', 'enterPlanMode'])] } as never;
    expect(feedDecisions({ fleet: { machines: [machine], unreachable: [] } } as never, new Map())).toMatchObject([{ id: '@env/waits', kinds: ['exitPlanMode'] }]);
  });
});

describe('a place whose people the owner has not looked at (PAN-7895)', () => {
  const chatPlaces = [{ provider: 'google-chat' as const, workspaceId: '1001', place: 'AAAA', label: 'Team Secretname', offeredAt: '2026-12-29T12:00:00.000Z' }];

  it('is one entry that does not block, and whose texts do not name the place', () => {
    const items = list({ decisions: feedDecisions({ chatPlaces }, new Map()) });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      key: 'decision:chat-place:google-chat:1001:AAAA', kind: 'decision', title: 'People to allow', ask: 'Allow people, or choose Not now',
      since: '2026-12-29T12:00:00.000Z', decision: { blocking: false, chatPlace: chatPlaces[0] },
    });
    expect(JSON.stringify({ ...items[0], decision: undefined })).not.toContain('Secretname');
  });
});

describe('buildNeedsYouList: the Activity rows that need a person', () => {
  it('lists an issue row and a system row with their text, and leaves out rows that need nobody', () => {
    const items = list({ feedRows: [issueRow('PAN-1'), issueRow('PAN-2', { needsYou: false }), entry('memory-governor:x', 'memory', 'Only 1 GB is free.'), entry('note:1')] });
    expect(items).toEqual([
      expect.objectContaining({ key: 'issue:PAN-1', kind: 'issue', title: 'PAN-1 — Export pipeline', ask: 'The work agent could not start.', projectKey: 'overdeck', row: expect.objectContaining({ retry: 'agent-start' }) }),
      expect.objectContaining({ key: 'entry:memory-governor:x', kind: 'system', title: 'Memory is critical', ask: 'Only 1 GB is free.' }),
      expect.objectContaining({ key: 'entry:note:1', kind: 'system', title: 'Something waits', ask: 'Look at it.' }),
    ]);
  });

  it('counts an issue once when its derived state and its row both need a person', () => {
    const items = list({ derived: { 'PAN-1': { attention: 'needs-you' }, 'PAN-3': { attention: 'stuck' } }, feedRows: [issueRow('PAN-1')] });
    expect(keys(items)).toEqual(['issue:PAN-1']);
    expect(items[0]!.ask).toBe('The work agent could not start.');
  });

  it.each([
    ['a waiting agent', { subjects: [asks('agent-pan-1', 'pan-1')] }, 'issue:PAN-1'],
    ['a budget hold', { decisions: [decision('budget-hold:1', { issueId: 'PAN-1' })] }, 'decision:budget-hold:1'],
  ])('lets %s stand for its issue, and keeps what the row offers on that item', (_name, sources, key) => {
    const items = list({ ...sources, derived: { 'PAN-1': { attention: 'needs-you' } }, feedRows: [issueRow('PAN-1')] });
    expect(keys(items)).toEqual([key]);
    expect(items[0]!.row?.retry).toBe('agent-start');
  });

  it('offers what the row offers on one item only', () => {
    const items = list({ subjects: [asks('a', 'PAN-1')], decisions: [decision('budget-hold:1', { issueId: 'PAN-1' })], feedRows: [issueRow('PAN-1')] });
    expect(items.map((item) => [item.key, item.row !== undefined])).toEqual([['issue:PAN-1', true], ['decision:budget-hold:1', false]]);
  });

  it.each([
    ["a linked machine's decision", decision('@env/a', { issueId: 'PAN-1', remote: true })],
    ['a question asked in passing', decision('q-1', { agentQuestion: { id: 'q-1', askerKind: 'agent', issueId: 'PAN-1', title: 'Restart?', context: 'c' } as AgentQuestion })],
  ])('never lets %s stand for the issue', (_name, one) => {
    expect(keys(list({ decisions: [one], feedRows: [issueRow('PAN-1')] })).sort()).toEqual([`decision:${one.id}`, 'issue:PAN-1']);
  });

  it.each([['Both are green.', 'Both are green.'], ['', 'Answer the question']])('shows the context of a question (%j), or what to do without one', (context, ask) => {
    const question = decision('q-1', { kinds: ['agentQuestion'], agentQuestion: { id: 'q-1', askerKind: 'conversation', issueId: null, title: 'Restart?', context } as AgentQuestion });
    expect(list({ decisions: [question] })[0]!.ask).toBe(ask);
  });

  it('keeps an issue row beside a Flywheel request about the issue, but not a bare placeholder', () => {
    const flywheelRows = flywheelNeedsYouRows({ needsYou: 'PAN-1 needs a scope decision', needsYouItems: undefined });
    expect(keys(list({ flywheelRows, derived: { 'PAN-1': { attention: 'needs-you' } } }))).toEqual(['flywheel:pan-1 needs a scope decision']);
    expect(list({ flywheelRows, feedRows: [issueRow('PAN-1')] })).toHaveLength(2);
  });

  it('a Flywheel item carries its request, and no other item does (PAN-7710)', () => {
    const answer = { text: 'Yes', at: '2026-12-27T19:00:00.000Z' };
    const text = 'start **both** fixes <https://a.test>';
    const flywheelRows = flywheelNeedsYouRows({
      needsYou: text,
      needsYouItems: [{ text, firstRaisedTick: 4, firstRaisedAt: '2026-12-27T18:35:00.000Z', context: 'Should I start **both**?', answer }],
    });
    const items = list({ flywheelRows, feedRows: [issueRow('PAN-1')] });
    const request = items.find((item) => item.kind === 'flywheel');
    const other = items.find((item) => item.kind === 'issue');
    expect(request?.flywheel).toMatchObject({ text, label: 'start both fixes', context: 'Should I start **both**?', firstRaisedAt: '2026-12-27T18:35:00.000Z', answer });
    expect(other).not.toHaveProperty('flywheel');
  });

  it('drops a system row that a decision or a waiting agent already shows', () => {
    const feedRows = [entry('disk-alert:/', 'disk'), entry('connector-access-request:r1'), entry('connector-access-request:r2'), entry('permission-request:p1'), entry('permission-request:p2')];
    const items = list({
      feedRows,
      subjects: [asks('agent-1')],
      permissions: [{ requestId: 'p1', agentId: 'agent-1' }, { requestId: 'p2', agentId: 'conv-9' }],
      decisions: [decision('disk-alert', { diskAlert: { level: 'critical' } as never }), decision('connector-request:r1', { connectorRequest: { id: 'r1' } as never })],
    });
    expect(keys(items).filter((key) => key.startsWith('entry:'))).toEqual(['entry:connector-access-request:r2', 'entry:permission-request:p2']);
    expect(list({ feedRows })).toHaveLength(5);
  });
});

describe('buildNeedsYouList: who waits', () => {
  it('has one item for two agents that ask about one issue, and says that there are two', () => {
    const [item, ...rest] = list({ subjects: [asks('a', 'PAN-1', { since: '2026-12-24T01:00:00Z' }), asks('b', 'PAN-1')] });
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ key: 'issue:PAN-1', ask: '2 questions. First: a?', since: '2026-12-24T01:00:00Z' });
    expect(item!.subjects!.map((subject) => subject.agentId)).toEqual(['a', 'b']);
    expect(countNeedsYou([item!])).toBe(2);
    expect(countNeedsYou(list({ subjects: [asks('a', 'PAN-1')], feedRows: [entry('note:1')] }))).toBe(2);
  });

  it('lets the usage-limit hold stand for the sessions it holds, except for a question of their own', () => {
    const hold = { entries: [{ id: 'held', since: '' }, { id: 'held-asks', since: '' }], run: null } as never;
    const menu = asks('held', undefined, { kinds: ['usageLimit'], pendingAskUserQuestion: undefined });
    const both = asks('held-asks', undefined, { kinds: ['askUserQuestion', 'usageLimit'] });
    const items = list({ subjects: subjectsBesideHold([menu, both], hold), decisions: feedDecisions({ usageLimitHold: hold }, new Map()) });
    expect(keys(items)).toEqual(['agent:held-asks', 'decision:usage-limit-hold']);
  });

  it('lets the hold stand for the issues of the agents it holds, whose blocked panes say no more than that they wait', () => {
    const held = ['PAN-1', 'PAN-2', 'PAN-3'];
    const hold = { entries: held.map((issueId) => ({ id: `agent-${issueId.toLowerCase()}`, issueId, since: '' })), run: null } as never;
    const subjects = held.map((issueId) => asks(`agent-${issueId.toLowerCase()}`, issueId, { kinds: ['usageLimit'], pendingAskUserQuestion: undefined }));
    const sources = {
      subjects: subjectsBesideHold(subjects, hold),
      decisions: feedDecisions({ usageLimitHold: hold }, new Map()),
      derived: Object.fromEntries([...held, 'PAN-4'].map((issueId) => [issueId, { attention: 'needs-you' as const }])),
    };
    expect(keys(list(sources))).toEqual(['issue:PAN-4', 'decision:usage-limit-hold']);
    // A failure of a held agent's issue is another thing, and stays.
    expect(keys(list({ ...sources, feedRows: [issueRow('PAN-2')] })).sort()).toEqual(['decision:usage-limit-hold', 'issue:PAN-2', 'issue:PAN-4']);
  });

  it('lists a session once whose connection to Claude keeps breaking, and none that still goes on by itself (PAN-7651)', () => {
    const entry = { session: 'agent-pan-1', id: 'agent-pan-1', kind: 'agent', label: 'PAN-1 work', issueId: 'PAN-1', role: 'work', since: '2026-12-29T12:00:00.000Z', tries: 5 };
    const breaks = (state: string, reason: string | null) => ({ entries: [{ ...entry, state, reason }] }) as never;
    const decisions = feedDecisions({ connectionBreaks: breaks('gave-up', 'tries') }, new Map());
    expect(decisions).toMatchObject([{
      id: 'agent-pan-1', source: 'agent', label: 'PAN-1 work', issueId: 'PAN-1', kinds: ['connectionBroke'], blocking: true, since: entry.since,
      pendingQuestionPrompt: 'The connection to Claude keeps breaking. Overdeck stopped trying. Open it and send a message to go on.',
    }]);
    expect(list({ decisions })).toMatchObject([{ ask: decisions[0]!.pendingQuestionPrompt }]);
    expect(list({ subjects: [asks('agent-pan-1', 'PAN-1')], decisions })).toHaveLength(1);
    for (const state of ['continuing', 'offline', 'held', 'operator']) {
      expect(feedDecisions({ connectionBreaks: breaks(state, null) }, new Map())).toEqual([]);
    }
    expect(feedDecisions({ connectionBreaks: null }, new Map())).toEqual([]);
  });

  it('files a conversation whose connection keeps breaking under its project (PAN-7651)', () => {
    const entry = { session: 'conv-chat', id: 'chat', kind: 'conversation', label: 'Chat', issueId: null, role: null, since: '2026-12-29T12:00:00.000Z', tries: 5, state: 'gave-up', reason: 'tries' };
    const decisions = feedDecisions({ connectionBreaks: { entries: [entry] } as never }, new Map());
    expect(list({ decisions })).toMatchObject([{ projectKey: 'krux' }]);
  });

  it('never lists a decision again that a waiting agent already is', () => {
    const subject = asks('agent-pan-1', 'PAN-1');
    expect(keys(list({ subjects: [subject], decisions: [subjectDecision(subject)] }))).toEqual(['issue:PAN-1']);
  });
});

describe('openNeedsYouItems: what this tab answered or dismissed', () => {
  const two = () => list({ subjects: [asks('a', 'PAN-1'), asks('b', 'PAN-1')] });

  it('shows the second question at once when the first is answered, and nothing when both are', () => {
    const left = openNeedsYouItems(two(), resolved({ answeredToolUseIds: new Set(['tu-a']) }));
    expect(left).toHaveLength(1);
    expect(left[0]).toMatchObject({ ask: 'b?', subjects: [expect.objectContaining({ agentId: 'b' })] });
    expect(openNeedsYouItems(two(), resolved({ answeredToolUseIds: new Set(['tu-a']), dismissedSubjectIds: new Set(['b']) }))).toEqual([]);
  });

  it('keeps the failure of the same issue when its question is answered, and not the question itself', () => {
    const answered = resolved({ answeredToolUseIds: new Set(['tu-a']) });
    const withRow = (row: FeedIssueRow) => openNeedsYouItems(list({ subjects: [asks('a', 'PAN-1')], feedRows: [row] }), answered);
    expect(withRow(issueRow('PAN-1'))).toEqual([expect.objectContaining({ key: 'issue:PAN-1', kind: 'issue', ask: 'The work agent could not start.' })]);
    expect(withRow(issueRow('PAN-1', { stage: 'needs-you', summary: 'a?' }))).toEqual([]);
    expect(withRow(issueRow('PAN-1', { stage: 'needs-you', summary: 'Permission requested: Bash.', alertId: 'permission-request:p1' }))).toEqual([]);
    // The feed ends a question that has no mark of its own with a full stop.
    const plain = asks('b', 'PAN-1', { pendingAskUserQuestion: { toolUseId: 'tu-a', questions: [{ question: 'Pick  a schema' }] } as never });
    expect(openNeedsYouItems(list({ subjects: [plain], feedRows: [issueRow('PAN-1', { stage: 'needs-you', summary: 'Pick a schema.' })] }), answered)).toEqual([]);
    // Two other reasons that also read as "Needs you": a stack that will not start, and a review that reached no agent.
    expect(withRow(issueRow('PAN-1', { stage: 'needs-you', summary: 'The stack would not start.' }))).toHaveLength(1);
    expect(withRow(issueRow('PAN-1', { stage: 'needs-you', summary: 'The review reached no agent.', alertId: 'feedback-undelivered:PAN-1' }))).toHaveLength(1);
  });

  it('tells the other reason of an issue once, when one of its two questions is closed', () => {
    const both = list({ subjects: [asks('a', 'PAN-1'), asks('b', 'PAN-1')], feedRows: [issueRow('PAN-1')] });
    const closed = resolved({ dismissedSubjectIds: new Set(['a']) });
    expect(openNeedsYouItems(both, closed)[0]!.row).toBeDefined();
    expect(dismissedNeedsYouItems(both, closed)).toEqual([expect.objectContaining({ ask: 'a?' })]);
    expect(dismissedNeedsYouItems(both, closed)[0]).not.toHaveProperty('row');
  });

  it('never adds an item', () => {
    const all = list({ subjects: [asks('a')], feedRows: [issueRow('PAN-1'), entry('note:1')] });
    expect(keys(openNeedsYouItems(all, resolved()))).toEqual(keys(all));
  });
});

describe('buildNeedsYouList: sign-ins (PAN-7797)', () => {
  const signIn = (id: string, site: string, at: number, extra: Partial<AgentRequestRow> = {}): AgentRequestRow => ({
    id, kind: 'sign-in', agentId: 'agent-pan-6604', agentKind: 'agent', issueId: 'PAN-6604', label: 'agent-pan-6604 · PAN-6604',
    name: site, prompt: `Needs ${site}`, tabId: `tab-${id}`,
    createdAt: `2026-12-28T10:0${at}:00.000Z`, expiresAt: `2026-12-29T10:0${at}:00.000Z`, ...extra,
  });
  const signIns = (...agentRequests: AgentRequestRow[]) => list({ decisions: feedDecisions({ agentRequests }, new Map()) });

  it('has one item per issue, also for two agents, with a key that stays when the second joins', () => {
    const slack = signIn('a', 'Slack', 1);
    const [one, ...none] = signIns(slack);
    expect(none).toEqual([]);
    expect(one).toMatchObject({ key: 'decision:sign-in:PAN-6604', title: 'Sign in to Slack for PAN-6604', ask: 'Needs Slack', projectKey: 'overdeck', since: slack.createdAt });

    const [both, ...rest] = signIns(signIn('b', 'GitHub', 2, { agentId: 'chat', agentKind: 'conversation', issueId: 'pan-6604' }), slack);
    expect(rest).toEqual([]);
    expect(both).toMatchObject({
      key: one!.key,
      title: 'Sign in to Slack and GitHub for PAN-6604',
      ask: 'Needs Slack',
      decision: {
        blocking: true,
        kinds: ['signInRequest'],
        agentRequest: {
          id: 'sign-in:PAN-6604', kind: 'sign-in', agentId: 'agent-pan-6604', expiresAt: slack.expiresAt,
          browser: 'overdeck', signIns: [{ id: 'a', site: 'Slack', tabId: 'tab-a', url: null, why: null }, { id: 'b', site: 'GitHub', tabId: 'tab-b', agentId: 'chat', agentKind: 'conversation' }],
        },
      },
    });
  });

  it('has its own item for the sign-ins in the person\'s own browser, with their address (PAN-7838)', () => {
    const url = 'https://github.com/login';
    const items = signIns(signIn('a', 'Slack', 1, { why: 'It stays open.' }), signIn('b', 'GitHub', 2, { tabId: undefined, url }));
    expect(items.map((item) => item.key).sort()).toEqual(['decision:own-sign-in:PAN-6604', 'decision:sign-in:PAN-6604']);
    const requests = items.map((item) => item.decision?.agentRequest);
    expect(requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'own-sign-in:PAN-6604', browser: 'own', signIns: [expect.objectContaining({ id: 'b', url, why: null, tabId: '' })] }),
      expect.objectContaining({ id: 'sign-in:PAN-6604', browser: 'overdeck', signIns: [expect.objectContaining({ id: 'a', url: null, why: 'It stays open.' })] }),
    ]));
    expect([isSignInGroupId('own-sign-in:PAN-6604'), isSignInGroupId('sign-in:PAN-6604')]).toEqual([false, true]);
  });

  it('counts the sites from three on, and names a site once', () => {
    expect(signIns(signIn('a', 'Slack', 1), signIn('b', 'GitHub', 2), signIn('c', 'Linear', 3))[0]!.title).toBe('Sign in to 3 sites for PAN-6604');
    expect(signIns(signIn('a', 'Slack', 1), signIn('b', 'slack', 2))[0]!.title).toMatch(/^Sign in to slack for PAN-6604$/i);
  });

  it('groups by the asker without an issue, and names it by its label', () => {
    const chat = { agentId: 'chat', agentKind: 'conversation', issueId: null, label: 'chat' } as const;
    const items = signIns(signIn('a', 'Slack', 1, chat), signIn('b', 'GitHub', 2, { ...chat, agentId: 'other', label: 'other' }));
    expect(items.map((item) => [item.key, item.title, item.projectKey])).toEqual([
      ['decision:sign-in:conversation:chat', 'Sign in to Slack for chat', 'krux'],
      ['decision:sign-in:conversation:other', 'Sign in to GitHub for other', undefined],
    ]);
  });
});
