import { deriveProjectCi, type ProjectCiState } from '@overdeck/contracts';

import { findProjectKeyByPath } from '../../../lib/projects/project-key.js';
import { setFirstScanListener } from './resource-first-list.js';
import { startProjectCiRefill } from '../../../lib/overdeck/project-ci-fill.js';
import { detailsPlan } from './current-details-plan.js';
import { pushedSuites } from './github-wait/commit-ring.js';
import { lastProjectCi, readProjectCi, readShownProjectCi } from './github-wait/project-ci-view.js';
import { watchedCiHead } from './red-main-watch.js';
import { keptCi } from './kept-answers-start.js';
import { listOpenProjects, onProjectOpened } from './open-projects.js';
import { isProjectOfOthers } from './project-repositories.js';
import { bestFirst } from './room-for-rest.js';
import { appendDomainEventAsync } from '../../../lib/activity-logger.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { asOwnWork, withDeliberateLane } from '../../../lib/network/network-call.js';
import { listProjectPersonal, onProjectsStarred } from '../../../lib/overdeck/project-personal.js';
import { listProjectsSync, type ProjectConfig } from '../../../lib/projects.js';

let resolveProjectionReady!: () => void;
let projectionReady = false;
let projectionReadyPromise = createProjectionReadyPromise();

function createProjectionReadyPromise(): Promise<void> {
  return new Promise<void>((resolve) => {
    resolveProjectionReady = resolve;
  });
}

/** Mark the event-store → read-model subscription as installed. */
export function markEventStoreProjectionReady(): void {
  if (projectionReady) return;
  projectionReady = true;
  resolveProjectionReady();
}

/** Wait until events appended by background services can reach the read model. */
export function whenEventStoreProjectionReady(): Promise<void> {
  return projectionReadyPromise;
}

/** PAN-4264: the first refill waits 2 minutes, off the boot burst of GitHub calls. */
export const PROJECT_CI_REFILL_INITIAL_DELAY_MS = 120_000;

/** Until then a quiet project shows its last known CI, and is not asked about: the pass after the first one takes it along (PAN-7623). */
const QUIET_CI_WAITS_MS = 10 * 60_000;

/** What is shown from before the start and not confirmed yet; null without such a record. */
function unconfirmedState(projectKey: string): ProjectCiState | null {
  const record = readShownProjectCi(projectKey);
  return record?.lastKnown ? deriveProjectCi(record).state : null;
}
/** That is what a person should see, so it is confirmed first, and does not wait for a turn of its project (PAN-7623). */
const isUnconfirmedRed = (projectKey: string): boolean => unconfirmedState(projectKey) === 'failure';

/** The red ones that nobody confirmed, the one used last first, and then all others in their order. */
function redByLastUse<T extends { key: string }>(projects: readonly T[]): T[] {
  const red = projects.filter(({ key }) => isUnconfirmedRed(key));
  if (red.length < 2) return [...projects];
  try {
    const usedAt = new Map(listProjectPersonal().map(({ key, lastUsedAtMs }) => [key, lastUsedAtMs ?? 0]));
    red.sort((a, b) => (usedAt.get(b.key) ?? 0) - (usedAt.get(a.key) ?? 0));
  } catch (error) {
    console.warn('[overdeck] The last use of the projects could not be read:', error instanceof Error ? error.message : String(error));
  }
  return [...red, ...projects.filter((project) => !red.includes(project))];
}

/**
 * PAN-8099: of a project of others the CI of main is read only while a person wants to see it: it has a star, or a page
 * shows it. When the stars cannot be read, each counts as starred.
 */
function withoutUnwantedOfOthers<T extends { key: string }>(projects: readonly T[]): T[] {
  const unwanted = new Set(projects.filter(({ key }) => isProjectOfOthers(key)).map(({ key }) => key));
  if (unwanted.size === 0) return [...projects];
  try {
    for (const { key, starredAtMs } of listProjectPersonal()) if (starredAtMs !== null) unwanted.delete(key);
  } catch (error) {
    console.warn('[overdeck] The stars of the projects could not be read:', error instanceof Error ? error.message : String(error));
    return [...projects];
  }
  for (const { key } of listOpenProjects(Date.now())) unwanted.delete(key);
  return projects.filter(({ key }) => !unwanted.has(key));
}

/**
 * PAN-7660: the read model has no CI after a start. Until GitHub was asked it shows what was known before, marked as such.
 * Not for a project that has another repository or default branch since.
 */
export async function showLastProjectCi(append: typeof appendDomainEventAsync = appendDomainEventAsync, projects = listProjectsSync()): Promise<void> {
  for (const { key, config } of projects) {
    const last = lastProjectCi(key);
    if (!last || last.repo !== config.github_repo || last.branch !== (config.workspace?.default_branch ?? 'main')) continue;
    const { projectKey, repo, branch, headSha, suites, updatedAt } = last;
    await append({ type: 'project.ci_head_observed', timestamp: new Date().toISOString(), payload: { projectKey, repo, branch, headSha, suites, observedAt: updatedAt, lastKnown: true } });
  }
}

/**
 * Start the periodic project-CI refill once the projection is ready. Returns
 * null, and starts nothing, in a peer dashboard (PAN-3931): a fill polls the
 * forge and appends durable `project.ci_*` events to the event log the peer
 * shares with the primary, which already runs the one refill.
 *
 * PAN-7681: the CI of a project that is gathered only when it is due is asked
 * for once after each gather (`details-plan.ts`), and at once when it opens.
 * Projects that a page shows go first, then those with work. One that was never read, and that a page opened by itself, has
 * its CI asked for after its first gather: a start has places for its tickets and lists, but not for all three (PAN-7682).
 */
export async function startProjectCiRefillAfterProjectionReady(
  intervalMs: number,
  deps: {
    whenReady?: () => Promise<void>;
    start?: typeof startProjectCiRefill;
    isPeer?: () => boolean;
    showLast?: () => Promise<void>;
  } = {},
): Promise<{ stop: () => void } | null> {
  if ((deps.isPeer ?? isPeerDashboardProcess)()) return null;
  await (deps.whenReady ?? whenEventStoreProjectionReady)();
  await (deps.showLast ?? showLastProjectCi)().catch((error: unknown) => {
    console.warn('[overdeck] The last known CI of the projects could not be shown:', error instanceof Error ? error.message : String(error));
  });
  const startedAt = Date.now();
  const opened = new Set<string>();
  const rankOf = (config: ProjectConfig) => detailsPlan()?.rankOfProject(config);
  const waitsForNextPass = (projectKey: string): boolean => {
    if (Date.now() - startedAt >= QUIET_CI_WAITS_MS || opened.has(projectKey) || unconfirmedState(projectKey) !== 'success') return false;
    const config = listProjectsSync().find(({ key }) => key === projectKey)?.config;
    return config !== undefined && rankOf(config) === 'rest';
  };
  const refill = (deps.start ?? startProjectCiRefill)(intervalMs, {
    initialDelayMs: PROJECT_CI_REFILL_INITIAL_DELAY_MS, knownCi: readProjectCi, ciHead: watchedCiHead, suitesFromEvents: pushedSuites, kept: keptCi(),
    // The plan is read at each call: this may start before it.
    projects: () => bestFirst(redByLastUse(withoutUnwantedOfOthers(listProjectsSync())), ({ key, config }) => (isUnconfirmedRed(key) ? 'open' : rankOf(config) ?? 'rest')),
    mayAsk: (projectKey) => isUnconfirmedRed(projectKey) || (!waitsForNextPass(projectKey) && (detailsPlan()?.mayAskCi(projectKey) ?? true)),
    // A person looks at a page without a confirmed state, or sees a red that nobody confirmed. Once it is confirmed it is a look like any other.
    waitsFor: (projectKey) => {
      if (readProjectCi(projectKey) !== null) return null;
      const config = listProjectsSync().find(({ key }) => key === projectKey)?.config;
      return config && rankOf(config) === 'open' ? 'page' : isUnconfirmedRed(projectKey) ? 'red' : null;
    },
    onStored: (projectKey) => detailsPlan()?.noteCiStored(projectKey),
  });
  // As for its details: a page's own note is no person's action.
  const afterGather = new Set<string>();
  const stopOpened = onProjectOpened((projectKey, used) => {
    opened.add(projectKey);
    const config = listProjectsSync().find(({ key }) => key === projectKey)?.config;
    if (!used && config && detailsPlan()?.lastGoodMs(config.path) === null) afterGather.add(projectKey);
    else (used ? withDeliberateLane : asOwnWork)(() => refill.fillSoon(projectKey));
  });
  // PAN-8099: a star on a project of others asks for what nothing read until now.
  const stopStarred = onProjectsStarred((keys) => {
    for (const key of keys.filter(isProjectOfOthers)) {
      opened.add(key);
      asOwnWork(() => refill.fillSoon(key));
    }
  });
  // The limit for looks can make the first gather come after the first pass, which passes over a project that is not gathered
  // yet. One whose CI is known waits for the next pass (PAN-7499).
  setFirstScanListener((path) => {
    const key = findProjectKeyByPath(path);
    if (key === null) return;
    if (afterGather.delete(key)) asOwnWork(() => refill.fillSoon(key));
    else if (readProjectCi(key) === null) refill.noteGathered(key);
  });
  return {
    stop: () => {
      setFirstScanListener(null);
      stopOpened();
      stopStarred();
      refill.stop();
    },
  };
}

export function resetEventStoreProjectionReadyForTests(): void {
  projectionReady = false;
  projectionReadyPromise = createProjectionReadyPromise();
}
