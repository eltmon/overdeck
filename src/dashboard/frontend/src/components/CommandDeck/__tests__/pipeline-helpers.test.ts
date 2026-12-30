import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectFeature } from '../ProjectTree/ProjectNode';
import type { DerivedIssueState } from '../../../types';
import type { IssueBuilder } from '../../../lib/issueBuilders';
import {
  bucketFeaturePhase,
  groupPipelineEntries,
  homeLaneFor,
  homeStageTag,
  homeWhoFor,
  isNeedsYouFeature,
  isStalledFeature,
  issueStanding,
  laneIssueIds,
  lastActivityAt,
  listRowStanding,
  pipelineChipFor,
  pipelineRowStatus,
  sublineFor,
} from '../pipeline-helpers';

const DAYS = 24 * 60 * 60 * 1000;

function makeFeature(overrides: Partial<ProjectFeature> = {}): ProjectFeature {
  return {
    issueId: 'PAN-1',
    title: 'Test issue',
    projectName: 'overdeck',
    branch: 'feature/pan-1',
    status: 'idle',
    stateLabel: 'open',
    agentStatus: null,
    hasPlanning: false,
    hasPrd: false,
    hasState: true,
    isShadow: false,
    sessions: [],
    resourceDetails: {
      hasWorkspace: true,
      localBranchCount: 0,
      remoteBranchCount: 0,
      tmuxSessionCount: 0,
      prs: [],
      hasXbrief: false,
      hasTasks: true,
      dockerContainerCount: 0,
      conversations: [],
    },
    ...overrides,
  };
}

function makeBucket(feature: ProjectFeature, derived?: DerivedIssueState) {
  return { feature, derived, phase: 'work' as const };
}

function derivedState(state: DerivedIssueState['state'], extra: Partial<DerivedIssueState> = {}): DerivedIssueState {
  return { issueId: 'PAN-1', state, ...extra };
}

describe('needs-you classification', () => {
  it('requires the canonical planned-backlog bucket for plan approval', () => {
    const base = makeFeature({ hasPrd: true, hasState: false });

    expect(isNeedsYouFeature({ ...base, pipelineBucket: 'planned_backlog' }, undefined)).toBe(true);
    expect(isNeedsYouFeature({ ...base, pipelineBucket: 'in_flight' }, undefined)).toBe(false);
    expect(isNeedsYouFeature({ ...base, pipelineBucket: 'zombie_pr' }, undefined)).toBe(false);
    expect(isNeedsYouFeature({ ...base, pipelineBucket: 'clean_terminal' }, undefined)).toBe(false);

    // PAN-5294: the pipeline has no Needs-you group; the entry stays in its phase lane.
    const groups = groupPipelineEntries([makeBucket({ ...base, pipelineBucket: 'zombie_pr' })]);
    expect(groups.find(group => group.key === 'building')?.entries).toHaveLength(1);
  });

  it('labels a canonical plan approval instead of claiming checks passed', () => {
    const feature = makeFeature({
      hasPrd: true,
      hasState: false,
      pipelineBucket: 'planned_backlog',
    });

    expect(sublineFor(makeBucket(feature))).toBe('plan approval pending');
  });

  it('labels an awaiting planning session as waiting for an answer', () => {
    const feature = makeFeature({
      sessions: [{
        id: 'planning-pan-1',
        type: 'planning',
        presence: 'active',
        awaitingInput: true,
        model: 'claude-sonnet-5',
        startedAt: '2026-07-12T00:00:00Z',
      } as any],
    });

    expect(sublineFor(makeBucket(feature))).toBe('waiting on your answer');
  });
});

// PAN-4605: a PR the pipeline never picked up is a Needs-you reason, and the
// subline carries the exact fix.
describe('pr-outside-pipeline classification (PAN-4605)', () => {
  it('is a needs-you feature and its subline carries the fix', () => {
    const feature = makeFeature();
    const fix = 'PR #7 (feature/pan-1) is checked out in /home/me/hoff. Run `pan review request PAN-1`.';
    const derived = derivedState('in-review', {
      attention: 'pr-outside-pipeline',
      prOutsidePipeline: { prNumber: 7, fix, worktreePath: '/home/me/hoff' },
    });

    expect(isNeedsYouFeature(feature, derived)).toBe(true);
    expect(sublineFor(makeBucket(feature, derived))).toBe(`review never started — ${fix}`);
    // PAN-5294: a needs-you issue stays in its phase lane (the Needs you panel lists it).
    const groups = groupPipelineEntries([makeBucket(feature, derived)]);
    expect(groups[0]?.key).toBe('building');
    expect(groups[0]?.entries).toHaveLength(1);
  });
});

// PAN-4399: a not-started work-start is its own Needs-you reason; a retrying
// one stays out of Needs-you but still explains the "work" phase subline.
describe('work-not-started classification (PAN-4399)', () => {
  it('is a needs-you feature and its subline names the error', () => {
    const feature = makeFeature();
    const derived = derivedState('working', {
      attention: 'work-not-started',
      workStart: { status: 'not-started', at: '2026-09-29T10:00:00.000Z', error: 'spawn guardrails still refused the work agent' },
    });

    expect(isNeedsYouFeature(feature, derived)).toBe(true);
    expect(sublineFor(makeBucket(feature, derived))).toBe(
      'work agent not started — spawn guardrails still refused the work agent',
    );
  });

  it('falls back to "run pan start" when the journal carries no error text', () => {
    const feature = makeFeature();
    const derived = derivedState('working', {
      attention: 'work-not-started',
      workStart: { status: 'not-started', at: '2026-09-29T10:00:00.000Z' },
    });

    expect(sublineFor(makeBucket(feature, derived))).toBe('work agent not started — run pan start');
  });

  it('a retrying workStart is not needs-you but names itself in the work-phase subline', () => {
    const feature = makeFeature();
    const derived = derivedState('working', {
      workStart: { status: 'retrying', at: '2026-09-29T10:00:00.000Z', nextRetryAt: '2026-09-29T10:10:00.000Z' },
    });

    expect(isNeedsYouFeature(feature, derived)).toBe(false);
    expect(sublineFor(makeBucket(feature, derived))).toBe('work agent start retrying');
  });

  // PAN-4210, review non-blocking #3: a Deacon-frozen retry is held, not
  // actively retrying — the subline must say so.
  it('a held workStart names the frozen Deacon instead of claiming an active retry', () => {
    const feature = makeFeature();
    const derived = derivedState('working', {
      workStart: { status: 'retrying', at: '2026-09-29T10:00:00.000Z', held: true },
    });

    expect(sublineFor(makeBucket(feature, derived))).toBe('work agent start held while the Deacon is frozen');
  });
});

describe('isStalledFeature', () => {
  it('returns true when the issue has an artifact signal but no live agent', () => {
    const feature = makeFeature({
      resourceDetails: { ...makeFeature().resourceDetails!, branchAheadOfMain: true },
    });
    expect(isStalledFeature(feature, undefined)).toBe(true);
  });

  it('is false for a planned issue, however old: nobody started it (PAN-8011)', () => {
    const feature = makeFeature({
      resourceDetails: { ...makeFeature().resourceDetails!, branchAheadOfMain: true },
      taskTotals: { total: 4, closed: 0, inProgress: 0, lastUpdated: new Date(Date.now() - 20 * DAYS).toISOString() },
    });
    const old = { branch: { aheadOfMain: 1, committedAt: new Date(Date.now() - 20 * DAYS).toISOString() } };
    const lane = (state: 'planned' | 'working') => {
      const derived = derivedState(state, old as Partial<DerivedIssueState>);
      const entry = { feature, derived, phase: bucketFeaturePhase(feature, derived) };
      return { stalled: isStalledFeature(feature, derived), lane: homeLaneFor(entry), standing: issueStanding(entry)?.kind ?? null };
    };
    expect(lane('planned')).toEqual({ stalled: false, lane: null, standing: null });
    expect(lane('working')).toEqual({ stalled: true, lane: 'stalled', standing: 'stalled' });
  });

  it('returns true when there is partial task progress and no live agent', () => {
    const feature = makeFeature({
      taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: new Date(Date.now() - 30 * DAYS).toISOString() },
    });
    expect(isStalledFeature(feature, undefined)).toBe(true);
  });

  it('returns true when there is an in-progress task and no live agent', () => {
    const feature = makeFeature({
      taskTotals: { total: 3, closed: 0, inProgress: 1, lastUpdated: new Date(Date.now() - 30 * DAYS).toISOString() },
    });
    expect(isStalledFeature(feature, undefined)).toBe(true);
  });

  it('returns true when there is a linked conversation and no live agent', () => {
    const feature = makeFeature({
      resourceDetails: {
        ...makeFeature().resourceDetails!,
        conversations: [{ id: 1, name: 'conv-1', title: 'Investigate', status: 'active' }],
      },
    });
    expect(isStalledFeature(feature, undefined)).toBe(true);
  });

  it('returns false when there is no artifact signal', () => {
    const feature = makeFeature({
      resourceDetails: { ...makeFeature().resourceDetails!, branchAheadOfMain: false, hasTasks: false },
      taskTotals: null,
    });
    expect(isStalledFeature(feature, undefined)).toBe(false);
  });

  it('returns false when a work session is active', () => {
    const feature = makeFeature({
      taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: new Date(Date.now() - 30 * DAYS).toISOString() },
      agentStatus: 'active',
    });
    expect(isStalledFeature(feature, undefined)).toBe(false);
  });

  it('returns false when a live agent session is present', () => {
    const feature = makeFeature({
      taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: new Date(Date.now() - 30 * DAYS).toISOString() },
      sessions: [
        {
          id: 'agent-pan-1',
          type: 'work',
          presence: 'active',
          model: 'claude-sonnet-5',
          startedAt: new Date(Date.now() - 1 * DAYS).toISOString(),
        } as any,
      ],
    });
    expect(isStalledFeature(feature, undefined)).toBe(false);
  });
});

describe('lastActivityAt', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-13T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('includes taskTotals.lastUpdated when no sessions or review updates exist', () => {
    const entry = makeBucket(
      makeFeature({
        taskTotals: { total: 2, closed: 1, inProgress: 0, lastUpdated: '2026-06-13T00:00:00Z' },
      }),
    );
    expect(lastActivityAt(entry)).toBe(new Date('2026-06-13T00:00:00Z').getTime());
  });
});

describe('groupPipelineEntries stalled bucket', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-13T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('places an artifact-bearing, agent-less, stale feature in the stalled group', () => {
    const feature = makeFeature({
      taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: '2026-05-13T00:00:00Z' },
    });
    const groups = groupPipelineEntries([makeBucket(feature)]);

    expect(groups.map(g => g.key)).toEqual(['building', 'review', 'ready', 'stalled']);
    const stalled = groups.find(g => g.key === 'stalled')!;
    expect(stalled.entries[0].phase).toBe('stalled');
    expect(pipelineChipFor(stalled.entries[0]).key).toBe('stalled');
  });

  it('keeps a recently-active artifact-bearing feature out of stalled', () => {
    const feature = makeFeature({
      taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: new Date(Date.now() - DAYS / 2).toISOString() },
    });
    const groups = groupPipelineEntries([makeBucket(feature)]);

    expect(groups.map(g => g.key)).toEqual(['building', 'review', 'ready']);
    expect(groups[0].entries).toHaveLength(1);
    expect(groups.some(g => g.key === 'stalled')).toBe(false);
  });

  it('keeps a live-agent feature out of stalled even when artifact signals exist', () => {
    const feature = makeFeature({
      taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: '2026-05-13T00:00:00Z' },
      sessions: [
        {
          id: 'agent-pan-1',
          type: 'work',
          presence: 'active',
          model: 'claude-sonnet-5',
          startedAt: '2026-07-12T00:00:00Z',
        } as any,
      ],
    });
    const groups = groupPipelineEntries([makeBucket(feature)]);

    expect(groups.map(g => g.key)).toEqual(['building', 'review', 'ready']);
    expect(groups[0].entries).toHaveLength(1);
    expect(groups.some(g => g.key === 'stalled')).toBe(false);
  });

  // PAN-5294 G-D5: Stalled claims first, so a stalled entry appears in no other lane.
  it('lets stalled claim an entry before its ready lane', () => {
    const feature = makeFeature({
      taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: '2026-05-13T00:00:00Z' },
    });
    const groups = groupPipelineEntries([makeBucket(feature, derivedState('ready'))]);

    expect(groups.map(g => g.key)).toEqual(['building', 'review', 'ready', 'stalled']);
    expect(groups.find(g => g.key === 'ready')?.entries).toHaveLength(0);
    expect(groups.find(g => g.key === 'stalled')?.entries).toHaveLength(1);
  });

  it('does not duplicate a stalled feature into its original phase group', () => {
    const feature = makeFeature({
      taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: '2026-05-13T00:00:00Z' },
    });
    const groups = groupPipelineEntries([makeBucket(feature)]);

    expect(groups.filter(g => g.key === 'stalled')).toHaveLength(1);
    expect(groups.find(g => g.key === 'building')?.entries).toHaveLength(0);
  });
});

describe('pipelineChipFor reads the derived state', () => {
  it('does not animate an issue whose reviewer asked for changes', () => {
    const chip = pipelineChipFor({
      feature: makeFeature(),
      derived: derivedState('changes-requested'),
      phase: 'review',
    });

    expect(chip.key).toBe('review');
    expect(chip.animate).toBe(false);
  });

  it('animates a live review', () => {
    const chip = pipelineChipFor({
      feature: makeFeature(),
      derived: derivedState('in-review'),
      phase: 'review',
    });

    expect(chip.key).toBe('review');
    expect(chip.animate).toBe(true);
  });

  it('flags a pull request the forge cannot merge as blocked', () => {
    const chip = pipelineChipFor({
      feature: makeFeature(),
      derived: derivedState('in-review', {
        pr: { url: 'https://example.com/pr/1', number: 1, reviewState: 'approved', checks: 'red', mergeable: true },
      }),
      phase: 'review',
    });

    expect(chip.key).toBe('blocked');
  });
});

// PAN-5294 G-D5: the Home lanes, their order and which phases they list.
describe('groupPipelineEntries Home lanes (PAN-5294)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-13T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function bucket(issueId: string, phase: BucketPhase, derived?: DerivedIssueState) {
    return { feature: makeFeature({ issueId }), derived, phase };
  }

  it('lists a planned issue in Building only while an agent is on it (PAN-7280)', () => {
    const planned = (id: string, over: Partial<ProjectFeature> = {}) => ({
      feature: makeFeature({ issueId: id, status: 'open', stateLabel: 'Todo', agentStatus: null, hasPlanning: true, ...over }),
      derived: derivedState('planned'),
      phase: 'plan' as const,
    });
    const entries = [
      planned('PAN-1'),
      planned('PAN-2', { specOnlyPlanned: true, pipelineBucket: 'planned_backlog' }),
      planned('PAN-3', { agentStatus: 'running' }),
      planned('PAN-4', { sessions: [{ type: 'planning', presence: 'active', model: 'unknown' } as any] }),
    ];
    for (const agentsPending of [false, true]) {
      const groups = groupPipelineEntries(entries, { agentsPending });
      expect(groups.flatMap(g => g.entries.map(e => `${g.key} ${e.feature.issueId}`)).sort()).toEqual(['building PAN-3', 'building PAN-4']);
    }
  });

  describe('a started issue nobody works on (PAN-7280)', () => {
    const HOUR = 60 * 60 * 1000;
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-24T12:00:00'));
    });
    afterEach(() => vi.useRealTimers());
    const started = (hoursAgo: number, over: Partial<ProjectFeature> = {}, derived: Partial<DerivedIssueState> = {}) => ({
      feature: makeFeature({
        agentStatus: null,
        sessions: [{ type: 'work', presence: 'ended', model: 'claude-sonnet-5', endedAt: new Date(Date.now() - hoursAgo * HOUR).toISOString() } as any],
        ...over,
      }),
      derived: derivedState('working', derived),
      phase: 'work' as const,
    });
    const laneOf = (entry: ReturnType<typeof started>, options = {}) =>
      groupPipelineEntries([entry], options).find(g => g.entries.length > 0)?.key;
    const fixLogin = (over: Partial<IssueBuilder> = {}): { builder: IssueBuilder } => ({
      builder: { kind: 'building', name: 'Fix login', href: '/conv/41', hint: 'Fix login is building it.', onlyLinked: false, ...over },
    });
    const LINK = { link: { text: 'Fix login', href: '/conv/41' } };
    const details = (over: object) => ({ resourceDetails: { prs: [], conversations: [], ...over } as any });

    it('stays in Building for 24 hours and says that no agent works on it, then it is stalled', () => {
      const recent = started(23.9);
      expect(laneOf(recent)).toBe('building');
      expect(pipelineRowStatus(recent, false)).toEqual({ tone: 'wait', headline: 'Building', rest: ': no agent working' });
      expect(laneOf(started(24))).toBe('stalled');
    });

    it.each([
      ['an agent', () => started(48, { agentStatus: 'idle' }), 'live', ': sonnet-5'],
      ['a live pane', () => started(48, {}, { agentLive: true }), 'live', ': sonnet-5'],
      ['an open pull request', () => started(48, details({ prs: [{ number: 1, title: 't', state: 'open', isDraft: false }] })), 'wait', ': no agent working'],
    ] as const)('stays in Building after 24 hours with %s', (_name, build, tone, rest) => {
      const entry = build();
      expect(laneOf(entry)).toBe('building');
      expect(pipelineRowStatus(entry, false)).toEqual({ tone, headline: 'Building', rest });
    });

    // The table "The words" of PAN-7562. Every case is 48 hours old, except the one that ended an hour ago.
    const WAITS = { kind: 'waiting', hint: 'Fix login waits for an answer.' } as const;
    const LEFT = { kind: 'waiting', hint: 'Fix login works on PAN-2 now.' } as const;
    it.each([
      ['works on it', () => ({ ...started(48), ...fixLogin() }), 'building', { tone: 'live', headline: 'Building', rest: ': Fix login', ...LINK, since: null }, 'Fix login is building it.'],
      ['works on it, and it never had an agent', () => ({ ...started(48, { sessions: [] }), ...fixLogin() }), 'building', { tone: 'live', headline: 'Building', rest: ': Fix login', ...LINK, since: null }, 'Fix login is building it.'],
      ['works on it, and it is only planned', () => ({ ...started(48), ...fixLogin(), derived: derivedState('planned'), phase: 'plan' as const }), 'building', { tone: 'live', headline: 'Building', rest: ': Fix login', ...LINK, since: null }, 'Fix login is building it.'],
      ['works on it, and it is in the backlog', () => ({ ...started(48), ...fixLogin(), derived: derivedState('backlog'), phase: 'todo' as const }), 'building', { tone: 'live', headline: 'Building', rest: ': Fix login', ...LINK, since: null }, 'Fix login is building it.'],
      ['asks something', () => ({ ...started(48), ...fixLogin(WAITS) }), 'building', { tone: 'wait', headline: 'Waiting', rest: ': Fix login', ...LINK, since: null }, WAITS.hint],
      ['went on to another issue', () => ({ ...started(48), ...fixLogin(LEFT) }), 'building', { tone: 'wait', headline: 'Waiting', rest: ': Fix login', ...LINK, since: null }, LEFT.hint],
      ['ended an hour ago', () => started(1), 'building', { tone: 'wait', headline: 'Building', rest: ': no agent working' }, 'started, but no agent is working on it'],
      ['ended two days ago', () => started(48), 'stalled', { tone: 'wait', headline: 'Stalled', rest: ': no agent since Dec 22', since: Date.parse('2026-12-22T12:00:00') }, 'It was started, but no agent or conversation works on it.'],
      ['works on it beside its own agent', () => ({ ...started(48, { agentStatus: 'idle', taskTotals: { total: 7, closed: 4, inProgress: 1, lastUpdated: null } }), ...fixLogin() }), 'building', { tone: 'live', headline: 'Building', rest: ': sonnet-5 · 4 of 7 items' }, 'writing code'],
      ['works on it beside a live pane of its own', () => ({ ...started(48, {}, { agentLive: true }), ...fixLogin(WAITS) }), 'building', { tone: 'live', headline: 'Building', rest: ': sonnet-5' }, 'writing code'],
    ] as const)('says so when the conversation %s (PAN-7562)', (_name, build, lane, status, hover) => {
      const groups = groupPipelineEntries([build()]);
      const group = groups.find(g => g.entries.length > 0)!;
      expect(group.key).toBe(lane);
      expect(pipelineRowStatus(group.entries[0]!, false)).toEqual(status);
      expect(sublineFor(group.entries[0]!)).toBe(hover);
      expect([...laneIssueIds(groups)]).toEqual(['PAN-1']);
    });

    describe('the time of the newest commit (PAN-7562)', () => {
      // No session and no task time: only the branch knows when somebody worked last.
      const committed = (committedAt: string | undefined, aheadOfMain = 2) => started(0, { sessions: [], ...details({ branchAheadOfMain: true }) }, {
        branch: { name: 'feature/pan-1', aheadOfMain, pushed: true, ...(committedAt ? { committedAt } : {}) },
      });

      it('keeps an issue with a commit of an hour ago in Building, with that time as its age', () => {
        const entry = committed('2026-12-24T11:00:00');
        expect(laneOf(entry)).toBe('building');
        expect(pipelineRowStatus(entry, false).rest).toBe(': no agent working');
        expect(lastActivityAt(entry)).toBe(Date.parse('2026-12-24T11:00:00'));
      });

      it.each([
        ['two days ago', '2026-12-22T11:00:00', 'no agent since Dec 22'],
        ['in another year', '2025-12-25T12:00:00', 'no agent since Dec 25, 2025'],
        ['at an unknown time', undefined, 'no agent'],
      ])('calls it Stalled with the date of a commit %s', (_name, at, words) => {
        const entry = committed(at);
        expect(laneOf(entry)).toBe('stalled');
        expect(pipelineRowStatus(entry, false)).toEqual({ tone: 'wait', headline: 'Stalled', rest: `: ${words}`, since: at ? Date.parse(at) : null });
        expect(issueStanding(entry)).toMatchObject({ kind: 'stalled', text: `Stalled: ${words}` });
      });

      it('does not count the commit of a branch that has nothing of its own', () => {
        expect(lastActivityAt(committed('2026-12-24T11:00:00', 0))).toBe(0);
      });

      it('keeps an issue in review in the review lane when no time is known', () => {
        const pr = { url: 'u', number: 7, reviewState: 'none' as const, checks: 'green' as const, mergeable: true };
        const review = { ...started(0, { sessions: [], ...details({ branchAheadOfMain: true }) }), derived: derivedState('in-review', { pr }), phase: 'review' as const };
        expect(lastActivityAt(review)).toBe(0);
        expect(laneOf(review)).toBe('review');
        expect(issueStanding(review)).toBeNull();
      });
    });

    it('never calls a finished issue stalled, although a squash merge leaves its branch ahead of main', () => {
      for (const state of ['merged', 'closed'] as const) {
        const done = { ...started(400, details({ branchAheadOfMain: true })), derived: derivedState(state), phase: 'ship' as const };
        expect(laneOf(done)).toBeUndefined();
        expect(issueStanding(done)).toBeNull();
      }
    });

    it('has a standing only where who works on the issue is the news (PAN-7562)', () => {
      expect(issueStanding({ ...started(48), ...fixLogin() })).toMatchObject({ kind: 'building', text: 'Building: Fix login', ...LINK });
      expect(issueStanding({ ...started(48), ...fixLogin(WAITS) })).toMatchObject({ kind: 'waiting', text: 'Waiting: Fix login', title: WAITS.hint });
      expect(issueStanding({ ...started(48, { agentStatus: 'idle' }), ...fixLogin() })).toBeNull();
      expect(issueStanding({ ...started(48, { sessions: [], epic: { childTotal: 3, childDone: 1 } }), ...fixLogin() })).toBeNull();
      expect(issueStanding(started(1))).toBeNull();
      expect(issueStanding(started(48), { agentsPending: true })).toBeNull();
    });

    it('counts from the moment of its words, not from another step (PAN-7647)', () => {
      const since = (entry: Parameters<typeof pipelineRowStatus>[0], needsYou = false) => pipelineRowStatus(entry, needsYou).since;
      const step = (name: 'start' | 'build') => ({ times: { spans: [{ step: name, from: 1 }] } });
      const planned = { ...started(48, {}, step('start')), derived: derivedState('planned', step('start')), phase: 'plan' as const };
      expect(since({ ...planned, ...fixLogin({ ...WAITS, sinceMs: 5 }) })).toBe(5);
      expect(since({ ...planned, ...fixLogin(LEFT) })).toBeNull();
      expect(since({ ...planned, ...fixLogin() })).toBeNull();
      expect(since({ ...started(48, {}, step('build')), ...fixLogin() })).toBeUndefined();
      // An agent of its own says nothing of another moment. What needs the operator changes only the tone.
      expect(since({ ...started(48, { agentStatus: 'idle' }), ...fixLogin({ ...WAITS, sinceMs: 5 }) })).toBeUndefined();
      expect(since({ ...planned, ...fixLogin({ ...WAITS, sinceMs: 5 }) }, true)).toBe(5);
    });

    it('gives a row of the left list its standing, but not a finished one, nor while the agents load (PAN-7647)', () => {
      const { feature, derived } = started(48);
      const waits = fixLogin(WAITS).builder;
      expect(listRowStanding(feature, derived, undefined, waits, false)).toMatchObject({ kind: 'waiting', text: 'Waiting: Fix login' });
      expect(listRowStanding(feature, derived, undefined, waits, true)).toBeNull();
      expect(listRowStanding(feature, derivedState('merged'), undefined, waits, false)).toBeNull();
    });

    it('says that a planner works on an issue whose state does not say so yet (PAN-7616)', () => {
      const planner = (presence: string) => ({ sessions: [{ type: 'planning', sessionId: 'p', model: 'claude-sonnet-5', presence }] as unknown as ProjectFeature['sessions'] });
      const entry = (state: 'planned' | 'backlog' | 'in-review', presence: string) => ({ ...started(1, planner(presence)), derived: derivedState(state) });
      for (const state of ['planned', 'backlog'] as const) expect(issueStanding(entry(state, 'active'))).toMatchObject({ kind: 'planning', text: 'Planning' });
      expect(homeWhoFor(entry('planned', 'idle'))).toBe(homeWhoFor({ ...entry('planned', 'idle'), derived: derivedState('working', { plan: 'planning' }) }));
      expect(issueStanding(entry('planned', 'ended'))?.kind).not.toBe('planning');
      expect(issueStanding(entry('in-review', 'active'))).toBeNull();
    });

    it('leaves a backlog issue in the backlog while a conversation that is only linked to it waits', () => {
      const backlog = { ...started(48), derived: derivedState('backlog'), phase: 'todo' as const };
      expect(laneOf({ ...backlog, ...fixLogin({ kind: 'waiting', onlyLinked: true }) })).toBeUndefined();
      expect(laneOf({ ...backlog, ...fixLogin({ onlyLinked: true }) })).toBe('building');
    });

    it('keeps the texts of a parent ticket and of a review, and claims nothing while the agent data loads', () => {
      const epic = { ...started(48, { sessions: [], epic: { childTotal: 3, childDone: 1 } }), ...fixLogin() };
      expect(laneOf(epic)).toBe('parents');
      const review = { ...started(48), ...fixLogin(), phase: 'review' as const, derived: derivedState('in-review', { pr: { url: 'u', number: 7, reviewState: 'none', checks: 'green', mergeable: true } }) };
      expect(laneOf(review)).toBe('review');
      expect(pipelineRowStatus(review, false)).toEqual({ tone: 'live', headline: 'In review', rest: ': PR #7 · checks green' });
      const loading = pipelineRowStatus({ ...started(48, { sessions: [] }), ...fixLogin(WAITS) }, false, { agentsPending: true });
      expect(loading).toEqual({ tone: 'live', headline: 'Building', rest: ': reading agent state' });
    });

    it('never calls a row from before the start stalled, unattended or waiting for a decision (PAN-7251)', () => {
      const old = started(400, { kept: true, hasPrd: true, pipelineBucket: 'planned_backlog' });
      expect(laneOf(old)).toBe('building');
      expect(pipelineRowStatus(old, false)).toEqual({ tone: 'wait', headline: 'Building', rest: ': not checked yet' });
      expect(isNeedsYouFeature(old.feature, old.derived)).toBe(false);
      const epic = { ...started(400, { kept: true, sessions: [], epic: { childTotal: 3, childDone: 3 } }), phase: 'work' as const };
      const [row] = groupPipelineEntries([epic]).find(g => g.key === 'parents')!.entries;
      expect(pipelineRowStatus(row, false)).toMatchObject({ headline: 'Building', rest: ': parent ticket · not checked yet' });
      expect(sublineFor(row)).toBe('parent ticket before the server started; not checked yet');
      // Also while the agent data is loading: "not checked yet" has no dot of live work.
      expect(pipelineRowStatus(old, false, { agentsPending: true })).toMatchObject({ tone: 'wait', headline: 'Building' });
      // A live agent confirms it at once.
      expect(pipelineRowStatus({ ...old, derived: derivedState('working', { agentLive: true }) }, false)).toMatchObject({ tone: 'live', rest: ': sonnet-5' });
    });

    it('uses the same words in the tooltip, and names no ended model once stalled', () => {
      const recent = started(1);
      expect(sublineFor(recent)).toBe('started, but no agent is working on it');
      // As the pages do it: the row of the group, not the entry that went in.
      const [row] = groupPipelineEntries([started(48)]).find(g => g.key === 'stalled')!.entries;
      expect(pipelineRowStatus(row, false)).toMatchObject({ headline: 'Stalled', rest: ': no agent since Dec 22' });
    });

    it('does not count an ended conversation or a closed pull request', () => {
      expect(laneOf(started(48, details({
        conversations: [{ id: 1, name: 'c', title: null, status: 'ended' }], prs: [{ number: 1, title: 't', state: 'closed', isDraft: false }],
      })))).toBe('stalled');
    });

    it('claims nothing while the agent data is loading', () => {
      expect(laneOf(started(48), { agentsPending: true })).toBe('building');
      expect(pipelineRowStatus(started(1), false, { agentsPending: true }).rest).not.toContain('no agent');
    });
  });

  it('returns building, review and ready in order and omits backlog, queued and merged entries', () => {
    const groups = groupPipelineEntries([
      bucket('PAN-1', 'plan'),
      bucket('PAN-2', 'work'),
      bucket('PAN-3', 'review'),
      bucket('PAN-4', 'todo'),
      bucket('PAN-5', 'ship', derivedState('ready')),
      bucket('PAN-6', 'ready'),
      bucket('PAN-7', 'ship', derivedState('merged')),
    ]);

    expect(groups.map(g => g.key)).toEqual(['building', 'review', 'ready']);
    expect(groups.map(g => g.title)).toEqual(['Building', 'In review', 'Ready to merge']);
    expect(groups[0].entries.map(e => e.feature.issueId)).toEqual(['PAN-2']);
    expect(groups[1].entries.map(e => e.feature.issueId)).toEqual(['PAN-3']);
    expect(groups[2].entries.map(e => e.feature.issueId)).toEqual(['PAN-5']);
    const listed = groups.flatMap(g => g.entries.map(e => e.feature.issueId));
    expect(listed).not.toContain('PAN-1');
    expect(listed).not.toContain('PAN-4');
    expect(listed).not.toContain('PAN-6');
    expect(listed).not.toContain('PAN-7');
  });

  it('always renders the three main lanes, even with nothing in them', () => {
    const groups = groupPipelineEntries([]);
    expect(groups.map(g => [g.key, g.entries.length])).toEqual([['building', 0], ['review', 0], ['ready', 0]]);
  });

  it('adds stalled as the fourth lane and lists a stalled entry in no other lane', () => {
    const stalled = {
      feature: makeFeature({
        issueId: 'PAN-9',
        taskTotals: { total: 4, closed: 2, inProgress: 0, lastUpdated: '2026-05-13T00:00:00' },
      }),
      derived: derivedState('in-review'),
      phase: 'review' as const,
    };
    const groups = groupPipelineEntries([bucket('PAN-1', 'work'), stalled]);

    expect(groups.map(g => g.key)).toEqual(['building', 'review', 'ready', 'stalled']);
    const lanesWithPan9 = groups.filter(g => g.entries.some(e => e.feature.issueId === 'PAN-9')).map(g => g.key);
    expect(lanesWithPan9).toEqual(['stalled']);
  });
});

describe('parent tickets lane (PAN-6922 WI-4)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-13T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const STALE = '2026-05-13T00:00:00Z';

  it('parent-lane.ac1: a quiet epic with an artifact signal lands only in Parent tickets, with or without an ended lint session', () => {
    const noSessions = {
      feature: makeFeature({
        epic: { childTotal: 3, childDone: 1 },
        resourceDetails: { ...makeFeature().resourceDetails!, branchAheadOfMain: true },
      }),
      derived: undefined,
      phase: 'work' as const,
    };
    const withEndedLint = {
      feature: makeFeature({
        epic: { childTotal: 3, childDone: 1 },
        resourceDetails: { ...makeFeature().resourceDetails!, branchAheadOfMain: true },
        sessions: [{ type: 'lint', presence: 'ended', model: 'quality-gates', startedAt: STALE, endedAt: '2026-07-12T00:00:00Z' } as any],
      }),
      derived: undefined,
      phase: 'work' as const,
    };

    for (const entry of [noSessions, withEndedLint]) {
      const groups = groupPipelineEntries([entry]);
      expect(groups.map(g => g.key)).toEqual(['building', 'review', 'ready', 'parents']);
      expect(groups.find(g => g.key === 'parents')?.title).toBe('Parent tickets');
      expect(groups.find(g => g.key === 'parents')?.entries).toHaveLength(1);
      expect(groups.find(g => g.key === 'building')?.entries).toHaveLength(0);
    }
  });

  it('parent-lane.ac2: an epic with a live agent of its own (active work, active planning, or idle work) stays in Building, never Parent tickets', () => {
    const activeWork = makeFeature({
      epic: { childTotal: 2, childDone: 0 },
      sessions: [{ type: 'work', presence: 'active', model: 'claude-sonnet-5', startedAt: '2026-07-12T00:00:00Z' } as any],
    });
    const activePlanning = makeFeature({
      epic: { childTotal: 2, childDone: 0 },
      sessions: [{ type: 'planning', presence: 'active', model: 'claude-sonnet-5', startedAt: '2026-07-12T00:00:00Z' } as any],
    });
    const idleWork = makeFeature({
      epic: { childTotal: 2, childDone: 0 },
      sessions: [{ type: 'work', presence: 'idle', model: 'claude-sonnet-5', startedAt: '2026-07-12T00:00:00Z' } as any],
    });

    for (const feature of [activeWork, activePlanning, idleWork]) {
      const groups = groupPipelineEntries([{ feature, derived: undefined, phase: 'work' as const }]);
      expect(groups.map(g => g.key)).toEqual(['building', 'review', 'ready']);
      expect(groups.find(g => g.key === 'building')?.entries).toHaveLength(1);
    }
  });

  it('parent-lane.ac3: a quiet epic with an open pull request keeps the In review or Ready to merge lane', () => {
    const quietEpic = makeFeature({ epic: { childTotal: 3, childDone: 1 } });

    expect(homeLaneFor({ feature: quietEpic, derived: derivedState('in-review'), phase: 'review' })).toBe('review');
    expect(homeLaneFor({ feature: quietEpic, derived: derivedState('ready'), phase: 'ship' })).toBe('ready');
  });

  it('parent-lane.ac4: the same stale feature without the epic field still lands in Stalled', () => {
    const feature = makeFeature({
      resourceDetails: { ...makeFeature().resourceDetails!, branchAheadOfMain: true },
    });
    const groups = groupPipelineEntries([{ feature, derived: undefined, phase: 'work' as const }]);

    expect(groups.map(g => g.key)).toEqual(['building', 'review', 'ready', 'stalled']);
    expect(groups.find(g => g.key === 'stalled')?.entries).toHaveLength(1);
  });

  it('parent-lane.ac5: the lane keys are exactly building, review, ready, stalled, parents with one of each, else only the three main lanes', () => {
    const stalledFeature = makeFeature({
      issueId: 'PAN-20',
      resourceDetails: { ...makeFeature().resourceDetails!, branchAheadOfMain: true },
    });
    const quietEpicFeature = makeFeature({
      issueId: 'PAN-21',
      epic: { childTotal: 3, childDone: 1 },
      resourceDetails: { ...makeFeature().resourceDetails!, branchAheadOfMain: true },
    });
    const withBoth = groupPipelineEntries([
      { feature: stalledFeature, derived: undefined, phase: 'work' as const },
      { feature: quietEpicFeature, derived: undefined, phase: 'work' as const },
    ]);
    expect(withBoth.map(g => g.key)).toEqual(['building', 'review', 'ready', 'stalled', 'parents']);

    const withNeither = groupPipelineEntries([
      { feature: makeFeature({ issueId: 'PAN-22' }), derived: undefined, phase: 'work' as const },
    ]);
    expect(withNeither.map(g => g.key)).toEqual(['building', 'review', 'ready']);
  });
});

type BucketPhase = 'plan' | 'work' | 'review' | 'todo' | 'ship' | 'ready';

describe('parent ticket row words (PAN-6922 WI-5)', () => {
  it('parent-row-words.ac1: a fully closed quiet epic says that all child tickets are closed', () => {
    const entry = { feature: makeFeature({ epic: { childTotal: 27, childDone: 27 } }), derived: undefined, phase: 'parent' as const };
    expect(homeStageTag(entry, false)).toEqual({ key: 'ready-to-close', tone: 'done' });
    expect(homeWhoFor(entry)).toBe('all child tickets are closed');
  });

  it('counts a parent that is ready to close from its last closed part, and no other parent (PAN-7647)', () => {
    const since = (epic: ProjectFeature['epic']) => pipelineRowStatus({
      feature: makeFeature({ epic }), derived: derivedState('working', { times: { spans: [{ step: 'build', from: 1 }] } }), phase: 'parent' as const,
    }, false).since;
    expect(since({ childTotal: 3, childDone: 3, lastChildClosedAt: '2026-12-20T08:00:00Z' })).toBe(Date.parse('2026-12-20T08:00:00Z'));
    expect(since({ childTotal: 3, childDone: 3 })).toBeNull();
    expect(since({ childTotal: 3, childDone: 2 })).toBeNull();
  });

  it('parent-row-words.ac2: a partially closed quiet epic shows parent ticket and N of M done; unknown children show no agent', () => {
    const partial = { feature: makeFeature({ epic: { childTotal: 22, childDone: 21 } }), derived: undefined, phase: 'parent' as const };
    expect(homeStageTag(partial, false)).toEqual({ key: 'parent', tone: 'wait' });
    expect(homeWhoFor(partial)).toBe('parent ticket · 21 of 22 done');

    const unknown = { feature: makeFeature({ epic: { childTotal: 0, childDone: 0 } }), derived: undefined, phase: 'parent' as const };
    expect(homeStageTag(unknown, false)).toEqual({ key: 'parent', tone: 'wait' });
    expect(homeWhoFor(unknown)).toBe('parent ticket · no agent');
  });

  it('parent-row-words.ac3: needsYou true still wins the tag for a parent row', () => {
    const entry = { feature: makeFeature({ epic: { childTotal: 2, childDone: 1 } }), derived: undefined, phase: 'parent' as const };
    expect(homeStageTag(entry, true)).toEqual({ key: 'needs-you', tone: 'need' });
  });

  it('parent-row-words.ac4: parent-ticket text wins over stale plan-approval residue', () => {
    const entry = {
      feature: makeFeature({
        epic: { childTotal: 3, childDone: 1 },
        hasPrd: true,
        hasState: false,
        pipelineBucket: 'planned_backlog',
      }),
      derived: undefined,
      phase: 'parent' as const,
    };
    expect(sublineFor(entry)).toBe('parent ticket · 1 of 3 done');
    expect(sublineFor(entry)).not.toBe('plan approval pending');
  });
});

describe('parent row pending work start (PAN-6926)', () => {
  it('parent-row-pending-start.ac1: a retrying workStart on a partially closed epic wins the parents-lane subline', () => {
    const feature = makeFeature({ epic: { childTotal: 3, childDone: 1 } });
    const derived = derivedState('working', {
      workStart: { status: 'retrying', at: '2026-09-29T10:00:00.000Z' },
    });
    const groups = groupPipelineEntries([{ feature, derived, phase: 'work' as const }]);
    const parentEntry = groups.find(g => g.key === 'parents')!.entries[0];

    expect(sublineFor(parentEntry)).toBe('work agent start retrying');
  });

  it('parent-row-pending-start.ac2: a held workStart on the same epic names the frozen Deacon', () => {
    const feature = makeFeature({ epic: { childTotal: 3, childDone: 1 } });
    const derived = derivedState('working', {
      workStart: { status: 'retrying', at: '2026-09-29T10:00:00.000Z', held: true },
    });
    const groups = groupPipelineEntries([{ feature, derived, phase: 'work' as const }]);
    const parentEntry = groups.find(g => g.key === 'parents')!.entries[0];

    expect(sublineFor(parentEntry)).toBe('work agent start held while the Deacon is frozen');
  });

  it('parent-row-pending-start.ac3: a fully closed epic still shows the retry text when retrying, and ready-to-close without a workStart', () => {
    const withRetry = {
      feature: makeFeature({ epic: { childTotal: 3, childDone: 3 } }),
      derived: derivedState('working', {
        workStart: { status: 'retrying', at: '2026-09-29T10:00:00.000Z' },
      }),
      phase: 'parent' as const,
    };
    const withoutWorkStart = {
      feature: makeFeature({ epic: { childTotal: 3, childDone: 3 } }),
      derived: undefined,
      phase: 'parent' as const,
    };

    expect(sublineFor(withRetry)).toBe('work agent start retrying');
    expect(sublineFor(withoutWorkStart)).toBe('all child tickets are closed — ready to close');
  });

  it('parent-row-pending-start.ac4: a non-epic row with agentStatus failed still reads Needs attention despite a retrying workStart', () => {
    const feature = makeFeature({ agentStatus: 'failed' });
    const derived = derivedState('working', {
      workStart: { status: 'retrying', at: '2026-09-29T10:00:00.000Z' },
    });

    expect(sublineFor(makeBucket(feature, derived))).toBe('Needs attention');
  });
});

describe('homeStageTag (PAN-5294 G-D6)', () => {
  const blockedReview = {
    feature: makeFeature(),
    derived: derivedState('in-review', {
      pr: { url: 'https://example.com/pr/1', number: 1, reviewState: 'approved', checks: 'red', mergeable: true },
    }),
    phase: 'review' as const,
  };

  it('puts needs you ahead of blocked', () => {
    expect(homeStageTag(blockedReview, true)).toEqual({ key: 'needs-you', tone: 'need' });
  });

  it('is stuck without the needs-you flag', () => {
    expect(homeStageTag(blockedReview, false)).toEqual({ key: 'blocked', tone: 'stuck' });
  });

  it.each([
    ['planning', 'live', 'plan', undefined],
    ['building', 'live', 'work', undefined],
    ['in-review', 'live', 'review', 'in-review'],
    ['changes-requested', 'live', 'review', 'changes-requested'],
    ['ready', 'done', 'ship', 'ready'],
    ['stalled', 'wait', 'stalled', undefined],
  ] as const)('gives %s the tone %s', (key, tone, phase, state) => {
    expect(homeStageTag({ feature: makeFeature(), derived: state && derivedState(state), phase }, false)).toEqual({ key, tone });
  });
});

describe('homeWhoFor (PAN-5294 G-D7)', () => {
  it('names the pull request and its checks for an In review row', () => {
    const who = homeWhoFor({
      feature: makeFeature(),
      derived: derivedState('in-review', {
        pr: { url: 'https://example.com/pr/5127', number: 5127, reviewState: 'approved', checks: 'green', mergeable: true },
      }),
      phase: 'review',
    });
    expect(who).toBe('PR #5127 · checks green');
  });

  it('says running and failing for pending and red checks', () => {
    const pr = (checks: 'pending' | 'red') => derivedState('ready', {
      pr: { url: 'https://example.com/pr/7', number: 7, reviewState: 'approved', checks, mergeable: true },
    });
    expect(homeWhoFor({ feature: makeFeature(), derived: pr('pending'), phase: 'ship' })).toBe('PR #7 · checks running');
    expect(homeWhoFor({ feature: makeFeature(), derived: pr('red'), phase: 'ship' })).toBe('PR #7 · checks failing');
  });

  it('names the active session model and item progress for a work row', () => {
    const who = homeWhoFor({
      feature: makeFeature({
        taskTotals: { total: 7, closed: 4, inProgress: 1, lastUpdated: null },
        sessions: [
          { type: 'work', presence: 'ended', model: 'claude-haiku-4-5' } as any,
          { type: 'work', presence: 'active', model: 'claude-sonnet-4-6' } as any,
        ],
      }),
      derived: derivedState('working'),
      phase: 'work',
    });
    expect(who).toBe('sonnet-4-6 · 4 of 7 items');
  });

  it('says no agent when the issue has no sessions', () => {
    expect(homeWhoFor({ feature: makeFeature(), derived: undefined, phase: 'work' })).toBe('no agent working');
    expect(homeWhoFor({ feature: makeFeature(), derived: undefined, phase: 'review' })).toBe('no agent');
  });

  it('who-cell-real-agent.ac1: never names the synthetic quality-gates lint row', () => {
    const ended = homeWhoFor({
      feature: makeFeature({ sessions: [{ type: 'lint', presence: 'ended', model: 'quality-gates' } as any] }),
      derived: undefined,
      phase: 'work',
    });
    const active = homeWhoFor({
      feature: makeFeature({ sessions: [{ type: 'lint', presence: 'active', model: 'quality-gates' } as any] }),
      derived: undefined,
      phase: 'work',
    });
    expect(ended).toBe('no agent working');
    expect(active).toBe('no agent working');
  });

  it('who-cell-real-agent.ac2: never names the legacy row or an ended placeholder specialist row', () => {
    const legacy = homeWhoFor({
      feature: makeFeature({ sessions: [{ type: 'legacy', presence: 'ended', model: 'unknown' } as any] }),
      derived: undefined,
      phase: 'work',
    });
    const endedSpecialist = homeWhoFor({
      feature: makeFeature({ sessions: [{ type: 'review', presence: 'ended', model: 'specialist' } as any] }),
      derived: undefined,
      phase: 'review',
    });
    expect(legacy).toBe('no agent working');
    expect(endedSpecialist).toBe('no agent');
  });

  it('who-cell-real-agent.ac3: skips an active lint row to name the real ended work session', () => {
    const who = homeWhoFor({
      feature: makeFeature({
        sessions: [
          { type: 'lint', presence: 'active', model: 'quality-gates' } as any,
          { type: 'work', presence: 'ended', model: 'claude-sonnet-4-6' } as any,
        ],
      }),
      derived: undefined,
      phase: 'review',
    });
    expect(who).toBe('sonnet-4-6');
  });

  it('who-cell-real-agent.ac4: names an active placeholder-model planning session by its role', () => {
    const who = homeWhoFor({
      feature: makeFeature({ sessions: [{ type: 'planning', presence: 'active', model: 'unknown' } as any] }),
      derived: undefined,
      phase: 'plan',
    });
    expect(who).toBe('planner');
  });
});

describe('agent-pending lane rules (PAN-6397 FR-15)', () => {
  const stalledLooking = () => makeBucket(makeFeature({
    resourceDetails: { ...makeFeature().resourceDetails!, branchAheadOfMain: true },
  }));

  it('a feature with a branch ahead of main and no sessions is stalled only while agents are not pending', () => {
    const entry = stalledLooking();
    expect(homeLaneFor(entry)).toBe('stalled');
    expect(homeLaneFor(entry, { agentsPending: true })).not.toBe('stalled');
    expect(homeLaneFor(entry, { agentsPending: true })).toBe('building');
  });

  it('groupPipelineEntries puts nothing in the Stalled lane while agents are pending', () => {
    const groups = groupPipelineEntries([stalledLooking()], { agentsPending: true });
    expect(groups.find((g) => g.key === 'stalled')).toBeUndefined();
    expect(groups.find((g) => g.key === 'building')?.entries).toHaveLength(1);
  });

  it('homeStageTag says loading in place of stalled while agents are pending', () => {
    expect(homeStageTag(stalledLooking(), false).key).toBe('stalled');
    expect(homeStageTag(stalledLooking(), false, { agentsPending: true })).toEqual({ key: 'loading', tone: 'wait' });
  });

  it('homeWhoFor never says no agent while agents are pending', () => {
    expect(homeWhoFor(stalledLooking())).toBe('no agent');
    expect(homeWhoFor(stalledLooking(), { agentsPending: true })).toBe('reading agent state');
    const parent = { feature: makeFeature({ epic: { childTotal: 0, childDone: 0 } }), derived: undefined, phase: 'parent' as const };
    expect(homeWhoFor(parent)).toBe('parent ticket · no agent');
    expect(homeWhoFor(parent, { agentsPending: true })).toBe('parent ticket · reading agent state');
  });
});

describe('pipelineRowStatus (PAN-6397 FR-3)', () => {
  it('the needs-you list and a blocked agent decide the tone, never the word (PAN-8028)', () => {
    expect(pipelineRowStatus(makeBucket(makeFeature(), derivedState('working')), true)).toMatchObject({ tone: 'need', headline: 'Building' });
    expect(pipelineRowStatus(makeBucket(makeFeature({ agentStatus: 'failed' }), derivedState('working')), false)).toMatchObject({ tone: 'stuck', headline: 'Building' });
    const asks = makeBucket(makeFeature(), derivedState('working', { attention: 'needs-you' }));
    expect(pipelineRowStatus(asks, true)).toMatchObject({ tone: 'need', headline: 'Needs you' });
    expect(pipelineRowStatus(asks, false)).toMatchObject({ tone: 'need', headline: 'Needs you' });
  });

  it.each([['stuck', 'the agent got stuck'], ['api-error', 'the agent cannot go on']] as const)('%s: the reason follows the word (PAN-8028)', (attention, reason) => {
    const running = makeFeature({ agentStatus: 'running' });
    expect(pipelineRowStatus(makeBucket(running, derivedState('working', { attention })), false)).toMatchObject({ tone: 'stuck', headline: 'Building', rest: `: ${reason}` });
    // The agent of a review that found problems can stop too. The pull request stays.
    const pr = { url: 'u', number: 7, reviewState: 'changes-requested', checks: 'green', mergeable: true } as const;
    const review = { feature: running, derived: derivedState('changes-requested', { attention, pr }), phase: 'review' as const };
    expect(pipelineRowStatus(review, false)).toMatchObject({ tone: 'stuck', headline: 'Changes requested', rest: `: ${reason} · PR #7 · checks green` });
    // A conversation's link would take the place of the reason.
    const builder = { conversationId: 1, conversationName: 'c', title: 'Fix login', kind: 'building' } as unknown as IssueBuilder;
    const built = pipelineRowStatus({ ...makeBucket(makeFeature(), derivedState('working', { attention })), builder }, false);
    expect(built.rest).toBe(`: ${reason}`);
    expect(built.link).toBeUndefined();
  });

  it('takes the state of the project list while the dashboard has none (PAN-8028)', () => {
    expect(pipelineRowStatus(makeBucket(makeFeature({ agentStatus: 'running', state: 'working' })), false).headline).toBe('Building');
  });

  it('a parent ticket shows its word, then its child tickets (PAN-8028)', () => {
    const parent = (childDone: number) => ({ feature: makeFeature({ epic: { childTotal: 5, childDone } }), derived: derivedState('planned'), phase: 'parent' as const });
    expect(pipelineRowStatus(parent(3), false)).toMatchObject({ headline: 'Planned, not started', rest: ': parent ticket · 3 of 5 done' });
    expect(pipelineRowStatus(parent(5), false)).toMatchObject({ headline: 'Planned, not started', rest: ': all child tickets are closed' });
  });

  it('a review entry with red checks says PR #n · checks failing', () => {
    const entry = {
      feature: makeFeature(),
      derived: derivedState('in-review', { pr: { url: 'https://example.com/pr/7', number: 7, reviewState: 'pending', checks: 'red', mergeable: true } }),
      phase: 'review' as const,
    };
    const status = pipelineRowStatus(entry, false);
    expect(status.rest).toBe(': PR #7 · checks failing');
    expect(status).toMatchObject({ tone: 'stuck', headline: 'In review, a test failed' });
  });

  it.each([
    ['in-review', { approvedAtHead: true, checksLeft: 2, checks: 'pending' }, 'review', 'live', 'Approved, 2 tests left'],
    ['in-review', { approvedAtHead: true, checks: 'red' }, 'review', 'stuck', 'Approved, a test failed'],
    ['changes-requested', { checks: 'green' }, 'review', 'live', 'Changes requested'],
    ['ready', { checks: 'green' }, 'ship', 'done', 'Approved, waits for the merge'],
  ] as const)('%s with %j uses the words of the other surfaces (PAN-7616)', (state, pr, phase, tone, headline) => {
    const entry = { feature: makeFeature(), derived: derivedState(state, { pr: { url: 'u', number: 7, reviewState: 'none', mergeable: true, ...pr } }), phase };
    expect(pipelineRowStatus(entry, false)).toMatchObject({ tone, headline });
    expect(pipelineRowStatus(entry, true)).toMatchObject({ tone: 'need', headline });
  });

  it('a blocked entry without a pull request keeps its word', () => {
    const entry = { feature: makeFeature({ agentStatus: 'failed' }), derived: derivedState('in-review'), phase: 'review' as const };
    expect(pipelineRowStatus(entry, false)).toMatchObject({ tone: 'stuck', headline: 'In review' });
  });

  it('a building entry is live and a ready entry is done', () => {
    const building = pipelineRowStatus(makeBucket(makeFeature({ agentStatus: 'running' }), derivedState('working')), false);
    expect(building).toMatchObject({ tone: 'live', headline: 'Building' });
    const ready = pipelineRowStatus({ feature: makeFeature(), derived: derivedState('ready'), phase: 'ship' }, false);
    expect(ready).toMatchObject({ tone: 'done', headline: 'Approved, waits for the merge' });
  });

  it('a stalled-looking entry reads its state while agents are pending', () => {
    const entry = makeBucket(makeFeature({ resourceDetails: { ...makeFeature().resourceDetails!, branchAheadOfMain: true } }), derivedState('working'));
    expect(pipelineRowStatus(entry, false)).toMatchObject({ tone: 'wait', headline: 'Stalled', rest: ': no agent' });
    expect(pipelineRowStatus(entry, false, { agentsPending: true })).toMatchObject({ tone: 'wait', headline: 'Building', rest: ': reading agent state' });
  });
});
