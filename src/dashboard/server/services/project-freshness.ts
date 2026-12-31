/**
 * PAN-7680: how old what the dashboard knows about each project is. The time of
 * a fact is its last success: never the last try, and an answer restored from
 * disk keeps the time from before the restart. Asks GitHub nothing.
 *
 * One look answers for all projects, together with the check plan it needs
 * (`repository-facts.ts`), and is shared for 10 seconds.
 */
import { OLD_FACT_MS, type CheckedFact, type CheckProblem, type ProjectFreshness, type ProjectFreshnessBody } from '@overdeck/contracts';

import { createSettledTtlPromiseCache } from '../../../lib/concurrency.js';
import { gitHubProblemKind, trackerProblemKind } from '../../../lib/github-state/check-problem.js';
import { checkPlanOf } from '../../../lib/github-state/check-plans.js';
import { isRepositoryDeferred } from '../../../lib/github-state/deferred.js';
import { gitHubLocalStateForDisplay, type GitHubLocalState, type LocalAnswer } from '../../../lib/github-state/local-state.js';
import type { GitHubReaderStatus } from '../../../lib/github-state/local-view.js';
import { openOrOwn } from '../../../lib/github-state/own-part.js';
import { issueTrackerOf } from '../../../lib/project-tracker-type.js';
import { listProjectsAsync, type ProjectConfig } from '../../../lib/projects.js';
import { hasOwnTicketsRepository, ticketsRepositoryOf } from '../../../lib/projects/issues-repo.js';
import { gitHubReaderStatus } from './github-state-service.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { lacksGitHubRepository } from './project-repositories.js';
import { sleepingProjects } from './project-sleep.js';
import { codeRepositoriesIn, projectPlan, readRepositoryDecisions, type RepositoryDecisions } from './repository-facts.js';
import { getGitHubConfig, getLinearApiKey, getRallyConfig } from './tracker-config.js';

const SHARED_MS = 10_000;

export interface ProjectLook {
  decisions: RepositoryDecisions;
  projects: ProjectFreshness[];
}

const defaultDeps = {
  decide: readRepositoryDecisions as (nowMs: number) => Promise<RepositoryDecisions>,
  listProjects: listProjectsAsync,
  localState: gitHubLocalStateForDisplay as () => Pick<GitHubLocalState, 'openPullRequests' | 'ownPullRequests' | 'defaultBranch'> | null,
  readerStatus: gitHubReaderStatus,
  sleeping: sleepingProjects,
  /** How often each repository is checked (PAN-7683). */
  planOf: checkPlanOf,
  isDeferred: isRepositoryDeferred,
  lacksGitHubRepository,
  issuesChecked: (tracker: 'github' | 'linear' | 'rally' | 'jira', of: string): CheckedFact => getSharedIssueService().issuesChecked(tracker, of),
  /** The GitHub repositories whose issues are read, and the other trackers that are set up. */
  issueSources: () => ({
    github: (getGitHubConfig()?.repos ?? []).map(({ owner, repo }) => `${owner}/${repo}`),
    linear: getLinearApiKey() !== null,
    rally: getRallyConfig() !== null,
  }),
};
export type ProjectFreshnessDeps = typeof defaultDeps;

interface Judged<Fact extends CheckedFact = CheckedFact> { fact: Fact; isOld: boolean }
/** Whether a fact is older than its pace allows. Null: it is not about one repository. */
type Judge = <Fact extends CheckedFact>(repository: string | null, fact: Fact) => Judged<Fact>;

const judgeAt = (nowMs: number, { planOf, isDeferred }: ProjectFreshnessDeps): Judge => (repository, fact) => {
  if (fact.at === null) return { fact, isOld: true };
  const plan = repository === null ? null : planOf(repository);
  const paceMs = plan === null || typeof plan === 'string' ? 0 : plan.everyMs;
  // What is known from before the start stands until the turn of its repository comes.
  return { fact, isOld: nowMs - fact.at > paceMs + OLD_FACT_MS && !(repository !== null && isDeferred(repository)) };
};

/** Of several repositories the oldest time, and any failure. Each is judged by its own pace. */
function together(facts: readonly Judged[]): Judged {
  const times = facts.map(({ fact }) => fact.at);
  return {
    fact: { at: times.includes(null) ? null : Math.min(...times as number[]), failure: facts.find(({ fact }) => fact.failure !== null)?.fact.failure ?? null },
    isOld: facts.some(({ isOld }) => isOld),
  };
}

/** Why the pulse did not confirm a repository since `at`. A failure from before the last success is over. */
function pulseFailure(repository: string, at: number | null, status: GitHubReaderStatus | null): CheckedFact['failure'] {
  const own = status?.repositories[repository.toLowerCase()]?.failure ?? null;
  const failures = [own ? { ...own, repository } : null, status?.failure ?? null];
  return failures.find((failure) => failure !== null && (at === null || at < failure.since)) ?? null;
}

function pulseFact(repository: string, answer: LocalAnswer<unknown> | null, status: GitHubReaderStatus | null): CheckedFact {
  const at = answer?.confirmedAt ?? null;
  return { at, failure: pulseFailure(repository, at, status) };
}

function issuesOf(key: string, config: ProjectConfig, repositories: readonly string[], sources: ReturnType<ProjectFreshnessDeps['issueSources']>, status: GitHubReaderStatus | null, deps: ProjectFreshnessDeps, judge: Judge): Judged | null {
  const tracker = issueTrackerOf(config);
  if (tracker === 'github') {
    const read = new Set(sources.github.map((name) => name.toLowerCase()));
    // PAN-8020: the issues of its code repository may be read too, for another project.
    const own = hasOwnTicketsRepository(config) ? ticketsRepositoryOf(config) : null;
    const facts = repositories.filter((name) => read.has(name.toLowerCase()) && (!own || name.toLowerCase() === `${own.owner}/${own.repo}`.toLowerCase())).map((name) => {
      const fact = deps.issuesChecked('github', name);
      // Between two reads the pulse says that no issue changed.
      return judge(name, { ...fact, failure: fact.failure ? { ...fact.failure, repository: name } : pulseFailure(name, fact.at, status) });
    });
    return facts.length > 0 ? together(facts) : null;
  }
  if (tracker === 'jira' || (tracker === 'linear' && sources.linear) || (tracker === 'rally' && sources.rally)) return judge(null, deps.issuesChecked(tracker, key));
  return null;
}

function mainOf(repositories: readonly string[], local: ReturnType<ProjectFreshnessDeps['localState']>, status: GitHubReaderStatus | null, judge: Judge): Judged<NonNullable<ProjectFreshness['facts']['main']>> | null {
  // An empty repository has no branch, and what an older version saved has no date.
  const branches = repositories.flatMap((repository) => {
    const answer = local?.defaultBranch(repository) ?? null;
    const { name, committedAt } = answer?.value ?? {};
    return name && committedAt ? [{ name, changedAt: Date.parse(committedAt), judged: judge(repository, pulseFact(repository, answer, status)) }] : [];
  });
  if (branches.length === 0) return null;
  const newest = branches.reduce((a, b) => (b.changedAt > a.changedAt ? b : a));
  const { fact, isOld } = together(branches.map(({ judged }) => judged));
  return { fact: { ...fact, branch: newest.name, changedAt: newest.changedAt }, isOld };
}

const TRACKER_NAMES = { linear: 'Linear', jira: 'Jira', rally: 'Rally' } as const;

/** The one fault to show (PAN-7746): the first that says what is wrong, else the first. */
function problemOf(failed: ReadonlyArray<{ fact: CheckedFact; tracker: keyof typeof TRACKER_NAMES | null }>): CheckProblem | null {
  const problems = failed.map(({ fact, tracker }): CheckProblem => {
    const { reason, repository } = fact.failure!;
    const about = tracker ? TRACKER_NAMES[tracker] : repository;
    return { kind: tracker ? trackerProblemKind(reason) : gitHubProblemKind(reason), reason, ...(about ? { about } : {}) };
  });
  return problems.find((problem) => problem.kind !== 'other') ?? problems[0] ?? null;
}

export async function lookAtProjects(nowMs: number, over: Partial<ProjectFreshnessDeps> = {}): Promise<ProjectLook> {
  const deps = { ...defaultDeps, ...over };
  const [decisions, registered] = await Promise.all([deps.decide(nowMs), deps.listProjects()]);
  const [local, status, sources, sleeping] = [deps.localState(), deps.readerStatus(), deps.issueSources(), deps.sleeping()];
  const judge = judgeAt(nowMs, deps);
  /** Right after a start everything is being read, so nothing counts as old. */
  const isStarting = local !== null && (status === null || (status.lastPulseAt === null && status.failure === null));

  const projects = await Promise.all(registered.map(async ({ key, config }): Promise<ProjectFreshness> => {
    const repositories = [...decisions.projects.get(key) ?? []];
    const issues = issuesOf(key, config, repositories, sources, status, deps, judge);
    const code = codeRepositoriesIn(decisions, key);
    const pullRequests = local && code.length > 0
      ? together(code.map((repository) => judge(repository, pulseFact(repository, openOrOwn(local, repository), status)))) : null;
    const ownOnly = code.filter((repository) => local?.ownPullRequests?.(repository));
    const main = mainOf(code, local, status, judge);
    const old = [issues, pullRequests, main].filter((judged) => judged !== null).filter(({ isOld }) => isOld);
    const tracker = issueTrackerOf(config);
    // Without a repository there is no fact to fail. Only naming GitHub as the tracker makes that a fault (PAN-7746).
    const noRepository = repositories.length === 0 && config.tracker === 'github' && !config.github_repo && await deps.lacksGitHubRepository(config);
    const problem: CheckProblem | null = noRepository
      ? { kind: 'no-repository', reason: 'no GitHub repository' }
      : problemOf(old.filter(({ fact }) => fact.failure !== null)
        .map((judged) => ({ fact: judged.fact, tracker: judged === issues && tracker !== 'github' ? tracker : null })));
    return {
      key,
      repositories,
      gap: problem ? 'failed' : old.length > 0 && !isStarting ? 'old' : null,
      ...(problem ? { problem } : {}),
      plan: projectPlan(decisions, key),
      sleep: sleeping.get(key) ?? null,
      facts: { ...(issues ? { issues: issues.fact } : {}), ...(pullRequests ? { pullRequests: { ...pullRequests.fact, ...(ownOnly.length > 0 ? { ownOnly } : {}) } } : {}), ...(main ? { main: main.fact } : {}) },
    };
  }));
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
