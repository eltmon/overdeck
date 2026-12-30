/**
 * PAN-7680: reads what decides how often each repository should be checked
 * (`lib/github-state/repository-priority.ts`). Asks GitHub nothing about a
 * repository, and reads each source once per look.
 *
 * What cannot be read counts as its strongest answer, so that a failed look
 * never makes a repository quiet.
 */
import type { CheckPlan } from '@overdeck/contracts';

import { appSeemsToCover } from '../../../lib/github-app-installations.js';
import { waitsForFirstLists } from '../../../lib/github-quota/first-start.js';
import { isPipelineBranch } from '../../../lib/github-state/interest.js';
import { gitHubLocalStateForDisplay, type GitHubLocalState } from '../../../lib/github-state/local-state.js';
import { decideRepository, highestPlan, type RepositoryFacts, type WorkReason } from '../../../lib/github-state/repository-priority.js';
import { openOrOwn } from '../../../lib/github-state/own-part.js';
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
import { projectCodeRepositories, projectRepositories } from './project-repositories.js';

/** Far above any real number: the default of `listActiveAutoMerges` would leave out the 101st. */
const ALL_AUTO_MERGES = 10_000;

export interface RepositoryDecision {
  facts: RepositoryFacts;
  plan: CheckPlan & { dueAtMs: number };
}

export interface RepositoryDecisions {
  /** Registry key to the project's repositories. */
  projects: ReadonlyMap<string, readonly string[]>;
  /** PAN-8020: those of them that have the code. A project that is absent here has it in all of them. */
  code?: ReadonlyMap<string, readonly string[]>;
  /** By lowercase `owner/name`. */
  repositories: ReadonlyMap<string, RepositoryDecision>;
}

/** The repositories of a project that have its pull requests, checks and main branch. */
export function codeRepositoriesIn({ projects, code }: Pick<RepositoryDecisions, 'projects' | 'code'>, key: string): readonly string[] {
  return code?.get(key) ?? projects.get(key) ?? [];
}

/** The plan of a project is the highest one of its repositories. Null without a GitHub repository. */
export function projectPlan({ projects, repositories }: RepositoryDecisions, key: string): CheckPlan | null {
  return highestPlan((projects.get(key) ?? []).flatMap((name) => {
    const plan = repositories.get(name.toLowerCase())?.plan;
    return plan ? [{ kind: plan.kind, reason: plan.reason, everyMs: plan.everyMs }] : [];
  }));
}

/** A conversation that waits for its next message is not running. */
async function runningAgents() {
  return (await getLiveAgentDirectory()).entries.filter(({ kind, state }) => (
    kind === 'conversation' || kind === 'subagent' ? state === 'working' || state === 'blocked' || state === 'unknown' : state !== 'stopped'
  ));
}

/** The projects with a running agent. */
async function projectsWithAgents(): Promise<string[]> {
  return (await runningAgents()).map((entry) => entry.projectKey);
}

function projectsWithMerges(): string[] {
  return [
    ...listActiveAutoMerges(ALL_AUTO_MERGES).map((merge) => merge.projectKey),
    ...getAllActiveQueues().map((queue) => queue.projectKey),
    ...listMergeRuns().filter(mergeRunInFlight).flatMap((run) => resolveProjectFromIssueSync(run.issueId)?.projectKey ?? []),
  ];
}

/** The tickets with a running agent, and those whose merge is promised or runs (PAN-7684). */
export async function issuesAtWork(): Promise<{ agent: string[]; merge: string[] }> {
  return {
    agent: (await runningAgents()).flatMap((entry) => entry.issueId ?? []),
    merge: [
      ...listActiveAutoMerges(ALL_AUTO_MERGES).map((merge) => merge.issueId),
      ...getAllActiveQueues().flatMap(({ current, queue }) => [...(current ? [current] : []), ...queue]),
      ...listMergeRuns().filter(mergeRunInFlight).map((run) => run.issueId),
    ],
  };
}

function projectsWithBatches(): string[] {
  return listUatGenerations({ statuses: ['assembling', 'ready'] }).flatMap((batch) => findProjectKeyByPath(batch.projectRoot) ?? []);
}

async function eventsArrive(repository: string): Promise<boolean> {
  // Without the answer it is checked more often, never less.
  if (!webhooksHealthy() || waitsForFirstLists()) return false;
  const [owner = '', name = ''] = repository.split('/');
  return appSeemsToCover(owner, name);
}

type Read<T> = () => T | Promise<T>;

/** Where it is read whether work goes on. */
export interface WorkSources {
  /** Registry keys, also of projects that are no longer registered: those count for nothing. */
  projectsWithAgents: Read<readonly string[]>;
  projectsWithMerges: Read<readonly string[]>;
  projectsWithBatches: Read<readonly string[]>;
  watchedRepositories: Read<readonly string[]>;
  repositoriesWaitedOn: Read<readonly string[]>;
  openProjects: (nowMs: number) => readonly string[];
}

export interface RepositoryFactsDeps extends WorkSources {
  projectRepositories: Read<ReadonlyMap<string, readonly string[]>>;
  projectCodeRepositories: Read<ReadonlyMap<string, readonly string[]>>;
  followedRepositories: Read<readonly string[]>;
  eventsArrive: (repository: string) => Promise<boolean>;
  personal: Read<readonly ProjectPersonalRow[]>;
  localState: () => Pick<GitHubLocalState, 'openPullRequests' | 'ownPullRequests' | 'issuesChangedAt'> | null;
  lowData: () => boolean;
}

/** The sources that `project-sleep.ts` uses too. */
export const repositoryFactsSources: WorkSources & Pick<RepositoryFactsDeps, 'projectRepositories'> = {
  projectRepositories,
  projectsWithAgents,
  projectsWithMerges,
  projectsWithBatches,
  watchedRepositories: async () => (await listPullRequestWatches()).filter((watch) => watch.host === 'github.com').map((watch) => watch.repository),
  repositoriesWaitedOn: gitHubRepositoriesWaitedOn,
  openProjects: (nowMs) => listOpenProjects(nowMs).map((project) => project.key),
};

const defaultDeps: RepositoryFactsDeps = {
  ...repositoryFactsSources,
  projectCodeRepositories,
  followedRepositories: () => followedOpenPullRequests().map((key) => key.repository),
  eventsArrive,
  personal: listProjectPersonal,
  localState: gitHubLocalStateForDisplay,
  lowData: isLowData,
};

/** Which source failed, and why, so that a lasting failure is said once. */
const failing = new Map<string, string>();

/** Null when the source could not be read. */
export async function readSource<T>(source: string, from: Read<T>): Promise<T | null> {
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

export interface Work {
  /** Registry keys; null when they could not be read. */
  agents: readonly string[] | null;
  merges: readonly string[] | null;
  batches: readonly string[] | null;
  onScreen: readonly string[] | null;
  /** `owner/name`; null when they could not be read. */
  watched: readonly string[] | null;
  waitedOn: readonly string[] | null;
  /** One of them could not be read, `onScreen` aside. */
  isUnknown: boolean;
}

/** What goes on in the projects now. Each source is read once. */
export async function readWork(nowMs: number, deps: WorkSources): Promise<Work> {
  const [agents, merges, batches, watched, waitedOn, onScreen] = await Promise.all([
    readSource('the agents', deps.projectsWithAgents),
    readSource('the promised merges', deps.projectsWithMerges),
    readSource('the merge batches', deps.projectsWithBatches),
    readSource('the watched pull requests', deps.watchedRepositories),
    readSource('what is waited on', deps.repositoriesWaitedOn),
    readSource('the open projects', () => deps.openProjects(nowMs)),
  ]);
  return { agents, merges, batches, watched, waitedOn, onScreen, isUnknown: [agents, merges, batches, watched, waitedOn].includes(null) };
}

/** The facts and the decision of every repository of a project, and of those whose pull request somebody follows. */
export async function readRepositoryDecisions(nowMs: number, over: Partial<RepositoryFactsDeps> = {}): Promise<RepositoryDecisions> {
  const deps: RepositoryFactsDeps = { ...defaultDeps, ...over };
  const lower = (names: readonly string[] | null) => new Set(names?.map((name) => name.toLowerCase()));
  const [projects, code, { agents, merges, batches, onScreen, ...atWork }, followedNames, personalRows] = await Promise.all([
    deps.projectRepositories(),
    deps.projectCodeRepositories(),
    readWork(nowMs, deps),
    readSource('the followed pull requests', deps.followedRepositories),
    readSource('the stars', deps.personal),
  ]);
  const workNotKnown = atWork.isUnknown || followedNames === null;
  const [watched, waitedOn, followed] = [lower(atWork.watched), lower(atWork.waitedOn), lower(followedNames)];
  const personal = new Map(personalRows?.map((row) => [row.key, row]));
  const local = deps.localState();
  const lowData = deps.lowData();

  const projectsOf = new Map<string, string[]>();
  for (const [key, names] of projects) {
    for (const name of names) projectsOf.set(name.toLowerCase(), [...projectsOf.get(name.toLowerCase()) ?? [], key]);
  }
  // Of the others only those the reader asks about: it limits their number.
  for (const name of [...watched, ...followed]) if (!projectsOf.has(name) && local && openOrOwn(local, name)) projectsOf.set(name, []);

  const repositories = await Promise.all([...projectsOf].map(async ([name, keys]): Promise<[string, RepositoryDecision]> => {
    const inOneOf = (found: readonly string[] | null) => keys.some((key) => found?.includes(key));
    const work = new Set<WorkReason>();
    if (inOneOf(agents)) work.add('agent');
    if (inOneOf(merges)) work.add('merge');
    if (inOneOf(batches)) work.add('batch');
    if (watched.has(name)) work.add('watched');
    if (waitedOn.has(name)) work.add('waited-on');
    const open = local && openOrOwn(local, name);
    const hasCode = keys.length === 0 || keys.some((key) => codeRepositoriesIn({ projects, code }, key).some((one) => one.toLowerCase() === name));
    const issues = local?.issuesChangedAt(name) ?? null;
    const uses = personalRows === null ? [nowMs] : keys.flatMap((key) => personal.get(key)?.lastUsedAtMs ?? []);
    const facts: RepositoryFacts = {
      work,
      workNotKnown,
      hasOpenPullRequest: followed.has(name) || Boolean(hasCode && open?.value.some((pr) => !pr.fromFork && isPipelineBranch(pr.headBranch))),
      eventsArrive: await deps.eventsArrive(name).catch(() => false),
      onScreen: onScreen === null || inOneOf(onScreen),
      starred: keys.some((key) => personal.get(key)?.starredAtMs != null),
      lastUsedAtMs: uses.length > 0 ? Math.max(...uses) : null,
      lowData,
      lastSuccessAtMs: open && issues ? Math.min(open.confirmedAt, issues.confirmedAt) : null,
    };
    return [name, { facts, plan: decideRepository(facts, nowMs) }];
  }));
  return { projects, code, repositories: new Map(repositories) };
}
