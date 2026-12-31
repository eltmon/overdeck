/**
 * PAN-8202: every early route of `pan start` (`--fresh`, `--force`, `--plan skip|inline`, a resumed
 * run, `--remote`, `--machine`) answers a dry run without changing anything.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Ora } from 'ora';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { git, previewProject, type PreviewProject } from './preview-project.js';

const mocks = vi.hoisted(() => {
  const spinner = { text: '', start: vi.fn(), succeed: vi.fn(), fail: vi.fn(), warn: vi.fn(), info: vi.fn() };
  spinner.start.mockReturnValue(spinner);
  return {
    spinner,
    alive: { value: false },
    changes: { spawnAgent: vi.fn(), stopAgent: vi.fn(), wipeAgentStateDirs: vi.fn(), clearAgentPaused: vi.fn(), clearAgentTroubled: vi.fn() },
    synthesize: vi.fn(),
    /** `pan workspace create`, the one command a start runs to prepare its workspace. */
    createWorkspace: vi.fn<(command: string) => Promise<{ stdout: string; stderr: string }>>(),
  };
});
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const run = promisify(actual.exec);
  const exec = Object.assign((...args: Parameters<typeof actual.exec>) => actual.exec(...args), {
    [promisify.custom]: (command: string, options: object) =>
      (command.startsWith('pan workspace create') ? mocks.createWorkspace(command) : run(command, options)),
  });
  return { ...actual, exec };
});
vi.mock('ora', () => ({ default: () => mocks.spinner }));
vi.mock('../../../lib/agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/agents.js')>()),
  ...mocks.changes,
}));
vi.mock('../../../lib/agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/agents/liveness.js')>()),
  isAlive: async () => (mocks.alive.value ? { alive: true } : { alive: false, reason: 'session-missing' }),
}));
vi.mock('../../../lib/xbrief/auto-synthesize.js', () => ({ writeAutoStartXBrief: mocks.synthesize }));
vi.mock('../../../lib/cloister/auto-merge-eligibility.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/cloister/auto-merge-eligibility.js')>()),
  defaultGetIssueLabels: async () => [],
}));

import type { IssueOptions } from '../start-options.js';
import { startOnMachine, type StartMachineDeps } from '../start-machine.js';
import { startRemoteWorkAgent, type StartRemoteDeps } from '../start-remote.js';
import { checkUnpushedCommits } from '../delegation-push-check.js';

let p: PreviewProject;
let printed: string[];
const fetchMock = vi.fn();

async function preview(options: Record<string, unknown> = {}): Promise<string> {
  const { issueCommand } = await import('../start.js');
  await issueCommand('LOC-7', { model: '', local: true, dryRun: true, ...options } as never)
    .catch((error: Error) => { printed.push(error.message); });
  return [...mocks.spinner.info.mock.calls, ...mocks.spinner.fail.mock.calls].map(([line]) => String(line)).concat(printed).join('\n');
}

/** Nothing on disk moved, and no function that stops, wipes, clears, spawns or drafts was called. */
function expectUnchanged(before: unknown): void {
  expect(p.everything()).toEqual(before);
  for (const change of [...Object.values(mocks.changes), mocks.synthesize, mocks.createWorkspace]) expect(change).not.toHaveBeenCalled();
  const writes = fetchMock.mock.calls.filter(([, init]) => ((init as RequestInit | undefined)?.method ?? 'GET') !== 'GET');
  expect(writes).toEqual([]);
}

function workspaceWithDraft(): void {
  p.plan();
  git(p.project, 'worktree', 'add', '-q', '-b', 'feature/loc-7', p.workspace);
  mkdirSync(join(p.workspace, '.pan', 'drafts'), { recursive: true });
  writeFileSync(join(p.workspace, '.pan', 'drafts', 'loc-7.md'), 'my draft\n');
}

beforeEach(() => {
  p = previewProject();
  printed = [];
  vi.clearAllMocks();
  mocks.spinner.start.mockReturnValue(mocks.spinner);
  mocks.alive.value = false;
  vi.resetModules(); // the path of projects.yaml is read when its module loads
  vi.stubEnv('OVERDECK_HOME', p.home);
  vi.stubEnv('OVERDECK_AGENT_STARTED_BY', '');
  fetchMock.mockRejectedValue(new Error('no network in this test'));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`__exit__:${code}`); }) as never);
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { printed.push(args.join(' ')); });
  }
  vi.spyOn(process.stderr, 'write').mockImplementation(((text: string) => { printed.push(String(text)); return true; }) as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  process.exitCode = undefined;
  p.remove();
});

describe('pan start --dry-run on an existing session (ac1)', () => {
  it('leaves a live session alive with --fresh, and says what --fresh would do', async () => {
    workspaceWithDraft();
    p.agent({ status: 'running' });
    mocks.alive.value = true;
    const before = p.everything();
    const output = await preview({ fresh: true });
    expect(output).toContain('First:      --fresh would stop the live session and drop the saved session of agent-loc-7');
    expect(output).toContain(`Workspace:  ${p.workspace} (would reuse)`);
    expect(output).not.toContain('__exit__');
    expectUnchanged(before);
  });

  it.each([
    ['paused', { paused: true, pausedReason: 'look first' }, 'clear the pause of agent-loc-7'],
    ['troubled', { troubled: true, consecutiveFailures: 3 }, 'clear the troubled state of agent-loc-7'],
  ])('keeps the %s hold with --force', async (_name, hold, sentence) => {
    workspaceWithDraft();
    p.agent({ status: 'stopped', ...hold });
    const before = p.everything();
    const output = await preview({ force: true });
    expect(output).toContain(`First:      --force would ${sentence}`);
    expect(output).not.toContain('__exit__');
    expectUnchanged(before);
  });

  it('refuses a paused agent without --force, as the start does', async () => {
    workspaceWithDraft();
    p.agent({ status: 'stopped', paused: true });
    const before = p.everything();
    const output = await preview();
    expect(output).toContain('Agent agent-loc-7 is paused and will not be started.');
    expect(output).toContain('__exit__:1');
    expectUnchanged(before);
  });

  it('only reports a session that already runs', async () => {
    workspaceWithDraft();
    p.agent({ status: 'running' });
    mocks.alive.value = true;
    const before = p.everything();
    expect(await preview()).toContain('Work agent for LOC-7 is already running.');
    expectUnchanged(before);
  });
});

describe('pan start --dry-run on the other local routes', () => {
  it.each([
    ['skip', 'with a minimal plan made from the issue text'],
    ['inline', 'on the small path (--plan inline)'],
    ['interactive', 'Would start interactive planning session'],
  ])('writes no draft and starts no planner for --plan %s', async (plan, sentence) => {
    const before = p.everything();
    const output = await preview({ plan });
    expect(output).toContain(sentence);
    expect(output).toContain(`Workspace:  ${p.workspace} (would create)`);
    expectUnchanged(before);
  });

  it('plans here first with --remote, and says why the remote part could not follow', async () => {
    const before = p.everything();
    const output = await preview({ remote: true, local: false });
    expect(output).toContain('Would start auto planning session for LOC-7');
    expect(output).toMatch(/Then: {7}the work agent could not start remotely: .*push_policy/);
    expectUnchanged(before);
  });

  it('refuses --remote together with --local', async () => {
    const before = p.everything();
    const output = await preview({ remote: true });
    expect(output).toContain('Cannot specify both --remote and --local');
    expect(output).toContain('__exit__:1');
    expectUnchanged(before);
  });

  it('explains why a project that stays on this computer cannot start with --remote', async () => {
    p.plan();
    const before = p.everything();
    const output = await preview({ remote: true, local: false });
    expect(output).toContain('__exit__:1');
    expect(output).toMatch(/push_policy/);
    expectUnchanged(before);
  });
});

describe('pan start without --dry-run (ac2)', () => {
  it('prepares the workspace that the preview named, once, and spawns once', async () => {
    p.plan();
    mocks.createWorkspace.mockImplementation(async () => {
      git(p.project, 'worktree', 'add', '-q', '-b', 'feature/loc-7', p.workspace, 'main');
      return { stdout: '', stderr: '' };
    });
    mocks.changes.spawnAgent.mockResolvedValue({ id: 'agent-loc-7', role: 'work', model: 'm', workspace: p.workspace, kickoffDelivered: true });
    expect(await preview()).toContain(`Workspace:  ${p.workspace} (would create)`);
    expect(mocks.createWorkspace).not.toHaveBeenCalled();

    expect(await preview({ dryRun: false })).not.toContain('__exit__');
    expect(mocks.createWorkspace.mock.calls).toEqual([['pan workspace create LOC-7 --local']]);
    expect(mocks.changes.spawnAgent).toHaveBeenCalledTimes(1);
    expect(mocks.changes.spawnAgent).toHaveBeenCalledWith(expect.objectContaining({ issueId: 'LOC-7', workspace: p.workspace }));
  });
});

describe('pan start --remote --dry-run', () => {
  function remote(overrides: Partial<StartRemoteDeps> = {}) {
    const deps = {
      loadConfig: () => ({ remote: {} }),
      findLegacyWorkspace: () => null,
      hasLocalWorktree: () => true,
      pushBranch: vi.fn(async () => ({ pushed: true })),
      branchOnOrigin: vi.fn(async () => false),
      dashboardBase: () => 'http://localhost:3011',
      post: vi.fn(async () => ({ status: 500, json: null })),
      markInProgress: vi.fn(async () => undefined),
      exit: async (code: number): Promise<never> => { throw new Error(`__exit__:${code}`); },
      log: (line: string) => { printed.push(line); },
      ...overrides,
    } satisfies StartRemoteDeps;
    const beforeStart = vi.fn(async () => undefined);
    const run = () => startRemoteWorkAgent('PAN-1', { model: '', dryRun: true }, mocks.spinner as unknown as Ora, { projectRoot: '/p', beforeStart }, deps);
    return { deps, beforeStart, run };
  }

  it('names the push of a local branch, and pushes, clears and provisions nothing', async () => {
    const { deps, beforeStart, run } = remote();
    await run();
    expect(printed.join('\n')).toContain('feature/pan-1 (would first push it from /p/workspaces/feature-pan-1)');
    for (const change of [deps.pushBranch, deps.post, deps.markInProgress, beforeStart]) expect(change).not.toHaveBeenCalled();
  });

  it('refuses a branch that is neither here nor on origin', async () => {
    const { deps, run } = remote({ hasLocalWorktree: () => false });
    await expect(run()).rejects.toThrow('__exit__:1');
    expect(mocks.spinner.fail).toHaveBeenCalledWith(expect.stringContaining('feature/pan-1 is not on origin'));
    expect(deps.post).not.toHaveBeenCalled();
  });
});

describe('pan start --machine --dry-run', () => {
  const placement = { ok: true, environmentId: 'env-desk', label: 'desk', self: false, reason: 'Auto → desk (2 agents)', rejections: [] };
  function machine() {
    const calls: string[] = [];
    const pushed = vi.fn();
    const deps: StartMachineDeps = {
      call: async (path) => {
        calls.push(path);
        if (path === '/api/fleet/placement') return { status: 200, json: placement };
        if (path === '/api/machines') return { status: 200, json: { links: [{ environmentId: 'env-desk', label: 'desk' }] } };
        return { status: 200, json: {} };
      },
      senderId: () => 'operator',
      issueOrigin: async () => null,
      // The real check on a branch with two unpushed commits; `git push` is the one call that writes.
      pushCheck: (cwd, options) => checkUnpushedCommits(cwd, options, async (args) => {
        if (args[0] === 'push') pushed();
        return { stdout: args[0] === 'rev-list' ? '2\n' : 'feature/pan-1\n' };
      }),
      workspaceOf: async () => '/p/workspaces/feature-pan-1',
      stdout: (text) => { printed.push(text); },
      stderr: (text) => { printed.push(text); },
      exit: async (code) => { printed.push(`__exit__:${code}`); },
    };
    const run = (options: Partial<IssueOptions>) => startOnMachine('PAN-1', { model: '', dryRun: true, ...options }, deps);
    return { calls, pushed, run };
  }

  it.each([['desk', '/api/machines'], ['auto', '/api/fleet/placement']])('--machine %s names the machine and the push, and starts nothing there', async (name, lookup) => {
    const { calls, pushed, run } = machine();
    expect(await run({ machine: name, pushFirst: true })).toBe(true);
    const output = printed.join('\n');
    expect(output).toContain('Would start PAN-1 on desk. Dry run: nothing was changed.');
    expect(output).toContain('Would first push 2 commits on feature/pan-1.');
    expect(calls).toEqual([lookup]);
    expect(pushed).not.toHaveBeenCalled();
  });

  it('refuses unpushed commits, as the start does', async () => {
    const { calls, run } = machine();
    await run({ machine: 'desk' });
    expect(printed.join('\n')).toContain('2 commits on feature/pan-1 are not pushed');
    expect(printed).toContain('__exit__:1');
    expect(calls).toEqual(['/api/machines']);
  });
});
