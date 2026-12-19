/**
 * Lift a hidden Deft Directive install around a git operation (PAN-4820 WI-4).
 *
 * `git rebase` and `git merge` abort when the target branch changed a
 * `--skip-worktree` file, and Deft's pre-push hook refuses Overdeck's own
 * pushes. So for the duration of a rebase or sync-main, the hidden tracked
 * files go back to their HEAD content and the worktree hooks path is unset.
 * Afterwards the install's bytes go back on top: unchanged when the file's
 * base did not move, else a three-way `git merge-file` of the new HEAD, the
 * old base, and the install's bytes. A conflict keeps the install's bytes and
 * is recorded in `snapshot.liftConflicts`.
 *
 * Created paths stay hidden by the worktree exclude file throughout. A target
 * that now tracks one of them is refused: switch the issue back to Overdeck.
 *
 * PAN-6702: a caller that passes its trusted git environment (`trustedGitEnv`)
 * gets every git command here run with it, and no config write: `fn` receives
 * that environment with `core.hooksPath` overridden through `GIT_CONFIG_*` to
 * the value the repository has without its worktree config. Git writes config
 * by renaming a lock file over it, and a host rename over a file an isolated
 * agent's sandbox mounts read-only detaches that mount.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { editGitConfig } from '../git/config-in-place.js';
import { readDeftSnapshot, writeDeftSnapshot } from './install-snapshot.js';

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 64 * 1024 * 1024;

export class DeftLiftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeftLiftError';
  }
}

const envOption = (env: NodeJS.ProcessEnv | undefined) => (env ? { env } : {});

async function git(worktree: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return (await execFileAsync('git', args, { cwd: worktree, maxBuffer: MAX_BUFFER, ...envOption(env) })).stdout;
}

async function gitBytes(worktree: string, args: string[], env?: NodeJS.ProcessEnv): Promise<Buffer> {
  return (await execFileAsync('git', args, { cwd: worktree, encoding: 'buffer', maxBuffer: MAX_BUFFER, ...envOption(env) })).stdout;
}

async function gitSucceeds(worktree: string, args: string[], env?: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await execFileAsync('git', args, { cwd: worktree, ...envOption(env) });
    return true;
  } catch {
    return false;
  }
}

/** `env` plus one `GIT_CONFIG_*` entry, which outranks every config file. */
export function withGitConfigEntry(env: NodeJS.ProcessEnv, key: string, value: string): NodeJS.ProcessEnv {
  const count = Number(env.GIT_CONFIG_COUNT ?? '0');
  const base = Number.isInteger(count) && count > 0 ? count : 0;
  return { ...env, [`GIT_CONFIG_KEY_${base}`]: key, [`GIT_CONFIG_VALUE_${base}`]: value, GIT_CONFIG_COUNT: String(base + 1) };
}

/**
 * The `core.hooksPath` the repository has without its worktree config: the last value from any
 * other scope (an environment `GIT_CONFIG_*` entry included), else the common dir's `hooks`.
 */
async function hooksPathWithoutWorktreeConfig(worktree: string, env: NodeJS.ProcessEnv): Promise<string> {
  let lines: string[] = [];
  try {
    lines = (await git(worktree, ['config', '--show-scope', '--get-all', 'core.hooksPath'], env)).split('\n').filter(Boolean);
  } catch { /* exit 1: not set in any scope */ }
  const kept = lines.filter((line) => !line.startsWith('worktree\t')).map((line) => line.slice(line.indexOf('\t') + 1));
  if (kept.length > 0) return kept[kept.length - 1]!;
  return (await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'], env)).trim() + '/hooks';
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** `git merge-file -p current base other`: the merged bytes, or null on conflict. */
async function mergeThreeWay(worktree: string, path: string, current: Buffer, base: Buffer, other: Buffer, env?: NodeJS.ProcessEnv): Promise<Buffer | null> {
  const dir = join(worktree, '.overdeck', 'deft-lift');
  await mkdir(dir, { recursive: true });
  const stem = createHash('sha256').update(path).digest('hex').slice(0, 16);
  const files = { current: join(dir, `${stem}.current`), base: join(dir, `${stem}.base`), other: join(dir, `${stem}.other`) };
  await Promise.all([writeFile(files.current, current), writeFile(files.base, base), writeFile(files.other, other)]);
  try {
    const { stdout } = await execFileAsync('git', ['merge-file', '-p', files.current, files.base, files.other], {
      cwd: worktree,
      encoding: 'buffer',
      maxBuffer: MAX_BUFFER,
      ...envOption(env),
    });
    return stdout;
  } catch (error) {
    // A positive exit is the conflict count; anything else is a real failure.
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'number' && code > 0) return null;
    throw error;
  } finally {
    await Promise.all(Object.values(files).map(file => rm(file, { force: true })));
  }
}

/**
 * Run `fn` with the worktree's hidden install lifted. Without a snapshot this
 * runs `fn` alone and touches nothing. With `env` (PAN-6702), `fn` receives the
 * environment its git must run with: `env` itself without a snapshot.
 */
export async function withDeftInstallLifted<T>(
  worktree: string,
  targetRef: string,
  fn: (gitEnv?: NodeJS.ProcessEnv) => Promise<T>,
  env?: NodeJS.ProcessEnv,
): Promise<T> {
  const snapshot = await readDeftSnapshot(worktree);
  if (!snapshot) return fn(env);

  // Check the target as the operation will see it: callers fetch inside `fn`,
  // so a stale remote ref would miss a path main only now tracks. Best effort:
  // when the fetch fails, the operation's own fetch fails the same way.
  const remoteBranch = /^origin\/(.+)$/.exec(targetRef)?.[1];
  if (remoteBranch) await gitSucceeds(worktree, ['fetch', '-q', 'origin', remoteBranch], env);

  for (const path of snapshot.createdPaths) {
    const object = path.endsWith('/') ? path.slice(0, -1) : path;
    if (await gitSucceeds(worktree, ['cat-file', '-e', `${targetRef}:${object}`], env)) {
      throw new DeftLiftError(`main now tracks Deft install path ${path}; switch the issue back to Overdeck`);
    }
  }

  // Prepare: hidden tracked files back to HEAD, Deft's hooks off.
  const saved = new Map<string, Buffer>();
  for (const entry of snapshot.modifiedTracked) {
    saved.set(entry.path, await readFile(join(worktree, entry.path)));
    await git(worktree, ['update-index', '--no-skip-worktree', '--', entry.path], env);
    await git(worktree, ['checkout', 'HEAD', '--', entry.path], env);
  }
  let liftedEnv: NodeJS.ProcessEnv | undefined;
  if (env) liftedEnv = withGitConfigEntry(env, 'core.hooksPath', await hooksPathWithoutWorktreeConfig(worktree, env));
  // In place (PAN-6734): a rename would detach a running agent sandbox's read-only mount.
  else await editGitConfig(worktree, [{ op: 'unset', key: 'core.hooksPath' }], { scope: 'worktree' }).catch(() => false);

  try {
    return await fn(liftedEnv);
  } finally {
    const conflicts = new Set(snapshot.liftConflicts ?? []);
    for (const entry of snapshot.modifiedTracked) {
      const other = saved.get(entry.path);
      if (!other) continue;
      const headBlob = (await git(worktree, ['rev-parse', `HEAD:${entry.path}`], env)).trim();
      let bytes = other;
      if (headBlob !== entry.baseBlob) {
        const current = await gitBytes(worktree, ['show', `HEAD:${entry.path}`], env);
        const base = await gitBytes(worktree, ['cat-file', 'blob', entry.baseBlob], env);
        const merged = await mergeThreeWay(worktree, entry.path, current, base, other, env);
        if (merged === null) {
          conflicts.add(entry.path);
        } else {
          bytes = merged;
          entry.baseBlob = headBlob;
          entry.restoreContentB64 = current.toString('base64');
          entry.postInstallSha256 = sha256(merged);
          conflicts.delete(entry.path);
        }
      }
      await mkdir(dirname(join(worktree, entry.path)), { recursive: true });
      await writeFile(join(worktree, entry.path), bytes);
      await git(worktree, ['update-index', '--skip-worktree', '--', entry.path], env);
    }
    if (!env) await editGitConfig(worktree, [{ op: 'set', key: 'core.hooksPath', value: '.githooks' }], { scope: 'worktree' });
    if (conflicts.size > 0) snapshot.liftConflicts = [...conflicts].sort();
    else delete snapshot.liftConflicts;
    await writeDeftSnapshot(worktree, snapshot);
  }
}
