/**
 * PAN-7465: what a whole close-out asks GitHub, counted where a request leaves: at `fetch` and at `gh`. Real git (a bare
 * remote, a clone, the issue's worktree) and the real patrol, gate, teardown and write; GitHub itself is made up.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../helpers/overdeck-test-db.js';
import { gh, graphql, newHub, type Hub } from './close-out-world.js';

const execFileAsync = promisify(execFile);
const state = vi.hoisted(() => ({ hubs: new Map<string, Hub>(), path: '', order: [] as string[] }));
const hubOf = (number: number | string): Hub => state.hubs.get(String(number))!;
/** Which issue a request is about: its number, or its name in a branch or a text. */
const numberIn = (text: string): string => [...state.hubs.keys()].find((number) => new RegExp(`(?:"number":|web-|/issues/|issue (?:view|close|edit) )${number}\\b`, 'i').test(text)) ?? [...state.hubs.keys()][0]!;

vi.mock('../../src/lib/projects.js', async (importOriginal) => {
  const project = () => ({ name: 'web', path: state.path, issue_prefix: 'WEB', github_repo: 'acme/web' });
  return {
    ...(await importOriginal<object>()), getIssuePrefix: () => 'WEB', getProjectSync: () => project(), findProjectByPath: () => null, listProjectsSync: () => [{ key: 'web', config: project() }],
    resolveProjectFromIssueSync: () => ({ projectKey: 'web', projectName: 'web', projectPath: state.path }),
  };
});
vi.mock('../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), resolveTrackerType: () => 'github', resolveGitHubPullRequestRepo: () => ({ owner: 'acme', repo: 'web' }),
  resolveGitHubIssue: (id: string) => ({ isGitHub: true, owner: 'acme', repo: 'web', number: Number(id.split('-')[1]) }),
}));
vi.mock('../../src/lib/github-quota/run-gh.js', () => ({ runGh: async (args: string[]) => { const line = args.join(' '); state.order.push(`${numberIn(line)} gh ${args.slice(0, 2).join(' ')}`); return { stdout: gh(hubOf(numberIn(line)), args) }; } }));
vi.mock('../../src/lib/github-quota/user-token.js', () => ({ getGhUserToken: async () => 'token', forgetGhUserToken: () => {} }));
vi.mock('../../src/lib/github-app-installations.js', async (importOriginal) => ({ ...(await importOriginal<object>()), appCoversRepo: async () => false }));
vi.mock('../../src/lib/tmux.js', async (importOriginal) => {
  const { Effect } = await import('effect');
  return { ...(await importOriginal<object>()), listSessionNames: () => Effect.succeed([]), sessionExists: () => Effect.succeed(false) };
});
vi.mock('../../src/lib/process-cwd.js', () => ({ pidsWithCwdUnder: async () => [] }));
vi.mock('../../src/lib/checkpoint/checkpoint-manager.js', () => ({ pruneCheckpointRefsForAgents: async () => 0 }));
vi.mock('../../src/lib/terminal-backends/launch.js', async (importOriginal) => ({ ...(await importOriginal<object>()), closeIssuePanes: async () => [] }));
vi.mock('../../src/lib/workspace-manager/docker.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), teardownWorkspaceDockerByName: async () => ({ networkRemoved: true }), stopWorkspaceDocker: async () => ({ steps: [] as string[] }), getContainersReferencingWorkspacePath: async () => [],
}));
vi.mock('../../src/lib/cloister/advisory-followup-patrol.js', () => ({ flushAdvisoryFollowupsBeforeReap: async () => {} }));
vi.mock('../../src/lib/lifecycle/dod-deploy-probe.js', async (importOriginal) => ({ ...(await importOriginal<object>()), readHealthWithRetry: async () => ({ repoRoot: '/somewhere/else', buildCommit: 'a'.repeat(40) }) }));
vi.mock('../../src/lib/lifecycle/handoff-successors.js', () => ({ archiveIssueHandoffSuccessors: async () => ({ steps: [], archived: [] }) }));
vi.mock('../../src/lib/telemetry/pipeline.js', () => ({ capturePipelineStage: () => {}, resolvePipelineTelemetryContext: async () => null }));

const { Effect } = await import('effect');
const { closeOut } = await import('../../src/lib/lifecycle/index.js');
const { productionAutoCloseOutDeps } = await import('../../src/lib/cloister/auto-close-out-deps.js');
const { autoCloseOutVerifiedIssues, resetAutoCloseOutForTests } = await import('../../src/lib/cloister/auto-close-out-patrol.js') as typeof import('../../src/lib/cloister/auto-close-out-patrol.js') & { resetAutoCloseOutForTests?: () => void };

let root: string;
let odb: OverdeckTestDb;
const git = async (cwd: string, ...args: string[]) => (await execFileAsync('git', args, { cwd, encoding: 'utf8' })).stdout.trim();
const worktree = (number: number) => join(state.path, 'workspaces', `feature-web-${number}`);

/** An issue whose pull request was squashed into main. */
async function addIssue(number: number): Promise<Hub> {
  const branch = `feature/web-${number}`;
  mkdirSync(dirname(worktree(number)), { recursive: true });
  await git(state.path, 'worktree', 'add', '-q', '-b', branch, worktree(number), 'origin/main');
  writeFileSync(join(worktree(number), `change-${number}.txt`), 'change');
  await git(worktree(number), 'add', '.');
  await git(worktree(number), 'commit', '-q', '-m', 'change');
  await git(worktree(number), 'push', '-q', 'origin', branch);
  const head = await git(worktree(number), 'rev-parse', 'HEAD');
  await git(state.path, 'merge', '-q', '--squash', branch);
  await git(state.path, 'commit', '-q', '-m', `change ${number} (#${number + 100})`);
  await git(state.path, 'push', '-q', 'origin', 'HEAD:main');
  const mergeCommit = await git(state.path, 'rev-parse', 'HEAD');
  const hub = newHub({ runs: { [mergeCommit]: [{ name: 'test', conclusion: 'SUCCESS' }] }, branches: { [branch]: head } });
  Object.assign(hub.prs[0]!, { number: number + 100, branch, head, mergeCommit, body: `Closes #${number}` });
  state.hubs.set(String(number), hub);
  return hub;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'close-out-calls-'));
  odb = setupOverdeckTestDb();
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' })) vi.stubEnv(name, value);
  state.hubs.clear();
  state.order = [];
  state.path = join(root, 'web');
  mkdirSync(join(root, 'web.git'));
  await git(join(root, 'web.git'), 'init', '--bare', '-q', '-b', 'main');
  await git(root, 'clone', '-q', join(root, 'web.git'), 'web');
  writeFileSync(join(state.path, 'README.md'), 'web');
  writeFileSync(join(state.path, '.gitignore'), 'workspaces/\n');
  await git(state.path, 'add', '.');
  await git(state.path, 'commit', '-q', '-m', 'seed');
  await git(state.path, 'push', '-q', 'origin', 'HEAD:main');
  await git(state.path, 'fetch', '-q');
  vi.stubGlobal('fetch', async (url: string | URL, init: RequestInit) => {
    if (!String(url).endsWith('/graphql')) throw new Error(`nobody answers ${String(url)}`);
    const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, unknown> };
    const number = numberIn(JSON.stringify(variables).replace(/"I-\d+"/, '') + (state.order.at(-1) && query.startsWith('mutation') ? `web-${state.order.at(-1)!.split(' ')[0]}` : ''));
    state.order.push(`${number} ${/^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'query'}`);
    return new Response(JSON.stringify(graphql(hubOf(number), query, variables)));
  });
}, 60_000);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  teardownOverdeckTestDb(odb);
  rmSync(root, { recursive: true, force: true });
});

const context = (number: number) => ({ issueId: `WEB-${number}`, projectPath: state.path, projectName: 'web', github: { owner: 'acme', repo: 'web', number }, auto: true });
const close = (number: number) => Effect.runPromise(closeOut(context(number), { dodAcceptedBy: 'deacon-lite:auto-close-out' }));
const names = () => state.order.map((entry) => entry.replace(/^\d+ /, ''));

describe('the requests of a close-out (PAN-7465)', () => {
  it('are three for a merged issue with a green main: read, look, write', async () => {
    const hub = await addIssue(7);
    const result = await close(7);
    expect(result.steps.filter((step) => !step.success && !step.skipped)).toEqual([]);
    expect(names()).toEqual(['CloseOut', 'LastLook', 'CloseOut']);
    expect(hub.issue).toMatchObject({ state: 'CLOSED', labels: ['performance', 'closed-out'] });
    expect(hub.issue.comments).toHaveLength(1);
    expect(hub.issue.comments[0]).toContain('| 4 |');
    expect(existsSync(worktree(7))).toBe(false);
  }, 60_000);
});
