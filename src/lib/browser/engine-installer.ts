/**
 * The browser engine installer (PAN-6336, PRD §5.2): Overdeck downloads its own Chromium.
 *
 * One **install job** at a time per server process runs the unprivileged half of
 * `pan browser setup` (`runSetup`) in the background, with output piped and parsed for the
 * download percentage. Three triggers start one:
 *
 * - `first-use`: an operation needed the engine and resolution answered `engine_not_installed`
 *   (`onEngineMissing`, called from `server-browser.ts`). The operation fails fast with
 *   `engine_installing`, and the pane retries when the job is done.
 * - `button`: the operator clicked **Install browser engine** (`POST /api/browser/engine/install`,
 *   `request()`).
 * - `boot`: the desktop app's server started on a machine without the engine
 *   (`installBrowserEngineAtDesktopBoot`, from `main.ts`).
 *
 * Automatic triggers (`first-use`, `boot`) never run as root (setup never downloads as root),
 * never run with `OVERDECK_PUBLIC_LINK_ONLY=1` (a Fly machine meant to use home's bridge), and
 * `first-use` does not retry for 10 minutes after a failed automatic job. The button is an
 * explicit request: only root refuses it. Success is decided by resolving the engine again after
 * the run, not by setup's exit code (it exits 1 when only Linux root steps remain; those become
 * the `followUp` sentence). Every finished job writes the **install record**
 * (`<OVERDECK_HOME>/browser/engine-install.json`), which `pan doctor` reads.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { BrowserEngineInstall, BrowserEngineInstallTrigger } from '@overdeck/contracts';

import { getOverdeckHome } from '../paths.js';
import { readBrowserConfig } from './config.js';
import { type BrowserEngineFailure, type BrowserEngineResolution, defaultEngineDeps, resolveEngine } from './engine.js';
import { browserSetupCommand } from './preview-browser-host.js';
import { type BrowserSetupResult, defaultBrowserSetupDeps, runSetup } from './setup.js';

export const INSTALL_TIMEOUT_MS = 15 * 60_000;
export const AUTO_RETRY_AFTER_FAILURE_MS = 10 * 60_000;
export const ROOT_FOLLOW_UP =
  'Chrome still needs root-only host setup on this machine (sandbox, libraries or fonts). Run pan install in a terminal to finish it.';
const TIMEOUT_LINE = 'Downloading Chromium took longer than 15 minutes, so Overdeck stopped it.';

export interface EngineInstallRecord {
  readonly finishedAt: string;
  readonly trigger: BrowserEngineInstallTrigger | 'install' | 'sync';
  readonly ok: boolean;
  /** The failure's last output line, or null. */
  readonly message: string | null;
}

export interface EngineInstallerDeps {
  readonly resolve: () => Promise<BrowserEngineResolution>;
  /** One unprivileged setup run; `onLine` gets every output line. */
  readonly runSetup: (onLine: (line: string) => void) => Promise<BrowserSetupResult>;
  readonly writeRecord: (record: EngineInstallRecord) => Promise<void>;
  readonly now: () => number;
  readonly uid: number | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly warn: (message: string, error?: unknown) => void;
}

export interface EngineInstallAnswer {
  readonly status: 200 | 202 | 409;
  readonly body: Record<string, unknown>;
}

export interface BrowserEngineInstaller {
  readonly state: () => BrowserEngineInstall;
  /** Starts a job unless one runs; answers the state after the call. */
  readonly start: (trigger: BrowserEngineInstallTrigger) => BrowserEngineInstall;
  /** FR-2: maps `engine_not_installed` to `engine_installing` and starts a job (D-5 rules). */
  readonly onEngineMissing: (failure: BrowserEngineFailure) => BrowserEngineFailure;
  /**
   * Why an engine start must not launch: `engine_installing` while a job runs, even when the
   * engine already resolves (Playwright extracts before it marks the install complete); else
   * `onEngineMissing` for a failure; null for a ready engine and no job.
   */
  readonly refusal: (resolution: BrowserEngineResolution) => BrowserEngineFailure | null;
  /** The answer of `POST /api/browser/engine/install`. */
  readonly request: () => Promise<EngineInstallAnswer>;
  /** FR-7: resolves with the installer's own deps; starts a `boot` job only when automatic installs are allowed. */
  readonly startAtBoot: () => Promise<void>;
}

const AUTOMATIC_TRIGGERS: ReadonlySet<BrowserEngineInstallTrigger> = new Set(['first-use', 'boot']);

/** The download percentage in a Playwright progress line (`|■■■   |  30% of 167.3 MiB`), capped at 100. */
export function parseInstallProgress(line: string): number | null {
  const match = /(\d{1,3})% of /.exec(line);
  return match ? Math.min(100, Number(match[1])) : null;
}

const ANSI_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/**
 * Tracks a setup run's output for its failure message: Playwright's first `Error:` line (the root
 * cause, such as `Error: connect ECONNREFUSED`), else the last non-empty line. Colour codes are
 * stripped. `line` answers the cleaned text, or null for a blank line.
 */
export function setupOutputTracker(): { readonly line: (raw: string) => string | null; readonly failure: () => string } {
  let firstError = '';
  let lastLine = '';
  return {
    line: (raw) => {
      const text = raw.replace(ANSI_COLOUR, '').trim();
      if (text === '') return null;
      lastLine = text;
      if (firstError === '' && text.startsWith('Error: ')) firstError = text;
      return text;
    },
    failure: () => firstError || lastLine,
  };
}

/** The `engine_installing` failure an operation answers while a job runs. */
export function installingFailure(install: BrowserEngineInstall): BrowserEngineFailure {
  const progress = install._tag === 'Running' ? install.progress : null;
  return {
    ok: false,
    reason: 'engine_installing',
    fixCommand: null,
    message:
      progress === null
        ? 'Overdeck is installing its browser engine (Chromium). The tab opens when it finishes.'
        : `Overdeck is installing its browser engine (Chromium), ${progress}% done. The tab opens when it finishes.`,
  };
}

export function createEngineInstaller(deps: EngineInstallerDeps): BrowserEngineInstaller {
  let current: BrowserEngineInstall = { _tag: 'Idle' };

  const automaticAllowed = () => deps.uid !== 0 && deps.env.OVERDECK_PUBLIC_LINK_ONLY !== '1';

  const recentAutomaticFailure = () =>
    current._tag === 'Failed' &&
    AUTOMATIC_TRIGGERS.has(current.trigger) &&
    deps.now() - Date.parse(current.finishedAt) < AUTO_RETRY_AFTER_FAILURE_MS;

  const record = async (entry: EngineInstallRecord) => {
    try {
      await deps.writeRecord(entry);
    } catch (error) {
      deps.warn('[browser] Could not write the browser engine install record', error);
    }
  };

  const job = async (trigger: BrowserEngineInstallTrigger, startedAt: string) => {
    const output = setupOutputTracker();
    const onLine = (line: string) => {
      const text = output.line(line);
      if (text === null) return;
      const progress = parseInstallProgress(text);
      if (progress !== null && current._tag === 'Running') current = { ...current, progress };
    };
    let finished: BrowserEngineInstall;
    try {
      const result = await deps.runSetup(onLine);
      const resolved = await deps.resolve();
      const finishedAt = new Date(deps.now()).toISOString();
      finished = resolved.ok
        ? { _tag: 'Succeeded', trigger, startedAt, finishedAt, followUp: result.needsRoot ? ROOT_FOLLOW_UP : null }
        : { _tag: 'Failed', trigger, startedAt, finishedAt, message: output.failure() || resolved.message };
    } catch (error) {
      finished = {
        _tag: 'Failed',
        trigger,
        startedAt,
        finishedAt: new Date(deps.now()).toISOString(),
        message: error instanceof Error ? error.message : String(error),
      };
    }
    current = finished;
    await record({
      finishedAt: finished.finishedAt,
      trigger,
      ok: finished._tag === 'Succeeded',
      message: finished._tag === 'Failed' ? finished.message : null,
    });
  };

  const start = (trigger: BrowserEngineInstallTrigger): BrowserEngineInstall => {
    if (current._tag === 'Running') return current;
    const startedAt = new Date(deps.now()).toISOString();
    current = { _tag: 'Running', trigger, startedAt, progress: null };
    void job(trigger, startedAt).catch((error: unknown) => deps.warn('[browser] Browser engine install job failed', error));
    return current;
  };

  const onEngineMissing = (failure: BrowserEngineFailure): BrowserEngineFailure => {
    if (failure.reason !== 'engine_not_installed') return failure;
    if (current._tag === 'Running') return installingFailure(current);
    if (!automaticAllowed() || recentAutomaticFailure()) return failure;
    return installingFailure(start('first-use'));
  };

  return {
    state: () => current,
    start,
    onEngineMissing,
    refusal: (resolution) => {
      if (current._tag === 'Running') return installingFailure(current);
      return resolution.ok ? null : onEngineMissing(resolution);
    },
    request: async () => {
      const resolved = await deps.resolve();
      if (resolved.ok) return { status: 200, body: { engineReady: true, install: current } };
      if (resolved.reason !== 'engine_not_installed') {
        return { status: 409, body: { error: 'engine_not_installable', reason: resolved.reason, message: resolved.message } };
      }
      if (deps.uid === 0) {
        return {
          status: 409,
          body: {
            error: 'engine_not_installable',
            reason: 'running_as_root',
            message: 'Overdeck does not download its browser engine as root. Run the dashboard as your own user.',
          },
        };
      }
      return { status: 202, body: { engineReady: false, install: start('button') } };
    },
    startAtBoot: async () => {
      try {
        const resolved = await deps.resolve();
        if (!resolved.ok && resolved.reason === 'engine_not_installed' && automaticAllowed()) start('boot');
      } catch (error) {
        deps.warn('[browser] Could not check the browser engine at boot', error);
      }
    },
  };
}

type SpawnSetupChild = (
  command: string,
  args: string[],
  options: { stdio: ['ignore', 'pipe', 'pipe'] },
) => Pick<ReturnType<typeof nodeSpawn>, 'stdout' | 'stderr' | 'once' | 'kill'>;

/**
 * A setup `run` that pipes the child's output to `onLine`, line by line (NFR-1: async spawn
 * only). The child inherits `process.env` unchanged (NFR-2): under the desktop app that carries
 * `ELECTRON_RUN_AS_NODE=1`, without which `process.execPath cli.js` would boot a second app.
 * After `timeoutMs` the child is killed and the run answers 1 (NFR-3).
 */
export function pipedSetupRun(
  onLine: (line: string) => void,
  timeoutMs: number = INSTALL_TIMEOUT_MS,
  spawn: SpawnSetupChild = nodeSpawn,
): (command: string, args: readonly string[]) => Promise<number> {
  return (command, args) =>
    new Promise<number>((resolve) => {
      let settled = false;
      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(code);
      };
      let child: ReturnType<SpawnSetupChild>;
      try {
        child = spawn(command, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        onLine(error instanceof Error ? error.message : String(error));
        resolve(1);
        return;
      }
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        onLine(TIMEOUT_LINE);
        finish(1);
      }, timeoutMs);
      for (const stream of [child.stdout, child.stderr]) {
        if (!stream) continue;
        let pending = '';
        stream.on('data', (chunk: Buffer | string) => {
          pending += chunk.toString();
          const lines = pending.split(/\r\n|\r|\n/);
          pending = lines.pop() ?? '';
          for (const line of lines) onLine(line);
        });
        stream.on('end', () => {
          if (pending !== '') onLine(pending);
          pending = '';
        });
      }
      child.once('error', (error: Error) => {
        onLine(error.message);
        finish(1);
      });
      child.once('close', (code: number | null) => finish(code ?? 1));
    });
}

/** `<OVERDECK_HOME>/browser/engine-install.json`. */
export function engineInstallRecordPath(home: string = getOverdeckHome()): string {
  return join(home, 'browser', 'engine-install.json');
}

/** The last install attempt on this machine, or null when there is none or it cannot be read. */
export async function readEngineInstallRecord(home?: string): Promise<EngineInstallRecord | null> {
  try {
    const value: unknown = JSON.parse(await readFile(engineInstallRecordPath(home), 'utf8'));
    if (typeof value !== 'object' || value === null) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.finishedAt !== 'string' || typeof record.trigger !== 'string' || typeof record.ok !== 'boolean') return null;
    return {
      finishedAt: record.finishedAt,
      trigger: record.trigger as EngineInstallRecord['trigger'],
      ok: record.ok,
      message: typeof record.message === 'string' ? record.message : null,
    };
  } catch {
    return null;
  }
}

/** Writes the install record through a temporary file and a rename. */
export async function writeEngineInstallRecord(record: EngineInstallRecord, home?: string): Promise<void> {
  const path = engineInstallRecordPath(home);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  await rename(temporary, path);
}

/** One unprivileged setup run with output piped to `onLine` (the default `runSetup` dep). */
export function runPipedSetup(onLine: (line: string) => void): Promise<BrowserSetupResult> {
  return runSetup(
    defaultBrowserSetupDeps(readBrowserConfig(), browserSetupCommand(), { log: onLine, run: pipedSetupRun(onLine) }),
  );
}

/** Resolves the engine with this host's config (the default `resolve` dep). */
export function resolveHostEngine(): Promise<BrowserEngineResolution> {
  return resolveEngine(defaultEngineDeps(readBrowserConfig()));
}

let shared: BrowserEngineInstaller | null = null;

/** The process's installer with the real host deps, created on first use. */
export function sharedEngineInstaller(): BrowserEngineInstaller {
  shared ??= createEngineInstaller({
    resolve: resolveHostEngine,
    runSetup: runPipedSetup,
    writeRecord: (record) => writeEngineInstallRecord(record),
    now: Date.now,
    uid: process.getuid?.(),
    env: process.env,
    warn: (message, error) => console.warn(message, error ?? ''),
  });
  return shared;
}

/** FR-7: the desktop app's server installs the engine at boot when it is missing. */
export function installBrowserEngineAtDesktopBoot(
  installer: Pick<BrowserEngineInstaller, 'startAtBoot'> = sharedEngineInstaller(),
): Promise<void> {
  return installer.startAtBoot();
}
