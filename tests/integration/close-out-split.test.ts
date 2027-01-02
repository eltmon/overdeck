/**
 * PAN-8020: the close-out of WEB-12, whose ticket is in `acme/private` and whose merged pull request is in `acme/web`.
 * Both repositories have an issue 12. Real registry, real git, the real gate and write; the two GitHub repositories are
 * made up, and every request says which one it was for.
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GhPick } from '../../src/lib/github-quota/gh-pick.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';
import { gh, newHub, type Hub } from './close-out-world.js';

const execFileAsync = promisify(execFile);
const state = vi.hoisted(() => ({ hubs: new Map<string, Hub>(), asked: [] as Array<{ repository: string; line: string }> }));
const [CODE, TICKETS] = ['acme/web', 'acme/private'];

/** Where `gh` sends it. Without a repository it is the one of the folder, which is the code. */
function repositoryIn(args: string[]): string {
  const after = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  return (after('--repo') ?? /repos\/([\w.-]+\/[\w.-]+)/.exec(args.join(' '))?.[1] ?? (field('repo') ? `${field('owner')}/${field('repo')}` : 'acme/web')).toLowerCase();
}

vi.mock('../../src/lib/github-quota/run-gh.js', () => ({ runGh: async (args: string[], options?: { pick?: GhPick }) => {
  const repository = repositoryIn(args);
  state.asked.push({ repository, line: args.join(' ') });
  return { stdout: gh(state.hubs.get(repository)!, args, options?.pick) };
} }));
vi.mock('../../src/lib/github-app-installations.js', async (original) => ({ ...(await original<object>()), appCoversRepo: async () => false }));
vi.mock('../../src/lib/tmux.js', async (original) => {
  const { Effect } = await import('effect');
  return { ...(await original<object>()), listSessionNames: () => Effect.succeed([]), sessionExists: () => Effect.succeed(false) };
});
vi.mock('../../src/lib/process-cwd.js', () => ({ pidsWithCwdUnder: async () => [] }));
vi.mock('../../src/lib/checkpoint/checkpoint-manager.js', () => ({ pruneCheckpointRefsForAgents: async () => 0 }));
vi.mock('../../src/lib/terminal-backends/launch.js', async (original) => ({ ...(await original<object>()), closeIssuePanes: async () => [] }));
vi.mock('../../src/lib/terminal-backends/inventory.js', async (original) => ({ ...(await original<object>()), listLiveAgentIds: async () => new Set(), listLiveAgentPanes: async () => [] }));
vi.mock('../../src/lib/workspace-manager/docker.js', async (original) => ({
  ...(await original<object>()), teardownWorkspaceDockerByName: async () => ({ networkRemoved: true }), stopWorkspaceDocker: async () => ({ steps: [] as string[] }), getContainersReferencingWorkspacePath: async () => [],
}));
vi.mock('../../src/lib/lifecycle/dod-deploy-probe.js', async (original) => ({ ...(await original<object>()), readHealthWithRetry: async () => ({ repoRoot: '/somewhere/else', buildCommit: 'a'.repeat(40) }) }));
vi.mock('../../src/lib/lifecycle/handoff-successors.js', () => ({ unfinishedHandoffSuccessors: async () => [], archiveIssueHandoffSuccessors: async () => ({ steps: [], archived: [] }) }));
vi.mock('../../src/lib/telemetry/pipeline.js', () => ({ capturePipelineStage: () => {}, resolvePipelineTelemetryContext: async () => null }));

const { Effect } = await import('effect');
const { closeOut } = await import('../../src/lib/lifecycle/index.js');
const { readCloseOutHolds } = await import('../../src/lib/lifecycle/close-out-holds.js');
const { oneQuestionAnswers } = await import('../../src/lib/lifecycle/close-out-gate.js');
const { productionAutoCloseOutDeps } = await import('../../src/lib/cloister/auto-close-out-deps.js');
const { clearIssuePrTabCacheForTests } = await import('../../src/dashboard/server/services/pr-tab-cache.js');
const { flushLedgerWrites } = await import('../../src/lib/github-quota/ledger.js');
const { PROJECTS_CONFIG_FILE, saveProjectsConfig } = await import('../../src/lib/projects.js');
const { noteStrikeMergedByPerson } = await import('../../src/lib/cloister/strike-person-merges.js');

let root: string;
let odb: OverdeckTestDb;
let code: Hub;
let tickets: Hub;
const git = async (cwd: string, ...args: string[]) => (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
const context = () => ({ issueId: 'WEB-12', projectPath: join(root, 'web'), projectName: 'web', github: { owner: 'acme', repo: 'private', number: 12 }, auto: true });
const linesOf = (repository: string) => state.asked.filter((one) => one.repository === repository).map(({ line }) => line);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'close-out-split-'));
  odb = setupOverdeckTestDb();
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  vi.stubGlobal('fetch', async (url: string | URL) => { throw new Error(`nobody answers ${String(url)}`); });
  clearIssuePrTabCacheForTests();
  state.asked = [];
  const path = join(root, 'web');
  mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
  saveProjectsConfig({ projects: { web: { name: 'web', path, issue_prefix: 'WEB', github_repo: CODE, issues_repo: TICKETS } } });

  mkdirSync(join(root, 'web.git'));
  await git(join(root, 'web.git'), 'init', '--bare', '-q', '-b', 'main');
  await git(root, 'clone', '-q', join(root, 'web.git'), 'web');
  await git(path, 'commit', '-q', '--allow-empty', '-m', 'seed');
  await git(path, 'push', '-q', 'origin', 'HEAD:main');
  // A person's own checkout: Overdeck made no workspace for the ticket.
  await git(path, 'checkout', '-q', '-b', 'feature/web-12');
  writeFileSync(join(path, 'change.txt'), 'change');
  await git(path, 'add', '.');
  await git(path, 'commit', '-q', '-m', 'change');
  await git(path, 'push', '-q', 'origin', 'feature/web-12');
  const head = await git(path, 'rev-parse', 'HEAD');
  await git(path, 'checkout', '-q', 'main');
  await git(path, 'merge', '-q', '--squash', 'feature/web-12');
  await git(path, 'commit', '-q', '-m', 'change (#44)');
  await git(path, 'push', '-q', 'origin', 'HEAD:main');
  const mergeCommit = await git(path, 'rev-parse', 'HEAD');

  code = newHub({ runs: { [mergeCommit]: [{ name: 'test', conclusion: 'SUCCESS' }] } });
  Object.assign(code.issue, { labels: ['bug'], labeled: [] });
  Object.assign(code.prs[0]!, { number: 44, branch: 'feature/web-12', head, mergeCommit, body: '**Issue:** WEB-12', closes: false });
  tickets = newHub({ prs: [], required: null });
  state.hubs = new Map([[CODE, code], [TICKETS, tickets]]);
}, 60_000);

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await flushLedgerWrites();
  teardownOverdeckTestDb(odb);
  rmSync(PROJECTS_CONFIG_FILE, { force: true });
  rmSync(root, { recursive: true, force: true });
});

describe('the close-out of a ticket in a repository of its own', () => {
  it('reads the pull request and CI from the code repository, and closes issue 12 of the tickets repository only', async () => {
    expect(oneQuestionAnswers(context())).toBe(false);
    expect(await readCloseOutHolds(context())).toEqual([]);

    const result = await Effect.runPromise(closeOut(context(), { dodAcceptedBy: 'deacon-lite:auto-close-out' }));
    expect(result.steps.filter((step) => !step.success && !step.skipped)).toEqual([]);

    expect(tickets.issue).toMatchObject({ state: 'CLOSED' });
    expect(tickets.issue.labels).toContain('closed-out');
    expect(code.issue).toMatchObject({ state: 'OPEN', labels: ['bug'], comments: [] });
    expect(linesOf(CODE).filter((line) => /^issue |\/issues\//.test(line))).toEqual([]);
    expect(linesOf(TICKETS).filter((line) => /^pr |\/(?:pulls|check-runs|protection|actions)\b/.test(line))).toEqual([]);
    expect(linesOf(CODE).some((line) => line.includes('/check-runs'))).toBe(true);
    // `#44` in the private ticket would link ticket 44.
    expect(tickets.issue.comments.join()).toContain('acme/web#44');
    expect(tickets.issue.comments.join()).not.toMatch(/(?<![\w/])#\d/);
  }, 60_000);

  it('sees an open pull request of the code repository, and does not close the ticket over it', async () => {
    code.prs.push({ number: 45, branch: 'feature/web-12', state: 'OPEN', head: 'f'.repeat(40) });
    expect((await readCloseOutHolds(context())).map(({ text }) => text)).toContain('pull request #45 of the issue is still open');
    const result = await Effect.runPromise(closeOut(context(), { dodAcceptedBy: 'deacon-lite:auto-close-out' }));
    expect(result.success).toBe(false);
    expect(tickets.issue.state).toBe('OPEN');
  }, 60_000);

  describe('that a strike did (PAN-8090)', () => {
    beforeEach(async () => {
      const path = join(root, 'web');
      await git(path, 'push', '-q', 'origin', 'feature/web-12:strike/web-12', ':feature/web-12');
      await git(path, 'branch', '-m', 'feature/web-12', 'strike/web-12');
      Object.assign(code.prs[0]!, { branch: 'strike/web-12', decision: null });
    });

    it.each(['with', 'without'])('finds the merged strike and closes the ticket, %s its branch', async (branch) => {
      // A person merged it with the Merge button, which is their decision (PAN-8472).
      noteStrikeMergedByPerson('WEB-12', { kind: 'strike', byPerson: true }, 44);
      if (branch === 'without') {
        await git(join(root, 'web'), 'push', '-q', 'origin', ':strike/web-12');
        await git(join(root, 'web'), 'branch', '-D', 'strike/web-12');
        await git(join(root, 'web'), 'fetch', '-q', '--prune', 'origin');
      }
      expect(await productionAutoCloseOutDeps().readMerge('WEB-12')).toMatchObject({ mergeCommit: code.prs[0]!.mergeCommit });
      expect(await readCloseOutHolds(context())).toEqual([]);
      const result = await Effect.runPromise(closeOut(context(), { dodAcceptedBy: 'deacon-lite:auto-close-out' }));
      expect(result.steps.filter((step) => !step.success && !step.skipped)).toEqual([]);
      expect(tickets.issue).toMatchObject({ state: 'CLOSED' });
      expect(code.issue).toMatchObject({ state: 'OPEN', labels: ['bug'], comments: [] });
      expect(tickets.issue.comments.join()).not.toMatch(/(?<![\w/])#\d/);
    }, 60_000);

    it('waits for the operator when nobody reviewed it and no person merged it with the button (PAN-8472)', async () => {
      const result = await Effect.runPromise(closeOut(context(), { dodAcceptedBy: 'deacon-lite:auto-close-out' }));
      expect(result.steps.filter((step) => !step.success && !step.skipped).map((step) => step.step)).toEqual(['dod:review', 'close-out:dod-gate']);
      expect(tickets.issue.state).toBe('OPEN');
    }, 60_000);

    it('waits when the pull request says that it is a part', async () => {
      code.prs[0]!.body = '**Issue:** WEB-12\n\nPart of WEB-12.';
      expect((await readCloseOutHolds(context())).map(({ kind }) => kind)).toEqual(['partial']);
    }, 60_000);
  });

  it('holds a ticket whose pull request names only the number', async () => {
    code.prs[0]!.body = '**Issue:** #12';
    expect((await readCloseOutHolds(context())).map(({ kind }) => kind)).toEqual(['partial']);
  }, 60_000);
});
