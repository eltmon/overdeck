/**
 * The Git Bash of Git for Windows (PAN-531).
 *
 * Overdeck's launchers are bash scripts, so on Windows the shell of an agent
 * pane is Git Bash. A folder counts as Git for Windows only by the rule that
 * Herdr uses itself (`is_git_bash_executable_path`): in any other bash, Herdr
 * does not detect an agent. PATH is searched for `git.exe`, never for
 * `bash.exe`, because the one in `System32` or `WindowsApps` belongs to WSL.
 */
import { stat } from 'node:fs/promises';
import { win32 } from 'node:path';

/**
 * `dir` as one entry of the PATH of a bash script: `C:\a b\c` becomes `/c/a b/c`,
 * because bash splits PATH at the colon of `C:` too. Every other path, and
 * every path outside Windows, stays as it is.
 */
export function bashPathEntry(dir: string, platform: NodeJS.Platform = process.platform): string {
  const drive = platform === 'win32' ? /^([A-Za-z]):[\\/]/.exec(dir) : null;
  return drive ? `/${drive[1]!.toLowerCase()}/${dir.slice(3).replaceAll('\\', '/')}` : dir;
}

/**
 * Git Bash rewrites an argument that looks like a POSIX path when it starts an
 * `.exe`: `/review` arrives as `C:/Program Files/Git/review`. `*` in this
 * variable switches that off, an empty value switches it on again (PAN-8132).
 */
export const ARG_REWRITING_VARIABLE = 'MSYS2_ARG_CONV_EXCL';

/** Why no agent can start on Windows without it. */
export const GIT_BASH_MISSING = 'Git for Windows is not installed, and Overdeck starts agents in its Git Bash. '
  + 'Overdeck gets Git by itself and tries again at its next start.';

export interface FindGitBashDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly isFile?: (path: string) => Promise<boolean>;
}

async function defaultIsFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** The folders that may be the root of Git for Windows, most specific first. */
function* candidateRoots(env: Readonly<Record<string, string | undefined>>): Generator<string> {
  const { dirname, join } = win32;
  const explicit = env.CLAUDE_CODE_GIT_BASH_PATH?.trim();
  if (explicit) {
    // `<root>\bin\bash.exe` or `<root>\usr\bin\bash.exe`
    yield dirname(dirname(explicit));
    yield dirname(dirname(dirname(explicit)));
  }
  for (const dir of (env.PATH ?? env.Path ?? '').split(';').filter(Boolean)) {
    // git.exe is in `<root>\cmd`, `<root>\bin` or `<root>\mingw64\bin` (`ucrt64`, `clangarm64`).
    const folder = dirname(join(dir, 'git.exe'));
    yield dirname(folder);
    yield dirname(dirname(folder));
  }
  if (env.ProgramFiles) yield join(env.ProgramFiles, 'Git');
  if (env.LOCALAPPDATA) yield join(env.LOCALAPPDATA, 'Programs', 'Git');
}

/** `<root>\bin\bash.exe` of the first Git for Windows, or null when there is none. */
export async function findGitBash(deps: FindGitBashDeps = {}): Promise<string | null> {
  const isFile = deps.isFile ?? defaultIsFile;
  const seen = new Set<string>();
  for (const root of candidateRoots(deps.env ?? process.env)) {
    if (seen.has(root)) continue;
    seen.add(root);
    const bash = win32.join(root, 'bin', 'bash.exe');
    const files = [bash, win32.join(root, 'cmd', 'git.exe'), win32.join(root, 'usr', 'bin', 'msys-2.0.dll')];
    if ((await Promise.all(files.map(isFile))).every(Boolean)) return bash;
  }
  return null;
}

/**
 * What every start of `claude.exe` gets on Windows: Claude Code runs its Bash
 * tool in Git Bash and may refuse to start when it finds none. `{}` without a
 * Git Bash, and on every other system.
 */
export async function claudeProgramEnv(
  deps: FindGitBashDeps & { readonly platform?: NodeJS.Platform } = {},
): Promise<Record<string, string>> {
  if ((deps.platform ?? process.platform) !== 'win32') return {};
  const bash = await findGitBash(deps);
  return bash ? { CLAUDE_CODE_GIT_BASH_PATH: bash } : {};
}
