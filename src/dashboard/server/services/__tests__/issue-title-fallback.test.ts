import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const mockResolveTrackerTypeSync = vi.fn();
const mockResolveGitHubIssueSync = vi.fn();
const mockGetIssue = vi.fn();
const mockCreateTracker = vi.fn((_config?: unknown) => ({ getIssue: mockGetIssue, getIssuesByRef: byRef }));
const mockReadBatch = vi.fn();

/** Linear's batch read, answered issue by issue from `mockGetIssue`. */
function byRef(refs: readonly string[]) {
  return Effect.forEach(refs, (ref) => (mockGetIssue(ref) as import('effect').Effect.Effect<unknown, { _tag?: string }>).pipe(
    Effect.map((issue) => [ref, issue] as const),
    Effect.catch((error) => (error._tag === 'IssueNotFoundError' ? Effect.succeed([ref, null] as const) : Effect.fail(error))),
  )).pipe(Effect.map((rows) => new Map(rows.filter(([, issue]) => issue !== null))));
}
const mockCreateJiraTrackerForIssue = vi.fn((_id: string) => ({ getIssue: mockGetIssue }));

vi.mock('../../../../lib/tracker-utils.js', () => ({
  resolveTrackerType: (id: string) => mockResolveTrackerTypeSync(id),
  resolveGitHubIssue: (id: string) => mockResolveGitHubIssueSync(id),
}));
vi.mock('../../../../lib/tracker/factory.js', () => ({
  createTracker: (config: unknown) => mockCreateTracker(config),
  createJiraTrackerForIssue: (id: string) => mockCreateJiraTrackerForIssue(id),
}));

vi.mock('../../../../lib/tracker/github-issue-batch.js', () => ({ ISSUES_PER_REQUEST: 100, readGitHubIssueBatch: (refs: unknown) => mockReadBatch(refs) }));

// Import once at module scope; vi.mock hoisting ensures mocks are wired.
const { resolveMissingIssueTitles, resolveMissingIssue, resolveMissingIssues, missingIssueFailureKind, readIssueNow, _resetIssueLookupsForTests } = await import('../issue-title-fallback.js');

const { Effect } = await import('effect');
const { NetworkPausedError } = await import('../../../../lib/network/network-call.js');
const { resetSecondTriesForTests } = await import('../../../../lib/github-quota/second-try.js');
const { IssueNotFoundError } = await import('../../../../lib/tracker/interface.js');

function issueEffect(title: string) {
  return Effect.succeed({ title });
}

function issueEffectWithState(title: string, state: string) {
  return Effect.succeed({ title, state });
}

describe('resolveMissingIssueTitles', () => {
  beforeEach(() => {
    mockResolveTrackerTypeSync.mockReset().mockReturnValue('linear');
    mockGetIssue.mockReset();
    mockCreateTracker.mockClear();
  });

  it('resolves a title through the tracker and memoizes it across passes', async () => {
    mockGetIssue.mockReturnValue(issueEffect('Habits: full bug audit'));

    const first = await resolveMissingIssueTitles(['MIN-9852']);
    expect(first.get('MIN-9852')).toBe('Habits: full bug audit');
    expect(mockGetIssue).toHaveBeenCalledTimes(1);

    const second = await resolveMissingIssueTitles(['min-9852']);
    expect(second.get('MIN-9852')).toBe('Habits: full bug audit');
    expect(mockGetIssue).toHaveBeenCalledTimes(1);
  });

  it('memoizes a failed lookup instead of re-fetching every pass', async () => {
    mockGetIssue.mockReturnValue(Effect.fail(new Error('tracker down')));

    const first = await resolveMissingIssueTitles(['MIN-9861']);
    expect(first.has('MIN-9861')).toBe(false);
    expect(mockGetIssue).toHaveBeenCalledTimes(1);

    const second = await resolveMissingIssueTitles(['MIN-9861']);
    expect(second.has('MIN-9861')).toBe(false);
    expect(mockGetIssue).toHaveBeenCalledTimes(1);
  });

  it('skips issues with no resolvable tracker and titles equal to the id', async () => {
    mockResolveTrackerTypeSync.mockReturnValue(null);
    const none = await resolveMissingIssueTitles(['XXX-1']);
    expect(none.size).toBe(0);
    expect(mockCreateTracker).not.toHaveBeenCalled();

    mockResolveTrackerTypeSync.mockReturnValue('linear');
    mockGetIssue.mockReturnValue(issueEffect('  MIN-9877  '));
    const echoed = await resolveMissingIssueTitles(['MIN-9877']);
    expect(echoed.has('MIN-9877')).toBe(false);
  });

  it('caps the lookups of a tracker that is read issue by issue', async () => {
    mockResolveTrackerTypeSync.mockReturnValue('jira');
    mockGetIssue.mockReturnValue(issueEffect('some title'));
    const ids = Array.from({ length: 20 }, (_, i) => `PROJ-77${i.toString().padStart(2, '0')}`);
    const resolved = await resolveMissingIssueTitles(ids);
    expect(resolved.size).toBe(8);
    expect(mockGetIssue).toHaveBeenCalledTimes(8);
  });
});

// PAN-3659: createTracker({ type }) alone throws for GitHub (owner/repo
// required), which silently broke this fallback for every GitHub issue.
describe('GitHub tracker binding (PAN-3659)', () => {
  beforeEach(() => {
    mockResolveTrackerTypeSync.mockReset().mockReturnValue('github');
    mockResolveGitHubIssueSync.mockReset();
    mockGetIssue.mockReset();
    mockCreateTracker.mockClear();
  });

  it('binds owner/repo from the issue prefix for github issues', async () => {
    mockResolveGitHubIssueSync.mockReturnValue({
      isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: 3659,
    });
    mockGetIssue.mockReturnValue(issueEffect('backfill fix'));

    const result = await resolveMissingIssue('PAN-3659');

    expect(mockCreateTracker).toHaveBeenCalledWith({ type: 'github', owner: 'eltmon', repo: 'overdeck' });
    expect(result?.title).toBe('backfill fix');
  });

  it('reads several GitHub issues in one request, and an opened one with its body', async () => {
    mockResolveGitHubIssueSync.mockImplementation((id: string) => ({ isGitHub: true, owner: 'eltmon', repo: 'overdeck', prefix: 'PAN', number: Number(id.slice(4)) }));
    mockReadBatch.mockReset().mockResolvedValue([{ kind: 'found', issue: { title: 'one', state: 'closed' } }, { kind: 'not-found' }]);

    const titles = await resolveMissingIssueTitles(['PAN-7001', 'PAN-7002']);
    expect(mockReadBatch).toHaveBeenCalledExactlyOnceWith([{ owner: 'eltmon', repo: 'overdeck', number: 7001 }, { owner: 'eltmon', repo: 'overdeck', number: 7002 }]);
    expect(mockGetIssue).not.toHaveBeenCalled();
    expect(titles).toEqual(new Map([['PAN-7001', 'one']]));
    expect(missingIssueFailureKind('PAN-7002')).toBe('not-found');

    mockGetIssue.mockReturnValue(Effect.succeed({ title: 'one', state: 'closed', description: 'body' }));
    expect(await resolveMissingIssue('PAN-7001')).toMatchObject({ description: 'body' });
    expect(await resolveMissingIssue('PAN-7001')).toMatchObject({ description: 'body' });
    expect(mockGetIssue).toHaveBeenCalledTimes(1);
  });

  it('resolves nothing when the github prefix maps to no repo', async () => {
    mockResolveGitHubIssueSync.mockReturnValue({ isGitHub: false });

    const result = await resolveMissingIssueTitles(['ZZZ-9']);

    expect(result.size).toBe(0);
    expect(mockCreateTracker).not.toHaveBeenCalled();
  });
});

describe('resolveMissingIssue', () => {
  beforeEach(() => {
    mockResolveTrackerTypeSync.mockReset().mockReturnValue('linear');
    mockGetIssue.mockReset();
    mockCreateTracker.mockClear();
  });

  it('returns the full tracker issue and memoizes it case-insensitively', async () => {
    const full = { title: 'Full row', state: 'closed', url: 'https://linear.app/x/MIN-9999' };
    mockGetIssue.mockReturnValue(Effect.succeed(full));

    const first = await resolveMissingIssue('MIN-9999');
    expect(first).toEqual(full);

    const second = await resolveMissingIssue('min-9999');
    expect(second).toBe(full);
    expect(mockGetIssue).toHaveBeenCalledTimes(1);
  });

  it('builds the issue project Jira tracker for an aged-out Jira issue (PAN-5152)', async () => {
    mockResolveTrackerTypeSync.mockReturnValue('jira');
    mockGetIssue.mockReturnValue(issueEffect('Add Jira support'));

    const titles = await resolveMissingIssueTitles(['PROJ-41']);

    expect(titles.get('PROJ-41')).toBe('Add Jira support');
    expect(mockCreateJiraTrackerForIssue).toHaveBeenCalledWith('PROJ-41');
    expect(mockCreateTracker).not.toHaveBeenCalled();
  });
});

describe('resolveMissingIssue with rereadOpen (PAN-6923)', () => {
  beforeEach(() => {
    mockResolveTrackerTypeSync.mockReset().mockReturnValue('linear');
    mockGetIssue.mockReset();
    mockCreateTracker.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads an open issue again after 10 minutes, and not before', async () => {
    vi.useFakeTimers();
    mockGetIssue.mockReturnValue(issueEffectWithState('Open row', 'open'));

    const first = await resolveMissingIssue('MIN-7001', { rereadOpen: true });
    expect(first).toMatchObject({ state: 'open' });
    expect(mockGetIssue).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 - 1);
    const stillMemoized = await resolveMissingIssue('MIN-7001', { rereadOpen: true });
    expect(mockGetIssue).toHaveBeenCalledTimes(1);
    expect(stillMemoized).toMatchObject({ state: 'open' });

    mockGetIssue.mockReturnValue(issueEffectWithState('Open row', 'closed'));
    await vi.advanceTimersByTimeAsync(2);
    const reread = await resolveMissingIssue('MIN-7001', { rereadOpen: true });
    expect(mockGetIssue).toHaveBeenCalledTimes(2);
    expect(reread).toMatchObject({ state: 'closed' });
  });

  it('never rereads a closed issue, even well past 10 minutes', async () => {
    vi.useFakeTimers();
    mockGetIssue.mockReturnValue(issueEffectWithState('Closed row', 'closed'));

    const first = await resolveMissingIssue('MIN-7002', { rereadOpen: true });
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    const second = await resolveMissingIssue('MIN-7002', { rereadOpen: true });

    expect(mockGetIssue).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('never rereads without the rereadOpen option', async () => {
    vi.useFakeTimers();
    mockGetIssue.mockReturnValue(issueEffectWithState('Open row', 'open'));

    const first = await resolveMissingIssue('MIN-7003');
    await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
    const second = await resolveMissingIssue('MIN-7003');

    expect(mockGetIssue).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('a failed reread returns null and is remembered for 10 minutes', async () => {
    vi.useFakeTimers();
    mockGetIssue.mockReturnValue(issueEffectWithState('Open row', 'open'));
    await resolveMissingIssue('MIN-7004', { rereadOpen: true });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
    mockGetIssue.mockReturnValue(Effect.fail(new Error('tracker down')));
    const failed = await resolveMissingIssue('MIN-7004', { rereadOpen: true });
    expect(failed).toBeNull();

    mockGetIssue.mockReturnValue(issueEffectWithState('Open row', 'open'));
    const stillFailing = await resolveMissingIssue('MIN-7004', { rereadOpen: true });
    expect(stillFailing).toBeNull();
    expect(mockGetIssue).toHaveBeenCalledTimes(2);
  });
});

// PAN-5171: the tracker door distinguishes a real 404 from a tracker
// outage so the per-issue route can return 404 vs 503 instead of folding
// every failure into the same "null" shape.
describe('missingIssueFailureKind', () => {
  beforeEach(() => {
    mockResolveTrackerTypeSync.mockReset().mockReturnValue('linear');
    mockGetIssue.mockReset();
    mockCreateTracker.mockClear();
    vi.useRealTimers();
  });

  it('returns not-found when the tracker fails with IssueNotFoundError', async () => {
    mockGetIssue.mockReturnValue(Effect.fail(new IssueNotFoundError({ id: 'MIN-6001', tracker: 'linear' })));

    const issue = await resolveMissingIssue('MIN-6001');

    expect(issue).toBeNull();
    expect(missingIssueFailureKind('MIN-6001')).toBe('not-found');
  });

  it('returns unavailable when the tracker fails with any other error', async () => {
    mockGetIssue.mockReturnValue(Effect.fail(new Error('tracker down')));

    const issue = await resolveMissingIssue('MIN-6002');

    expect(issue).toBeNull();
    expect(missingIssueFailureKind('MIN-6002')).toBe('unavailable');
  });

  it('returns unavailable when the issue prefix has no tracker', async () => {
    mockResolveTrackerTypeSync.mockReturnValue(null);

    const issue = await resolveMissingIssue('XXX-6003');

    expect(issue).toBeNull();
    expect(missingIssueFailureKind('XXX-6003')).toBe('unavailable');
  });

  it('leaves missingIssueFailureKind at null for a successful lookup', async () => {
    mockGetIssue.mockReturnValue(issueEffect('Resolved title'));

    const issue = await resolveMissingIssue('MIN-6004');

    expect(issue).not.toBeNull();
    expect(missingIssueFailureKind('MIN-6004')).toBeNull();
  });

  it('keeps "not found" for a day, and asks again after 10 minutes for somebody who opens it', async () => {
    vi.useFakeTimers();
    try {
      mockGetIssue.mockReturnValue(Effect.fail(new IssueNotFoundError({ id: 'MIN-6005', tracker: 'linear' })));

      const issue = await resolveMissingIssue('MIN-6005');
      expect(issue).toBeNull();
      expect(missingIssueFailureKind('MIN-6005')).toBe('not-found');

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
      await resolveMissingIssueTitles(['MIN-6005']);
      expect(mockGetIssue).toHaveBeenCalledTimes(1);
      await resolveMissingIssue('MIN-6005');
      expect(mockGetIssue).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      expect(missingIssueFailureKind('MIN-6005')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('readIssueNow (PAN-7353)', () => {
  beforeEach(() => {
    mockResolveTrackerTypeSync.mockReset().mockReturnValue('linear');
    mockGetIssue.mockReset();
  });

  it('reads the tracker again after a memoized open answer, and memoizes what it found', async () => {
    mockGetIssue.mockReturnValue(issueEffectWithState('Open row', 'open'));
    await resolveMissingIssue('MIN-7301');

    mockGetIssue.mockReturnValue(issueEffectWithState('Open row', 'closed'));
    expect(await readIssueNow('min-7301')).toMatchObject({ state: 'closed' });
    expect(mockGetIssue).toHaveBeenCalledTimes(2);
    expect(await resolveMissingIssue('MIN-7301')).toMatchObject({ state: 'closed' });
    expect(mockGetIssue).toHaveBeenCalledTimes(2);
  });

  it('returns null on a failure and does not remember it', async () => {
    mockGetIssue.mockReturnValue(Effect.fail(new Error('tracker down')));
    expect(await readIssueNow('MIN-7302')).toBeNull();
    expect(missingIssueFailureKind('MIN-7302')).toBeNull();

    mockGetIssue.mockReturnValue(issueEffectWithState('Back', 'open'));
    expect(await readIssueNow('MIN-7302')).toMatchObject({ state: 'open' });
  });
});

describe('refused by the limit for looks (PAN-7668)', () => {
  const refused = () => new NetworkPausedError('api.github.com', 'budget', Date.now() + 20_000);
  const found = (refs: Array<{ number: number }>) => Promise.resolve(refs.map(({ number }) => ({ kind: 'found', issue: { title: `t${number}`, state: 'open' } })));
  beforeEach(() => {
    vi.useFakeTimers();
    _resetIssueLookupsForTests();
    mockResolveTrackerTypeSync.mockReset().mockReturnValue('github');
    mockResolveGitHubIssueSync.mockReset().mockImplementation((id: string) => ({ isGitHub: true, owner: 'o', repo: 'r', number: Number(id.split('-')[1]) }));
    mockReadBatch.mockReset();
  });
  afterEach(() => { resetSecondTriesForTests(); vi.useRealTimers(); });

  it('the tickets of a refused question are asked for once more at the named time, also a known one that may be old', async () => {
    mockReadBatch.mockImplementation(found);
    await resolveMissingIssues(['PAN-1']);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    mockReadBatch.mockRejectedValueOnce(refused());
    await resolveMissingIssues(['PAN-1', 'PAN-2'], { rereadOpen: true });
    expect(missingIssueFailureKind('PAN-2')).toBe('unavailable');
    await vi.advanceTimersByTimeAsync(19_000);
    await resolveMissingIssues(['PAN-2']);
    expect(mockReadBatch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mockReadBatch).toHaveBeenCalledTimes(3);
    expect(mockReadBatch.mock.calls[2]![0]).toHaveLength(2);
    expect((await resolveMissingIssues(['PAN-2'])).get('PAN-2')).toMatchObject({ title: 't2' });
    expect(mockReadBatch).toHaveBeenCalledTimes(3);
  });

  it('refused twice they wait until somebody needs them again', async () => {
    mockReadBatch.mockImplementation(async () => { throw refused(); });
    await resolveMissingIssues(['PAN-3']);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(mockReadBatch).toHaveBeenCalledTimes(2);
  });
});
