/**
 * PAN-7276: a snapshot starts from a copy of the worktree's own index, so it reads only the files that
 * changed, and holds the same tree as one that starts from a new index and reads them all. Real git, in a
 * linked worktree of a registered project. The clean filter writes down every file that git reads.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { captureCheckpoint } from '../checkpoint-manager.js';

/** A whole second long ago, so no file looks as if it changed while the index was written. */
const LONG_AGO = 1_700_000_000;

let root: string;
let checkout: string;
let tree: string;
let readLog: string;
let snapshots = 0;

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
const write = (path: string, content: string, dir = tree) => writeFileSync(join(dir, path), content);
const gitDir = () => git(tree, ['rev-parse', '--absolute-git-dir']);

/** The index and the name and size of every file in the repository's git dir, without objects and refs. */
function gitFolder(): { index: string | null; files: string[] } {
  const index = join(gitDir(), 'index');
  const files = (readdirSync(join(checkout, '.git'), { recursive: true }) as string[])
    .filter((path) => !/^(objects|refs|logs)(\/|$)/.test(path))
    .map((path) => `${path} ${statSync(join(checkout, '.git', path)).size}`)
    .sort();
  return { index: existsSync(index) && statSync(index).isFile() ? `${statSync(index).mtimeMs} ${readFileSync(index, 'base64')}` : null, files };
}

/** The tree of a new index that starts from HEAD and reads every file: how a snapshot was taken before. */
function treeOfNewIndex(cwd: string): string {
  const env = { ...process.env, GIT_INDEX_FILE: join(root, `new-index-${snapshots}`) };
  if (git(cwd, ['for-each-ref', '--count=1', 'refs/heads'])) git(cwd, ['read-tree', 'HEAD'], env);
  const nested = existsSync(join(tree, 'sub', '.git')) ? [':(top,exclude)sub'] : [];
  git(cwd, ['add', '-A', '--', '.', ...nested], env);
  return git(cwd, ['write-tree'], env);
}

/** Takes a snapshot, and checks that its tree is right and that nothing but objects and refs came into the git dir. */
async function snapshot(cwd = tree): Promise<{ read: string[]; show: (path: string) => string }> {
  const id = `turn-${snapshots += 1}`;
  const before = gitFolder();
  rmSync(readLog, { force: true });
  await Effect.runPromise(captureCheckpoint(cwd, 'conv-1', id));
  const read = existsSync(readLog) ? [...new Set(readFileSync(readLog, 'utf8').split('\n').filter(Boolean))].sort() : [];
  expect(gitFolder()).toEqual(before);
  expect(git(cwd, ['rev-parse', `refs/pan/turn/conv-1/${id}^{tree}`])).toBe(treeOfNewIndex(cwd));
  return { read, show: (path) => git(cwd, ['show', `refs/pan/turn/conv-1/${id}:${path}`]) };
}

beforeEach(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-7276-')));
  readLog = join(root, 'read.log');
  checkout = join(root, 'checkout');
  tree = join(checkout, 'workspaces', 'feature-pan-1');
  mkdirSync(join(root, 'home'));
  vi.stubEnv('OVERDECK_HOME', join(root, 'home'));
  writeFileSync(join(root, 'home', 'projects.yaml'), JSON.stringify({ projects: { p: { name: 'p', path: checkout } } }));

  const sub = join(root, 'sub');
  git(root, ['init', '-q', '-b', 'main', sub]);
  git(sub, ['commit', '-q', '--allow-empty', '-m', 'one']);
  git(root, ['init', '-q', '-b', 'main', checkout]);
  git(checkout, ['config', 'filter.seen.clean', `echo %f >> '${readLog}'; cat`]);
  mkdirSync(join(checkout, 'pkg'));
  for (const name of ['same.txt', 'edited.txt', 'removed.txt', 'other.txt', 'pkg/same.txt', 'pkg/edited.txt']) write(name, `${name}\n`, checkout);
  write('.gitattributes', '*.txt filter=seen\n', checkout);
  write('.gitignore', '*.log\nworkspaces/\n', checkout);
  for (const path of ['.gitkeep', 'pkg/.gitkeep']) write(path, '', checkout);
  git(checkout, ['add', '-A']);
  git(checkout, ['update-index', '--add', '--cacheinfo', `160000,${git(sub, ['rev-parse', 'HEAD'])},sub`]);
  git(checkout, ['commit', '-q', '-m', 'base']);
  git(checkout, ['worktree', 'add', '-q', '-b', 'feature/pan-1', tree]);
  for (const path of git(tree, ['ls-files', '*.txt', '.git*']).split('\n')) utimesSync(join(tree, path), LONG_AGO, LONG_AGO);
  git(tree, ['update-index', '--refresh']);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('a snapshot that starts from the worktree\'s own index (PAN-7276)', () => {
  it('reads only the files that changed', async () => {
    expect((await snapshot()).read).toEqual([]);
    write('edited.txt', 'two\n');
    write('new.txt', 'new\n');
    rmSync(join(tree, 'removed.txt'));
    const { read, show } = await snapshot();
    expect(read).toEqual(['edited.txt', 'new.txt']);
    expect(show('edited.txt')).toBe('two');
  });

  it('reads only the files that changed in a repository no project registers', async () => {
    writeFileSync(join(root, 'home', 'projects.yaml'), '{}');
    write('edited.txt', 'two\n');
    expect((await snapshot()).read).toEqual(['edited.txt']);
  });

  it.each(['.', 'pkg'])('takes staged changes for what is in the folder, from %s', async (folder) => {
    write('edited.txt', 'staged\n');
    write('pkg/edited.txt', 'staged\n');
    write('forced.log', 'ignored\n');
    write('pkg/forced.log', 'ignored\n');
    git(tree, ['add', '-f', 'edited.txt', 'pkg/edited.txt', 'forced.log', 'pkg/forced.log']);
    write('pkg/edited.txt', 'after\n');
    git(tree, ['rm', '-q', '--cached', 'removed.txt']);
    write('later.txt', 'later\n');
    git(tree, ['add', '-N', 'later.txt']);
    const { read } = await snapshot(join(tree, folder));
    expect(read).toContain('pkg/edited.txt');
    expect(read).not.toContain('same.txt');
    expect(read).not.toContain('pkg/same.txt');
  });

  it.each([
    ['.', 'on disk'], ['.', 'deleted'], ['pkg', 'on disk'], ['pkg', 'deleted'],
  ] as const)('holds an empty file that git add -N marked, from %s, with the files %s', async (folder, state) => {
    // The mark goes with the id of an empty file, so the entry of a file that is empty in HEAD looks the same as before.
    git(tree, ['rm', '-q', '--cached', '.gitkeep', 'pkg/.gitkeep']);
    git(tree, ['add', '-N', '.gitkeep', 'pkg/.gitkeep']);
    if (state === 'deleted') for (const path of ['.gitkeep', 'pkg/.gitkeep']) rmSync(join(tree, path));
    write('pkg/edited.txt', 'two\n');
    const { read, show } = await snapshot(join(tree, folder));
    expect(read).toEqual(['pkg/edited.txt']);
    if (folder === 'pkg' || state === 'on disk') expect(show('.gitkeep')).toBe('');
  });

  it('keeps an ignored file out that is staged for removal from the index', async () => {
    git(tree, ['rm', '-q', '--cached', 'removed.txt']);
    appendFileSync(join(tree, '.gitignore'), 'removed.txt\n');
    expect((await snapshot()).show('removed.txt')).toBe('removed.txt');
  });

  it.each(['.', 'pkg'])('takes a file with a merge conflict for what is in the folder, from %s', async (folder) => {
    for (const [branch, text] of [['theirs', 'theirs\n'], ['feature/pan-1', 'ours\n']] as const) {
      git(tree, branch === 'theirs' ? ['checkout', '-q', '-b', branch] : ['checkout', '-q', branch]);
      write('edited.txt', text);
      write('pkg/edited.txt', text);
      git(tree, ['commit', '-q', '-am', branch]);
    }
    expect(() => git(tree, ['merge', '-q', 'theirs'])).toThrow();
    expect(git(tree, ['ls-files', '-u'])).not.toBe('');
    expect((await snapshot(join(tree, folder))).read).not.toContain('same.txt');
  });

  it('adds no part of a split index to the git folder', async () => {
    git(tree, ['config', 'core.splitIndex', 'true']);
    git(tree, ['update-index', '--split-index']);
    write('edited.txt', 'two\n');
    git(tree, ['add', 'edited.txt']);
    expect(readdirSync(gitDir()).filter((name) => name.startsWith('sharedindex.'))).not.toHaveLength(0);
    const { read, show } = await snapshot();
    expect(read).toEqual(['edited.txt']);
    expect(show('edited.txt')).toBe('two');
  });

  it.each([
    ['is not checked out', () => {}],
    ['has no folder', () => rmSync(join(tree, 'sub'), { recursive: true })],
    ['moved', () => checkOutSubmodule()],
    ['moved, and the move is staged', () => { checkOutSubmodule(); git(tree, ['add', 'sub']); }],
  ] as const)('holds the same pointer for a submodule that %s', async (_state, arrange) => {
    arrange();
    write('edited.txt', 'two\n');
    expect((await snapshot()).read).toEqual(['edited.txt']);
  });

  it('keeps the line endings of an unchanged file whose attributes ask for others; the old way changed them', async () => {
    for (const [path, content] of [['crlf.java', 'a\r\n'], ['.gitattributes', '*.java text\n']] as const) {
      write(path, content);
      utimesSync(join(tree, path), LONG_AGO, LONG_AGO);
      git(tree, ['add', path]);
    }
    git(tree, ['commit', '-q', '-m', 'attributes']);
    await Effect.runPromise(captureCheckpoint(tree, 'conv-1', 'turn-crlf'));
    expect(git(tree, ['rev-parse', 'refs/pan/turn/conv-1/turn-crlf^{tree}'])).toBe(git(tree, ['rev-parse', 'HEAD^{tree}']));
    expect(treeOfNewIndex(tree)).not.toBe(git(tree, ['rev-parse', 'HEAD^{tree}']));
  });

  it('sees an edit of the same size in the second in which the index was written', async () => {
    // All times are set, so the case does not depend on how fast the test runs. Only the change time cannot be set.
    git(tree, ['config', 'core.trustctime', 'false']);
    const second = LONG_AGO + 60;
    write('edited.txt', 'one\n');
    utimesSync(join(tree, 'edited.txt'), second, second);
    git(tree, ['add', 'edited.txt']);
    git(tree, ['commit', '-q', '-m', 'one']);
    utimesSync(join(gitDir(), 'index'), second + 0.7, second + 0.7);
    write('edited.txt', 'two\n');
    utimesSync(join(tree, 'edited.txt'), second, second);
    const { read, show } = await snapshot();
    expect(show('edited.txt')).toBe('two');
    expect(read).toEqual(['edited.txt']);
  });
});

function checkOutSubmodule(): void {
  const sub = join(tree, 'sub');
  git(root, ['clone', '-q', join(root, 'sub'), sub]);
  git(sub, ['commit', '-q', '--allow-empty', '-m', 'two']);
}

describe('a snapshot that reads every file, as before (PAN-7276)', () => {
  const warnings = () => vi.mocked(console.warn).mock.calls.map(([line]) => String(line)).filter((line) => line.includes(tree));
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

  it.each([
    ['--assume-unchanged', () => write('edited.txt', 'two\n')],
    ['--skip-worktree', () => write('edited.txt', 'two\n')],
    ['--skip-worktree', () => rmSync(join(tree, 'edited.txt'))],
  ] as const)('is taken when a file is marked %s, and the log says so once', async (mark, change) => {
    git(tree, ['update-index', mark, 'edited.txt']);
    change();
    expect((await snapshot()).read).toContain('same.txt');
    expect((await snapshot()).read).toContain('same.txt');
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain('assume-unchanged or skip-worktree');
  });

  it.each([
    ['missing', (index: string) => rmSync(index)],
    ['damaged', (index: string) => writeFileSync(index, 'no index')],
    ['a pipe', (index: string) => { rmSync(index); execFileSync('mkfifo', [index]); }],
  ] as const)('is taken when the index is %s', async (_state, breakIndex) => {
    breakIndex(join(gitDir(), 'index'));
    write('edited.txt', 'two\n');
    const { read, show } = await snapshot();
    expect(read).toContain('same.txt');
    expect(show('edited.txt')).toBe('two');
    expect(warnings()).toHaveLength(1);
  });

  it('is taken when an empty file has a name that is not UTF-8', async () => {
    writeFileSync(Buffer.concat([Buffer.from(`${tree}/pkg/`), Buffer.from([0xff])]), '');
    git(tree, ['add', '-A']);
    git(tree, ['commit', '-q', '-m', 'name']);
    expect((await snapshot()).read).toContain('same.txt');
    expect(warnings()).toHaveLength(1);
  });

  it('is taken in a repository without a commit', async () => {
    checkout = join(root, 'empty');
    tree = checkout;
    git(root, ['init', '-q', '-b', 'main', checkout]);
    write('staged.txt', 'staged\n');
    git(tree, ['add', '-A']);
    rmSync(join(tree, 'staged.txt'));
    write('new.txt', 'new\n');
    expect((await snapshot()).show('new.txt')).toBe('new');
  });
});
