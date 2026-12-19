import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PanRpcError, type ExplorerEntry } from '@overdeck/contracts';
import { listDir, readFile as readExplorerFile } from '../read.js';
import type { ExplorerRoot } from '../roots.js';
import { diskSignature } from '../signature.js';
import { makeFixtureRepo, type FixtureRepo } from './fixture-repo.js';

let repo: FixtureRepo;
let plainDir: string;

function rootAt(absPath: string, writable = true): ExplorerRoot {
  return { kind: 'issue', id: 'issue:PAN-1', absPath, writable, projectKey: 'p', defaultBranch: 'main' };
}

function byName(entries: readonly ExplorerEntry[], name: string): ExplorerEntry | undefined {
  return entries.find((e) => e.name === name);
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

beforeAll(async () => {
  repo = await makeFixtureRepo({
    '.gitignore': 'node_modules/\n*.log\n',
    'a.txt': 'alpha\n',
    'b.log': 'log\n',
    'src/x.ts': 'export {};\n',
    'src/y.ts': 'export {};\n',
    'node_modules/pkg/index.js': 'module.exports = 1;\n',
    'bin.dat': 'abcd\0efgh',
    'big.txt': 'twenty bytes of text',
  });
  repo.dir = await realpath(repo.dir);
  await symlink('a.txt', join(repo.dir, 'link'));
  plainDir = await mkdtemp(join(tmpdir(), 'explorer-plain-'));
  await writeFile(join(plainDir, 'q.log'), 'q');
});

afterAll(async () => {
  await repo.cleanup();
  await rm(plainDir, { recursive: true, force: true });
});

describe('listDir', () => {
  it('lists the root with kinds, root-relative paths and ignore flags', async () => {
    const result = await listDir(rootAt(repo.dir), '');
    expect(result.truncated).toBe(false);
    expect(result.absPath).toBe(repo.dir);
    expect(byName(result.entries, 'a.txt')).toMatchObject({ path: 'a.txt', kind: 'file', size: 6, ignored: false });
    expect(byName(result.entries, 'b.log')).toMatchObject({ path: 'b.log', kind: 'file', ignored: true });
    expect(byName(result.entries, 'node_modules')).toMatchObject({ path: 'node_modules', kind: 'dir', ignored: true });
    expect(byName(result.entries, 'src')).toMatchObject({ path: 'src', kind: 'dir', ignored: false });
    expect(byName(result.entries, 'link')).toMatchObject({ path: 'link', kind: 'symlink', ignored: false });
    expect(byName(result.entries, 'src')?.size).toBeUndefined();
  });

  it('marks every entry of an ignored directory ignored', async () => {
    const result = await listDir(rootAt(repo.dir), 'node_modules');
    expect(result.entries).toEqual([expect.objectContaining({ name: 'pkg', path: 'node_modules/pkg', ignored: true })]);
  });

  it('stops at maxEntries and reports truncation', async () => {
    const result = await listDir(rootAt(repo.dir), 'src', { maxEntries: 1 });
    expect(result.entries).toHaveLength(1);
    expect(result.truncated).toBe(true);
  });

  it('flags nothing outside a git repository', async () => {
    const result = await listDir(rootAt(plainDir), '');
    expect(result.entries.map((e) => [e.name, e.ignored])).toEqual([['q.log', false]]);
  });

  it('rejects a missing directory with NOT_FOUND', async () => {
    expect(await codeOf(listDir(rootAt(repo.dir), 'missing'))).toBe('NOT_FOUND');
  });
});

describe('readFile (explorer service)', () => {
  it('reads text with its signature and language', async () => {
    const result = await readExplorerFile(rootAt(repo.dir), 'a.txt');
    expect(result).toMatchObject({ kind: 'text', text: 'alpha\n', size: 6, lang: 'plaintext', writable: true });
    expect(result.signature).toBe(diskSignature('alpha\n'));
    expect((await readExplorerFile(rootAt(repo.dir), 'src/x.ts')).lang).toBe('typescript');
  });

  it('classifies a file with a NUL byte as binary', async () => {
    const result = await readExplorerFile(rootAt(repo.dir), 'bin.dat');
    expect(result.kind).toBe('binary');
    expect(result.text).toBeUndefined();
    expect(result.signature).toBe('');
  });

  it('classifies a file over largeTextBytes as large-text', async () => {
    const result = await readExplorerFile(rootAt(repo.dir), 'big.txt', { largeTextBytes: 10 });
    expect(result.kind).toBe('large-text');
    expect(result.text).toBeUndefined();
    expect(result.size).toBe(20);
  });

  it('reports a read-only root as not writable', async () => {
    expect((await readExplorerFile(rootAt(repo.dir, false), 'a.txt')).writable).toBe(false);
  });

  it('reads the committed version with ref HEAD', async () => {
    await writeFile(join(repo.dir, 'a.txt'), 'changed on disk\n');
    await writeFile(join(repo.dir, 'untracked.txt'), 'new\n');
    const head = await readExplorerFile(rootAt(repo.dir), 'a.txt', { ref: 'HEAD' });
    expect(head).toMatchObject({ kind: 'text', text: 'alpha\n', size: 6, mtimeMs: 0, writable: false });
    expect(head.signature).toBe(diskSignature('alpha\n'));
    const untracked = await readExplorerFile(rootAt(repo.dir), 'untracked.txt', { ref: 'HEAD' });
    expect(untracked).toMatchObject({ kind: 'text', text: '', size: 0, writable: false });
    const binary = await readExplorerFile(rootAt(repo.dir), 'bin.dat', { ref: 'HEAD' });
    expect(binary.kind).toBe('binary');
  });

  it('rejects a directory with NOT_FOUND', async () => {
    expect(await codeOf(readExplorerFile(rootAt(repo.dir), 'src'))).toBe('NOT_FOUND');
  });

  it('rejects a missing file with NOT_FOUND', async () => {
    expect(await codeOf(readExplorerFile(rootAt(repo.dir), 'nope.txt'))).toBe('NOT_FOUND');
  });
});

describe('readFile at a commit ref (PAN-6706)', () => {
  let firstSha: string;
  let secondSha: string;

  beforeAll(async () => {
    firstSha = (await repo.git('rev-parse', 'HEAD')).trim();
    await writeFile(join(repo.dir, 'a.txt'), 'beta\n');
    await writeFile(join(repo.dir, 'second-only.txt'), 'second\n');
    await repo.git('add', '-A');
    await repo.git('commit', '-q', '-m', 'second');
    secondSha = (await repo.git('rev-parse', 'HEAD')).trim();
  });

  async function errorOf(promise: Promise<unknown>): Promise<PanRpcError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(PanRpcError);
      return error as PanRpcError;
    }
    throw new Error('expected a rejection');
  }

  it('reads the file as it was at the first commit, not its later content', async () => {
    const result = await readExplorerFile(rootAt(repo.dir), 'a.txt', { ref: firstSha });
    expect(result).toMatchObject({ kind: 'text', text: 'alpha\n', writable: false, mtimeMs: 0 });
    const atSecond = await readExplorerFile(rootAt(repo.dir), 'a.txt', { ref: secondSha });
    expect(atSecond).toMatchObject({ kind: 'text', text: 'beta\n' });
  });

  it('rejects a 40-character sha the repo does not contain with REF_NOT_FOUND', async () => {
    expect(await codeOf(readExplorerFile(rootAt(repo.dir), 'a.txt', { ref: 'f'.repeat(40) }))).toBe('REF_NOT_FOUND');
  });

  it('rejects ref "main" with INVALID_TARGET', async () => {
    expect(await codeOf(readExplorerFile(rootAt(repo.dir), 'a.txt', { ref: 'main' }))).toBe('INVALID_TARGET');
  });

  it('rejects a path added only in the second commit, read at the first commit, with NOT_FOUND', async () => {
    const error = await errorOf(readExplorerFile(rootAt(repo.dir), 'second-only.txt', { ref: firstSha }));
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toContain("doesn't exist at");
    expect(error.message).toContain(firstSha.slice(0, 7));
  });

  it('rejects a folder path with NOT_FOUND', async () => {
    const error = await errorOf(readExplorerFile(rootAt(repo.dir), 'src', { ref: secondSha }));
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toContain("doesn't exist at");
    expect(error.message).toContain(secondSha.slice(0, 7));
  });
});

describe('readFile at a commit ref in a polyrepo sub-repo (PAN-6706 review)', () => {
  const execFileAsync = promisify(execFile);
  const wrappers: string[] = [];

  afterAll(async () => {
    while (wrappers.length > 0) await rm(wrappers.pop()!, { recursive: true, force: true });
  });

  /** A wrapper directory (a git repo itself, or a plain directory) holding an unrelated nested repo `sub/`. */
  async function makeWrapperWithSubRepo(wrapperIsGitRepo: boolean): Promise<{ wrapper: string; subFirstSha: string }> {
    const wrapper = await realpath(await mkdtemp(join(tmpdir(), 'explorer-polyrepo-')));
    wrappers.push(wrapper);
    if (wrapperIsGitRepo) await execFileAsync('git', ['init', '-q', '-b', 'main'], { cwd: wrapper });
    const sub = join(wrapper, 'sub');
    await mkdir(sub, { recursive: true });
    const git = async (...args: string[]) => execFileAsync('git', args, { cwd: sub });
    await git('init', '-q', '-b', 'main');
    await git('config', 'user.name', 't');
    await git('config', 'user.email', 't@example.com');
    await git('config', 'commit.gpgsign', 'false');
    await writeFile(join(sub, 'a.txt'), 'alpha\n');
    await git('add', '-A');
    await git('commit', '-q', '-m', 'init');
    const { stdout } = await git('rev-parse', 'HEAD');
    const subFirstSha = stdout.trim();
    await writeFile(join(sub, 'a.txt'), 'beta\n');
    await git('commit', '-q', '-am', 'second');
    return { wrapper, subFirstSha };
  }

  it.each([
    ['the wrapper is not a git repository', false],
    ['the wrapper is its own unrelated git repository', true],
  ])('reads the sub-repo file at its own commit when %s', async (_label, wrapperIsGitRepo) => {
    const { wrapper, subFirstSha } = await makeWrapperWithSubRepo(wrapperIsGitRepo);
    const result = await readExplorerFile(rootAt(wrapper), 'sub/a.txt', { ref: subFirstSha });
    expect(result).toMatchObject({ kind: 'text', text: 'alpha\n', writable: false, mtimeMs: 0 });
  });

  it('reads the sub-repo file at HEAD too, not the wrapper', async () => {
    const { wrapper } = await makeWrapperWithSubRepo(false);
    const result = await readExplorerFile(rootAt(wrapper), 'sub/a.txt', { ref: 'HEAD' });
    expect(result).toMatchObject({ kind: 'text', text: 'beta\n' });
  });
});
