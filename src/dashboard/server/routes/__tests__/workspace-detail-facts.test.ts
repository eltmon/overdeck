import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import { readWorkspaceDetailFacts } from '../workspaces/workspace-data.js';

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
