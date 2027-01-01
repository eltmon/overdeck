/** PAN-7283: the server gathers every source of the one Needs you list, and builds it for one caller. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeFeed, type FeedIssueRow } from '@overdeck/contracts';
import { needsYouReader } from '../needs-you-access.js';
import { createNeedsYouList, type NeedsYouInputName, type NeedsYouInputs, type NeedsYouReader } from '../needs-you-list.js';
import { createNeedsYouState, NEEDS_YOU_FEEDS, type NeedsYouFeeds } from '../needs-you-state.js';
import { CHECK_INTERVAL_MS, EMIT_DELAY_MS } from '../watched-reads.js';

const startFailed = {
  kind: 'issue', key: 'issue:PAN-2', issueId: 'PAN-2', projectKey: 'overdeck', title: null, stage: 'could-not-start', summary: 'It could not start.',
  at: new Date().toISOString(), trail: [], needsYou: true, prNumber: null, retry: 'agent-start', link: null,
} as FeedIssueRow;

const everything: NeedsYouReader = { feed: () => true, input: () => true };

function setup() {
  const inputs: NeedsYouInputs = {
    waiting: { subjects: [{ agentId: 'agent-pan-1', source: 'agent', issueId: 'PAN-1', kinds: ['permissionRequest'], permissionRequestIds: ['p1'], since: '' }], permissions: [{ requestId: 'p1', agentId: 'agent-pan-1' }] },
    issues: { 'PAN-3': { attention: 'needs-you' } },
    activity: [...composeFeed([startFailed], { now: Date.now() }).needsYou],
    managedBots: [{ kind: 'entry', key: 'entry:managed-bot:mb_1', family: 'other', source: 'managed-bots', level: 'info', message: 'Ops asks to do one step. Approve or deny on the Bots page.', details: null, at: '2026-12-31T12:00:00.000Z', since: '2026-12-31T12:00:00.000Z', needsYou: true, link: '/bots' }],
    flywheel: [{ key: 'decide', text: 'decide', label: 'decide' }, { key: 'see q-0000000a', text: 'see q-0000000a', label: 'see q-0000000a' }],
    diskAlert: { level: 'ok' } as NeedsYouInputs['diskAlert'],
    harnessAutoUpdate: { failures: [{ binary: 'codex', label: 'Codex', failedAt: '' }] } as unknown as NeedsYouInputs['harnessAutoUpdate'],
    planHomeDrift: { homes: [{ project: 'demo', name: 'Demo', branch: 'main', upstream: 'origin/main', place: 'GitHub', commits: 21, since: '2026-12-20T12:00:00.000Z', onlyOrder: true, why: null, details: null }] },
    githubApp: { check: null, missingSince: null },
    planUsage: { snapshot: null, warnPercent: 80 },
  };
  const feeds: NeedsYouFeeds = {
    revision: 7,
    ages: {},
    unanswered: [],
    feeds: {
      pendingInput: [{ name: 'chat', title: 'Chat', pendingInputKinds: ['paneChoice'] }],
      agentRequests: { requests: [] },
      questions: { questions: [{ id: 'q-0000000a', askerKind: 'conversation', askerId: 'chat', issueId: null, title: 'Which?', context: 'c', askedAt: '' }], endedIds: [] },
      budgetHolds: { holds: [{ id: 'h1', issueId: 'PAN-2', scope: 'run', detail: {}, createdAt: '' }] },
      usageLimitHold: { entries: [], run: null },
    },
  };
  const reads = Object.fromEntries(Object.keys(inputs).map((name) => [name, vi.fn(async () => inputs[name as NeedsYouInputName])])) as unknown as Record<NeedsYouInputName, ReturnType<typeof vi.fn>>;
  const changed = vi.fn();
  const list = createNeedsYouList({
    sources: Object.fromEntries(Object.entries(reads).map(([name, read]) => [name, { read }])) as never,
    readFeeds: vi.fn(async () => feeds),
    changed,
    titleOf: (id) => (id === 'PAN-1' ? 'Export' : undefined),
    projects: () => ({ issue: () => 'overdeck', conversation: () => 'krux' }),
  });
  return { inputs, feeds, reads, changed, list };
}
const keysOf = async (list: ReturnType<typeof setup>['list'], reader = everything) => (await list.read(reader)).items.map((item) => item.key).sort();

describe('the server\'s Needs you list (PAN-7283)', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('holds what every feed and every other source says, each thing once', async () => {
    const { list } = setup();
    expect(await keysOf(list)).toEqual([
      'conversation:chat', 'decision:budget-hold:h1', 'decision:harness-update:codex', 'decision:plan-home-drift:demo', 'decision:q-0000000a', 'entry:managed-bot:mb_1', 'flywheel:decide', 'issue:PAN-1', 'issue:PAN-3',
    ]);
    expect((await list.read(everything)).items.find((item) => item.key === 'issue:PAN-1')).toMatchObject({ title: 'PAN-1 — Export', projectKey: 'overdeck' });
  });

  it('contains neither the entry nor the text of a message of another person, and does not name the feed (PAN-7881)', async () => {
    const { list, feeds } = setup();
    const before = await keysOf(list);
    Object.assign(feeds.feeds, { toApprove: { entries: [{ id: 'm-1', text: 'a secret plan' }], decided: [], othersCanWrite: true, noticeSeen: true } });
    expect(await keysOf(list)).toEqual(before);
    const { items, missing } = await list.read(everything);
    expect(JSON.stringify({ items, missing })).not.toMatch(/m-1|a secret plan/);
    const { toApprove: _gone, ...others } = feeds.feeds;
    Object.assign(feeds, { feeds: others, unanswered: ['toApprove'] });
    expect((await list.read(everything)).missing).not.toContain('toApprove');
  });

  it('gives a caller the issue row that a decision it may not read stands for', async () => {
    const { list } = setup();
    const keys = await keysOf(list, { ...everything, feed: (name) => name !== 'budgetHolds' });
    expect(keys).toContain('issue:PAN-2');
    expect(keys).not.toContain('decision:budget-hold:h1');
  });

  it("lists the Flywheel's item to a caller that may not read the question it names", async () => {
    const { list } = setup();
    const keys = await keysOf(list, { ...everything, feed: (name) => name !== 'questions' });
    expect(keys).toContain('flywheel:see q-0000000a');
    expect(keys).not.toContain('decision:q-0000000a');
  });

  it('keeps the last answer of a source that fails, and names one that never answered', async () => {
    const { list, reads, feeds } = setup();
    reads.flywheel.mockRejectedValueOnce(new Error('no transcript'));
    expect((await list.read(everything)).missing).toEqual(['flywheel']);
    expect((await list.read({ ...everything, input: (name) => name !== 'flywheel' })).missing).toEqual([]);
    expect(await list.read(everything)).toMatchObject({ missing: [] });

    reads.waiting.mockRejectedValue(new Error('gone'));
    delete feeds.feeds.pendingInput;
    feeds.unanswered = ['pendingInput'];
    const later = await list.read(everything);
    expect(later.missing).toEqual([]);
    expect(later.items.map((item) => item.key)).toEqual(expect.arrayContaining(['issue:PAN-1', 'conversation:chat']));
  });

  it('reads little for the Live Activity, which asks every 5 s all day while no page is open', async () => {
    const { reads, feeds } = setup();
    const feedReads = Object.fromEntries(NEEDS_YOU_FEEDS.map((name) => [name, vi.fn(() => feeds.feeds[name] ?? {})])) as Record<(typeof NEEDS_YOU_FEEDS)[number], ReturnType<typeof vi.fn>>;
    const state = createNeedsYouState(feedReads, () => {});
    const list = createNeedsYouList({
      sources: Object.fromEntries(Object.entries(reads).map(([name, read]) => [name, { read }])) as never,
      readFeeds: state.read, changed: state.bump, titleOf: () => undefined, projects: () => ({ issue: () => undefined, conversation: () => undefined }),
    });
    for (let tick = 0; tick < 12; tick += 1) {
      expect((await list.read(everything, state.revision(), 'background')).items.length).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(feedReads.pendingInput.mock.calls.length).toBe(4);
    expect(reads.activity.mock.calls.length).toBe(4);
    expect(reads.flywheel.mock.calls.length).toBe(1);
  });

  it('announces nothing for one read, whose answer already holds every source (PAN-7515)', async () => {
    const { list, changed } = setup();
    await list.read(everything);
    await vi.advanceTimersByTimeAsync(EMIT_DELAY_MS * 2);
    expect(changed).not.toHaveBeenCalled();
  });

  it('checks its sources and announces a change only while a visible page holds it', async () => {
    const { list, inputs, reads, changed } = setup();
    await list.read(everything);
    await vi.advanceTimersByTimeAsync(EMIT_DELAY_MS);
    reads.activity.mockClear();
    changed.mockClear();
    inputs.activity = [];
    list.wake('activity');
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 3);
    expect(reads.activity).not.toHaveBeenCalled();

    const release = list.retain();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS + EMIT_DELAY_MS);
    expect(changed).toHaveBeenCalledTimes(1);
    release();
    reads.activity.mockClear();
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS * 3);
    expect(reads.activity).not.toHaveBeenCalled();
  });
});

describe('needsYouReader: no caller gets more than on the routes themselves', () => {
  const INPUTS = Object.keys(setup().inputs) as NeedsYouInputName[];
  const may = (kind: string | undefined, scopes: string[], viaChannel = false) => {
    const reader = needsYouReader({ kind, scopes, viaChannel });
    return { feeds: NEEDS_YOU_FEEDS.filter(reader.feed), inputs: INPUTS.filter(reader.input) };
  };

  it('gives the operator everything', () => {
    expect(may('root-session', ['admin'])).toEqual({ feeds: [...NEEDS_YOU_FEEDS], inputs: INPUTS });
  });

  it('gives a phone everything but the operator-only feeds', () => {
    const { feeds, inputs } = may('phone', ['read:conversations', 'read:state'], true);
    expect(feeds).toEqual(['pendingInput', 'agentRequests', 'questions', 'usageLimitHold', 'connectionBreaks', 'backendRestart', 'fleet', 'toApprove']);
    // PAN-8187: a step of a managed bot waits only for a person who may approve.
    expect(inputs).toEqual(INPUTS.filter((name) => name !== 'managedBots'));
    expect(may('phone', ['read:conversations', 'read:state', 'approve'], true).inputs).toEqual(INPUTS);
    expect(may('internal-token', ['admin']).inputs).not.toContain('managedBots');
  });

  it('gives a token without read:state only who waits, and never the questions', () => {
    const { feeds, inputs } = may('token', ['read:conversations']);
    expect(feeds).not.toContain('questions');
    expect(inputs).toEqual(['waiting', 'issues']);
  });

  it('gives a token the questions only for the list that is text (PAN-8361)', async () => {
    const { list } = setup();
    const token = { kind: 'token', scopes: ['read:conversations', 'read:state'], viaChannel: false };
    const text = needsYouReader(token, { questionTitles: true });
    expect(await keysOf(list, text)).toContain('decision:q-0000000a');
    expect(await keysOf(list, text)).not.toContain('flywheel:see q-0000000a');
    expect(await keysOf(list, needsYouReader(token))).not.toContain('decision:q-0000000a');
    // The option adds the questions and nothing else, and only for a token.
    expect(NEEDS_YOU_FEEDS.filter((name) => text.feed(name) !== needsYouReader(token).feed(name))).toEqual(['questions']);
    expect(needsYouReader({ ...token, kind: undefined }, { questionTitles: true }).feed('questions')).toBe(false);
  });
});
