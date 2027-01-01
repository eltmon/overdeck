/** PAN-8314: the landing of a blocker from the listing, the commit ring and the local refs, without a request to GitHub. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));

import type { OrderIssueState } from '../../../../lib/orders/types.js';
import type { GhPrRow } from '../../../../lib/overdeck/pr-row.js';
import { readDashboardBlockerLandings, resetBlockerLandingsForTests, type BlockerLandingDeps } from '../blocker-landings.js';
import { recordCiCheck, recordCommitSuite, resetCommitRingForTests } from '../github-wait/commit-ring.js';
import { ciViewOf } from '../github-wait/sources.js';

const REPO = 'O/Repo';
const sha = (name: string) => Buffer.from(name).toString('hex').padEnd(40, '0').slice(0, 40);
const T = (minute: number) => new Date(Date.UTC(2026, 11, 31, 12, minute)).toISOString();

/** The commits of main, oldest first. */
let main: string[];
let refs: Record<string, string>;
let unmerged: Record<string, number>;
let trees: Record<string, string[]>;
let log: Array<{ sha: string; at: number; body: string }>;
let gitFails: string | null;
let rows: GhPrRow[] | null;
let issue: OrderIssueState | null;
let hold: string | null;
let workflows: string | null | undefined;
const git = vi.fn<BlockerLandingDeps['git']>();

const merged = (number: number, over: Partial<GhPrRow> = {}): GhPrRow => ({
  number, state: 'MERGED', mergedAt: T(number), headRefName: 'feature/pan-8314', headRefOid: sha(`head-${number}`), baseRefName: 'main',
  mergeCommit: { oid: sha(`merge-${number}`) }, title: 't', referenceLines: 'Closes #8314', ...over,
});
const open = (number: number, over: Partial<GhPrRow> = {}): GhPrRow => ({ number, state: 'OPEN', mergedAt: null, headRefName: 'other', baseRefName: 'main', title: 't', ...over });
const suite = (commit: string, conclusion: string | null, minute: number) => recordCommitSuite(REPO, 'main', commit, {
  id: `${commit}-ci`, workflowPath: '.github/workflows/ci.yml', status: conclusion ? 'completed' : 'in_progress', conclusion, createdAt: T(minute), updatedAt: T(minute),
});
const read = async (over: Partial<BlockerLandingDeps> = {}) => (await readDashboardBlockerLandings(['pan-8314'], {
  issues: () => new Map(issue ? [['PAN-8314', issue]] : []),
  target: () => ({ repoPath: '/no/such/repo', forge: 'github', sourceBranch: 'feature/pan-8314', defaultBranch: 'main' }),
  peekListing: () => rows,
  repositoryOf: async () => REPO,
  ciView: (repository, branch) => ciViewOf(repository, branch, undefined, null),
  workflows: () => workflows,
  hold: () => hold,
  isGitHubTicket: () => true,
  adoptedNumber: () => null,
  git,
  ...over,
})).get('PAN-8314') ?? null;

beforeEach(() => {
  resetCommitRingForTests();
  resetBlockerLandingsForTests();
  main = [sha('before'), sha('merge-1'), sha('after'), sha('later')];
  refs = { main: sha('later') };
  unmerged = {};
  trees = {};
  log = [];
  gitFails = null;
  rows = [merged(1)];
  issue = { issue: 'PAN-8314', open: true, parked: false };
  hold = null;
  workflows = 'tree';
  recordCiCheck(REPO, 'main', { hasCiWorkflow: true, at: Date.parse(T(0)) });
  git.mockReset().mockImplementation(async (args) => {
    const [verb] = args;
    if (verb === gitFails) return { stdout: '', code: -1 };
    const ok = (stdout: string) => ({ stdout, code: 0 });
    switch (verb) {
      case 'log': return ok(log.map((entry) => `${entry.sha}\x1f${entry.at}\x1f${entry.body}\n\x1e`).join('\n'));
      case 'for-each-ref': return ok(Object.entries(refs).map(([name, tip]) => `${name} ${tip}`).join('\n'));
      case 'ls-tree': return ok((trees[args.at(-1)!] ?? []).join('\n'));
      case 'rev-list': return ok(`${unmerged[args[3]!] ?? 0}\n`);
      case 'merge-base': {
        const [ancestor, descendant] = [main.indexOf(args[2]!), main.indexOf(args[3]!)];
        return { stdout: '', code: ancestor < 0 || descendant < 0 ? 128 : ancestor <= descendant ? 0 : 1 };
      }
      default: throw new Error(`git ${verb} is not expected`);
    }
  });
});
afterEach(() => {
  expect(mocks.runGh).not.toHaveBeenCalled();
  expect(git.mock.calls.filter(([[verb]]) => verb === 'fetch' || verb === 'ls-remote')).toEqual([]);
});

const green = () => suite(sha('after'), 'success', 5);
const LANDED = { state: 'landed' };

describe('main', () => {
  it('is green on the merge itself, or on a commit that contains it', async () => {
    suite(sha('merge-1'), 'success', 3);
    expect(await read()).toEqual(LANDED);
    resetCommitRingForTests();
    resetBlockerLandingsForTests();
    recordCiCheck(REPO, 'main', { hasCiWorkflow: true, at: 1 });
    green();
    expect(await read()).toEqual(LANDED);
  });

  it('is red only by a commit that contains the merge', async () => {
    suite(sha('before'), 'failure', 1);
    expect(await read()).toEqual({ state: 'main-checking' });
    suite(sha('after'), 'failure', 5);
    expect(await read()).toEqual({ state: 'main-red' });
  });

  it('is being checked while no commit with the merge has a verdict, also when git does not know the commit', async () => {
    suite(sha('before'), 'success', 1);
    suite(sha('after'), null, 5);
    expect(await read()).toEqual({ state: 'main-checking' });
    suite(sha('not-fetched'), 'success', 6);
    expect(await read()).toEqual({ state: 'main-checking' });
    main.push(sha('not-fetched'));
    expect(await read()).toEqual(LANDED);
  });

  it('asks about the three newest green commits only', async () => {
    main = [sha('merge-1'), sha('g1')];
    ['g1', 'x2', 'x3', 'x4'].forEach((name, index) => suite(sha(name), 'success', index + 1));
    expect(await read()).toEqual({ state: 'main-checking' });
    main.push(sha('x2'));
    expect(await read()).toEqual(LANDED);
  });

  it('stays green for a merge when a later change turns it red', async () => {
    green();
    expect(await read()).toEqual(LANDED);
    suite(sha('after'), 'failure', 6);
    suite(sha('later'), 'failure', 7);
    expect(await read()).toEqual(LANDED);
  });

  it('is unknown without any state of it, and when the merge commit is not known', async () => {
    green();
    rows = [merged(1, { mergeCommit: null })];
    expect(await read()).toEqual({ state: 'main-unknown' });
    rows = [merged(1)];
    resetCommitRingForTests();
    expect(await read()).toEqual({ state: 'main-unknown' });
    workflows = undefined;
    expect(await read()).toEqual({ state: 'main-unknown' });
  });

  it('is not needed in a repository without workflows, also after a push was seen', async () => {
    workflows = null;
    resetCommitRingForTests();
    expect(await read()).toEqual(LANDED);
    resetBlockerLandingsForTests();
    recordCiCheck(REPO, 'main', { at: 1 });
    expect(await read()).toEqual(LANDED);
  });

  it('without the CI workflow, the verdict of the other workflows counts', async () => {
    recordCiCheck(REPO, 'main', { hasCiWorkflow: false, at: 1 });
    expect(await read()).toEqual({ state: 'main-unknown' });
    suite(sha('after'), 'failure', 5);
    expect(await read()).toEqual({ state: 'main-red' });
    suite(sha('later'), 'success', 6);
    expect(await read()).toEqual(LANDED);
  });
});

describe('more to land', () => {
  const more = (why: string) => ({ state: 'more-to-land', why });
  beforeEach(green);

  it('another pull request of it is open, by its branch, title or text', async () => {
    for (const over of [{ headRefName: 'feature/pan-8314' }, { headRefName: 'fix/pan-8314-b' }, { title: 'PAN-8314: b' }, { referenceLines: 'Part of #8314' }, { referenceLines: '**Issue:** #8314' }, { referenceLines: 'Fixes #8314' }]) {
      rows = [open(2, over), merged(1)];
      expect(await read()).toEqual(more('pull request #2 of it is still open'));
    }
    rows = [open(2, { headRefName: 'feature/pan-83140', title: 'PAN-83140: b', referenceLines: 'Closes #83140' }), merged(1)];
    expect(await read()).toEqual(LANDED);
  });

  it('the text decides: a part, the end, or not known (the shared interface of the reference lines)', async () => {
    rows = [merged(1, { referenceLines: '**Issue:** #8314\n\nPart of #8314' })];
    expect(await read()).toEqual(more('no merged pull request finishes it'));
    rows = [merged(1, { referenceLines: '' })];
    expect(await read()).toEqual(more('no merged pull request finishes it'));
    for (const referenceLines of [null, undefined]) {
      rows = [merged(1, { referenceLines })];
      expect(await read()).toBeNull();
    }
    rows = [merged(1, { referenceLines: 'Closes #8314' })];
    expect(await read()).toEqual(LANDED);
  });

  it('a part and then the end, from another branch: the newest merge has to be on a green main', async () => {
    rows = [merged(1, { referenceLines: 'Part of #8314' }), merged(2, { headRefName: 'claude/x' })];
    expect(await read()).toEqual({ state: 'main-checking' });
    main.push(sha('merge-2'));
    suite(sha('merge-2'), 'success', 9);
    expect(await read()).toEqual(LANDED);
  });

  it('an adopted pull request finishes the ticket whatever its text says', async () => {
    rows = [merged(1, { referenceLines: '' })];
    expect(await read({ adoptedNumber: () => 1 })).toEqual(LANDED);
  });

  it('a number in "Closes #n" does not name a ticket of another tracker', async () => {
    rows = [merged(1, { headRefName: 'other' })];
    expect(await read({ isGitHubTicket: () => false })).toBeNull();
    rows = [merged(1, { referenceLines: '**Issue:** #8314' })];
    expect(await read({ isGitHubTicket: () => false })).toEqual(LANDED);
  });

  it('a pushed branch has commits that are not merged', async () => {
    refs['feature/pan-8314'] = sha('head-1');
    refs['fix/pan-83140'] = sha('stranger');
    unmerged[sha('stranger')] = 4;
    expect(await read()).toEqual(LANDED);
    refs['fix/pan-8314-next'] = sha('next');
    expect(await read()).toEqual(LANDED);
    refs['fix/pan-8314-next'] = sha('next-2');
    unmerged[sha('next-2')] = 1;
    expect(await read()).toEqual(more('the pushed branch fix/pan-8314-next has commits that are not merged'));
  });

  it('the evidence branch with nothing but pictures does not count', async () => {
    refs['evidence/pan-8314'] = sha('evidence');
    unmerged[sha('evidence')] = 1;
    trees[sha('evidence')] = ['a.png', 'b/c.mp4'];
    expect(await read()).toEqual(LANDED);
    trees[sha('evidence')] = ['a.png', 'src/a.ts'];
    expect(await read()).toEqual(more('the pushed branch evidence/pan-8314 has commits that are not merged'));
  });

  it('the close-out found something open', async () => {
    hold = 'it was reopened after its merge';
    expect(await read()).toEqual(more(hold));
  });
});

describe('taken back', () => {
  const revert = (name: string, body: string, minute = 10) => ({ sha: sha(name), at: Date.parse(T(minute)) / 1000, body });
  beforeEach(green);

  it('by the commit or by the number of the pull request, also for a closed ticket', async () => {
    log = [revert('r', `Revert "x" (#9)\n\nThis reverts commit ${sha('merge-1')}.`)];
    expect(await read()).toEqual({ state: 'taken-back' });
    log = [revert('r', 'Revert "x" (#9)\n\nReverts o/repo#1')];
    expect(await read()).toEqual({ state: 'taken-back' });
    issue = { ...issue!, open: false };
    expect(await read()).toEqual({ state: 'taken-back' });
  });

  it('not by the revert of another commit, or in another repository', async () => {
    log = [revert('r', `This reverts commit ${sha('branch-commit')}.`), revert('q', 'Reverts other/repo#1\nReverts o/repo#11')];
    expect(await read()).toEqual(LANDED);
  });

  it('not any more once the revert was reverted', async () => {
    const first = revert('r', `Revert "x" (#9)\n\nThis reverts commit ${sha('merge-1')}.`);
    log = [revert('rr', `Revert "Revert "x"" (#10)\n\nThis reverts commit ${sha('r')}.`, 11), first];
    expect(await read()).toEqual(LANDED);
    log = [revert('rr', 'Revert "Revert "x"" (#10)\n\nReverts o/repo#9', 11), first];
    expect(await read()).toEqual(LANDED);
  });

  it('an older part counts until something merged after its revert', async () => {
    main.push(sha('merge-2'));
    suite(sha('merge-2'), 'success', 9);
    rows = [merged(2), merged(1)];
    log = [revert('r', 'Reverts o/repo#1', 5)];
    expect(await read()).toEqual({ state: 'taken-back' });
    rows = [merged(2, { mergedAt: T(6) }), merged(1)];
    expect(await read()).toEqual(LANDED);
  });

  describe('by a pull request that names the ticket itself', () => {
    const at = (minute: number, seconds = 0) => new Date(Date.parse(T(minute)) - seconds * 1000).toISOString();
    /** Pull request `number` and its commit on main, which GitHub dates 0 or 1 s before `mergedAt`. */
    const revertRow = (number: number, over: Partial<GhPrRow> = {}) => merged(number, { headRefName: 'revert-1-feature/pan-8314', referenceLines: '', ...over });
    const commitOf = (number: number, body: string, seconds = 0) => ({ sha: sha(`merge-${number}`), at: Date.parse(at(number, seconds)) / 1000, body });
    beforeEach(() => {
      main.push(sha('merge-9'), sha('merge-10'), sha('merge-11'), sha('tip'));
      suite(sha('tip'), 'success', 20);
    });

    it.each([0, 1])('the Revert button, with the commit %i s before the merge', async (seconds) => {
      rows = [revertRow(9), merged(1)];
      for (const named of ['Reverts o/repo#1', `This reverts commit ${sha('merge-1')}.`]) {
        log = [commitOf(9, `Revert "x" (#9)\n\n${named}`, seconds)];
        resetBlockerLandingsForTests();
        expect(await read()).toEqual({ state: 'taken-back' });
      }
    });

    it('a revert that came in with a merge commit, so its own commit is not that of the pull request', async () => {
      rows = [revertRow(9), merged(1)];
      log = [{ ...commitOf(9, `Revert "x"\n\nThis reverts commit ${sha('merge-1')}.`, 60), sha: sha('on-branch') }];
      expect(await read()).toEqual({ state: 'taken-back' });
    });

    it('a revert that was written before the last part merged, but merged after it', async () => {
      const written = { ...commitOf(2, `Revert "x"\n\nThis reverts commit ${sha('merge-1')}.`, 30), sha: sha('head-9') };
      log = [written];
      for (const branch of ['revert-1-feature/pan-8314', 'fix/undo']) {
        rows = [revertRow(9, { headRefName: branch }), merged(2), merged(1, { referenceLines: 'Part of #8314' })];
        expect(await read()).toEqual({ state: 'taken-back' });
      }
      rows = [merged(10), ...rows];
      expect(await read()).toEqual(LANDED);
    });

    it('one part of two, and a later part does not bring it back', async () => {
      rows = [revertRow(9), merged(2), merged(1, { referenceLines: 'Part of #8314' })];
      log = [commitOf(9, 'Revert "x" (#9)\n\nReverts o/repo#1', 1)];
      expect(await read()).toEqual({ state: 'taken-back' });
      rows = [merged(10, { referenceLines: 'Part of #8314' }), ...rows];
      expect(await read()).toEqual({ state: 'taken-back' });
      rows = [merged(11), ...rows];
      expect(await read()).toEqual(LANDED);
    });

    it.each([0, 1])('not when it replaces the work as well, with the commit %i s before the merge', async (seconds) => {
      rows = [merged(9), merged(1)];
      log = [commitOf(9, 'New work (#9)\n\nReverts o/repo#1', seconds)];
      expect(await read()).toEqual(LANDED);
    });

    it('not once a third one reverted the revert, but again once that one is reverted', async () => {
      rows = [revertRow(10, { headRefName: 'revert-9-revert-1-feature/pan-8314' }), revertRow(9), merged(1)];
      const first = commitOf(9, 'Revert "x" (#9)\n\nReverts o/repo#1');
      const second = commitOf(10, 'Reapply "x" (#10)\n\nReverts o/repo#9');
      log = [second, first];
      expect(await read()).toEqual(LANDED);
      rows = [revertRow(11), ...rows];
      log = [commitOf(11, 'Revert "Reapply "x"" (#11)\n\nReverts o/repo#10'), second, first];
      resetBlockerLandingsForTests();
      expect(await read()).toEqual({ state: 'taken-back' });
    });

    it('keeps the closed rule when it is not known whether the later one finishes the ticket', async () => {
      rows = [revertRow(9, { referenceLines: null }), merged(1)];
      log = [commitOf(9, 'Revert "x" (#9)\n\nReverts o/repo#1')];
      expect(await read()).toBeNull();
    });

    it('also when Overdeck had taken over the pull request and the revert came from the same branch', async () => {
      rows = [merged(9, { referenceLines: '' }), merged(1, { referenceLines: '' })];
      log = [commitOf(9, 'Revert "x" (#9)\n\nReverts o/repo#1')];
      expect(await read({ adoptedNumber: () => 1 })).toEqual({ state: 'taken-back' });
    });
  });
});

describe('no entry', () => {
  beforeEach(green);

  it.each<[string, () => Partial<BlockerLandingDeps> | void]>([
    ['a closed ticket', () => { issue = { ...issue!, open: false }; }],
    ['an unknown ticket', () => { issue = null; }],
    ['an epic', () => { issue = { ...issue!, epic: true }; }],
    ['a parked ticket', () => { issue = { ...issue!, parked: true }; }],
    ['a ticket reopened after its close-out', () => { issue = { ...issue!, closedOut: true }; }],
    ['a ticket that spans repositories', () => ({ target: () => null })],
    ['a GitLab ticket', () => ({ target: () => ({ repoPath: '/r', forge: 'gitlab', sourceBranch: 'feature/pan-8314', defaultBranch: 'main' }) })],
    ['no settled listing', () => { rows = null; }],
    ['a listing that may be cut', () => { rows = [...rows!, ...Array.from({ length: 100 }, (_, index) => open(100 + index))]; }],
    ['nothing merged', () => { rows = []; }],
    ['a merge into another branch', () => { rows = [merged(1, { baseRefName: 'release' })]; }],
    ['a log that could not be read', () => { gitFails = 'log'; }],
    ['refs that could not be read', () => { gitFails = 'for-each-ref'; }],
    ['a branch that could not be compared', () => { refs['fix/pan-8314'] = sha('x'); gitFails = 'rev-list'; }],
    ['a repository that could not be read', () => ({ repositoryOf: async () => { throw new Error('git'); } })],
  ])('for %s', async (_name, arrange) => {
    expect(await read()).toEqual(LANDED);
    resetBlockerLandingsForTests();
    expect(await read(arrange() ?? {})).toBeNull();
  });
});

it('asks git once for the refs and the reverts of a repository, for any number of blockers', async () => {
  green();
  rows = [merged(1), merged(2, { headRefName: 'feature/pan-2', referenceLines: 'Closes #2' })];
  const landings = await readDashboardBlockerLandings(['PAN-8314', 'PAN-2', 'PAN-3'], {
    issues: (ids) => new Map(ids.map((id) => [id, { issue: id, open: true, parked: false }])),
    target: (id) => ({ repoPath: '/no/such/repo', forge: 'github', sourceBranch: `feature/${id.toLowerCase()}`, defaultBranch: 'main' }),
    peekListing: () => rows, repositoryOf: async () => REPO, workflows: () => 'tree', hold: () => null, isGitHubTicket: () => true, adoptedNumber: () => null, git,
  });
  expect(Object.fromEntries(landings)).toEqual({ 'PAN-8314': LANDED, 'PAN-2': { state: 'main-checking' } });
  for (const verb of ['log', 'for-each-ref']) expect(git.mock.calls.filter(([args]) => args[0] === verb)).toHaveLength(1);
});
