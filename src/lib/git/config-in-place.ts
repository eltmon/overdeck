/**
 * PAN-6734: the one writer of a repository's git config files.
 *
 * Git writes `config` and `config.worktree` by renaming `config.lock` over them. A sandboxed agent
 * mounts those files read-only, and a rename over a mounted file detaches the mount in every mount
 * namespace, so after any host git write the agent could rewrite the config and steer every later
 * host git in the repository (`filter.<x>.clean`, `core.sshCommand`, `credential.helper`,
 * `remote.origin.url`). The shared `config` is one file for every worktree, so a write from any
 * worktree counts.
 *
 * This module keeps the file's inode. It takes git's own `<file>.lock` (`O_EXCL`, so a concurrent
 * git writer fails as it would against git), applies the edits to a private copy with
 * `git config --file <copy>` (the copy lives in a host-only directory, never `/tmp`), and writes the
 * result back into the original file: one write padded
 * with newlines to the old length, then a truncate, so a concurrent reader never sees a short file.
 * Nothing is written when the bytes do not change.
 *
 * Host code never runs `git config <key> <value>`, `git branch -d/-D`, `git push -u`,
 * `git remote add/set-url/remove` or a tracking `git worktree add` on a project repository:
 * `scripts/guard-git-config-writes.mjs` enforces it. Branch deletion is `deleteLocalBranch`
 * (`branch-delete.ts`).
 *
 * Async only: dashboard server code reaches it.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, open, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { getOverdeckHome } from '../paths.js';
import { registeredCommonDir } from './host-git-dir.js';

const execFileAsync = promisify(execFile);

export type GitConfigEdit =
  /** `git config --replace-all <key> <value>`. */
  | { op: 'set'; key: string; value: string }
  /** `git config --unset-all <key>`; nothing when the key is not set. */
  | { op: 'unset'; key: string }
  /** `git config --remove-section <section>`; nothing when the section is absent. */
  | { op: 'remove-section'; section: string }
  /** `git config --rename-section <from> <to>`; nothing when `from` is absent. */
  | { op: 'rename-section'; from: string; to: string };

export interface ConfigInPlaceOptions {
  /** How many times to try taking `<file>.lock` while another writer holds it. Default 40. */
  lockAttempts?: number;
  /** Delay between lock attempts. Default 25 ms. */
  lockRetryMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Where the private copy is edited. Default `<OVERDECK_HOME>/git-config-scratch`: an isolated
   * agent can write `/tmp` and `<OVERDECK_HOME>/tmp`, and could swap a copy kept there before its
   * bytes are written into the real config.
   */
  scratchRoot?: string;
}

/** The default `scratchRoot`: under `<OVERDECK_HOME>`, outside every entry an isolated agent may write. */
export function defaultGitConfigScratchRoot(): string {
  return join(getOverdeckHome(), 'git-config-scratch');
}

/** Thrown when `<file>.lock` stays held for every attempt. */
export class GitConfigLockedError extends Error {
  constructor(readonly file: string) {
    super(`could not lock config file ${file}: ${file}.lock exists (another git process is writing it)`);
    this.name = 'GitConfigLockedError';
  }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function code(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

function stderr(error: unknown): string {
  return String((error as { stderr?: unknown } | null)?.stderr ?? '');
}

/** Git with only the config file it is given: no repository, no GIT_DIR from the caller. */
function configEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  return env;
}

async function applyEdit(copy: string, edit: GitConfigEdit, cwd: string): Promise<void> {
  const run = (args: string[]) => execFileAsync('git', ['config', '--file', copy, ...args], { cwd, env: configEnv() });
  try {
    if (edit.op === 'set') {
      const current = await run(['--get-all', edit.key]).then(({ stdout }) => stdout, () => null);
      if (current === `${edit.value}\n`) return;
      await run(['--replace-all', edit.key, edit.value]);
    }
    else if (edit.op === 'unset') await run(['--unset-all', edit.key]);
    else if (edit.op === 'remove-section') await run(['--remove-section', edit.section]);
    else await run(['--rename-section', edit.from, edit.to]);
  } catch (error) {
    // Exit 5: `--unset-all` of a key that is not set.
    if (edit.op === 'unset' && code(error) === 5) return;
    if ((edit.op === 'remove-section' || edit.op === 'rename-section') && /no such section/.test(stderr(error))) return;
    throw error;
  }
}

async function takeLock(lock: string, file: string, options: ConfigInPlaceOptions): Promise<void> {
  const attempts = Math.max(1, options.lockAttempts ?? 40);
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await (await open(lock, 'wx')).close();
      return;
    } catch (error) {
      if (code(error) !== 'EEXIST') throw error;
      if (attempt >= attempts) throw new GitConfigLockedError(file);
      await sleep(options.lockRetryMs ?? 25);
    }
  }
}

/** Write `next` into `file` without replacing it: one padded write, then a truncate. */
async function writeInPlace(file: string, previous: Buffer | null, next: Buffer): Promise<void> {
  if (previous === null) {
    // No file, so no mount to detach. `wx` refuses one that appeared meanwhile.
    await writeFile(file, next, { flag: 'wx' });
    return;
  }
  const handle = await open(file, 'r+');
  try {
    const padded = next.length >= previous.length
      ? next
      : Buffer.concat([next, Buffer.alloc(previous.length - next.length, '\n')]);
    await handle.write(padded, 0, padded.length, 0);
    if (padded.length !== next.length) await handle.truncate(next.length);
  } finally {
    await handle.close();
  }
}

/**
 * Apply `edits` to the git config file `file` in place (same inode). Returns whether the bytes
 * changed. A missing file is created only when an edit gives it content.
 */
export async function editGitConfigFileInPlace(
  file: string,
  edits: readonly GitConfigEdit[],
  options: ConfigInPlaceOptions = {},
): Promise<boolean> {
  if (edits.length === 0) return false;
  const lock = `${file}.lock`;
  await takeLock(lock, file, options);
  let scratch: string;
  try {
    const scratchRoot = options.scratchRoot ?? defaultGitConfigScratchRoot();
    await mkdir(scratchRoot, { recursive: true, mode: 0o700 });
    scratch = await mkdtemp(join(scratchRoot, 'edit-'));
  } catch (error) {
    await unlink(lock).catch(() => undefined);
    throw error;
  }
  try {
    const previous = await readFile(file).catch((error: unknown) => {
      if (code(error) === 'ENOENT') return null;
      throw error;
    });
    const copy = join(scratch, 'config');
    await writeFile(copy, previous ?? Buffer.alloc(0));
    for (const edit of edits) await applyEdit(copy, edit, scratch);
    const next = await readFile(copy);
    if (previous === null ? next.length === 0 : next.equals(previous)) return false;
    await writeInPlace(file, previous, next);
    return true;
  } finally {
    await rm(scratch, { recursive: true, force: true });
    await unlink(lock).catch(() => undefined);
  }
}

export interface GitConfigFiles {
  /** `<common git dir>/config`: what `git config` and `git config --local` write. */
  local: string;
  /** `<git dir>/config.worktree`: what `git config --worktree` writes. */
  worktree: string;
}

/**
 * The config files of the checkout at `root`. `env`: PAN-6702's trusted git environment
 * (`trustedGitEnv`) when the caller has one, so a workspace's own `.git` file is not followed.
 */
export async function gitConfigFiles(root: string, env?: NodeJS.ProcessEnv): Promise<GitConfigFiles> {
  const { stdout } = await execFileAsync('git', ['rev-parse', '--git-dir', '--git-common-dir'], { cwd: root, ...(env ? { env } : {}) });
  const [gitDir = '', commonDir = ''] = stdout.split('\n').map((line) => line.trim());
  // PAN-6860: under a trusted environment git names the folder Overdeck made, not the registered git dir.
  return { local: join(await registeredCommonDir(resolve(root, commonDir)), 'config'), worktree: join(resolve(root, gitDir), 'config.worktree') };
}

export interface EditGitConfigOptions extends ConfigInPlaceOptions {
  /** `worktree` edits `config.worktree`, turning `extensions.worktreeConfig` on first when an edit sets a value. Default `local`. */
  scope?: 'local' | 'worktree';
  env?: NodeJS.ProcessEnv;
}

/**
 * Apply `edits` to the repository at `root`, as `git config [--worktree]` would, without
 * replacing the file. Returns whether a file changed.
 */
export async function editGitConfig(
  root: string,
  edits: readonly GitConfigEdit[],
  options: EditGitConfigOptions = {},
): Promise<boolean> {
  const files = await gitConfigFiles(root, options.env);
  if (options.scope !== 'worktree') return editGitConfigFileInPlace(files.local, edits, options);
  // Only a value needs the extension on; removing one from config.worktree does not.
  const extension = edits.some((edit) => edit.op === 'set')
    && await editGitConfigFileInPlace(files.local, [{ op: 'set', key: 'extensions.worktreeConfig', value: 'true' }], options);
  return (await editGitConfigFileInPlace(files.worktree, edits, options)) || extension;
}
