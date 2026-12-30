/**
 * The batch door's branch read (PAN-3969).
 *
 * `loadIssueStatesForProject` used to run `readBranchWithGit` per issue —
 * up to three git spawns each, serially, for every issue without a PR. The
 * default path now reads every `feature/*` branch with one `git for-each-ref`
 * carrying exact ahead counts (git 2.41+, PAN-6151), or the two-call
 * membership listing on older git, cached for 5 s per project. These tests
 * pin the per-issue semantics of that map against what `readBranchWithGit`
 * reported, and keep the injected `deps.readBranch` seam per-issue (and
 * git-free).
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A deterministic failure's stderr matches feature-branch-cache's D-9 regex; a transient one does not. */
type GitFailure = { fail: 'deterministic' | 'transient' };

const git = vi.hoisted(() => ({
  calls: [] as string[][],
  handler: (_args: string[]): string | null | GitFailure => '',
  /** What `git --version` prints; `null` fails the call. */
  version: 'git version 2.43.0\n' as string | null,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  function execFileStub(..._args: unknown[]): never {
    throw new Error('execFile without promisify is not expected in these tests');
  }
  // `derived-issue-state.ts` and `feature-branch-cache.ts` hold
  // `promisify(execFile)`; the custom symbol is how the mocked execFile
  // answers with the `{ stdout, stderr }` shape the real promisified execFile
  // returns.
  (execFileStub as unknown as Record<PropertyKey, unknown>)[promisify.custom] =
    (cmd: string, args: string[]): Promise<{ stdout: string; stderr: string }> => {
      if (cmd === 'git') {
        git.calls.push(args);
        const out = args[0] === '--version' ? git.version : git.handler(args);
        if (out === null) return Promise.reject(new Error('git exited non-zero'));
        if (typeof out === 'object') {
          return Promise.reject(new Error(
            out.fail === 'deterministic'
              ? 'Command failed: git …\nfatal: not a git repository (or any of the parent directories): .git'
              : 'git exited non-zero (transient)',
          ));
        }
        return Promise.resolve({ stdout: out, stderr: '' });
      }
      if (cmd === 'gh') return Promise.resolve({ stdout: '[]', stderr: '' });
      return Promise.reject(new Error(`unexpected execFile: ${cmd}`));
    };
  return { ...actual, execFile: execFileStub };
});

// PAN-4291: this file exercises the batched branch read, not the
// no-remote/no-tracker skip gate (covered in derived-issue-state-quota.test.ts).
// Without this, the new `git remote` probe shows up as an extra, uncounted
// invocation in `git.calls` and breaks the exact-count assertions below.
vi.mock('../../../../src/lib/overdeck/pr-cache-policy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/overdeck/pr-cache-policy.js')>();
  return { ...actual, shouldListPullRequests: async () => true };
});

// The repository a listing names is covered in pr-listing-repo.test.ts (PAN-6813).
vi.mock('../../../../src/lib/overdeck/github-listing-repos.js', () => ({ gitHubRepoForListing: async () => null, mayHoldGitHubPullRequests: async () => false }));

// PAN-5279: the single-issue loader's default forge read, fed from the same rows
// a batch test passes to `listPullRequests`.
const prListing = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../../../../src/lib/overdeck/pr-listing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/overdeck/pr-listing.js')>();
  return { ...actual, readRepoPullRequests: async () => prListing.rows };
});

// PAN-7108 (WI-13): the batch loader fills `ticket` through mergedTicketFacts.
const mockMergedTicketFacts = vi.hoisted(() => vi.fn(() => null as { tracker: 'jira'; closedOut: boolean; status?: string } | null));
vi.mock('../../../../src/lib/lifecycle/ticket-close-out.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/lifecycle/ticket-close-out.js')>()),
  mergedTicketFacts: mockMergedTicketFacts,
}));

// PAN-7198: the listing of plans on the remote default branch is covered in
// origin-plans.test.ts; unstubbed, it adds an uncounted `git ls-tree` here.
vi.mock('../../../../src/lib/xbrief/origin-plans.js', () => ({ listOriginSpecs: async () => null }));

import {
  _resetFeatureBranchCacheForTests,
  FEATURE_BRANCH_CACHE_TTL_MS,
  FEATURE_BRANCH_TRANSIENT_RETRY_MS,
  gitSupportsAheadBehind,
  readFeatureBranchesCached,
} from '../../../../src/lib/overdeck/feature-branch-cache.js';
import {
  choosePrForBranch,
  getDerivedIssueState,
  loadIssueStatesForProject,
  parkedListedIn,
  specExistsFor,
  type GhPrRow,
} from '../../../../src/lib/overdeck/derived-issue-state.js';

import { localPlanDir, localPlanSpecPath } from '../../../../src/lib/xbrief/local-plan-store.js';

const sha = (ch: string) => ch.repeat(40);

const EXACT_FORMAT = '--format=%(objectname) %(refname:short) %(ahead-behind:origin/main) %(committerdate:unix)';
const LEGACY_FORMAT = '--format=%(objectname) %(refname:short)';

/** The commit time of every branch in `gitListings`: seconds in the listing, ISO in the state (PAN-7562). */
const COMMITTED_SECONDS = 1_798_000_000;
const committedAt = new Date(COMMITTED_SECONDS * 1000).toISOString();

const isExactListing = (args: string[]) => args[0] === 'for-each-ref' && args.includes(EXACT_FORMAT);
const isLegacyListing = (args: string[]) => args[0] === 'for-each-ref' && !args.includes(EXACT_FORMAT);

// Module-level caches (branch map, git version) must not leak across tests.
beforeEach(() => {
  _resetFeatureBranchCacheForTests();
  git.version = 'git version 2.43.0\n';
});

/**
 * Every listing, from the scenario map: branch → { local, remote, ahead }.
 * `ahead` is the exact count (`true` = 1); the legacy pair sees it as
 * membership in `--no-merged=origin/main`.
 */
function gitListings(scenario: Record<string, { local?: string; remote?: string; ahead?: boolean | number }>) {
  const aheadCount = (ahead: boolean | number | undefined) => (ahead === true ? 1 : typeof ahead === 'number' ? ahead : 0);
  return (args: string[]): string | null => {
    if (args[0] !== 'for-each-ref') return null;
    if (args.includes('--no-merged=origin/main')) {
      return Object.entries(scenario)
        .filter(([, v]) => v.local && aheadCount(v.ahead) > 0)
        .map(([branch]) => branch)
        .join('\n') + '\n';
    }
    const exact = args.includes(EXACT_FORMAT);
    const lines: string[] = [];
    for (const [branch, v] of Object.entries(scenario)) {
      if (v.local) lines.push(exact ? `${v.local} ${branch} ${aheadCount(v.ahead)} 4 ${COMMITTED_SECONDS}` : `${v.local} ${branch}`);
      if (v.remote) lines.push(exact ? `${v.remote} origin/${branch} 0 4 ${COMMITTED_SECONDS}` : `${v.remote} origin/${branch}`);
    }
    return lines.join('\n') + '\n';
  };
}

function openIssues(ids: readonly string[]): Record<string, { open: boolean; labels: string[] }> {
  return Object.fromEntries(ids.map((id) => [id, { open: true, labels: [] }]));
}

describe('the batched branch read', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-batch-'));
    git.calls.length = 0;
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('reads every scenario with one listing and per-issue semantics intact', async () => {
    git.handler = gitListings({
      // PAN-1: no branch at all → null branch facts.
      'feature/pan-2': { local: sha('a'), ahead: true },                    // local-only, ahead
      'feature/pan-3': { local: sha('b'), remote: sha('b'), ahead: true },  // pushed
      'feature/pan-4': { local: sha('c'), remote: sha('d'), ahead: true },  // diverged
      'feature/pan-5': { local: sha('e') },                                 // merged → not ahead
    });

    const ids = ['PAN-1', 'PAN-2', 'PAN-3', 'PAN-4', 'PAN-5'];
    const states = await loadIssueStatesForProject(projectPath, ids, {
      now: () => 1_800_000_000_000,
      panes: [],
      issues: openIssues(ids),
    });

    // One `for-each-ref` listing (plus the once-per-process `git --version`)
    // for five issues — never a per-issue rev-list.
    expect(git.calls.filter((args) => args[0] === 'for-each-ref')).toHaveLength(1);
    // PAN-8011: beside it, one `git log` for each open issue that is ahead of main.
    const others = git.calls.filter((args) => args[0] !== 'for-each-ref' && args[0] !== '--version');
    expect(others.map((args) => (args.includes('log') ? args.at(-1) : args.join(' ')))).toEqual([
      'origin/main..feature/pan-2', 'origin/main..feature/pan-3', 'origin/main..feature/pan-4',
    ]);

    expect(states.get('PAN-1')?.branch).toBeUndefined();
    expect(states.get('PAN-2')?.branch).toEqual({ name: 'feature/pan-2', aheadOfMain: 1, pushed: false, committedAt });
    expect(states.get('PAN-3')?.branch).toEqual({ name: 'feature/pan-3', aheadOfMain: 1, pushed: true, committedAt });
    expect(states.get('PAN-4')?.branch).toEqual({ name: 'feature/pan-4', aheadOfMain: 1, pushed: false, committedAt });
    expect(states.get('PAN-5')?.branch).toEqual({ name: 'feature/pan-5', aheadOfMain: 0, pushed: false, committedAt });

    // aheadOfMain > 0 with no PR and no panes is `working`; a merged or absent
    // branch falls through to `backlog` (no spec, no labels here).
    expect(states.get('PAN-2')?.state).toBe('working');
    expect(states.get('PAN-3')?.state).toBe('working');
    expect(states.get('PAN-4')?.state).toBe('working');
    expect(states.get('PAN-5')?.state).toBe('backlog');
    expect(states.get('PAN-1')?.state).toBe('backlog');
  });

  it('treats a failed listing as branch-less, never as a crash', async () => {
    git.handler = () => null;

    const ids = ['PAN-1', 'PAN-2'];
    const states = await loadIssueStatesForProject(projectPath, ids, {
      now: () => 1_800_000_000_000,
      panes: [],
      issues: openIssues(ids),
    });

    expect(states.get('PAN-1')?.branch).toBeUndefined();
    expect(states.get('PAN-2')?.branch).toBeUndefined();
  });

  it('keeps the injected readBranch seam per-issue and git-free', async () => {
    git.handler = () => {
      throw new Error('git must not run when readBranch is injected');
    };
    const readBranch = vi.fn(async (_projectPath: string, branch: string) => (
      branch === 'feature/pan-1' ? { name: branch, aheadOfMain: 3, pushed: true } : null
    ));

    const ids = ['PAN-1', 'PAN-2', 'PAN-3'];
    const states = await loadIssueStatesForProject(projectPath, ids, {
      now: () => 1_800_000_000_000,
      panes: [],
      issues: openIssues(ids),
      readBranch,
    });

    expect(readBranch).toHaveBeenCalledTimes(3);
    expect(git.calls).toHaveLength(0);
    expect(states.get('PAN-1')?.branch).toEqual({ name: 'feature/pan-1', aheadOfMain: 3, pushed: true });
    expect(states.get('PAN-2')?.branch).toBeUndefined();
  });
});

// PAN-6151: one cached listing per project with exact ahead counts.
describe('the cached feature-branch map', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-branch-cache-'));
    git.calls.length = 0;
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  const loadOne = (id: string) => loadIssueStatesForProject(projectPath, [id], {
    now: () => 1_800_000_000_000,
    panes: [],
    issues: openIssues([id]),
  });

  it('carries the exact ahead count and the commit time from the ahead-behind listing (ac1, PAN-7562)', async () => {
    git.handler = gitListings({ 'feature/pan-1': { local: sha('a'), remote: sha('a'), ahead: 3 } });

    const states = await loadOne('PAN-1');

    expect(states.get('PAN-1')?.branch).toEqual({ name: 'feature/pan-1', aheadOfMain: 3, pushed: true, committedAt });
    expect(git.calls.filter(isExactListing)).toHaveLength(1);
    expect(git.calls.filter(isLegacyListing)).toHaveLength(0);
  });

  it('uses only the legacy pair on git older than 2.41 (ac2)', async () => {
    git.version = 'git version 2.40.1\n';
    git.handler = gitListings({ 'feature/pan-1': { local: sha('a'), remote: sha('a'), ahead: 3 } });

    const branches = await readFeatureBranchesCached(projectPath);

    expect(git.calls.filter(isExactListing)).toHaveLength(0);
    expect(git.calls.filter(isLegacyListing)).toHaveLength(2);
    expect(branches.get('feature/pan-1')).toEqual({ name: 'feature/pan-1', aheadOfMain: 1, pushed: true });
  });

  it('falls back for one read when the exact listing fails, then lists exactly again after the TTL (ac2)', async () => {
    const scenario = gitListings({ 'feature/pan-1': { local: sha('a'), remote: sha('a'), ahead: 3 } });
    let failExact = true;
    git.handler = (args) => {
      if (isExactListing(args) && failExact) {
        failExact = false;
        return null;
      }
      return scenario(args);
    };
    let clock = 1_000;
    const now = () => clock;

    const first = await readFeatureBranchesCached(projectPath, now);
    expect(first.get('feature/pan-1')).toEqual({ name: 'feature/pan-1', aheadOfMain: 1, pushed: true });
    expect(git.calls.filter(isLegacyListing)).toHaveLength(2);

    clock += FEATURE_BRANCH_CACHE_TTL_MS;
    const second = await readFeatureBranchesCached(projectPath, now);
    expect(second.get('feature/pan-1')).toEqual({ name: 'feature/pan-1', aheadOfMain: 3, pushed: true, committedAt });
    expect(git.calls.filter(isExactListing)).toHaveLength(2);
    expect(git.calls.filter(isLegacyListing)).toHaveLength(2);
    // The version was read once and remembered.
    expect(git.calls.filter((args) => args[0] === '--version')).toHaveLength(1);
  });

  it('retries git --version after a failed version read', async () => {
    git.version = null;
    git.handler = gitListings({ 'feature/pan-1': { local: sha('a'), ahead: 2 } });
    let clock = 1_000;
    const now = () => clock;

    expect((await readFeatureBranchesCached(projectPath, now)).get('feature/pan-1')?.aheadOfMain).toBe(1);
    git.version = 'git version 2.43.0\n';
    clock += FEATURE_BRANCH_CACHE_TTL_MS;
    expect((await readFeatureBranchesCached(projectPath, now)).get('feature/pan-1')?.aheadOfMain).toBe(2);
    expect(git.calls.filter((args) => args[0] === '--version')).toHaveLength(2);
  });

  it('reads SHA-256 object ids in both listing formats (ac3)', async () => {
    const sha256 = (ch: string) => ch.repeat(64);
    git.handler = gitListings({
      'feature/pan-1': { local: sha256('a'), remote: sha256('a'), ahead: 2 },
      'feature/pan-2': { local: sha256('b'), remote: sha256('c'), ahead: 2 },
    });

    const exact = await readFeatureBranchesCached(projectPath);
    expect(exact.get('feature/pan-1')).toEqual({ name: 'feature/pan-1', aheadOfMain: 2, pushed: true, committedAt });
    expect(exact.get('feature/pan-2')).toEqual({ name: 'feature/pan-2', aheadOfMain: 2, pushed: false, committedAt });

    _resetFeatureBranchCacheForTests();
    git.version = 'git version 2.34.1\n';
    const legacy = await readFeatureBranchesCached(projectPath);
    expect(legacy.get('feature/pan-1')).toEqual({ name: 'feature/pan-1', aheadOfMain: 1, pushed: true });
    expect(legacy.get('feature/pan-2')).toEqual({ name: 'feature/pan-2', aheadOfMain: 1, pushed: false });
  });

  it('shares one in-flight listing and reuses it until the TTL (ac4)', async () => {
    git.handler = gitListings({ 'feature/pan-1': { local: sha('a'), ahead: 1 } });
    let clock = 1_000;
    const now = () => clock;

    const [a, b] = await Promise.all([
      readFeatureBranchesCached(projectPath, now),
      readFeatureBranchesCached(projectPath, now),
    ]);
    expect(a).toBe(b);
    expect(git.calls.filter(isExactListing)).toHaveLength(1);

    clock += FEATURE_BRANCH_CACHE_TTL_MS - 1;
    expect(await readFeatureBranchesCached(projectPath, now)).toBe(a);
    expect(git.calls.filter(isExactListing)).toHaveLength(1);

    clock += 1;
    expect(await readFeatureBranchesCached(projectPath, now)).not.toBe(a);
    expect(git.calls.filter(isExactListing)).toHaveLength(2);
  });

  it('routes the batch door through the cache: two loads inside the TTL list once (ac5)', async () => {
    git.handler = gitListings({ 'feature/pan-1': { local: sha('a'), ahead: 2 } });

    const first = await loadOne('PAN-1');
    const second = await loadOne('PAN-1');

    expect(first.get('PAN-1')?.branch?.aheadOfMain).toBe(2);
    expect(second.get('PAN-1')?.branch?.aheadOfMain).toBe(2);
    expect(git.calls.filter((args) => args[0] === 'for-each-ref')).toHaveLength(1);
  });

  it('caches a deterministic legacy failure like any listing, not under the 1 s transient floor (PAN-6174, branch-map-failure-caching.ac1)', async () => {
    git.version = 'git version 2.40.1\n';
    git.handler = () => ({ fail: 'deterministic' });
    let clock = 1_000;
    const now = () => clock;

    const first = await readFeatureBranchesCached(projectPath, now);
    expect(first.size).toBe(0);
    expect(git.calls.filter(isLegacyListing)).toHaveLength(2);

    clock += 1;
    await readFeatureBranchesCached(projectPath, now);
    expect(git.calls.filter(isLegacyListing)).toHaveLength(2);

    // Past the 1 s transient-retry floor too: a deterministic failure gets the
    // full cache TTL, not the shorter floor reserved for transient ones.
    clock += FEATURE_BRANCH_TRANSIENT_RETRY_MS;
    await readFeatureBranchesCached(projectPath, now);
    expect(git.calls.filter(isLegacyListing)).toHaveLength(2);
  });

  it('answers a deterministic exact failure with the empty map and no legacy listing (PAN-6185)', async () => {
    git.handler = (args) => (isExactListing(args) ? { fail: 'deterministic' } : null);
    let clock = 1_000;
    const now = () => clock;

    const first = await readFeatureBranchesCached(projectPath, now);
    expect(first.size).toBe(0);
    expect(git.calls.filter(isExactListing)).toHaveLength(1);
    expect(git.calls.filter(isLegacyListing)).toHaveLength(0);

    // Cached for the full TTL, past the transient-retry floor.
    clock += FEATURE_BRANCH_TRANSIENT_RETRY_MS;
    await readFeatureBranchesCached(projectPath, now);
    expect(git.calls.filter(isExactListing)).toHaveLength(1);
    expect(git.calls.filter(isLegacyListing)).toHaveLength(0);
  });

  it('serves the last good map through a transient exact failure, then re-lists after the retry floor (PAN-6174, branch-map-failure-caching.ac2)', async () => {
    const scenario = gitListings({ 'feature/pan-1': { local: sha('a'), remote: sha('a'), ahead: 3 } });
    git.handler = scenario;
    let clock = 1_000;
    const now = () => clock;

    const good = await readFeatureBranchesCached(projectPath, now);
    expect(good.get('feature/pan-1')).toEqual({ name: 'feature/pan-1', aheadOfMain: 3, pushed: true, committedAt });

    clock += FEATURE_BRANCH_CACHE_TTL_MS;
    git.handler = (args) => (isExactListing(args) ? { fail: 'transient' } : scenario(args));
    git.calls.length = 0;
    const failed = await readFeatureBranchesCached(projectPath, now);
    expect(failed.get('feature/pan-1')).toEqual({ name: 'feature/pan-1', aheadOfMain: 3, pushed: true, committedAt });
    expect(git.calls.filter(isExactListing)).toHaveLength(1);

    const settledAt = clock;
    for (const offset of [1, 500, 999]) {
      clock = settledAt + offset;
      git.calls.length = 0;
      await readFeatureBranchesCached(projectPath, now);
      expect(git.calls.filter(isExactListing)).toHaveLength(0);
    }

    clock = settledAt + FEATURE_BRANCH_TRANSIENT_RETRY_MS;
    git.calls.length = 0;
    await readFeatureBranchesCached(projectPath, now);
    expect(git.calls.filter(isExactListing)).toHaveLength(1);
  });

  it('shares one git --version probe between concurrent first callers (PAN-6174, branch-map-failure-caching.ac3)', async () => {
    git.calls.length = 0;
    const [a, b] = await Promise.all([gitSupportsAheadBehind(), gitSupportsAheadBehind()]);
    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(git.calls.filter((args) => args[0] === '--version')).toHaveLength(1);
  });

  it('a transient exact failure never substitutes the legacy pair\'s 0/1 count for a cacheable exact answer (PAN-6174, branch-map-failure-caching.ac4)', async () => {
    const scenario = gitListings({ 'feature/pan-1': { local: sha('a'), remote: sha('a'), ahead: 3 } });
    git.handler = scenario;
    let clock = 1_000;
    const now = () => clock;

    const good = await readFeatureBranchesCached(projectPath, now);
    expect(good.get('feature/pan-1')?.aheadOfMain).toBe(3);

    clock += FEATURE_BRANCH_CACHE_TTL_MS;
    git.handler = (args) => (isExactListing(args) ? { fail: 'transient' } : scenario(args));
    const failed = await readFeatureBranchesCached(projectPath, now);
    // The legacy pair alone answers membership-based aheadOfMain 1 ("uses only
    // the legacy pair on git older than 2.41 (ac2)" above); the transient
    // exact failure must not let that overwrite the exact map.
    expect(failed.get('feature/pan-1')?.aheadOfMain).toBe(3);

    git.calls.length = 0;
    clock += FEATURE_BRANCH_TRANSIENT_RETRY_MS;
    await readFeatureBranchesCached(projectPath, now);
    expect(git.calls.filter(isExactListing)).toHaveLength(1);
  });
});

// #4066 review: the board's `ready` is the merge gate's approval answer for
// the PR's current head, read from its per-head cache: no forge read of its
// own, and never the forge's reviewDecision alone.
describe('the batch door reads ready from the merge gate', () => {
  const HEAD = sha('a');
  const rows = (reviewDecision: string) => async () => [{
    number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN', headRefName: 'feature/pan-7', headRefOid: HEAD,
    mergeable: 'MERGEABLE', reviewDecision, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
  }];
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-ready-'));
    git.handler = () => '';
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  const load = (reviewDecision: string, approvalAtHead: (issueId: string, head: string | null | undefined) => boolean | undefined) =>
    loadIssueStatesForProject(projectPath, ['PAN-7'], {
      panes: [], issues: openIssues(['PAN-7']), listPullRequests: rows(reviewDecision), approvalAtHead,
    });

  it('shows ready for a marker-approved PR whose reviewDecision is empty', async () => {
    const approvalAtHead = vi.fn((_issueId: string, head: string | null | undefined) => (head === HEAD ? true : undefined));
    const states = await load('', approvalAtHead);
    expect(states.get('PAN-7')?.state).toBe('ready');
    expect(approvalAtHead).toHaveBeenCalledWith('PAN-7', HEAD);
  });

  it('hides ready for a reviewDecision APPROVED the gate refused or never judged at this head', async () => {
    expect((await load('APPROVED', () => false)).get('PAN-7')?.state).toBe('in-review');
    expect((await load('APPROVED', () => undefined)).get('PAN-7')?.state).toBe('in-review');
  });
});

// PAN-4605: the batch door asks about an outside PR only for an open,
// non-draft PR on exactly the issue's pipeline branch.
describe('the batch door derives an outside PR', () => {
  const row = (overrides: Record<string, unknown> = {}) => ({
    number: 7, url: 'https://github.com/o/r/pull/7', state: 'OPEN', headRefName: 'feature/pan-1', headRefOid: sha('a'),
    mergeable: 'MERGEABLE', reviewDecision: '', statusCheckRollup: [], isDraft: false, ...overrides,
  });
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-outside-'));
    git.handler = () => '';
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  const load = (prRow: Record<string, unknown>, readPrOutsidePipeline: ReturnType<typeof vi.fn>) =>
    loadIssueStatesForProject(projectPath, ['PAN-1'], {
      panes: [],
      issues: openIssues(['PAN-1']),
      listPullRequests: async () => [prRow],
      approvalAtHead: () => undefined,
      readPrOutsidePipeline: readPrOutsidePipeline as never,
    });

  it('sets the attention from the injected read for a qualifying PR', async () => {
    const detail = { prNumber: 7, fix: 'Run `pan review request PAN-1`.' };
    const read = vi.fn(async () => detail);

    const states = await load(row(), read);

    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ issueId: 'PAN-1', projectPath, prNumber: 7 }));
    expect(states.get('PAN-1')?.attention).toBe('pr-outside-pipeline');
    expect(states.get('PAN-1')?.prOutsidePipeline).toEqual(detail);
  });

  it('never asks for a draft, a merged, or a mixed-case-branch PR', async () => {
    for (const prRow of [
      row({ isDraft: true }),
      row({ state: 'MERGED', mergedAt: '2026-10-24T00:00:00Z' }),
      row({ headRefName: 'feature/PAN-1' }),
    ]) {
      const read = vi.fn(async () => ({ prNumber: 7, fix: 'x' }));
      const states = await load(prRow, read);
      expect(read).not.toHaveBeenCalled();
      expect(states.get('PAN-1')?.attention).toBeUndefined();
    }
  });

  it('carries pr.isDraft true for a draft PR and no prOutsidePipeline or attention (PAN-5934)', async () => {
    const read = vi.fn(async () => ({ prNumber: 7, fix: 'x' }));
    const states = await load(row({ isDraft: true }), read);

    expect(states.get('PAN-1')?.pr?.isDraft).toBe(true);
    expect(states.get('PAN-1')?.prOutsidePipeline).toBeUndefined();
    expect(states.get('PAN-1')?.attention).toBeUndefined();
  });
});

describe('the batch door lists worktrees once (PAN-4605)', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-worktrees-'));
    git.calls.length = 0;
    git.handler = () => '';
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('runs git worktree list at most once for two qualifying issues', async () => {
    const prRow = (n: number) => ({
      number: n, url: `https://github.com/o/r/pull/${n}`, state: 'OPEN', headRefName: `feature/pan-${n}`, headRefOid: sha('a'),
      mergeable: 'MERGEABLE', reviewDecision: '', statusCheckRollup: [], isDraft: false,
    });

    const states = await loadIssueStatesForProject(projectPath, ['PAN-1', 'PAN-2'], {
      panes: [],
      issues: openIssues(['PAN-1', 'PAN-2']),
      listPullRequests: async () => [prRow(1), prRow(2)],
      approvalAtHead: () => undefined,
    });

    expect(git.calls.filter((args) => args[0] === 'worktree')).toHaveLength(1);
    expect(states.get('PAN-1')?.attention).toBe('pr-outside-pipeline');
    expect(states.get('PAN-2')?.attention).toBe('pr-outside-pipeline');
  });
});

// PAN-5310: a backfilled issue's merged PR has aged out of the repo's
// ~100-row closed listing, so the batch door reads it one branch at a time —
// but only for ids the caller names in `perIssuePrIds`.
describe('the batch door reads a merged PR for a backfilled issue (PAN-5310)', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-merged-pr-'));
    git.handler = () => '';
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  const mergedPr = {
    url: 'https://example.test/pr/9', number: 9, reviewState: 'approved' as const,
    checks: 'green' as const, mergeable: true, merged: true, headSha: sha('a'),
  };

  it('closes a backfilled issue from its per-issue merged-PR read (ac1)', async () => {
    const readMergedPr = vi.fn(async () => mergedPr);

    const states = await loadIssueStatesForProject(projectPath, ['PAN-1'], {
      panes: [],
      issues: { 'PAN-1': { open: false, labels: [] } },
      listPullRequests: async () => [],
      perIssuePrIds: new Set(['PAN-1']),
      readMergedPr,
    });

    expect(readMergedPr).toHaveBeenCalledWith('PAN-1', projectPath);
    expect(states.get('PAN-1')?.state).toBe('closed');
    expect(states.get('PAN-1')?.pr?.merged).toBe(true);
    expect(states.get('PAN-1')?.pr?.number).toBe(9);
  });

  it('never reads the per-issue merged PR without perIssuePrIds (ac2)', async () => {
    const readMergedPr = vi.fn(async () => mergedPr);

    await loadIssueStatesForProject(projectPath, ['PAN-1'], {
      panes: [],
      issues: { 'PAN-1': { open: false, labels: [] } },
      listPullRequests: async () => [],
      readMergedPr,
    });

    expect(readMergedPr).not.toHaveBeenCalled();
  });

  it('never reads the per-issue merged PR when the listing already has it (ac2)', async () => {
    const readMergedPr = vi.fn(async () => mergedPr);
    const listedRow = {
      number: 9, url: 'https://github.com/o/r/pull/9', state: 'MERGED', mergedAt: '2026-10-24T00:00:00Z',
      headRefName: 'feature/pan-1', headRefOid: sha('a'),
    };

    await loadIssueStatesForProject(projectPath, ['PAN-1'], {
      panes: [],
      issues: { 'PAN-1': { open: false, labels: [] } },
      listPullRequests: async () => [listedRow],
      perIssuePrIds: new Set(['PAN-1']),
      readMergedPr,
    });

    expect(readMergedPr).not.toHaveBeenCalled();
  });
});

describe('the batch door reads ticket facts for a merged, kept issue (PAN-7108, derived-ticket-facts)', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-ticket-'));
    git.handler = () => '';
    mockMergedTicketFacts.mockReturnValue(null);
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  const mergedRow = {
    number: 9, url: 'https://example.test/pr/9', state: 'MERGED', mergedAt: '2026-10-24T00:00:00Z',
    headRefName: 'feature/pan-1', headRefOid: sha('a'),
  };

  it('fills ticket from mergedTicketFacts for an open, merged, kept issue', async () => {
    mockMergedTicketFacts.mockReturnValue({ tracker: 'jira', status: 'QA', closedOut: false });

    const states = await loadIssueStatesForProject(projectPath, ['PAN-1'], {
      panes: [],
      issues: { 'PAN-1': { open: true, labels: [] } },
      listPullRequests: async () => [mergedRow],
    });

    expect(states.get('PAN-1')?.state).toBe('merged');
    expect(states.get('PAN-1')?.ticket).toEqual({ tracker: 'jira', status: 'QA', closedOut: false });
    expect(mockMergedTicketFacts).toHaveBeenCalledWith('PAN-1', projectPath, { open: true, labels: [] });
  });

  it('leaves ticket unset when the PR has not merged', async () => {
    mockMergedTicketFacts.mockReturnValue({ tracker: 'jira', status: 'QA', closedOut: false });

    const states = await loadIssueStatesForProject(projectPath, ['PAN-1'], {
      panes: [],
      issues: { 'PAN-1': { open: true, labels: [] } },
      listPullRequests: async () => [],
      perIssuePrIds: new Set(['PAN-1']),
      readMergedPr: async () => null,
    });

    expect(states.get('PAN-1')?.ticket).toBeUndefined();
  });

  it('leaves ticket unset when mergedTicketFacts answers null', async () => {
    mockMergedTicketFacts.mockReturnValue(null);

    const states = await loadIssueStatesForProject(projectPath, ['PAN-1'], {
      panes: [],
      issues: { 'PAN-1': { open: true, labels: [] } },
      listPullRequests: async () => [mergedRow],
    });

    expect(states.get('PAN-1')?.state).toBe('merged');
    expect(states.get('PAN-1')?.ticket).toBeUndefined();
  });
});

// PAN-5279: an epic's branch carries one PR per slice.
describe('a branch with several PRs (an epic\'s slices)', () => {
  const ISSUE = 'PAN-999901';
  const BRANCH = 'feature/pan-999901';
  const merged: GhPrRow = {
    number: 5254, url: 'https://github.com/o/r/pull/5254', state: 'MERGED', mergedAt: '2026-11-13T00:00:00Z',
    headRefName: BRANCH, headRefOid: sha('b'),
  };
  const open: GhPrRow = {
    number: 5301, url: 'https://github.com/o/r/pull/5301', state: 'OPEN', headRefName: BRANCH, headRefOid: sha('c'),
    mergeable: 'MERGEABLE', reviewDecision: '', statusCheckRollup: [{ status: 'IN_PROGRESS' }],
  };
  const closedUnmerged: GhPrRow = { number: 5400, state: 'CLOSED', headRefName: BRANCH, url: 'https://github.com/o/r/pull/5400' };
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-slices-'));
    git.handler = () => '';
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
    prListing.rows = [];
  });

  it('prefers the open PR, else the newest merged one, and never a closed-unmerged one', () => {
    expect(choosePrForBranch([closedUnmerged, open, merged], BRANCH)?.number).toBe(5301);
    const older = { ...merged, number: 5100, url: 'https://github.com/o/r/pull/5100' };
    expect(choosePrForBranch([closedUnmerged, merged, older], BRANCH)?.number).toBe(5254);
    expect(choosePrForBranch([older, merged], BRANCH)?.number).toBe(5254);
    expect(choosePrForBranch([closedUnmerged], BRANCH)).toBeNull();
  });

  it('batch and single-issue loaders pick the same PR when a branch has a merged and an open PR', async () => {
    // `combineListings` sorts PR numbers descending; feed both orders.
    for (const rows of [[open, merged], [merged, open]]) {
      prListing.rows = rows;
      const batch = await loadIssueStatesForProject(projectPath, [ISSUE], {
        panes: [], issues: openIssues([ISSUE]), listPullRequests: async () => rows,
        approvalAtHead: () => undefined, isDeftPipeline: async () => false,
      });
      const single = await getDerivedIssueState(ISSUE, {
        panes: [], issue: { open: true, labels: [] }, readBranch: async () => null, readPaneText: async () => '',
        readWorkStart: () => null, approvalAtHead: () => undefined, isDeftPipeline: async () => false,
        readPrOutsidePipeline: async () => undefined,
      });
      expect(batch.get(ISSUE)?.pr?.number).toBe(5301);
      expect(single.pr?.number).toBe(5301);
    }
  });

  // PAN-5851: `requestReviewGuarded` refuses only `state === 'merged'`, so a
  // follow-up PR opened on the branch after its first PR merged stays reviewable.
  it('a merged PR plus an open follow-up PR on the branch never derives merged', async () => {
    for (const rows of [[open, merged], [merged, open]]) {
      prListing.rows = rows;
      const batch = await loadIssueStatesForProject(projectPath, [ISSUE], {
        panes: [], issues: openIssues([ISSUE]), listPullRequests: async () => rows,
        approvalAtHead: () => undefined, isDeftPipeline: async () => false,
      });
      const single = await getDerivedIssueState(ISSUE, {
        panes: [], issue: { open: true, labels: [] }, readBranch: async () => null, readPaneText: async () => '',
        readWorkStart: () => null, approvalAtHead: () => undefined, isDeftPipeline: async () => false,
        readPrOutsidePipeline: async () => undefined,
      });
      expect(batch.get(ISSUE)?.state).not.toBe('merged');
      expect(single.state).not.toBe('merged');
    }
  });

  it('open epic with a merged PR does not derive merged in the batch path', async () => {
    const states = await loadIssueStatesForProject(projectPath, [ISSUE], {
      panes: [], issues: { [ISSUE]: { open: true, labels: ['epic'] } }, listPullRequests: async () => [merged],
      approvalAtHead: () => undefined, isDeftPipeline: async () => false,
    });
    const derived = states.get(ISSUE);
    expect(derived?.state).not.toBe('merged');
    expect(derived?.mergedSlice).toEqual({ number: 5254, url: merged.url });
    expect(derived?.pr).toBeUndefined();
  });

  it('an open non-epic issue with a merged PR still derives merged in the batch path', async () => {
    const states = await loadIssueStatesForProject(projectPath, [ISSUE], {
      panes: [], issues: openIssues([ISSUE]), listPullRequests: async () => [merged],
      approvalAtHead: () => undefined, isDeftPipeline: async () => false,
    });
    expect(states.get(ISSUE)?.state).toBe('merged');
  });
});

describe('the batch door reads a deferred verification that needs you (PAN-5762)', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-batch-deferral-'));
    git.calls.length = 0;
    git.handler = gitListings({});
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('derives needs-you from the workspace journal at the cap, and not below it', async () => {
    const { appendPipelineEntry } = await import('../../../../src/lib/cloister/pipeline-journal.js');
    const deferral = (issueId: string) => appendPipelineEntry(join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`), {
      type: 'verification.deferred', issueId, source: 'request-review',
      data: { failedCheck: 'api-build', reason: 'container is not running', head: 'abcd1234' },
    });
    mkdirSync(join(projectPath, 'workspaces', 'feature-pan-7'), { recursive: true });
    mkdirSync(join(projectPath, 'workspaces', 'feature-pan-8'), { recursive: true });
    for (let round = 0; round < 3; round += 1) deferral('PAN-7');
    deferral('PAN-8');

    const states = await loadIssueStatesForProject(projectPath, ['PAN-7', 'PAN-8'], {
      now: () => 1_800_000_000_000,
      panes: [],
      issues: openIssues(['PAN-7', 'PAN-8']),
      listPullRequests: async () => [],
      readBranch: async () => null,
    });

    expect(states.get('PAN-7')?.attention).toBe('needs-you');
    expect(states.get('PAN-8')?.attention).toBeUndefined();
  });
});

describe('batch door pre-indexing (PAN-6480)', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-batch-preindex-'));
    git.calls.length = 0;
    git.handler = gitListings({});
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('derives specExists for a promoted root spec, a workspace spec, and absence, equal to specExistsFor', async () => {
    const specsDir = join(projectPath, '.pan', 'specs');
    mkdirSync(specsDir, { recursive: true });
    writeFileSync(join(specsDir, '2026-12-12-PAN-7-slug.xbrief.json'), '{}\n', 'utf8');
    writeFileSync(join(specsDir, 'pan-8.xbrief.json'), '{}\n', 'utf8');
    const workspaceSpecsDir = join(projectPath, 'workspaces', 'feature-pan-9', '.pan', 'specs');
    mkdirSync(workspaceSpecsDir, { recursive: true });
    writeFileSync(join(workspaceSpecsDir, 'pan-9.xbrief.json'), '{}\n', 'utf8');

    const ids = ['PAN-7', 'PAN-8', 'PAN-9', 'PAN-10'];
    const states = await loadIssueStatesForProject(projectPath, ids, {
      panes: [], issues: openIssues(ids), listPullRequests: async () => [], readBranch: async () => null, isDeftPipeline: async () => false,
    });

    for (const id of ids) {
      expect(states.get(id)?.state === 'planned').toBe(specExistsFor(id, projectPath));
    }
    expect(states.get('PAN-7')?.state).toBe('planned');
    expect(states.get('PAN-8')?.state).toBe('planned');
    expect(states.get('PAN-9')?.state).toBe('planned');
    expect(states.get('PAN-10')?.state).toBe('backlog');
  });

  it('counts a spec that only the local plan store holds, and sees it at once (PAN-7128)', async () => {
    const previousHome = process.env.OVERDECK_HOME;
    process.env.OVERDECK_HOME = join(projectPath, 'overdeck-home');
    try {
      mkdirSync(join(projectPath, 'workspaces', 'feature-pan-12'), { recursive: true });
      const stateOf12 = async () => (await loadIssueStatesForProject(projectPath, ['PAN-12'], {
        panes: [], issues: openIssues(['PAN-12']), listPullRequests: async () => [], readBranch: async () => null, isDeftPipeline: async () => false,
      })).get('PAN-12')?.state;
      expect(await stateOf12()).toBe('backlog');
      mkdirSync(localPlanDir('PAN-12'), { recursive: true });
      writeFileSync(localPlanSpecPath('PAN-12'), '{}\n', 'utf8');
      expect(await stateOf12()).toBe('planned');
      expect(specExistsFor('PAN-12', projectPath)).toBe(true);
    } finally {
      if (previousHome === undefined) delete process.env.OVERDECK_HOME;
      else process.env.OVERDECK_HOME = previousHome;
    }
  });

  it('keeps a specs listing until the folder changes (PAN-7176)', async () => {
    const specsDir = join(projectPath, 'workspaces', 'feature-pan-9', '.pan', 'specs');
    mkdirSync(specsDir, { recursive: true });
    const settled = new Date(Date.now() - 60_000);
    utimesSync(specsDir, settled, settled);
    const stateOf9 = async () => (await loadIssueStatesForProject(projectPath, ['PAN-9'], {
      panes: [], issues: openIssues(['PAN-9']), listPullRequests: async () => [], readBranch: async () => null, isDeftPipeline: async () => false,
    })).get('PAN-9')?.state;
    const spec = join(specsDir, 'pan-9.xbrief.json');

    expect(await stateOf9()).toBe('backlog');
    // The old mtime put back: the folder looks unchanged, so nothing lists it again.
    writeFileSync(spec, '{}\n', 'utf8');
    utimesSync(specsDir, settled, settled);
    expect(await stateOf9()).toBe('backlog');
    // A real change is seen at once, and so is one right after it.
    writeFileSync(join(specsDir, 'other.txt'), '', 'utf8');
    expect(await stateOf9()).toBe('planned');
    rmSync(spec);
    expect(await stateOf9()).toBe('backlog');
  });

  it('derives parked only for the issue named in parked.md, equal to parkedListedIn', async () => {
    mkdirSync(join(projectPath, '.pan'), { recursive: true });
    writeFileSync(join(projectPath, '.pan', 'parked.md'), '- PAN-11: waiting on an answer\n', 'utf8');

    const ids = ['PAN-11', 'PAN-12'];
    const states = await loadIssueStatesForProject(projectPath, ids, {
      panes: [], issues: openIssues(ids), listPullRequests: async () => [], readBranch: async () => null, isDeftPipeline: async () => false,
    });

    for (const id of ids) {
      expect(states.get(id)?.state === 'parked').toBe(parkedListedIn(id, projectPath));
    }
    expect(states.get('PAN-11')?.state).toBe('parked');
    expect(states.get('PAN-12')?.state).not.toBe('parked');
  });

  it('derives each state from exactly its own issue panes, for 100 panes across 50 of 500 issues', async () => {
    const livePane = (issueId: string, index: number) => ({
      id: `${issueId}:p${index}`, issue: issueId, role: 'work' as const, harness: 'claude-code',
      model: 'opus', state: 'working' as const, stateSince: 0, terminalId: `${issueId}:p${index}`,
    });
    const liveIds = Array.from({ length: 50 }, (_, index) => `PAN-${index + 1}`);
    const panes = liveIds.flatMap((issueId) => [livePane(issueId, 0), livePane(issueId, 1)]);
    const ids = Array.from({ length: 500 }, (_, index) => `PAN-${index + 1}`);

    const states = await loadIssueStatesForProject(projectPath, ids, {
      panes, issues: openIssues(ids), listPullRequests: async () => [], readBranch: async () => null, isDeftPipeline: async () => false,
    });

    for (const issueId of liveIds) expect(states.get(issueId)?.state).toBe('working');
    for (const issueId of ids.slice(50)) expect(states.get(issueId)?.state).not.toBe('working');
  });
});

describe('batch door skips reads the derivation ignores (PAN-6480)', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-batch-skip-'));
    git.calls.length = 0;
    git.handler = gitListings({});
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('calls isDeftPipeline only for open-PR ids and readWorkStart only for open, PR-less, pane-less ids', async () => {
    const closedIds = Array.from({ length: 200 }, (_, index) => `CLS-${index + 1}`);
    const openPrIds = Array.from({ length: 100 }, (_, index) => `OPN-${index + 1}`);
    const mergedPrIds = Array.from({ length: 50 }, (_, index) => `MRG-${index + 1}`);
    const liveIds = Array.from({ length: 50 }, (_, index) => `LIV-${index + 1}`);
    const plainIds = Array.from({ length: 100 }, (_, index) => `PLN-${index + 1}`);
    const ids = [...closedIds, ...openPrIds, ...mergedPrIds, ...liveIds, ...plainIds];

    const issues: Record<string, { open: boolean; labels: string[] }> = {
      ...Object.fromEntries(closedIds.map((id) => [id, { open: false, labels: [] }])),
      ...openIssues([...openPrIds, ...mergedPrIds, ...liveIds, ...plainIds]),
    };
    const rows: GhPrRow[] = [
      ...openPrIds.map((id, index): GhPrRow => ({
        number: 10_000 + index, url: `https://github.com/o/r/pull/${10_000 + index}`, state: 'OPEN',
        headRefName: `feature/${id.toLowerCase()}`, headRefOid: sha('c'), mergeable: 'MERGEABLE', reviewDecision: '',
        statusCheckRollup: [{ status: 'IN_PROGRESS' }],
      })),
      ...mergedPrIds.map((id, index): GhPrRow => ({
        number: 20_000 + index, url: `https://github.com/o/r/pull/${20_000 + index}`, state: 'MERGED',
        mergedAt: '2026-11-13T00:00:00Z', headRefName: `feature/${id.toLowerCase()}`, headRefOid: sha('b'),
      })),
    ];
    const panes = liveIds.map((id, index) => ({
      id: `${id}:p0`, issue: id, role: 'work' as const, harness: 'claude-code',
      model: 'opus', state: 'working' as const, stateSince: index, terminalId: `${id}:p0`,
    }));
    const isDeftPipeline = vi.fn(async () => false);
    const readWorkStart = vi.fn(() => null);

    await loadIssueStatesForProject(projectPath, ids, {
      panes, issues, listPullRequests: async () => rows, readBranch: async () => null, isDeftPipeline, readWorkStart,
    });

    expect(isDeftPipeline).toHaveBeenCalledTimes(100);
    expect(isDeftPipeline.mock.calls.map(([id]) => id).sort()).toEqual([...openPrIds].sort());
    expect(readWorkStart).toHaveBeenCalledTimes(100);
    expect(readWorkStart.mock.calls.map(([id]) => id).sort()).toEqual([...plainIds].sort());
  });

  it('matches single-id batch results for 500 open PR-less ids with 5 workspace dirs present', async () => {
    const ids = Array.from({ length: 500 }, (_, index) => `PLN-${index + 1}`);
    for (let i = 0; i < 5; i += 1) mkdirSync(join(projectPath, 'workspaces', `feature-pln-${i + 1}`), { recursive: true });

    const readWorkStart = vi.fn(() => null);
    const readBranch = vi.fn(async () => null);
    const isDeftPipeline = vi.fn(async () => false);
    const deps = { issues: openIssues(ids), listPullRequests: async () => [], readBranch, isDeftPipeline, readWorkStart };

    const batch = await loadIssueStatesForProject(projectPath, ids, { panes: [], ...deps });
    expect(batch.size).toBe(500);

    for (const issueId of ids) {
      const single = await loadIssueStatesForProject(projectPath, [issueId], { panes: [], ...deps });
      expect(batch.get(issueId)).toEqual(single.get(issueId));
    }
  });
});

describe('the stored-merged-PR fallback, batch door (PAN-7130)', () => {
  let projectPath: string;

  beforeEach(() => {
    projectPath = mkdtempSync(join(tmpdir(), 'derived-issue-state-batch-stored-pr-'));
    git.calls.length = 0;
    git.handler = gitListings({});
  });

  afterEach(() => {
    rmSync(projectPath, { recursive: true, force: true });
  });

  it('(ac5) calls the reader once for a whole batch of candidate issues', async () => {
    const ids = Array.from({ length: 100 }, (_, index) => `PAN-${9100 + index}`);
    const readStoredMergedPrs = vi.fn(async () => new Map());

    await loadIssueStatesForProject(projectPath, ids, {
      panes: [], listPullRequests: async () => [], readBranch: async () => null, readStoredMergedPrs,
    });

    expect(readStoredMergedPrs).toHaveBeenCalledTimes(1);
    expect(readStoredMergedPrs).toHaveBeenCalledWith(projectPath, ids);
  });

  it('(ac3) reads no stored PR and derives the same state as before when no reader is passed', async () => {
    const states = await loadIssueStatesForProject(projectPath, ['PAN-9300'], {
      panes: [], listPullRequests: async () => [], readBranch: async () => null,
    });

    expect(states.get('PAN-9300')?.pr).toBeUndefined();
    expect(states.get('PAN-9300')?.state).toBe('backlog');
  });

  it('derives merged from a stored merged PR for an unknown-tracker issue the listing missed', async () => {
    const storedPr = {
      url: 'https://github.com/eltmon/overdeck/pull/99', number: 99, reviewState: 'none' as const,
      checks: 'green' as const, mergeable: null, merged: true, headRef: 'feature/pan-9400',
    };
    const readStoredMergedPrs = vi.fn(async () => new Map([['PAN-9400', { pr: storedPr, title: 'Stored title' }]]));

    const states = await loadIssueStatesForProject(projectPath, ['PAN-9400'], {
      panes: [], listPullRequests: async () => [], readBranch: async () => null, readStoredMergedPrs,
    });

    expect(states.get('PAN-9400')?.state).toBe('merged');
    expect(states.get('PAN-9400')?.pr?.merged).toBe(true);
  });

  it('never passes an open issue to the reader', async () => {
    const readStoredMergedPrs = vi.fn(async () => new Map());

    await loadIssueStatesForProject(projectPath, ['PAN-9500'], {
      panes: [], issues: openIssues(['PAN-9500']), listPullRequests: async () => [], readBranch: async () => null, readStoredMergedPrs,
    });

    expect(readStoredMergedPrs).toHaveBeenCalledWith(projectPath, []);
  });
});
