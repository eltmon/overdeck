/** PAN-7775: git refuses one of two fetches in the same clone. It is tried again, and no other failure is. */
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { holdRefLock } from '../../../../tests/helpers/held-ref-lock.js';
import { fetchAgain } from '../fetch-again.js';

describe('with real git', () => {
  let root: string;
  let clone: string;
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const fetchOnce = vi.fn((...refs: string[]) => promisify(execFile)('git', ['fetch', '-q', 'origin', ...refs], { cwd: clone }));

  beforeEach(() => {
    for (const [name, value] of Object.entries({
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
    })) vi.stubEnv(name, value);
    root = mkdtempSync(join(tmpdir(), 'fetch-again-'));
    const [origin, seed] = [join(root, 'origin.git'), join(root, 'seed')];
    // An apostrophe, because git writes it into its message as it is.
    clone = join(root, "my clone's");
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'clone', '-q', origin, seed);
    git(seed, 'commit', '-q', '--allow-empty', '-m', 'one');
    git(seed, 'push', '-q', 'origin', 'HEAD:main');
    git(root, 'clone', '-q', origin, clone);
    git(seed, 'commit', '-q', '--allow-empty', '-m', 'two');
    git(seed, 'push', '-q', 'origin', 'HEAD:main');
    fetchOnce.mockClear();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('brings the ref when another git lets its lock go in time', async () => {
    const lock = holdRefLock(join(clone, '.git'), 'refs/remotes/origin/main');
    try {
      await fetchAgain(() => fetchOnce('main'));
      expect(fetchOnce).toHaveBeenCalledTimes(2);
      await expect(fetchOnce.mock.results[0]!.value).rejects.toThrow(/main\.lock': File exists/);
      expect(git(clone, 'log', '-1', '--format=%s', 'origin/main')).toBe('two');
    } finally {
      lock.end();
    }
  });

  it('says at once that there is no such branch', async () => {
    await expect(fetchAgain(() => fetchOnce('none'))).rejects.toThrow("couldn't find remote ref none");
    expect(fetchOnce).toHaveBeenCalledTimes(1);
  });
});

describe('the refusals of git', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const REF = "error: cannot lock ref 'refs/remotes/origin/main': ";

  it.each([
    [`${REF}is at 0e4bfdc1c61f but expected eceb30e08df3`, 5],
    [`${REF}reference already exists`, 5],
    ["error: cannot lock ref 'refs/remotes/origin/it's': is at 0e4bfdc1c61f but expected eceb30e08df3", 5],
    [`${REF}Unable to create '/c/.git/refs/remotes/origin/main.lock': File exists.`, 5],
    ["error: cannot lock ref 'refs/remotes/origin/a/b': 'refs/remotes/origin/a' exists; cannot create 'refs/remotes/origin/a/b'", 1],
    ["fatal: Unable to create '/c/.git/refs/remotes/origin/main.lock': Permission denied", 1],
    ['fatal: unable to access: Could not resolve host: github.com', 1],
  ])('%s: %i tries, and the last one is thrown as it came', async (text, tries) => {
    for (const refusal of [new Error(`Command failed: git fetch\n${text}`), Object.assign(new Error('Command failed'), { stderr: text })]) {
      const run = vi.fn(async () => { throw refusal; });
      const ended = fetchAgain(run).catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await ended).toBe(refusal);
      expect(run).toHaveBeenCalledTimes(tries);
    }
  });
});
