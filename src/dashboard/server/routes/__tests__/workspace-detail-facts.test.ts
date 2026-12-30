import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const statusReader = vi.hoisted(() => ({
  readWorkspaceGitStatus: vi.fn(async () => ({ branch: 'feature/pan-1', uncommittedFiles: 0, latestCommit: 'c' })),
  readWorkspaceAheadBehind: vi.fn(async () => ({ ahead: 0, behind: 0, hasOrigin: true })),
  readContainerStatusCached: vi.fn(async (_key: string, load: () => Promise<unknown>) => load()),
  readMrUrlCached: vi.fn(async (_issueId: string, load: () => Promise<string | null>) => load()),
}));

vi.mock('../../services/workspace-status-reader.js', () => statusReader);

const tmuxSnapshot = vi.hoisted(() => ({
  snapshot: new Set<string>(),
}));

vi.mock('../../../../lib/tmux-session-snapshot.js', () => ({
  tmuxSessionNameSnapshot: vi.fn(async () => tmuxSnapshot.snapshot),
}));

const capturePaneMock = vi.hoisted(() => vi.fn(async () => 'pane output'));

vi.mock('../../../../lib/tmux.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/tmux.js')>();
  return { ...actual, capturePane: capturePaneMock };
});

const getContainerStatusAsyncMock = vi.hoisted(() => vi.fn(async () => ({})));

vi.mock('../workspaces.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../workspaces.js')>();
  return { ...actual, getContainerStatusAsync: getContainerStatusAsyncMock };
});

// PAN-6698: the MR URL read asks `gh pr view` through the metered `runGh` door.
const runGhMock = vi.hoisted(() => vi.fn());

vi.mock('../../../../lib/github-quota/run-gh.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/github-quota/run-gh.js')>()),
  runGh: runGhMock,
}));

import { invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE } from '../../../../lib/projects.js';
import { keepFolderRecords } from '../../../../lib/workspaces/kept-records.js';
import { readWorkspaceDetailFacts, workspaceDataRouteLayer } from '../workspaces/workspace-data.js';

describe('readWorkspaceDetailFacts (PAN-6174)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tmuxSnapshot.snapshot = new Set();
    statusReader.readWorkspaceGitStatus.mockResolvedValue({ branch: 'feature/pan-1', uncommittedFiles: 0, latestCommit: 'c' });
    statusReader.readWorkspaceAheadBehind.mockResolvedValue({ ahead: 0, behind: 0, hasOrigin: true });
    statusReader.readContainerStatusCached.mockImplementation(async (_key: string, load: () => Promise<unknown>) => load());
    statusReader.readMrUrlCached.mockImplementation(async (_issueId: string, load: () => Promise<string | null>) => load());
    capturePaneMock.mockResolvedValue('pane output');
    getContainerStatusAsyncMock.mockResolvedValue({});
    // `/w/pan-1` is not a checkout, so `gh pr view` fails there as it does for real.
    runGhMock.mockRejectedValue(new Error('spawn gh ENOENT'));
  });

  const baseInput = {
    issueId: 'PAN-1',
    workspacePath: '/w/pan-1',
    projectPath: '/proj',
    hasDocker: false,
    pendingOperation: null,
  };

  it('tmux snapshot lacks agent-pan-1: hasTmuxSession false, paneOutput empty, capturePane never called', async () => {
    const facts = await readWorkspaceDetailFacts(baseInput);
    expect(facts.hasTmuxSession).toBe(false);
    expect(facts.paneOutput).toBe('');
    expect(capturePaneMock).not.toHaveBeenCalled();
  });

  it('tmux snapshot holds agent-pan-1: capturePane is called once with (agent-pan-1, 50)', async () => {
    tmuxSnapshot.snapshot = new Set(['agent-pan-1']);
    const facts = await readWorkspaceDetailFacts(baseInput);
    expect(facts.hasTmuxSession).toBe(true);
    expect(facts.paneOutput).toBe('pane output');
    expect(capturePaneMock).toHaveBeenCalledTimes(1);
    expect(capturePaneMock).toHaveBeenCalledWith('agent-pan-1', 50);
  });

  it('reads git status and ahead/behind with the workspace path', async () => {
    await readWorkspaceDetailFacts(baseInput);
    expect(statusReader.readWorkspaceGitStatus).toHaveBeenCalledWith('/w/pan-1');
    expect(statusReader.readWorkspaceAheadBehind).toHaveBeenCalledWith('/w/pan-1');
  });

  it('reads the MR URL with gh pr view for the feature branch, as caller ui, in the workspace', async () => {
    runGhMock.mockResolvedValue({ stdout: 'https://github.com/o/r/pull/1\n' });
    const facts = await readWorkspaceDetailFacts(baseInput);
    expect(facts.mrUrl).toBe('https://github.com/o/r/pull/1');
    expect(runGhMock).toHaveBeenCalledWith(
      ['pr', 'view', 'feature/pan-1', '--json', 'url'],
      { caller: 'ui', cwd: '/w/pan-1', timeout: 0, pick: expect.any(Function) },
    );
  });

  it('hasDocker false: neither readContainerStatusCached nor getContainerStatusAsync is called', async () => {
    const facts = await readWorkspaceDetailFacts(baseInput);
    expect(facts.containers).toBeNull();
    expect(statusReader.readContainerStatusCached).not.toHaveBeenCalled();
    expect(getContainerStatusAsyncMock).not.toHaveBeenCalled();
  });

  it('hasDocker true and no pending operation: readContainerStatusCached is called with PAN-1|none', async () => {
    await readWorkspaceDetailFacts({ ...baseInput, hasDocker: true });
    expect(statusReader.readContainerStatusCached).toHaveBeenCalledWith('PAN-1|none', expect.any(Function));
    expect(getContainerStatusAsyncMock).toHaveBeenCalledWith('PAN-1', '/proj', { fresh: false });
  });

  it('hasDocker true and a running start-stack operation: getContainerStatusAsync is called directly with { fresh: true }, readContainerStatusCached is not', async () => {
    await readWorkspaceDetailFacts({
      ...baseInput,
      hasDocker: true,
      pendingOperation: { type: 'start-stack', status: 'running', startedAt: 'T1' },
    });
    expect(getContainerStatusAsyncMock).toHaveBeenCalledWith('PAN-1', '/proj', { fresh: true });
    expect(statusReader.readContainerStatusCached).not.toHaveBeenCalled();
  });

  it('hasDocker true and a completed operation: readContainerStatusCached is called with the op key, and its loader asks for a fresh read', async () => {
    await readWorkspaceDetailFacts({
      ...baseInput,
      hasDocker: true,
      pendingOperation: { type: 'start-stack', status: 'completed', startedAt: 'T1' },
    });
    expect(statusReader.readContainerStatusCached).toHaveBeenCalledWith('PAN-1|start-stack:completed:T1', expect.any(Function));
    expect(getContainerStatusAsyncMock).toHaveBeenCalledWith('PAN-1', '/proj', { fresh: true });
  });
});

describe('GET /api/workspaces/:issueId for a removed folder (PAN-7991)', () => {
  let root: string;
  let project: string;
  let folder: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  const read = async (): Promise<Record<string, unknown>> => {
    const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/workspaces/PAN-1'));
    const response = await Effect.runPromise(Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(workspaceDataRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ) as Effect.Effect<{ body: { body: Uint8Array } }>);
    return JSON.parse(new TextDecoder().decode(response.body.body));
  };

  beforeEach(() => {
    if (!PROJECTS_CONFIG_FILE.startsWith(tmpdir())) throw new Error(`refusing to write ${PROJECTS_CONFIG_FILE}`);
    for (const who of ['AUTHOR', 'COMMITTER']) { vi.stubEnv(`GIT_${who}_NAME`, 't'); vi.stubEnv(`GIT_${who}_EMAIL`, 't@example.com'); }
    root = realpathSync(mkdtempSync(join(tmpdir(), 'removed-workspace-')));
    project = join(root, 'app');
    folder = join(project, 'workspaces', 'feature-pan-1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(PROJECTS_CONFIG_FILE, { force: true });
    rmSync(join(dirname(PROJECTS_CONFIG_FILE), 'removed-folders'), { recursive: true, force: true });
    invalidateProjectsConfigCache();
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['one repository', '.', ''],
    ['several repositories', 'api', ', workspace: { type: polyrepo, repos: [{ name: fe, path: fe }, { name: api, path: api }] }'],
  ])('gives the time and the branch of the record, for a project with %s', async (_what, path, workspace) => {
    const repo = join(project, path);
    mkdirSync(repo, { recursive: true });
    mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
    writeFileSync(PROJECTS_CONFIG_FILE, `projects:\n  app: { name: app, path: ${project}, issue_prefix: PAN${workspace} }\n`);
    invalidateProjectsConfigCache();
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', 'feature/pan-1', join(folder, path));

    const before = Date.now();
    await keepFolderRecords('PAN-1', folder);
    expect(await read()).toMatchObject({ exists: true });
    expect(await read()).not.toHaveProperty('removed');

    git(repo, 'worktree', 'remove', join(folder, path));
    rmSync(folder, { recursive: true, force: true });
    const { removed, ...rest } = await read() as { removed: { at: string } };
    expect(rest).toEqual({ exists: false, issueId: 'PAN-1' });
    expect(removed).toEqual({ at: expect.any(String), branch: 'feature/pan-1', branchKept: true });
    expect(Date.parse(removed.at)).toBeGreaterThanOrEqual(before);

    git(repo, 'branch', '-D', 'feature/pan-1');
    expect(await read()).toMatchObject({ removed: { branch: 'feature/pan-1', branchKept: false } });
    git(repo, 'update-ref', 'refs/remotes/origin/feature/pan-1', 'main');
    expect(await read()).toMatchObject({ removed: { branchKept: true } });

    rmSync(join(dirname(PROJECTS_CONFIG_FILE), 'removed-folders'), { recursive: true });
    expect(await read()).toEqual({ exists: false, issueId: 'PAN-1' });
  });
});
