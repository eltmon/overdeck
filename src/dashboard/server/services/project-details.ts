/**
 * PAN-7681: starts everything that gathers the details of projects: the events,
 * the check plan with its hourly log, the rotation and the warm-up. One start for
 * `main.ts` and for the test that counts what a start asks GitHub.
 *
 * A peer dashboard has no plan, so it gathers every project in turn.
 */
import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import { listProjectsSync } from '../../../lib/projects.js';
import { startCheckPlanLog } from './check-plan-log.js';
import { createDetailsPlan, setDetailsPlan, type DetailsPlan } from './details-plan.js';
import { listOpenProjects } from './open-projects.js';
import { membershipSnapshotAgeMs } from './pipeline-membership.js';
import {
  enqueueProjectsResourceRefresh,
  getProjectResourceRefreshQueueState,
  startProjectResourceConvergence,
  stopProjectResourceRefreshQueue,
  whenProjectResourceRefreshIdle,
} from './project-resource-refresh-queue.js';
import { loadFirstResourceList } from './resource-discovery.js';
import { projectScanEndedAtMs, projectScanTriedAtMs } from './resource-first-list.js';
import { keptProjectList } from './resource-kept-list.js';
import { startResourceRefreshTriggers } from './resource-refresh-triggers.js';
import { startResourceWarmUp } from './resource-warm-up.js';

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
    isQueued: (path) => {
      const { activeProjectPaths, pendingProjectPaths } = getProjectResourceRefreshQueueState();
      return activeProjectPaths.includes(path) || pendingProjectPaths.includes(path);
    },
  });
}

export function startProjectDetails({ isPeerDashboard }: { isPeerDashboard: boolean }): { warmUp: Promise<void>; stop: () => void } {
  const plan = isPeerDashboard ? null : planOfThisServer();
  setDetailsPlan(plan);
  const stopTriggers = startResourceRefreshTriggers();
  const stopLog = plan && startCheckPlanLog(plan);
  const stopRotation = startProjectResourceConvergence(undefined, undefined, undefined, plan);
  // PAN-7442: after the first pulse, the projects with live agents before the others.
  const warmUp = startResourceWarmUp({
    loadFirstList: loadFirstResourceList,
    listProjects: () => listProjectsSync().map(({ config }) => config),
    localState: gitHubLocalState,
    enqueue: enqueueProjectsResourceRefresh,
    whenIdle: whenProjectResourceRefreshIdle,
    lastError: () => getProjectResourceRefreshQueueState().lastError,
  });
  return {
    warmUp: warmUp.done,
    stop: () => {
      warmUp.stop();
      stopTriggers();
      stopLog?.();
      stopRotation();
      stopProjectResourceRefreshQueue();
      setDetailsPlan(null);
    },
  };
}
