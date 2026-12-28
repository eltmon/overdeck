/**
 * PAN-7681: starts everything that gathers the details of projects: the events,
 * the check plan with its hourly log, the rotation, the warm-up, and a page that
 * opens a project. One start for `main.ts` and for the test that counts what a
 * start asks GitHub.
 *
 * A peer dashboard has no plan, so it gathers every project in turn.
 */
import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import { serverGitHubBudget } from '../../../lib/github-quota/budget-link.js';
import { asOwnWork, withDeliberateLane } from '../../../lib/network/network-call.js';
import { getProjectSync, listProjectsSync, type ProjectConfig } from '../../../lib/projects.js';
import { startCheckPlanLog } from './check-plan-log.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { setDetailsPlan } from './current-details-plan.js';
import { createDetailsPlan, type DetailsPlan } from './details-plan.js';
import { listOpenProjects, onProjectOpened } from './open-projects.js';
import { membershipSnapshotAgeMs, setFirstListsListener } from './pipeline-membership.js';
import {
  enqueueProjectResourceRefresh,
  enqueueProjectsResourceRefresh,
  getProjectResourceRefreshQueueState,
  startProjectResourceConvergence,
  stopProjectResourceRefreshQueue,
  whenProjectResourceRefreshIdle,
} from './project-resource-refresh-queue.js';
import { sharedProjectLook } from './project-freshness.js';
import { projectRepositories } from './project-repositories.js';
import { loadFirstResourceList } from './resource-discovery.js';
import { projectScanEndedAtMs, projectScanTriedAtMs } from './resource-first-list.js';
import { keptProjectList } from './resource-kept-list.js';
import type { RepositoryDecisions } from './repository-facts.js';
import { startResourceRefreshTriggers } from './resource-refresh-triggers.js';
import { startResourceWarmUp } from './resource-warm-up.js';

/** A project that opens is not read again when it was read this lately. */
export const READ_LATELY_MS = 60_000;

function isQueued(path: string): boolean {
  const { activeProjectPaths, pendingProjectPaths } = getProjectResourceRefreshQueueState();
  return activeProjectPaths.includes(path) || pendingProjectPaths.includes(path);
}

function planOfThisServer(): DetailsPlan {
  return createDetailsPlan({
    listProjects: listProjectsSync,
    openProjects: (nowMs) => listOpenProjects(nowMs).map(({ key }) => key),
    localState: gitHubLocalState,
    scanEndedAtMs: projectScanEndedAtMs,
    scanTriedAtMs: projectScanTriedAtMs,
    membershipReadAtMs: (path) => {
      const now = Date.now();
      const age = membershipSnapshotAgeMs(path, now);
      return age === null ? null : now - age;
    },
    keptAt: (path) => keptProjectList(path)?.at ?? null,
    isQueued,
    freePlaces: () => serverGitHubBudget()?.freePlaces() ?? null,
  });
}

/** Its tickets, when they were never read (PAN-7682). */
async function readOpenedTickets(key: string): Promise<void> {
  try {
    await getSharedIssueService().readCold((await projectRepositories()).get(key) ?? []);
  } catch (error) {
    console.warn(`[project-details] the tickets of ${key} could not be read when it opened:`, error instanceof Error ? error.message : String(error));
  }
}

function gatherOpened(plan: DetailsPlan): (key: string, used: boolean) => void {
  return (key, used) => {
    const project = getProjectSync(key);
    if (!project) return;
    // Every POST counts as a person's, also the note that a page sends by itself.
    const asOpened = used ? withDeliberateLane : asOwnWork;
    void asOpened(() => readOpenedTickets(key));
    // One that waits for its gather as Overdeck's own work goes ahead when a person used the project.
    if (!used && isQueued(project.path)) return;
    // A list kept from before the start does not count: the page would wait for the rotation, which begins after 5 minutes.
    const good = projectScanEndedAtMs(project.path) === null ? null : plan.lastGoodMs(project.path);
    const age = good === null ? Infinity : Date.now() - good;
    if (age >= 0 && age < READ_LATELY_MS) return;
    asOpened(() => { enqueueProjectResourceRefresh(project, 'project-opened'); });
  };
}

/** Gives the plan the decisions of now. False while they cannot be read. */
function lookFor(plan: DetailsPlan): () => Promise<boolean> {
  let taken: RepositoryDecisions | null = null;
  return async () => {
    try {
      const { decisions } = await sharedProjectLook(Date.now());
      // One look answers for many projects.
      if (decisions !== taken) plan.take(decisions);
      taken = decisions;
      return true;
    } catch {
      return false;
    }
  };
}

export function startProjectDetails({ isPeerDashboard }: { isPeerDashboard: boolean }): { warmUp: Promise<void>; stop: () => void } {
  const plan = isPeerDashboard ? null : planOfThisServer();
  const look = plan && lookFor(plan);
  setDetailsPlan(plan, look);
  const stopTriggers = startResourceRefreshTriggers();
  // Its lists are there now, so this gather asks for nothing: the reason is none of those that read them again.
  setFirstListsListener((path) => {
    const project = listProjectsSync().find(({ config }) => config.path === path)?.config;
    if (project) enqueueProjectResourceRefresh(project, 'first-lists');
  });
  const stopLog = plan && startCheckPlanLog(plan);
  const stopOpened = plan && onProjectOpened(gatherOpened(plan));
  const stopRotation = startProjectResourceConvergence(undefined, undefined, undefined, plan);
  // PAN-7442: after the first pulse, the projects with live agents before the others.
  const warmUp = startResourceWarmUp({
    loadFirstList: loadFirstResourceList,
    listProjects: listProjectsSync,
    localState: gitHubLocalState,
    rankOf: async () => {
      await look?.();
      return (project) => plan?.rankOfProject(project) ?? 'rest';
    },
    // While the decisions cannot be read, every project is wanted.
    isWanted: async (project) => (look && await look() ? plan!.wantedAtStart(project) : true),
    enqueue: enqueueProjectsResourceRefresh,
    whenIdle: whenProjectResourceRefreshIdle,
    lastError: () => getProjectResourceRefreshQueueState().lastError,
  });
  return {
    warmUp: warmUp.done,
    stop: () => {
      warmUp.stop();
      stopTriggers();
      setFirstListsListener(null);
      stopLog?.();
      stopOpened?.();
      stopRotation();
      stopProjectResourceRefreshQueue();
      setDetailsPlan(null);
    },
  };
}
