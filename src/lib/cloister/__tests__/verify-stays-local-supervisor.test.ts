/**
 * PAN-8021: a commit counts as verified only when a run started on it. Here the
 * real `verifyStaysLocal` and the real supervisor meet, with its reuse of earlier
 * results, in a repository without a remote. Only the worker process is replaced.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { commitFile, git, makeRepo } from '../../../../tests/helpers/stays-local-repo.js';

// The registry's path is fixed when its module loads.
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? '/tmp'}/pan-8021-supervisor-${process.pid}`;
  process.env.OVERDECK_HOME = dir;
  return dir;
});
const WORKER_PID = 4_000_003;
const mocks = vi.hoisted(() => ({ runs: [] as Array<() => Promise<Record<string, unknown>>>, started: [] as string[] }));

vi.mock('../verification-worker-launcher.js', () => ({
  buildVerificationWorkerLaunch: (_issueId: string, _runId: string, _workerPath: string, request: string) => ({ request }),
  launchVerificationWorker: ({ request }: { request: string }) => {
    const { resultPath, workspacePath } = JSON.parse(request) as { resultPath: string; workspacePath: string };
    mocks.started.push(git(workspacePath, 'rev-parse', 'HEAD'));
    const run = mocks.runs.shift();
    if (!run) throw new Error('one worker too many');
    void run().then((outcome) => writeFileSync(resultPath, JSON.stringify(outcome)));
    return { pid: WORKER_PID, unref: () => undefined };
  },
}));

import { closeOverdeckDatabase } from '../../overdeck/infra.js';
import { resolveWorkspaceRepoRoots } from '../../project-repos.js';
import { invalidateProjectsConfigCache } from '../../projects.js';
import { listLocalPipelineRecords } from '../local-pipeline-records.js';
import { appendPipelineEntry } from '../pipeline-journal.js';
import { readVerifiedHead } from '../verification-decided-stop.js';
import { runSupervisedVerification } from '../verification-worker-supervisor.js';
import { verifyStaysLocal } from '../verify-stays-local.js';

const ISSUE = 'ACME-1';
let root: string;
let repo: string;
let workspace: string;

/** What the runner does at its last look: it gives up on a moved head, or journals the head it passed for. `late` is a commit after that look. */
const worker = (during: () => void, late?: () => void) => async (): Promise<Record<string, unknown>> => {
  const launched = git(workspace, 'rev-parse', 'HEAD');
  const look = () => readVerifiedHead(resolveWorkspaceRepoRoots(ISSUE, workspace), launched, launched.slice(0, 8), ISSUE, workspace);
  during();
  const { relation, short } = await look();
  if (relation === 'moved') return { outcome: 'deferred', reason: 'the head moved', superseded: { from: launched.slice(0, 8), to: short } };
  late?.();
  appendPipelineEntry(workspace, { type: 'verification.passed', issueId: ISSUE, source: 'request-review', data: { head: (await look()).short } });
  return { outcome: 'passed' };
};
const FAILED = { outcome: 'failed', failedCheck: 'check', cycleCount: 1, maxCycles: 3 };
const breaks = async () => FAILED;
const agentCommits = () => { commitFile(workspace, 'broken.txt', 'broken\n'); };
const supervised = () => runSupervisedVerification(ISSUE, workspace, { isRemote: false }, 'request-review') ;
const verified = () => listLocalPipelineRecords(ISSUE).filter(({ kind }) => kind === 'verified').map(({ head }) => head);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'local-supervisor-')));
  repo = join(root, 'acme');
  workspace = join(repo, 'workspaces', 'feature-acme-1');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'projects.yaml'), JSON.stringify({ projects: { acme: { name: 'acme', path: repo, issue_prefix: 'ACME', push_policy: 'never' } } }));
  invalidateProjectsConfigCache();
  closeOverdeckDatabase();
  makeRepo(repo);
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/acme-1', workspace, 'main');
  commitFile(workspace, 'work.txt', 'work\n');
  Object.assign(mocks, { runs: [], started: [] });
  // Any existing file stands in for the bundle of the worker.
  vi.stubEnv('OVERDECK_VERIFICATION_WORKER_PATH', join(workspace, 'work.txt'));
  const kill = process.kill.bind(process);
  vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => Math.abs(pid) === WORKER_PID || kill(pid, signal)) as typeof process.kill);
  for (const method of ['log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  invalidateProjectsConfigCache();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('a commit that arrives during verification, without a remote', () => {
  it.each([
    ['while the gates run', () => worker(agentCommits)],
    ['after the last look at the head', () => worker(() => {}, agentCommits)],
  ])('gets a run of its own, and no record when that fails: %s', async (_when, first) => {
    const before = git(workspace, 'rev-parse', 'HEAD');
    mocks.runs = [first(), breaks];
    expect(await verifyStaysLocal(ISSUE, workspace, supervised)).toMatchObject(FAILED);
    expect(mocks.started).toEqual([before, git(workspace, 'rev-parse', 'HEAD')]);
    expect(verified()).toEqual([]);
  });

  it('is recorded when its own run passes', async () => {
    mocks.runs = [worker(agentCommits), worker(() => {})];
    expect(await verifyStaysLocal(ISSUE, workspace, supervised)).toMatchObject({ outcome: 'passed' });
    expect(mocks.started).toHaveLength(2);
    expect(verified()).toEqual([git(workspace, 'rev-parse', 'HEAD')]);
  });

  it('is not covered by the pass that an earlier dashboard took', async () => {
    mocks.runs = [worker(() => {}, agentCommits), breaks];
    expect(await supervised()).toMatchObject({ outcome: 'passed' });
    // The dashboard ended here; the next one asks for the same review.
    expect(await verifyStaysLocal(ISSUE, workspace, supervised)).toMatchObject(FAILED);
    expect(mocks.started).toHaveLength(2);
    expect(verified()).toEqual([]);
  });

  it('is a commit of the agent also when it merges the local target in', async () => {
    mocks.runs = [worker(() => {
      commitFile(repo, 'main.txt', 'main\n');
      git(workspace, 'merge', '-q', '--no-edit', 'main');
    }), breaks];
    expect(await verifyStaysLocal(ISSUE, workspace, supervised)).toMatchObject(FAILED);
    expect(mocks.started).toHaveLength(2);
    expect(verified()).toEqual([]);
  });

  it('leaves a pass alone that is still owed its review: the same commit runs no gate twice', async () => {
    mocks.runs = [worker(() => {})];
    await supervised();
    expect(await verifyStaysLocal(ISSUE, workspace, supervised)).toMatchObject({ outcome: 'passed' });
    expect(mocks.started).toHaveLength(1);
    expect(verified()).toEqual(mocks.started);
  });
});
