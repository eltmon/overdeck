/**
 * Gets a tool of `pins.ts` onto this computer without sudo, Homebrew or a terminal (PAN-8103).
 *
 * `ensureManagedTool` first looks for a good enough tool of the user. One on the dashboard's own
 * PATH is used as it is. One that only the login shell finds (nvm, Homebrew in a macOS app) gets a
 * link in `tools/bin`. Else the pinned asset is downloaded, checked against its size and sha256,
 * unpacked beside its final folder and renamed into place, so a folder with the name of a version is
 * always complete. Nothing outside `<OVERDECK_HOME>/tools` is written.
 *
 * On Windows (PAN-8131) `tools/bin/<tool>` is a junction to the folder of the tool, for Git to the root
 * of Git for Windows. The user's Git counts only with its Git Bash (`findGitBash`), and no login shell is asked.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readFile, readlink, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, sep, win32 } from 'node:path';
import { rootCertificates } from 'node:tls';
import { promisify } from 'node:util';

import { compareVersions } from '../codex/model-floors.js';
import { resolveExecutableDetailed } from '../harness-binary.js';
import { getOverdeckHome } from '../paths.js';
import { isHiddenFromTrial } from '../trial/identity.js';
import { findGitBash } from '../windows/git-bash.js';
import { fetchPinned, type DownloadProgress } from './download.js';
import { renderGitWrapper } from './git-wrapper.js';
import { managedToolsBinDir, managedToolsDir, pathDelimiter, pathWithoutManagedTools } from './path.js';
import { MANAGED_TOOLS, managedToolAsset, type ManagedTool, type ManagedToolAsset, type ManagedToolSpec } from './pins.js';

const execFileAsync = promisify(execFile);

const APPLE_GIT_STUB = '/usr/bin/git';

/** How long Defender may hold the files of a fresh folder before its rename fails for good. */
export const HELD_FOLDER = { codes: ['EPERM', 'EBUSY', 'EACCES'], retries: 20, waitMs: 500 };

/**
 * CLIProxy has a home of its own (`cliproxy.ts`), and so have Herdr on Linux and macOS
 * (`herdr-setup/binary.ts`) and Antigravity (`antigravity-install.ts`). All use `download.ts`.
 */
export type InstallableTool = Exclude<ManagedTool, 'cliproxy' | 'agy'>;

/** What one install try found out about the user's own tools, so that its steps look only once (PAN-8521). */
export type OwnToolLookups = Map<InstallableTool, Promise<{ path: string; onPath: boolean } | null>>;

export interface ManagedToolDeps {
  /** Default `getOverdeckHome()`. */
  home?: string;
  /** Default the user's home folder. */
  userHome?: string;
  /** Default `process.env.PATH`. */
  pathEnv?: string;
  /** The login shell; default `$SHELL`. */
  shell?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
  /** How much of a download has arrived. A caller that joins a running install hears nothing. */
  onProgress?: DownloadProgress;
  /** Runs a program and resolves what it printed. Default: `execFile` with a 10 s limit. */
  run?: (file: string, args: string[]) => Promise<string>;
  /** Tests only: the user's own tool on `pathValue`, or in the places its installer uses. */
  findOwn?: (tool: InstallableTool, pathValue: string) => Promise<string | null>;
  /** Tests only; default `MANAGED_TOOLS`. */
  specs?: Readonly<Record<ManagedTool, ManagedToolSpec>>;
  /** Answers about the user's own tools that the caller's other steps share. Without it every call looks. */
  lookups?: OwnToolLookups;
}

export type ManagedToolResult =
  | { status: 'system' | 'linked' | 'installed'; path: string; message: string }
  | { status: 'unsupported'; message: string }
  /** `error` is what went wrong, for `isConnectionFailure`. */
  | { status: 'failed'; message: string; error: unknown };

/** The command works for the caller: `path` is on PATH or linked in `tools/bin`. */
export function managedToolUsable(result: ManagedToolResult): result is Extract<ManagedToolResult, { path: string }> {
  return result.status !== 'unsupported' && result.status !== 'failed';
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// ─── The user's own tools ─────────────────────────────────────────────────────

interface Context {
  tool: InstallableTool;
  spec: ManagedToolSpec;
  home: string;
  binDir: string;
  /** PATH without the managed folders. */
  path: string;
  platform: NodeJS.Platform;
  run: (file: string, args: string[]) => Promise<string>;
  deps: ManagedToolDeps;
}

function contextOf(tool: InstallableTool, deps: ManagedToolDeps): Context {
  const home = deps.home ?? getOverdeckHome();
  const binDir = managedToolsBinDir(home);
  const platform = deps.platform ?? process.platform;
  const path = pathWithoutManagedTools(deps.pathEnv ?? process.env.PATH, platform, home);
  const run = deps.run ?? (async (file: string, args: string[]) => {
    const { stdout, stderr } = await execFileAsync(file, args, { timeout: 10_000, windowsHide: true, env: { ...process.env, PATH: path } });
    return stdout.trim() ? stdout : stderr;
  });
  return { tool, spec: (deps.specs ?? MANAGED_TOOLS)[tool], home, binDir, path, platform, run, deps };
}

const executable = (path: string): Promise<boolean> => access(path, constants.X_OK).then(() => true, () => false);

/** `path` answers its version, and the version is good enough. Never runs Apple's git stub, which opens a dialog. */
async function isGoodEnough({ tool, spec, platform, run }: Context, path: string): Promise<boolean> {
  try {
    if (platform === 'darwin' && path === APPLE_GIT_STUB) await run('/usr/bin/xcode-select', ['-p']);
    const answer = await run(path, [tool === 'tmux' ? '-V' : '--version']);
    // Ollama names the version of the running server first, and its own only when that differs.
    const own = tool === 'ollama' ? answer.match(/client version is (.+)/)?.[1] : undefined;
    const version = (own ?? answer).match(/\d+\.\d+(?:\.\d+)?/)?.[0];
    if (tool === 'node' && !(await executable(join(dirname(path), platform === 'win32' ? 'npm.cmd' : 'npm')))) return false;
    return spec.minVersion === undefined || (version !== undefined && compareVersions(version, spec.minVersion) >= 0);
  } catch {
    return false;
  }
}

async function findOwnTool({ tool, platform, home, run, deps }: Context, pathValue: string): Promise<string | null> {
  if (deps.findOwn) return deps.findOwn(tool, pathValue);
  if (platform === 'win32' && tool === 'git') {
    const named = process.env.CLAUDE_CODE_GIT_BASH_PATH;
    const isManaged = named?.toLowerCase().startsWith(managedToolsDir(home).toLowerCase() + sep);
    const bash = await findGitBash({ env: { ...process.env, PATH: pathValue, ...(isManaged ? { CLAUDE_CODE_GIT_BASH_PATH: undefined } : {}) } });
    return bash && join(dirname(dirname(bash)), 'cmd', 'git.exe');
  }
  return (await resolveExecutableDetailed(tool, {
    pathValue,
    runCommand: run,
    ...(platform === 'win32' ? { allowLoginShell: false } : {}),
    ...(deps.userHome === undefined ? {} : { home: deps.userHome }),
    ...(deps.shell === undefined ? {} : { shell: deps.shell }),
  })).path;
}

/** Whether a command in `dir` is found on `pathValue`. Windows ignores case and a last backslash. */
function isOnPath(dir: string, pathValue: string, platform: NodeJS.Platform): boolean {
  const entries = pathValue.split(pathDelimiter(platform));
  if (platform !== 'win32') return entries.includes(dir);
  const plain = (entry: string): string => win32.join(entry, '.').toLowerCase();
  return entries.some((entry) => entry !== '' && plain(entry) === plain(dir));
}

/** The user's good enough tool, and whether the dashboard's own PATH leads to it. */
function findUserTool(context: Context): Promise<{ path: string; onPath: boolean } | null> {
  const { tool, deps } = context;
  const known = deps.lookups?.get(tool);
  if (known) return known;
  const look = lookForUserTool(context);
  deps.lookups?.set(tool, look);
  return look;
}

async function lookForUserTool(context: Context): Promise<{ path: string; onPath: boolean } | null> {
  const { tool, path: pathValue, binDir, home, platform } = context;
  const resolve = (value: string) => findOwnTool(context, value);
  const usable = async (path: string | null): Promise<string | null> =>
    (path !== null && dirname(path) !== binDir && !isHiddenFromTrial(path) && await isGoodEnough(context, path) ? path : null);

  const first = await resolve(pathValue);
  const onPath = first !== null && isOnPath(dirname(first), pathValue, platform);
  const own = await usable(first);
  if (own) return { path: own, onPath };
  // What is on PATH is too old: the user may have a newer one where only the login shell looks.
  const other = onPath ? await resolve('') : null;
  const newer = other === first ? null : await usable(other);
  if (newer) return { path: newer, onPath: false };
  return null;
}

// ─── Links ────────────────────────────────────────────────────────────────────

/** Put a new entry at `path` in one step, so a running agent never finds the command missing. */
async function replaceEntry(path: string, create: (temp: string) => Promise<void>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${basename(path)}-${randomBytes(6).toString('hex')}`);
  try {
    await create(temp);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

async function linkCommand(binDir: string, name: string, target: string): Promise<void> {
  const link = join(binDir, name);
  if (await readlink(link).catch(() => null) === target) return;
  await replaceEntry(link, (temp) => symlink(target, temp));
}

/**
 * Windows: make `tools/bin/<tool>` a junction to the folder of `exe`, for Git to the root above its `cmd`.
 * A rename over a junction fails while a program runs from it, so the old one is unlinked first.
 */
async function linkFolder({ tool, binDir }: Context, exe: string): Promise<void> {
  const target = tool === 'git' ? dirname(dirname(exe)) : dirname(exe);
  const link = join(binDir, tool);
  const current = await readlink(link).catch(() => null);
  if (current?.replace(/[\\/]+$/, '') === target.replace(/[\\/]+$/, '')) return;
  await replaceEntry(link, async (temp) => {
    await symlink(target, temp, 'junction');
    if (current !== null) await unlink(link);
  });
}

/** Link the user's tool, and for node its npm and npx. `onlyExisting` repairs links that are there already. */
async function linkUserTool(context: Context, path: string, onlyExisting: boolean): Promise<void> {
  const { spec, tool, binDir, platform } = context;
  if (platform === 'win32') {
    if (!onlyExisting || await lstat(join(binDir, tool)).then(() => true, () => false)) await linkFolder(context, path);
    return;
  }
  const names = new Set(Object.values(spec.assets).flatMap((asset) => Object.keys(asset.links)));
  for (const name of names.size > 0 ? names : [tool]) {
    const target = name === tool ? path : join(dirname(path), name);
    if (onlyExisting && !(await lstat(join(binDir, name)).then(() => true, () => false))) continue;
    if (await executable(target)) await linkCommand(binDir, name, target);
  }
}

async function linkManagedTool(context: Context, asset: ManagedToolAsset, dir: string): Promise<void> {
  const { tool, home, binDir, platform } = context;
  if (platform === 'win32') return linkFolder(context, join(dir, asset.links[tool]!));
  if (tool !== 'git') {
    for (const [name, inner] of Object.entries(asset.links)) await linkCommand(binDir, name, join(dir, inner));
    return;
  }
  const ownCaBundle = join(managedToolsDir(home), 'ca.pem');
  if (platform === 'linux') await replaceEntry(ownCaBundle, (temp) => writeFile(temp, `${rootCertificates.join('\n')}\n`));
  const script = renderGitWrapper(platform, dir, join(dir, asset.links.git!), ownCaBundle);
  const wrapper = join(binDir, 'git');
  const isLink = await lstat(wrapper).then((stats) => stats.isSymbolicLink(), () => false);
  if (!isLink && await readFile(wrapper, 'utf8').catch(() => null) === script) return;
  await replaceEntry(wrapper, (temp) => writeFile(temp, script, { mode: 0o755 }));
}

// ─── The entry points ─────────────────────────────────────────────────────

const versionDir = ({ home, tool, spec }: Context): string => join(managedToolsDir(home), tool, spec.version);

/** What the caller runs: the command in `tools/bin`, on Windows the program behind the junction. */
function managedCommand({ tool, binDir, platform }: Context, asset: ManagedToolAsset): string {
  if (platform !== 'win32') return join(binDir, tool);
  const inner = asset.links[tool]!;
  return join(binDir, tool, tool === 'git' ? inner : basename(inner));
}

/** Rename the unpacked folder into place, or drop it when another process of this home was faster: that one is as complete. */
export async function moveIntoPlace(staging: string, dir: string, platform: NodeJS.Platform): Promise<void> {
  for (let retries = 0; ; retries += 1) {
    try {
      return await rename(staging, dir);
    } catch (error) {
      const there = await executable(dir);
      const held = platform === 'win32' && HELD_FOLDER.codes.includes((error as NodeJS.ErrnoException).code ?? '');
      if (there || !held || retries === HELD_FOLDER.retries) {
        await rm(staging, { recursive: true, force: true });
        if (there) return;
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, HELD_FOLDER.waitMs));
    }
  }
}

async function ensure(context: Context): Promise<ManagedToolResult> {
  const { tool, spec, home, platform, deps, run } = context;
  const found = await findUserTool(context);
  if (found) {
    await linkUserTool(context, found.path, found.onPath);
    return { status: found.onPath ? 'system' : 'linked', path: found.path, message: `${spec.label} is already on this computer: ${found.path}` };
  }

  const arch = deps.arch ?? process.arch;
  const asset = managedToolAsset(spec, platform, arch);
  if (!asset) return { status: 'unsupported', message: `Overdeck has no ${spec.label} build for ${platform}-${arch}.` };

  const dir = versionDir(context);
  if (!(await executable(dir))) {
    const id = `${spec.version}-${randomBytes(6).toString('hex')}`;
    const staging = join(dirname(dir), `.${id}`);
    await fetchPinned(asset, { file: join(managedToolsDir(home), 'tmp', `${tool}-${id}`), dir: staging }, deps.fetchImpl, platform, deps.onProgress);
    await moveIntoPlace(staging, dir, platform);
  }
  // Before the link: a build that cannot run here must not hide a tool of the user that can.
  await run(join(dir, asset.links[tool]!), [tool === 'tmux' ? '-V' : '--version']);
  await linkManagedTool(context, asset, dir);
  return { status: 'installed', path: managedCommand(context, asset), message: `${spec.label} ${spec.version} is installed.` };
}

const running = new Map<string, Promise<ManagedToolResult>>();

/**
 * Make `tool` usable and say how. Never throws, never runs sudo, Homebrew or curl. A second call for the same
 * tool in this process joins the first.
 */
export function ensureManagedTool(tool: InstallableTool, deps: ManagedToolDeps = {}): Promise<ManagedToolResult> {
  const context = contextOf(tool, deps);
  const key = versionDir(context);
  const current = running.get(key);
  if (current) return current;
  const job = ensure(context)
    .catch((error: unknown): ManagedToolResult => ({
      status: 'failed',
      message: `Overdeck could not get ${context.spec.label} ${context.spec.version}: ${errorText(error)}`,
      error,
    }))
    .finally(() => running.delete(key));
  running.set(key, job);
  return job;
}

/**
 * Point each of `tools` that is in `tools/bin` at the user's own one, when the computer has a good one by now.
 * Downloads nothing.
 */
export async function repairToolLinks(tools: readonly InstallableTool[], deps: ManagedToolDeps = {}): Promise<void> {
  await Promise.all(tools.map(async (tool) => {
    const context = contextOf(tool, deps);
    if (!(await lstat(join(context.binDir, tool)).then(() => true, () => false))) return;
    const found = await findUserTool(context);
    if (found) await linkUserTool(context, found.path, true);
  }));
}

/** Which of `tools` must be downloaded, and how many bytes that is. Tools without a build for this computer are left out. */
export async function planManagedTools(
  tools: readonly InstallableTool[],
  deps: ManagedToolDeps = {},
): Promise<{ missing: InstallableTool[]; bytes: number }> {
  const sizes = await Promise.all(tools.map(async (tool) => {
    const context = contextOf(tool, deps);
    const asset = managedToolAsset(context.spec, context.platform, deps.arch ?? process.arch);
    if (!asset || await executable(versionDir(context)) || await findUserTool(context)) return 0;
    return asset.bytes;
  }));
  return { missing: tools.filter((_, index) => sizes[index]! > 0), bytes: sizes.reduce((sum, size) => sum + size, 0) };
}
