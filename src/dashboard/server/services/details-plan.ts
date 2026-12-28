/**
 * PAN-7681: which projects are gathered, and when, by the check plan of
 * `repository-facts.ts`. Rules only: no timer, and what it reads comes in as
 * arguments. `project-details.ts` starts it. docs/GITHUB-STATE.md, "The check plan".
 *
 * Two groups. A `round` project has a turn in each round of the rotation, because
 * local facts change without an event. A `pace` project has one only when it is
 * due, and the pulse is its safety net. Whatever is not known counts as `round`.
 *
 * PAN-7682: a `pace` project that was never read in this home is cold. More than a few of them wait for their turn:
 * one begins only while a project that opens next would still find places for its looks (`room-for-rest.ts`).
 */
import type { CheckPlan } from '@overdeck/contracts';

import { isPipelineBranch } from '../../../lib/github-state/interest.js';
import type { GitHubLocalState, LocalPullRequest } from '../../../lib/github-state/local-state.js';
import { isPaceOver } from '../../../lib/github-state/repository-priority.js';
import { getRepoForge } from '../../../lib/project-repos.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { isProjectResting } from '../../../lib/projects/resting.js';
import { projectPlan, type RepositoryDecisions } from './repository-facts.js';
import { bestFirst, FEW_COLD, hasRoom, REST_WAITS_MS, type DetailsRank } from './room-for-rest.js';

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
  /** The best rank of the repository's projects. `rest` also while there are no decisions. */
  rankOf(repository: string): DetailsRank;
  rankOfProject(project: Pick<ProjectConfig, 'path'>): DetailsRank;
  /** Never read, nothing goes on in it, no page shows it, and there is no room for it now. */
  waitsForTurn(project: Pick<ProjectConfig, 'path'>): boolean;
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
  isDeferred(project: Pick<ProjectConfig, 'path'>): boolean;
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
  /** The places for looks that are free now. Null without a limit: then no project waits. */
  freePlaces: () => number | null;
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
  /** By project path, also those that are always `round`. */
  let ranked = new Map<string, { key: string; hasWork: boolean }>();
  /** By lowercase repository: the paths of its projects. */
  let pathsOf = new Map<string, string[]>();
  const turnAt = new Map<string, number>();
  /** The last turn of a cold project; at first the start. */
  let coldTurnAt = Date.now();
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

  const isCold = (project: Planned): boolean => lastGoodMs(project.path) === null && groupOf(project) === 'pace';

  /** Cold, and too many others are too. Without a limit for looks nobody is. */
  const isOfMany = (project: Planned | undefined): boolean => {
    if (!project || deps.freePlaces() === null || !isCold(project)) return false;
    let cold = 0;
    for (const other of planned.values()) {
      if (!isProjectResting(other.key) && isCold(other)) cold += 1;
      if (cold > FEW_COLD) return true;
    }
    return false;
  };

  const waitsForTurn = (path: string): boolean => {
    const waited = Date.now() - coldTurnAt;
    // Below zero: the clock was set back.
    return !hasRoom(deps.freePlaces()) && waited >= 0 && waited < REST_WAITS_MS && isOfMany(planned.get(path));
  };

  const rankOfProject = (path: string): DetailsRank => {
    const project = ranked.get(path);
    if (!project) return 'rest';
    if (deps.openProjects(Date.now()).includes(project.key)) return 'open';
    return project.hasWork ? 'work' : 'rest';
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
    return groupOf(project) === 'round' || (!waitsForTurn(path) && isPaceDue(project!));
  };

  return {
    take(decisions) {
      const projects = decisions === null ? [] : deps.listProjects();
      planned = new Map();
      projectsOf = new Map();
      ranked = new Map();
      pathsOf = new Map();
      for (const { key, config } of projects) {
        const repositories = decisions!.projects.get(key) ?? [];
        const plan = projectPlan(decisions!, key);
        const project = plan === null || hasGitLab(config) ? undefined : { key, path: config.path, plan, repositories };
        if (project) planned.set(project.path, project);
        ranked.set(config.path, { key, hasWork: plan?.kind === 'work' });
        for (const repository of repositories) {
          const name = repository.toLowerCase();
          projectsOf.set(name, [...projectsOf.get(name) ?? [], project]);
          pathsOf.set(name, [...pathsOf.get(name) ?? [], config.path]);
        }
      }
    },
    groupOf: ({ path }) => groupOf(planned.get(path)),
    rankOf: (repository) => bestFirst((pathsOf.get(repository.toLowerCase()) ?? []).map(rankOfProject), (rank) => rank)[0] ?? 'rest',
    rankOfProject: ({ path }) => rankOfProject(path),
    waitsForTurn: ({ path }) => waitsForTurn(path),
    isDue: ({ path }) => isDue(path),
    noteTurn({ path }) {
      const project = planned.get(path);
      if (project && isCold(project)) coldTurnAt = Date.now();
      turnAt.set(path, Date.now());
      counts.turns += 1;
    },
    noteNothingDue() { counts.nothingDue += 1; },
    lastGoodMs,
    wantedAtStart({ path }) {
      const project = planned.get(path);
      if (!project || groupOf(project) === 'round') return true;
      if (waitsForTurn(path)) return false;
      const good = lastGoodMs(path);
      return good === null || hasNews(project, good)
        || project.repositories.some((repository) => deps.localState()?.openPullRequests(repository)?.value.some(isPipelinePullRequest));
    },
    // Whatever the room: it changes every few seconds, and the page would change its words with it.
    isDeferred: ({ path }) => groupOf(planned.get(path)) === 'pace' && deps.scanTriedAtMs(path) === null && !deps.isQueued(path)
      && (isOfMany(planned.get(path)) || !isDue(path)),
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
