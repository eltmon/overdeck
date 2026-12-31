/**
 * Tests for performProjectCreate / finishProjectSetup (PAN-3836 WI-1.4/1.5).
 *
 * The injection points here are the ones that actually hurt in production: a
 * clone that fails over a directory the operator already had, a cancel that
 * races the child's own exit, and — the reason finishProjectSetup exists — a
 * registration that lands and *then* fails, which used to strand a project that
 * ordinary create could never retry and nothing else could repair.
 *
 * Real temp directories throughout, because directory *identity* is the thing
 * under test and a mocked fs cannot prove an inode check works.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { TEST_HOME, spawnMock, execFileMock, workspaceMocks, contextLayerMocks, ciWarningMock } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join: j } = require('node:path') as typeof import('node:path');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir: t } = require('node:os') as typeof import('node:os');
  return {
    TEST_HOME: j(t(), `proj-perform-test-${process.pid}`),
    spawnMock: vi.fn(),
    execFileMock: vi.fn(),
    workspaceMocks: {
      resolveWorkspaceCreateIntent: vi.fn(),
      performWorkspaceCreate: vi.fn(),
      getMainWorkspace: vi.fn(),
    },
    contextLayerMocks: { ensureProjectLayer: vi.fn() },
    ciWarningMock: vi.fn(),
  };
});

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: spawnMock, execFile: execFileMock };
});

vi.mock('../../../../src/lib/paths.js', async () => {
  const real = await vi.importActual<typeof import('../../../../src/lib/paths.js')>(
    '../../../../src/lib/paths.js',
  );
  return { ...real, OVERDECK_HOME: TEST_HOME, CONFIG_DIR: TEST_HOME };
});

vi.mock('../../../../src/lib/workspace-manager.js', () => ({
  preTrustDirectory: vi.fn(),
}));

vi.mock('../../../../src/lib/context-layers/index.js', () => ({
  ensureProjectLayer: contextLayerMocks.ensureProjectLayer,
}));

vi.mock('../../../../src/lib/workspaces/resolver.js', () => ({
  getMainWorkspace: workspaceMocks.getMainWorkspace,
}));

vi.mock('../../../../src/lib/workspaces/create.js', () => ({
  resolveWorkspaceCreateIntent: workspaceMocks.resolveWorkspaceCreateIntent,
  performWorkspaceCreate: workspaceMocks.performWorkspaceCreate,
}));

vi.mock('../../../../src/lib/projects/ci-warning.js', () => ({
  collectProjectCiWarnings: ciWarningMock,
}));

import {
  ProjectCreateFailureError,
  resolveProjectCreateIntent,
  __resetRemoteProbeMemoForTests,
} from '../../../../src/lib/projects/create.js';
import {
  performProjectCreate,
  finishProjectSetup,
} from '../../../../src/lib/projects/create-perform.js';
import { readStoredHome } from '../../../../src/lib/issue-home-record.js';
import {
  PROJECTS_CONFIG_FILE,
  invalidateProjectsConfigCache,
  getProjectSync,
} from '../../../../src/lib/projects.js';

/** A stand-in for the `git clone` child process, driven by the test. */
class FakeChild extends EventEmitter {
  stderr = new EventEmitter();
  killed: string[] = [];
  kill(signal: string): boolean {
    this.killed.push(signal);
    return true;
  }
}

function armCloneChild(): FakeChild {
  const child = new FakeChild();
  spawnMock.mockImplementation(() => child);
  return child;
}

/** A resolved clone intent pointing at a real temp destination. */
async function cloneIntentInto(parentDir: string, name = 'widget') {
  execFileMock.mockImplementation((cmd: string, args: string[], opts: unknown, cb: Function) => {
    if (args[0] === 'ls-remote') cb(null, { stdout: 'ref: refs/heads/main\tHEAD\n', stderr: '' });
    else cb(new Error('unexpected command'));
  });
  return resolveProjectCreateIntent({
    mode: 'clone',
    url: `acme/${name}`,
    parentDir,
    homeBoundary: false,
    homeDir: TEST_HOME,
  });
}

beforeEach(() => {
  contextLayerMocks.ensureProjectLayer.mockReset();
  contextLayerMocks.ensureProjectLayer.mockReturnValue(true);
  mkdirSync(TEST_HOME, { recursive: true });
  try {
    rmSync(PROJECTS_CONFIG_FILE);
  } catch {
    /* fine if absent */
  }
  invalidateProjectsConfigCache();
  __resetRemoteProbeMemoForTests();
  spawnMock.mockReset();
  execFileMock.mockReset();
  // finishProjectSetup reads the origin remote; a mock that never calls back would hang it.
  execFileMock.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb?: Function) => {
    cb?.(new Error('no git in this test'));
  });
  workspaceMocks.getMainWorkspace.mockReturnValue(null);
  workspaceMocks.resolveWorkspaceCreateIntent.mockResolvedValue({ findings: [] });
  workspaceMocks.performWorkspaceCreate.mockResolvedValue({ id: 'ws-main', path: '' });
  ciWarningMock.mockReset();
  ciWarningMock.mockResolvedValue([]);
});

afterEach(() => {
  rmSync(TEST_HOME, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('performProjectCreate — cleanup ownership (D-5)', () => {
  it('removes a target this operation created when the clone fails', async () => {
    const parent = join(TEST_HOME, 'p1');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();

    const running = performProjectCreate(intent);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    child.stderr.emit('data', Buffer.from('fatal: Authentication failed\n'));
    child.emit('close', 128);

    await expect(running).rejects.toBeInstanceOf(ProjectCreateFailureError);
    expect(existsSync(intent.path!)).toBe(false);
  });

  it('never removes a target that already existed', async () => {
    const parent = join(TEST_HOME, 'p2');
    const target = join(parent, 'widget');
    mkdirSync(target, { recursive: true });
    // An empty pre-existing directory passes resolve, but it is still the
    // operator's, and a failed clone must not take it with it.
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();

    const running = performProjectCreate(intent);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    child.emit('close', 128);
    await expect(running).rejects.toBeInstanceOf(ProjectCreateFailureError);

    expect(existsSync(target)).toBe(true);
  });

  it('leaves a replaced directory alone even though this operation created one', async () => {
    const parent = join(TEST_HOME, 'p3');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();

    const running = performProjectCreate(intent);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    // Between claim and failure the path became a *different* directory. Removing
    // it would destroy something this operation never owned.
    expect(existsSync(intent.path!)).toBe(true);
    rmSync(intent.path!, { recursive: true, force: true });
    mkdirSync(intent.path!, { recursive: true });
    writeFileSync(join(intent.path!, 'someone-elses.txt'), 'keep me');

    child.emit('close', 128);
    await expect(running).rejects.toBeInstanceOf(ProjectCreateFailureError);

    expect(existsSync(join(intent.path!, 'someone-elses.txt'))).toBe(true);
  });
});

describe('performProjectCreate — cancellation (WI-1.4)', () => {
  it('sends SIGTERM on abort and reports cancelled once the child closes', async () => {
    const parent = join(TEST_HOME, 'c1');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();
    const controller = new AbortController();

    const running = performProjectCreate(intent, { signal: controller.signal });
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());

    controller.abort();
    expect(child.killed).toEqual(['SIGTERM']);

    // Not settled yet: the child can still be writing into the target.
    child.emit('close', 143);
    const failure = await running.catch((err) => err as ProjectCreateFailureError);
    expect(failure).toBeInstanceOf(ProjectCreateFailureError);
    expect((failure as ProjectCreateFailureError).failure.code).toBe('cancelled');
  });

  it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const parent = join(TEST_HOME, 'c2');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();
    const controller = new AbortController();

    const running = performProjectCreate(intent, { signal: controller.signal });
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());

    controller.abort();
    expect(child.killed).toEqual(['SIGTERM']);

    // A wedged transport ignores SIGTERM; the operator's cancel must still finish.
    vi.advanceTimersByTime(5_000);
    expect(child.killed).toEqual(['SIGTERM', 'SIGKILL']);

    child.emit('close', 137);
    await expect(running).rejects.toBeInstanceOf(ProjectCreateFailureError);
  });

  it('refuses immediately when the signal is already aborted', async () => {
    const parent = join(TEST_HOME, 'c3');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    armCloneChild();

    const controller = new AbortController();
    controller.abort();

    await expect(
      performProjectCreate(intent, { signal: controller.signal }),
    ).rejects.toBeInstanceOf(ProjectCreateFailureError);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('settles once even when error and close both fire', async () => {
    const parent = join(TEST_HOME, 'c4');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();

    const running = performProjectCreate(intent);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    child.emit('error', new Error('spawn ENOENT'));
    child.emit('close', 1); // must be ignored; the promise already settled

    await expect(running).rejects.toBeInstanceOf(ProjectCreateFailureError);
  });

  it('keeps only a bounded tail of clone stderr', async () => {
    const parent = join(TEST_HOME, 'c5');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();

    const running = performProjectCreate(intent);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    for (let i = 0; i < 2000; i++) {
      child.stderr.emit('data', Buffer.from(`Receiving objects: ${i}%\r`));
    }
    child.stderr.emit('data', Buffer.from('fatal: Authentication failed\n'));
    child.emit('close', 128);

    const failure = (await running.catch((e) => e)) as ProjectCreateFailureError;
    expect(failure.failure.code).toBe('authentication-required');
    expect(Buffer.byteLength(failure.failure.detail ?? '', 'utf8')).toBeLessThanOrEqual(4104);
  });
});

/** A linked worktree built with fs fixtures only (readGitDirs reads no git command). */
function makeLinkedWorktree(name: string): { main: string; wt: string } {
  const main = join(TEST_HOME, `${name}-main`);
  const wt = join(TEST_HOME, name);
  const admin = join(main, '.git', 'worktrees', name);
  mkdirSync(join(main, '.git', 'hooks'), { recursive: true });
  mkdirSync(join(main, '.git', 'info'), { recursive: true });
  mkdirSync(admin, { recursive: true });
  writeFileSync(join(admin, 'commondir'), '../..\n');
  mkdirSync(wt, { recursive: true });
  writeFileSync(join(wt, '.git'), `gitdir: ${admin}\n`);
  return { main, wt };
}

describe('finishProjectSetup — repeatable setup (D-9)', () => {
  function registerAt(key: string, path: string): void {
    writeFileSync(PROJECTS_CONFIG_FILE, `projects:\n  ${key}:\n    name: ${key}\n    path: ${path}\n`);
    invalidateProjectsConfigCache();
  }

  it('creates the main workspace once and is safe to run again', async () => {
    const dir = join(TEST_HOME, 'repairable');
    mkdirSync(join(dir, '.git'), { recursive: true });
    registerAt('repairable', dir);

    const first = await finishProjectSetup({ key: 'repairable', expectedPath: dir });
    expect(first.mainWorkspaceId).toBe('ws-main');
    expect(workspaceMocks.performWorkspaceCreate).toHaveBeenCalledTimes(1);

    // Second run finds the workspace already there and must not make another.
    workspaceMocks.getMainWorkspace.mockReturnValue({ id: 'ws-main', path: dir });
    const second = await finishProjectSetup({ key: 'repairable', expectedPath: dir });
    expect(second.mainWorkspaceId).toBe('ws-main');
    expect(workspaceMocks.performWorkspaceCreate).toHaveBeenCalledTimes(1);
  });

  it('writes the accepted gates, and reports what is still missing (PAN-8059)', async () => {
    const dir = join(TEST_HOME, 'gates');
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    registerAt('gates', dir);

    const before = await finishProjectSetup({ key: 'gates', expectedPath: dir });
    expect(before.setupGaps?.gates?.fitting).toEqual([{ name: 'test', command: 'npm run test' }]);
    expect(before.scriptGates).toBeUndefined();
    expect(getProjectSync('gates')?.quality_gates).toBeUndefined();

    const after = await finishProjectSetup({ key: 'gates', expectedPath: dir, scriptGates: true });
    expect(after.scriptGates).toBe('written');
    expect(after.setupGaps).toEqual({ tracker: expect.stringContaining('names no issue tracker'), gates: null });
    expect(getProjectSync('gates')?.quality_gates).toEqual({ test: { command: 'npm run test' } });

    expect((await finishProjectSetup({ key: 'gates', expectedPath: dir, scriptGates: true })).scriptGates).toBe('already-set');
  });

  it('writes no gates for the path of another project', async () => {
    const dir = join(TEST_HOME, 'mine');
    const other = join(TEST_HOME, 'other');
    mkdirSync(join(dir, '.git'), { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    registerAt('mine', dir);
    const registry = readFileSync(PROJECTS_CONFIG_FILE, 'utf8');

    await expect(finishProjectSetup({ key: 'mine', expectedPath: other, scriptGates: true }))
      .rejects.toMatchObject({ failure: { code: 'destination-conflict' } });
    expect(readFileSync(PROJECTS_CONFIG_FILE, 'utf8')).toBe(registry);
  });

  it('refuses to repair when the registered path is not the expected one', async () => {
    const registered = join(TEST_HOME, 'somewhere');
    const expectedPath = join(TEST_HOME, 'elsewhere');
    mkdirSync(registered, { recursive: true });
    mkdirSync(expectedPath, { recursive: true });
    registerAt('mismatch', registered);

    // Repairing the wrong project is worse than refusing.
    await expect(
      finishProjectSetup({ key: 'mismatch', expectedPath }),
    ).rejects.toMatchObject({ failure: { code: 'destination-conflict' } });
  });

  it('adds workspaces/ to .git/info/exclude without corrupting a file that lacks a trailing newline', async () => {
    const dir = join(TEST_HOME, 'excluded');
    mkdirSync(join(dir, '.git', 'info'), { recursive: true });
    writeFileSync(join(dir, '.git', 'info', 'exclude'), '*.log'); // no trailing newline
    registerAt('excluded', dir);

    await finishProjectSetup({ key: 'excluded', expectedPath: dir });

    const exclude = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf-8');
    expect(exclude).toContain('*.log\n');
    expect(exclude).toContain('workspaces/');
    expect(exclude).not.toContain('*.logworkspaces');
  });

  it('records github_repo from a GitHub origin when the entry has no tracker', async () => {
    const dir = join(TEST_HOME, 'untracked');
    mkdirSync(join(dir, '.git'), { recursive: true });
    registerAt('untracked', dir);
    execFileMock.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: Function) => {
      if (args.includes('get-url')) cb(null, { stdout: 'git@github.com:acme/untracked.git\n', stderr: '' });
      else cb(new Error('unexpected command'));
    });

    await finishProjectSetup({ key: 'untracked', expectedPath: dir });

    invalidateProjectsConfigCache();
    expect(getProjectSync('untracked')?.github_repo).toBe('acme/untracked');
  });

  it('does not add a second workspaces/ line when one is already there', async () => {
    const dir = join(TEST_HOME, 'already');
    mkdirSync(join(dir, '.git', 'info'), { recursive: true });
    writeFileSync(join(dir, '.git', 'info', 'exclude'), 'workspaces/\n');
    registerAt('already', dir);

    await finishProjectSetup({ key: 'already', expectedPath: dir });

    const lines = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim() === 'workspaces/');
    expect(lines).toHaveLength(1);
  });

  it('returns ciWarnings from collectProjectCiWarnings on the create-main-workspace path', async () => {
    const dir = join(TEST_HOME, 'warned-create');
    mkdirSync(join(dir, '.git'), { recursive: true });
    registerAt('warned-create', dir);
    ciWarningMock.mockResolvedValue(['w1']);

    const result = await finishProjectSetup({ key: 'warned-create', expectedPath: dir });

    expect(result.ciWarnings).toEqual(['w1']);
  });

  it('returns ciWarnings from collectProjectCiWarnings on the existing-main-workspace path', async () => {
    const dir = join(TEST_HOME, 'warned-existing');
    mkdirSync(join(dir, '.git'), { recursive: true });
    registerAt('warned-existing', dir);
    workspaceMocks.getMainWorkspace.mockReturnValue({ id: 'ws-main', path: dir });
    ciWarningMock.mockResolvedValue(['w1']);

    const result = await finishProjectSetup({ key: 'warned-existing', expectedPath: dir });

    expect(result.ciWarnings).toEqual(['w1']);
  });

  it('omits ciWarnings entirely when collectProjectCiWarnings resolves no warnings', async () => {
    const dir = join(TEST_HOME, 'unwarned');
    mkdirSync(join(dir, '.git'), { recursive: true });
    registerAt('unwarned', dir);
    ciWarningMock.mockResolvedValue([]);

    const result = await finishProjectSetup({ key: 'unwarned', expectedPath: dir });

    expect('ciWarnings' in result).toBe(false);
  });

  it('finishProjectSetup on a linked worktree creates the main workspace and reports the shared hooks dir', async () => {
    const { main, wt } = makeLinkedWorktree('wtproj');
    registerAt('wtproj', wt);

    const result = await finishProjectSetup({ key: 'wtproj', expectedPath: wt });

    expect(result.mainWorkspaceId).toBe('ws-main');
    expect(result.sharedHooksDir).toBe(join(main, '.git', 'hooks'));
    expect(readdirSync(join(main, '.git', 'hooks'))).toHaveLength(0);
  });

  it('adds workspaces/ to the common info/exclude for a linked worktree', async () => {
    const { main, wt } = makeLinkedWorktree('wtexclude');
    registerAt('wtexclude', wt);

    await finishProjectSetup({ key: 'wtexclude', expectedPath: wt });

    const exclude = readFileSync(join(main, '.git', 'info', 'exclude'), 'utf-8');
    expect(exclude).toContain('workspaces/');
  });

  it('does not add a second workspaces/ line for a linked worktree on repair', async () => {
    const { main, wt } = makeLinkedWorktree('wtexcludetwice');
    registerAt('wtexcludetwice', wt);

    await finishProjectSetup({ key: 'wtexcludetwice', expectedPath: wt });
    workspaceMocks.getMainWorkspace.mockReturnValue({ id: 'ws-main', path: wt });
    await finishProjectSetup({ key: 'wtexcludetwice', expectedPath: wt });

    const lines = readFileSync(join(main, '.git', 'info', 'exclude'), 'utf-8')
      .split('\n')
      .filter((l) => l.trim() === 'workspaces/');
    expect(lines).toHaveLength(1);
  });

  it('skips the exclude when the .git file points at a missing git dir', async () => {
    const dir = join(TEST_HOME, 'wtgone');
    const gone = join(TEST_HOME, 'gone-gitdir');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.git'), `gitdir: ${gone}\n`);
    registerAt('wtgone', dir);

    const result = await finishProjectSetup({ key: 'wtgone', expectedPath: dir });

    expect(result.mainWorkspaceId).toBe('ws-main');
    expect(existsSync(gone)).toBe(false);
  });
});

describe('performProjectCreate — partial registration is repairable, not stranded', () => {
  it('reports setup-incomplete with a repair action when the main workspace fails', async () => {
    const parent = join(TEST_HOME, 'late');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();

    // The clone succeeds; setup fails afterwards. Deleting either would destroy
    // a good clone, so the only correct answer is a repair action.
    workspaceMocks.performWorkspaceCreate.mockRejectedValue(new Error('disk full'));

    const running = performProjectCreate(intent);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    child.emit('close', 0);

    const failure = (await running.catch((e) => e)) as ProjectCreateFailureError;
    expect(failure.failure.code).toBe('setup-incomplete');
    expect(failure.failure.retrySafe).toBe(false);
    expect(failure.failure.recovery).toEqual({
      action: 'finish-setup',
      key: 'widget',
      path: intent.path,
    });

    // The clone output and the registration both survive for the repair to use.
    expect(existsSync(intent.path!)).toBe(true);
    expect(getProjectSync('widget')).toBeTruthy();
  });

  it('finds the landed registration by path when registration itself throws', async () => {
    const parent = join(TEST_HOME, 'threw');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();

    // registerProjectFromPath writes the config entry and *then* seeds the
    // context layer. A throw from that later step leaves a registered project
    // behind while `registered.key` never comes back to us, so the recovery has
    // to find the entry itself — by path, the one identity it can be sure of.
    contextLayerMocks.ensureProjectLayer.mockImplementation(() => {
      throw new Error('context layer write failed');
    });

    const running = performProjectCreate(intent);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    child.emit('close', 0);

    const failure = (await running.catch((e) => e)) as ProjectCreateFailureError;
    expect(failure.failure.code).toBe('setup-incomplete');
    expect(failure.failure.recovery).toEqual({
      action: 'finish-setup',
      key: 'widget',
      path: intent.path,
    });
    // Deleting the clone would destroy the very directory the registered
    // project now points at.
    expect(existsSync(intent.path!)).toBe(true);
    expect(getProjectSync('widget')).toBeTruthy();
  });

  it('repairs that same project without cloning again', async () => {
    const parent = join(TEST_HOME, 'late2');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();
    workspaceMocks.performWorkspaceCreate.mockRejectedValueOnce(new Error('disk full'));

    const running = performProjectCreate(intent);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    child.emit('close', 0);
    await running.catch(() => undefined);

    const spawnsBefore = spawnMock.mock.calls.length;
    workspaceMocks.performWorkspaceCreate.mockResolvedValue({ id: 'ws-main', path: intent.path });

    const repaired = await finishProjectSetup({ key: 'widget', expectedPath: intent.path! });

    expect(repaired.mainWorkspaceId).toBe('ws-main');
    // The whole point: repair never re-clones.
    expect(spawnMock.mock.calls.length).toBe(spawnsBefore);
  });

  it('returns real registration metadata rather than a stub', async () => {
    const parent = join(TEST_HOME, 'meta');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();

    const running = performProjectCreate(intent);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    // The clone "creates" a .git so hook installation has something to act on.
    mkdirSync(join(intent.path!, '.git'), { recursive: true });
    child.emit('close', 0);

    const result = await running;
    expect(result.key).toBe('widget');
    expect(result.seededContextLayer).toBe(true);
    expect(typeof result.hooksInstalled).toBe('number');
    expect(statSync(result.path).isDirectory()).toBe(true);
  });

  it('writes the detected remote configuration into the registered project', async () => {
    const parent = join(TEST_HOME, 'cfg');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    const child = armCloneChild();

    const running = performProjectCreate(intent);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    child.emit('close', 0);
    await running;

    const config = getProjectSync('widget');
    expect(config?.github_repo).toBe('acme/widget');
    expect(config?.tracker).toBe('github');
    expect(config?.workspace?.default_branch).toBe('main');
    expect(config?.issue_prefix).toBe('WIDGET');
  });

  it('reports the gates that a cloned repository needs, and no missing tracker (PAN-8059)', async () => {
    const parent = join(TEST_HOME, 'clone-gaps');
    mkdirSync(parent, { recursive: true });
    const intent = await cloneIntentInto(parent);
    spawnMock.mockImplementation(() => {
      const child = new FakeChild();
      mkdirSync(join(intent.path!, '.git'), { recursive: true });
      writeFileSync(join(intent.path!, 'package.json'), JSON.stringify({ scripts: { lint: 'eslint .' } }));
      queueMicrotask(() => child.emit('close', 0));
      return child;
    });

    expect((await performProjectCreate(intent)).setupGaps).toEqual({
      tracker: null,
      gates: { message: expect.stringContaining('no typecheck script'), fitting: [{ name: 'lint', command: 'npm run lint' }] },
    });
  });

  it('writes tracker: jira and jira.site next to the detected github_repo (PAN-5152)', async () => {
    const parent = join(TEST_HOME, 'jira');
    mkdirSync(parent, { recursive: true });
    const intent = { ...(await cloneIntentInto(parent)), tracker: 'jira' as const, jiraSite: 'https://acme.atlassian.net' };
    const child = armCloneChild();

    const running = performProjectCreate(intent);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    child.emit('close', 0);
    await running;

    const config = getProjectSync('widget');
    expect(config?.tracker).toBe('jira');
    expect(config?.jira).toEqual({ site: 'https://acme.atlassian.net' });
    expect(config?.github_repo).toBe('acme/widget');
    expect(config?.issue_prefix).toBe('WIDGET');
  });
});

describe('performProjectCreate: a tickets repository (PAN-8091)', () => {
  it('writes issues_repo next to the detected github_repo', async () => {
    const parent = join(TEST_HOME, 'split');
    mkdirSync(parent, { recursive: true });
    const intent = { ...(await cloneIntentInto(parent)), issuesRepo: 'acme/tickets' };
    const child = armCloneChild();

    // The clone ends as soon as somebody listens for its end.
    child.on('newListener', (event) => {
      if (event === 'close') setImmediate(() => child.emit('close', 0));
    });

    await performProjectCreate(intent);

    expect(getProjectSync('widget')).toMatchObject({ tracker: 'github', github_repo: 'acme/widget', issues_repo: 'acme/tickets', issue_prefix: 'WIDGET' });
  });
});

describe('performProjectCreate — multi-repo project (PAN-4281 WI-3)', () => {
  it('multi-repo intent registers a polyrepo workspace with pan_records', async () => {
    const root = join(TEST_HOME, 'suite');
    mkdirSync(join(root, 'frontend', '.git'), { recursive: true });
    mkdirSync(join(root, 'backend', '.git'), { recursive: true });
    execFileMock.mockImplementation(
      (cmd: string, args: string[], opts: { cwd?: string }, cb: Function) => {
        if (opts?.cwd?.endsWith('/frontend') && args[0] === 'symbolic-ref') {
          cb(null, { stdout: 'origin/main\n', stderr: '' });
        } else if (opts?.cwd?.endsWith('/frontend') && args[0] === 'remote') {
          cb(null, { stdout: 'git@github.com:acme/frontend.git\n', stderr: '' });
        } else {
          cb(new Error('not a git repository'));
        }
      },
    );

    const intent = await resolveProjectCreateIntent({
      mode: 'existing',
      path: root,
      repos: ['frontend', 'backend'],
      homeBoundary: false,
      homeDir: TEST_HOME,
    });
    expect(intent.findings).toHaveLength(0);

    const result = await performProjectCreate(intent);

    const config = getProjectSync(result.key);
    expect(config?.workspace).toEqual({
      type: 'polyrepo',
      workspaces_dir: 'workspaces',
      repos: [
        { name: 'frontend', path: 'frontend', branch_prefix: 'feature/', default_branch: 'main', forge: 'github' },
        { name: 'backend', path: 'backend', branch_prefix: 'feature/' },
      ],
    });
    expect(config?.pan_records).toEqual({ repo: 'frontend' });
    expect(config?.tracker).toBeUndefined();
    expect(config?.github_repo).toBeUndefined();
    expect(config?.issue_prefix).toBe('SUITE');
    // The plain-folder root has no .git; each member repository gets the hooks.
    expect(existsSync(join(root, 'frontend', '.git', 'hooks'))).toBe(true);
    expect(existsSync(join(root, 'backend', '.git', 'hooks'))).toBe(true);
  });
});

describe('performProjectCreate — linked worktree root (PAN-6652)', () => {
  it('performProjectCreate on an existing linked worktree finishes setup instead of reporting setup-incomplete', async () => {
    const { wt } = makeLinkedWorktree('existingwt');

    const intent = await resolveProjectCreateIntent({
      mode: 'existing',
      path: wt,
      homeBoundary: false,
      homeDir: TEST_HOME,
    });
    expect(intent.findings).toHaveLength(0);

    const result = await performProjectCreate(intent);

    expect(result.mainWorkspaceId).toBe('ws-main');
  });
});

describe('performProjectCreate: a Jira prefix of another project (PAN-7807)', () => {
  /** `alpha` has the Jira prefix; the clone of `widget`, which joins it, has started. */
  async function startJoin(folder: string) {
    const alpha = join(TEST_HOME, 'alpha');
    mkdirSync(join(alpha, 'workspaces', 'feature-acme-3'), { recursive: true });
    writeFileSync(PROJECTS_CONFIG_FILE, `projects:\n  alpha:\n    name: alpha\n    path: ${alpha}\n    issue_prefix: ACME\n    tracker: jira\n    status_owner: tracker\n    jira:\n      site: https://acme.atlassian.net\n`);
    invalidateProjectsConfigCache();
    const parent = join(TEST_HOME, folder);
    mkdirSync(parent, { recursive: true });
    execFileMock.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: Function) => {
      if (args[0] === 'ls-remote') cb(null, { stdout: 'ref: refs/heads/main\tHEAD\n', stderr: '' });
      else cb(new Error('no git in this test'));
    });
    const intent = await resolveProjectCreateIntent({ mode: 'clone', url: 'acme/widget', parentDir: parent, homeBoundary: false, homeDir: TEST_HOME, tracker: 'jira', issuePrefix: 'ACME' });
    const child = new FakeChild();
    const cloneStarted = new Promise<void>((started) => {
      spawnMock.mockImplementation(() => { started(); return child; });
    });

    const running = performProjectCreate(intent);
    await cloneStarted;
    return { child, running };
  }

  it('joins the prefix with the facts of the project that has it, and keeps the homes of its tickets', async () => {
    const { child, running } = await startJoin('p-share');
    child.emit('close', 0);
    await running;

    expect(getProjectSync('widget')).toMatchObject({
      github_repo: 'acme/widget', issue_prefix: 'ACME', tracker: 'jira', status_owner: 'tracker', jira: { site: 'https://acme.atlassian.net' },
    });
    expect(readStoredHome('ACME-3')).toEqual({ kind: 'home', home: 'alpha' });
  });

  it('names the command that joins the prefix when that step fails, because finish-setup does not do it', async () => {
    const { child, running } = await startJoin('p-share-fails');
    // The project that has the prefix leaves the registry while the clone runs.
    writeFileSync(PROJECTS_CONFIG_FILE, 'projects: {}\n');
    invalidateProjectsConfigCache();
    child.emit('close', 0);

    const { failure } = (await running.catch((error) => error)) as ProjectCreateFailureError;
    expect(failure).toMatchObject({ code: 'setup-incomplete', recovery: { action: 'finish-setup', key: 'widget' } });
    expect(failure.detail).toContain('No other project has the issue prefix ACME');
    expect(failure.detail).toContain('pan project share-prefix widget ACME --switch-tracker');
  });
});
