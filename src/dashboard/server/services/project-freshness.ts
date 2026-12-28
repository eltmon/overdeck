/**
 * PAN-7680: how old what the dashboard knows about each project is. The time of
 * a fact is its last success: never the last try, and an answer restored from
 * disk keeps the time from before the restart. Asks GitHub nothing.
 *
 * One look answers for all projects, together with the check plan it needs
 * (`repository-facts.ts`), and is shared for 10 seconds.
 */
import { OLD_FACT_MS, type CheckedFact, type ProjectFreshness, type ProjectFreshnessBody } from '@overdeck/contracts';

import { createSettledTtlPromiseCache } from '../../../lib/concurrency.js';
import { gitHubLocalStateForDisplay, type GitHubLocalState, type LocalAnswer } from '../../../lib/github-state/local-state.js';
import type { GitHubReaderStatus } from '../../../lib/github-state/local-view.js';
import { ticketTrackerOutsideGitHub, tryResolveProjectTrackerType } from '../../../lib/project-tracker-type.js';
import { listProjectsAsync, type ProjectConfig } from '../../../lib/projects.js';
import { gitHubReaderStatus } from './github-state-service.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { projectPlan, readRepositoryDecisions, type RepositoryDecisions } from './repository-facts.js';
import { getGitHubConfig, getLinearApiKey, getRallyConfig } from './tracker-config.js';

const SHARED_MS = 10_000;

export interface ProjectLook {
  decisions: RepositoryDecisions;
  projects: ProjectFreshness[];
}

const defaultDeps = {
  decide: readRepositoryDecisions as (nowMs: number) => Promise<RepositoryDecisions>,
  listProjects: listProjectsAsync,
  localState: gitHubLocalStateForDisplay as () => Pick<GitHubLocalState, 'openPullRequests' | 'defaultBranch'> | null,
  readerStatus: gitHubReaderStatus,
  issuesChecked: (tracker: 'github' | 'linear' | 'rally' | 'jira', repository?: string): CheckedFact => getSharedIssueService().issuesChecked(tracker, repository),
  /** The GitHub repositories whose issues are read, and the other trackers that are set up. */
  issueSources: () => ({
    github: (getGitHubConfig()?.repos ?? []).map(({ owner, repo }) => `${owner}/${repo}`),
    linear: getLinearApiKey() !== null,
    rally: getRallyConfig() !== null,
  }),
};
export type ProjectFreshnessDeps = typeof defaultDeps;

/** Of several repositories the oldest time, and any failure. */
function together(facts: readonly CheckedFact[]): CheckedFact {
  const times = facts.map((fact) => fact.at);
  return { at: times.includes(null) ? null : Math.min(...times as number[]), failure: facts.find((fact) => fact.failure !== null)?.failure ?? null };
}

/** Why the pulse did not confirm a repository since `at`. A failure from before the last success is over. */
function pulseFailure(repository: string, at: number | null, status: GitHubReaderStatus | null): CheckedFact['failure'] {
  const failures = [status?.repositories[repository.toLowerCase()]?.failure ?? null, status?.failure ?? null];
  return failures.find((failure) => failure !== null && (at === null || at < failure.since)) ?? null;
}

function pulseFact(repository: string, answer: LocalAnswer<unknown> | null, status: GitHubReaderStatus | null): CheckedFact {
  const at = answer?.confirmedAt ?? null;
  return { at, failure: pulseFailure(repository, at, status) };
}

/** Where the issues of a project are read, or null for a tracker that has no list here. */
export function issueTrackerOf(config: ProjectConfig): 'github' | 'linear' | 'rally' | 'jira' | null {
  const tracker = config.github_repo && ticketTrackerOutsideGitHub(config) === null ? 'github' : tryResolveProjectTrackerType(config);
  return tracker === 'github' || tracker === 'linear' || tracker === 'rally' || tracker === 'jira' ? tracker : null;
}

function issuesOf(config: ProjectConfig, repositories: readonly string[], sources: ReturnType<ProjectFreshnessDeps['issueSources']>, status: GitHubReaderStatus | null, deps: ProjectFreshnessDeps): CheckedFact | null {
  const tracker = issueTrackerOf(config);
  if (tracker === 'github') {
    const read = new Set(sources.github.map((name) => name.toLowerCase()));
    const facts = repositories.filter((name) => read.has(name.toLowerCase())).map((name) => {
      const fact = deps.issuesChecked('github', name);
      // Between two reads the pulse says that no issue changed.
      return { ...fact, failure: fact.failure ?? pulseFailure(name, fact.at, status) };
    });
    return facts.length > 0 ? together(facts) : null;
  }
  if (tracker === 'jira' || (tracker === 'linear' && sources.linear) || (tracker === 'rally' && sources.rally)) return deps.issuesChecked(tracker);
  return null;
}

function mainOf(repositories: readonly string[], local: ReturnType<ProjectFreshnessDeps['localState']>, status: GitHubReaderStatus | null): ProjectFreshness['facts']['main'] | null {
  // An empty repository has no branch, and what an older version saved has no date.
  const branches = repositories.flatMap((repository) => {
    const answer = local?.defaultBranch(repository) ?? null;
    const { name, committedAt } = answer?.value ?? {};
    return name && committedAt ? [{ name, changedAt: Date.parse(committedAt), fact: pulseFact(repository, answer, status) }] : [];
  });
  if (branches.length === 0) return null;
  const newest = branches.reduce((a, b) => (b.changedAt > a.changedAt ? b : a));
  return { ...together(branches.map(({ fact }) => fact)), branch: newest.name, changedAt: newest.changedAt };
}

export async function lookAtProjects(nowMs: number, over: Partial<ProjectFreshnessDeps> = {}): Promise<ProjectLook> {
  const deps = { ...defaultDeps, ...over };
  const [decisions, registered] = await Promise.all([deps.decide(nowMs), deps.listProjects()]);
  const [local, status, sources] = [deps.localState(), deps.readerStatus(), deps.issueSources()];
  /** Right after a start everything is being read, so nothing counts as old. */
  const isStarting = local !== null && (status === null || (status.lastPulseAt === null && status.failure === null));

  const projects = registered.map(({ key, config }): ProjectFreshness => {
    const repositories = [...decisions.projects.get(key) ?? []];
    const issues = issuesOf(config, repositories, sources, status, deps);
    const pullRequests = local && repositories.length > 0
      ? together(repositories.map((repository) => pulseFact(repository, local.openPullRequests(repository), status))) : null;
    const main = mainOf(repositories, local, status);
    const old = [issues, pullRequests, main].filter((fact) => fact != null && (fact.at === null || nowMs - fact.at > OLD_FACT_MS)) as CheckedFact[];
    return {
      key,
      repositories,
      gap: old.some((fact) => fact.failure !== null) ? 'failed' : old.length > 0 && !isStarting ? 'old' : null,
      plan: projectPlan(decisions, key),
      facts: { ...(issues ? { issues } : {}), ...(pullRequests ? { pullRequests } : {}), ...(main ? { main } : {}) },
    };
  });
  return { decisions, projects };
}

let shared = createSettledTtlPromiseCache<'all', ProjectLook>(SHARED_MS);

/** The look that all readers share. `fresh` looks again now, and the others get that one. */
export function sharedProjectLook(nowMs: number, { fresh = false }: { fresh?: boolean } = {}): Promise<ProjectLook> {
  if (fresh) resetProjectLook();
  return shared('all', () => lookAtProjects(nowMs));
}

export function resetProjectLook(): void {
  shared = createSettledTtlPromiseCache(SHARED_MS);
}

export async function readProjectFreshness(nowMs: number, options: { fresh?: boolean } = {}): Promise<ProjectFreshnessBody> {
  const { projects } = await sharedProjectLook(nowMs, options);
  return { asOf: nowMs, projects };
}
