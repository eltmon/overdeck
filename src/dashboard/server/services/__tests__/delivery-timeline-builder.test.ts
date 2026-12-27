/** PAN-7338: one merge becomes one row: where it starts, who built it, whose gates count and what is unknown. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DELIVERY_STEPS } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  queryByTypeSince: vi.fn(),
  hasDeliveryTimeline: vi.fn(),
  startDeliveryTimelineRecorder: vi.fn(),
}));
vi.mock('../../event-store.js', () => ({ getEventStore: () => ({ queryByTypeSince: mocks.queryByTypeSince }) }));
vi.mock('../../../../lib/cloister/delivery-timelines.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../lib/cloister/delivery-timelines.js')>(),
  hasDeliveryTimeline: mocks.hasDeliveryTimeline,
}));
vi.mock('../delivery-timeline-recorder.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../delivery-timeline-recorder.js')>(),
  startDeliveryTimelineRecorder: mocks.startDeliveryTimelineRecorder,
}));

import type { DeliveryTimelineRow } from '../../../../lib/cloister/delivery-timelines.js';
import type { TranscriptActivity } from '../../../../lib/cloister/transcript-activity.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { buildDeliveryTimeline, startDeliveryTimelines, type DeliveryTimelineDeps } from '../delivery-timeline-builder.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
/** The timeline of the base case: work from T0, opened after 1 h, merged after 2 h. */
const T0 = Date.parse('2026-12-20T10:00:00.000Z');
const OPENED = T0 + HOUR;
const MERGED = T0 + 2 * HOUR;
const JOURNALED = MERGED + 5_000;
const iso = (ms: number) => new Date(ms).toISOString();
const merge = { issueId: 'PAN-1', at: JOURNALED, branch: null };
const PRIMARY = '/p/overdeck';
const WORKSPACE = `${PRIMARY}/workspaces/feature-pan-1`;

type Agent = Awaited<ReturnType<DeliveryTimelineDeps['listAgents']>>[number];
type Conversation = Awaited<ReturnType<DeliveryTimelineDeps['listConversations']>>[number];
const agent = (role: Agent['role'], patch: Partial<Agent> = {}): Agent =>
  ({ id: `agent-${role}`, role, workspace: WORKSPACE, startedAt: iso(T0), ...patch });
const conversation = (patch: Partial<Conversation> = {}): Conversation =>
  ({ name: 'chat', tmuxSession: 'conv-chat', cwd: '/w/x', createdAt: iso(T0), issueWork: { reasons: ['commits'] }, ...patch });
const activity = (firstAt: number | null, patch: Partial<TranscriptActivity> = {}): TranscriptActivity =>
  ({ firstAt, lastAt: firstAt, model: [], tool: [], gateCommand: [], queuedGate: false, folders: [], ...patch });
const gate = (workspace: string, endedAt: number, patch = {}) =>
  ({ releasedAt: endedAt, gate: 'vitest', workspace, waitedMs: 2 * MIN, ranMs: 3 * MIN, ...patch });

/** `activities` answers by session id; a function sees the query. */
async function build(
  activities: Record<string, TranscriptActivity | null | ((sinceMs: number) => TranscriptActivity)>,
  overrides: Partial<DeliveryTimelineDeps> = {},
  ref = merge,
  isNew = true,
) {
  const rows: DeliveryTimelineRow[] = [];
  const outcome = await buildDeliveryTimeline(ref, {
    now: () => MERGED + HOUR,
    projectOfIssue: () => ({ key: 'overdeck', config: { github_repo: 'eltmon/overdeck' } as ProjectConfig }),
    hasTimeline: () => false,
    findPullRequest: async () => ({ number: 10, openedAt: OPENED, mergedAt: MERGED, previousMergedAt: null }),
    readCi: async () => ({ running: [], queued: [] }),
    listJournalEvents: () => [],
    readWorkspaceJournal: () => null,
    listAgents: async () => [agent('work')],
    listConversations: async () => [],
    listTranscripts: async (id) => [{ kind: 'claude', path: `/t/${id}` }],
    transcriptModifiedAt: async () => MERGED,
    readActivity: async ({ path, sinceMs }) => {
      const answer = activities[path.slice('/t/'.length)] ?? null;
      return typeof answer === 'function' ? answer(sinceMs) : answer;
    },
    readGates: async () => ({ since: 1, entries: [] }),
    record: (row) => { rows.push(row); return 'recorded'; },
    forgetCi: () => undefined,
    ...overrides,
  }, isNew);
  return { outcome, row: rows[0] };
}
const working = { 'agent-work': activity(T0, { model: [[T0, T0 + 10 * MIN]] }) };
const nullSteps = (row: DeliveryTimelineRow | undefined) => DELIVERY_STEPS.filter((step) => row!.steps[step] === null);

describe('buildDeliveryTimeline', () => {
  it('says for each read whether the merge is new, and forgets its runs once it is recorded (PAN-7573)', async () => {
    const said: unknown[] = [];
    for (const isNew of [true, false]) {
      await build(working, {
        findPullRequest: async (_repo, _branch, _at, fresh) => { said.push(fresh); return { number: 10, openedAt: OPENED, mergedAt: MERGED, previousMergedAt: null }; },
        readCi: async (_repo, _branch, _from, _to, key, fresh) => { said.push(key, fresh); return { running: [], queued: [] }; },
        forgetCi: (key) => { said.push(`forget ${key}`); },
      }, merge, isNew);
    }
    const key = `${merge.issueId}:${merge.at}`;
    expect(said).toEqual([true, key, true, `forget ${key}`, false, key, false, `forget ${key}`]);
    const forgetCi = vi.fn();
    expect((await build(working, { readCi: async () => { throw new Error('refused'); }, forgetCi })).outcome).toBe('retry');
    expect(forgetCi).not.toHaveBeenCalled();
  });

  it('records the steps, the phases and the way of a merge', async () => {
    const { outcome, row } = await build({
      'agent-plan': activity(T0 - 30 * MIN, { model: [[T0 - 30 * MIN, T0 - 20 * MIN]] }),
      'agent-work': activity(T0, { model: [[T0, T0 + 10 * MIN]], tool: [[T0 + 10 * MIN, T0 + 15 * MIN]] }),
      'agent-review': activity(OPENED + 10 * MIN, { model: [[OPENED + 10 * MIN, OPENED + 20 * MIN]], gateCommand: [[OPENED + 20 * MIN, OPENED + 25 * MIN]] }),
    }, {
      listAgents: async () => [agent('plan'), agent('work'), agent('review')],
      listJournalEvents: () => [
        { at: iso(OPENED + 40 * MIN), type: 'review.verdict' }, { at: iso(OPENED), type: 'review.requested' }, { at: iso(JOURNALED), type: 'merge.completed' },
      ],
      readWorkspaceJournal: () => [{ at: iso(OPENED), type: 'review.requested' }],
      readGates: async () => ({ since: 1, entries: [gate(WORKSPACE, T0 + 20 * MIN), gate('/elsewhere', T0 + 40 * MIN, { issueId: 'PAN-1' })] }),
      readCi: async () => ({ running: [[OPENED + 30 * MIN, OPENED + 45 * MIN]], queued: [[OPENED + 28 * MIN, OPENED + 30 * MIN]] }),
    });
    expect(outcome).toBe('recorded');
    expect(row).toEqual({
      issueId: 'PAN-1', projectKey: 'overdeck', repository: 'eltmon/overdeck', journaledAt: JOURNALED, prNumber: 10,
      way: 'pipeline', startedAt: T0 - 30 * MIN, workStartedAt: T0, openedAt: OPENED, mergedAt: MERGED,
      gateMs: 10 * MIN,
      steps: {
        reviewer: 15 * MIN, model: 20 * MIN, tool: 5 * MIN, gateRunning: 6 * MIN, gateWaiting: 4 * MIN,
        ciRunning: 15 * MIN, runnerWait: 2 * MIN, reviewWait: 13 * MIN, still: 70 * MIN,
      },
    });
  });

  it.each([
    ['the merge before it on the branch', { findPullRequest: async () => ({ number: 11, openedAt: OPENED, mergedAt: MERGED, previousMergedAt: T0 - HOUR }) }],
    ['the merge before it in the journal', { listJournalEvents: () => [{ at: iso(T0 - HOUR), type: 'merge.completed' }, { at: iso(JOURNALED), type: 'merge.completed' }] }],
  ])('starts a second pull request after %s', async (_name, overrides) => {
    const since: number[] = [];
    const { row } = await build({ 'agent-work': (sinceMs) => { since.push(sinceMs); return activity(T0); } }, overrides);
    expect(since).toEqual([T0 - HOUR]);
    expect(row).toMatchObject({ startedAt: T0, workStartedAt: T0 });
  });

  it('calls a pull request that a conversation built a conversation, also when the issue has an older work agent', async () => {
    const { row } = await build(
      { 'agent-work': activity(null), 'conv-chat': activity(T0 + 5 * MIN) },
      { listConversations: async () => [conversation(), conversation({ name: 'agent-work', tmuxSession: 'agent-work' })] },
    );
    expect(row).toMatchObject({ way: 'conversation', startedAt: T0 + 5 * MIN, workStartedAt: null });
  });

  it('asks for a conversation only the records on the branch of the pull request', async () => {
    const readActivity = vi.fn(async () => activity(T0));
    await build({}, { listAgents: async () => [agent('work')], listConversations: async () => [conversation()], readActivity }, { ...merge, branch: 'feature/pan-1-b' });
    expect(readActivity).toHaveBeenCalledWith({ path: '/t/agent-work', kind: 'claude', branch: null, sinceMs: 0, untilMs: MERGED });
    expect(readActivity).toHaveBeenCalledWith(expect.objectContaining({ path: '/t/conv-chat', branch: 'feature/pan-1-b' }));
  });

  it.each([
    ['an author whose harness has no reader', { listTranscripts: async () => [{ kind: 'kimi' as const, path: '/t/agent-work' }] }],
    ['an author whose transcript is gone', { transcriptModifiedAt: async () => null }],
    ['conversations without a record on the branch', { listAgents: async () => [], listConversations: async () => [conversation({ issueWork: { reasons: ['pull-request'] } })] }],
  ])('stores the reviewer and nothing after it for %s', async (_name, overrides) => {
    const { outcome, row } = await build({ ...working, 'conv-chat': activity(null) }, overrides);
    expect(outcome).toBe('recorded');
    expect(row).toMatchObject({ startedAt: null, gateMs: null });
    expect(nullSteps(row)).toEqual(DELIVERY_STEPS.slice(1));
  });

  it('ignores an unreadable session from before the previous merge and an unreadable conversation without commits', async () => {
    const { row } = await build(working, {
      findPullRequest: async () => ({ number: 11, openedAt: OPENED, mergedAt: MERGED, previousMergedAt: T0 - HOUR }),
      listAgents: async () => [agent('work'), agent('strike', { startedAt: iso(T0 - 2 * HOUR) })],
      listConversations: async () => [conversation({ issueWork: { reasons: ['cost'] } })],
      transcriptModifiedAt: async (path) => (path.endsWith('strike') ? T0 - HOUR - 1 : MERGED),
    });
    expect(nullSteps(row)).toEqual([]);
  });

  describe('an author without a reader that finished before the first record that can be read', () => {
    const PLANNED = T0 - HOUR;
    /** The transcripts whose path ends in `-pi` have no reader and were last written at `endedAt`. */
    const pi = (endedAt: number): Partial<DeliveryTimelineDeps> => ({
      listTranscripts: async (id) => (id === 'agent-both'
        ? [{ kind: 'claude', path: '/t/agent-both' }, { kind: 'pi', path: '/t/agent-both-pi' }]
        : [{ kind: id.endsWith('-pi') ? 'pi' : 'claude', path: `/t/${id}` }]),
      transcriptModifiedAt: async (path) => (path.endsWith('-pi') ? endedAt : MERGED),
    });
    const planner = agent('plan', { id: 'agent-plan-pi', startedAt: iso(PLANNED) });

    it('makes the start and the author unknown for a planner, and keeps the start of the work', async () => {
      const { row } = await build(working, { ...pi(T0 - MIN), listAgents: async () => [planner, agent('work')] });
      expect(row).toMatchObject({ way: 'pipeline', startedAt: null, workStartedAt: T0 });
      expect(nullSteps(row)).toEqual(DELIVERY_STEPS.slice(1));
    });

    it('still calls it a pipeline when a conversation built what the planner planned', async () => {
      const { row } = await build({ 'conv-chat': activity(T0) }, {
        ...pi(T0 - MIN), listAgents: async () => [planner], listConversations: async () => [conversation()],
      });
      expect(row).toMatchObject({ way: 'pipeline', startedAt: null, workStartedAt: null });
      expect(nullSteps(row)).toEqual(DELIVERY_STEPS.slice(1));
    });

    it('makes the start of the work unknown when the work agent changed its harness', async () => {
      const { row } = await build(
        { 'agent-plan': activity(PLANNED), 'agent-both': activity(T0 + 31 * MIN) },
        { ...pi(T0 + 30 * MIN), listAgents: async () => [agent('plan'), agent('work', { id: 'agent-both' })] },
      );
      expect(row).toMatchObject({ way: 'pipeline', startedAt: null, workStartedAt: null });
      expect(nullSteps(row)).toEqual(DELIVERY_STEPS.slice(1));
    });
  });

  it('makes everything unknown when a verdict has no reviewer record', async () => {
    const { row } = await build(working, { listJournalEvents: () => [{ at: iso(OPENED + MIN), type: 'review.verdict' }] });
    expect(nullSteps(row)).toEqual([...DELIVERY_STEPS]);
  });

  it.each([
    ['unknown when the only reviewer record is before the timeline', T0 - 10 * MIN, [...DELIVERY_STEPS]],
    ['known when the reviewer also has a record in the timeline', OPENED + 10 * MIN, []],
  ])('keeps the reviewer %s', async (_name, lastAt, unknown) => {
    const { row } = await build(
      { ...working, 'agent-review': activity(T0 - 30 * MIN, { lastAt }) },
      {
        listAgents: async () => [agent('work'), agent('review')],
        listJournalEvents: () => [{ at: iso(OPENED + MIN), type: 'review.verdict' }],
        readWorkspaceJournal: () => [],
      },
    );
    expect(row!.startedAt).toBe(T0);
    expect(nullSteps(row)).toEqual(unknown);
  });

  it('makes the gates and everything below unknown when the journal events are gone', async () => {
    const late = { now: () => T0 + 7 * 24 * HOUR + MIN };
    expect(nullSteps((await build(working, late)).row)).toEqual(DELIVERY_STEPS.slice(3));
    const kept = await build(working, { ...late, readWorkspaceJournal: () => [{ at: iso(OPENED), type: 'review.requested' }] });
    expect(nullSteps(kept.row)).toEqual([]);
  });

  it('tries again when the jobs cannot be read, and gives them up after 24 hours', async () => {
    const readCi = async () => { throw new Error('quota pause'); };
    expect(await build(working, { readCi })).toEqual({ outcome: 'retry', row: undefined });
    const { outcome, row } = await build(working, { readCi, now: () => MERGED + 24 * HOUR + 1 });
    expect(outcome).toBe('recorded');
    expect(nullSteps(row)).toEqual(DELIVERY_STEPS.slice(5));
  });

  it('tries again at any age when the pull requests cannot be read', async () => {
    const findPullRequest = async () => { throw new Error('quota pause'); };
    expect(await build(working, { findPullRequest, now: () => MERGED + 6 * 24 * HOUR })).toEqual({ outcome: 'retry', row: undefined });
  });

  it.each([
    ['a project without GitHub', { projectOfIssue: () => ({ key: 'x', config: {} as ProjectConfig }) }],
    ['a polyrepo project', { projectOfIssue: () => ({ key: 'x', config: { github_repo: 'a/b', workspace: { type: 'polyrepo' } } as ProjectConfig }) }],
    ['an unknown project', { projectOfIssue: () => null }],
    ['a merge that has a row', { hasTimeline: () => true }],
    ['a merge without a pull request', { findPullRequest: async () => null }],
      ])('skips %s', async (_name, overrides) => {
    expect((await build(working, overrides)).outcome).toBe('skipped');
  });

  it.each([
    ['skips a pull request that has a row, and forgets its CI runs', 'duplicate', 'skipped', 1],
    ['tries a failed write again, and keeps the CI runs for it', 'failed', 'retry', 0],
  ] as const)('%s', async (_name, write, outcome, forgotten) => {
    const forgetCi = vi.fn();
    expect((await build(working, { record: () => write, forgetCi })).outcome).toBe(outcome);
    expect(forgetCi).toHaveBeenCalledTimes(forgotten);
  });

  describe('the gate log', () => {
    const during = T0 + 30 * MIN;
    const entries = (...list: ReturnType<typeof gate>[]) => ({ readGates: async () => ({ since: 1, entries: list }) });

    it('is read from the start of the timeline to the merge, as of now (PAN-7362)', async () => {
      const readGates = vi.fn(async () => ({ since: 1, entries: [] }));
      await build(working, { readGates });
      expect(readGates).toHaveBeenCalledWith(T0, MERGED, MERGED + HOUR);
    });

    it("does not count another issue's workspace below the primary checkout", async () => {
      const { row } = await build(working, {
        listAgents: async () => [agent('work', { workspace: PRIMARY })],
        ...entries(gate(`${PRIMARY}/workspaces/feature-pan-2`, during), gate(`${PRIMARY}-old`, during), gate(`${PRIMARY}/packages/x`, during + HOUR / 2)),
      });
      expect(row!.steps).toMatchObject({ gateRunning: 3 * MIN, gateWaiting: 2 * MIN });
    });

    it("counts a conversation's folder only while the conversation ran a gate there", async () => {
      const chat = activity(T0, { folders: ['/w/x/src', '/w/x'], gateCommand: [[during - 5 * MIN, during]], queuedGate: true });
      const { row } = await build({ 'conv-chat': chat }, {
        listAgents: async () => [],
        listConversations: async () => [conversation()],
        ...entries(gate('/w/x', during), gate('/w/x', during + 20 * MIN)),
      });
      expect(row!.steps).toMatchObject({ gateRunning: 3 * MIN, gateWaiting: 2 * MIN });
    });

    it('leaves the split unknown when a queued gate left no line, or the capture started later', async () => {
      const ran = { 'agent-work': activity(T0, { gateCommand: [[during, during + 5 * MIN]], queuedGate: true }) };
      for (const readGates of [
        async () => ({ since: 1, entries: [gate('/elsewhere', during)] }),
        async () => ({ since: T0 + 1, entries: [gate(WORKSPACE, during + 5 * MIN)] }),
        async () => ({ since: null, entries: [] }),
      ]) {
        const { row } = await build(ran, { readGates });
        expect(row!.gateMs).toBe(5 * MIN);
        expect(nullSteps(row)).toEqual(['gateRunning', 'gateWaiting']);
      }
    });
  });
});

describe('startDeliveryTimelines', () => {
  let home: string;
  let logs: string;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'], now: MERGED });
    home = mkdtempSync(join(tmpdir(), 'delivery-timelines-'));
    vi.stubEnv('OVERDECK_HOME', home);
    logs = join(home, 'verification-workers', 'admission');
    mkdirSync(logs, { recursive: true });
    for (const daysAgo of [32, 1]) writeFileSync(logFile(daysAgo), '');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const logFile = (daysAgo: number) => join(logs, `gate-log-${iso(MERGED - daysAgo * 24 * HOUR).slice(0, 10)}.jsonl`);

  it('gives the recorder the merges without a row', async () => {
    const event = (issueId: string, data?: Record<string, unknown>) =>
      ({ payload: { issueId, entry: { type: 'merge.completed', issueId, at: iso(T0), data } } });
    mocks.queryByTypeSince.mockReturnValue([event('PAN-1', { sourceBranch: 'feature/pan-1-b' }), event('PAN-2'), event('PAN-3')]);
    mocks.hasDeliveryTimeline.mockImplementation((issueId: string) => issueId === 'PAN-2');

    await startDeliveryTimelines(false);

    const { pastMerges } = mocks.startDeliveryTimelineRecorder.mock.calls[0]![0];
    expect(pastMerges()).toEqual([{ issueId: 'PAN-1', at: T0, branch: 'feature/pan-1-b' }, { issueId: 'PAN-3', at: T0, branch: null }]);
  });

  it('removes old gate log files and keeps newer ones', async () => {
    await startDeliveryTimelines(false);
    expect([existsSync(logFile(32)), existsSync(logFile(1))]).toEqual([false, true]);
  });

  it('does nothing on a peer dashboard', async () => {
    await startDeliveryTimelines(true);
    expect(mocks.startDeliveryTimelineRecorder).not.toHaveBeenCalled();
    expect(mocks.queryByTypeSince).not.toHaveBeenCalled();
    expect(existsSync(logFile(32))).toBe(true);
  });
});
