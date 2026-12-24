/**
 * PAN-6860: the shared git dir host git uses in a linked worktree, made by Overdeck so that git never
 * opens the worktree record's `config.worktree`.
 *
 * A record (`<git dir>/worktrees/<name>/`) can be writable by the agent in that worktree (Codex cannot
 * deny a path inside a writable folder). Its `config.worktree` can name commands (`filter.<x>.clean`,
 * `core.sshCommand`), no environment variable replaces the file, and checking it first leaves a window.
 * Git opens it only when `extensions.worktreeConfig` is on, and it reads `extensions.*` from
 * `$GIT_COMMON_DIR/config` alone, never through an include (probed with git 2.43.0). So `GIT_COMMON_DIR`
 * names a folder under `<OVERDECK_HOME>`, where no isolated agent can write:
 * - `config` restates the registered repository's format without `worktreeConfig`, then includes the
 *   registered `config`, so every other setting is read live from there.
 * - Every other entry is a link to the registered one.
 * `GIT_DIR` stays the real record, so HEAD, the index, the reflog and an operation in progress are the
 * worktree's own. `worktreeSettings` reads the harmless settings of `config.worktree`, again only after the file
 * changed (PAN-5972); the caller gives them to git as `GIT_CONFIG_*` entries.
 *
 * `git config --local` and `git worktree list` are wrong under this environment: the first reads only
 * the file above, the second shows this folder as the main worktree, and `git worktree add` would write its path into
 * the new worktree. Callers that write config, or list or add worktrees, use `registeredCommonDir`.
 *
 * Imports no Effect: the vault modules use this through `folder-git.ts` (NFR-7).
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { applyGitRepoExecGuard, GIT_REPO_EXEC_GUARD_MARKER, withGitConfigEntries } from '../git-repo-exec-guard.js';
import { getOverdeckHome } from '../paths.js';

const execFileAsync = promisify(execFile);

/** Where Overdeck keeps the git dirs it makes: outside every entry of `<OVERDECK_HOME>` an isolated agent may write. */
export function hostGitRoot(): string {
  return join(getOverdeckHome(), 'host-git');
}

const sharedRoot = (): string => join(hostGitRoot(), 'shared');

/** Variables that would point git at another repository, index or object store than the pinned one. */
const LOCATION_VARS = ['GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX'];

/** `env` without the variables that name a repository, so that git uses the one of the folder it runs in. */
export function withoutRepositoryVariables(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const next = { ...env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', ...LOCATION_VARS]) delete next[name];
  return next;
}

/** What git looks for in a shared git dir besides `config`. A link to a missing entry reads as missing. */
const LINKED_ENTRIES = ['objects', 'refs', 'packed-refs', 'logs', 'info', 'hooks', 'worktrees', 'shallow', 'reftable', 'rr-cache', 'lfs'] as const;

/** A value in a git config file, quoted so that git reads back exactly `value`. */
function quoted(value: string): string {
  if (/[\0\n]/.test(value)) throw new Error('a config value cannot hold a line break');
  return `"${value.replace(/[\\"]/g, '\\$&')}"`;
}

type SharedDirKind = 'live' | 'format';
type ConfigEntry = readonly [key: string, value: string];

/** The settings in one git config file whose lowercase key matches `keys`. Runs outside any repository and follows no include. */
async function readConfigFile(file: string, keys: string): Promise<ConfigEntry[]> {
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', ...LOCATION_VARS]) delete env[name];
  const { stdout } = await execFileAsync('git', ['config', '--file', file, '--no-includes', '-z', '--get-regexp', keys], { cwd: '/', env, encoding: 'utf8', timeout: 10_000 })
    .catch((error: { code?: unknown }) => {
      if (error.code === 1) return { stdout: '' }; // no such key
      throw error;
    });
  return stdout.split('\0').filter(Boolean).map((entry): ConfigEntry => {
    const split = entry.indexOf('\n');
    return split === -1 ? [entry, 'true'] : [entry.slice(0, split), entry.slice(split + 1)];
  });
}

/** The `config` of the folder: the format of the repository at `commonDir`, then (`live`) an include of its own config. */
async function sharedConfig(commonDir: string, kind: SharedDirKind): Promise<string> {
  let version = '0';
  const extensions: string[] = [];
  for (const [key, value] of await readConfigFile(join(commonDir, 'config'), '^(core\\.repositoryformatversion|extensions\\..*)$')) {
    if (key === 'core.repositoryformatversion') version = value;
    else if (key !== 'extensions.worktreeconfig') extensions.push(`\t${key.slice('extensions.'.length)} = ${quoted(value)}\n`);
  }
  return `[core]\n\trepositoryformatversion = ${quoted(version)}\n[extensions]\n${extensions.join('')}`
    + (kind === 'live' ? `[include]\n\tpath = ${quoted(join(commonDir, 'config'))}\n` : '')
    // This folder has no HEAD or index of the registered checkout, so an automatic gc could miss what they need.
    + '[gc]\n\tauto = 0\n';
}

/** Put `write`'s result at `path` in one step, so a concurrent git never sees it missing or half written. */
async function replace(path: string, write: (temporary: string) => Promise<void>): Promise<void> {
  const temporary = `${path}.${randomUUID()}`;
  try {
    await write(temporary);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** What each folder was last made from: the registered `config`, which alone decides its content. */
const madeFrom = new Map<string, string>();

/**
 * The folder to use as `GIT_COMMON_DIR` for the repository whose shared git dir is `commonDir` (a real
 * path). `live`: its config includes the registered one. `format`: it holds only the repository's format,
 * for a caller that tells git every setting.
 */
export async function hostCommonDir(commonDir: string, kind: SharedDirKind = 'live'): Promise<string> {
  const folder = join(sharedRoot(), `${createHash('sha256').update(commonDir).digest('hex').slice(0, 32)}${kind === 'live' ? '' : `-${kind}`}`);
  const file = join(folder, 'config');
  const source = await stat(join(commonDir, 'config'), { bigint: true });
  const stamp = `${source.ino}:${source.size}:${source.mtimeNs}:${source.ctimeNs}`;
  if (madeFrom.get(folder) === stamp && await lstat(file).then(() => true, () => false)) return folder;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  for (const name of LINKED_ENTRIES) {
    const link = join(folder, name);
    const target = join(commonDir, name);
    if (await readlink(link).catch(() => null) !== target) await replace(link, (temporary) => symlink(target, temporary));
  }
  const config = await sharedConfig(commonDir, kind);
  if (await readFile(file, 'utf8').catch(() => null) !== config) await replace(file, (temporary) => writeFile(temporary, config, { mode: 0o600 }));
  madeFrom.set(folder, stamp);
  return folder;
}

/** The repository's own shared git dir for what `git rev-parse --git-common-dir` answered: `dir`, or the one a `hostCommonDir` folder stands for. */
export async function registeredCommonDir(dir: string): Promise<string> {
  return dirname(dir) === sharedRoot() ? dirname(await readlink(join(dir, 'objects'))) : dir;
}

const SETTINGS_FILE_MAX = 64 * 1024;

/** The settings of a record's `config.worktree` that Overdeck and `git sparse-checkout` write and that name no command. */
const SETTINGS = '^(core\\.(excludesfile|sparsecheckout|sparsecheckoutcone)|index\\.sparse)$';

/** A file changed this recently is read again: a second change in the same clock tick could leave its stamp as it was. */
const SETTINGS_SETTLE_MS = 2_000;
const SETTINGS_KEPT_MAX = 1_000;

/** PAN-5972: the settings last read from each `config.worktree`, and the state of the file they were read from. */
const settingsRead = new Map<string, { stamp: string; entries: Promise<readonly ConfigEntry[]> }>();

/**
 * The harmless settings in the `config.worktree` of the record at `record`, as config entries. The file
 * is read by git itself but outside any repository, so nothing in it applies to that git. Host git
 * is then told these values and never reads the file. Every other setting is ignored, `core.hooksPath`
 * too: host git runs no hooks in an agent's worktree.
 *
 * Every host git call in a worktree asks for them, so the answer is kept until the file changes. The stamp is
 * taken before the read: a change during the read gives the next caller a new stamp. A failed read is never kept.
 */
export async function worktreeSettings(record: string): Promise<readonly ConfigEntry[]> {
  const file = join(record, 'config.worktree');
  const info = await lstat(file, { bigint: true }).catch(() => null);
  if (!info?.isFile() || info.size > SETTINGS_FILE_MAX) {
    settingsRead.delete(file);
    return [];
  }
  const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  const known = settingsRead.get(file);
  if (known?.stamp === stamp) return known.entries.catch(() => []);
  const entries = readConfigFile(file, SETTINGS);
  if (Date.now() - Number(info.ctimeMs) >= SETTINGS_SETTLE_MS) {
    if (settingsRead.size >= SETTINGS_KEPT_MAX) settingsRead.clear();
    const kept = { stamp, entries };
    settingsRead.set(file, kept);
    entries.catch(() => { if (settingsRead.get(file) === kept) settingsRead.delete(file); });
  }
  return entries.catch(() => []);
}

/**
 * The environment for host git in the work tree `workTree` of the repository at `commonDir` (its shared
 * git dir, a real path): `process.env` pinned to the git dir `gitDir`, with the exec guard. `gitDir` is a
 * worktree record, or `commonDir` itself for the registered checkout, whose files no agent can write.
 */
export async function pinnedGitEnv({ gitDir, commonDir, workTree }: { gitDir: string; commonDir: string; workTree: string }): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: workTree };
  for (const name of LOCATION_VARS) delete env[name];
  applyGitRepoExecGuard(env);
  if (gitDir === commonDir) return env;
  env.GIT_COMMON_DIR = await hostCommonDir(commonDir);
  // `diff.submodule = log` would open a submodule's repository to list its commits.
  return withGitConfigEntries(env, [...await worktreeSettings(gitDir), ['diff.submodule', 'short']]);
}

/**
 * Settings a private tree does not get: those that say what a repository is, includes git has followed, and
 * `branch.*`. HEAD is detached there and every fetch and push names its refs, so no branch setting applies,
 * and a repository can have thousands, which git reads from the environment ever more slowly.
 */
const OMITTED_KEYS = /^(?:core\.(?:repositoryformatversion|bare|worktree)|extensions\..*|include\.path|includeif\..*\.path|branch\..*)$/s;

/**
 * `env` for git at another git dir of the same repository, with the settings git resolves in the work
 * tree `dir`. Git picks `includeIf "gitdir:"` and `"onbranch:"` files by the git dir and branch it runs
 * on, so there it would otherwise use another SSH key or identity than in the workspace. The settings
 * become `GIT_CONFIG_*` entries, in git's own order, and git reads no config file but the repository's
 * format. They are never written to disk: they can hold a token.
 */
export async function withResolvedConfig(dir: string, env: NodeJS.ProcessEnv, commonDir: string): Promise<NodeJS.ProcessEnv> {
  const { stdout } = await execFileAsync('git', ['config', '--list', '--includes', '-z'], { cwd: dir, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
  const entries = stdout.split('\0').filter(Boolean).map((entry): ConfigEntry => {
    const split = entry.indexOf('\n');
    return split === -1 ? [entry, 'true'] : [entry.slice(0, split), entry.slice(split + 1)];
  }).filter(([key]) => !OMITTED_KEYS.test(key))
    // Git reads a relative remote path from the top of the work tree it runs in.
    .map(([key, value]): ConfigEntry => (/^remote\..*\.(?:push)?url$/s.test(key) && /^\.\.?(?:\/|$)/.test(value) ? [key, resolve(dir, value)] : [key, value]));
  const base: NodeJS.ProcessEnv = { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_COMMON_DIR: await hostCommonDir(commonDir, 'format') };
  // The entries `env` already had are in the list, after every file, as git ranks them.
  for (const name of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG', GIT_REPO_EXEC_GUARD_MARKER]) delete base[name];
  return withGitConfigEntries(base, [...entries, ['gc.auto', '0']]);
}

/**
 * The environment for `git worktree remove <path>`, without `--force`, run in the registered checkout or its
 * git dir: `pinned`, the worktree's own environment, without its git dir and work tree. Git checks that the
 * worktree is clean with a `git status` inside it, which inherits this. Without it that status would read the
 * record's `config.worktree` and run a filter it names; with less of it, files that the told
 * `core.excludesFile` hides would count as untracked and refuse the removal.
 */
export function worktreeRemovalEnv(pinned: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...pinned };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  return env;
}
