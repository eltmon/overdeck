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
import { access, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { layer as NodeServicesLayer } from '@effect/platform-node/NodeServices';
import { Effect } from 'effect';

import { DEFAULT_NORMALIZED_BROWSER, type NormalizedBrowserConfig } from '../config-yaml/browser.js';
import * as HostProcess from './host-process.js';
import {
  APPARMOR_PROFILE,
  APPARMOR_PROFILE_PATH,
  DEBIAN_PACKAGES,
  missingLibraries,
  PreviewBrowserRootError,
  sandboxBlocked,
  usernsRestricted,
} from './preview-browser-host.js';

const FONT_PACKAGES = ['fontconfig', 'fonts-liberation'];

export interface BrowserSetupDeps {
  readonly config: NormalizedBrowserConfig;
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** `sudo <pan> browser setup`, spelled with the running CLI. */
  readonly setupCommand: string;
  readonly log: (line: string) => void;
  readonly exists: (path: string) => Promise<boolean>;
  readonly writeFile: (path: string, text: string) => Promise<void>;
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
  readonly sandboxBlocked: () => Promise<boolean>;
  readonly missingLibraries: (executable: string) => Promise<readonly string[]>;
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
    writeFile: (path, text) => writeFile(path, text, 'utf8'),
    run: (command, args) =>
      new Promise((resolve, reject) => {
        const child = spawn(command, [...args], { stdio: 'inherit' });
        child.once('error', reject);
        child.once('exit', (code) => resolve(code ?? 1));
      }),
    capture: (command, args, env) =>
      new Promise((resolve) => {
        const child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } });
        let out = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString();
        });
        child.once('error', () => {
          clearTimeout(timer);
          resolve('');
        });
        child.once('close', () => {
          clearTimeout(timer);
          resolve(out);
        });
      }),
    executablePath: () =>
      (require('playwright-core') as typeof import('playwright-core')).chromium.executablePath(),
    playwrightCli: () => join(dirname(require.resolve('playwright-core/package.json')), 'cli.js'),
    homedir,
    usernsRestricted: () => withHost(usernsRestricted),
    sandboxBlocked: () => withHost(sandboxBlocked),
    missingLibraries: (executable) => withHost(missingLibraries(executable)),
    ...overrides,
  };
}

/** Under sudo, Playwright's cache is the invoking user's, not root's (t3 `setupBaseDir`). */
async function invokingUserHome(deps: BrowserSetupDeps): Promise<string | null> {
  const user = deps.env.SUDO_USER;
  if (deps.uid !== 0 || user === undefined || user === 'root') return null;
  const entry = await deps.capture('getent', ['passwd', user]);
  return entry.trim().split(':')[5] || null;
}

async function aptOffers(deps: BrowserSetupDeps, name: string): Promise<boolean> {
  const policy = await deps.capture('apt-cache', ['policy', name], { LC_ALL: 'C' });
  const candidate = /Candidate:\s*(\S+)/.exec(policy)?.[1];
  return candidate !== undefined && candidate !== '(none)';
}

/**
 * Chrome starts without fonts, but pages then render no text. Without fontconfig there is no
 * `fc-match` at all, which counts as no font.
 */
async function fontAvailable(deps: BrowserSetupDeps): Promise<boolean> {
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
        installed = await deps.exists(deps.executablePath());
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
    // The kernel can lack a profile that is on disk, and only root can read the loaded list,
    // so root reloads it on every run.
    const needsProfile = isRoot ? restricted : await deps.sandboxBlocked();
    const reloadHint =
      restricted && !isRoot
        ? `\nIf the browser still reports a blocked sandbox, the AppArmor profile at ${APPARMOR_PROFILE_PATH} is not loaded. To load it, run:\n\n  ${deps.setupCommand}\n`
        : '';
    const executable = await engineExecutable(deps, home);
    const missing = executable === null ? [] : await deps.missingLibraries(executable);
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
      // An existing profile may carry an administrator's edits, so it is reloaded as is.
      const profileOnDisk = await deps.exists(APPARMOR_PROFILE_PATH);
      if (!profileOnDisk) {
        try {
          await deps.writeFile(APPARMOR_PROFILE_PATH, APPARMOR_PROFILE);
        } catch (error) {
          throw new BrowserSetupStepError(`write ${APPARMOR_PROFILE_PATH}`, error instanceof Error ? error.message : String(error));
        }
      }
      await runStep(deps, 'load the AppArmor profile', 'apparmor_parser', ['-r', APPARMOR_PROFILE_PATH]);
      deps.log(
        profileOnDisk
          ? `Reloaded the AppArmor profile at ${APPARMOR_PROFILE_PATH} that allows Chrome's sandbox for Overdeck's browser.`
          : `Wrote and loaded the AppArmor profile at ${APPARMOR_PROFILE_PATH} that allows Chrome's sandbox for Overdeck's browser.`,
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

/** Whether Fontconfig finds a system font (status warning `no_fonts`). */
export async function hostHasFonts(): Promise<boolean> {
  if (process.platform !== 'linux') return true;
  return fontAvailable(defaultBrowserSetupDeps(DEFAULT_NORMALIZED_BROWSER, ''));
}
