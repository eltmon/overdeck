/**
 * PAN-8021 WI-6: the automatic close-out of an issue that ends on this computer, in GitHub Issues and in Linear. Real git,
 * registry, records and journal; the tracker's answers and the close-out itself are replaced. No forge program may start.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commitFile, git, makeMarkerBin, makeRepo, type MarkerBin } from '../../../../tests/helpers/stays-local-repo.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-auto-close-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});
const mocks = vi.hoisted(() => ({ labelled: [] as object[], state: 'open', labels: [] as string[], asked: [] as string[][] }));
vi.mock('../verifying-on-main-listing.js', async (original) => ({ ...await original<object>(), listVerifyingOnMainIssues: async () => mocks.labelled }));
vi.mock('../closed-by-reference.js', async (original) => ({
  ...await original<object>(),
  listClosedByReferenceIssues: async (_now: number, { repos }: { repos: () => Array<{ repo: string }> }) => { mocks.asked.push(repos().map(({ repo }) => repo)); return []; },
}));
vi.mock('../issue-closed.js', async (original) => ({ ...await original<object>(), readLiveTrackerIssueState: async () => mocks.state }));
vi.mock('../auto-merge-eligibility.js', async (original) => ({ ...await original<object>(), defaultGetIssueLabels: async () => mocks.labels }));

import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { invalidateProjectsConfigCache } from '../../projects.js';
import { productionAutoCloseOutDeps } from '../auto-close-out-deps.js';
import { __resetAutoCloseOutPatrolForTests, autoCloseOutVerifiedIssues, type AutoCloseOutDeps } from '../auto-close-out-patrol.js';
import { appendLocalPipelineRecord } from '../local-pipeline-records.js';
import { appendPipelineEntry, type PipelineJournalEntryType } from '../pipeline-journal.js';
import { markLegacyReviewImportDone } from '../review-run-records.js';

const ISSUE = 'ACME-1';
const MINUTE = 60_000;
const MERGED_AT = Date.parse('2026-12-29T10:00:00Z');
let root: string;
let repo: string;
let workspace: string;
let mergeCommit: string;
let bin: MarkerBin;
let deps: AutoCloseOutDeps;
const runCloseOut = vi.fn();

function configure(project: Record<string, unknown> = {}): void {
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { acme: { name: 'acme', path: repo, issue_prefix: 'ACME', push_policy: 'never', ...project } } }));
  invalidateProjectsConfigCache();
}
const note = (type: PipelineJournalEntryType) => appendPipelineEntry(workspace, { type, issueId: ISSUE, source: 'test' });
const candidates = async () => (await deps.listCandidates()).map(({ issueId }) => issueId);
const look = (minutes: number) => {
  vi.setSystemTime(MERGED_AT + minutes * MINUTE);
  return autoCloseOutVerifiedIssues(Date.now(), deps);
};

beforeEach(async () => {
  // Only the clock: git and the files need their real timers.
  vi.useFakeTimers({ toFake: ['Date'], now: MERGED_AT });
  root = realpathSync(mkdtempSync(join(tmpdir(), 'auto-close-local-')));
  repo = join(root, 'acme');
  workspace = join(repo, 'workspaces', 'feature-acme-1');
  mkdirSync(home, { recursive: true });
  configure({ github_repo: 'own/acme' });
  closeOverdeckDatabase();
  markLegacyReviewImportDone();
  bin = makeMarkerBin(join(root, 'bin'), { gh: 'exit 1', glab: 'exit 1' });
  vi.stubEnv('PATH', `${bin.dir}:${process.env.PATH}`);
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  makeRepo(repo, 'marker::x');
  commitFile(repo, '.gitignore', '.overdeck/\nworkspaces/\n');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/acme-1', workspace, 'main');
  const head = commitFile(workspace, 'feature.txt', 'feature\n');
  git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge ACME-1', 'feature/acme-1');
  mergeCommit = git(repo, 'rev-parse', 'main');
  appendLocalPipelineRecord({ issueId: ISSUE, kind: 'merged', head, targetBranch: 'main', mergeCommit });
  note('review.requested');
  note('merge.completed');
  Object.assign(mocks, { labelled: [], state: 'open', labels: ['verifying-on-main'], asked: [] });
  runCloseOut.mockReset().mockResolvedValue({ workflow: 'close-out', issueId: ISSUE, success: true, steps: [], duration: 1 });
  __resetAutoCloseOutPatrolForTests();
  deps = {
    ...productionAutoCloseOutDeps(), readSettings: async () => ({ auto: true, delayMinutes: 60 }), writeRefusal: async () => null,
    notifyClosed: async () => undefined, announce: async () => 'posted', runCloseOut,
  } as AutoCloseOutDeps;
});

afterEach(() => {
  for (const program of ['gh', 'glab', 'git-remote-marker']) expect(bin.calls(program)).toEqual([]);
  __resetAutoCloseOutPatrolForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('the automatic close-out of an issue that ends here (PAN-8021, ac1)', () => {
  it.each([
    ['GitHub Issues', { github_repo: 'own/acme' }, { owner: 'own', repo: 'acme', number: 1 }],
    ['Linear', { tracker: 'linear' }, undefined],
  ])('runs once the configured delay after the merge is over, with the ticket in %s', async (_name, project, github) => {
    configure(project);
    await look(55); // The patrol looks every five minutes.
    expect(runCloseOut).not.toHaveBeenCalled();
    expect(await look(60)).toEqual(['auto-close-out: closed out ACME-1']);
    expect(runCloseOut).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      issueId: ISSUE, projectPath: repo, auto: true, finishingMerge: { mergedAt: new Date(MERGED_AT).toISOString(), mergeCommit },
    }));
    expect(runCloseOut.mock.calls[0]![0].github).toEqual(github);
  });

  it('is listed once, also when the tracker lists it, and no pull request of its repository is looked for', async () => {
    mocks.labelled = [{ issueId: ISSUE, labels: ['verifying-on-main'], updatedAt: 'u1', closed: { at: 'x', by: 3 } }];
    expect(await candidates()).toEqual([ISSUE]);
    expect(mocks.asked).toEqual([[]]);
  });

  it('waits while the merged commit is not in the local target', async () => {
    git(repo, 'update-ref', 'refs/heads/main', 'main~1');
    await look(90);
    expect(runCloseOut).not.toHaveBeenCalled();
  });

  it('leaves a ticket alone that is closed, or that somebody took up again', async () => {
    mocks.state = 'closed';
    await look(90);
    mocks.state = 'open';
    mocks.labels = ['in-progress'];
    await look(200);
    expect(runCloseOut).not.toHaveBeenCalled();
  });

  it.each(['close-out.completed', 'reopen.reset'] as const)('does not list an issue again after %s', async (type) => {
    vi.setSystemTime(MERGED_AT + MINUTE);
    note(type);
    expect(await candidates()).toEqual([]);
  });

  it('lists an issue again after a second merge, which has no journal entry of its own', async () => {
    vi.setSystemTime(MERGED_AT + MINUTE);
    note('review.requested');
    expect(await candidates()).toEqual([]);
    vi.setSystemTime(MERGED_AT + 2 * MINUTE);
    const head = commitFile(workspace, 'more.txt', 'more\n');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge ACME-1', 'feature/acme-1');
    appendLocalPipelineRecord({ issueId: ISSUE, kind: 'merged', head, targetBranch: 'main', mergeCommit: git(repo, 'rev-parse', 'main') });
    expect(await candidates()).toEqual([ISSUE]);
  });

  it('still answers from the record after the policy changed (ac5)', async () => {
    configure({ github_repo: 'own/acme', push_policy: 'agent' });
    expect(await look(60)).toEqual(['auto-close-out: closed out ACME-1']);
  });
});
