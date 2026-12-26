import { mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PanRpcError, type ConversationChanges, type UncommittedFile } from '@overdeck/contracts';
import { getConversationFileVersions, NOT_UNCOMMITTED } from '../conversation-file-versions.js';
import { makeFixtureRepo, type FixtureRepo } from '../explorer/__tests__/fixture-repo.js';

function uncommitted(path: string): UncommittedFile {
  return { path, status: 'M', additions: 0, deletions: 0, attribution: 'file', turnIds: [] };
}

function changesWith(repoRoot: string, paths: string[]): ConversationChanges {
  return {
    conversation: 'c1',
    repoRoot,
    rootId: null,
    branch: 'main',
    scope: 'conversation',
    uncommitted: paths.map(uncommitted),
    commits: [],
    totals: { files: paths.length, additions: 0, deletions: 0, commitsPushed: 0, commitsLocal: 0, uncommittedFiles: paths.length },
  };
}

type Result<T> = { status: number; body: T | { error: string } };

function changesOf(result: Result<ConversationChanges>): (name: string) => Promise<Result<ConversationChanges>> {
  return async () => result;
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PanRpcError);
    return (error as PanRpcError).code;
  }
  return 'resolved';
}

describe('getConversationFileVersions', () => {
  let repo: FixtureRepo;
  let outsideDir: string;

  beforeAll(async () => {
    repo = await makeFixtureRepo({ 'a.txt': 'alpha\n', 'bin.dat': 'abcd\0efgh' });
    outsideDir = await mkdtemp(join(tmpdir(), 'conversation-file-versions-outside-'));
  });

  afterAll(async () => {
    await repo.cleanup();
    await rm(outsideDir, { recursive: true, force: true });
  });

  it('returns 400 for a missing file', async () => {
    const result = await getConversationFileVersions('c1', '', changesOf({ status: 200, body: changesWith(repo.dir, []) }));
    expect(result.status).toBe(400);
  });

  it('passes through a non-200 from changesOf', async () => {
    const result = await getConversationFileVersions('c1', 'a.txt', changesOf({ status: 404, body: { error: 'Conversation not found' } }));
    expect(result).toEqual({ status: 404, body: { error: 'Conversation not found' } });
  });

  it('returns 404 for a path not in the uncommitted list, without its text', async () => {
    await writeFile(join(repo.dir, '.env'), 'SECRET=shh\n');
    const result = await getConversationFileVersions('c1', '.env', changesOf({ status: 200, body: changesWith(repo.dir, []) }));
    expect(result.status).toBe(404);
    expect(result.body).toEqual({ error: NOT_UNCOMMITTED });
    expect(JSON.stringify(result.body)).not.toContain('shh');
  });

  it('returns the HEAD and working text of a modified file', async () => {
    await writeFile(join(repo.dir, 'a.txt'), 'alpha changed\n');
    const result = await getConversationFileVersions('c1', 'a.txt', changesOf({ status: 200, body: changesWith(repo.dir, ['a.txt']) }));
    expect(result).toEqual({ status: 200, body: { path: 'a.txt', kind: 'text', head: 'alpha\n', work: 'alpha changed\n' } });
  });

  it("returns empty HEAD text for an untracked file", async () => {
    await writeFile(join(repo.dir, 'untracked.txt'), 'new\n');
    const result = await getConversationFileVersions('c1', 'untracked.txt', changesOf({ status: 200, body: changesWith(repo.dir, ['untracked.txt']) }));
    expect(result).toEqual({ status: 200, body: { path: 'untracked.txt', kind: 'text', head: '', work: 'new\n' } });
  });

  it('returns work null for a listed file deleted on disk', async () => {
    await writeFile(join(repo.dir, 'to-delete.txt'), 'gone soon\n');
    await repo.git('add', 'to-delete.txt');
    await repo.git('commit', '-q', '-m', 'add to-delete.txt');
    await unlink(join(repo.dir, 'to-delete.txt'));
    const result = await getConversationFileVersions('c1', 'to-delete.txt', changesOf({ status: 200, body: changesWith(repo.dir, ['to-delete.txt']) }));
    expect(result).toEqual({ status: 200, body: { path: 'to-delete.txt', kind: 'text', head: 'gone soon\n', work: null } });
  });

  it("returns kind unsupported for a binary file", async () => {
    const result = await getConversationFileVersions('c1', 'bin.dat', changesOf({ status: 200, body: changesWith(repo.dir, ['bin.dat']) }));
    expect(result).toEqual({ status: 200, body: { path: 'bin.dat', kind: 'unsupported' } });
  });

  it('rejects a listed symlink whose target is outside the repo with PATH_OUTSIDE_ROOT', async () => {
    await writeFile(join(outsideDir, 'secret.txt'), 'outside\n');
    await symlink(join(outsideDir, 'secret.txt'), join(repo.dir, 'escape.txt'));
    const code = await codeOf(
      getConversationFileVersions('c1', 'escape.txt', changesOf({ status: 200, body: changesWith(repo.dir, ['escape.txt']) })),
    );
    expect(code).toBe('PATH_OUTSIDE_ROOT');
  });
});
