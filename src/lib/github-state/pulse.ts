/**
 * PAN-7396: the pulse. One GraphQL request asks what changed in up to 30 tracked
 * repositories, with one alias for each. `pulse-plan.ts` says which (PAN-7683).
 *
 * It never asks for check rows: GitHub answered 504 when a listing did that for
 * many PRs (PAN-5042). The rolled-up check state is only a sign that a commit's checks may have changed. It
 * includes advisory checks, so nothing shows it as a PR's checks or judges by it.
 *
 * GitHub charges one point per 100 "requests", counted from the page sizes
 * asked for: three connections per repository, and one more for each open PR
 * asked for (`reviewRequests`). The rollup is read through `headRef.target`,
 * which is no connection; `commits(last: 1)` would double the price.
 *
 * PAN-7683: a quiet repository gets a short question: its newest pull request and the count of the open ones, not
 * their lists. `pulse-marks.ts` says what the answer proves.
 *
 * PAN-8314: only the finished ones are asked for their body, for the lines that name their ticket. A body is no
 * connection, so it costs nothing, but the open list is long and repeats.
 *
 * PAN-7902: of a repository with more than 1000 open pull requests only the own part is asked for (`own-part.ts`): by
 * number, by branch, and those that the signed-in account opened. `headRefName` also finds pull requests from forks.
 */
import { aboutRequest } from '../github-quota/about.js';
import { referenceLinesOf } from '../issue-pr-reference.js';
import type { PrFacts } from './types.js';
import { pulseAskers } from './pulse-askers.js';

export type Rollup = 'success' | 'failure' | 'pending' | 'none';

export type PulseGraphql = (query: string, signal?: AbortSignal) => Promise<{ data: unknown; errors: unknown }>;

/** Open PRs asked for in a repository not asked before. A repository with more is completed by a REST listing. */
export const MAX_OPEN_PAGE = 30;
/** Room for PRs opened since the last answer. */
export const OPEN_PAGE_SPARE = 5;
export const FIRST_FINISHED_PAGE = 30;
export const FINISHED_PAGE = 5;
/** Pull requests asked for on one branch, and of the signed-in account. */
const BRANCH_PAGE = 5;
const OWN_PAGE = 50;

export interface PulseTarget {
  /** `owner/name`. */
  repository: string;
  openPage: number;
  finishedPage: number;
  /** PRs to ask for by number, because they may not be on the page of open ones. */
  numbers: readonly number[];
  /** The branch whose CI is tracked, when it is not the default branch. */
  ciBranch?: string | undefined;
  /** Only whether anything happened to its pull requests, without a list of them. */
  short?: boolean;
  /** Only the own part, without a list of the open ones: `numbers`, these branches, and those of the account. */
  own?: { branches: readonly string[] };
}

export interface NewestPullRequest { number: number; updatedAt: string }

export interface PulsePullRequest {
  facts: PrFacts;
  /** Of the PR's head commit; undefined when GitHub did not say. */
  rollup: Rollup | undefined;
}

export interface PulseBranch {
  name: string;
  sha: string;
  rollup: Rollup | undefined;
  /** `committedDate` of that commit. Undefined when GitHub did not say. */
  committedAt?: string;
}

/** Every part is undefined when GitHub did not say, which is never "none". */
export interface PulseAnswer {
  /** `owner/name` as it is called now, also when it was asked for under an older name (PAN-7743). */
  nameOnGitHub?: string;
  /** PAN-8099: whether the `gh` user can push to it. */
  canPush?: boolean;
  open?: { total: number; prs: PulsePullRequest[] };
  finished?: PulsePullRequest[];
  /** The one that changed last, open or finished; null without any. Only a short question asks for it. */
  newest?: NewestPullRequest | null;
  /** Also only of a short question. */
  openCount?: number;
  /** Of the own part: the rows found by the account or on a branch, those of forks on a branch left out, and the branches of which every own one is known. */
  own?: { prs: PulsePullRequest[]; branches: readonly string[] };
  /** How many are open, when only the own part was asked for. */
  openTotal?: number;
  /** PRs asked for by number. */
  asked: PulsePullRequest[];
  /** Null for a repository without issues. */
  issuesChangedAt?: string | null;
  /** Null for an empty repository. */
  defaultBranch?: PulseBranch | null;
  /** The id of the folder `.github/workflows` on the default branch; null without one. */
  workflows?: string | null;
  ciBranch?: PulseBranch | null;
}

export type PulseResult = { ok: true; answer: PulseAnswer } | { ok: false; reason: string };

const NEWEST = 'orderBy:{field:UPDATED_AT,direction:DESC}';
const FRAGMENTS = `
fragment C on Commit{oid statusCheckRollup{state}}
fragment B on Ref{name target{...C ...on Commit{committedDate}}}
fragment R on Repository{nameWithOwner viewerPermission issues(first:1,${NEWEST}){nodes{updatedAt}} branch:defaultBranchRef{...B} workflows:object(expression:"HEAD:.github/workflows"){oid}}`;
/** GitHub refuses a question that names a fragment and does not use it. */
const LIST_FRAGMENTS = `
fragment P on PullRequest{number state title isDraft updatedAt mergedAt closedAt headRefName headRefOid baseRefName isCrossRepository author{__typename login} mergeCommit{oid}}
fragment H on PullRequest{...P mergeable reviewDecision reviewRequests(first:1){totalCount} headRef{target{...C}}}`;

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;

export function isRepositoryName(repository: string): boolean {
  return REPOSITORY.test(repository);
}

export function pulseQuery(targets: readonly PulseTarget[]): string {
  const aliases = targets.map(({ repository, openPage, finishedPage, numbers, ciBranch, short, own }, index) => {
    const [owner, name] = repository.split('/');
    const start = `r${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){...R`;
    if (short) return `${start} newest:pullRequests(first:1,${NEWEST}){nodes{number updatedAt}} open:pullRequests(states:OPEN){totalCount}}`;
    return start
      + (own ? ' open:pullRequests(states:OPEN){totalCount}' : ` open:pullRequests(states:OPEN,first:${openPage},${NEWEST}){totalCount nodes{...H}}`)
      + ` finished:pullRequests(states:[MERGED,CLOSED],first:${finishedPage},${NEWEST}){nodes{...P body}}`
      + numbers.map((number) => ` p${number}:pullRequest(number:${number}){...H}`).join('')
      + (own?.branches ?? []).map((branch, at) => ` h${at}:pullRequests(states:OPEN,headRefName:${JSON.stringify(branch)},first:${BRANCH_PAGE},${NEWEST}){nodes{...H}}`).join('')
      + `${ciBranch === undefined ? '' : ` ci:ref(qualifiedName:${JSON.stringify(`refs/heads/${ciBranch}`)}){...B}`}}`
      + (own ? `\nm${index}:search(query:${JSON.stringify(`repo:${repository} is:pr is:open author:@me`)},type:ISSUE,first:${OWN_PAGE}){nodes{...H}}` : '');
  });
  return `query Pulse{rateLimit{cost remaining resetAt limit}\n${aliases.join('\n')}}${FRAGMENTS}${targets.some(({ short }) => !short) ? LIST_FRAGMENTS : ''}`;
}

/** GitHub's price of `pulseQuery`, in points of the 5,000 per hour. */
export function estimatedPulseCost(targets: readonly PulseTarget[]): number {
  const requests = targets.reduce((sum, target) => sum + 3 + (target.short ? 0 : target.openPage + target.numbers.length)
    + (target.own ? 1 + OWN_PAGE + (1 + BRANCH_PAGE) * target.own.branches.length : 0), 0);
  return Math.max(1, Math.round(requests / 100));
}

interface RawCommit { oid?: string; committedDate?: string; statusCheckRollup?: { state?: string } | null }
interface RawRef { name?: string; target?: RawCommit | null }
interface RawPullRequest {
  number: number;
  state: string;
  title: string;
  body?: string | null;
  isDraft: boolean;
  updatedAt: string;
  mergedAt: string | null;
  closedAt: string | null;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository: boolean;
  author: { __typename?: string; login: string } | null;
  mergeCommit: { oid: string } | null;
  mergeable?: string;
  reviewDecision?: string | null;
  reviewRequests?: { totalCount: number } | null;
  headRef?: RawRef | null;
}
interface RawRepository {
  issues?: { nodes?: Array<{ updatedAt?: string } | null> | null } | null;
  branch?: RawRef | null;
  nameWithOwner?: string;
  viewerPermission?: string | null;
  workflows?: { oid?: string } | null;
  ci?: RawRef | null;
  newest?: { nodes?: Array<NewestPullRequest | null> | null } | null;
  open?: { totalCount?: number; nodes?: Array<RawPullRequest | null> | null } | null;
  finished?: { nodes?: Array<RawPullRequest | null> | null } | null;
  [alias: `p${number}`]: RawPullRequest | null | undefined;
  [alias: `h${number}`]: RawPullRequests | null | undefined;
}
interface RawPullRequests { nodes?: Array<RawPullRequest | null> | null }

type Failed = (...path: Array<string | number>) => boolean;

function rollupOf(commit: RawCommit, failed: boolean): Rollup | undefined {
  if (failed || commit.statusCheckRollup === undefined) return undefined;
  switch (commit.statusCheckRollup?.state) {
    case 'SUCCESS': return 'success';
    case 'FAILURE': case 'ERROR': return 'failure';
    case undefined: return 'none';
    default: return 'pending';
  }
}

function pullRequestOf(row: RawPullRequest, failed: boolean): PulsePullRequest {
  const { mergeable, author, headRef } = row;
  // REST and the webhooks name an app's account `<slug>[bot]`; one PR must not have two authors.
  const login = author ? `${author.login}${author.__typename === 'Bot' && !author.login.endsWith('[bot]') ? '[bot]' : ''}` : null;
  const head = headRef?.target;
  return {
    facts: {
      number: row.number,
      state: row.state === 'OPEN' ? 'open' : row.state === 'MERGED' ? 'merged' : 'closed',
      title: row.title, isDraft: row.isDraft, updatedAt: row.updatedAt, mergedAt: row.mergedAt, closedAt: row.closedAt,
      headBranch: row.headRefName, headSha: row.headRefOid, baseBranch: row.baseRefName, fromFork: row.isCrossRepository, author: login,
      ...(typeof row.body === 'string' ? { referenceLines: referenceLinesOf(row.body) } : {}),
      ...(row.state === 'MERGED' ? { mergeCommitSha: row.mergeCommit?.oid ?? null } : {}),
      ...(row.state === 'OPEN' && mergeable !== undefined && !failed ? { mergeable: mergeable === 'MERGEABLE' ? true : mergeable === 'CONFLICTING' ? false : null } : {}),
      ...(row.reviewDecision !== undefined && !failed ? { reviewDecision: row.reviewDecision } : {}),
      ...(row.reviewRequests ? { reviewRequested: row.reviewRequests.totalCount > 0 } : {}),
    },
    // Right after a push the branch may already be ahead of the PR.
    rollup: head && head.oid === row.headRefOid ? rollupOf(head, failed) : undefined,
  };
}

function branchOf(ref: RawRef | null, failed: boolean): PulseBranch | null | undefined {
  if (failed && !ref?.target?.oid) return undefined;
  if (!ref?.name || !ref.target?.oid) return null;
  const { oid, committedDate } = ref.target;
  return { name: ref.name, sha: oid, rollup: rollupOf(ref.target, failed), ...(committedDate ? { committedAt: committedDate } : {}) };
}

/** Of GitHub's `viewerPermission`. Undefined when GitHub did not say, or said one that is not known here. */
function canPushOf(permission: string | null | undefined): boolean | undefined {
  switch (permission) {
    case 'ADMIN': case 'MAINTAIN': case 'WRITE': return true;
    case 'TRIAGE': case 'READ': return false;
    default: return undefined;
  }
}

/** Undefined for a part that GitHub left out. */
function shortPartsOf({ newest, open }: RawRepository, failed: Failed): Pick<PulseAnswer, 'newest' | 'openCount'> {
  const [first] = newest?.nodes ?? [];
  const isSaid = Boolean(first?.updatedAt) || newest?.nodes?.length === 0;
  return {
    ...(isSaid && !failed('newest') ? { newest: first ? { number: first.number, updatedAt: first.updatedAt } : null } : {}),
    ...(typeof open?.totalCount === 'number' && !failed('open') ? { openCount: open.totalCount } : {}),
  };
}

/** Undefined when a part of it has an error or is missing. `mine` is what the search found. */
function ownOf(raw: RawRepository, mine: RawPullRequests | null | undefined, branches: readonly string[]): PulseAnswer['own'] {
  const found = branches.map((_, at) => raw[`h${at}`]?.nodes);
  if (!mine?.nodes || found.some((nodes) => !nodes)) return undefined;
  const rows = (nodes: ReadonlyArray<RawPullRequest | null>) => nodes.flatMap((row) => (row?.number ? [pullRequestOf(row, false)] : []));
  const onBranch = found.map((nodes) => rows(nodes!));
  const prs = [...rows(mine.nodes), ...onBranch.flat().filter(({ facts }) => !facts.fromFork)];
  return {
    prs: [...new Map(prs.map((pr) => [pr.facts.number, pr])).values()],
    // Behind a full page of forks there may be one of the repository itself.
    branches: branches.filter((_, at) => onBranch[at]!.length < BRANCH_PAGE || onBranch[at]!.some(({ facts }) => !facts.fromFork)),
  };
}

function answerOf(raw: RawRepository, target: PulseTarget, failed: Failed, own: PulseAnswer['own']): PulseAnswer {
  const rows = (nodes: Array<RawPullRequest | null> | null | undefined, part: string): PulsePullRequest[] => (
    (nodes ?? []).flatMap((row, index) => (row ? [pullRequestOf(row, failed(part, 'nodes', index))] : []))
  );
  const defaultBranch = raw.branch === undefined ? undefined : branchOf(raw.branch, failed('branch'));
  const ciBranch = raw.ci === undefined ? undefined : branchOf(raw.ci, failed('ci'));
  const canPush = canPushOf(raw.viewerPermission);
  return {
    ...(target.short ? shortPartsOf(raw, failed) : {}),
    ...(raw.open?.nodes && raw.open.totalCount !== undefined ? { open: { total: raw.open.totalCount, prs: rows(raw.open.nodes, 'open') } } : {}),
    ...(raw.finished?.nodes ? { finished: rows(raw.finished.nodes, 'finished') } : {}),
    ...(own ? { own } : {}),
    ...(target.own && typeof raw.open?.totalCount === 'number' && !failed('open') ? { openTotal: raw.open.totalCount } : {}),
    asked: target.numbers.flatMap((number) => {
      const row = raw[`p${number}`];
      return row ? [pullRequestOf(row, failed(`p${number}`))] : [];
    }),
    ...(raw.issues?.nodes && !failed('issues') ? { issuesChangedAt: raw.issues.nodes[0]?.updatedAt ?? null } : {}),
    ...(raw.nameWithOwner ? { nameOnGitHub: raw.nameWithOwner } : {}),
    ...(canPush === undefined ? {} : { canPush }),
    ...(defaultBranch === undefined ? {} : { defaultBranch }),
    ...(raw.workflows === undefined || failed('workflows') ? {} : { workflows: raw.workflows?.oid ?? null }),
    ...(ciBranch === undefined ? {} : { ciBranch }),
  };
}

interface GraphqlError { path?: unknown; message?: unknown; type?: unknown }

/** GitHub says it with HTTP 200, and with nulls in the place of what it left out (PAN-7683). */
const CUT_SHORT = /resource limits for this query exceeded/i;

/** One request for `targets`. Throws when GitHub gave no answer at all, or cut it short; one unreadable repository fails alone. */
export async function askPulse(targets: readonly PulseTarget[], graphql: PulseGraphql, signal?: AbortSignal): Promise<PulseResult[]> {
  const askers = pulseAskers(targets.map(({ repository }) => repository));
  const { data, errors } = await aboutRequest('pulse for', askers.names, () => graphql(pulseQuery(targets), signal), askers.sent);
  const list = (Array.isArray(errors) ? errors : []) as GraphqlError[];
  const messageOf = (error: GraphqlError | undefined): string | undefined => (typeof error?.message === 'string' ? error.message : undefined);
  if (data === null || typeof data !== 'object') throw new Error(`the pulse got no data: ${messageOf(list[0]) ?? 'no reason given'}`);
  const cutShort = list.map(messageOf).find((message) => message !== undefined && CUT_SHORT.test(message));
  if (cutShort !== undefined) throw new Error(`the pulse was too large: ${cutShort}`);
  const paths = list.map((error) => (Array.isArray(error.path) ? error.path as Array<string | number> : []));
  /** A number that GitHub does not know is an answer; any other error in the own part leaves it open what is missing. */
  const failsOwnPart = (index: number): boolean => paths.some(([root, part], at) => root === `m${index}`
    || (root === `r${index}` && (/^h\d+$/.test(String(part)) || (/^p\d+$/.test(String(part)) && list[at]!.type !== 'NOT_FOUND'))));
  return targets.map((target, index) => {
    const alias = `r${index}`;
    const raw = (data as Record<string, RawRepository | null | undefined>)[alias];
    if (!raw) {
      return { ok: false, reason: messageOf(list[paths.findIndex((path) => path[0] === alias)]) ?? 'GitHub did not answer for this repository' };
    }
    const failed: Failed = (...wanted) => paths.some((path) => path[0] === alias && wanted.every((part, at) => path[at + 1] === part));
    const own = target.own && !failsOwnPart(index) ? ownOf(raw, (data as Record<string, RawPullRequests | null | undefined>)[`m${index}`], target.own.branches) : undefined;
    return { ok: true, answer: answerOf(raw, target, failed, own) };
  });
}
