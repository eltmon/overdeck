/**
 * PAN-8021 WI-3: the review door for a project that stays on this computer. Real git, registry and database; only the
 * verification run and the reviewer are replaced. No program that asks a forge or a remote may start.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../../tests/helpers/eventually.js';
import { commitFile, git, makeMarkerBin, makeRepo, type MarkerBin } from '../../../../../../tests/helpers/stays-local-repo.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-door-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});
const mocks = vi.hoisted(() => ({ verify: vi.fn(), spawnReview: vi.fn(), refresh: vi.fn(), createArtifacts: vi.fn(), startedOn: '' }));
vi.mock('../../../../../lib/cloister/verification-runner.js', () => ({ runVerificationForIssue: mocks.verify }));
// The supervisor keeps the commit a run started on.
vi.mock('../../../../../lib/cloister/verification-worker-supervisor.js', async (original) => ({
  ...await original<object>(), readVerificationWorkerState: () => ({ headAnchor: mocks.startedOn }),
}));
vi.mock('../../../../../lib/cloister/review-agent.js', () => ({ spawnReviewRoleForIssue: mocks.spawnReview, resolveReviewMode: () => 'quick' }));
vi.mock('../../../services/issue-pr-refresh.js', () => ({ refreshIssuePullRequestStateNow: mocks.refresh }));
vi.mock('../../../../../lib/review-artifacts.js', () => ({ createReviewArtifactsForIssue: mocks.createArtifacts }));
vi.mock('../../../../../lib/agents.js', () => ({ transitionIssueToInReview: async () => undefined }));

import { listLocalPipelineRecords, appendLocalPipelineRecord } from '../../../../../lib/cloister/local-pipeline-records.js';
import { requestReviewPipeline } from '../../../../../lib/cloister/request-review-pipeline.js';
import { appendReviewRunRecord } from '../../../../../lib/cloister/review-run-records.js';
import { _resetAutoRequeueCountsForTests } from '../../../../../lib/cloister/review-request-breaker.js';
import { closeOverdeckDatabase } from '../../../../../lib/overdeck/infra.js';
import { invalidateProjectsConfigCache } from '../../../../../lib/projects.js';
import { requestReviewGuarded, startRequestReviewPipeline } from '../review-pipeline.js';

const ISSUE = 'ACME-1';
let root: string;
let repo: string;
let workspace: string;
let head: string;
let bin: MarkerBin;

const rows = () => listLocalPipelineRecords(ISSUE).map(({ kind, head: commit }) => [kind, commit]);
const finished = () => eventually(() => expect(requestReviewPipeline.isInFlight(ISSUE)).toBe(false));
const request = (options: { force?: boolean } = {}) =>
  requestReviewGuarded(ISSUE, { source: 'pan-done', derived: { issueId: ISSUE, state: 'working' }, ...options });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'door-stays-local-')));
  repo = join(root, 'acme');
  workspace = join(repo, 'workspaces', 'feature-acme-1');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { acme: { name: 'acme', path: repo, issue_prefix: 'ACME', github_repo: 'own/acme', push_policy: 'never' } } }));
  invalidateProjectsConfigCache();
  closeOverdeckDatabase();
  _resetAutoRequeueCountsForTests();
  bin = makeMarkerBin(join(root, 'bin'), { gh: 'exit 1', glab: 'exit 1' });
  vi.stubEnv('PATH', `${bin.dir}:${process.env.PATH}`);
  makeRepo(repo, 'marker::x');
  commitFile(repo, '.gitignore', 'workspaces/\n.overdeck/\n.pan/\n');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/acme-1', workspace, 'main');
  head = commitFile(workspace, 'a.txt', 'a\n');
  mocks.verify.mockReset().mockImplementation(() => { mocks.startedOn = git(workspace, 'rev-parse', 'HEAD'); return Effect.succeed({ outcome: 'passed' }); });
  mocks.spawnReview.mockReset().mockReturnValue(Effect.succeed({ success: true, message: 'started' }));
  mocks.refresh.mockReset();
  mocks.createArtifacts.mockReset();
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

afterEach(async () => {
  await finished();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('the review door of a stays-local issue (PAN-8021)', () => {
  it('records the request and the pass with the full commit, and starts the reviewer (ac1)', async () => {
    expect(await request()).toMatchObject({ kind: 'started' });
    await finished();
    expect(mocks.verify).toHaveBeenCalledOnce();
    expect(rows()).toEqual([['requested', head], ['verified', head]]);
    expect(mocks.spawnReview).toHaveBeenCalledWith(expect.objectContaining({ workspace, branch: 'feature/acme-1' }));
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.createArtifacts).not.toHaveBeenCalled();
    for (const program of ['gh', 'glab', 'git-remote-marker']) expect(bin.calls(program)).toEqual([]);
  });

  it('records no pass for a failed run (ac1)', async () => {
    mocks.verify.mockReturnValue(Effect.succeed({ outcome: 'failed', failedCheck: 'lint', failures: [] }));
    await request();
    await finished();
    expect(rows()).toEqual([['requested', head]]);
    expect(mocks.spawnReview).not.toHaveBeenCalled();
  });

  it('starts nothing for a pull request event, and records nothing for a dirty workspace', async () => {
    expect(await startRequestReviewPipeline(ISSUE, { source: 'webhook' })).toEqual({ started: false, reason: 'already-covered' });
    writeFileSync(join(workspace, 'a.txt'), 'changed\n');
    expect(await startRequestReviewPipeline(ISSUE, { source: 'pan-done' })).toMatchObject({ started: false, reason: 'dirty-workspace' });
    expect(rows()).toEqual([]);
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it('answers an approved and verified commit, unless the operator asks for another review', async () => {
    const runId = `agent-acme-1-review-${head.slice(0, 8)}`;
    appendLocalPipelineRecord({ issueId: ISSUE, kind: 'requested', head, targetBranch: 'main' });
    appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'dispatched', mode: 'quick', anchor: head, source: 'review-dispatch' });
    appendReviewRunRecord({ issueId: ISSUE, runId, kind: 'verdict', verdict: 'APPROVED', anchor: head, source: 'verdict-route' });
    appendLocalPipelineRecord({ issueId: ISSUE, kind: 'verified', head, targetBranch: 'main' });
    expect(await request()).toEqual({ kind: 'already-passed' });
    expect(await request({ force: true })).toMatchObject({ kind: 'started' });
  });

  it('answers a merged issue without asking the forge, and starts for new commits after it', async () => {
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'feature/acme-1');
    appendLocalPipelineRecord({ issueId: ISSUE, kind: 'merged', head, targetBranch: 'main' });
    expect(await request()).toMatchObject({ kind: 'already-merged', message: expect.stringContaining('no new commit') });
    commitFile(workspace, 'b.txt', 'b\n');
    expect(await request()).toMatchObject({ kind: 'started' });
    await finished();
    expect(bin.calls('gh')).toEqual([]);
  });
});
