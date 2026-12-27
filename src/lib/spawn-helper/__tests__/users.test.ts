/** PAN-7253: which commands of the shared wrappers start in the spawn helper, and which never do. Real processes. */
import { execFileSync } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { readClaudeCodeVersion } from '../../claude-code/version.js';
import { fetchBaseBranch, isAncestor } from '../../cloister/factory-release-git.js';
import { scanStubUi } from '../../cloister/lint-stub-ui.js';
import { syncWorkspaceToPrHead } from '../../cloister/workspace-pr-head-sync.js';
import { createDiskMeasurer } from '../../disk-breakdown/measure.js';
import { snapshotWorkspaceHeads } from '../../git-utils.js';
import { listAttributedCommits } from '../../git/attributed-commits.js';
import { excludeTarget } from '../../git/worktree-exclude.js';
import { isGhRead, runGh } from '../../github-quota/run-gh.js';
import { resetHostToolsForTests, setHostToolFinderForTests } from '../../host-tools.js';
import { readProcessTable } from '../../overdeck/conversation-runtime.js';
import { resolveRepositoryDefaultBranch } from '../../pipeline-membership-gather.js';
import { readSageoxChangedPaths } from '../../sageox/merge-guard.js';
import { createGitHubTicketSource } from '../../tickets/ticket-github-source.js';
import { readRemoteBranches } from '../../tickets/ticket-remote-branches.js';
import { findManagedServerPidAsync } from '../../tmux-server-pid.js';
import { trustedGitDir } from '../../work/branch-push.js';
import { listComposeContainers, stopContainer } from '../../workspace/stack-reclaim-docker.js';
import { probeContainerUsage } from '../../workspace/stack-usage-probe.js';
import { HELPER_START_CHANNEL, startSpawnHelper, stopSpawnHelper } from '../client.js';

let dir: string;
let repo: string;
let asked: string[];
let direct: string[];
const onAsked = (message: unknown): void => {
  const { args } = message as { args: string[] };
  asked.push(subcommand(args));
};
const onDirect = (message: unknown): void => {
  const child = (message as { process: { spawnargs: string[] } }).process;
  queueMicrotask(() => direct.push(subcommand(child.spawnargs.slice(1))));
};
const subcommand = (args: string[]): string => (args[0] === '-C' ? args[2] : args[0]) ?? '';
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7253-users-')));
  repo = join(dir, 'repo');
  const origin = join(dir, 'origin.git');
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(repo, 'push', '-q', 'origin', 'main');
  asked = [];
  direct = [];
  startSpawnHelper();
  subscribe(HELPER_START_CHANNEL, onAsked);
  subscribe('child_process', onDirect);
});
afterEach(() => {
  unsubscribe('child_process', onDirect);
  unsubscribe(HELPER_START_CHANNEL, onAsked);
  stopSpawnHelper();
  resetHostToolsForTests();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it('a workspace that follows its PR head: the reads yes, the fetch and the merge no', async () => {
  git(repo, 'push', '-q', 'origin', 'main:feature/x');
  git(repo, 'checkout', '-q', '-b', 'feature/x', 'origin/main');
  const other = join(dir, 'other');
  git(dir, 'clone', '-q', '-b', 'feature/x', join(dir, 'origin.git'), other);
  git(other, 'commit', '-q', '--allow-empty', '-m', 'two');
  git(other, 'push', '-q', 'origin', 'feature/x');

  await expect(syncWorkspaceToPrHead(repo, 'feature/x', 'main')).resolves.toMatchObject({ kind: 'moved', mode: 'fast-forward' });

  expect(git(repo, 'rev-parse', 'HEAD')).toBe(git(other, 'rev-parse', 'HEAD'));
  expect(asked).toEqual(['branch', 'rev-parse', 'rev-parse', 'merge-base', 'merge-base', 'status']);
  expect(direct.filter((name) => name === 'fetch' || name === 'merge')).toEqual(['fetch', 'merge']);
});

it('the git dir of a worktree, the default branch and the SageOx diff', async () => {
  const tree = join(dir, 'tree');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature/y', tree);
  await expect(trustedGitDir(tree, repo)).resolves.toBe(join(repo, '.git', 'worktrees', 'tree'));
  await expect(trustedGitDir(dir, repo)).rejects.toThrow(/not a worktree/);
  await expect(resolveRepositoryDefaultBranch(repo, 'main')).resolves.toBe('main');

  mkdirSync(join(tree, '.sageox'));
  writeFileSync(join(tree, '.sageox', 'config.json'), '{}');
  git(tree, 'add', '.');
  git(tree, 'commit', '-q', '-m', 'link');
  direct = [];
  await expect(readSageoxChangedPaths(tree, 'main', git(tree, 'rev-parse', 'HEAD'), null, process.env)).resolves.toEqual(['.sageox/config.json']);

  expect(asked).toEqual(['rev-parse', 'rev-parse', 'rev-parse', 'cat-file', 'diff']);
});

it('the size of the disk', async () => {
  await expect(createDiskMeasurer().readFilesystem(dir)).resolves.toMatchObject({ path: dir, totalBytes: expect.any(Number) });
  expect([asked, direct]).toEqual([['-P'], []]);
});

it('Docker: a listing and the details of a container yes, a stop no', async () => {
  const docker = join(dir, 'docker');
  writeFileSync(docker, '#!/bin/sh\nexit 0\n');
  chmodSync(docker, 0o755);
  setHostToolFinderForTests(() => docker);
  await expect(listComposeContainers({ all: false })).resolves.toEqual([]);
  await expect(probeContainerUsage(['some-container'])).resolves.toEqual(new Map([['some-container', 'unknown']]));
  await stopContainer('some-container');
  expect([asked, direct]).toEqual([['ps', 'inspect'], ['stop']]);
});

it('the reads of a ticket search, of a conversation and of a review (PAN-7380)', async () => {
  const page = 'src/dashboard/frontend/src/components/PageView.tsx';
  mkdirSync(dirname(join(repo, page)), { recursive: true });
  writeFileSync(join(repo, page), 'export const page = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'page', '-m', 'Overdeck-Conversation: conv-1');
  const program = join(dir, 'claude');
  writeFileSync(program, '#!/bin/sh\necho "2.1.284 (Claude Code)"\n');
  chmodSync(program, 0o755);

  await expect(readRemoteBranches(repo, 10_000)).resolves.toEqual(['main']);
  await expect(readClaudeCodeVersion(program)).resolves.toBe('2.1.284');
  await expect(excludeTarget(repo)).resolves.toMatchObject({ scope: 'common' });
  await expect(listAttributedCommits({ repoPath: repo, key: 'Overdeck-Conversation', value: 'conv-1' }))
    .resolves.toMatchObject([{ subject: 'page', files: [{ path: page, status: 'A', additions: 1 }] }]);
  await scanStubUi(repo, 'origin/main');
  expect(direct).toEqual([]);
  expect(asked).toEqual(['remote', 'rev-parse', 'ls-remote', '--version', 'rev-parse', 'rev-parse', '-c', '-c', '-c', 'diff', '--literal-pathspecs']);
});

it.each([['with', true], ['without', false]])('what the stop of a conversation looks up, and the head of a workspace, %s a helper (PAN-7490)', async (_name, helper) => {
  if (!helper) stopSpawnHelper();
  const systemctl = process.platform === 'linux' ? ['--user'] : [];

  // Each stop reads its own table: an old one could name a process id that another program has by then.
  const [rows] = await Promise.all([readProcessTable(), readProcessTable()]);
  expect(rows.find((row) => row.pid === process.pid)?.ppid).toBe(process.ppid);
  await findManagedServerPidAsync(rows);
  await expect(snapshotWorkspaceHeads('PAN-1', repo, async () => process.env)).resolves.toBe(git(repo, 'rev-parse', 'HEAD'));

  const looked = ['-eo', '-eo', ...systemctl, 'rev-parse'];
  expect([asked, direct]).toEqual(helper ? [looked, []] : [[], looked]);
});

it('the release history: the ancestry yes, the fetch no', async () => {
  const head = git(repo, 'rev-parse', 'HEAD');
  direct = [];
  await expect(isAncestor(repo, head, 'origin/main')).resolves.toBe(true);
  expect([asked, direct]).toEqual([['merge-base'], []]);
  await expect(fetchBaseBranch(repo, 'main')).resolves.toBe(true);
  // The network door looks up the remote's host (PAN-7396): two local reads.
  expect(asked).toEqual(['merge-base', 'remote', 'rev-parse']);
  expect(direct).toContain('fetch');
});

it('both GitHub queries of a ticket search count as reads', async () => {
  const seen: string[][] = [];
  const source = createGitHubTicketSource({ projectKey: 'p', repoKey: 'r', repository: 'o/r', repoPath: repo }, {
    runGh: (async (args: string[]) => {
      seen.push(args);
      return { stdout: JSON.stringify({ data: { search: { issueCount: 0, nodes: [] }, repository: {} } }) };
    }) as typeof runGh,
  });
  await source.candidatePullRequests('PAN-1', { timeoutMs: 1_000 });
  await source.pullRequestsForBranches(['feature/pan-1'], { timeoutMs: 1_000 });
  expect(seen).toHaveLength(2);
  expect(seen.map((args) => isGhRead(args))).toEqual([true, true]);
});
