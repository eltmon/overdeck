/**
 * Finds a program outside the PATH of the server alone. It knows no harness and reads no configuration,
 * so a standalone command (`pan vault`, PAN-2609 P-14) can use it; `harness-binary.ts` adds those.
 */
import { execFile } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { promisify } from 'node:util';

import { isHiddenFromTrial } from './trial/identity.js';

const execFileAsync = promisify(execFile);
const SAFE_BINARY_NAME = /^[A-Za-z0-9._+-]+$/;

/**
 * Windows drive mounts visible from inside WSL (`/mnt/c`, …), read once from
 * /proc/mounts. WSL appends the Windows PATH to the Linux PATH (interop), so
 * on a distro with no Linux harness installed `claude` resolves to
 * `/mnt/c/Users/<user>/AppData/Roaming/npm/claude` — the *Windows* Claude
 * Code. That binary runs on the Windows side: its `~` is the Windows profile,
 * so it writes `~/.claude/projects/…/<session>.jsonl` where the WSL-side
 * server can never find it, and its cwd is a `\\wsl.localhost\…` UNC path.
 * The tmux pane looks healthy while the dashboard renders the empty welcome
 * state forever (PAN-3827). Such candidates are not harness binaries for
 * Overdeck: the resolver skips them and names them so the operator is told to
 * install the harness inside the distro instead of chasing a phantom session.
 *
 * WSL2 mounts drives as 9p with source `C:\` (octal-escaped as `C:\134`) and
 * `aname=drvfs` in the options; WSL1 uses the `drvfs` filesystem type.
 */
function detectWindowsMountRoots(): readonly string[] {
  if (process.platform !== 'linux') return [];
  let mounts: string;
  try {
    mounts = readFileSync('/proc/mounts', 'utf8');
  } catch {
    return [];
  }
  const roots: string[] = [];
  for (const line of mounts.split('\n')) {
    const [source, mountPoint, fsType, mountOptions = ''] = line.split(' ');
    if (!source || !mountPoint || !fsType) continue;
    const isDriveMount = (fsType === '9p' || fsType === 'drvfs')
      && (/^[A-Za-z]:/.test(source) || /(?:^|[,;])aname=drvfs(?:$|[,;])/.test(mountOptions));
    if (!isDriveMount) continue;
    // /proc/mounts octal-escapes spaces, tabs, newlines and backslashes.
    roots.push(mountPoint.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))));
  }
  return roots;
}

let cachedWindowsMountRoots: readonly string[] | undefined;

function windowsMountRoots(): readonly string[] {
  cachedWindowsMountRoots ??= detectWindowsMountRoots();
  return cachedWindowsMountRoots;
}

/** True when `path` lives on a Windows drive mounted into WSL. */
export function isWindowsInteropPath(path: string, roots: readonly string[] = windowsMountRoots()): boolean {
  return roots.some((root) => path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`));
}

export type ExecutableCommandRunner = (command: string, args: string[]) => Promise<string>;

export interface ExecutableResolutionOptions {
  /** Explicit executable selected by configuration. Must be an absolute path. */
  executablePath?: string;
  pathValue?: string;
  home?: string;
  cwd?: string;
  shell?: string;
  allowLoginShell?: boolean;
  accessExecutable?: (path: string) => Promise<void>;
  runCommand?: ExecutableCommandRunner;
  /** Windows drive mounts to treat as interop (test seam; defaults to /proc/mounts on WSL). */
  windowsMountRoots?: readonly string[];
  /** The system whose paths and program names count (test seam; defaults to this one). */
  platform?: NodeJS.Platform;
  /** The processor whose npm package counts on Windows (test seam; defaults to this one). */
  arch?: NodeJS.Architecture;
  /** Real path of an install, to list two links to one file once (test seam; defaults to `realpath`). */
  resolveRealPath?: (path: string) => Promise<string>;
}

export interface ExecutableResolution {
  /** Absolute executable path, or null when nothing usable was found. */
  path: string | null;
  /**
   * Executable candidates that were skipped because they live on a Windows
   * drive mounted into WSL. Non-empty with a null `path` means the harness is
   * installed on Windows but not inside the distro.
   */
  windowsInterop: string[];
}

export const defaultRunCommand: ExecutableCommandRunner = async (command, args) => {
  const { stdout } = await execFileAsync(command, args, {
    encoding: 'utf-8',
    timeout: 10_000,
  });
  return stdout;
};

export const pathsOf = (platform: NodeJS.Platform = process.platform) => (platform === 'win32' ? win32 : posix);

/** The `.exe` of Codex is in a package of its own for each processor. npm puts it below `@openai/codex`, or beside it. */
function codexPrograms(arch: NodeJS.Architecture): string[][] {
  const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch as string];
  if (!cpu) return [];
  const program = ['node_modules', '@openai', `codex-win32-${arch}`, 'vendor', `${cpu}-pc-windows-msvc`, 'bin', 'codex.exe'];
  return [['node_modules', '@openai', 'codex', ...program], program];
}

/** npm packages that bring an `.exe`: where it can be below the npm prefix, the usual place first. */
const NPM_PROGRAMS: Readonly<Record<string, (arch: NodeJS.Architecture) => string[][]>> = {
  claude: () => [['node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe']],
  codex: codexPrograms,
};

/** Where the program behind the `<name>.cmd` that npm writes into `prefix` on Windows can be; empty for a package without an `.exe`. */
export function npmProgramPaths(prefix: string, name: string, arch: NodeJS.Architecture = process.arch): string[] {
  return (NPM_PROGRAMS[name]?.(arch) ?? []).map((parts) => win32.join(prefix, ...parts));
}

/**
 * Where `binary` would be in `directory`. On Windows only an `.exe` counts: a
 * `.cmd` of npm starts only through cmd.exe, which breaks quoting, so its
 * program is taken instead (PAN-531, PAN-8132).
 */
export function candidatesIn(
  directory: string,
  binary: string,
  platform: NodeJS.Platform = process.platform,
  arch: NodeJS.Architecture = process.arch,
): string[] {
  if (platform !== 'win32') return [posix.join(directory, binary)];
  return [win32.join(directory, `${binary}.exe`), ...npmProgramPaths(directory, binary, arch)];
}

async function firstExecutable(
  directories: readonly string[],
  binary: string,
  { platform, arch }: ExecutableResolutionOptions,
  accessExecutable: (path: string) => Promise<void>,
): Promise<string | null> {
  const seen = new Set<string>();
  for (const candidate of directories.filter(Boolean).flatMap((directory) => candidatesIn(directory, binary, platform, arch))) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      await accessExecutable(candidate);
      return candidate;
    } catch {
      // Keep searching in the documented order.
    }
  }
  return null;
}

/**
 * Passes only native executables; a Windows-interop candidate is added to `windowsInterop` and refused. So is what a
 * trial must not find (PAN-8467).
 */
export function nativeExecutableGate(
  options: ExecutableResolutionOptions,
  windowsInterop: string[],
): (path: string) => Promise<void> {
  const mountRoots = options.windowsMountRoots ?? windowsMountRoots();
  const accessNative = options.accessExecutable ?? ((path: string) => access(path, constants.X_OK));
  return async (path) => {
    if (isHiddenFromTrial(path)) throw new Error(`A trial uses only its own programs, not ${path}`);
    await accessNative(path);
    if (isWindowsInteropPath(path, mountRoots)) {
      if (!windowsInterop.includes(path)) windowsInterop.push(path);
      throw new Error(`Windows interop executable is not usable from WSL: ${path}`);
    }
  };
}

export function pathDirectories(options: ExecutableResolutionOptions, cwd: string): string[] {
  const { delimiter, isAbsolute, resolve } = pathsOf(options.platform);
  return (options.pathValue ?? process.env['PATH'] ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((directory) => isAbsolute(directory) ? directory : resolve(cwd, directory));
}

/**
 * Well-known per-harness install directories. Each of these installers drops
 * its binary somewhere the server's inherited PATH does not reach: Claude
 * Code uses ~/.claude/local, and the Kimi Code CLI installs to
 * ~/.kimi-code/bin while only exporting it from the interactive section of
 * the user's shell rc — so a non-interactive login shell can't see it either.
 */
export function wellKnownDirectories(binary: string, home: string, platform: NodeJS.Platform = process.platform): string[] {
  const { join } = pathsOf(platform);
  const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
  return [
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.kimi-code', 'bin'),
    ...(binary === 'opencode' ? [join(home, '.opencode', 'bin')] : []),
    ...(binary === 'grok' ? [join(home, '.grok', 'bin')] : []),
    join(home, '.npm-global', 'bin'),
    // On Windows npm writes into its prefix itself; Overdeck installs into this one.
    ...(platform === 'win32' ? [join(home, '.local')] : []),
    // Where Google's own installer puts it.
    ...(platform === 'win32' && binary === 'agy' ? [join(localAppData, 'agy', 'bin')] : []),
    // Where OpenAI's own installer puts it.
    ...(platform === 'win32' && binary === 'codex' ? [join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin')] : []),
  ];
}

/** `<npm prefix -g>/bin`, or null: npm is optional. On Windows `npm` is a `.cmd`, so its usual folder is taken. */
export async function npmGlobalBinDirectory(runCommand: ExecutableCommandRunner, cwd: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const { join, resolve } = pathsOf(platform);
  if (platform === 'win32') return process.env.APPDATA ? join(process.env.APPDATA, 'npm') : null;
  try {
    const npmPrefix = (await runCommand('npm', ['prefix', '-g'])).trim().split('\n')[0]?.trim();
    return npmPrefix ? join(resolve(cwd, npmPrefix), 'bin') : null;
  } catch {
    return null;
  }
}

/** Resolve an executable to an absolute, executable path outside the server's inherited PATH alone. */
export async function resolveExecutable(
  binary: string,
  options: ExecutableResolutionOptions = {},
): Promise<string | null> {
  return (await resolveExecutableDetailed(binary, options)).path;
}

/**
 * {@link resolveExecutable}, plus the Windows-interop candidates it refused.
 * Every candidate — PATH entry, well-known install dir, npm/bun prefix, login
 * shell answer, even an explicitly configured path — passes through the same
 * gate, so a Windows binary can never leak into a launcher by any route.
 */
export async function resolveExecutableDetailed(
  binary: string,
  options: ExecutableResolutionOptions = {},
): Promise<ExecutableResolution> {
  if (!SAFE_BINARY_NAME.test(binary)) {
    throw new Error(`Invalid executable name: ${binary}`);
  }

  const { platform } = options;
  const { isAbsolute, join, resolve } = pathsOf(platform);
  const cwd = options.cwd ?? process.cwd();
  const home = resolve(cwd, options.home ?? homedir());
  const runCommand = options.runCommand ?? defaultRunCommand;
  const windowsInterop: string[] = [];
  const accessExecutable = nativeExecutableGate(options, windowsInterop);

  if (options.executablePath !== undefined) {
    if (!isAbsolute(options.executablePath)) {
      throw new Error(`Configured executable path must be absolute: ${options.executablePath}`);
    }
    try {
      await accessExecutable(options.executablePath);
      return { path: options.executablePath, windowsInterop };
    } catch {
      return { path: null, windowsInterop };
    }
  }

  const pathMatch = await firstExecutable(pathDirectories(options, cwd), binary, options, accessExecutable);
  if (pathMatch) return { path: pathMatch, windowsInterop };

  const fixedMatch = await firstExecutable(wellKnownDirectories(binary, home, platform), binary, options, accessExecutable);
  if (fixedMatch) return { path: fixedMatch, windowsInterop };

  const npmBin = await npmGlobalBinDirectory(runCommand, cwd, platform);
  const npmMatch = npmBin && await firstExecutable([npmBin], binary, options, accessExecutable);
  if (npmMatch) return { path: npmMatch, windowsInterop };

  const bunMatch = await firstExecutable([join(home, '.bun', 'bin')], binary, options, accessExecutable);
  if (bunMatch) return { path: bunMatch, windowsInterop };

  if (options.allowLoginShell !== false) {
    const shell = options.shell ?? process.env['SHELL'];
    if (shell) {
      try {
        const shellResult = (await runCommand(shell, ['-lc', `command -v ${binary}`]))
          .trim()
          .split('\n')[0]
          ?.trim();
        if (shellResult && isAbsolute(shellResult)) {
          await accessExecutable(shellResult);
          return { path: shellResult, windowsInterop };
        }
      } catch {
        // A login shell is the final optional fallback.
      }
    }
  }

  return { path: null, windowsInterop };
}
