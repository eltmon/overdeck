/**
 * PAN-6875: host `git worktree` commands for the repository of a folder an agent may be able to write.
 *
 * They are wrong under a pinned environment (`host-git-dir.ts`): `list` shows the folder Overdeck made as the
 * main worktree, and `add` writes its path into the new one. Run in the agent's worktree with plain git, `add`
 * copies that worktree's `config.worktree` into the new record and checks the files out with it, so a filter
 * the agent named there runs (probed with git 2.43.0). So they run in the registered git dir, where git reads
 * no worktree's own settings.
 */
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { editGitConfig, gitConfigFiles } from './config-in-place.js';
import { hostGitEnv } from './folder-git.js';
import { registeredCommonDir, withoutRepositoryVariables, worktreeRemovalEnv, worktreeSettings } from './host-git-dir.js';

const execFileAsync = promisify(execFile);

/**
 * Where to run `git worktree` commands, with plain git, for the repository of `dir`: its registered git dir,
 * or `dir` itself where `hostGitEnv` pins nothing. `env`: the pinned environment of `dir`, when known.
 */
export async function worktreeAdminDir(dir: string, env?: NodeJS.ProcessEnv): Promise<string> {
  const pinned = env ?? await hostGitEnv(dir);
  return pinned?.GIT_COMMON_DIR ? registeredCommonDir(pinned.GIT_COMMON_DIR) : dir;
}

/**
 * The environment for `git worktree remove <path>` without `--force`, run in the registered checkout or its
 * git dir: git runs `git status` inside `path`, which must not read the settings of its record.
 */
export async function cleanRemovalEnv(path: string): Promise<NodeJS.ProcessEnv | undefined> {
  const env = await hostGitEnv(path);
  return env && worktreeRemovalEnv(env);
}

/**
 * `git worktree add <args>` for the repository of the worktree `from`, where `args` make the worktree at
 * `path`. As git does, the new worktree gets the settings of `from`, but only the harmless ones: its excludes
 * file and its sparse checkout. Name every start point: HEAD is the registered checkout's here.
 */
export async function addWorktreeFrom(from: string, path: string, args: readonly string[]): Promise<void> {
  const env = await hostGitEnv(from);
  const settings = env?.GIT_DIR ? await worktreeSettings(env.GIT_DIR) : [];
  const sparse = settings.some(([key, value]) => key === 'core.sparsecheckout' && /^(true|yes|on|1)$/i.test(value));
  // git-config-write-ok: a file path, no git command
  const patternsFile = join(env?.GIT_DIR ?? '', 'info', 'sparse-checkout');
  // Git allows a sparse checkout without this file. Not read through a link: the agent may have made it.
  const patterns = sparse ? await readFile(patternsFile, { flag: constants.O_RDONLY | constants.O_NOFOLLOW }).catch(() => null) : null;
  const admin = await worktreeAdminDir(from, env);
  // git-config-write-ok: callers pass --no-track for a new branch
  await execFileAsync('git', ['worktree', 'add', ...(sparse ? ['--no-checkout'] : []), ...args], { cwd: admin, env: withoutRepositoryVariables() });
  if (settings.length === 0) return;
  const target = resolve(from, path);
  try {
    await copySettings(target, settings, sparse, patterns);
  } catch (error) {
    // A retry reuses a worktree that exists, so a half-made one must not stay.
    await execFileAsync('git', ['worktree', 'remove', '--force', target], { cwd: admin, env: withoutRepositoryVariables() }).catch(() => undefined);
    throw error;
  }
}

async function copySettings(target: string, settings: ReadonlyArray<readonly [key: string, value: string]>, sparse: boolean, patterns: Buffer | null): Promise<void> {
  const env = withoutRepositoryVariables(); // PAN-6895: an inherited GIT_DIR names another repository
  await editGitConfig(target, settings.map(([key, value]) => ({ op: 'set', key, value })), { scope: 'worktree', env });
  if (!sparse) return;
  const record = dirname((await gitConfigFiles(target, env)).worktree);
  if (patterns) {
    await mkdir(join(record, 'info'), { recursive: true });
    // git-config-write-ok: a file write into the new record, no git command
    await writeFile(join(record, 'info', 'sparse-checkout'), patterns);
  }
  await execFileAsync('git', ['reset', '--quiet', '--hard'], { cwd: target, env: await hostGitEnv(target) });
}
