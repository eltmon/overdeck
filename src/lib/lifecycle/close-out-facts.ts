/**
 * PAN-7465: all that a close-out judges by, in one live question to GitHub.
 *
 * The rows of the Definition of Done and the holds each read for themselves,
 * about 25 requests for one issue. Here one GraphQL query reads the same things
 * in the shapes those readers give, so the same functions judge them.
 *
 * Nothing here is stored. A part that GitHub did not answer has an `error` and
 * is never "none". A part with more than one page is not cut short: it has the
 * error `more than one page`, and its reader asks as it did before.
 */
import type { GitHubQuotaCaller } from '@overdeck/contracts';

import { answerOf, isWhole, PULL_REQUEST_FRAGMENT, type RawPullRequest } from '../cloister/pull-request-batch.js';
import { githubGraphqlPartial, type GitHubGraphqlError } from '../github-quota/graphql-partial.js';
import { branchNamesIssue } from '../issue-pr-reference.js';
import type { CommitCheckRuns, IssuePullRequestData } from '../overdeck/pull-requests.js';
import { ownRepositoryRows } from '../pr-head-repository.js';
import type { ClosingPullRequestRef } from './dod-closing-pr.js';
import type { LifecycleContext } from './types.js';

export type Fact<T> = { value: T } | { error: string };
export const MORE_THAN_ONE_PAGE = 'more than one page';

export interface IssueFacts {
  nodeId: string; title: string; closed: boolean; closedAt: string | null;
  /** The merged pull request that closed it; null when it is open, or when a person or a command closed it (PAN-7611). */
  closedBy: number | null;
  labels: Array<{ id: string; name: string }>;
}
export interface IssueEvent { createdAt: string; label?: { name?: string } }
export interface OpenPullRequestText { number: number; title: string; body: string; headRefName: string; isCrossRepository: boolean }
export interface PushedBranch { name: string; sha: string; /** Numbers of the merged pull requests that hold its head commit. */ mergedIn: number[] }

export interface CloseOutFacts {
  readAt: number;
  issue: Fact<IssueFacts>;
  /** The label and reopen events, oldest first. */
  events: Fact<{ labeled: IssueEvent[]; reopened: IssueEvent[] }>;
  closing: Fact<ClosingPullRequestRef[]>;
  /** By branch name, from the repository itself: a fork can use the same name. */
  onBranch: ReadonlyMap<string, Fact<IssuePullRequestData[]>>;
  open: Fact<OpenPullRequestText[]>;
  /** The branches whose name holds the issue id. */
  pushed: Fact<PushedBranch[]>;
  /** Null: `main` has no protection that names checks. */
  requiredChecks: Fact<string[] | null>;
  /** The check runs of the merge commits, by commit. */
  checks: ReadonlyMap<string, Fact<CommitCheckRuns>>;
  /** The id of the label `closed-out`; null when the repository has none. */
  closedOutLabel: Fact<string | null>;
}

export type AskGitHub = (query: string, variables: Record<string, unknown>) => Promise<{ data: unknown; errors: GitHubGraphqlError[] }>;
export const askGitHubAs = (caller: GitHubQuotaCaller): AskGitHub => (query, variables) => githubGraphqlPartial<unknown>(query, variables, { caller });

const CHECK_RUNS = 'statusCheckRollup{contexts(first:100){totalCount nodes{__typename ...on CheckRun{name status conclusion}}}}';
const TEXT = 'number title body headRefName isCrossRepository';

function closeOutQuery(branches: readonly string[]): string {
  const onBranches = branches.map((branch, index) => (
    `b${index}:pullRequests(headRefName:${JSON.stringify(branch)},first:20,states:[OPEN,MERGED,CLOSED],orderBy:{field:UPDATED_AT,direction:DESC})`
    + `{totalCount nodes{...F body mergeCommit{oid ${CHECK_RUNS}}}}`
  )).join(' ');
  return `query CloseOut($owner:String!,$repo:String!,$number:Int!,$id:String!){rateLimit{cost remaining limit resetAt} repository(owner:$owner,name:$repo){
    closedOut:label(name:"closed-out"){id}
    issue(number:$number){id title state closedAt labels(first:100){totalCount nodes{id name}}
      labeled:timelineItems(last:100,itemTypes:[LABELED_EVENT]){nodes{...on LabeledEvent{createdAt label{name}}}}
      reopened:timelineItems(last:30,itemTypes:[REOPENED_EVENT]){nodes{...on ReopenedEvent{createdAt}}}
      lastClose:timelineItems(last:1,itemTypes:[CLOSED_EVENT]){nodes{...on ClosedEvent{closer{...on PullRequest{number merged}}}}}
      closing:closedByPullRequestsReferences(first:50,includeClosedPrs:true){totalCount nodes{number state mergedAt headRefName repository{nameWithOwner}}}}
    ${onBranches}
    open:pullRequests(states:OPEN,first:100){totalCount nodes{${TEXT}}}
    pushed:refs(refPrefix:"refs/heads/",query:$id,first:100){totalCount nodes{name target{oid ...on Commit{associatedPullRequests(first:10){totalCount nodes{number state}}}}}}
    main:ref(qualifiedName:"refs/heads/main"){branchProtectionRule{requiredStatusCheckContexts}}}} ${PULL_REQUEST_FRAGMENT}`;
}

interface Page<T> { totalCount: number; nodes: Array<T | null> }
interface RawChecks { statusCheckRollup: { contexts: Page<{ __typename: string; name?: string; status?: string; conclusion?: string | null }> } | null }
type RawBranchPr = RawPullRequest & { body: string; mergeCommit: ({ oid: string } & RawChecks) | null };
interface RawRepository {
  closedOut?: { id: string } | null;
  issue?: {
    id: string; title: string; state: string; closedAt: string | null; labels: Page<{ id: string; name: string }>;
    labeled: { nodes: IssueEvent[] } | null; reopened: { nodes: IssueEvent[] } | null;
    lastClose?: { nodes: Array<{ closer?: { number?: number; merged?: boolean } | null }> } | null; closing: Page<ClosingPullRequestRef> | null;
  } | null;
  open?: Page<OpenPullRequestText> | null;
  pushed?: Page<{ name: string; target: { oid: string; associatedPullRequests?: Page<{ number: number; state: string }> } | null }> | null;
  main?: { branchProtectionRule: { requiredStatusCheckContexts: string[] } | null } | null;
  [alias: `b${number}`]: Page<RawBranchPr> | null | undefined;
}

/** What REST says of the check runs of a commit, in its words. Commit statuses are not among them there either. */
function checkRunsOf({ statusCheckRollup }: RawChecks): Fact<CommitCheckRuns> {
  const contexts = statusCheckRollup?.contexts;
  if (contexts && contexts.nodes.length < contexts.totalCount) return { error: MORE_THAN_ONE_PAGE };
  const runs = (contexts?.nodes ?? []).flatMap((row) => (row?.__typename === 'CheckRun'
    ? [{ name: row.name ?? 'unnamed check', status: (row.status ?? '').toLowerCase(), conclusion: row.conclusion?.toLowerCase() ?? null }] : []));
  const names = (rows: typeof runs) => rows.map(({ name }) => name);
  return { value: {
    total: runs.length,
    names: names(runs),
    successful: names(runs.filter(({ status, conclusion }) => status === 'completed' && conclusion === 'success')),
    failed: names(runs.filter(({ conclusion }) => conclusion !== null && !['success', 'skipped', 'neutral'].includes(conclusion))),
    pending: names(runs.filter(({ status }) => status !== 'completed')),
  } };
}

/** The check runs of several commits in one question. A commit that GitHub did not answer for has an error. */
export async function readCheckRunsOf(
  { owner, repo }: NonNullable<LifecycleContext['github']>, commits: readonly string[], ask: AskGitHub = askGitHubAs('lifecycle'),
): Promise<Map<string, Fact<CommitCheckRuns>>> {
  const each = commits.map((_, index) => `c${index}:object(oid:$c${index}){...on Commit{${CHECK_RUNS}}}`).join(' ');
  const query = `query CheckRuns($owner:String!,$repo:String!${commits.map((_, index) => `,$c${index}:GitObjectID!`).join('')}){rateLimit{cost remaining limit resetAt} repository(owner:$owner,name:$repo){${each}}}`;
  const { data, errors } = await ask(query, { owner, repo, ...Object.fromEntries(commits.map((sha, index) => [`c${index}`, sha])) });
  const repository = (data as { repository?: Record<string, RawChecks | null> | null }).repository;
  return new Map(commits.map((sha, index) => {
    const failed = errors.find(({ path }) => path?.[1] === `c${index}`);
    const commit = repository?.[`c${index}`];
    return [sha, failed || !commit ? { error: failed?.message ?? errors[0]?.message ?? `GitHub does not know the commit ${sha.slice(0, 8)}` } : checkRunsOf(commit)];
  }));
}

function closedByOf({ state, lastClose }: NonNullable<RawRepository['issue']>): number | null {
  const closer = state === 'CLOSED' ? lastClose?.nodes.at(-1)?.closer : null;
  return closer?.merged === true ? closer.number ?? null : null;
}

/** One question. Never rejects: when GitHub gave no answer at all, every part has that error. */
export async function readCloseOutFacts(
  { github, issueId, branches }: { github: NonNullable<LifecycleContext['github']>; issueId: string; branches: readonly string[] },
  ask: AskGitHub = askGitHubAs('lifecycle'),
): Promise<CloseOutFacts> {
  const readAt = Date.now();
  let raw: RawRepository = {};
  let errors: GitHubGraphqlError[] = [];
  let lost: string | null = null;
  try {
    const answer = await ask(closeOutQuery(branches), { owner: github.owner, repo: github.repo, number: github.number, id: issueId.toLowerCase() });
    errors = answer.errors;
    const repository = (answer.data as { repository?: RawRepository | null }).repository;
    if (repository) raw = repository;
    else lost = errors[0]?.message ?? 'GitHub did not answer for the repository';
  } catch (error) {
    lost = (error instanceof Error ? error.message : String(error)).split('\n')[0]!;
  }

  /** `null` can mean "none" only when no error names the part, or something in it. */
  const fact = <Raw, T>(path: string[], part: Raw | undefined, read: (part: Raw) => Fact<T>): Fact<T> => {
    const failed = errors.find((error) => path.every((step, at) => error.path?.[at + 1] === step));
    if (lost !== null || failed || part === undefined) return { error: lost ?? failed?.message ?? `GitHub did not say ${path.join('.')}` };
    return read(part);
  };
  const missing = { error: 'GitHub does not know the issue' };
  const wholePage = <R, T>(page: Page<R> | null, read: (rows: R[]) => T): Fact<T> => {
    if (!page) return { error: 'GitHub gave no list' };
    if (page.nodes.length < page.totalCount) return { error: MORE_THAN_ONE_PAGE };
    return { value: read(page.nodes.filter((row): row is Awaited<R> & {} => row !== null) as R[]) };
  };

  const checks = new Map<string, Fact<CommitCheckRuns>>();
  const onBranch = new Map(branches.map((branch, index) => [branch, fact([`b${index}`], raw[`b${index}`], (page): Fact<IssuePullRequestData[]> => {
    if (page?.nodes.some((row) => row && !isWhole(row))) return { error: MORE_THAN_ONE_PAGE };
    return wholePage(page, (rows) => ownRepositoryRows(rows).map(({ body, mergeCommit, ...row }) => {
      if (mergeCommit) checks.set(mergeCommit.oid, checkRunsOf(mergeCommit));
      return { ...answerOf(row).view, body, mergeCommit: mergeCommit && { oid: mergeCommit.oid } };
    }));
  })] as const));

  return {
    readAt,
    issue: fact(['issue'], raw.issue, (issue) => (!issue ? missing : wholePage(issue.labels, (labels) => ({
      nodeId: issue.id, title: issue.title, closed: issue.state === 'CLOSED', closedAt: issue.closedAt, closedBy: closedByOf(issue), labels,
    })))),
    events: fact(['issue'], raw.issue, (issue) => (!issue ? missing : !issue.labeled || !issue.reopened ? { error: 'the issue history could not be read' }
      : { value: { labeled: issue.labeled.nodes, reopened: issue.reopened.nodes } })),
    closing: fact(['issue'], raw.issue, (issue) => (!issue ? missing : wholePage(issue.closing, (rows) => rows))),
    onBranch,
    open: fact(['open'], raw.open, (page) => wholePage(page, ownRepositoryRows)),
    pushed: fact(['pushed'], raw.pushed, (page) => {
      // GitHub finds PAN-7465 for PAN-746 as well.
      const own = (row: { name: string } | null) => row !== null && branchNamesIssue(row.name, issueId);
      if (page?.nodes.some((row) => own(row) && (row?.target?.associatedPullRequests?.totalCount ?? 0) > 10)) return { error: MORE_THAN_ONE_PAGE };
      return wholePage(page, (rows) => rows.filter(own).flatMap(({ name, target }): PushedBranch[] => (target ? [{
        name, sha: target.oid, mergedIn: (target.associatedPullRequests?.nodes ?? []).flatMap((pr) => (pr?.state === 'MERGED' ? [pr.number] : [])),
      }] : [])));
    }),
    requiredChecks: fact(['main'], raw.main, (main) => ({ value: main?.branchProtectionRule?.requiredStatusCheckContexts.length ? main.branchProtectionRule.requiredStatusCheckContexts : null })),
    checks,
    closedOutLabel: fact(['closedOut'], raw.closedOut, (label) => ({ value: label?.id ?? null })),
  };
}

/**
 * The last look, right before anything is deleted: why the close-out has to stop, or null when the issue is as the
 * facts say. Everything that GitHub does not answer is a reason to stop.
 */
export async function readLastLook(
  { github, issueId, branches }: { github: NonNullable<LifecycleContext['github']>; issueId: string; branches: readonly string[] },
  facts: CloseOutFacts,
  ask: AskGitHub = askGitHubAs('lifecycle'),
): Promise<string | null> {
  if ('error' in facts.issue || 'error' in facts.pushed) return `the issue or its pushed branches were not known before: ${'error' in facts.issue ? facts.issue.error : (facts.pushed as { error: string }).error}`;
  if ('error' in facts.closedOutLabel) return `the label closed-out was not known before: ${facts.closedOutLabel.error}`;
  const onBranches = branches.map((branch, index) => `b${index}:pullRequests(headRefName:${JSON.stringify(branch)},first:20,states:OPEN){totalCount nodes{number headRefName isCrossRepository}}`).join(' ');
  let raw: { issue?: { state: string; labels: Page<{ name: string }> } | null; pushed?: RawRepository['pushed'] } & Record<string, Page<{ number: number; headRefName: string; isCrossRepository: boolean }> | null | undefined>;
  try {
    const { data, errors } = await ask(
      `query LastLook($owner:String!,$repo:String!,$number:Int!,$id:String!){rateLimit{cost remaining limit resetAt} repository(owner:$owner,name:$repo){issue(number:$number){state labels(first:100){totalCount nodes{name}}} ${onBranches} pushed:refs(refPrefix:"refs/heads/",query:$id,first:100){totalCount nodes{name target{oid}}}}}`,
      { owner: github.owner, repo: github.repo, number: github.number, id: issueId.toLowerCase() },
    );
    const repository = (data as { repository?: typeof raw | null }).repository;
    if (errors.length > 0 || !repository) return `GitHub did not answer for ${issueId}: ${errors[0]?.message ?? 'no reason given'}`;
    raw = repository;
  } catch (error) {
    return `GitHub did not answer for ${issueId}: ${(error instanceof Error ? error.message : String(error)).split('\n')[0]}`;
  }

  const { issue, pushed } = raw;
  if (!issue || issue.labels.nodes.length < issue.labels.totalCount || !pushed || pushed.nodes.length < pushed.totalCount) return `GitHub did not say all about ${issueId}`;
  if (facts.issue.value.closed && issue.state !== 'CLOSED') return `${issueId} was reopened`;
  // Someone holds the issue, or took it back to work, after the gate read its labels.
  const before = facts.issue.value.labels;
  const had = (name: string) => before.some((label) => label.name.toLowerCase() === name);
  const has = (name: string) => issue.labels.nodes.some((label) => label?.name.toLowerCase() === name);
  if (has('parked') && !had('parked')) return `${issueId} was parked`;
  if (had('verifying-on-main') && !has('verifying-on-main')) return `${issueId} lost the label verifying-on-main`;
  for (const [index, branch] of branches.entries()) {
    const page = raw[`b${index}`];
    if (!page || page.nodes.length < page.totalCount) return `GitHub did not say which pull requests of ${issueId} are open`;
    // One that was open from the start was judged by the gate and the holds. Only on the issue's own branch it ends every close-out.
    const read = facts.onBranch.get(branch);
    const judged = branch === `feature/${issueId.toLowerCase()}` || !read || 'error' in read ? [] : read.value.filter(({ state }) => state === 'OPEN').map(({ number }) => number);
    const open = page.nodes.find((pr) => pr?.isCrossRepository === false && !judged.includes(pr.number));
    if (open) return `pull request #${open.number} on ${open.headRefName} is open`;
  }
  const heads = new Map(facts.pushed.value.map(({ name, sha }) => [name, sha]));
  for (const row of pushed.nodes) {
    if (row && !branchNamesIssue(row.name, issueId)) continue;
    if (!row?.target) return `GitHub did not say the head of a branch of ${issueId}`;
    if (heads.get(row.name) !== row.target.oid) return `the pushed branch ${row.name} ${heads.has(row.name) ? 'got new commits' : 'appeared'}`;
  }
  return null;
}
