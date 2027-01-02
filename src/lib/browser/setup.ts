// Ported from t3code (MIT, Copyright (c) 2026 T3 Tools Inc.)
// upstream: apps/server/src/cli/browser.ts @ c60c07ab2a1
/**
 * `pan browser setup` (PAN-6037, T3-34, PRD §5.13): readies this host for Overdeck's browser.
 *
 * 1. Unprivileged: downloads Playwright's Chromium (`playwright-core install chromium`) when it
 *    is missing. On macOS and Windows that is all.
 * 2. Linux (ported checks): a blocked sandbox (Ubuntu 23.10+ AppArmor), missing shared
 *    libraries, and missing fonts.
 * 3. Not root, with root work to do: prints what is missing and the exact `sudo` command, and
 *    exits 1.
 * 4. Root (under sudo): never downloads; finds the invoking user's Chromium through their home
 *    (`getent passwd $SUDO_USER`), writes and loads the AppArmor profile, and installs
 *    libraries and fonts with apt-get. Without apt-get it prints the package names.
 *
 * Adapted from t3code's Effect CLI command to one async function with injected host actions;
 * t3code's chrome-headless-shell directory scan becomes Playwright's Chromium path, and an
 * external engine (`browser.engine: external`) gets no AppArmor rule from Overdeck.
 */
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import { Effect } from 'effect';

import type { NormalizedBrowserConfig } from '../config-yaml/browser.js';
import { installMarker } from './engine.js';
import * as HostProcess from './host-process.js';
import {
  APPARMOR_PROFILE_HEADER,
  APPARMOR_PROFILE_PATH,
  apparmorProfile,
  DEBIAN_PACKAGES,
  missingLibraries,
  parseMissingLibraries,
  PreviewBrowserRootError,
  sandboxBlocked,
  usernsRestricted,
} from './preview-browser-host.js';

export const FONT_PACKAGES = ['fontconfig', 'fonts-liberation'];

export interface BrowserSetupDeps {
  readonly config: NormalizedBrowserConfig;
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** `sudo <pan> browser setup`, spelled with the running CLI. */
  readonly setupCommand: string;
  readonly log: (line: string) => void;
  readonly exists: (path: string) => Promise<boolean>;
  /** A file's text, or null when it cannot be read. */
  readonly readFile: (path: string) => Promise<string | null>;
  readonly writeFile: (path: string, text: string) => Promise<void>;
  /** Owned by root and writable by no one else (safe for root to execute). */
  readonly isRootOwned: (path: string) => Promise<boolean>;
  /** Runs a command with inherited stdio; resolves its exit code. */
  readonly run: (command: string, args: readonly string[]) => Promise<number>;
  /** Runs a command and resolves its stdout ('' on any failure). */
  readonly capture: (command: string, args: readonly string[], env?: Record<string, string>) => Promise<string>;
  /** Playwright's Chromium path for the current user's cache; throws without playwright-core. */
  readonly executablePath: () => string;
  /** playwright-core's cli.js. */
  readonly playwrightCli: () => string;
  readonly homedir: () => string;
  readonly usernsRestricted: () => Promise<boolean>;
  /** Blocked for this executable: no profile, or Overdeck's profile names another binary. */
  readonly sandboxBlocked: (executable: string | undefined) => Promise<boolean>;
  /**
   * Runs `<executable> --version` and `ldd <executable>`. With `runAs`, both run as that user:
   * under sudo the binary sits in the invoking user's home, which root must never execute.
   */
  readonly missingLibraries: (executable: string, runAs?: { readonly uid: number; readonly gid: number }) => Promise<readonly string[]>;
}

export interface BrowserSetupResult {
  readonly exitCode: 0 | 1;
  readonly ready: boolean;
  readonly needsRoot: boolean;
  readonly missingLibraries: readonly string[];
  readonly needsFonts: boolean;
  readonly sandboxBlocked: boolean;
}

class BrowserSetupStepError extends Error {
  constructor(step: string, detail: string) {
    super(`Could not ${step}: ${detail}`);
  }
}

const runEffect = <A>(effect: Effect.Effect<A, unknown, never>) => Effect.runPromise(effect);

export function defaultBrowserSetupDeps(
  config: NormalizedBrowserConfig,
  setupCommand: string,
  overrides: Partial<BrowserSetupDeps> = {},
): BrowserSetupDeps {
  const require = createRequire(import.meta.url);
  const platform = process.platform;
  const uid = process.getuid?.();
  const withHost = <A, E>(effect: Effect.Effect<A, E, unknown>) =>
    runEffect(
      (effect as Effect.Effect<A, E, never>).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.UserId, uid),
        Effect.provide(NodeServicesLayer),
      ) as Effect.Effect<A, unknown, never>,
    );
  return {
    config,
    platform,
    uid,
    env: process.env,
    setupCommand,
    log: (line) => console.log(line),
    exists: (path) => access(path, constants.F_OK).then(() => true, () => false),
    readFile: (path) => readFile(path, 'utf8').catch(() => null),
    writeFile: (path, text) => writeFile(path, text, 'utf8'),
    isRootOwned: async (path) => {
      try {
        const info = await stat(path);
        return info.uid === 0 && (info.mode & 0o022) === 0;
      } catch {
        return false;
      }
    },
    run: (command, args) =>
      new Promise((resolve, reject) => {
        const child = spawn(command, [...args], { stdio: 'inherit' });
        child.once('error', reject);
        child.once('exit', (code) => resolve(code ?? 1));
      }),
    capture: (command, args, env) => captureOutput(command, args, { env: { ...process.env, ...env } }),
    executablePath: () =>
      (require('playwright-core') as typeof import('playwright-core')).chromium.executablePath(),
    playwrightCli: () => join(dirname(require.resolve('playwright-core/package.json')), 'cli.js'),
    homedir,
    usernsRestricted: () => withHost(usernsRestricted),
    sandboxBlocked: (executable) => withHost(sandboxBlocked(executable)),
    missingLibraries: async (executable, runAs) => {
      if (!runAs) return withHost(missingLibraries(executable));
      // As the invoking user, with a minimal environment (no root PATH or LD_* settings).
      const options = { uid: runAs.uid, gid: runAs.gid, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stderr: true };
      const versionOutput = await captureOutput(executable, ['--version'], options);
      if (!/error while loading shared libraries/.test(versionOutput)) return [];
      return parseMissingLibraries(versionOutput, await captureOutput('ldd', [executable], options));
    },
    ...overrides,
  };
}

/** Runs a command and resolves its stdout (and stderr if asked), '' on failure, killed after 5 s. */
function captureOutput(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; uid?: number; gid?: number; stderr?: boolean },
): Promise<string> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        stdio: ['ignore', 'pipe', options.stderr ? 'pipe' : 'ignore'],
        ...(options.env ? { env: options.env } : {}),
        ...(options.uid === undefined ? {} : { uid: options.uid }),
        ...(options.gid === undefined ? {} : { gid: options.gid }),
      });
    } catch {
      resolve('');
      return;
    }
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    const append = (chunk: Buffer) => {
      out += chunk.toString();
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.once('error', () => {
      clearTimeout(timer);
      resolve('');
    });
    child.once('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

/** The invoking user's ids under sudo, or null (not sudo, or sudo from root). */
function invokingUserIds(deps: BrowserSetupDeps): { uid: number; gid: number } | null {
  const uid = Number(deps.env.SUDO_UID);
  const gid = Number(deps.env.SUDO_GID);
  return Number.isInteger(uid) && Number.isInteger(gid) && uid > 0 ? { uid, gid } : null;
}

/** Under sudo, Playwright's cache is the invoking user's, not root's (t3 `setupBaseDir`). */
async function invokingUserHome(deps: BrowserSetupDeps): Promise<string | null> {
  const user = deps.env.SUDO_USER;
  if (deps.uid !== 0 || user === undefined || user === 'root') return null;
  const entry = await deps.capture('getent', ['passwd', user]);
  return entry.trim().split(':')[5] || null;
}

async function aptOffers(deps: Pick<BrowserSetupDeps, 'capture'>, name: string): Promise<boolean> {
  const policy = await deps.capture('apt-cache', ['policy', name], { LC_ALL: 'C' });
  const candidate = /Candidate:\s*(\S+)/.exec(policy)?.[1];
  return candidate !== undefined && candidate !== '(none)';
}

/**
 * Whether Overdeck writes its AppArmor profile: none on disk, or Overdeck's own profile naming
 * another binary. An administrator's profile (no Overdeck header) is only reloaded (PAN-6336).
 */
export function profileNeedsWrite(onDisk: string | null, wanted: string): boolean {
  return onDisk === null || (onDisk.startsWith(APPARMOR_PROFILE_HEADER) && onDisk !== wanted);
}

/** The Debian package for each needed library: the first name apt offers, else the first name (PAN-6336). */
export async function chooseDebianPackages(deps: Pick<BrowserSetupDeps, 'capture'>): Promise<string[]> {
  const packages: string[] = [];
  for (const names of DEBIAN_PACKAGES) {
    let chosen = names[0]!;
    for (const name of names) {
      if (await aptOffers(deps, name)) {
        chosen = name;
        break;
      }
    }
    packages.push(chosen);
  }
  return packages;
}

/**
 * Chrome starts without fonts, but pages then render no text. Without fontconfig there is no
 * `fc-match` at all, which counts as no font.
 */
async function fontAvailable(deps: Pick<BrowserSetupDeps, 'capture'>): Promise<boolean> {
  return (await deps.capture('fc-match', ['--format=%{file}', 'sans-serif'])).trim() !== '';
}

async function runStep(deps: BrowserSetupDeps, step: string, command: string, args: readonly string[]): Promise<void> {
  let exitCode: number;
  try {
    exitCode = await deps.run(command, args);
  } catch (error) {
    throw new BrowserSetupStepError(step, error instanceof Error ? error.message : String(error));
  }
  if (exitCode !== 0) throw new BrowserSetupStepError(step, `${command} exited with ${exitCode}`);
}

/** The Chromium executable setup checks, or null when there is none yet. */
async function engineExecutable(deps: BrowserSetupDeps, home: string | null): Promise<string | null> {
  if (deps.config.engine === 'external') {
    return deps.config.executable !== null && (await deps.exists(deps.config.executable)) ? deps.config.executable : null;
  }
  let path: string;
  try {
    path = deps.executablePath();
  } catch {
    return null;
  }
  // Root's own cache is not where the invoking user's server looks.
  const own = deps.homedir();
  if (home !== null && path.startsWith(`${own}/`)) path = join(home, path.slice(own.length + 1));
  return (await deps.exists(path)) ? path : null;
}

export async function runSetup(deps: BrowserSetupDeps): Promise<BrowserSetupResult> {
  const isRoot = deps.uid === 0;
  const external = deps.config.engine === 'external';
  const result = (fields: Partial<BrowserSetupResult> & Pick<BrowserSetupResult, 'exitCode'>): BrowserSetupResult => ({
    ready: false,
    needsRoot: false,
    missingLibraries: [],
    needsFonts: false,
    sandboxBlocked: false,
    ...fields,
  });

  try {
    // 1. Download as the operator, never as root.
    if (!isRoot && !external) {
      let installed = false;
      try {
        const executable = deps.executablePath();
        // A download that was cut off leaves the program without the marker, and Playwright then does it again.
        installed = (await deps.exists(executable)) && (await deps.exists(installMarker(executable) ?? executable));
      } catch {
        deps.log("Overdeck could not load playwright-core, the browser engine driver. Reinstall Overdeck, then run this again.");
        return result({ exitCode: 1 });
      }
      if (!installed) {
        deps.log("Downloading Chromium for Overdeck's browser…");
        await runStep(deps, 'download Chromium', process.execPath, [deps.playwrightCli(), 'install', 'chromium']);
      }
    }
    if (deps.platform !== 'linux') {
      deps.log("This host is ready for Overdeck's browser.");
      return result({ exitCode: 0, ready: true });
    }

    const home = await invokingUserHome(deps);
    // Root, unless sudo came from another user, is likely the server's own account.
    const rootWarning =
      isRoot && (deps.env.SUDO_USER ?? 'root') === 'root' && deps.config.sandbox ? new PreviewBrowserRootError().message : undefined;

    // 2. Linux checks.
    const restricted = await deps.usernsRestricted();
    const executable = await engineExecutable(deps, home);
    // The kernel can lack a profile that is on disk, and only root can read the loaded list,
    // so root reloads it on every run.
    const needsProfile = isRoot ? restricted : await deps.sandboxBlocked(executable ?? undefined);
    const reloadHint =
      restricted && !isRoot
        ? `\nIf the browser still reports a blocked sandbox, the AppArmor profile at ${APPARMOR_PROFILE_PATH} is not loaded. To load it, run:\n\n  ${deps.setupCommand}\n`
        : '';
    // Root never executes a file the invoking user can replace: under sudo the probe runs as that
    // user; as root itself it runs only on a root-owned binary.
    let missing: readonly string[] = [];
    if (executable !== null) {
      const runAs = isRoot ? invokingUserIds(deps) : null;
      if (!isRoot || runAs !== null) missing = await deps.missingLibraries(executable, runAs ?? undefined);
      else if (await deps.isRootOwned(executable)) missing = await deps.missingLibraries(executable);
      else deps.log(`Skipped the library check: ${executable} is not owned by root, so root will not run it. Run setup with sudo from the user who owns it.`);
    }
    const needsFonts = !(await fontAvailable(deps));
    const hasApt = await deps.exists('/usr/bin/apt-get');
    const facts = { missingLibraries: missing, needsFonts, sandboxBlocked: needsProfile };

    if (external && needsProfile && deps.config.sandbox) {
      deps.log(
        `Overdeck's AppArmor profile covers only the bundled Chromium. Add a profile for ${deps.config.executable ?? 'browser.executable'} yourself, or use engine: bundled.`,
      );
      return result({ exitCode: 1, ...facts });
    }

    if (!needsProfile && missing.length === 0 && !needsFonts) {
      deps.log(
        rootWarning ??
          (executable !== null
            ? "This host is ready for Overdeck's browser."
            : "Chrome's sandbox is allowed here. Run `pan browser setup` as your own user to download Chromium.") + reloadHint,
      );
      return result({ exitCode: 0, ready: rootWarning === undefined, ...facts });
    }

    // 3. Root work, asked for without root.
    if (!isRoot) {
      if (needsProfile) {
        deps.log(`This host blocks the sandbox Overdeck's browser runs in. Setup installs an AppArmor profile at ${APPARMOR_PROFILE_PATH} that allows it.`);
      }
      if (missing.length > 0) deps.log(`Overdeck's browser is missing ${missing.join(', ')}; setup installs them.`);
      if (needsFonts) deps.log("Overdeck's browser needs fontconfig and system fonts; setup installs them.");
      deps.log(`\nThis needs root. Run:\n\n  ${deps.setupCommand}\n`);
      return result({ exitCode: 1, needsRoot: true, ...facts });
    }

    // 4. Root.
    if (needsProfile) {
      // The profile pins the one binary it allows, so it needs Chromium downloaded first.
      if (executable === null) {
        deps.log("Chromium is not downloaded yet. Run `pan browser setup` as your own user first, then run this again.");
        return result({ exitCode: 1, ...facts });
      }
      const wanted = apparmorProfile(executable);
      const onDisk = await deps.readFile(APPARMOR_PROFILE_PATH);
      // An administrator's profile is reloaded as is; ours is rewritten when it names another binary.
      const write = profileNeedsWrite(onDisk, wanted);
      if (write) {
        try {
          await deps.writeFile(APPARMOR_PROFILE_PATH, wanted);
        } catch (error) {
          throw new BrowserSetupStepError(`write ${APPARMOR_PROFILE_PATH}`, error instanceof Error ? error.message : String(error));
        }
      }
      await runStep(deps, 'load the AppArmor profile', 'apparmor_parser', ['-r', APPARMOR_PROFILE_PATH]);
      deps.log(
        write
          ? `Wrote and loaded the AppArmor profile at ${APPARMOR_PROFILE_PATH}. It allows Chrome's sandbox for ${executable} only.`
          : `Reloaded the AppArmor profile at ${APPARMOR_PROFILE_PATH} that allows Chrome's sandbox for Overdeck's browser.`,
      );
    }

    if ((missing.length > 0 || needsFonts) && !hasApt) {
      if (missing.length > 0) {
        deps.log(`Overdeck's browser is missing ${missing.join(', ')}. Install them with your package manager, then run this again.`);
      }
      if (needsFonts) {
        deps.log("Overdeck's browser needs fontconfig and system fonts. Install them with your package manager, then run this again.");
      }
      return result({ exitCode: 1, ...facts });
    }
    if (missing.length > 0 || needsFonts) await runStep(deps, 'refresh the package lists', 'apt-get', ['update']);

    if (missing.length > 0) {
      const packages = await chooseDebianPackages(deps);
      await runStep(deps, "install the browser's libraries", 'apt-get', ['install', '-y', '--no-install-recommends', ...packages]);
      deps.log("Installed the browser's libraries.");
    }

    if (needsFonts) {
      await runStep(deps, "install the browser's fonts", 'apt-get', ['install', '-y', '--no-install-recommends', ...FONT_PACKAGES]);
      if (!(await fontAvailable(deps))) {
        deps.log('Font packages are installed, but Fontconfig still finds no system font. Check its configuration and run setup again.');
        return result({ exitCode: 1, ...facts });
      }
      deps.log("Installed the browser's fonts. Restart the dashboard (pan restart) if browser tabs were already open.");
    }

    deps.log(rootWarning ?? "This host is ready for Overdeck's browser.");
    return result({ exitCode: 0, ready: rootWarning === undefined, ...facts });
  } catch (error) {
    deps.log(error instanceof Error ? error.message : String(error));
    return result({ exitCode: 1 });
  }
}

const FONT_CHECK_TTL_MS = 5 * 60_000;
let fontCheck: { at: number; value: Promise<boolean> } | null = null;

/**
 * Whether Fontconfig finds a system font (status warning `no_fonts`). Cached for 5 minutes:
 * `GET /api/browser/status` is read:state, so agents may poll it, and each check spawns fc-match.
 */
export function hostHasFonts(now: number = Date.now()): Promise<boolean> {
  if (process.platform !== 'linux') return Promise.resolve(true);
  if (fontCheck === null || now - fontCheck.at >= FONT_CHECK_TTL_MS) {
    fontCheck = { at: now, value: fontAvailable({ capture: (command, args) => captureOutput(command, args, {}) }) };
  }
  return fontCheck.value;
}
