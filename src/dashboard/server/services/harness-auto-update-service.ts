/**
 * PAN-5108: the background harness CLI updater. Two minutes after the primary
 * dashboard starts, and then 24 hours after each pass ends, it checks every
 * installed harness CLI one at a time. It updates an npm-based one when npm
 * has a newer version (D2, D6), and runs the own update command of any other
 * one (PAN-6891 D9): those have no common source for the latest version, so
 * the command always runs and the version is read again afterwards. A CLI with
 * no runnable plan is skipped and logged with the command to run by hand.
 *
 * Each outcome writes exactly one log line (FR-10). A failure is recorded in
 * `failedUpdates` and logged as a diagnostic activity entry until a later pass
 * ends that CLI as updated, current or skipped (D15). It is a Needs-you item
 * (`failures`) only when the operator can act on it or it blocks a configured
 * model (PAN-6906 D-2). Running sessions keep their binary. Runs in the
 * primary dashboard only (main.ts).
 */

import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import type { HarnessAutoUpdateFailure, HarnessAutoUpdateOutcomeKind, HarnessAutoUpdateSnapshot, HarnessUpdateBlockedModel } from '@overdeck/contracts';
import { emitActivityEntry, type EmitActivityOptions } from '../../../lib/activity-logger.js';
import { isHarnessAutoUpdateEnabled } from '../../../lib/fleet/harness-auto-update.js';
import { findBlockedModel } from '../../../lib/fleet/harness-floors.js';
import { describeUpdateFailure, type UpdateFailureSummary } from '../../../lib/fleet/harness-update-output.js';
import { runQueuedUpdateCommand, type UpdateCommandResult } from '../../../lib/fleet/harness-update-runner.js';
import { detectHarnessClis, type InstalledHarnessCli, parseCliVersion, readCliVersion } from '../../../lib/fleet/harness-versions.js';
import { compareSemver } from '../../../lib/herdr-setup/binary.js';
import { UPDATE_TIMEOUT_MS } from './fleet-update-service.js';
import { isLowData } from '../../../lib/network/data-mode.js';

const execFileAsync = promisify(execFile);

/** The first pass runs this long after the service starts (D2). */
export const HARNESS_AUTO_UPDATE_BOOT_DELAY_MS = 2 * 60_000;
/** The next daily pass runs this long after a daily pass ends (D2). */
export const HARNESS_AUTO_UPDATE_INTERVAL_MS = 24 * 60 * 60_000;
/** A temporary failure is retried this long after the pass that found it, never moving the daily check (PAN-6906 D-3). */
export const HARNESS_AUTO_UPDATE_RETRY_MS = 60 * 60_000;
/** `npm view <pkg> version` gets this long (D12). */
export const NPM_VIEW_TIMEOUT_MS = 60_000;

const LOG_PREFIX = '[harness-auto-update]';

export interface HarnessAutoUpdateServiceDeps {
  isEnabled: () => Promise<boolean>;
  detectClis: () => Promise<InstalledHarnessCli[]>;
  /** npm's latest version of `pkg`; throws when npm cannot answer. */
  latestVersion: (npmBin: string, pkg: string, pathDir: string) => Promise<string>;
  runUpdate: (argv: string[], pathDir: string) => Promise<UpdateCommandResult>;
  /** A fresh `--version` read after an update (cache bypassed). */
  readVersion: (binaryPath: string) => Promise<string | null>;
  /** The configured model this CLI is too old for, checked only after a failure. */
  blockedModel: (cli: InstalledHarnessCli) => Promise<HarnessUpdateBlockedModel | null>;
  log: (line: string) => void;
  emit: (entry: EmitActivityOptions) => void;
  now: () => number;
}

async function defaultLatestVersion(npmBin: string, pkg: string, pathDir: string): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(npmBin, ['view', pkg, 'version'], {
      timeout: NPM_VIEW_TIMEOUT_MS,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${pathDir}:${process.env.PATH ?? ''}` },
    }));
  } catch (error) {
    // Node's own message for a killed child does not say it was a timeout.
    if ((error as { killed?: boolean }).killed === true) throw new Error(`npm view timed out after ${NPM_VIEW_TIMEOUT_MS / 1000} seconds`);
    throw error;
  }
  const version = parseCliVersion(stdout);
  if (version === null) throw new Error(`npm view ${pkg} version printed no version`);
  return version;
}

function resolveDeps(deps: Partial<HarnessAutoUpdateServiceDeps>): HarnessAutoUpdateServiceDeps {
  return {
    isEnabled: deps.isEnabled ?? (() => isHarnessAutoUpdateEnabled()),
    detectClis: deps.detectClis ?? (() => detectHarnessClis({ refresh: true })),
    latestVersion: deps.latestVersion ?? defaultLatestVersion,
    runUpdate: deps.runUpdate ?? ((argv, pathDir) => runQueuedUpdateCommand(argv, { timeoutMs: UPDATE_TIMEOUT_MS, pathDir })),
    readVersion: deps.readVersion ?? ((binaryPath) => readCliVersion(binaryPath, { refresh: true })),
    blockedModel: deps.blockedModel ?? ((cli) => findBlockedModel(cli)),
    log: deps.log ?? ((line) => console.log(line)),
    emit: deps.emit ?? emitActivityEntry,
    now: deps.now ?? Date.now,
  };
}

interface ServiceState {
  deps: HarnessAutoUpdateServiceDeps;
  enabled: boolean | null;
  running: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  failedUpdates: HarnessAutoUpdateFailure[];
  /** When the next daily pass is due; 0 until the first daily pass ends (D-3). */
  dailyDueAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

type PassKind = 'daily' | 'retry';

let state: ServiceState | null = null;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function manualHint(display: string): string {
  return display ? ` Update it yourself: ${display}` : '';
}

/**
 * Checks one CLI and returns its outcome. Writes exactly one log line. Never
 * throws. `emitDiagnostic` is false for a retry pass: the daily failure that
 * put the CLI into retry already wrote the diagnostic entry (D-8).
 */
async function checkCli(
  s: ServiceState,
  cli: InstalledHarnessCli,
  failedUpdates: HarnessAutoUpdateFailure[],
  emitDiagnostic: boolean,
): Promise<HarnessAutoUpdateOutcomeKind> {
  const { deps } = s;
  const { label, plan, version, binaryPath } = cli;
  const fail = async (summary: UpdateFailureSummary): Promise<HarnessAutoUpdateOutcomeKind> => {
    const retry = summary.cause === 'temporary' ? 'Overdeck retries within the hour.' : 'Overdeck retries at the next daily check.';
    const message = `${LOG_PREFIX} ${label}: update failed: ${summary.line}. ${retry}`;
    deps.log(message);
    if (emitDiagnostic) deps.emit({ source: 'dashboard', level: 'warn', audience: 'diagnostic', message });
    const blocksModel = await deps.blockedModel(cli).catch(() => null);
    failedUpdates.push({
      binary: cli.binary,
      label,
      error: summary.line,
      cause: summary.cause,
      blocksModel,
      command: plan.display,
      failedAt: new Date(deps.now()).toISOString(),
    });
    return 'failed';
  };

  if (plan.argv === null) {
    deps.log(`${LOG_PREFIX} ${label}: skipped, Overdeck has no update it can run (${plan.reason ?? 'no update plan'}).${manualHint(plan.display)}`);
    return 'skipped';
  }
  if (version === null) {
    deps.log(`${LOG_PREFIX} ${label}: skipped, its installed version could not be read.`);
    return 'skipped';
  }

  const updated = (after: string): HarnessAutoUpdateOutcomeKind => {
    const message =
      `${LOG_PREFIX} ${label}: updated ${version} -> ${after}. ` +
      `New launches use ${after}; running sessions keep ${version} until they restart.`;
    deps.log(message);
    deps.emit({
      // PAN-6732: the `harness-update` prefix puts the row in the feed's one-row-per-day update family.
      id: `harness-update:${cli.binary}:${after}:${new Date(deps.now()).toISOString()}`,
      source: 'dashboard',
      level: 'info',
      audience: 'feed',
      message,
    });
    return 'updated';
  };

  const pathDir = dirname(binaryPath);
  if (plan.npmPackage === null) {
    const result = await deps.runUpdate(plan.argv, pathDir);
    const after = await deps.readVersion(binaryPath).catch(() => null);
    if (after !== null && after !== version) return updated(after);
    if (result.code !== 0) return fail(describeUpdateFailure(result.output, `exited with code ${result.code}`));
    if (after === null) return fail({ line: `the update finished, but ${label} reports no readable version`, cause: 'other' });
    deps.log(`${LOG_PREFIX} ${label}: ${version} is current after ${plan.display}.`);
    return 'current';
  }

  let latest: string;
  try {
    latest = await deps.latestVersion(plan.argv[0]!, plan.npmPackage, pathDir);
  } catch (error) {
    const { line, cause } = describeUpdateFailure(errorMessage(error), 'npm view failed');
    return fail({ line: `could not read the latest version from npm: ${line}`, cause });
  }

  if (compareSemver(version, latest) >= 0) {
    deps.log(`${LOG_PREFIX} ${label}: ${version} is current.`);
    return 'current';
  }

  const result = await deps.runUpdate(plan.argv, pathDir);
  const after = await deps.readVersion(binaryPath).catch(() => null);
  if (after !== null && (compareSemver(after, latest) >= 0 || (result.code === 0 && after !== version))) return updated(after);
  if (result.code !== 0) return fail(describeUpdateFailure(result.output, `exited with code ${result.code}`));
  return fail({ line: `the update finished, but ${label} still reports ${after ?? 'no readable version'} (npm latest is ${latest})`, cause: 'other' });
}

function schedule(s: ServiceState, kind: PassKind, delayMs: number): void {
  if (s.timer !== null) clearTimeout(s.timer);
  s.nextRunAt = new Date(s.deps.now() + delayMs).toISOString();
  s.timer = setTimeout(() => {
    s.timer = null;
    void runPass(s, kind);
  }, delayMs);
  s.timer.unref?.();
}

/**
 * One pass over every installed CLI, one at a time (FR-8, FR-9). A daily pass
 * checks every CLI and replaces the whole failedUpdates list. A retry pass
 * checks only the CLIs whose last failure was temporary, keeping every other
 * recorded failure untouched (FR-6). Never throws.
 */
async function runPass(s: ServiceState, kind: PassKind): Promise<void> {
  if (s.running) return;
  if (isLowData()) {
    // PAN-7396: a check and its download wait for a normal link. Nothing was tried, so nothing failed.
    s.deps.log(`${LOG_PREFIX} postponed: low-data mode is on`);
    if (state === s) schedule(s, kind, HARNESS_AUTO_UPDATE_RETRY_MS);
    return;
  }
  s.running = true;
  try {
    const enabled = await s.deps.isEnabled();
    s.enabled = enabled;
    if (!enabled) {
      s.failedUpdates = [];
      s.deps.log(`${LOG_PREFIX} skipped: harnesses.auto_update is off`);
      return;
    }
    const clis = await s.deps.detectClis();
    if (kind === 'daily') {
      const failedUpdates: HarnessAutoUpdateFailure[] = [];
      for (const cli of clis) {
        await checkCli(s, cli, failedUpdates, true);
      }
      s.failedUpdates = failedUpdates;
    } else {
      const retryBinaries = new Set(s.failedUpdates.filter((f) => f.cause === 'temporary').map((f) => f.binary));
      const kept = s.failedUpdates.filter((f) => !retryBinaries.has(f.binary));
      const retried: HarnessAutoUpdateFailure[] = [];
      for (const cli of clis) {
        if (retryBinaries.has(cli.binary)) await checkCli(s, cli, retried, false);
      }
      s.failedUpdates = [...kept, ...retried];
    }
  } catch (error) {
    s.deps.log(`${LOG_PREFIX} pass failed unexpectedly: ${errorMessage(error)}`);
  } finally {
    s.running = false;
    s.lastRunAt = new Date(s.deps.now()).toISOString();
    if (kind === 'daily') s.dailyDueAt = s.deps.now() + HARNESS_AUTO_UPDATE_INTERVAL_MS;
    if (state === s) {
      const hasTemporary = s.failedUpdates.some((f) => f.cause === 'temporary');
      const retryAt = s.deps.now() + HARNESS_AUTO_UPDATE_RETRY_MS;
      if (hasTemporary && retryAt < s.dailyDueAt) {
        schedule(s, 'retry', HARNESS_AUTO_UPDATE_RETRY_MS);
      } else {
        schedule(s, 'daily', Math.max(0, s.dailyDueAt - s.deps.now()));
      }
    }
  }
}

/** Idempotent. Schedules the first pass `HARNESS_AUTO_UPDATE_BOOT_DELAY_MS` after start. */
export function startHarnessAutoUpdateService(deps: Partial<HarnessAutoUpdateServiceDeps> = {}): void {
  if (state !== null) return;
  state = {
    deps: resolveDeps(deps),
    enabled: null,
    running: false,
    lastRunAt: null,
    nextRunAt: null,
    failedUpdates: [],
    dailyDueAt: 0,
    timer: null,
  };
  schedule(state, 'daily', HARNESS_AUTO_UPDATE_BOOT_DELAY_MS);
}

export function stopHarnessAutoUpdateService(): void {
  if (state?.timer) clearTimeout(state.timer);
  state = null;
}

/** `enabled: null` and no failures when not started (a peer dashboard never starts the service). */
export function getHarnessAutoUpdateSnapshot(): HarnessAutoUpdateSnapshot {
  if (!state) return { enabled: null, running: false, lastRunAt: null, nextRunAt: null, failures: [], failedUpdates: [] };
  const failedUpdates = [...state.failedUpdates];
  return {
    enabled: state.enabled,
    running: state.running,
    lastRunAt: state.lastRunAt,
    nextRunAt: state.nextRunAt,
    failures: failedUpdates.filter((f) => f.cause === 'operator' || f.blocksModel !== null),
    failedUpdates,
  };
}

/** Exported for tests: run one daily pass outside the schedule. No-op when not started. */
export async function runHarnessAutoUpdatePassOnce(): Promise<void> {
  if (!state) return;
  await runPass(state, 'daily');
}
