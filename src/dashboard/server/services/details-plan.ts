/**
 * PAN-7681: which projects are gathered, and when, by the check plan of
 * `repository-facts.ts`. Rules only: no timer, and what it reads comes in as
 * arguments. `project-details.ts` starts it. docs/GITHUB-STATE.md, "The check plan".
 *
 * Two groups. A `round` project has a turn in each round of the rotation, because
 * local facts change without an event. A `pace` project has one only when it is
 * due, and the pulse is its safety net. Whatever is not known counts as `round`.
 */
import type { CheckPlan } from '@overdeck/contracts';

import { isPipelineBranch } from '../../../lib/github-state/interest.js';
import type { GitHubLocalState, LocalPullRequest } from '../../../lib/github-state/local-state.js';
import { isPaceOver } from '../../../lib/github-state/repository-priority.js';
import { getRepoForge } from '../../../lib/project-repos.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { projectPlan, type RepositoryDecisions } from './repository-facts.js';

const MINUTE = 60_000;
/** No project gets two turns within this time. */
const TURN_GAP_MS = 5 * MINUTE;
/** After a turn that brought no good read. */
const RETRY_MS = 30 * MINUTE;
/** GitHub's clock and this one differ. */
const CLOCKS_DIFFER_MS = 5 * MINUTE;

export type DetailsGroup = 'round' | 'pace';

export interface DetailsPlan {
  /** The decisions of the last look; null when it failed. */
  take(decisions: RepositoryDecisions | null): void;
  groupOf(project: ProjectConfig): DetailsGroup;
  /** Whether the project gets the next turn that is free. For both groups. */
  isDue(project: ProjectConfig): boolean;
  noteTurn(project: ProjectConfig): void;
  /** A turn came round, and no project was due. */
  noteNothingDue(): void;
  /** When everything about the project was last read, also before the start. */
  lastGoodMs(projectPath: string): number | null;
  /** Whether the warm-up gathers it, although no agent runs in it. */
  wantedAtStart(project: ProjectConfig): boolean;
  /** Not gathered since the start, on purpose. */
  isDeferred(project: ProjectConfig): boolean;
  /** Whether GitHub may be asked for the CI runs of its main branch: for a `pace` project once after each gather. */
  mayAskCi(projectKey: string): boolean;
  noteCiStored(projectKey: string): void;
  /** Whether a question about other repositories always takes this one along. */
  asksAlong(repository: string): boolean;
  /** What happened since the last call. `ciLeft`: the CI reads that wait now. */
  takeCounts(): { turns: number; nothingDue: number; ciLeft: number };
}

export interface DetailsPlanDeps {
  listProjects: () => ReadonlyArray<{ key: string; config: ProjectConfig }>;
  /** Registry keys, read live: a page may have opened one since the last look. */
  openProjects: (nowMs: number) => readonly string[];
  /** Only what GitHub confirmed since the start. */
  localState: () => Pick<GitHubLocalState, 'openPullRequests' | 'finishedPullRequests'> | null;
  /** By project path, in this process: the last full scan, the last scan at all, and the last read of its pipeline data. */
  scanEndedAtMs: (projectPath: string) => number | null;
  scanTriedAtMs: (projectPath: string) => number | null;
  membershipReadAtMs: (projectPath: string) => number | null;
  /** The time of the list kept from before the start, as ISO text. */
  keptAt: (projectPath: string) => string | null;
  /** True while the project waits for its gather or is being gathered. */
  isQueued: (projectPath: string) => boolean;
}

interface Planned {
  key: string;
  path: string;
  plan: CheckPlan;
  repositories: readonly string[];
}

function hasGitLab(project: ProjectConfig): boolean {
  return Boolean(project.gitlab_repo) || Boolean(project.workspace?.repos?.some((repo) => getRepoForge(repo, project) === 'gitlab'));
}

const isPipelinePullRequest = (pr: LocalPullRequest): boolean => !pr.fromFork && isPipelineBranch(pr.headBranch);

export function createDetailsPlan(deps: DetailsPlanDeps): DetailsPlan {
  /** By project path: those that the pulse covers. All others are `round`. */
  let planned = new Map<string, Planned>();
  /** By lowercase repository: its projects, where undefined stands for one that is always `round`. */
  let projectsOf = new Map<string, Array<Planned | undefined>>();
  const turnAt = new Map<string, number>();
  /** By project key: the gather after which its CI was last stored. */
  const ciReadAfter = new Map<string, number | null>();
  const ciWaits = new Set<string>();
  let counts = { turns: 0, nothingDue: 0 };

  const byKey = (projectKey: string): Planned | undefined => [...planned.values()].find(({ key }) => key === projectKey);

  const groupOf = (project: Planned | undefined): DetailsGroup => {
    if (!project || project.plan.kind === 'work' || project.plan.kind === 'open') return 'round';
    if (deps.openProjects(Date.now()).includes(project.key)) return 'round';
    const local = deps.localState();
    return project.repositories.every((repository) => local?.openPullRequests(repository)) ? 'pace' : 'round';
  };

  const lastGoodMs = (path: string): number | null => {
    const ended = deps.scanEndedAtMs(path);
    // A scan may have used older pipeline data. Without a time there is none to read.
    if (ended !== null) return Math.min(ended, deps.membershipReadAtMs(path) ?? ended);
    const kept = Date.parse(deps.keptAt(path) ?? '');
    return Number.isNaN(kept) ? null : kept;
  };

  /** A pull request of the pipeline changed since: its event may have been lost, also while Overdeck was down. */
  const hasNews = ({ repositories }: Planned, sinceMs: number): boolean => {
    const local = deps.localState();
    return repositories.some((repository) =>
      [local?.openPullRequests(repository), local?.finishedPullRequests(repository)].some((answer) =>
        answer?.value.some((pr) => isPipelinePullRequest(pr) && Date.parse(pr.updatedAt ?? '') > sinceMs - CLOCKS_DIFFER_MS)));
  };

  const isPaceDue = (project: Planned): boolean => {
    const now = Date.now();
    const good = lastGoodMs(project.path);
    if (good === null || isPaceOver(good, now, project.plan.everyMs) || hasNews(project, good)) return true;
    const turn = turnAt.get(project.path);
    return turn !== undefined && turn > good && isPaceOver(turn, now, RETRY_MS);
  };

  const isDue = (path: string): boolean => {
    const turn = turnAt.get(path);
    if (turn !== undefined && !isPaceOver(turn, Date.now(), TURN_GAP_MS)) return false;
    const project = planned.get(path);
    return groupOf(project) === 'round' || isPaceDue(project!);
  };

  return {
    take(decisions) {
      const projects = decisions === null ? [] : deps.listProjects();
      planned = new Map();
      projectsOf = new Map();
      for (const { key, config } of projects) {
        const repositories = decisions!.projects.get(key) ?? [];
        const plan = projectPlan(decisions!, key);
        const project = plan === null || hasGitLab(config) ? undefined : { key, path: config.path, plan, repositories };
        if (project) planned.set(project.path, project);
        for (const repository of repositories) {
          const name = repository.toLowerCase();
          projectsOf.set(name, [...projectsOf.get(name) ?? [], project]);
        }
      }
    },
    groupOf: ({ path }) => groupOf(planned.get(path)),
    isDue: ({ path }) => isDue(path),
    noteTurn({ path }) {
      turnAt.set(path, Date.now());
      counts.turns += 1;
    },
    noteNothingDue() { counts.nothingDue += 1; },
    lastGoodMs,
    wantedAtStart({ path }) {
      const project = planned.get(path);
      if (!project || groupOf(project) === 'round') return true;
      const good = lastGoodMs(path);
      return good === null || hasNews(project, good)
        || project.repositories.some((repository) => deps.localState()?.openPullRequests(repository)?.value.some(isPipelinePullRequest));
    },
    isDeferred: ({ path }) => groupOf(planned.get(path)) === 'pace' && deps.scanTriedAtMs(path) === null && !isDue(path) && !deps.isQueued(path),
    mayAskCi(projectKey) {
      const project = byKey(projectKey);
      const tried = project ? deps.scanTriedAtMs(project.path) : null;
      const may = groupOf(project) === 'round' || (tried !== null && tried !== ciReadAfter.get(projectKey));
      if (may) ciWaits.delete(projectKey);
      else ciWaits.add(projectKey);
      return may;
    },
    noteCiStored(projectKey) {
      const project = byKey(projectKey);
      if (project) ciReadAfter.set(projectKey, deps.scanTriedAtMs(project.path));
    },
    asksAlong(repository) {
      const projects = projectsOf.get(repository.toLowerCase());
      return !projects || projects.some((project) => groupOf(project) === 'round');
    },
    takeCounts() {
      const taken = { ...counts, ciLeft: ciWaits.size };
      counts = { turns: 0, nothingDue: 0 };
      return taken;
    },
  };
}

let current: DetailsPlan | null = null;

/** Null while the details are not started, and in a peer dashboard. */
export function detailsPlan(): DetailsPlan | null {
  return current;
}

export function setDetailsPlan(plan: DetailsPlan | null): void {
  current = plan;
}
