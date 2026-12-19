import { realpath } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Cause, Chunk, Effect, Exit, Fiber, Stream } from 'effect';
import { PanRpcError, WS_METHODS, type ExplorerWatchEvent } from '@overdeck/contracts';
import type { ExplorerRoot } from '../services/explorer/roots.js';
import type { WatchListener } from '../services/explorer/watch-supervisor.js';
import { makeFixtureRepo, type FixtureRepo } from '../services/explorer/__tests__/fixture-repo.js';

const mocks = vi.hoisted(() => ({
  resolveExplorerRoot: vi.fn(),
  listener: null as WatchListener | null,
  unsubscribe: vi.fn(),
  subscribe: vi.fn(),
  beginEdit: vi.fn(),
}));

vi.mock('../services/explorer/roots.js', () => ({ resolveExplorerRoot: mocks.resolveExplorerRoot }));
vi.mock('../services/explorer/edit-workspace.js', () => ({ beginEdit: mocks.beginEdit }));
vi.mock('../services/explorer/watch-supervisor.js', () => ({
  getExplorerWatchSupervisor: () => ({ subscribe: mocks.subscribe, dispose: async () => {} }),
}));

const { explorerRpcHandlers } = await import('../ws-rpc-explorer.js');

let repo: FixtureRepo;

function root(kind: ExplorerRoot['kind'] = 'issue'): ExplorerRoot {
  return { kind, id: `${kind}:x`, absPath: repo.dir, writable: kind !== 'project', projectKey: 'p', defaultBranch: 'main' };
}

function failureOf(exit: Exit.Exit<unknown, unknown>): PanRpcError {
  expect(Exit.isFailure(exit)).toBe(true);
  const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
  expect(error).toBeInstanceOf(PanRpcError);
  return error as PanRpcError;
}

beforeAll(async () => {
  repo = await makeFixtureRepo({ '.gitignore': 'node_modules/\n', 'a.txt': 'a\n', 'node_modules/pkg/index.js': '' });
  repo.dir = await realpath(repo.dir);
});

afterAll(async () => {
  await repo.cleanup();
});

beforeEach(() => {
  mocks.resolveExplorerRoot.mockReset();
  mocks.resolveExplorerRoot.mockResolvedValue(root());
  mocks.unsubscribe.mockReset();
  mocks.listener = null;
  mocks.subscribe.mockReset();
  mocks.subscribe.mockImplementation(async (_spec: unknown, listener: WatchListener) => {
    mocks.listener = listener;
    return mocks.unsubscribe;
  });
});

describe('explorerRpcHandlers read methods', () => {
  it('pan.explorerListDir lists the root with node_modules ignored', async () => {
    const result = await Effect.runPromise(explorerRpcHandlers[WS_METHODS.explorerListDir]({ rootId: 'issue:x', path: '' }));
    const byName = Object.fromEntries(result.entries.map((e) => [e.name, e]));
    expect(byName['node_modules']).toMatchObject({ kind: 'dir', ignored: true });
    expect(byName['a.txt']).toMatchObject({ kind: 'file', ignored: false });
  });

  it('passes a PanRpcError code through and maps a plain Error to EXPLORER_FAILED', async () => {
    mocks.resolveExplorerRoot.mockRejectedValueOnce(new PanRpcError({ code: 'ROOT_NOT_FOUND', message: 'nope' }));
    const notFound = await Effect.runPromiseExit(explorerRpcHandlers[WS_METHODS.explorerGitStatus]({ rootId: 'issue:x' }));
    expect(failureOf(notFound).code).toBe('ROOT_NOT_FOUND');

    mocks.resolveExplorerRoot.mockRejectedValueOnce(new Error('boom'));
    const failed = await Effect.runPromiseExit(explorerRpcHandlers[WS_METHODS.explorerGitStatus]({ rootId: 'issue:x' }));
    expect(failureOf(failed)).toMatchObject({ code: 'EXPLORER_FAILED', message: 'boom' });
  });

  it('pan.explorerGitStage refuses a project root', async () => {
    mocks.resolveExplorerRoot.mockResolvedValueOnce(root('project'));
    const exit = await Effect.runPromiseExit(
      explorerRpcHandlers[WS_METHODS.explorerGitStage]({ rootId: 'project:p', paths: ['a.txt'], action: 'stage' }),
    );
    expect(failureOf(exit).code).toBe('EDIT_WORKSPACE_REQUIRED');
  });

  it('pan.explorerGitStage returns trashIds', async () => {
    const result = await Effect.runPromise(
      explorerRpcHandlers[WS_METHODS.explorerGitStage]({ rootId: 'issue:x', paths: ['a.txt'], action: 'stage' }),
    );
    expect(result).toEqual({ trashIds: [] });
  });

  it('pan.explorerReadFile and the search methods reach their services', async () => {
    const read = await Effect.runPromise(explorerRpcHandlers[WS_METHODS.explorerReadFile]({ rootId: 'issue:x', path: 'a.txt' }));
    expect(read).toMatchObject({ kind: 'text', text: 'a\n' });
    const files = await Effect.runPromise(
      explorerRpcHandlers[WS_METHODS.explorerSearchFiles]({ rootId: 'issue:x', query: 'a.txt', limit: 10 }),
    );
    expect(files.paths).toContain('a.txt');
    const content = await Effect.runPromise(
      explorerRpcHandlers[WS_METHODS.explorerSearchContent]({
        rootId: 'issue:x',
        query: 'a',
        regex: false,
        caseSensitive: true,
        limit: 10,
      }),
    );
    expect(content.matches.map((m) => m.path)).toContain('a.txt');
  });
});

describe('pan.explorerWatch', () => {
  it('emits supervisor batches and unsubscribes when interrupted', async () => {
    const events: ExplorerWatchEvent[] = [{ kind: 'create', path: 'new.txt' }];
    const fiber = Effect.runFork(
      Stream.runCollect(Stream.take(explorerRpcHandlers[WS_METHODS.explorerWatch]({ rootId: 'issue:x' }), 1)),
    );
    await vi.waitFor(() => expect(mocks.listener).not.toBeNull());
    expect(mocks.subscribe).toHaveBeenCalledWith({ id: 'issue:x', absPath: repo.dir, kind: 'issue' }, expect.any(Function));
    mocks.listener!(events);
    const taken = await Effect.runPromise(Fiber.join(fiber));
    expect(Chunk.toReadonlyArray(Chunk.fromIterable(taken))).toEqual([{ events }]);
    await vi.waitFor(() => expect(mocks.unsubscribe).toHaveBeenCalledTimes(1));
  });

  it('unsubscribes when a running stream is interrupted', async () => {
    const fiber = Effect.runFork(Stream.runDrain(explorerRpcHandlers[WS_METHODS.explorerWatch]({ rootId: 'issue:x' })));
    await vi.waitFor(() => expect(mocks.listener).not.toBeNull());
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(mocks.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('fails the stream with the root error', async () => {
    mocks.resolveExplorerRoot.mockRejectedValueOnce(new PanRpcError({ code: 'ROOT_NOT_FOUND', message: 'nope' }));
    const exit = await Effect.runPromiseExit(Stream.runDrain(explorerRpcHandlers[WS_METHODS.explorerWatch]({ rootId: 'x' })));
    expect(failureOf(exit).code).toBe('ROOT_NOT_FOUND');
  });
});

describe('explorerRpcHandlers write methods', () => {
  // The fixture repo is shared with the read tests above, so these touch
  // only files they create.
  it('pan.explorerWriteFile writes through the precondition and returns the new signature', async () => {
    const written = await Effect.runPromise(
      explorerRpcHandlers[WS_METHODS.explorerWriteFile]({
        rootId: 'issue:x',
        path: 'w/written.txt',
        text: 'one\n',
        expectedSignature: null,
        allowMissing: false,
      }),
    );
    expect(written.signature).toEqual(expect.any(String));
    const conflict = await Effect.runPromiseExit(
      explorerRpcHandlers[WS_METHODS.explorerWriteFile]({
        rootId: 'issue:x',
        path: 'w/written.txt',
        text: 'two\n',
        expectedSignature: 'stale',
        allowMissing: false,
      }),
    );
    expect(failureOf(conflict).code).toBe('DISK_CONFLICT');
  });

  it('pan.explorerCreate, Rename and Copy reach their services', async () => {
    const created = await Effect.runPromise(
      explorerRpcHandlers[WS_METHODS.explorerCreate]({ rootId: 'issue:x', path: 'w/c.txt', kind: 'file' }),
    );
    expect(created.entry).toMatchObject({ path: 'w/c.txt', kind: 'file' });
    const renamed = await Effect.runPromise(
      explorerRpcHandlers[WS_METHODS.explorerRename]({ rootId: 'issue:x', from: 'w/c.txt', to: 'w/r.txt' }),
    );
    expect(renamed.entry.path).toBe('w/r.txt');
    const copied = await Effect.runPromise(
      explorerRpcHandlers[WS_METHODS.explorerCopy]({ rootId: 'issue:x', from: 'w/r.txt', to: 'w/k.txt' }),
    );
    expect(copied.entry.path).toBe('w/k.txt');
  });

  it('pan.explorerDelete and Restore round-trip through the trash', async () => {
    await Effect.runPromise(
      explorerRpcHandlers[WS_METHODS.explorerCreate]({ rootId: 'issue:x', path: 'w/d.txt', kind: 'file' }),
    );
    const { trashIds } = await Effect.runPromise(
      explorerRpcHandlers[WS_METHODS.explorerDelete]({ rootId: 'issue:x', paths: ['w/d.txt'] }),
    );
    expect(trashIds).toHaveLength(1);
    const restored = await Effect.runPromise(
      explorerRpcHandlers[WS_METHODS.explorerRestore]({ rootId: 'issue:x', trashId: trashIds[0]! }),
    );
    expect(restored.path).toBe('w/d.txt');
  });

  it('write methods refuse a project root', async () => {
    mocks.resolveExplorerRoot.mockResolvedValueOnce(root('project'));
    const exit = await Effect.runPromiseExit(
      explorerRpcHandlers[WS_METHODS.explorerCreate]({ rootId: 'project:p', path: 'w/p.txt', kind: 'file' }),
    );
    expect(failureOf(exit).code).toBe('EDIT_WORKSPACE_REQUIRED');
  });
});

describe('pan.explorerBeginEdit', () => {
  it('forwards projectKey and forceNew to beginEdit and returns its result', async () => {
    const result = {
      rootId: 'workspace:w1',
      workspaceId: 'w1',
      name: 'edit-1113-1405',
      branch: 'scratch/edit-1113-1405',
      path: '/p/workspaces/scratch-edit-1113-1405',
      created: true,
    };
    mocks.beginEdit.mockResolvedValue(result);
    const answer = await Effect.runPromise(
      explorerRpcHandlers[WS_METHODS.explorerBeginEdit]({ projectKey: 'overdeck', forceNew: true }),
    );
    expect(mocks.beginEdit).toHaveBeenCalledWith('overdeck', true);
    expect(answer).toEqual(result);
  });
});

describe('pan.explorerCodeLink (PAN-6657)', () => {
  it('returns the portable link for a file in a root with a hosted origin', async () => {
    const linked = await makeFixtureRepo({ 'src/a.ts': 'x\n' });
    try {
      await linked.git('remote', 'add', 'origin', 'git@github.com:acme/widget.git');
      const dir = await realpath(linked.dir);
      mocks.resolveExplorerRoot.mockResolvedValueOnce({ ...root(), absPath: dir });
      const result = await Effect.runPromise(
        explorerRpcHandlers[WS_METHODS.explorerCodeLink]({ rootId: 'issue:x', path: 'src/a.ts', line: 3 }),
      );
      expect(result.url.startsWith('https://links.overdeck.ai/open#repo=')).toBe(true);
      expect(result).toMatchObject({ repo: 'github.com/acme/widget', path: 'src/a.ts', warnings: ['unpushed'] });
      expect(result.url).toContain('&line=3&ref=');
    } finally {
      await linked.cleanup();
    }
  });

  it('fails with NOT_A_GIT_REPO for a root whose repository has no origin', async () => {
    const exit = await Effect.runPromiseExit(
      explorerRpcHandlers[WS_METHODS.explorerCodeLink]({ rootId: 'issue:x', path: 'a.txt' }),
    );
    expect(failureOf(exit).code).toBe('NOT_A_GIT_REPO');
  });
});
