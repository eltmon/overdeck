/**
 * Keeps the last comparison of the user's GitHub App with the one list (PAN-6896 WI-11).
 *
 * A pass runs 6 hours after the last one ended, also while a row is missing (PAN-7396) and over a restart
 * (PAN-7439): the last result without an error is kept in `kept-starts.ts`. Without one, for another App, or after an
 * update that changed the one list, the first pass runs 2 minutes after the primary dashboard starts; one that is due
 * at a start with a kept result comes between minute 10 and 30 (PAN-7615). A
 * request (Settings, `pan github connect`) runs one at once and never reads what is kept: GitHub holds the truth (D-11).
 *
 * A pass that fails keeps the rows of the last good one and adds the error, so a network fault
 * neither raises nor clears the Needs-you item. Without an App nothing is asked of GitHub (FR-16).
 */

import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { gitHubAppMissingCount, type GitHubAppCheck, type GitHubAppSetupState } from '@overdeck/contracts';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { APP_DIR, loadGitHubAppConfig } from '../../../lib/github-app-auth.js';
import { checkGitHubApp, findHomeInstallationId } from '../../../lib/github-app-check.js';
import { readSetupState, writeInstallationId } from '../../../lib/github-app-credential-store.js';
import { GITHUB_APP_EVENTS, GITHUB_APP_PERMISSIONS } from '../../../lib/github-app-requirements.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { activateGitHubApp } from './github-app-activation.js';
import { firstDelayMs, keepStart, keptStart } from './kept-starts.js';

export const GITHUB_APP_CHECK_BOOT_DELAY_MS = 2 * 60_000;
/** With a kept result nobody waits for the check: when it is due at a start, it comes at a random time in here, not with everything else (PAN-7615). */
export const GITHUB_APP_CHECK_DUE_DELAY_MS = [10 * 60_000, 30 * 60_000] as const;
export const GITHUB_APP_CHECK_INTERVAL_MS = 6 * 60 * 60_000;

export interface GitHubAppCheckServiceDeps {
  readState: () => Promise<GitHubAppSetupState>;
  check: () => Promise<GitHubAppCheck>;
  findInstallation: () => Promise<string | null>;
  writeInstallationId: (id: string) => Promise<void>;
  activate: () => Promise<void>;
  /** D-13: a peer dashboard, or one with another home, never writes the real App folder. */
  mayWrite: () => boolean;
  /** Which App, installation and list a result is about; null while the App is not connected. */
  keptMark: () => string | null;
  now: () => number;
  random: () => number;
}

const KEPT_KEY = 'github-app-check';

function appAndList(): string | null {
  const app = loadGitHubAppConfig();
  const list = createHash('sha256').update(JSON.stringify([GITHUB_APP_PERMISSIONS, GITHUB_APP_EVENTS])).digest('hex').slice(0, 8);
  return app && `${app.appId}:${app.installationId}:${list}`;
}

const DEFAULT_DEPS: GitHubAppCheckServiceDeps = {
  readState: () => readSetupState(),
  check: () => checkGitHubApp(),
  findInstallation: () => findHomeInstallationId(),
  writeInstallationId: (id) => writeInstallationId(id),
  activate: () => activateGitHubApp(),
  mayWrite: () => !isPeerDashboardProcess() && resolve(getOverdeckHome()) === dirname(APP_DIR),
  keptMark: appAndList,
  now: () => Date.now(),
  random: () => Math.random(),
};

export interface GitHubAppCheckSnapshot {
  check: GitHubAppCheck | null;
  /** When a row first went missing; null while nothing is missing. */
  missingSince: string | null;
}

const EMPTY: GitHubAppCheckSnapshot = { check: null, missingSince: null };

let deps = DEFAULT_DEPS;
let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let running: Promise<void> | null = null;
let snapshot = EMPTY;

/** An App that was installed while nobody watched gets its `installation-id` here. */
async function adoptInstallation(): Promise<void> {
  if (!deps.mayWrite()) return;
  try {
    const id = await deps.findInstallation();
    if (id === null) return;
    await deps.writeInstallationId(id);
    await deps.activate();
  } catch (error) {
    console.warn(`[github-app] could not look for the installation: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function pass(): Promise<void> {
  const state = await deps.readState();
  if (state === 'none' || state === 'incomplete') {
    snapshot = EMPTY;
    return;
  }
  if (state === 'created') await adoptInstallation();
  const result = await deps.check();
  const previous = snapshot.check;
  const check = result.error !== null && previous !== null
    ? { ...previous, checkedAt: result.checkedAt, error: result.error }
    : result;
  const missingSince = gitHubAppMissingCount(check) > 0
    ? snapshot.missingSince ?? new Date(deps.now()).toISOString()
    : null;
  snapshot = { check, missingSince };
  const mark = check.error === null ? deps.keptMark() : null;
  if (mark !== null) keepStart(KEPT_KEY, mark, snapshot);
}

/** The last result, when it is about this App and this list. */
function keptResult(): { value: GitHubAppCheckSnapshot; at: number } | null {
  const mark = deps.keptMark();
  const kept = mark === null ? null : keptStart<GitHubAppCheckSnapshot>(KEPT_KEY, mark);
  const check = kept?.value?.check;
  return check?.error === null && [check.missing, check.optionalMissing, check.installations].every(Array.isArray) ? kept : null;
}

function schedule(delayMs: number): void {
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => { void runGitHubAppCheck(); }, delayMs);
  timer.unref?.();
}

/** One pass. A call while one is running waits for that one. Never rejects. */
export function runGitHubAppCheck(): Promise<void> {
  running ??= pass()
    .catch((error: unknown) => {
      console.warn(`[github-app] check failed: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(() => {
      running = null;
      if (started) schedule(GITHUB_APP_CHECK_INTERVAL_MS);
    });
  return running;
}

export function gitHubAppCheckSnapshot(): GitHubAppCheckSnapshot {
  return snapshot;
}

/** Idempotent. main.ts starts it in the primary dashboard only. */
export function startGitHubAppCheckService(overrides: Partial<GitHubAppCheckServiceDeps> = {}): void {
  if (started) return;
  started = true;
  deps = { ...DEFAULT_DEPS, ...overrides };
  const kept = keptResult();
  if (kept) snapshot = kept.value;
  const [earliest, latest] = GITHUB_APP_CHECK_DUE_DELAY_MS;
  schedule(firstDelayMs({
    lastEndAt: kept?.at ?? null, intervalMs: GITHUB_APP_CHECK_INTERVAL_MS, now: deps.now(),
    bootDelayMs: kept ? earliest + deps.random() * (latest - earliest) : GITHUB_APP_CHECK_BOOT_DELAY_MS,
  }));
}

export function stopGitHubAppCheckService(): void {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  started = false;
  running = null;
  snapshot = EMPTY;
  deps = DEFAULT_DEPS;
}
