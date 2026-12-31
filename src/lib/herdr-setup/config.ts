/**
 * `~/.config/herdr/config.toml`: `[session] resume_agents_on_restore = false`
 * (PAN-3956 W6, FR-4, D3).
 *
 * With the Herdr default (`true`), a Herdr server restart relaunches every
 * agent pane into its native resume — ignoring Overdeck's paused, stopped,
 * troubled and boot-no-resume gates. Overdeck owns resume, so the key must be
 * `false`.
 *
 * The file is the user's and is shared by every Herdr session. The edit itself
 * is `config-edit.ts` (line by line, verified by parsing); here it is written
 * atomically through any symlink with the file's mode kept, checked with
 * `herdr config check`, and a running server is told to `server reload-config`
 * (never restarted). A failed reload is reported, not hidden.
 *
 * On Windows Overdeck's server reads a file of its own instead (PAN-531): its
 * panes need Git Bash as `[terminal] default_shell`, and the user's file also
 * decides the shell of the user's own Herdr sessions.
 */

import { chmod, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';

import {
  DESIRED_LINE,
  RESUME_KEY,
  lineLevelResumeDisabled,
  parseHerdrConfigToml,
  planResumeAgentsOnRestore,
} from './config-edit.js';
import { getOverdeckHome } from '../paths.js';
import { defaultHerdrExec, type HerdrExec } from './status.js';

export {
  DESIRED_LINE,
  RESUME_KEY,
  lineLevelResumeDisabled,
  parseHerdrConfigToml,
  planResumeAgentsOnRestore,
} from './config-edit.js';

/** The edit could not be made safely; nothing was written. */
export class HerdrConfigEditError extends Error {
  /** The message without the `pan` command, for a page (PAN-8103). */
  readonly problem: string;

  constructor(
    readonly path: string,
    readonly reason: string,
    readonly hint: string,
  ) {
    const problem = `Cannot safely edit ${path}: ${reason}. By hand: ${hint} in ${path}`;
    super(`${problem}, then run \`pan sync\``);
    this.problem = problem;
    this.name = 'HerdrConfigEditError';
  }
}

/**
 * The Herdr config file, resolved the way Herdr resolves it:
 * `HERDR_CONFIG_PATH` first, then `$XDG_CONFIG_HOME/herdr/config.toml`, then
 * `~/.config/herdr/config.toml`. On Windows it is Overdeck's own file,
 * `<OVERDECK_HOME>\herdr\config.toml`; the user's `HERDR_CONFIG_PATH` does not
 * count there.
 */
export function herdrConfigPath(deps: {
  homeDir?: string;
  configHome?: string;
  env?: Readonly<Record<string, string | undefined>>;
  overdeckHome?: string;
  platform?: NodeJS.Platform;
} = {}): string {
  if ((deps.platform ?? process.platform) === 'win32') {
    return win32.join(deps.overdeckHome ?? getOverdeckHome(), 'herdr', 'config.toml');
  }
  const env = deps.env ?? process.env;
  const explicit = env.HERDR_CONFIG_PATH?.trim();
  if (explicit) return resolve(explicit);
  const configHome = deps.configHome
    || env.XDG_CONFIG_HOME
    || join(deps.homeDir ?? homedir(), '.config');
  return join(configHome, 'herdr', 'config.toml');
}

/**
 * True only when the file says `[session] resume_agents_on_restore = false`.
 * A file Overdeck's parser cannot read counts only when its one key line reads
 * exactly `false` AND `herdrAccepts` (`herdr config check`) passes.
 */
export async function herdrConfigDisablesResume(
  path: string,
  read: (path: string) => Promise<string> = (p) => readFile(p, 'utf-8'),
  herdrAccepts?: () => Promise<boolean>,
): Promise<boolean> {
  let text: string;
  try {
    text = await read(path);
  } catch {
    return false;
  }
  try {
    const doc = parseHerdrConfigToml(text) as { session?: Record<string, unknown> };
    return doc.session?.[RESUME_KEY] === false;
  } catch {
    if (!herdrAccepts || !lineLevelResumeDisabled(text)) return false;
    return herdrAccepts().catch(() => false);
  }
}

export interface EnsureHerdrConfigDeps {
  readonly binary: string;
  readonly session: string;
  readonly serverRunning: boolean;
  readonly path?: string;
  readonly exec?: HerdrExec;
  readonly readFile?: (path: string) => Promise<string>;
  readonly writeFile?: (path: string, text: string) => Promise<void>;
  readonly rename?: (from: string, to: string) => Promise<void>;
  readonly unlink?: (path: string) => Promise<void>;
  readonly mkdir?: (path: string) => Promise<void>;
  /** Resolves symlinks so the link's target is edited, not replaced. */
  readonly realpath?: (path: string) => Promise<string>;
  /** Permission bits of an existing file, carried onto the rewritten one. */
  readonly fileMode?: (path: string) => Promise<number | null>;
  readonly chmod?: (path: string, mode: number) => Promise<void>;
}

export interface EnsureHerdrConfigResult {
  readonly changed: boolean;
  readonly path: string;
  /** The file was written but a running server did not reload it. */
  readonly reloadWarning?: string;
}

async function defaultFileMode(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mode & 0o7777;
  } catch {
    return null;
  }
}

async function writeAtomically(
  path: string,
  text: string,
  mode: number | null,
  deps: EnsureHerdrConfigDeps,
): Promise<void> {
  const write = deps.writeFile ?? ((p: string, t: string) => writeFile(p, t, 'utf-8'));
  const move = deps.rename ?? rename;
  const makeDir = deps.mkdir ?? (async (p: string) => { await mkdir(p, { recursive: true }); });
  await makeDir(dirname(path));
  // Per-process tmp name: two passes (a manual `pan sync` beside the detached
  // one) never write the same tmp file.
  const tmp = `${path}.${process.pid}.tmp`;
  await write(tmp, text);
  if (mode !== null) await (deps.chmod ?? chmod)(tmp, mode);
  await move(tmp, path);
}

function lastLine(result: { stdout: string; stderr: string; exitCode: number }): string {
  return (result.stderr || result.stdout).trim().split('\n').pop() || `exit ${result.exitCode}`;
}

/**
 * Make the Herdr config say `resume_agents_on_restore = false`. Writes nothing
 * when it already does. Throws `HerdrConfigEditError` (writing nothing) when
 * no safe edit exists. Restores the previous text and throws when
 * `herdr config check` rejects the result. Reloads a running server's config
 * and reports a failed reload as `reloadWarning` — the file is still written.
 */
export async function ensureHerdrConfig(deps: EnsureHerdrConfigDeps): Promise<EnsureHerdrConfigResult> {
  const path = deps.path ?? herdrConfigPath();
  const exec = deps.exec ?? defaultHerdrExec;
  const read = deps.readFile ?? ((p: string) => readFile(p, 'utf-8'));

  let previous: string | null;
  try {
    previous = await read(path);
  } catch {
    previous = null;
  }
  const plan = planResumeAgentsOnRestore(previous ?? '');
  if (plan.kind === 'refused') {
    if (plan.parseError === undefined) throw new HerdrConfigEditError(path, plan.reason, plan.hint);
    // Overdeck's parser could not read the file: let herdr say whether it is broken.
    // git-config-write-ok: herdr's own config verb, not git
    const check = await exec(deps.binary, ['config', 'check']).catch(() => null);
    if (check && check.exitCode !== 0) {
      throw new HerdrConfigEditError(
        path,
        `herdr config check rejects it too (${lastLine(check)}); Herdr ignores a config it cannot parse and runs `
          + `with ${RESUME_KEY} = true`,
        `fix the syntax, then ${plan.hint}`,
      );
    }
    const accepted = check ? 'herdr accepts it, but ' : '';
    throw new HerdrConfigEditError(
      path,
      `${accepted}Overdeck's TOML parser cannot read it (${plan.parseError}), so Overdeck will not edit it`,
      plan.hint,
    );
  }
  if (plan.kind === 'unchanged' && previous !== null) return { changed: false, path };
  const next = plan.kind === 'edited' ? plan.text : `[session]\n${DESIRED_LINE}\n`;

  // Edit a symlink's target, so a dotfiles-managed config stays a link.
  const target = previous === null ? path : await (deps.realpath ?? realpath)(path).catch(() => path);
  const mode = previous === null ? null : await (deps.fileMode ?? defaultFileMode)(target);
  await writeAtomically(target, next, mode, deps);

  // git-config-write-ok: herdr's own config verb, not git
  const check = await exec(deps.binary, ['config', 'check']).catch((error: unknown) => ({
    stdout: '',
    stderr: error instanceof Error ? error.message : String(error),
    exitCode: -1,
  }));
  if (check.exitCode !== 0) {
    if (previous === null) {
      await (deps.unlink ?? unlink)(path).catch(() => {});
    } else {
      await writeAtomically(target, previous, mode, deps);
    }
    throw new Error(
      `herdr config check rejected ${path} (exit ${check.exitCode}): `
      + `${(check.stderr || check.stdout).trim() || 'no diagnostics'}. The previous file was restored.`,
    );
  }

  return reloadAfterWrite(deps, exec, path, DESIRED_LINE);
}

/** Tell a running server to read the file that was just written; a failed reload is a warning. */
async function reloadAfterWrite(
  deps: Pick<EnsureHerdrConfigDeps, 'binary' | 'session' | 'serverRunning'>,
  exec: HerdrExec,
  path: string,
  written: string,
): Promise<EnsureHerdrConfigResult> {
  if (!deps.serverRunning) return { changed: true, path };
  const reload = await exec(deps.binary, ['--session', deps.session, 'server', 'reload-config']).catch(
    (error: unknown) => ({ stdout: '', stderr: error instanceof Error ? error.message : String(error), exitCode: -1 }),
  );
  if (reload.exitCode === 0) return { changed: true, path };
  return {
    changed: true,
    path,
    reloadWarning: `Wrote ${written} to ${path}, but \`herdr --session ${deps.session} server reload-config\` `
      + `failed (${lastLine(reload)}); the running '${deps.session}' server keeps its old setting until its `
      + 'next restart',
  };
}

/**
 * Write the config file of Overdeck's own server on Windows when it differs.
 * The whole file is Overdeck's, so nothing in it is kept. A JSON string is also
 * a valid TOML string, with the same escape for a backslash.
 */
export async function ensureOwnHerdrConfig(
  deps: EnsureHerdrConfigDeps & { readonly path: string; readonly gitBash: string },
): Promise<EnsureHerdrConfigResult> {
  const { path } = deps;
  const shell = `default_shell = ${JSON.stringify(deps.gitBash)}`;
  const wanted = `[session]\n${DESIRED_LINE}\n\n[terminal]\n${shell}\n`;
  const read = deps.readFile ?? ((p: string) => readFile(p, 'utf-8'));
  if (await read(path).catch(() => null) === wanted) return { changed: false, path };
  await writeAtomically(path, wanted, null, deps);
  return reloadAfterWrite(deps, deps.exec ?? defaultHerdrExec, path, shell);
}
