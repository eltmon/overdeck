import { execFile } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { promisify } from 'node:util';

import { loadConfigSync } from './config-yaml.js';
import type { HarnessBinaryConfigKey } from '@overdeck/contracts';
import { GeminiHarnessError, googleHarnessRefusal } from './harness-policy.js';
import { getHarnessBehavior } from './runtimes/behavior.js';
import type { RuntimeName } from './runtimes/types.js';
import { bashPathEntry } from './windows/git-bash.js';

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

const HARNESS_BINARY_BY_RUNTIME: Record<RuntimeName, string> = {
  'claude-code': 'claude',
  pi: 'pi',
  ohmypi: 'omp',
  codex: 'codex',
  acp: 'kimi',
  opencode: 'opencode',
  'kimi-code': 'kimi',
  muse: 'muse',
  'prime-agent': 'prime-agent',
  grok: 'grok',
  antigravity: 'agy',
};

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

const defaultRunCommand: ExecutableCommandRunner = async (command, args) => {
  const { stdout } = await execFileAsync(command, args, {
    encoding: 'utf-8',
    timeout: 10_000,
  });
  return stdout;
};

const pathsOf = (platform: NodeJS.Platform = process.platform) => (platform === 'win32' ? win32 : posix);

/** npm packages that bring an `.exe`: where it is below the npm prefix. */
const NPM_PROGRAMS: Readonly<Record<string, readonly string[]>> = {
  claude: ['node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'],
};

/** The program behind the `<name>.cmd` that npm writes into `prefix` on Windows, or null for a package without an `.exe`. */
export function npmProgramPath(prefix: string, name: string): string | null {
  const parts = NPM_PROGRAMS[name];
  return parts ? win32.join(prefix, ...parts) : null;
}

/**
 * Where `binary` would be in `directory`. On Windows only an `.exe` counts: a
 * `.cmd` of npm starts only through cmd.exe, which breaks quoting, so its
 * program is taken instead (PAN-531, PAN-8132).
 */
function candidatesIn(directory: string, binary: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'win32') return [posix.join(directory, binary)];
  const npmProgram = npmProgramPath(directory, binary);
  return [win32.join(directory, `${binary}.exe`), ...(npmProgram ? [npmProgram] : [])];
}

async function firstExecutable(
  directories: readonly string[],
  binary: string,
  platform: NodeJS.Platform | undefined,
  accessExecutable: (path: string) => Promise<void>,
): Promise<string | null> {
  const seen = new Set<string>();
  for (const candidate of directories.filter(Boolean).flatMap((directory) => candidatesIn(directory, binary, platform))) {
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

/** Passes only native executables; a Windows-interop candidate is added to `windowsInterop` and refused. */
function nativeExecutableGate(
  options: ExecutableResolutionOptions,
  windowsInterop: string[],
): (path: string) => Promise<void> {
  const mountRoots = options.windowsMountRoots ?? windowsMountRoots();
  const accessNative = options.accessExecutable ?? ((path: string) => access(path, constants.X_OK));
  return async (path) => {
    await accessNative(path);
    if (isWindowsInteropPath(path, mountRoots)) {
      if (!windowsInterop.includes(path)) windowsInterop.push(path);
      throw new Error(`Windows interop executable is not usable from WSL: ${path}`);
    }
  };
}

function pathDirectories(options: ExecutableResolutionOptions, cwd: string): string[] {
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
function wellKnownDirectories(binary: string, home: string, platform: NodeJS.Platform = process.platform): string[] {
  const { join } = pathsOf(platform);
  return [
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.kimi-code', 'bin'),
    ...(binary === 'opencode' ? [join(home, '.opencode', 'bin')] : []),
    ...(binary === 'grok' ? [join(home, '.grok', 'bin')] : []),
    join(home, '.npm-global', 'bin'),
    // On Windows npm writes into its prefix itself; Overdeck installs into this one.
    ...(platform === 'win32' ? [join(home, '.local')] : []),
  ];
}

/** `<npm prefix -g>/bin`, or null: npm is optional. On Windows `npm` is a `.cmd`, so its usual folder is taken. */
async function npmGlobalBinDirectory(runCommand: ExecutableCommandRunner, cwd: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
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

  const pathMatch = await firstExecutable(pathDirectories(options, cwd), binary, platform, accessExecutable);
  if (pathMatch) return { path: pathMatch, windowsInterop };

  const fixedMatch = await firstExecutable(wellKnownDirectories(binary, home, platform), binary, platform, accessExecutable);
  if (fixedMatch) return { path: fixedMatch, windowsInterop };

  const npmBin = await npmGlobalBinDirectory(runCommand, cwd, platform);
  const npmMatch = npmBin && await firstExecutable([npmBin], binary, platform, accessExecutable);
  if (npmMatch) return { path: npmMatch, windowsInterop };

  const bunMatch = await firstExecutable([join(home, '.bun', 'bin')], binary, platform, accessExecutable);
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

export function harnessBinaryName(harness: RuntimeName): string {
  return HARNESS_BINARY_BY_RUNTIME[harness];
}

const CONFIGURED_BINARY_PATH: Record<HarnessBinaryConfigKey, () => string | undefined> = {
  'acp.kimi.binaryPath': () => loadConfigSync().config.acp?.kimi?.binaryPath,
  'kimiCode.binaryPath': () => loadConfigSync().config.kimiCode?.binaryPath,
};

export function configuredHarnessBinaryPath(harness: RuntimeName): string | undefined {
  const key = getHarnessBehavior(harness).capabilities.binaryConfigKey;
  return key === null ? undefined : CONFIGURED_BINARY_PATH[key]();
}

function withConfiguredExecutable(
  harness: RuntimeName,
  options: ExecutableResolutionOptions = {},
): ExecutableResolutionOptions {
  if (options.executablePath !== undefined) return options;
  const executablePath = configuredHarnessBinaryPath(harness);
  return executablePath === undefined ? options : { ...options, executablePath };
}

export async function resolveHarnessBinary(
  harness: RuntimeName,
  options?: ExecutableResolutionOptions,
): Promise<string | null> {
  return (await resolveHarnessBinaryDetailed(harness, options)).path;
}

export async function resolveHarnessBinaryDetailed(
  harness: RuntimeName,
  options?: ExecutableResolutionOptions,
): Promise<ExecutableResolution> {
  return resolveExecutableDetailed(harnessBinaryName(harness), withConfiguredExecutable(harness, options));
}

/** Every install of a harness in search order, one entry per real path. A configured path is the only install (PAN-6891 D6). */
export async function listHarnessInstalls(
  harness: RuntimeName,
  options?: ExecutableResolutionOptions,
): Promise<string[]> {
  const binary = harnessBinaryName(harness);
  const effectiveOptions = withConfiguredExecutable(harness, options);
  if (effectiveOptions.executablePath !== undefined) {
    const { path } = await resolveExecutableDetailed(binary, effectiveOptions);
    return path === null ? [] : [path];
  }

  const { platform } = effectiveOptions;
  const { join, resolve } = pathsOf(platform);
  const cwd = effectiveOptions.cwd ?? process.cwd();
  const home = resolve(cwd, effectiveOptions.home ?? homedir());
  const resolveRealPath = effectiveOptions.resolveRealPath ?? ((path: string) => realpath(path));
  const accessExecutable = nativeExecutableGate(effectiveOptions, []);
  const npmBin = await npmGlobalBinDirectory(effectiveOptions.runCommand ?? defaultRunCommand, cwd, platform);
  const directories = [
    ...pathDirectories(effectiveOptions, cwd),
    ...wellKnownDirectories(binary, home, platform),
    ...(npmBin ? [npmBin] : []),
    join(home, '.bun', 'bin'),
  ];

  const installs = new Map<string, string>();
  for (const candidate of directories.flatMap((directory) => candidatesIn(directory, binary, platform))) {
    try {
      await accessExecutable(candidate);
    } catch {
      continue;
    }
    const realPath = await resolveRealPath(candidate).catch(() => candidate);
    if (!installs.has(realPath)) installs.set(realPath, candidate);
  }
  return [...installs.values()];
}

export async function requireHarnessBinary(
  harness: RuntimeName,
  options?: ExecutableResolutionOptions,
): Promise<string> {
  const binary = harnessBinaryName(harness);
  const effectiveOptions = withConfiguredExecutable(harness, options);
  const { path: resolved, windowsInterop } = await resolveExecutableDetailed(binary, effectiveOptions);
  if (resolved) return resolved;

  const { binaryLabel: harnessName, installHint } = getHarnessBehavior(harness).capabilities;
  if (windowsInterop.length > 0) {
    // The only usable-looking candidate is the Windows install reached through
    // WSL interop. Launching it "works" — the pane shows a live TUI — but its
    // transcript lands in the Windows profile where this server can't read it,
    // so the dashboard would show an empty conversation forever (PAN-3827).
    throw new Error(
      `${harnessName} executable "${binary}" only resolves to a Windows install through WSL interop (${windowsInterop[0]}). ` +
        `Windows binaries run outside this distro and write their transcripts to the Windows user profile, where Overdeck cannot read them. ` +
        `Install ${harnessName} inside WSL${installHint ? ` (${installHint})` : ''}, then restart Overdeck. No terminal session was created.`,
    );
  }
  if (effectiveOptions.executablePath) {
    throw new Error(
      `${harnessName} configured executable "${effectiveOptions.executablePath}" was not found or is not executable. Fix its configured path, then restart Overdeck. No terminal session was created.`,
    );
  }
  throw new Error(
    `${harnessName} executable "${binary}" was not found. Install ${harnessName} or add its installation directory to PATH, then restart Overdeck. No terminal session was created.`,
  );
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function harnessPathExport(resolvedBinary: string, platform?: NodeJS.Platform): string {
  return `export PATH=${shellQuote(bashPathEntry(pathsOf(platform).dirname(resolvedBinary), platform))}:"$PATH"`;
}

export interface HarnessLaunchOptions extends ExecutableResolutionOptions {
  /** Model the launch will run. Claude Code (PAN-4359) and Codex (PAN-6891) launches check its minimum CLI version; a Google model is refused on every harness but Antigravity (PAN-7431). */
  model?: string;
}

export async function prepareHarnessLaunch(
  harness: RuntimeName,
  options?: HarnessLaunchOptions,
): Promise<{ binaryPath: string; pathExport: string }> {
  const { model, ...resolution } = options ?? {};
  const googleRefusal = model ? googleHarnessRefusal(harness, model) : null;
  if (googleRefusal) throw new GeminiHarnessError(googleRefusal);
  let binaryPath = await requireHarnessBinary(harness, resolution);
  const { launchPreflight } = getHarnessBehavior(harness).capabilities;
  if (launchPreflight === 'claude-code-model-minimum') {
    const { assertClaudeCodeSupportsModel, pickClaudeCodeInstall } = await import('./claude-code/requirements.js');
    binaryPath = await pickClaudeCodeInstall(binaryPath, model, () => listHarnessInstalls(harness, resolution));
    await assertClaudeCodeSupportsModel(binaryPath, model);
  }
  if (launchPreflight === 'codex-model-minimum') {
    const { ensureCodexSupportsModel } = await import('./codex/launch-floor.js');
    binaryPath = await ensureCodexSupportsModel(binaryPath, model, () => listHarnessInstalls(harness, resolution));
  }
  return { binaryPath, pathExport: harnessPathExport(binaryPath, resolution.platform) };
}
