/**
 * PAN-6336 (PRD §5.6): the browser engine step of `pan install` and `pan sync`.
 *
 * It makes sure Playwright's Chromium is downloaded on every platform Overdeck's browser
 * supports, and on Linux that the host can run it (AppArmor sandbox, shared libraries, fonts).
 * It never fails the calling command: every problem becomes a spinner warning, and every download
 * attempt writes the install record that `pan doctor` reads.
 *
 * Linux root-only steps: an interactive `pan install` runs them through sudo itself, planned by
 * `planRootSteps` (`install`, `apparmor_parser`, `apt-get` only). It never runs Overdeck's own CLI
 * as root: `sudo pan browser setup` would make root execute JavaScript the user can write.
 * `pan sync` and a `pan install` without a terminal only say that root steps remain.
 *
 * An external engine (`browser.executable`) gets no host work, and a ready engine off Linux
 * needs none, so neither runs setup.
 */
import { spawn } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { canPromptForSudo } from '../isolation-prereqs/bubblewrap.js';
import type { StepSpinner } from '../isolation-prereqs/step.js';
import { getOverdeckHome } from '../paths.js';
import {
  type EngineInstallRecord,
  parseInstallProgress,
  resolveHostEngine,
  runPipedSetup,
  setupOutputTracker,
  writeEngineInstallRecord,
} from './engine-installer.js';
import type { BrowserEngineReady, BrowserEngineResolution } from './engine.js';
import { planRootSteps, type RootPlan } from './setup-root-steps.js';
import type { BrowserSetupResult } from './setup.js';

export interface EngineStepDeps {
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly resolve: () => Promise<BrowserEngineResolution>;
  readonly runSetup: (onLine: (line: string) => void) => Promise<BrowserSetupResult>;
  readonly canPromptForSudo: () => boolean;
  readonly planRootSteps: (executable: string, result: BrowserSetupResult) => Promise<RootPlan>;
  /** `sudo <command> <args…>` attached to the terminal; SIGINT ignored until it exits; resolves the exit code. */
  readonly runSudo: (command: string, args: readonly string[]) => Promise<number>;
  /** Writes text to a file under <OVERDECK_HOME>/tmp and answers its path. */
  readonly writeTempFile: (text: string) => Promise<string>;
  readonly writeRecord: (record: EngineInstallRecord) => Promise<void>;
  readonly log: (line: string) => void;
}

/** Set to `1` by the dashboard's own `pan sync` in the first hour, when the first answer needs the connection (PAN-8319). */
export const ENGINE_SYNC_WAITS = 'OVERDECK_BROWSER_SYNC_WAITS';

const INSTALLING = 'Installing the browser engine (Chromium)...';

function defaultRunSudo(command: string, args: readonly string[]): Promise<number> {
  const ignoreInterrupt = (): void => {};
  process.on('SIGINT', ignoreInterrupt);
  return new Promise<number>((resolve) => {
    const child = spawn('sudo', [command, ...args], { stdio: 'inherit' });
    child.once('error', () => resolve(1));
    child.once('exit', (code, signal) => resolve(code ?? (signal ? 130 : 1)));
  }).finally(() => {
    process.off('SIGINT', ignoreInterrupt);
  });
}

async function defaultWriteTempFile(text: string): Promise<string> {
  const dir = join(getOverdeckHome(), 'tmp');
  await mkdir(dir, { recursive: true });
  const path = join(dir, `overdeck-chromium-apparmor.${process.pid}.profile`);
  await writeFile(path, text, 'utf8');
  return path;
}

function defaultEngineStepDeps(): EngineStepDeps {
  return {
    platform: process.platform,
    uid: process.getuid?.(),
    resolve: resolveHostEngine,
    runSetup: runPipedSetup,
    canPromptForSudo: () => canPromptForSudo(),
    planRootSteps: (executable, result) =>
      planRootSteps(executable, result, {
        readFile: (path) => readFile(path, 'utf8').catch(() => null),
        capture: captureStdout,
        exists: (path) => access(path).then(() => true, () => false),
      }),
    runSudo: defaultRunSudo,
    writeTempFile: defaultWriteTempFile,
    writeRecord: (record) => writeEngineInstallRecord(record),
    log: (line) => console.log(line),
  };
}

/** stdout of a short command ('' on any failure, killed after 5 s); used for `apt-cache policy`. */
function captureStdout(command: string, args: readonly string[], env?: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    let out = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ...env } });
    } catch {
      resolve('');
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    child.stdout?.on('data', (chunk: Buffer) => {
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
  });
}

const readyLine = (engine: BrowserEngineReady) =>
  `Browser engine ready: Chromium${engine.version ? ` ${engine.version}` : ''} (${engine.provider})`;

export async function ensureBrowserEngineStep(
  mode: 'install' | 'sync',
  spinner: StepSpinner,
  overrides: Partial<EngineStepDeps> = {},
): Promise<void> {
  const deps: EngineStepDeps = { ...defaultEngineStepDeps(), ...overrides };
  try {
    if (deps.uid === 0) {
      spinner.info('Skipped the browser engine: pan runs as root, and Overdeck downloads Chromium only as your own user.');
      return;
    }

    const before = await deps.resolve();
    if (before.ok && (before.provider === 'external' || deps.platform !== 'linux')) {
      spinner.info(readyLine(before));
      return;
    }
    if (!before.ok && before.reason !== 'engine_not_installed') {
      spinner.warn(`Browser engine: ${before.message}`);
      return;
    }

    if (!before.ok && mode === 'sync' && process.env[ENGINE_SYNC_WAITS] === '1') {
      spinner.info('The browser engine comes after the first conversation.');
      return;
    }

    const output = setupOutputTracker();
    const onLine = (line: string) => {
      const text = output.line(line);
      if (text === null) return;
      const progress = parseInstallProgress(text);
      if (progress !== null && !before.ok) spinner.start(`${INSTALLING} ${progress}%`);
    };

    let engine: BrowserEngineReady;
    let result: BrowserSetupResult;
    if (before.ok) {
      // A ready bundled engine on Linux: setup downloads nothing and checks the host.
      spinner.start('Checking the browser engine host setup...');
      result = await deps.runSetup(onLine);
      engine = before;
      if (!result.needsRoot) {
        spinner.info(readyLine(engine));
        return;
      }
    } else {
      spinner.start(INSTALLING);
      result = await deps.runSetup(onLine);
      const after = await deps.resolve();
      if (!after.ok) {
        const message = output.failure() || after.message;
        spinner.warn(`Browser engine install failed: ${message}`);
        await record(deps, { finishedAt: new Date().toISOString(), trigger: mode, ok: false, message });
        return;
      }
      engine = after;
      await record(deps, { finishedAt: new Date().toISOString(), trigger: mode, ok: true, message: null });
      if (!result.needsRoot) {
        spinner.succeed(readyLine(engine));
        return;
      }
    }

    if (mode === 'install' && deps.platform === 'linux' && deps.canPromptForSudo()) {
      await runRootSteps(deps, spinner, engine, result);
      return;
    }
    spinner.warn(
      `Browser engine installed. Chrome still needs root-only setup (sandbox, libraries or fonts), and ${
        mode === 'sync' ? 'pan sync never asks for a password' : 'nobody can type a password here'
      }. Run pan install in a terminal to finish it.`,
    );
  } catch (error) {
    spinner.warn(`Browser engine: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function record(deps: EngineStepDeps, entry: EngineInstallRecord): Promise<void> {
  await deps.writeRecord(entry).catch(() => undefined);
}

/** Step 8: the root-only host steps through sudo, then one more unprivileged check. */
async function runRootSteps(
  deps: EngineStepDeps,
  spinner: StepSpinner,
  engine: BrowserEngineReady,
  result: BrowserSetupResult,
): Promise<void> {
  const plan = await deps.planRootSteps(engine.executablePath, result);
  if (plan.unsupported !== null) {
    spinner.warn(plan.unsupported);
    return;
  }
  spinner.stop();
  deps.log('Chrome needs root-only setup on this machine (sandbox, libraries or fonts). Running it now with sudo; sudo may ask for your password once.');
  for (const step of plan.steps) {
    const code =
      step.kind === 'install-file'
        ? await deps.runSudo('install', ['-m', '0644', '-o', 'root', '-g', 'root', await deps.writeTempFile(step.text), step.path])
        : await deps.runSudo(step.command, step.args);
    if (code !== 0) {
      spinner.warn(`Root-only browser setup stopped at "${step.describe}" (exit ${code}). Run pan install in a terminal to finish it.`);
      return;
    }
  }
  const output = setupOutputTracker();
  spinner.start('Checking the browser engine host setup...');
  const again = await deps.runSetup((line) => void output.line(line));
  if (again.exitCode === 0 && !again.needsRoot) spinner.succeed('Browser engine ready, host setup done');
  else spinner.warn(`Browser engine host setup is not finished: ${output.failure() || 'setup reported more root-only work'}`);
}
