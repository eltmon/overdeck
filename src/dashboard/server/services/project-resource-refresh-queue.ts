import type { ProjectConfig } from '../../../lib/projects.js';
import { listProjectsSync } from '../../../lib/projects.js';
import { asOwnWork, isDeliberate, withDeliberateLane } from '../../../lib/network/network-call.js';
import { membershipFallbackMs } from '../../../lib/overdeck/pr-freshness.js';
import { tryResolveProjectTrackerType } from '../../../lib/project-tracker-type.js';
import { withoutResting } from '../../../lib/projects/resting.js';
import { detailsPlan } from './current-details-plan.js';
import type { DetailsPlan } from './details-plan.js';
import { membershipSnapshotAgeMs } from './pipeline-membership.js';
import { refreshResourceAllocatedProjects } from './resource-discovery.js';
import { keptProjectList } from './resource-kept-list.js';

export const PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS = 1_000;
export const PROJECT_RESOURCE_CONVERGENCE_INTERVAL_MS = 5 * 60_000;

export interface ProjectResourceRefreshQueueState {
  running: boolean;
  activeProjectPaths: string[];
  pendingProjectPaths: string[];
  lastStartedAt: number | null;
  lastCompletedAt: number | null;
  lastError: string | null;
}

export interface ProjectResourceRefreshContext {
  reasonsByProjectPath: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface ProjectResourceRefreshQueueDeps {
  refreshProjects(projects: ProjectConfig[], context: ProjectResourceRefreshContext): Promise<unknown>;
  debounceMs?: number;
  now?: () => number;
}

export interface ProjectResourceRefreshQueue {
  enqueueProject(project: ProjectConfig, reason: string): void;
  enqueueProjects(projects: ProjectConfig[], reason: string): void;
  /** True while a project that waits for its batch carries `reason`. */
  hasPending(reason: string): boolean;
  whenIdle(): Promise<void>;
  getState(): ProjectResourceRefreshQueueState;
  stop(): void;
}

/** What a person does to see a project. After a merge or a review request of a person the gather is Overdeck's own, and counts as a look (PAN-7755). */
const ASKED_REASONS: ReadonlySet<string> = new Set(['project-opened', 'operator-refresh']);

/** `details-due` stands beside `periodic-convergence` for a project that has turns only when it is due (PAN-7681). */
const PERIODIC_REASONS: ReadonlySet<string> = new Set(['periodic-convergence', 'details-due']);

export function createProjectResourceRefreshQueue(
  deps: ProjectResourceRefreshQueueDeps,
): ProjectResourceRefreshQueue {
  const debounceMs = deps.debounceMs ?? PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS;
  const now = deps.now ?? Date.now;
  const pending = new Map<string, ProjectConfig>();
  const reasons = new Map<string, Set<string>>();
  /** The paths of those that a person asked for (PAN-7682). */
  const asked = new Set<string>();
  const idleWaiters = new Set<() => void>();
  let activeProjectPaths: string[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let stopped = false;
  let lastStartedAt: number | null = null;
  let lastCompletedAt: number | null = null;
  let lastError: string | null = null;

  const isIdle = () => !running && timer === null && pending.size === 0;

  /** An event waits for no periodic refresh of another project (PAN-7678). */
  const onlyPeriodic = (project: ProjectConfig): number =>
    [...reasons.get(project.path) ?? []].every((reason) => PERIODIC_REASONS.has(reason)) ? 1 : 0;

  const resolveIdleWaiters = () => {
    if (!isIdle()) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  };

  const drain = async (): Promise<void> => {
    timer = null;
    if (running || stopped) return;
    running = true;
    try {
      while (!stopped && pending.size > 0) {
        const all = [...pending.values()];
        // Those that a person asked for go first and as asked for, and the others never: the timer has the context of whoever armed it.
        const isAsked = all.some(({ path }) => asked.has(path));
        const projects = all.filter(({ path }) => asked.has(path) === isAsked).sort((a, b) => onlyPeriodic(a) - onlyPeriodic(b));
        const reasonsByProjectPath = new Map<string, ReadonlySet<string>>();
        for (const project of projects) {
          reasonsByProjectPath.set(project.path, new Set(reasons.get(project.path) ?? []));
          reasons.delete(project.path);
          pending.delete(project.path);
          asked.delete(project.path);
        }
        activeProjectPaths = projects.map((project) => project.path);
        lastStartedAt = now();
        try {
          await (isAsked ? withDeliberateLane : asOwnWork)(() => deps.refreshProjects(projects, { reasonsByProjectPath }));
          lastError = null;
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          console.warn('[project-resource-refresh] batch failed:', lastError);
        } finally {
          activeProjectPaths = [];
          lastCompletedAt = now();
        }
      }
    } finally {
      running = false;
      resolveIdleWaiters();
    }
  };

  const schedule = () => {
    if (stopped || running || timer) return;
    timer = setTimeout(() => void drain(), debounceMs);
    timer.unref?.();
  };

  const enqueueProject = (project: ProjectConfig, reason: string) => {
    if (stopped) return;
    pending.set(project.path, project);
    if (ASKED_REASONS.has(reason) && isDeliberate()) asked.add(project.path);
    const projectReasons = reasons.get(project.path) ?? new Set<string>();
    projectReasons.add(reason);
    reasons.set(project.path, projectReasons);
    schedule();
  };

  return {
    enqueueProject,
    enqueueProjects(projects, reason) {
      for (const project of projects) enqueueProject(project, reason);
    },
    hasPending(reason) {
      return [...reasons.values()].some((projectReasons) => projectReasons.has(reason));
    },
    whenIdle() {
      if (isIdle()) return Promise.resolve();
      return new Promise<void>((resolve) => idleWaiters.add(resolve));
    },
    getState() {
      return {
        running,
        activeProjectPaths: [...activeProjectPaths],
        pendingProjectPaths: [...pending.keys()],
        lastStartedAt,
        lastCompletedAt,
        lastError,
      };
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      pending.clear();
      reasons.clear();
      asked.clear();
      resolveIdleWaiters();
    },
  };
}

const MEMBERSHIP_REFRESH_REASONS = new Set([
  'boot-warm',
  'periodic-convergence',
  'details-due',
  'issue.statusChanged:closed-out',
  'pull_request:opened',
  'pull_request:closed',
  'pull_request:reopened',
  'review-door',
  'merge.completed',
  'tracker:issues-changed',
  'operator-refresh',
  'project-opened',
]);

/** What reads the pipeline lists also of a project that waits for its turn (PAN-7682): its turn, or a person. */
const TURN_REASONS = ['boot-warm', 'details-due', 'project-opened', 'operator-refresh'];

export function shouldRefreshMembershipForResourceRefresh(
  context: ProjectResourceRefreshContext,
): boolean {
  return [...context.reasonsByProjectPath.values()]
    .some((projectReasons) => [...projectReasons].some((reason) => MEMBERSHIP_REFRESH_REASONS.has(reason)));
}

/**
 * PAN-5224: any membership reason other than `periodic-convergence` refreshes
 * at once. `periodic-convergence` alone refreshes only once the project's
 * membership snapshot is at least as old as its fallback interval (longer
 * while webhooks are healthy and the project's tracker is GitHub) — the
 * fallback this project would otherwise miss entirely, since nothing else
 * invalidates its membership snapshot on a 5-minute convergence tick.
 *
 * PAN-7682: a project that waits for its turn is not asked about because its
 * tickets arrived: that would take the places that are kept free for the next
 * project that opens.
 */
export function membershipRefreshForProject(
  project: ProjectConfig,
  reasons: ReadonlySet<string>,
  deps = { ageMs: membershipSnapshotAgeMs, fallbackMs: membershipFallbackMs, trackerType: tryResolveProjectTrackerType },
): boolean {
  const immediate = [...reasons].some((reason) => reason !== 'periodic-convergence' && MEMBERSHIP_REFRESH_REASONS.has(reason));
  if (immediate && !TURN_REASONS.some((reason) => reasons.has(reason)) && detailsPlan()?.waitsForTurn(project)) return false;
  if (immediate) return true;
  if (!reasons.has('periodic-convergence')) return false;
  const age = deps.ageMs(project.path);
  return age === null || age >= deps.fallbackMs(deps.trackerType(project) === 'github');
}

const projectResourceRefreshQueue = createProjectResourceRefreshQueue({
  refreshProjects: (projects, context) => refreshResourceAllocatedProjects(projects, {
    refreshMembership: (project) =>
      membershipRefreshForProject(project, context.reasonsByProjectPath.get(project.path) ?? new Set()),
  }),
});

export function enqueueProjectResourceRefresh(project: ProjectConfig, reason: string): void {
  projectResourceRefreshQueue.enqueueProject(project, reason);
}

export function enqueueProjectsResourceRefresh(projects: ProjectConfig[], reason: string): void {
  projectResourceRefreshQueue.enqueueProjects(projects, reason);
}

export function whenProjectResourceRefreshIdle(): Promise<void> {
  return projectResourceRefreshQueue.whenIdle();
}

export function getProjectResourceRefreshQueueState(): ProjectResourceRefreshQueueState {
  return projectResourceRefreshQueue.getState();
}

export function stopProjectResourceRefreshQueue(): void {
  projectResourceRefreshQueue.stop();
}

/**
 * PAN-7678: one rotation gives every project its periodic refresh. Each step reads the project list
 * anew and gives one project its turn: first those without a turn in this process, the oldest or no
 * last good scan first, then the one whose turn is longest ago. A step is 5 minutes / projects, at
 * least the debounce + 1 s, so with many projects a round gets longer. An event refresh is not a
 * turn. At most one periodic turn waits in the queue. The first turn comes 5 minutes after the start.
 * A project that rests has no turn (PAN-7684).
 *
 * PAN-7681: with a `plan`, only a project that is due gets a turn, and a step without one enqueues
 * nothing. When a project with a turn in each round and one with a pace are both due, they alternate,
 * so neither group waits for all of the other. A turn by pace also carries `details-due`: with
 * `periodic-convergence` alone the read of its pipeline data could be skipped as too young.
 */
export function startProjectResourceConvergence(
  queue: Pick<ProjectResourceRefreshQueue, 'enqueueProject' | 'hasPending'> = projectResourceRefreshQueue,
  listProjects: () => ProjectConfig[] = () => withoutResting(listProjectsSync()).map((entry) => entry.config),
  lastScanAt: (projectPath: string) => string | null = (path) => keptProjectList(path)?.at ?? null,
  plan: Pick<DetailsPlan, 'groupOf' | 'isDue' | 'noteTurn' | 'noteNothingDue'> | null = null,
): () => void {
  const shortestStepMs = PROJECT_RESOURCE_REFRESH_DEBOUNCE_MS + 1_000;
  /** In the order of the last turns, not by clock times: the clock can be set back. */
  const turns = new Set<string>();
  let lastGroup: ReturnType<DetailsPlan['groupOf']> = 'pace';
  let timer: ReturnType<typeof setTimeout>;

  const longestWaiting = (projects: ProjectConfig[]): ProjectConfig => {
    const waiting = projects.filter((project) => !turns.has(project.path));
    if (waiting.length > 0) {
      // ISO times sort as text; no time sorts first; equal times keep the list order.
      return waiting
        .map((project) => ({ project, at: lastScanAt(project.path) ?? '' }))
        .reduce((oldest, next) => (next.at < oldest.at ? next : oldest))
        .project;
    }
    const byPath = new Map(projects.map((project) => [project.path, project]));
    for (const path of turns) {
      const project = byPath.get(path);
      if (project) return project;
    }
    return projects[0]!;
  };

  /** Without a plan every project is always due. */
  const nextTurn = (projects: ProjectConfig[]): { project: ProjectConfig; group: typeof lastGroup } | null => {
    if (!plan) return { project: longestWaiting(projects), group: 'round' };
    const due = projects.filter((project) => plan.isDue(project));
    const other = lastGroup === 'round' ? 'pace' : 'round';
    for (const group of [other, lastGroup] as const) {
      const waiting = due.filter((project) => plan.groupOf(project) === group);
      if (waiting.length > 0) return { project: longestWaiting(waiting), group };
    }
    return null;
  };

  /** Gives at most one turn and returns the time until the next step. */
  const step = (): number => {
    let projects: ProjectConfig[];
    try {
      projects = listProjects();
    } catch (error) {
      console.warn(
        '[project-resource-refresh] could not read the project list:',
        error instanceof Error ? error.message : String(error),
      );
      return PROJECT_RESOURCE_CONVERGENCE_INTERVAL_MS;
    }
    if (projects.length === 0) return PROJECT_RESOURCE_CONVERGENCE_INTERVAL_MS;
    if (queue.hasPending('periodic-convergence')) return shortestStepMs;
    const stepMs = Math.max(shortestStepMs, Math.ceil(PROJECT_RESOURCE_CONVERGENCE_INTERVAL_MS / projects.length));
    const next = nextTurn(projects);
    if (!next) {
      plan?.noteNothingDue();
      return stepMs;
    }
    const { project, group } = next;
    lastGroup = group;
    turns.delete(project.path);
    turns.add(project.path);
    queue.enqueueProject(project, 'periodic-convergence');
    if (group === 'pace') queue.enqueueProject(project, 'details-due');
    plan?.noteTurn(project);
    return stepMs;
  };

  const schedule = (delayMs: number): void => {
    timer = setTimeout(() => schedule(step()), delayMs);
    timer.unref?.();
  };
  schedule(PROJECT_RESOURCE_CONVERGENCE_INTERVAL_MS);
  return () => clearTimeout(timer);
}
