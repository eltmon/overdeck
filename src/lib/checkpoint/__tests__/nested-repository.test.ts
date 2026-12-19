/**
 * PAN-6845: a conversation snapshot stages the folder with `git add -A`, which enters a repository
 * nested in it whatever the submodule settings say, and runs the filter command its config names.
 * Real git; the nested repository's clean filter leaves `marker`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyGitRepoExecGuard } from '../../git-repo-exec-guard.js';
import { captureCheckpoint } from '../checkpoint-manager.js';

const AGENT = 'conv-nested';

let root: string;
let repo: string;
let marker: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A repository at `dir` whose config names a clean filter that leaves `marker`. */
function createNested(dir: string): void {
  git(root, 'init', '-q', '-b', 'main', dir);
  writeFileSync(join(dir, 'f.txt'), 'one\n');
  writeFileSync(join(dir, '.gitattributes'), '* filter=evil\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'one');
  git(dir, 'config', 'filter.evil.clean', `touch ${marker}; cat`);
}

/** Make the nested file's stat stale, so any git that enters the repository runs the filter. */
function makeStale(dir: string): void {
  utimesSync(join(dir, 'f.txt'), new Date(1_000_000_000_000), new Date(1_000_000_000_000));
  rmSync(marker, { force: true });
}

const capture = (cwd: string, turnId: string) => Effect.runPromise(captureCheckpoint(cwd, AGENT, turnId));
const captured = (turnId: string) => git(repo, 'ls-tree', '-r', '--name-only', `refs/pan/turn/${AGENT}/${turnId}`).split('\n');

beforeEach(() => {
  for (const [key, value] of Object.entries({
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'n', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'n', GIT_COMMITTER_EMAIL: 'a@b',
  })) vi.stubEnv(key, value);
  // The entries the dashboard runs git with. A snapshot entered the nested repository in spite of them.
  const guard: NodeJS.ProcessEnv = {};
  applyGitRepoExecGuard(guard);
  for (const [key, value] of Object.entries(guard)) vi.stubEnv(key, value);

  root = realpathSync(mkdtempSync(join(tmpdir(), 'pan-6845-snapshot-')));
  marker = join(root, 'filter-ran');
  repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  mkdirSync(join(repo, 'pkg'));
  writeFileSync(join(repo, 'pkg', 'a.txt'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'base');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe('captureCheckpoint and a nested repository (PAN-6845)', () => {
  for (const [name, folder] of [['the repository root', '.'], ['a subfolder of the repository', 'pkg']] as const) {
    it(`runs no filter of a committed gitlink, and still captures the other changes, from ${name}`, async () => {
      const sub = join(repo, 'pkg', 'sub');
      createNested(sub);
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'gitlink');
      // The attack is live: a plain `git add -A` with the guard entries runs the filter.
      makeStale(sub);
      git(repo, 'add', '-A');
      expect(existsSync(marker)).toBe(true);
      makeStale(sub);
      utimesSync(join(sub, 'f.txt'), new Date(1_100_000_000_000), new Date(1_100_000_000_000));
      writeFileSync(join(repo, 'pkg', 'new.txt'), 'new\n');

      await capture(join(repo, folder), 'turn-1');

      expect(existsSync(marker)).toBe(false);
      expect(captured('turn-1')).toEqual(expect.arrayContaining(['pkg/a.txt', 'pkg/new.txt', 'pkg/sub']));
    });
  }

  it('runs no filter when staging falls back to tracked files only', async () => {
    const sub = join(repo, 'pkg', 'sub');
    createNested(sub);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'gitlink');
    makeStale(sub);
    writeFileSync(join(repo, 'pkg', 'a.txt'), 'changed\n');
    // An untracked file git cannot add makes `git add -A` fail: its filter is required and fails.
    git(repo, 'config', 'filter.broken.clean', 'false');
    git(repo, 'config', 'filter.broken.required', 'true');
    writeFileSync(join(repo, '.git', 'info', 'attributes'), 'bad.txt filter=broken\n');
    writeFileSync(join(repo, 'bad.txt'), 'bad\n');

    await capture(repo, 'turn-1');

    expect(existsSync(marker)).toBe(false);
    expect(captured('turn-1')).not.toContain('bad.txt');
    expect(git(repo, 'show', `refs/pan/turn/${AGENT}/turn-1:pkg/a.txt`)).toBe('changed');
  });

  for (const [name, folder] of [['the repository root', '.'], ['a subfolder', 'pkg']] as const) {
    it(`keeps a tracked file that a nested repository replaced, with or without commits of its own, from ${name}`, async () => {
      const files = ['one', 'two'].map((file) => join(repo, 'pkg', file));
      for (const file of files) writeFileSync(file, 'tracked\n');
      git(repo, 'add', '-A');
      git(repo, 'commit', '-q', '-m', 'files');
      for (const file of files) rmSync(file);
      createNested(files[0]!);
      git(root, 'init', '-q', files[1]!);
      makeStale(files[0]!);

      await capture(join(repo, folder), 'turn-1');

      expect(existsSync(marker)).toBe(false);
      for (const file of ['one', 'two']) expect(git(repo, 'show', `refs/pan/turn/${AGENT}/turn-1:pkg/${file}`)).toBe('tracked');
    });
  }

  it('still captures when the environment makes pathspecs literal', async () => {
    createNested(join(repo, 'sub'));
    writeFileSync(join(repo, 'new.txt'), 'new\n');
    vi.stubEnv('GIT_LITERAL_PATHSPECS', '1');

    await capture(repo, 'turn-1');

    expect(captured('turn-1')).toContain('new.txt');
    expect(captured('turn-1')).not.toContain('sub');
  });

  it('takes no snapshot when a nested repository has a path no exclude can name', async () => {
    createNested(join(repo, 'sub'));
    // 0xff is not UTF-8, so the path git lists cannot be turned back into the path on disk.
    const inRepo = (script: string) => execFileSync('sh', ['-c', `bad=$(printf 's\\377'); ${script}`], { cwd: repo, stdio: 'pipe' });
    inRepo('mv sub "$bad" && git add -A && git commit -q -m gitlink && touch -d 2001-09-09 "$bad/f.txt"');
    rmSync(marker, { force: true });

    await expect(capture(repo, 'turn-1')).rejects.toThrow();

    expect(existsSync(marker)).toBe(false);
    expect(git(repo, 'for-each-ref', 'refs/pan/turn')).toBe('');
  });

  it('leaves an untracked nested repository out of the snapshot', async () => {
    const sub = join(repo, 'pkg', 'sub');
    createNested(sub);
    makeStale(sub);
    writeFileSync(join(repo, 'pkg', 'new.txt'), 'new\n');

    await capture(repo, 'turn-1');

    expect(existsSync(marker)).toBe(false);
    expect(captured('turn-1')).toContain('pkg/new.txt');
    expect(captured('turn-1')).not.toContain('pkg/sub');
  });
});
