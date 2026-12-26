/**
 * PAN-5261: a process that enables it (the dashboard) reuses a GraphQL
 * issue-state answer for the same repo and number for up to
 * `ISSUE_STATE_CACHE_TTL_MS`. With the cache not enabled (the default — CLI,
 * deacon, tests), every gather asks GraphQL as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  enableIssueStateCache,
  gatherProjectLensSignals,
  invalidateCachedIssueState,
  listIssueStatesBatched,
  ISSUE_STATE_CACHE_TTL_MS,
  listIssueStatesCached,
  type PipelineMembershipGatherDeps,
} from '../../../src/lib/pipeline-membership-gather.js';
import { noteIssueStates, noteNoIssues, setKnownClosedStore } from '../../../src/lib/known-closed-issues.js';
import type { ProjectConfig } from '../../../src/lib/projects.js';

type IssueState = { number: number; state: 'open' | 'closed' };

describe('listIssueStatesCached', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('cache not enabled: two calls for [1, 2] call list twice with [1, 2] (ac1)', async () => {
    const list = vi.fn<(owner: string, repo: string, numbers: number[]) => Promise<IssueState[]>>()
      .mockResolvedValue([{ number: 1, state: 'open' }, { number: 2, state: 'closed' }]);

    await listIssueStatesCached('o', 'r', [1, 2], list);
    await listIssueStatesCached('o', 'r', [1, 2], list);

    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenNthCalledWith(1, 'o', 'r', [1, 2]);
    expect(list).toHaveBeenNthCalledWith(2, 'o', 'r', [1, 2]);
  });

  describe('cache enabled', () => {
    let disable: () => void;

    beforeEach(() => {
      vi.useFakeTimers();
      disable = enableIssueStateCache();
    });

    afterEach(() => {
      disable();
      vi.useRealTimers();
    });

    it('reuses answers within the TTL; asks list only for the rest, a number it omitted included (ac2)', async () => {
      const list = vi.fn<(owner: string, repo: string, numbers: number[]) => Promise<IssueState[]>>()
        .mockResolvedValueOnce([{ number: 1, state: 'open' }, { number: 2, state: 'closed' }]);

      const first = await listIssueStatesCached('eac2', 'r', [1, 2, 3], list);
      expect(first).toEqual([{ number: 1, state: 'open' }, { number: 2, state: 'closed' }]);

      list.mockResolvedValueOnce([{ number: 4, state: 'open' }]);
      const second = await listIssueStatesCached('eac2', 'r', [1, 2, 3, 4], list);

      expect(list).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenNthCalledWith(2, 'eac2', 'r', [3, 4]);
      expect(second).toEqual([{ number: 1, state: 'open' }, { number: 2, state: 'closed' }, { number: 4, state: 'open' }]);
    });

    it("invalidateCachedIssueState('O', 'R', 2) (case-insensitive key) makes the next call ask list for [2] only (ac3)", async () => {
      const list = vi.fn<(owner: string, repo: string, numbers: number[]) => Promise<IssueState[]>>()
        .mockResolvedValueOnce([{ number: 1, state: 'open' }, { number: 2, state: 'closed' }]);
      await listIssueStatesCached('eac3', 'r', [1, 2], list);

      invalidateCachedIssueState('EAC3', 'R', 2);

      list.mockResolvedValueOnce([{ number: 2, state: 'open' }]);
      await listIssueStatesCached('eac3', 'r', [1, 2], list);

      expect(list).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenNthCalledWith(2, 'eac3', 'r', [2]);
    });

    it('past ISSUE_STATE_CACHE_TTL_MS every number is asked again (ac3)', async () => {
      const list = vi.fn<(owner: string, repo: string, numbers: number[]) => Promise<IssueState[]>>()
        .mockResolvedValue([{ number: 1, state: 'open' }]);
      await listIssueStatesCached('eac3b', 'r', [1], list);

      await vi.advanceTimersByTimeAsync(ISSUE_STATE_CACHE_TTL_MS + 1_000);
      await listIssueStatesCached('eac3b', 'r', [1], list);

      expect(list).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenNthCalledWith(2, 'eac3b', 'r', [1]);
    });

    it('an invalidation that lands mid-lookup is returned to this caller but never cached (ac4)', async () => {
      let resolveList!: (value: IssueState[]) => void;
      const pending = new Promise<IssueState[]>((resolve) => { resolveList = resolve; });
      const list = vi.fn<(owner: string, repo: string, numbers: number[]) => Promise<IssueState[]>>()
        .mockReturnValueOnce(pending);

      const call = listIssueStatesCached('eac4', 'r', [5], list);
      invalidateCachedIssueState('eac4', 'r', 5);
      resolveList([{ number: 5, state: 'open' }]);

      await expect(call).resolves.toEqual([{ number: 5, state: 'open' }]);

      list.mockResolvedValueOnce([{ number: 5, state: 'open' }]);
      await listIssueStatesCached('eac4', 'r', [5], list);

      expect(list).toHaveBeenCalledTimes(2);
    });

    it("the function returned by enableIssueStateCache() disables and clears the cache", async () => {
      const list = vi.fn<(owner: string, repo: string, numbers: number[]) => Promise<IssueState[]>>()
        .mockResolvedValue([{ number: 1, state: 'open' }]);
      await listIssueStatesCached('eac6', 'r', [1], list);
      expect(list).toHaveBeenCalledTimes(1);

      disable();

      await listIssueStatesCached('eac6', 'r', [1], list);
      expect(list).toHaveBeenCalledTimes(2);
    });
  });
});

describe('numbers that are no issue (PAN-7442)', () => {
  const rows = new Map<string, unknown>();
  let disable: (() => void) | undefined;
  /** Why GitHub gives no state for a number. */
  let missing: Map<number, string>;
  const asked: number[][] = [];
  const list = (owner: string, repo: string, numbers: number[]) => {
    asked.push(numbers);
    return listIssueStatesBatched(owner, repo, numbers, async () => JSON.stringify({
      data: { repository: Object.fromEntries(numbers.map((number, index) => [`i${index}`, missing.has(number) ? null : { state: 'CLOSED' }])) },
      errors: numbers.flatMap((number, index) => (missing.has(number) ? [{ type: missing.get(number), path: ['repository', `i${index}`] }] : [])),
    }), (none) => noteNoIssues(owner, repo, none));
  };
  const restart = () => {
    disable?.();
    disable = enableIssueStateCache();
    setKnownClosedStore({ getStale: (_tracker, key) => (rows.has(key) ? { data: rows.get(key) } : null), set: (_tracker, key, data) => void rows.set(key, data) });
    asked.length = 0;
  };
  const read = async (numbers: number[], provenComplete = true) => (await listIssueStatesCached('O', 'r', numbers, list, undefined, { numbers: [1], provenComplete })).map(({ number }) => number);
  beforeEach(() => { rows.clear(); missing = new Map([[7, 'NOT_FOUND'], [8, 'SERVICE_UNAVAILABLE']]); restart(); });
  afterEach(() => { disable?.(); disable = undefined; setKnownClosedStore(null); });

  it('a number that is no issue is asked for once, until an issue has it', async () => {
    expect(await read([5, 7])).toEqual([5]);
    restart();
    expect(await read([5, 7])).toEqual([5]);
    expect(asked).toEqual([]);
    missing.delete(7);
    noteIssueStates('O', 'r', [{ number: 7, state: 'closed' }]);
    restart();
    expect(await read([5, 7])).toEqual([5, 7]);
    expect(asked).toEqual([]);
  });

  it('is asked for again after the tracker reported it, and while the open list proves nothing', async () => {
    await read([7]);
    restart();
    await read([7], false);
    expect(asked).toEqual([[7]]);
    invalidateCachedIssueState('o', 'R', 7);
    await read([7]);
    expect(asked).toEqual([[7], [7]]);
  });

  it('a state GitHub failed to give is asked again', async () => {
    expect(await read([5, 8])).toEqual([5]);
    missing.clear();
    expect(await read([5, 8])).toEqual([5, 8]);
    expect(asked).toEqual([[5, 8], [8]]);
  });
});

describe('gatherProjectLensSignals with the issue-state cache enabled (ac5)', () => {
  const project: ProjectConfig = {
    name: 'overdeck',
    path: '/project',
    issue_prefix: 'PAN',
    github_repo: 'eltmon/overdeck',
  };

  function deps(): PipelineMembershipGatherDeps {
    return {
      listOpenIssues: vi.fn().mockResolvedValue([
        { number: 1, labels: ['in-review'] },
        { number: 4, labels: [] },
      ]),
      listPhaseLabeledIssues: vi.fn().mockResolvedValue([]),
      listOpenPullRequests: vi.fn().mockResolvedValue([{
        headRefName: 'feature/pan-2',
      }]),
      listOpenMergeRequests: vi.fn().mockResolvedValue([]),
      listMergedPullRequestHeads: vi.fn().mockResolvedValue(['feature/pan-1']),
      listMergedMergeRequestHeads: vi.fn().mockResolvedValue([]),
      listIssueStates: vi.fn().mockImplementation(async (_owner, _repo, numbers: number[]) =>
        numbers.map((number) => ({ number, state: number === 4 ? 'open' as const : 'closed' as const }))),
      listTrackerIssues: vi.fn().mockResolvedValue([]),
      listSpecIssueIds: vi.fn().mockResolvedValue(['PAN-4']),
      run: vi.fn().mockImplementation(async (command, args, cwd) => {
        if (command === 'git' && args[0] === 'rev-parse') return cwd;
        if (command === 'git' && args.includes('--no-merged=main')) return 'feature/pan-1\norigin/feature/pan-3\n';
        if (command === 'git') return 'feature/pan-1\norigin/feature/pan-3\n';
        throw new Error(`Unexpected command: ${command} ${args.join(' ')}`);
      }),
    };
  }

  let disable: () => void;

  beforeEach(() => {
    disable = enableIssueStateCache();
  });

  afterEach(() => {
    disable();
  });

  it('a gather run twice calls deps.listIssueStates once', async () => {
    const mocked = deps();

    await gatherProjectLensSignals(project, mocked);
    await gatherProjectLensSignals(project, mocked);

    expect(mocked.listIssueStates).toHaveBeenCalledTimes(1);
  });

  it('a cut-off list of open issues never makes a reopened issue read as closed; a complete one saves the question (PAN-7251)', async () => {
    const rows = new Map<string, unknown>();
    const store = {
      getStale: (_tracker: string, key: string) => rows.has(key) ? { data: rows.get(key) } : null,
      set: (_tracker: string, key: string, data: unknown) => { rows.set(key, data); },
    };
    const restart = () => { disable(); disable = enableIssueStateCache(); setKnownClosedStore(store); };
    const gather = async (mocked: PipelineMembershipGatherDeps) =>
      new Map((await gatherProjectLensSignals(project, mocked)).map((signal) => [signal.issueId, signal.issueOpen]));
    try {
      restart();
      expect((await gather({ ...deps(), isOpenListComplete: () => true })).get('PAN-3')).toBe(false);

      restart();
      const complete = { ...deps(), isOpenListComplete: () => true };
      expect((await gather(complete)).get('PAN-3')).toBe(false);
      expect(complete.listIssueStates).not.toHaveBeenCalled();

      restart();
      // PAN-3 is open again, and the list that lacks it was cut off.
      const cutOff = { ...deps(), isOpenListComplete: () => false, listIssueStates: vi.fn(async (_owner: string, _repo: string, numbers: number[]) =>
        numbers.map((number) => ({ number, state: number === 3 ? 'open' as const : 'closed' as const }))) };
      expect((await gather(cutOff)).get('PAN-3')).toBe(true);
      expect(cutOff.listIssueStates).toHaveBeenCalledTimes(1);
    } finally {
      setKnownClosedStore(null);
    }
  });
});
