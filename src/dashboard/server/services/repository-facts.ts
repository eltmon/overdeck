/**
 * PAN-7680: reads what decides how often each repository should be checked
 * (`lib/github-state/repository-priority.ts`). Asks GitHub nothing about a
 * repository, and reads each source once per look.
 *
 * What cannot be read counts as its strongest answer, so that a failed look
 * never makes a repository quiet.
 */
import type { CheckPlan } from '@overdeck/contracts';

import { resolveRepoInstallationId } from '../../../lib/github-app-installations.js';
import { waitsForFirstLists } from '../../../lib/github-quota/first-start.js';
import { isPipelineBranch } from '../../../lib/github-state/interest.js';
import { gitHubLocalStateForDisplay, type GitHubLocalState } from '../../../lib/github-state/local-state.js';
import { decideRepository, highestPlan, type RepositoryFacts, type WorkReason } from '../../../lib/github-state/repository-priority.js';
import { isLowData } from '../../../lib/network/data-mode.js';
import { getAllActiveQueues, listActiveAutoMerges } from '../../../lib/overdeck/merge-sync.js';
import { listUatGenerations } from '../../../lib/overdeck/merge-sync-uat.js';
import { webhooksHealthy } from '../../../lib/overdeck/pr-freshness.js';
import { listProjectPersonal, type ProjectPersonalRow } from '../../../lib/overdeck/project-personal.js';
import { listPullRequestWatches } from '../../../lib/overdeck/pull-request-watches.js';
import { findProjectKeyByPath } from '../../../lib/projects/project-key.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { getLiveAgentDirectory } from './agent-directory.js';
import { gitHubRepositoriesWaitedOn } from './github-state-service.js';
import { listMergeRuns, mergeRunInFlight } from './merge-queue-service.js';
import { listOpenProjects } from './open-projects.js';
import { followedOpenPullRequests } from './pr-sync-local.js';
import { projectRepositories } from './project-repositories.js';

/** Far above any real number: the default of `listActiveAutoMerges` would leave out the 101st. */
const ALL_AUTO_MERGES = 10_000;

export interface RepositoryDecision {
  facts: RepositoryFacts;
  plan: CheckPlan & { dueAtMs: number };
}

export interface RepositoryDecisions {
  /** Registry key to the project's repositories. */
  projects: ReadonlyMap<string, readonly string[]>;
  /** By lowercase `owner/name`. */
  repositories: ReadonlyMap<string, RepositoryDecision>;
}

/** The plan of a project is the highest one of its repositories. Null without a GitHub repository. */
export function projectPlan({ projects, repositories }: RepositoryDecisions, key: string): CheckPlan | null {
  return highestPlan((projects.get(key) ?? []).flatMap((name) => {
    const plan = repositories.get(name.toLowerCase())?.plan;
    return plan ? [{ kind: plan.kind, reason: plan.reason, everyMs: plan.everyMs }] : [];
  }));
}

/** The projects with a running agent. A conversation that waits for its next message is not running. */
async function projectsWithAgents(): Promise<string[]> {
  return (await getLiveAgentDirectory()).entries.filter(({ kind, state }) => (
    kind === 'conversation' || kind === 'subagent' ? state === 'working' || state === 'blocked' || state === 'unknown' : state !== 'stopped'
  )).map((entry) => entry.projectKey);
}

function projectsWithMerges(): string[] {
  return [
    ...listActiveAutoMerges(ALL_AUTO_MERGES).map((merge) => merge.projectKey),
    ...getAllActiveQueues().map((queue) => queue.projectKey),
    ...listMergeRuns().filter(mergeRunInFlight).flatMap((run) => resolveProjectFromIssueSync(run.issueId)?.projectKey ?? []),
  ];
}

function projectsWithBatches(): string[] {
  return listUatGenerations({ statuses: ['assembling', 'ready'] }).flatMap((batch) => findProjectKeyByPath(batch.projectRoot) ?? []);
}

async function eventsArrive(repository: string): Promise<boolean> {
  // Without the answer it is checked more often, never less.
  if (!webhooksHealthy() || waitsForFirstLists()) return false;
  const [owner = '', name = ''] = repository.split('/');
  return await resolveRepoInstallationId(owner, name) !== null;
}

type Read<T> = () => T | Promise<T>;

export interface RepositoryFactsDeps {
  projectRepositories: Read<ReadonlyMap<string, readonly string[]>>;
  /** Registry keys, also of projects that are no longer registered: those count for nothing. */
  projectsWithAgents: Read<readonly string[]>;
  projectsWithMerges: Read<readonly string[]>;
  projectsWithBatches: Read<readonly string[]>;
  watchedRepositories: Read<readonly string[]>;
  repositoriesWaitedOn: Read<readonly string[]>;
  followedRepositories: Read<readonly string[]>;
  eventsArrive: (repository: string) => Promise<boolean>;
  openProjects: (nowMs: number) => readonly string[];
  personal: Read<readonly ProjectPersonalRow[]>;
  localState: () => Pick<GitHubLocalState, 'openPullRequests' | 'issuesChangedAt'> | null;
  lowData: () => boolean;
}

const defaultDeps: RepositoryFactsDeps = {
  projectRepositories,
  projectsWithAgents,
  projectsWithMerges,
  projectsWithBatches,
  watchedRepositories: async () => (await listPullRequestWatches()).filter((watch) => watch.host === 'github.com').map((watch) => watch.repository),
  repositoriesWaitedOn: gitHubRepositoriesWaitedOn,
  followedRepositories: () => followedOpenPullRequests().map((key) => key.repository),
  eventsArrive,
  openProjects: (nowMs) => listOpenProjects(nowMs).map((project) => project.key),
  personal: listProjectPersonal,
  localState: gitHubLocalStateForDisplay,
  lowData: isLowData,
};

/** Which source failed, and why, so that a lasting failure is said once. */
const failing = new Map<string, string>();

/** Null when the source could not be read. */
async function read<T>(source: string, from: Read<T>): Promise<T | null> {
  try {
    const value = await from();
    failing.delete(source);
    return value;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (failing.get(source) !== reason) console.warn(`[check-plan] ${source} could not be read: ${reason}`);
    failing.set(source, reason);
    return null;
  }
}

/** The facts and the decision of every repository of a project, and of those whose pull request somebody follows. */
export async function readRepositoryDecisions(nowMs: number, over: Partial<RepositoryFactsDeps> = {}): Promise<RepositoryDecisions> {
  const deps: RepositoryFactsDeps = { ...defaultDeps, ...over };
  const lower = (names: readonly string[] | null) => new Set(names?.map((name) => name.toLowerCase()));
  const [projects, agents, merges, batches, watchedNames, waitedOnNames, followedNames, onScreen, personalRows] = await Promise.all([
    deps.projectRepositories(),
    read('the agents', deps.projectsWithAgents),
    read('the promised merges', deps.projectsWithMerges),
    read('the merge batches', deps.projectsWithBatches),
    read('the watched pull requests', deps.watchedRepositories),
    read('what is waited on', deps.repositoriesWaitedOn),
    read('the followed pull requests', deps.followedRepositories),
    read('the open projects', () => deps.openProjects(nowMs)),
    read('the stars', deps.personal),
  ]);
  const workNotKnown = [agents, merges, batches, watchedNames, waitedOnNames, followedNames].includes(null);
  const [watched, waitedOn, followed] = [lower(watchedNames), lower(waitedOnNames), lower(followedNames)];
  const personal = new Map(personalRows?.map((row) => [row.key, row]));
  const local = deps.localState();
  const lowData = deps.lowData();

  const projectsOf = new Map<string, string[]>();
  for (const [key, names] of projects) {
    for (const name of names) projectsOf.set(name.toLowerCase(), [...projectsOf.get(name.toLowerCase()) ?? [], key]);
  }
  // Of the others only those the reader asks about: it limits their number.
  for (const name of [...watched, ...followed]) if (!projectsOf.has(name) && local?.openPullRequests(name)) projectsOf.set(name, []);

  const repositories = await Promise.all([...projectsOf].map(async ([name, keys]): Promise<[string, RepositoryDecision]> => {
    const inOneOf = (found: readonly string[] | null) => keys.some((key) => found?.includes(key));
    const work = new Set<WorkReason>();
    if (inOneOf(agents)) work.add('agent');
    if (inOneOf(merges)) work.add('merge');
    if (inOneOf(batches)) work.add('batch');
    if (watched.has(name)) work.add('watched');
    if (waitedOn.has(name)) work.add('waited-on');
    const open = local?.openPullRequests(name) ?? null;
    const issues = local?.issuesChangedAt(name) ?? null;
    const uses = personalRows === null ? [nowMs] : keys.flatMap((key) => personal.get(key)?.lastUsedAtMs ?? []);
    const facts: RepositoryFacts = {
      work,
      workNotKnown,
      hasOpenPullRequest: followed.has(name) || Boolean(open?.value.some((pr) => !pr.fromFork && isPipelineBranch(pr.headBranch))),
      eventsArrive: await deps.eventsArrive(name).catch(() => false),
      onScreen: onScreen === null || inOneOf(onScreen),
      starred: keys.some((key) => personal.get(key)?.starredAtMs != null),
      lastUsedAtMs: uses.length > 0 ? Math.max(...uses) : null,
      lowData,
      lastSuccessAtMs: open && issues ? Math.min(open.confirmedAt, issues.confirmedAt) : null,
    };
    return [name, { facts, plan: decideRepository(facts, nowMs) }];
  }));
  return { projects, repositories: new Map(repositories) };
}
