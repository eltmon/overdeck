import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';

import { loadConfigSync } from './config-yaml.js';
import type { HarnessBinaryConfigKey } from '@overdeck/contracts';
import {
  candidatesIn,
  defaultRunCommand,
  nativeExecutableGate,
  npmGlobalBinDirectory,
  pathDirectories,
  pathsOf,
  resolveExecutableDetailed,
  wellKnownDirectories,
  type ExecutableResolution,
  type ExecutableResolutionOptions,
} from './executable-search.js';
import { GeminiHarnessError, googleHarnessRefusal } from './harness-policy.js';
import { getHarnessBehavior } from './runtimes/behavior.js';
import type { RuntimeName } from './runtimes/types.js';
import { bashPathEntry } from './windows/git-bash.js';

export { isWindowsInteropPath, npmProgramPaths, resolveExecutable, resolveExecutableDetailed } from './executable-search.js';
export type { ExecutableCommandRunner, ExecutableResolution, ExecutableResolutionOptions } from './executable-search.js';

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

export const HARNESS_BINARIES: readonly string[] = Object.values(HARNESS_BINARY_BY_RUNTIME);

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

  const { platform, arch } = effectiveOptions;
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
  for (const candidate of directories.flatMap((directory) => candidatesIn(directory, binary, platform, arch))) {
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
