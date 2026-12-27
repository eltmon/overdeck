import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { computeTaskCounts, IssueDataService, shouldRefreshPlanningStateForIssue } from '../issue-data-service.js';
import { issueRowsInMemory } from './issue-rows-fixture.js';
import { issueStateGaps, resetIssueStatesKnownForTests } from '../issue-states-known.js';
import type { XBriefDocument } from '../../../../lib/xbrief/types.js';
import { mergeConfigs } from '../../../../lib/config-yaml.js';

// PAN-7108 (WI-10): patchIssue and getTrackerIssue never show a status the tracker did not report.
const mockTrackerOwnsStatus = vi.hoisted(() => vi.fn(() => false));
vi.mock('../../../../lib/tracker/status-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tracker/status-owner.js')>()),
  trackerOwnsStatus: mockTrackerOwnsStatus,
}));

// PAN-3917 W6: W3 deletes the record plane; config-yaml still reaches it
// transitively (config-yaml/defaults → agents/tier-table → pan-dir/record).
// Stub the chain entry so the module under test loads.

const mockResolveMissingIssue = vi.hoisted(() => vi.fn());
vi.mock('../issue-title-fallback.js', () => ({
  resolveMissingIssue: (id: string, options?: { rereadOpen?: boolean }) => mockResolveMissingIssue(id, options),
  resolveMissingIssueTitles: vi.fn(async () => new Map()),
}));

// PAN-5224: refreshDerivedStates' last-start-wins guard (WI-13).
const mockLoadIssueStatesForProject = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/overdeck/derived-issue-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/overdeck/derived-issue-state.js')>();
  return { ...actual, loadIssueStatesForProject: mockLoadIssueStatesForProject };
});
const mockGetBackendPanes = vi.hoisted(() => vi.fn(async () => []));
vi.mock('../backend-inventory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../backend-inventory.js')>();
  return { ...actual, getBackendPanes: mockGetBackendPanes };
});
const mockResolveProjectFromIssueSync = vi.hoisted(() => vi.fn(() => ({ projectKey: 'overdeck', projectPath: '/repos/overdeck' })));
vi.mock('../../../../lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/projects.js')>();
  return { ...actual, resolveProjectFromIssueSync: mockResolveProjectFromIssueSync };
});

describe('computeTaskCounts', () => {
  function makeDoc(items: Array<{ status: string }>): XBriefDocument {
    return {
      xBRIEFInfo: { version: '0.5', created: '2026-01-01T00:00:00Z' },
      plan: {
        id: 'plan-1',
        title: 'Test Plan',
        status: 'active',
        items: items.map((it, idx) => ({
          id: `item-${idx}`,
          title: `Task ${idx}`,
          status: it.status as any,
        })),
        edges: [],
      },
    };
  }

  it('returns completed and total for a plan with 7 completed of 12', () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      status: i < 7 ? 'completed' : 'pending',
    }));
    const doc = makeDoc(items);
    expect(computeTaskCounts(doc)).toEqual({ completed: 7, total: 12 });
  });

  it('returns 0 completed for a plan with 0 of 5', () => {
    const items = Array.from({ length: 5 }, () => ({ status: 'pending' }));
    const doc = makeDoc(items);
    expect(computeTaskCounts(doc)).toEqual({ completed: 0, total: 5 });
  });

  it('returns null when the plan has no items', () => {
    const doc = makeDoc([]);
    expect(computeTaskCounts(doc)).toBeNull();
  });

  it('returns null when the document is null', () => {
    expect(computeTaskCounts(null)).toBeNull();
  });

  it('returns null when the document has no plan', () => {
    const doc = {
      xBRIEFInfo: { version: '0.5', created: '2026-01-01T00:00:00Z' },
      plan: { id: 'plan-1', title: 'Test', status: 'active', items: [], edges: [] },
    } as XBriefDocument;
    expect(computeTaskCounts(doc)).toBeNull();
  });
});

// PAN-1817: peer dashboards (workspace containers, OVERDECK_DISABLE_DEACON=1) must
// load the cache but start ZERO tracker polling. ~17 container pollers against the one
// shared Linear API key exhausted Linear's 2500/hr quota. This locks the gate so it
// can't be silently removed — deleting `skipPolling` turns this suite red.
describe('IssueDataService tracker-polling gate (PAN-1817)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  function makeService() {
    // Constructor only stores the cache; scheduleNext calls getBackoffMs.
    const cache = { getBackoffMs: () => 0 } as any;
    const svc = new IssueDataService(cache);
    // Stub the cache-loading / snapshot plumbing so the test exercises only the
    // poll-vs-no-poll branch, with no SQLite or network dependency.
    vi.spyOn(svc as any, 'ensureShadowStateLoaded').mockResolvedValue(undefined);
    vi.spyOn(svc as any, 'loadCachedData').mockImplementation(() => {});
    vi.spyOn(svc as any, 'pushSnapshot').mockImplementation(() => {});
    const polls = {
      github: vi.spyOn(svc as any, 'pollGitHub').mockResolvedValue(undefined),
      linear: vi.spyOn(svc as any, 'pollLinear').mockResolvedValue(undefined),
      rally: vi.spyOn(svc as any, 'pollRally').mockResolvedValue(undefined),
    };
    return { svc, polls };
  }

  it('skipPolling:true loads the cache but starts NO tracker fetches and schedules no timers', async () => {
    const { svc, polls } = makeService();
    await svc.start({ skipPolling: true });

    expect(polls.github).not.toHaveBeenCalled();
    expect(polls.linear).not.toHaveBeenCalled();
    expect(polls.rally).not.toHaveBeenCalled();
    expect((svc as any).trackers.github.timer).toBeNull();
    expect((svc as any).trackers.linear.timer).toBeNull();
    expect((svc as any).trackers.rally.timer).toBeNull();

    // Cache was still loaded so the peer dashboard can serve issues read-only.
    expect((svc as any).loadCachedData).toHaveBeenCalledTimes(1);
    svc.stop();
  });

  it('default start() (no options) DOES poll every tracker — the gate is strictly opt-in', async () => {
    const { svc, polls } = makeService();
    await svc.start();

    // Polls are invoked synchronously inside Promise.allSettled([...]).
    expect(polls.github).toHaveBeenCalledTimes(1);
    expect(polls.linear).toHaveBeenCalledTimes(1);
    expect(polls.rally).toHaveBeenCalledTimes(1);
    svc.stop();
  });
});

describe('IssueDataService planning refresh gate', () => {
  function makeService() {
    const cache = { getBackoffMs: () => 0 } as any;
    const svc = new IssueDataService(cache);
    vi.spyOn(svc as any, 'drainPlanningRefreshQueue').mockImplementation(() => {});
    return svc;
  }

  it('queues planning refreshes for active issues only, not terminal done/canceled issues', () => {
    const svc = makeService();
    const terminal = Array.from({ length: 1000 }, (_, idx) => ({
      identifier: `PAN-DONE-${idx}`,
      status: idx % 2 === 0 ? 'Done' : 'Canceled',
    }));
    const active = Array.from({ length: 10 }, (_, idx) => ({
      identifier: `PAN-ACTIVE-${idx}`,
      status: idx % 2 === 0 ? 'In Progress' : 'Todo',
    }));

    (svc as any).schedulePlanningRefreshForIssues([...terminal, ...active]);

    expect((svc as any).planningRefreshQueue).toEqual(active.map((issue) => issue.identifier));
    expect((svc as any).planningRefreshQueued.size).toBe(10);
  });

  it('preserves planning refreshes for active non-terminal issues', () => {
    const svc = makeService();
    const active = [
      { identifier: 'PAN-READY', status: 'Ready' },
      { identifier: 'PAN-REVIEW', status: 'In Review' },
      { identifier: 'PAN-VERIFYING', status: 'Verifying on main' },
    ];

    (svc as any).schedulePlanningRefreshForIssues(active);

    expect((svc as any).planningRefreshQueue).toEqual(['PAN-READY', 'PAN-REVIEW', 'PAN-VERIFYING']);
  });

  it('uses getCanonicalStatus stateType handling rather than a separate status mapping', () => {
    expect(shouldRefreshPlanningStateForIssue({
      identifier: 'PAN-CUSTOM-DONE',
      status: 'Custom Done Name',
      stateType: 'completed',
    })).toBe(false);
    expect(shouldRefreshPlanningStateForIssue({
      identifier: 'PAN-CUSTOM-ACTIVE',
      status: 'Custom Active Name',
      stateType: 'started',
    })).toBe(true);
  });
});

describe('IssueDataService GitHub closed issue window', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-03T12:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeCache() {
    return {
      getEtag: vi.fn(() => null),
      updateRateLimit: vi.fn(),
      set: vi.fn(),
      getStale: vi.fn(() => null),
      issueRows: issueRowsInMemory().rows,
    };
  }

  function makeOctokit() {
    const paginate = vi.fn(async (_method: unknown, params: unknown, mapFn: (response: any) => unknown) => {
      mapFn({
        headers: {
          'x-ratelimit-remaining': '4999',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-reset': `${Math.floor(Date.now() / 1000) + 3600}`,
          etag: 'etag-1',
        },
        data: [],
      });
      return [];
    });
    return {
      issues: { listForRepo: vi.fn() },
      paginate,
    };
  }

  it('adds since to the closed GitHub issue fetch from the default config window', async () => {
    const merged = mergeConfigs({}).config;
    const cache = makeCache();
    const service = new IssueDataService(cache as any, {
      loadConfig: () => ({ config: merged }),
    });
    const octokit = makeOctokit();

    await (service as any).readGitHubRepoIssues(octokit, 'eltmon', 'overdeck', 'PAN');

    expect(merged.issues.closedWindowDays).toBe(14);
    expect(octokit.paginate).toHaveBeenCalledWith(
      octokit.issues.listForRepo,
      expect.objectContaining({
        state: 'closed',
        since: '2026-06-19T00:00:00.000Z',
      }),
      expect.any(Function),
    );
  });

  it('uses a closed_window_days override to compute the closed issue since lower bound', async () => {
    const merged = mergeConfigs({ issues: { closed_window_days: 3 } }).config;
    const cache = makeCache();
    const service = new IssueDataService(cache as any, {
      loadConfig: () => ({ config: merged }),
    });
    const octokit = makeOctokit();

    await (service as any).readGitHubRepoIssues(octokit, 'eltmon', 'overdeck', 'PAN');

    expect(octokit.paginate).toHaveBeenCalledWith(
      octokit.issues.listForRepo,
      expect.objectContaining({
        state: 'closed',
        since: '2026-06-30T00:00:00.000Z',
      }),
      expect.any(Function),
    );
  });

  it('does not add since to the open GitHub issue fetch', async () => {
    const merged = mergeConfigs({ issues: { closed_window_days: 3 } }).config;
    const cache = makeCache();
    const service = new IssueDataService(cache as any, {
      loadConfig: () => ({ config: merged }),
    });
    const octokit = makeOctokit();

    await (service as any).readGitHubRepoIssues(octokit, 'eltmon', 'overdeck', 'PAN');

    expect(octokit.paginate).toHaveBeenCalledWith(
      octokit.issues.listForRepo,
      expect.not.objectContaining({ since: expect.anything(), state: 'open' }),
      expect.any(Function),
    );
  });
});

describe('IssueDataService sub-issue counts (PAN-6922 WI-2 epic-progress-wire.ac4)', () => {
  function makeCache() {
    return {
      getEtag: vi.fn(() => null),
      updateRateLimit: vi.fn(),
      set: vi.fn(),
      getStale: vi.fn(() => null),
      issueRows: issueRowsInMemory().rows,
    };
  }

  function makeOctokitReturning(issues: unknown[]) {
    const paginate = vi.fn(async (_method: unknown, _params: unknown, mapFn: (response: any) => unknown) => {
      mapFn({
        headers: {
          'x-ratelimit-remaining': '4999',
          'x-ratelimit-limit': '5000',
          'x-ratelimit-reset': `${Math.floor(Date.now() / 1000) + 3600}`,
          etag: 'etag-1',
        },
        data: issues,
      });
      return issues;
    });
    return {
      issues: { listForRepo: vi.fn() },
      paginate,
    };
  }

  it('stores subIssues when sub_issues_summary.total is above 0, and omits it when 0', async () => {
    const cache = makeCache();
    const service = new IssueDataService(cache as any, {
      loadConfig: () => ({ config: mergeConfigs({}).config }),
    });
    const octokit = makeOctokitReturning([
      { number: 1, title: 'Epic with children', labels: [], sub_issues_summary: { total: 7, completed: 7 } },
      { number: 2, title: 'Epic with no children', labels: [], sub_issues_summary: { total: 0, completed: 0 } },
    ]);

    await (service as any).readGitHubRepoIssues(octokit, 'eltmon', 'overdeck', 'PAN');

    const formatted = cache.issueRows.list('eltmon/overdeck', 'open')!.data;
    expect(formatted[0]).toMatchObject({ identifier: 'PAN-1', subIssues: { total: 7, completed: 7 } });
    expect(formatted[1]).not.toHaveProperty('subIssues');
  });
});

describe('IssueDataService getIssues memoization', () => {
  function makeCache() {
    return {
      getBackoffMs: () => 0,
    };
  }

  function makeServiceWithIssues(issues: any[]) {
    const service = new IssueDataService(makeCache() as any);
    (service as any).trackers.github.lastFetchedIssues = issues;
    (service as any).trackers.linear.lastFetchedIssues = [];
    (service as any).trackers.rally.lastFetchedIssues = [];
    return service;
  }

  it('returns the identical array instance across repeated getIssues calls without a data change', () => {
    const service = makeServiceWithIssues([
      { identifier: 'PAN-1', status: 'Todo', updatedAt: '2026-07-01T00:00:00.000Z' },
    ]);

    const first = service.getIssues();
    const second = service.getIssues();

    expect(second).toBe(first);
  });

  it('invalidates the memo when pushUpdated runs', () => {
    const service = makeServiceWithIssues([
      { identifier: 'PAN-1', status: 'Todo', updatedAt: '2026-07-01T00:00:00.000Z' },
    ]);
    const first = service.getIssues();
    (service as any).trackers.github.lastFetchedIssues = [
      { identifier: 'PAN-1', status: 'In Progress', updatedAt: '2026-07-02T00:00:00.000Z' },
    ];

    (service as any).pushUpdated();
    const next = service.getIssues();

    expect(next).not.toBe(first);
    expect(next[0]?.status).toBe('In Progress');
  });

  it('reuses the cached serialized JSON string for repeated route responses', () => {
    const service = makeServiceWithIssues([
      { identifier: 'PAN-1', status: 'Todo', updatedAt: '2026-07-01T00:00:00.000Z' },
    ]);
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    const first = service.getIssuesJson();
    const second = service.getIssuesJson();

    expect(second).toBe(first);
    expect(stringifySpy).toHaveBeenCalledTimes(1);
    stringifySpy.mockRestore();
  });

  it('sorts with parse-once timestamps in the same order as the old Date comparator', () => {
    const source = [
      { identifier: 'PAN-3', status: 'Todo', updatedAt: '2026-06-30T00:00:00.000Z' },
      { identifier: 'PAN-1', status: 'Todo', updatedAt: '2026-07-01T00:00:00.000Z' },
      { identifier: 'PAN-2', status: 'Todo', updatedAt: '2026-07-02T00:00:00.000Z' },
    ];
    const service = makeServiceWithIssues(source);

    const actual = service.getIssues().map((issue) => issue.identifier);
    const expected = source
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
      .map((issue) => issue.identifier);

    expect(actual).toEqual(expected);
  });
});

// PAN-3659: issues closed beyond the tracker sync window (closedWindowDays)
// vanish from the read model, so the issue view renders "Issue details"
// instead of the title. backfillIssue re-resolves them through the tracker
// door on demand and holds them until the windowed poll covers them again.
describe('IssueDataService.backfillIssue (PAN-3659)', () => {
  function makeService() {
    const svc = new IssueDataService({ getBackoffMs: () => 0 } as any);
    vi.spyOn(svc as any, 'schedulePlanningRefreshForIssues').mockImplementation(() => {});
    vi.spyOn(svc as any, 'scheduleDerivedStateRefreshForIssues').mockImplementation(() => {});
    return svc;
  }

  function trackerIssue(overrides: Record<string, unknown> = {}) {
    return {
      id: '2925',
      ref: '#2925',
      title: 'Red main: parseProcessTable missing',
      description: 'body',
      state: 'closed',
      labels: [],
      author: 'eltmon',
      url: 'https://github.com/eltmon/overdeck/issues/2925',
      tracker: 'github',
      createdAt: '2026-07-10T00:00:00.000Z',
      updatedAt: '2026-07-19T15:27:13.000Z',
      ...overrides,
    } as any;
  }

  beforeEach(() => {
    mockResolveMissingIssue.mockReset();
  });

  it('adds a resolved issue to getIssues() when absent from the windowed poll', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValue(trackerIssue());

    await svc.backfillIssue('PAN-2925');

    const row = svc.getIssues().find((issue: any) => issue.identifier === 'PAN-2925');
    expect(row).toBeTruthy();
    expect(row.title).toBe('Red main: parseProcessTable missing');
    expect(row.status).toBe('Done');
    expect(row.canonicalStatus).toBe('done');
    expect(row.id).toBe('github-eltmon-overdeck-2925');
    expect(row.url).toBe('https://github.com/eltmon/overdeck/issues/2925');
    expect(row.project.name).toBe('eltmon/overdeck');
    expect(row.source).toBe('github');
    expect(row.sourceRepo).toBe('eltmon/overdeck');
    expect(row.completedAt).toBe('2026-07-19T15:27:13.000Z');
  });

  it('is a no-op when the issue is already in the fetched list', async () => {
    const svc = makeService();
    (svc as any).trackers.github.lastFetchedIssues = [{ identifier: 'PAN-2925', title: 'already here' }];

    await svc.backfillIssue('pan-2925');

    expect(mockResolveMissingIssue).not.toHaveBeenCalled();
    expect((svc as any).backfilledIssues.size).toBe(0);
  });

  it('prunes the backfilled row once the windowed poll covers the issue again', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValue(trackerIssue());
    await svc.backfillIssue('PAN-2925');
    expect((svc as any).backfilledIssues.size).toBe(1);

    (svc as any).trackers.github.lastFetchedIssues = [
      { identifier: 'PAN-2925', title: 'fetched title', status: 'Done', updatedAt: '2026-08-01T00:00:00.000Z' },
    ];
    (svc as any).pushUpdated();

    expect((svc as any).backfilledIssues.size).toBe(0);
    const rows = svc.getIssues().filter((issue: any) => issue.identifier === 'PAN-2925');
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toBe('fetched title');
  });

  it('shares one in-flight resolution across concurrent calls', async () => {
    const svc = makeService();
    let resolveFn: (value: unknown) => void = () => {};
    mockResolveMissingIssue.mockReturnValue(new Promise((resolve) => { resolveFn = resolve; }));

    const first = svc.backfillIssue('PAN-2925');
    const second = svc.backfillIssue('PAN-2925');
    expect(mockResolveMissingIssue).toHaveBeenCalledTimes(1);

    resolveFn(trackerIssue());
    await Promise.all([first, second]);
    expect((svc as any).backfilledIssues.size).toBe(1);
  });

  it('records nothing when the tracker cannot resolve the issue', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValue(null);

    await svc.backfillIssue('PAN-2925');

    expect((svc as any).backfilledIssues.size).toBe(0);
    expect(svc.getIssues().find((issue: any) => issue.identifier === 'PAN-2925')).toBeUndefined();
  });

  it('formats a non-github issue with the canonical display status', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValue(trackerIssue({
      state: 'in_progress',
      tracker: 'linear',
      url: 'https://linear.app/mind-your-now/issue/MIN-663/some-slug',
      priority: 2,
    }));

    await svc.backfillIssue('MIN-663');

    const row = svc.getIssues().find((issue: any) => issue.identifier === 'MIN-663');
    expect(row).toBeTruthy();
    expect(row.status).toBe('In Progress');
    expect(row.canonicalStatus).toBe('in_progress');
    expect(row.id).toBe('backfill-linear-min-663');
    expect(row.priority).toBe(2);
    expect(row.completedAt).toBeUndefined();
  });

  it('backfill schedules a derived refresh for the backfilled row (PAN-5310)', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValue(trackerIssue());

    await svc.backfillIssue('PAN-2925');

    expect(svc.scheduleDerivedStateRefreshForIssues).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ identifier: 'PAN-2925' })]),
      false, // No tracker list is loaded, so this is no full read (PAN-7255).
    );
  });

  it('a later pushUpdated still schedules the backfilled row', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValue(trackerIssue());
    await svc.backfillIssue('PAN-2925');
    (svc.scheduleDerivedStateRefreshForIssues as any).mockClear();

    (svc as any).pushUpdated();

    expect(svc.scheduleDerivedStateRefreshForIssues).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ identifier: 'PAN-2925' })]),
      false, // No tracker list is loaded, so this is no full read (PAN-7255).
    );
  });

  it('getCachedTrackerIssues() never includes backfilled rows', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValue(trackerIssue());
    await svc.backfillIssue('PAN-2925');

    expect(svc.getCachedTrackerIssues().some((issue: any) => issue.identifier === 'PAN-2925')).toBe(false);
  });

  it('a project is known only after its states went out, and a failing one is listed as failed until a retry works (PAN-7255)', async () => {
    resetIssueStatesKnownForTests();
    const projects = ['a', 'b'].map((key) => ({ key, config: { path: `/repos/${key}` } }));
    const gaps = () => {
      const { waiting, failed } = issueStateGaps(projects);
      return { waiting: waiting.map(({ key }) => key), failed: failed.map(({ key }) => key) };
    };
    mockResolveProjectFromIssueSync.mockImplementation(((id: string) => id.startsWith('A-')
      ? { projectKey: 'a', projectPath: '/repos/a' } : { projectKey: 'b', projectPath: '/repos/b' }) as never);
    const svc = new IssueDataService({ get: () => null, set: () => undefined } as never);
    const sent: Array<{ ids: string[]; gaps: ReturnType<typeof gaps> }> = [];
    svc.onDerivedStatesChanged((changed) => { sent.push({ ids: changed.map((state) => state.issueId), gaps: gaps() }); });
    const states = (id: string) => new Map([[id, { issueId: id, state: 'working' }]]);
    try {
      mockLoadIssueStatesForProject.mockReset();
      mockLoadIssueStatesForProject.mockResolvedValueOnce(states('A-1')).mockRejectedValueOnce(new Error('forge down'));
      await (svc as any).refreshDerivedStates(['A-1', 'B-1'], true);
      // Each project's states go out as soon as they are derived, before the project counts as known.
      expect(sent).toEqual([{ ids: ['A-1'], gaps: { waiting: ['a', 'b'], failed: [] } }]);
      expect(gaps()).toEqual({ waiting: [], failed: ['b'] });

      mockLoadIssueStatesForProject.mockResolvedValueOnce(states('B-1'));
      await (svc as any).refreshDerivedStates(['B-1'], true);
      expect(sent.at(-1)).toEqual({ ids: ['B-1'], gaps: { waiting: [], failed: ['b'] } });
      expect(gaps()).toEqual({ waiting: [], failed: [] });
    } finally {
      resetIssueStatesKnownForTests();
      mockResolveProjectFromIssueSync.mockImplementation(() => ({ projectKey: 'overdeck', projectPath: '/repos/overdeck' }));
    }
  });

  it('a refresh of one issue does not count its project as known, during the first full read or after a failure (PAN-7255)', async () => {
    resetIssueStatesKnownForTests();
    const projects = [{ key: 'own', config: { name: 'own' } }];
    const gaps = () => {
      const { waiting, failed } = issueStateGaps(projects);
      return { waiting: waiting.length, failed: failed.length };
    };
    const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });
    const svc = new IssueDataService({ get: () => null, set: () => undefined } as never);
    const states = (id: string) => new Map([[id, { issueId: id, state: 'working' }]]);
    // Its own project: a service of an earlier test may still be reading `overdeck`.
    mockResolveProjectFromIssueSync.mockImplementation(((id: string) => id.startsWith('OWN-')
      ? { projectKey: 'own', projectPath: '/repos/own' } : { projectKey: 'overdeck', projectPath: '/repos/overdeck' }) as never);
    let endFullRead: (value: unknown) => void = () => {};
    let failFullRead: (error: Error) => void = () => {};
    try {
      // By what is asked for, not by call order: the full read stays open, one issue answers at once.
      mockLoadIssueStatesForProject.mockReset();
      mockLoadIssueStatesForProject.mockImplementation((_path: string, ids: string[]) => (ids.length > 1
        ? new Promise((resolve, reject) => { endFullRead = resolve; failFullRead = reject; })
        : Promise.resolve(states(ids[0]!))));
      svc.scheduleDerivedStateRefreshForIssues([{ identifier: 'OWN-1' }, { identifier: 'OWN-2' }], true);
      await tick(); await tick();
      expect(gaps()).toEqual({ waiting: 1, failed: 0 });

      // A webhook refreshes PAN-1 while the full read is still open.
      svc.scheduleDerivedStateRefreshForIssues([{ identifier: 'OWN-1' }]);
      await tick(); await tick();
      expect(svc.getDerivedState('OWN-1')?.state).toBe('working');
      expect(gaps()).toEqual({ waiting: 1, failed: 0 });

      endFullRead(states('OWN-2'));
      await tick(); await tick();
      expect(gaps()).toEqual({ waiting: 0, failed: 0 });

      // The same after a full read that failed.
      resetIssueStatesKnownForTests();
      svc.scheduleDerivedStateRefreshForIssues([{ identifier: 'OWN-1' }, { identifier: 'OWN-2' }], true);
      await tick(); await tick();
      failFullRead(new Error('forge down'));
      await tick(); await tick();
      expect(gaps()).toEqual({ waiting: 0, failed: 1 });
      svc.scheduleDerivedStateRefreshForIssues([{ identifier: 'OWN-1' }]);
      await tick(); await tick();
      expect(gaps()).toEqual({ waiting: 0, failed: 1 });
    } finally {
      mockLoadIssueStatesForProject.mockReset();
      mockResolveProjectFromIssueSync.mockImplementation(() => ({ projectKey: 'overdeck', projectPath: '/repos/overdeck' }));
      resetIssueStatesKnownForTests();
    }
  });

  it('one issue queued with every cached issue still makes a full read (PAN-7255)', async () => {
    const svc = new IssueDataService({ get: () => null, set: () => undefined } as never);
    const refresh = vi.spyOn(svc as any, 'refreshDerivedStates').mockResolvedValue(undefined);
    const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });
    svc.scheduleDerivedStateRefreshForIssues([{ identifier: 'PAN-1' }]);
    svc.scheduleDerivedStateRefreshForIssues([{ identifier: 'PAN-1' }, { identifier: 'PAN-2' }], true);
    svc.scheduleDerivedStateRefreshForIssues([{ identifier: 'PAN-2' }]);
    await tick();
    svc.scheduleDerivedStateRefreshForIssues([{ identifier: 'PAN-2' }]);
    await tick();
    expect(refresh.mock.calls).toEqual([[['PAN-1', 'PAN-2'], true], [['PAN-2'], false]]);
  });

  it('refreshDerivedStates uses the backfilled tracker row', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValue(trackerIssue());
    await svc.backfillIssue('PAN-2925');

    mockLoadIssueStatesForProject.mockReset();
    mockLoadIssueStatesForProject.mockResolvedValue(
      new Map([['PAN-2925', { issueId: 'PAN-2925', state: 'closed' }]]),
    );

    await (svc as any).refreshDerivedStates(['PAN-2925']);

    expect(mockLoadIssueStatesForProject).toHaveBeenCalledWith(
      '/repos/overdeck',
      ['PAN-2925'],
      expect.objectContaining({ issues: expect.objectContaining({ 'PAN-2925': expect.objectContaining({ open: false }) }) }),
    );
    expect(svc.getDerivedState('PAN-2925')).toEqual({ issueId: 'PAN-2925', state: 'closed' });
  });

  it('sends a merged issue with what happens next to it, and again only when that changes (PAN-7452)', async () => {
    const svc = makeService();
    (svc as any).trackers.github.lastFetchedIssues = [{ identifier: 'ZZZ-1', status: 'In Progress', canonicalStatus: 'in_progress', labels: [] }];
    mockLoadIssueStatesForProject.mockReset();
    mockLoadIssueStatesForProject.mockImplementation(async () => new Map([['ZZZ-1', { issueId: 'ZZZ-1', state: 'merged' }]]));
    const sent = vi.fn();
    svc.onDerivedStatesChanged(sent);

    await (svc as any).refreshDerivedStates(['ZZZ-1']);
    await (svc as any).refreshDerivedStates(['ZZZ-1']);

    // No GitHub repository has the prefix ZZZ, so nothing closes it by itself.
    expect(sent.mock.calls).toEqual([[[{ issueId: 'ZZZ-1', state: 'merged', closeOut: { status: 'manual', details: expect.any(String) } }]]]);
    expect(svc.listDerivedStates()).toEqual(sent.mock.calls[0]![0]);
  });

  it('refreshDerivedStates passes the backfilled id in perIssuePrIds (PAN-5310)', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValue(trackerIssue());
    await svc.backfillIssue('PAN-2925');

    mockLoadIssueStatesForProject.mockReset();
    mockLoadIssueStatesForProject.mockResolvedValue(new Map());

    await (svc as any).refreshDerivedStates(['PAN-2925']);

    expect(mockLoadIssueStatesForProject).toHaveBeenCalledWith(
      '/repos/overdeck',
      ['PAN-2925'],
      expect.objectContaining({ perIssuePrIds: new Set(['PAN-2925']) }),
    );
  });

  describe('rereading an unpolled open row (PAN-6923)', () => {
    it('asks resolveMissingIssue to reread, and closing it updates the row to done (ac1)', async () => {
      const svc = makeService();
      mockResolveMissingIssue.mockResolvedValueOnce(trackerIssue({ state: 'open', updatedAt: '2026-07-10T00:00:00.000Z' }));
      await svc.backfillIssue('PAN-2925');
      expect(mockResolveMissingIssue).toHaveBeenCalledWith('PAN-2925', { rereadOpen: true });
      expect(svc.getIssues().find((issue: any) => issue.identifier === 'PAN-2925').canonicalStatus).not.toBe('done');

      mockResolveMissingIssue.mockResolvedValueOnce(trackerIssue({ state: 'closed', updatedAt: '2026-07-19T15:27:13.000Z' }));
      await svc.backfillIssue('PAN-2925');

      expect(svc.getIssues().find((issue: any) => issue.identifier === 'PAN-2925').canonicalStatus).toBe('done');
    });

    it('re-resolves after a poll covers the row and later drops it again (ac3)', async () => {
      const svc = makeService();
      mockResolveMissingIssue.mockResolvedValueOnce(trackerIssue({ state: 'open', updatedAt: '2026-07-10T00:00:00.000Z' }));
      await svc.backfillIssue('PAN-2925');
      expect((svc as any).backfilledIssues.size).toBe(1);

      (svc as any).trackers.github.lastFetchedIssues = [
        { identifier: 'PAN-2925', title: 'fetched title', status: 'In Progress', canonicalStatus: 'in_progress' },
      ];
      (svc as any).pushUpdated();
      expect((svc as any).backfilledIssues.size).toBe(0);

      (svc as any).trackers.github.lastFetchedIssues = [];
      (svc as any).pushUpdated();

      mockResolveMissingIssue.mockResolvedValueOnce(trackerIssue({ state: 'closed', updatedAt: '2026-07-19T15:27:13.000Z' }));
      await svc.backfillIssue('PAN-2925');

      expect(svc.getIssues().find((issue: any) => issue.identifier === 'PAN-2925').canonicalStatus).toBe('done');
    });

    it('keeps the earlier row when a reread fails (ac4)', async () => {
      const svc = makeService();
      mockResolveMissingIssue.mockResolvedValueOnce(trackerIssue({ state: 'open', updatedAt: '2026-07-10T00:00:00.000Z' }));
      await svc.backfillIssue('PAN-2925');

      mockResolveMissingIssue.mockResolvedValueOnce(null);
      await svc.backfillIssue('PAN-2925');

      const row = svc.getIssues().find((issue: any) => issue.identifier === 'PAN-2925');
      expect(row).toBeTruthy();
      expect(row.updatedAt).toBe('2026-07-10T00:00:00.000Z');
    });

    it('sends no new snapshot when the reread answer is unchanged', async () => {
      const svc = makeService();
      mockResolveMissingIssue.mockResolvedValue(trackerIssue({ state: 'open', updatedAt: '2026-07-10T00:00:00.000Z' }));
      await svc.backfillIssue('PAN-2925');
      (svc.scheduleDerivedStateRefreshForIssues as any).mockClear();

      await svc.backfillIssue('PAN-2925');

      expect(svc.scheduleDerivedStateRefreshForIssues).not.toHaveBeenCalled();
    });
  });
});

// PAN-5224 WI-13: an older refreshDerivedStates run must never clobber a
// later-started run's result for the same issue.
describe('IssueDataService.addCreatedIssue (PAN-6887)', () => {
  const url = 'https://linear.app/acme/issue/MIN-900/new-thing';

  function makeService() {
    const svc = new IssueDataService({ getBackoffMs: () => 0 } as any);
    vi.spyOn(svc as any, 'schedulePlanningRefreshForIssues').mockImplementation(() => {});
    vi.spyOn(svc as any, 'scheduleDerivedStateRefreshForIssues').mockImplementation(() => {});
    return svc;
  }

  function created() {
    return {
      id: 'uuid-900', ref: 'MIN-900', title: 'New thing', description: 'body', state: 'open', labels: [], url,
      tracker: 'linear', createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z',
    } as any;
  }

  const rowsOf = (svc: IssueDataService) => svc.getIssues().filter((issue: any) => issue.identifier === 'MIN-900');

  it('pushes a list with the new identifier, title and url, without reading the tracker', () => {
    mockResolveMissingIssue.mockReset();
    const svc = makeService();
    const onChange = vi.fn();
    svc.onIssuesChanged(onChange);

    svc.addCreatedIssue(created(), 'min-900');

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0]![0]).toContainEqual(expect.objectContaining({ identifier: 'MIN-900', title: 'New thing', url }));
    expect(mockResolveMissingIssue).not.toHaveBeenCalled();
  });

  it('lists a new GitHub issue without labels, which takes its state from the GitHub mapping', () => {
    const svc = makeService();
    const onChange = vi.fn();
    svc.onIssuesChanged(onChange);
    const githubUrl = 'https://github.com/eltmon/dfai/issues/12';

    svc.addCreatedIssue({ ...created(), id: '12', ref: '#12', tracker: 'github', url: githubUrl }, 'DFAI-12');

    const row = expect.objectContaining({ identifier: 'DFAI-12', title: 'New thing', url: githubUrl, sourceRepo: 'eltmon/dfai' });
    expect(onChange.mock.calls[0]![0]).toContainEqual(row);
    expect(svc.getIssues()).toContainEqual(row);
  });

  it('keeps the row when a later poll does not return the issue', () => {
    const svc = makeService();
    svc.addCreatedIssue(created(), 'MIN-900');

    (svc as any).trackers.linear.lastFetchedIssues = [{ identifier: 'MIN-1', title: 'other', status: 'Todo', updatedAt: '2026-12-20T01:00:00.000Z' }];
    (svc as any).pushUpdated();

    expect(rowsOf(svc)).toHaveLength(1);
  });

  it('lists the issue once when a poll returns it, and when it was already fetched', () => {
    const polled = [{ identifier: 'MIN-900', title: 'from the poll', status: 'Todo', updatedAt: '2026-12-20T01:00:00.000Z' }];
    const svc = makeService();
    svc.addCreatedIssue(created(), 'MIN-900');
    (svc as any).trackers.linear.lastFetchedIssues = polled;
    (svc as any).pushUpdated();
    expect(rowsOf(svc)).toEqual([expect.objectContaining({ title: 'from the poll' })]);

    svc.addCreatedIssue(created(), 'MIN-900');
    expect(rowsOf(svc)).toEqual([expect.objectContaining({ title: 'from the poll' })]);
  });
});

describe('IssueDataService.refreshDerivedStates last-start-wins (PAN-5224)', () => {
  function makeService() {
    return new IssueDataService({ getBackoffMs: () => 0 } as any);
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  function stateFor(stateLabel: string): any {
    return { issueId: 'PAN-7', stateLabel };
  }

  beforeEach(() => {
    mockLoadIssueStatesForProject.mockReset();
    mockResolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/overdeck' });
  });

  it('run B resolving in_review, then run A resolving in_progress: in_review wins (ac1)', async () => {
    const svc = makeService();
    const runA = deferred<Map<string, any>>();
    const runB = deferred<Map<string, any>>();
    mockLoadIssueStatesForProject
      .mockReturnValueOnce(runA.promise)
      .mockReturnValueOnce(runB.promise);

    const a = (svc as any).refreshDerivedStates(['PAN-7']);
    const b = (svc as any).refreshDerivedStates(['PAN-7']);

    runB.resolve(new Map([['PAN-7', stateFor('in_review')]]));
    await b;
    runA.resolve(new Map([['PAN-7', stateFor('in_progress')]]));
    await a;

    expect(svc.getDerivedState('PAN-7')).toEqual(stateFor('in_review'));
  });

  it('run A resolving before run B: B\'s state wins (ac2)', async () => {
    const svc = makeService();
    const runA = deferred<Map<string, any>>();
    const runB = deferred<Map<string, any>>();
    mockLoadIssueStatesForProject
      .mockReturnValueOnce(runA.promise)
      .mockReturnValueOnce(runB.promise);

    const a = (svc as any).refreshDerivedStates(['PAN-7']);
    const b = (svc as any).refreshDerivedStates(['PAN-7']);

    runA.resolve(new Map([['PAN-7', stateFor('in_progress')]]));
    await a;
    runB.resolve(new Map([['PAN-7', stateFor('in_review')]]));
    await b;

    expect(svc.getDerivedState('PAN-7')).toEqual(stateFor('in_review'));
  });

  it('run B rejecting leaves run A\'s later-landing result written (ac3)', async () => {
    const svc = makeService();
    const runA = deferred<Map<string, any>>();
    const runB = deferred<Map<string, any>>();
    mockLoadIssueStatesForProject
      .mockReturnValueOnce(runA.promise)
      .mockReturnValueOnce(runB.promise);

    const a = (svc as any).refreshDerivedStates(['PAN-7']);
    const b = (svc as any).refreshDerivedStates(['PAN-7']);

    runB.reject(new Error('forge read failed'));
    await b;
    runA.resolve(new Map([['PAN-7', stateFor('in_progress')]]));
    await a;

    expect(svc.getDerivedState('PAN-7')).toEqual(stateFor('in_progress'));
  });
});

describe('IssueDataService.getCachedTrackerIssues (PAN-5261)', () => {
  function makeService() {
    const svc = new IssueDataService({ getBackoffMs: () => 0 } as any);
    vi.spyOn(svc as any, 'schedulePlanningRefreshForIssues').mockImplementation(() => {});
    vi.spyOn(svc as any, 'scheduleDerivedStateRefreshForIssues').mockImplementation(() => {});
    return svc;
  }

  beforeEach(() => {
    mockLoadIssueStatesForProject.mockReset();
    mockResolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/overdeck' });
  });

  it('getIssues() projects a merged derived state as verifying_on_main, while getCachedTrackerIssues() keeps the raw tracker state (PAN-5261 FR-6)', async () => {
    const svc = makeService();
    (svc as any).trackers.github.lastFetchedIssues = [{
      identifier: 'PAN-7', state: 'in_progress', tracker: 'github', labels: [],
    }];
    mockLoadIssueStatesForProject.mockResolvedValue(new Map([['PAN-7', { issueId: 'PAN-7', state: 'merged' }]]));

    await (svc as any).refreshDerivedStates(['PAN-7']);

    const projected = svc.getIssues({ cycle: 'all' }).find((issue: any) => issue.identifier === 'PAN-7');
    expect(projected?.state).toBe('verifying_on_main');

    const raw = svc.getCachedTrackerIssues().find((issue: any) => issue.identifier === 'PAN-7');
    expect(raw?.state).toBe('in_progress');
  });

  it('PAN-6929: a backlog/canceled row (a custom Linear status) is absent from getIssues() but present in getIssues({ cycle: "all" }), and patchIssue still finds it', () => {
    const svc = makeService();
    (svc as any).trackers.linear.lastFetchedIssues = [{
      identifier: 'PAN-7', status: 'Shipped', labels: ['bug'], completedAt: '2026-12-01T00:00:00.000Z',
    }];

    expect(svc.getIssues().find((issue: any) => issue.identifier === 'PAN-7')).toBeUndefined();

    const full = svc.getIssues({ cycle: 'all' }).find((issue: any) => issue.identifier === 'PAN-7');
    expect(full).toMatchObject({ labels: ['bug'], completedAt: '2026-12-01T00:00:00.000Z' });

    svc.patchIssue('PAN-7', { labels: ['bug', 'closed-out'] });
    const patched = svc.getCachedTrackerIssues().find((issue: any) => issue.identifier === 'PAN-7');
    expect(patched).toMatchObject({ labels: ['bug', 'closed-out'] });
  });
});

describe('IssueDataService.patchIssue and getTrackerIssue for a kept ticket (PAN-7108)', () => {
  function makeService() {
    const svc = new IssueDataService({ getBackoffMs: () => 0 } as any);
    vi.spyOn(svc as any, 'schedulePlanningRefreshForIssues').mockImplementation(() => {});
    vi.spyOn(svc as any, 'scheduleDerivedStateRefreshForIssues').mockImplementation(() => {});
    return svc;
  }

  beforeEach(() => {
    mockTrackerOwnsStatus.mockReturnValue(false);
  });

  it('patchIssue drops status fields and keeps the tracker row unchanged for a kept ticket', () => {
    mockTrackerOwnsStatus.mockReturnValue(true);
    const svc = makeService();
    (svc as any).trackers.jira.lastFetchedIssues = [{
      identifier: 'PAN-7', status: 'QA', canonicalStatus: 'in_review', state: 'in_review',
      stateType: 'started', targetCanonicalState: 'in_review', completedAt: undefined, labels: ['bug'],
    }];

    svc.patchIssue('PAN-7', { status: 'Done', canonicalStatus: 'done', state: 'done', labels: ['bug', 'closed-out'] });

    const row = svc.getCachedTrackerIssues().find((issue: any) => issue.identifier === 'PAN-7');
    expect(row).toMatchObject({ status: 'QA', canonicalStatus: 'in_review', state: 'in_review', labels: ['bug'] });
  });

  // CodeRabbit (thread 5039870480): close-out's cache patch for a kept ticket
  // strips every field it sent, but ticket.closedOut still needs a refresh.
  it('schedules a derived-state refresh even when the filtered patch is empty', () => {
    mockTrackerOwnsStatus.mockReturnValue(true);
    const svc = makeService();
    (svc as any).trackers.jira.lastFetchedIssues = [{ identifier: 'PAN-7', status: 'QA' }];

    svc.patchIssue('PAN-7', { status: 'Done', canonicalStatus: 'done' });

    expect(svc.scheduleDerivedStateRefreshForIssues).toHaveBeenCalledWith([{ identifier: 'PAN-7' }]);
  });

  it('patchIssue still applies a non-status field for a kept ticket', () => {
    mockTrackerOwnsStatus.mockReturnValue(true);
    const svc = makeService();
    (svc as any).trackers.jira.lastFetchedIssues = [{ identifier: 'PAN-7', status: 'QA', title: 'Old title' }];

    svc.patchIssue('PAN-7', { status: 'Done', title: 'New title' });

    const row = svc.getCachedTrackerIssues().find((issue: any) => issue.identifier === 'PAN-7');
    expect(row).toMatchObject({ status: 'QA', title: 'New title' });
  });

  it('getTrackerIssue returns the tracker\'s own rawTrackerState as status for Jira/Rally', () => {
    const svc = makeService();
    (svc as any).trackers.jira.lastFetchedIssues = [{
      identifier: 'PAN-7', status: 'in_review', rawTrackerState: 'QA', state: 'in_review', labels: [],
    }];

    expect(svc.getTrackerIssue('PAN-7')).toMatchObject({ status: 'QA' });
  });

  it('getTrackerIssue returns the Linear state name as status when there is no rawTrackerState', () => {
    const svc = makeService();
    (svc as any).trackers.linear.lastFetchedIssues = [{
      identifier: 'PAN-8', status: 'In Review', state: 'in_review', labels: [],
    }];

    expect(svc.getTrackerIssue('PAN-8')).toMatchObject({ status: 'In Review' });
  });

  // honest-tracker-rows blocker 1: a backfilled (unpolled) row must carry
  // rawTrackerState too, or getTrackerIssue falls back to Overdeck's own
  // synthesized label instead of the tracker's real one.
  it('a backfilled Jira row exposes the tracker\'s own status, not Overdeck\'s synthesized label', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValueOnce({
      id: 'JIR-7', ref: 'JIR-7', title: 't', description: '', state: 'in_progress',
      rawState: 'QA', labels: [], tracker: 'jira', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    } as any);

    await svc.backfillIssue('JIR-7');

    expect(svc.getTrackerIssue('JIR-7')).toMatchObject({ status: 'QA' });
  });

  it('a backfilled Linear row with a tracker state name exposes it, not Overdeck\'s synthesized label', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValueOnce({
      id: 'lin-1', ref: 'LIN-9', title: 't', description: '', state: 'in_progress',
      rawState: 'QA', labels: [], tracker: 'linear', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    } as any);

    await svc.backfillIssue('LIN-9');

    expect(svc.getTrackerIssue('LIN-9')).toMatchObject({ status: 'QA' });
  });

  // CodeRabbit (thread 5039870488): a backfilled row with no reported name must
  // not expose Overdeck's own synthesized label as if the tracker had reported it.
  it('a backfilled row with no tracker state name at all reports no status, not Overdeck\'s synthesized label', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValueOnce({
      id: 'lin-2', ref: 'LIN-10', title: 't', description: '', state: 'in_progress',
      labels: [], tracker: 'linear', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    } as any);

    await svc.backfillIssue('LIN-10');

    expect(svc.getTrackerIssue('LIN-10')).not.toHaveProperty('status');
  });

  it('a backfilled row with an empty tracker state name reports no status either', async () => {
    const svc = makeService();
    mockResolveMissingIssue.mockResolvedValueOnce({
      id: 'jir-2', ref: 'JIR-11', title: 't', description: '', state: 'in_progress',
      rawState: '', labels: [], tracker: 'jira', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    } as any);

    await svc.backfillIssue('JIR-11');

    expect(svc.getTrackerIssue('JIR-11')).not.toHaveProperty('status');
  });
});
