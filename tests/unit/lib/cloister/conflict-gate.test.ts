import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  __resetConflictGateProbeCacheForTests,
  buildRealConflictGateDeps,
  checkBranchMergeability,
  getCachedConflictGateMergeability,
  parseMergeTreeNameOnly,
  probeBranchConflictPaths,
  resolveConflictGate,
  type ExecRunner,
  type ResolveConflictGateDeps,
} from '../../../../src/lib/cloister/conflict-gate.js';
vi.mock('../../../../src/lib/git/private-worktree.js', async () => (await import('../../../helpers/fake-private-worktree.js')).fakePrivateWorktree());

import { PRIVATE_TREE } from '../../../helpers/fake-private-worktree.js';
import { emptyPrFacts, type PrFacts } from '../../../../src/lib/cloister/pr-facts.js';

function makeRunner(results: Array<{ stdout?: string; stderr?: string } | Error>): ExecRunner {
  return vi.fn(async () => {
    const next = results.shift();
    if (!next) return { stdout: '', stderr: '' };
    if (next instanceof Error) throw next;
    return { stdout: next.stdout ?? '', stderr: next.stderr ?? '' };
  });
}

/** '/workspace' is no registered worktree; the real resolver is covered by agent-writable-git.test.ts. */
const resolveGitEnv = async () => undefined;

function commandError(message: string, fields: { code?: number; stdout?: string; stderr?: string } = {}): Error {
  return Object.assign(new Error(message), fields);
}

/** A PR the forge says cannot merge — what the gate now keys off. */
function blockedFacts(issueId = 'PAN-1765'): PrFacts {
  return { ...emptyPrFacts(issueId), exists: true, open: true, mergeable: false, mergeableState: 'dirty' };
}

/** A PR the forge says is fine to merge; the gate must not probe at all. */
function mergeableFacts(issueId = 'PAN-1765'): PrFacts {
  return { ...emptyPrFacts(issueId), exists: true, open: true, mergeable: true, checks: 'red' };
}

function makeGateDeps(facts: PrFacts, mergeability: 'clean' | 'conflicts' | 'unknown'): ResolveConflictGateDeps & {
  probeMergeability: ReturnType<typeof vi.fn>;
  dispatchResolver: ReturnType<typeof vi.fn>;
} {
  return {
    getFacts: () => facts,
    probeMergeability: vi.fn(() => mergeability),
    dispatchResolver: vi.fn(() => 'dispatched'),
    now: () => new Date(),
  };
}

describe('checkBranchMergeability', () => {
  it('answers unknown and runs no git when the workspace has no trusted git environment (PAN-6850)', async () => {
    const exec = makeRunner([]);
    const refuse = async () => { throw new Error('not a worktree'); };

    await expect(checkBranchMergeability('PAN-1765', '/workspace', 'main', { exec, resolveGitEnv: refuse })).resolves.toBe('unknown');

    expect(exec).not.toHaveBeenCalled();
  });

  it('returns clean when merge-tree reports a writable tree', async () => {
    const exec = makeRunner([{ stdout: '' }, { stdout: 'tree-hash\n' }]);

    await expect(checkBranchMergeability('PAN-1765', '/workspace', 'main', { exec, resolveGitEnv })).resolves.toBe('clean');

    expect(exec).toHaveBeenNthCalledWith(
      1,
      'git fetch origin main',
      expect.objectContaining({ cwd: PRIVATE_TREE, timeout: 30_000 }),
    );
    expect(exec).toHaveBeenNthCalledWith(
      2,
      'git merge-tree --write-tree --name-only HEAD FETCH_HEAD',
      expect.objectContaining({ cwd: PRIVATE_TREE, timeout: 30_000 }),
    );
  });

  it('returns conflicts when merge-tree reports conflicts', async () => {
    const exec = makeRunner([
      { stdout: '' },
      commandError('merge-tree failed', {
        code: 1,
        stdout: 'CONFLICT (content): Merge conflict in src/lib/example.ts\n',
      }),
    ]);

    await expect(checkBranchMergeability('PAN-1765', '/workspace', 'main', { exec, resolveGitEnv })).resolves.toBe('conflicts');
  });

  it('returns unknown when fetch fails', async () => {
    const exec = makeRunner([commandError('network failed', { code: 128, stderr: 'fatal: unable to access origin' })]);

    await expect(checkBranchMergeability('PAN-1765', '/workspace', 'main', { exec, resolveGitEnv })).resolves.toBe('unknown');
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('returns unknown when merge-tree fails for a non-conflict reason', async () => {
    const exec = makeRunner([
      { stdout: '' },
      commandError('old git', { code: 129, stderr: 'usage: git merge-tree [--write-tree]' }),
    ]);

    await expect(checkBranchMergeability('PAN-1765', '/workspace', 'main', { exec, resolveGitEnv })).resolves.toBe('unknown');
  });

  it('uses only fetch and merge-tree commands', async () => {
    const exec = makeRunner([{ stdout: '' }, { stdout: 'tree-hash\n' }]);

    await checkBranchMergeability('PAN-1765', '/workspace', 'main', { exec, resolveGitEnv });

    const commands = vi.mocked(exec).mock.calls.map(([command]) => command);
    expect(commands).toEqual([
      'git fetch origin main',
      'git merge-tree --write-tree --name-only HEAD FETCH_HEAD',
    ]);
    expect(commands.join('\n')).not.toContain('git merge ');
  });
});

describe('parseMergeTreeNameOnly', () => {
  it('extracts a single conflicting path between the tree OID and the blank line', () => {
    const stdout = [
      '372a91d087defa345fe76a0b369984fcf527c796',
      'a.txt',
      '',
      'Auto-merging a.txt',
      'CONFLICT (content): Merge conflict in a.txt',
      '',
    ].join('\n');

    expect(parseMergeTreeNameOnly(stdout)).toEqual(['a.txt']);
  });

  it('extracts multiple conflicting paths in output order', () => {
    const stdout = [
      '372a91d087defa345fe76a0b369984fcf527c796',
      'a.txt',
      'b.txt',
      'c.txt',
      '',
      'Auto-merging a.txt',
      'CONFLICT (content): Merge conflict in a.txt',
    ].join('\n');

    expect(parseMergeTreeNameOnly(stdout)).toEqual(['a.txt', 'b.txt', 'c.txt']);
  });

  it('returns an empty array for the clean case (tree OID only)', () => {
    expect(parseMergeTreeNameOnly('cae77a980c249d3659de60a47ca6d238132e3015\n')).toEqual([]);
  });
});

describe('probeBranchConflictPaths', () => {
  it('returns conflicts with the single conflicting path', async () => {
    const exec = makeRunner([
      { stdout: '' },
      commandError('merge-tree failed', {
        code: 1,
        stdout: [
          '372a91d087defa345fe76a0b369984fcf527c796',
          'a.txt',
          '',
          'Auto-merging a.txt',
          'CONFLICT (content): Merge conflict in a.txt',
          '',
        ].join('\n'),
      }),
    ]);

    await expect(probeBranchConflictPaths('PAN-1765', '/workspace', 'main', { exec, resolveGitEnv })).resolves.toEqual({
      mergeability: 'conflicts',
      paths: ['a.txt'],
    });
  });

  it('returns conflicts with all three conflicting paths in order', async () => {
    const exec = makeRunner([
      { stdout: '' },
      commandError('merge-tree failed', {
        code: 1,
        stdout: [
          '372a91d087defa345fe76a0b369984fcf527c796',
          'a.txt',
          'b.txt',
          'c.txt',
          '',
          'Auto-merging a.txt',
          'CONFLICT (content): Merge conflict in a.txt',
        ].join('\n'),
      }),
    ]);

    await expect(probeBranchConflictPaths('PAN-1765', '/workspace', 'main', { exec, resolveGitEnv })).resolves.toEqual({
      mergeability: 'conflicts',
      paths: ['a.txt', 'b.txt', 'c.txt'],
    });
  });

  it('returns clean with an empty paths array', async () => {
    const exec = makeRunner([{ stdout: '' }, { stdout: 'cae77a980c249d3659de60a47ca6d238132e3015\n' }]);

    await expect(probeBranchConflictPaths('PAN-1765', '/workspace', 'main', { exec, resolveGitEnv })).resolves.toEqual({
      mergeability: 'clean',
      paths: [],
    });
  });

  it('returns unknown with an empty paths array for a fatal merge-tree failure', async () => {
    const exec = makeRunner([
      { stdout: '' },
      commandError('old git', { code: 129, stderr: 'usage: git merge-tree [--write-tree]' }),
    ]);

    await expect(probeBranchConflictPaths('PAN-1765', '/workspace', 'main', { exec, resolveGitEnv })).resolves.toEqual({
      mergeability: 'unknown',
      paths: [],
    });
  });

  it('returns unknown with an empty paths array when fetch fails', async () => {
    const exec = makeRunner([commandError('network failed', { code: 128, stderr: 'fatal: unable to access origin' })]);

    await expect(probeBranchConflictPaths('PAN-1765', '/workspace', 'main', { exec, resolveGitEnv })).resolves.toEqual({
      mergeability: 'unknown',
      paths: [],
    });
  });
});

describe('resolveConflictGate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-11T08:30:00.000Z'));
    __resetConflictGateProbeCacheForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetConflictGateProbeCacheForTests();
  });

  it('does not gate or probe a PR the forge calls mergeable', async () => {
    const deps = makeGateDeps(mergeableFacts(), 'conflicts');

    await expect(resolveConflictGate('PAN-1765', '/workspace', 'main', deps)).resolves.toEqual({ gated: false });

    expect(deps.probeMergeability).not.toHaveBeenCalled();
    expect(deps.dispatchResolver).not.toHaveBeenCalled();
  });

  it('lets review proceed when a local probe is cleaner than the forge snapshot', async () => {
    const deps = makeGateDeps(blockedFacts(), 'clean');

    await expect(resolveConflictGate('PAN-1765', '/workspace', 'main', deps)).resolves.toEqual({
      gated: false,
      clearedStaleBlocker: true,
    });

    expect(deps.dispatchResolver).not.toHaveBeenCalled();
  });

  it('gates and dispatches a resolver once for a real conflict within the throttle window', async () => {
    const deps = makeGateDeps(blockedFacts(), 'conflicts');

    await expect(resolveConflictGate('PAN-1765', '/workspace', 'main', deps)).resolves.toMatchObject({
      gated: true,
      reason: expect.stringContaining('conflict resolver dispatched'),
      resolverDispatchState: 'dispatched',
    });
    await expect(resolveConflictGate('PAN-1765', '/workspace', 'main', deps)).resolves.toMatchObject({
      gated: true,
      reason: expect.stringContaining('dispatch throttled'),
      resolverDispatchState: 'throttled',
    });

    expect(deps.dispatchResolver).toHaveBeenCalledTimes(1);
  });
  it('re-arms the dispatch throttle once its window elapses', async () => {
    const deps = makeGateDeps(blockedFacts(), 'conflicts');

    await resolveConflictGate('PAN-1765', '/workspace', 'main', deps);
    vi.advanceTimersByTime(31 * 60 * 1000);
    __resetConflictGateProbeCacheForTests.length; // keep the probe cache API referenced
    await expect(resolveConflictGate('PAN-1765', '/workspace', 'main', deps)).resolves.toMatchObject({
      gated: true,
      resolverDispatchState: 'dispatched',
    });

    expect(deps.dispatchResolver).toHaveBeenCalledTimes(2);
  });

  it('gates unknown probe results without throwing and still dispatches', async () => {
    const deps = makeGateDeps(blockedFacts(), 'unknown');

    await expect(resolveConflictGate('PAN-1765', '/workspace', 'main', deps)).resolves.toMatchObject({
      gated: true,
      reason: expect.stringContaining('could not be verified'),
      resolverDispatchState: 'dispatched',
    });

    expect(deps.dispatchResolver).toHaveBeenCalledTimes(1);
  });

  it('caches probe results per issue for about three minutes', async () => {
    const deps = makeGateDeps(blockedFacts(), 'conflicts');

    await resolveConflictGate('PAN-1765', '/workspace', 'main', deps);
    vi.advanceTimersByTime(2 * 60 * 1000);
    await resolveConflictGate('PAN-1765', '/workspace', 'main', deps);
    vi.advanceTimersByTime(61 * 1000);
    await resolveConflictGate('PAN-1765', '/workspace', 'main', deps);

    expect(deps.probeMergeability).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent probe calls for the same issue', async () => {
    let callCount = 0;
    const deps = makeGateDeps(blockedFacts(), 'conflicts');
    deps.probeMergeability.mockImplementation(async () => {
      callCount += 1;
      await new Promise<void>((resolve) => setTimeout(resolve, 1000));
      return 'conflicts';
    });

    const promiseA = resolveConflictGate('PAN-1765', '/workspace', 'main', deps);
    const promiseB = resolveConflictGate('PAN-1765', '/workspace', 'main', deps);
    await vi.advanceTimersByTimeAsync(1000);
    const [a, b] = await Promise.all([promiseA, promiseB]);

    expect(a.gated).toBe(true);
    expect(b.gated).toBe(true);
    expect(callCount).toBe(1);
    expect(deps.probeMergeability).toHaveBeenCalledTimes(1);
  });

  it('caps the probe cache at 256 entries and evicts oldest first', async () => {
    let counter = 0;

    for (let i = 0; i < 260; i += 1) {
      const deps = makeGateDeps(blockedFacts(`PAN-${1000 + i}`), 'conflicts');
      deps.probeMergeability.mockImplementation(async () => {
        counter += 1;
        return 'conflicts';
      });
      await resolveConflictGate(`PAN-${1000 + i}`, '/workspace', 'main', deps);
    }

    // 260 probes were issued, but cache retains only the last 256.
    expect(counter).toBe(260);

    // Re-probe the oldest issue: cache miss means a new probe.
    const oldestDeps = makeGateDeps(blockedFacts('PAN-1000'), 'conflicts');
    let oldestReprobed = false;
    oldestDeps.probeMergeability.mockImplementation(async () => {
      oldestReprobed = true;
      return 'conflicts';
    });
    await resolveConflictGate('PAN-1000', '/workspace', 'main', oldestDeps);
    expect(oldestReprobed).toBe(true);

    // Re-probe the most recent issue within the cache window: cache hit.
    const newestDeps = makeGateDeps(blockedFacts('PAN-1259'), 'conflicts');
    let newestReprobed = false;
    newestDeps.probeMergeability.mockImplementation(async () => {
      newestReprobed = true;
      return 'conflicts';
    });
    await resolveConflictGate('PAN-1259', '/workspace', 'main', newestDeps);
    expect(newestReprobed).toBe(false);
  });
});

describe('buildRealConflictGateDeps', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-11T08:45:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('dispatches a work-role resolver with sanctioned main-sync and review-request instructions', async () => {
    const spawnRun = vi.fn(async () => ({} as never));
    const emitActivityEntry = vi.fn();
    const deps = buildRealConflictGateDeps({
      spawnRun,
      emitActivityEntry,
      hasPlan: () => true,
      getFacts: () => blockedFacts(),
    });

    await deps.dispatchResolver({
      issueId: 'PAN-1765',
      workspacePath: '/workspace',
      targetBranch: 'main',
      blockerSummary: 'forge reports merge state `dirty`',
      reason: 'merge conflict with main must be resolved before review dispatch',
    });

    expect(spawnRun).toHaveBeenCalledWith('PAN-1765', 'work', {
      prompt: expect.stringContaining('pan sync-main PAN-1765'),
      startedBy: 'conflict-gate',
    });
    const prompt = spawnRun.mock.calls[0][2].prompt;
    expect(prompt).toContain('BOTH intents are preserved');
    expect(prompt).toContain('Re-request review');
    expect(prompt).toContain('pan done or pan review request');
    expect(prompt).not.toContain('Rebase this branch');
    expect(prompt).not.toContain('--force-with-lease');
    expect(emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({
      source: 'review',
      message: 'Review deferred — conflict resolver dispatched for PAN-1765',
    }));
  });

  it('delivers the resolver prompt and stamps status when the work agent is already running', async () => {
    const spawnRun = vi.fn(async () => {
      throw new Error("Role run agent already running. Use 'pan tell' to message it.");
    });
    const messageAgent = vi.fn().mockResolvedValue(undefined);
    const emitActivityEntry = vi.fn();
    const deps = buildRealConflictGateDeps({
      spawnRun,
      messageAgent,
      emitActivityEntry,
      hasPlan: () => true,
      getFacts: () => blockedFacts(),
    });

    await expect(deps.dispatchResolver({
      issueId: 'PAN-1765',
      workspacePath: '/workspace',
      targetBranch: 'main',
      blockerSummary: 'forge reports merge state `dirty`',
      reason: 'merge conflict with main must be resolved before review dispatch',
    })).resolves.toBe('already_running');

    expect(messageAgent).toHaveBeenCalledWith(
      'agent-pan-1765',
      expect.stringContaining('pan sync-main PAN-1765'),
      'conflict-gate',
    );
    expect(emitActivityEntry).toHaveBeenCalledWith(expect.objectContaining({
      source: 'review',
      message: expect.stringContaining('already running'),
    }));
  });
});

/**
 * PAN-5619: the conflict resolver is a work agent, and a work agent cannot be
 * spawned without an xBRIEF. An adopted handoff PR has none, so the spawn threw
 * "The required xBRIEF checklist ... is missing or unreadable" out of the
 * review dispatch, on every retry, and no reviewer ever started.
 */
describe('a conflict on a workspace with no xBRIEF (PAN-5619)', () => {
  const GUARD_ERROR = 'The required xBRIEF checklist for PAN-5601 is missing or unreadable. Run planning before spawning a work agent.';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-23T08:45:00.000Z'));
    __resetConflictGateProbeCacheForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetConflictGateProbeCacheForTests();
  });

  function noPlanDeps(mergeability: 'conflicts' | 'unknown') {
    const spawnRun = vi.fn(async () => { throw new Error(GUARD_ERROR); });
    const journal = vi.fn();
    const real = buildRealConflictGateDeps({
      spawnRun,
      journal,
      emitActivityEntry: vi.fn(),
      hasPlan: () => false,
      getFacts: () => ({ ...blockedFacts('PAN-5601'), mergeable: null, mergeableState: 'blocked' }),
    });
    return { deps: { ...real, probeMergeability: () => mergeability }, spawnRun, journal };
  }

  it('with a plan, a spawn error still escapes the gate (only the no-xBRIEF case is handled here)', async () => {
    const spawnRun = vi.fn(async () => { throw new Error(GUARD_ERROR); });
    const real = buildRealConflictGateDeps({ spawnRun, emitActivityEntry: vi.fn(), hasPlan: () => true, getFacts: () => blockedFacts('PAN-5601') });

    await expect(resolveConflictGate('PAN-5601', '/workspace', 'main', { ...real, probeMergeability: () => 'conflicts' }))
      .rejects.toThrow('Run planning before spawning a work agent');
  });

  it('stays gated, spawns nothing, says who resolves it, and journals the dead end', async () => {
    const { deps, spawnRun, journal } = noPlanDeps('conflicts');

    const result = await resolveConflictGate('PAN-5601', '/workspace', 'main', deps);

    expect(result).toMatchObject({ gated: true, resolverDispatchState: 'unavailable' });
    expect(result.reason).toContain('no conflict resolver: PAN-5601 has no xBRIEF');
    expect(result.reason).toContain('Merge origin/main into the PR branch, push, then run pan review request PAN-5601');
    expect(spawnRun).not.toHaveBeenCalled();
    expect(journal).toHaveBeenCalledWith('/workspace', expect.objectContaining({
      type: 'review.dispatch-failed',
      issueId: 'PAN-5601',
      source: 'conflict-gate',
      data: expect.objectContaining({ error: expect.stringContaining('no conflict resolver') }),
    }));
  });

  it('does not throttle an unavailable resolver: the next request explains it again', async () => {
    const { deps } = noPlanDeps('conflicts');

    await resolveConflictGate('PAN-5601', '/workspace', 'main', deps);
    const second = await resolveConflictGate('PAN-5601', '/workspace', 'main', deps);

    expect(second).toMatchObject({ gated: true, resolverDispatchState: 'unavailable' });
  });

  it('journals nothing when the probe could not answer: a failed fetch is not a dead end', async () => {
    const { deps, spawnRun, journal } = noPlanDeps('unknown');

    const result = await resolveConflictGate('PAN-5601', '/workspace', 'main', deps);

    expect(result).toMatchObject({ gated: true, resolverDispatchState: 'unavailable' });
    expect(result.reason).toContain('the mergeability check against origin/main could not run');
    expect(result.reason).not.toContain('Merge origin/main into the PR branch');
    expect(spawnRun).not.toHaveBeenCalled();
    expect(journal).not.toHaveBeenCalled();
  });
});

describe('getCachedConflictGateMergeability', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-11T08:30:00.000Z'));
    __resetConflictGateProbeCacheForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    __resetConflictGateProbeCacheForTests();
  });

  it('returns undefined when the probe cache is empty', () => {
    expect(getCachedConflictGateMergeability('PAN-1765')).toBeUndefined();
  });

  it('returns the cached result after resolveConflictGate populates the cache', async () => {
    const deps = makeGateDeps(blockedFacts(), 'conflicts');

    await resolveConflictGate('PAN-1765', '/workspace', 'main', deps);

    expect(getCachedConflictGateMergeability('PAN-1765')).toBe('conflicts');
  });

  it('returns clean when the cached probe is clean', async () => {
    const deps = makeGateDeps(blockedFacts(), 'clean');

    await resolveConflictGate('PAN-1765', '/workspace', 'main', deps);

    expect(getCachedConflictGateMergeability('PAN-1765')).toBe('clean');
  });

  it('returns undefined when the cached probe has expired', async () => {
    const deps = makeGateDeps(blockedFacts(), 'conflicts');

    await resolveConflictGate('PAN-1765', '/workspace', 'main', deps);
    vi.advanceTimersByTime(3 * 60 * 1000 + 1);

    expect(getCachedConflictGateMergeability('PAN-1765')).toBeUndefined();
  });

  it('is case-insensitive for issue id cache keys', async () => {
    const deps = makeGateDeps(blockedFacts(), 'conflicts');

    await resolveConflictGate('pan-1765', '/workspace', 'main', deps);

    expect(getCachedConflictGateMergeability('PAN-1765')).toBe('conflicts');
  });
});
