/**
 * PAN-7056: `writePanCliShims()` (`./pan-cli-shim.js`) puts `pan`/`overdeck`
 * in the shim directory, but nothing adds that directory to the user's
 * shell PATH, so a fresh terminal reports `pan: command not found`. This
 * module appends one guarded PATH line to the shell's own startup files.
 *
 * D-3: the shim directory goes last on PATH — an `npm install -g`, `npm
 * link` or system binary keeps priority over it.
 * D-5: any mention of `/cli-bin` in a searched file, even commented out,
 * stops every write. A user who commented the line out meant to.
 * D-6: append only, with `appendFile`. Never rewrite, reorder or rename a
 * startup file.
 */
import { access, appendFile, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';

import { findExecutableOnPath, panCliShimDir } from './pan-cli-shim.js';
import { detectShell, type Shell } from './shell.js';

export interface PanShellPathDeps {
  /** Default `process.env`. Reads `PATH`, `SHELL`, `SUDO_UID`, `ZDOTDIR`, `XDG_CONFIG_HOME`. */
  env?: NodeJS.ProcessEnv;
  /** Default `homedir()`. */
  home?: string;
  /** Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Default `panCliShimDir()`. */
  shimDir?: string;
  /** Default `findExecutableOnPath`. */
  find?: typeof findExecutableOnPath;
}

export type PanShellPathResult =
  | { status: 'reachable'; path: string }
  | { status: 'configured'; file: string }
  | { status: 'added'; files: string[] }
  | { status: 'manual'; reason: string; line: string }
  | { status: 'unsupported' };

const NODE_MODULES_BIN_RE = /(^|[\\/])node_modules[\\/]\.bin[\\/]?$/;

/** PATH without segments that end in node_modules/.bin. */
export function persistentPathEnv(pathEnv: string | undefined, platform: NodeJS.Platform = process.platform): string {
  if (!pathEnv) return '';
  const { delimiter } = platform === 'win32' ? win32 : posix;
  return pathEnv
    .split(delimiter)
    .filter((segment) => !NODE_MODULES_BIN_RE.test(segment))
    .join(delimiter);
}

/** `export PATH="$PATH:<shimDir>"`: the line shown to a person. */
export function manualPathLine(shimDir: string): string {
  return `export PATH="$PATH:${shimDir}"`;
}

const COMMENT_LINE = '# Overdeck CLI: finds overdeck and pan. To opt out, comment out the next line and keep it here.';

function shBlock(): string {
  return `\n${COMMENT_LINE}\ncase ":$PATH:" in *":$HOME/.overdeck/cli-bin:"*) ;; *) export PATH="$PATH:$HOME/.overdeck/cli-bin" ;; esac\n`;
}

function fishBlock(): string {
  return `\n${COMMENT_LINE}\ncontains -- "$HOME/.overdeck/cli-bin" $PATH; or set -gx PATH $PATH "$HOME/.overdeck/cli-bin"\n`;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function readFileOrEmpty(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return '';
  }
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

interface ShellFilePlan {
  /** Files `ensurePanOnShellPath` appends the block to, in order. */
  writeTargets: string[];
  /** Files `findPanPathLine` reads for an existing `/cli-bin` mention, in order. */
  searchTargets: string[];
}

function zshDotfiles(dir: string): string[] {
  return ['.zshenv', '.zprofile', '.zshrc', '.zlogin'].map((name) => join(dir, name));
}

/** D-4: files per shell. `null` for an unknown shell. */
async function planForShell(shell: Shell, home: string, env: NodeJS.ProcessEnv): Promise<ShellFilePlan | null> {
  if (shell === 'zsh') {
    const [write] = zshDotfiles(home);
    const search = zshDotfiles(home);
    if (env.ZDOTDIR) search.push(...zshDotfiles(env.ZDOTDIR));
    return { writeTargets: [write], searchTargets: dedupe(search) };
  }

  if (shell === 'bash') {
    const bashrc = join(home, '.bashrc');
    const profileNames = ['.bash_profile', '.bash_login', '.profile'];
    const profileFiles = profileNames.map((name) => join(home, name));
    let profile = profileFiles[profileFiles.length - 1]; // default: .profile
    for (const file of profileFiles) {
      if (await fileExists(file)) {
        profile = file;
        break;
      }
    }
    return { writeTargets: [bashrc, profile], searchTargets: dedupe([bashrc, ...profileFiles]) };
  }

  if (shell === 'fish') {
    const fishDir = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'fish');
    const target = join(fishDir, 'conf.d', 'overdeck.fish');
    const configFish = join(fishDir, 'config.fish');
    return { writeTargets: [target], searchTargets: [target, configFish] };
  }

  return null;
}

/**
 * The startup file that mentions `/cli-bin`; `active` is false when every
 * mention in that file is a comment. Prefers a file with an active mention
 * over one with only a commented mention.
 */
export async function findPanPathLine(deps: PanShellPathDeps = {}): Promise<{ file: string; active: boolean } | null> {
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const shell = detectShell(env.SHELL ?? '');
  const plan = await planForShell(shell, home, env);
  if (plan === null) return null;

  let firstInactive: { file: string; active: boolean } | null = null;
  for (const file of plan.searchTargets) {
    const content = await readFileOrEmpty(file);
    const mentionLines = content.split('\n').filter((line) => line.includes('/cli-bin'));
    if (mentionLines.length === 0) continue;
    const active = mentionLines.some((line) => line.trimStart().charAt(0) !== '#');
    if (active) return { file, active: true };
    firstInactive ??= { file, active: false };
  }
  return firstInactive;
}

/**
 * Makes `pan` reachable from the user's own shell, not only from a process
 * whose launcher put the shim directory on PATH. Never throws.
 */
export async function ensurePanOnShellPath(deps: PanShellPathDeps = {}): Promise<PanShellPathResult> {
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const platform = deps.platform ?? process.platform;
  const shimDir = deps.shimDir ?? panCliShimDir();
  const find = deps.find ?? findExecutableOnPath;

  if (platform === 'win32') return { status: 'unsupported' };

  const persistentPath = persistentPathEnv(env.PATH);
  // An agent launcher puts the shim directory first on PATH, which would
  // otherwise hide a `pan` installed in a later directory from
  // findExecutableOnPath's first-match search — exclude the shim directory's
  // own segment so a real install elsewhere is still found regardless of
  // where the shim directory sits on PATH.
  const elsewhere = find('pan', persistentPath.split(':').filter((segment) => segment !== shimDir).join(':'));
  if (elsewhere !== null) {
    return { status: 'reachable', path: elsewhere };
  }

  const found = find('pan', persistentPath);
  const defaultShimDir = join(home, '.overdeck', 'cli-bin');
  if (shimDir !== defaultShimDir) {
    if (found !== null) return { status: 'reachable', path: found };
    return { status: 'manual', reason: 'OVERDECK_HOME is not the default home', line: manualPathLine(shimDir) };
  }

  const existingLine = await findPanPathLine({ env, home });
  if (existingLine !== null) return { status: 'configured', file: existingLine.file };

  if (env.SUDO_UID) return { status: 'manual', reason: 'running under sudo', line: manualPathLine(shimDir) };

  const shell = detectShell(env.SHELL ?? '');
  const plan = await planForShell(shell, home, env);
  if (plan === null) {
    return { status: 'manual', reason: 'Overdeck does not know the startup file of this shell', line: manualPathLine(shimDir) };
  }

  const written: string[] = [];
  let firstError: string | null = null;
  for (const file of plan.writeTargets) {
    try {
      if (shell === 'fish') await mkdir(dirname(file), { recursive: true });
      await appendFile(file, shell === 'fish' ? fishBlock() : shBlock(), 'utf8');
      written.push(file);
    } catch (err) {
      firstError ??= err instanceof Error ? err.message : String(err);
    }
  }
  if (written.length > 0) return { status: 'added', files: written };
  return { status: 'manual', reason: firstError ?? 'failed to write startup file', line: manualPathLine(shimDir) };
}
