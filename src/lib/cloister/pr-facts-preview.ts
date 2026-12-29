/**
 * PAN-7396: an issue's PR for a patrol that looks every minute, from the local
 * GitHub state. It only picks candidates. Whoever acts on it (starts, stops,
 * messages, merges, closes) reads GitHub first, with `decisionRead`.
 *
 * What the local state cannot say (verdict markers, the UAT verdict, reviews)
 * is read from GitHub once per change of the PR (PAN-7420): a push, a comment or
 * a review moves its mark. Checks and mergeability do not; they are laid over
 * the kept answer from the local state. One question answers all PRs that changed.
 *
 * The answers survive a restart under the same mark. Decisions never read them.
 * The Deacon takes the looks of the dashboard server and asks GitHub only without them (PAN-7439).
 * A PR the local state does not list costs no read and is not known: never
 * merged, closed or missing.
 */
import { gitHubLocalState, type LocalPullRequest } from '../github-state/local-state.js';
import { knowsBranch, openOrOwn } from '../github-state/own-part.js';
import { saidApproved, verdictStands } from '../github-state/pr-events.js';
import type { KeptAnswers } from '../kept-answers.js';
import { gitLabReposInOrder, resolveProjectReposForIssue } from '../project-repos.js';
import { resolveGitHubPullRequestRepo } from '../tracker-utils.js';
import { adoptedHomePullRequest, reviewBranchFor } from '../workspace-manager/issue-members.js';
import { recordReadApprovalAtHead } from './approval-at-head.js';
import type { GitHubReviewsAtHead } from './forge-approval-at-head.js';
import { defaultOverdeckLogins } from './forge-identity.js';
import { readGitHubMemberReadyFacts, withStandingApproval } from './github-member-pr-facts.js';
import { checkFactsOf, emptyPrFacts, getPrFacts, gitHubPrFacts, readForgeApprovalAtHead, type PrFacts } from './pr-facts.js';
import { askPullRequests, PULL_REQUESTS_PER_QUERY, type PullRequestRef } from './pull-request-batch.js';
import { askOnceMore } from '../github-quota/second-try.js';
import { asWaitedFor } from '../network/network-call.js';

/** How long a failed read, or a mergeability GitHub has not told, stands before GitHub is asked again. */
export const PREVIEW_RETRY_MS = 5 * 60_000;

export type LocatedPr =
  | { kind: 'found'; repository: string; pr: LocalPullRequest }
  /** Not open, and not among the lately merged: it may have merged long ago, or never have existed. `closed`: one that closed lately. */
  | { kind: 'not-listed'; repository: string; closed?: LocalPullRequest }
  /** Nobody asked GitHub yet, or more than 1000 are open and not for its branch (PAN-7902). A pulse has been asked for. */
  | { kind: 'unknown'; repository: string };

const merged = (pr: LocalPullRequest): boolean => pr.state === 'merged';
const newest = (rows: LocalPullRequest[], at: (pr: LocalPullRequest) => string | null): LocalPullRequest | undefined =>
  [...rows].sort((a, b) => (Date.parse(at(b) ?? '') || 0) - (Date.parse(at(a) ?? '') || 0))[0];

/**
 * The PR that `resolveIssuePullRequestRef` would pick: an adopted one, else the
 * open one of the first branch that has one, else the last merged one.
 * Undefined when this process has no local state, or the issue no GitHub repository.
 */
export function locateIssuePr(issueId: string, preferBranch?: string): LocatedPr | undefined {
  const local = gitHubLocalState();
  const repo = local && resolveGitHubPullRequestRepo(issueId);
  if (!local || !repo) return undefined;
  const repository = `${repo.owner}/${repo.repo}`;
  const unknown = (): LocatedPr => {
    void local.refresh({ repository });
    return { kind: 'unknown', repository };
  };
  const open = openOrOwn(local, repository);
  const finished = local.finishedPullRequests(repository);
  if (!open) return unknown();
  /** Whether one that is not listed is not open. */
  const isComplete = finished !== null && knowsBranch(local, repository, reviewBranchFor(issueId));
  const adopted = adoptedHomePullRequest(issueId);
  if (adopted !== null) {
    const pr = [...open.value, ...finished?.value ?? []].find((row) => row.key.number === adopted);
    if (pr) return { kind: 'found', repository, pr };
    return isComplete ? { kind: 'not-listed', repository } : unknown();
  }
  const id = issueId.toLowerCase();
  const branches = [...new Set([...(preferBranch ? [preferBranch] : []), reviewBranchFor(issueId), `feature/${id}`, `strike/${id}`])];
  const on = (rows: LocalPullRequest[], branch: string) => rows.filter((pr) => !pr.fromFork && pr.headBranch === branch);
  for (const branch of branches) {
    const pr = newest(on(open.value, branch), (row) => row.updatedAt);
    if (pr) return { kind: 'found', repository, pr };
  }
  if (!finished) return unknown();
  const ended = branches.flatMap((branch) => on(finished.value, branch));
  const pr = newest(ended.filter(merged), (row) => row.mergedAt);
  if (pr) return { kind: 'found', repository, pr };
  if (!isComplete) return unknown();
  const closed = newest(ended, (row) => row.updatedAt);
  return { kind: 'not-listed', repository, ...(closed ? { closed } : {}) };
}

/** What the local state itself says of a PR. No verdict: `approved` is false because it was not read. */
export function localPrFacts(issueId: string, { repository, pr }: Extract<LocatedPr, { kind: 'found' }>): PrFacts {
  return {
    ...emptyPrFacts(issueId), forge: 'github', url: `https://github.com/${repository}/pull/${pr.key.number}`, number: pr.key.number,
    exists: true, open: pr.state === 'open', merged: merged(pr), closed: pr.state === 'closed', draft: pr.isDraft,
    headSha: pr.headSha, headBranch: pr.headBranch, mergeable: pr.mergeable, checks: 'pending', testChecks: 'pending',
  };
}

export const unknownPrFacts = (issueId: string): PrFacts => emptyPrFacts(issueId, 'the pull request is not known yet');


interface Saved { facts: PrFacts; reviews: GitHubReviewsAtHead }
interface Look {
  mark: string;
  /** 0: kept from before the start. */
  readAt: number;
  /** When it was asked for: a verdict that came while the answer was on its way may not be in it. */
  askedAt: number;
  facts: PrFacts;
  /** Null when the read failed. */
  reviews: GitHubReviewsAtHead | null;
  /** It failed, or GitHub had not caught up with what it had already told the local state. */
  unfinished: boolean;
  /** The limit for looks refused it: when it is due again, in place of `PREVIEW_RETRY_MS` (PAN-7668). */
  againAt?: number | undefined;
  /** Since when the local state does not know whether it can merge. */
  unmergeableSince?: number | undefined;
}

let kept: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;
const looks = new Map<string, Look>();
const MAX_LOOKS = 1_000;

/** The dashboard and the deacon each call this once, with a file of their own. */
export function keepPullRequestAnswers(next: typeof kept): void {
  kept = next;
}

export const keptPullRequestAnswers = (): typeof kept => kept;

const idOf = (repository: string, number: number): string => `${repository}#${number}`.toLowerCase();
/** Moves when GitHub has something new to tell about the PR, apart from its checks and whether it can merge. */
export const pullRequestMark = (pr: LocalPullRequest): string => JSON.stringify([pr.state, pr.isDraft, pr.headSha, pr.updatedAt, pr.reviewDecision ?? null]);
const UPDATED_AT = 3;

function lookOf(id: string, mark: string): Look | undefined {
  const known = looks.get(id);
  if (known) return known.mark === mark ? known : undefined;
  const saved = kept?.get(`look:${id}`, mark)?.value as Saved | undefined;
  if (!saved) return undefined;
  const look: Look = { ...saved, mark, readAt: 0, askedAt: 0, unfinished: false };
  looks.set(id, look);
  return look;
}

const provesApproval = ({ facts, reviews }: Look): boolean => facts.approvedAtHead === true
  || (reviews?.reviews?.some((review) => review.state === 'APPROVED' && review.commit?.oid === facts.headSha) ?? false);

/**
 * PAN-7575: a label, a new title or a comment without a verdict moves the time of a pull request and nothing that a look
 * brings. While events prove that this is all, the last look stands. It keeps its mark, so it is confirmed later.
 * PAN-7576: one without an approval does not stand once the checks are green. Then a lost approval is all that is missing.
 */
function standing(repository: string, pr: LocalPullRequest, look: Look | undefined): Look | undefined {
  if (!look || look.unfinished || (pr.checks === 'green' && !provesApproval(look))) return undefined;
  const [seen, now] = [JSON.parse(look.mark), JSON.parse(pullRequestMark(pr))] as [unknown[], unknown[]];
  seen[UPDATED_AT] = now[UPDATED_AT];
  return JSON.stringify(seen) === JSON.stringify(now) && verdictStands(repository, pr.key.number, pr.updatedAt, look.askedAt) ? look : undefined;
}

function needsRead(repository: string, pr: LocalPullRequest): boolean {
  const id = idOf(repository, pr.key.number);
  const look = lookOf(id, pullRequestMark(pr)) ?? standing(repository, pr, looks.get(id));
  if (!look) return true;
  const now = Date.now();
  if (look.unfinished) return now >= (look.againAt ?? look.readAt + PREVIEW_RETRY_MS);
  if (pr.state !== 'open' || pr.mergeable !== null) {
    look.unmergeableSince = undefined;
    return false;
  }
  look.unmergeableSince ??= now;
  return look.readAt <= look.unmergeableSince && now - look.unmergeableSince >= PREVIEW_RETRY_MS;
}

/** Overdeck's logins, read live with a pull request and kept for the looks after it. */
async function readLogins(): Promise<readonly string[]> {
  const logins = await defaultOverdeckLogins({ requireComplete: true });
  kept?.set('logins', 'logins', logins);
  return logins;
}

/** For a look at the reviews. A decision reads them live. */
export const lookLogins = async (): Promise<readonly string[]> => (kept?.get('logins', 'logins')?.value as readonly string[] | undefined) ?? readLogins();

/** What a look found. A failed read has no reviews, and its facts say why. */
type Seen = Pick<Look, 'facts' | 'reviews' | 'againAt'>;
/** The looks of the dashboard server: null for one that it does not know, and for all of them without an answer. */
type AskForLooks = (refs: readonly PullRequestRef[]) => Promise<ReadonlyArray<unknown> | null>;
let serverLooks: AskForLooks | null = null;

/** For the Deacon. */
export function setPullRequestLooks(ask: AskForLooks | null): void {
  serverLooks = ask;
}

const refused = new Map<string, PullRequestRef>();

async function lookAtRefusedAgain(): Promise<void> {
  const refs = [...refused.values()];
  refused.clear();
  await lookAtPullRequests(refs);
}

function failed(ref: PullRequestRef, error: Error): Seen {
  const againAt = askOnceMore('the looks at pull requests', error, lookAtRefusedAgain);
  if (againAt !== null) refused.set(idOf(ref.repository, ref.number), ref);
  return { facts: emptyPrFacts('', `GitHub PR lookup failed: ${error.message}`), reviews: null, ...(againAt === null ? {} : { againAt }) };
}

async function lookAtGitHub(refs: readonly PullRequestRef[]): Promise<Seen[]> {
  return Promise.all((await askPullRequests(refs)).map(async (answer, index) => (answer instanceof Error
    ? failed(refs[index]!, answer)
    : { facts: await gitHubPrFacts('', answer.view, { overdeckLogins: readLogins }), reviews: answer.reviews })));
}

/** One for each, in their order. */
async function findOut(refs: readonly PullRequestRef[]): Promise<Seen[]> {
  const seen: Array<Seen | null> = [];
  for (let from = 0; serverLooks && from < refs.length; from += PULL_REQUESTS_PER_QUERY) {
    const part = refs.slice(from, from + PULL_REQUESTS_PER_QUERY);
    seen.push(...(await serverLooks(part) ?? part.map(() => null)) as Array<Seen | null>);
  }
  const missing = refs.filter((_, index) => !seen[index]);
  const asked = missing.length > 0 ? await lookAtGitHub(missing) : [];
  return refs.map((_, index) => seen[index] ?? asked.shift()!);
}

function remember(repository: string, pr: LocalPullRequest, { facts, reviews, againAt }: Seen, askedAt: number): void {
  const id = idOf(repository, pr.key.number);
  const mark = pullRequestMark(pr);
  const unfinished = facts.error !== undefined || facts.headSha !== pr.headSha || facts.open !== (pr.state === 'open');
  looks.delete(id);
  const readAt = Date.now();
  // GitHub was just asked, so its word on the mergeability is newer than the local "not known".
  looks.set(id, { mark, readAt, askedAt, facts, reviews, unfinished, ...(unfinished ? { againAt } : {}), ...(pr.mergeable === null ? { unmergeableSince: readAt - 1 } : {}) });
  if (looks.size > MAX_LOOKS) looks.delete(looks.keys().next().value!);
  if (!unfinished && reviews) kept?.set(`look:${id}`, mark, { facts, reviews } satisfies Saved);
}

interface Wanted { repository: string; pr: LocalPullRequest }
const wanted = new Map<string, Wanted>();
const underWay = new Map<string, Promise<void>>();
let next: Promise<void> | null = null;

/**
 * The automatic merge schedules itself by a look at an approved pull request, so the limit does not refuse that one (PAN-7499).
 * Where no review is required GitHub calls none approved, and the event of the approval says it.
 */
const mergeMayWait = ({ repository, pr }: Wanted): boolean => pr.state === 'open'
  && (pr.reviewDecision === 'APPROVED' || (pr.reviewDecision !== 'CHANGES_REQUESTED' && saidApproved(repository, pr.key.number, pr.headSha)));

/** Those that are asked for, and with them the others somebody looks at whose answer is out of date as well. */
async function sendWanted(): Promise<void> {
  await Promise.resolve();
  const asked = new Map(wanted);
  wanted.clear();
  next = null;
  for (const repository of new Set([...asked.values()].map((entry) => entry.repository))) {
    const local = gitHubLocalState();
    for (const pr of (local && openOrOwn(local, repository))?.value ?? []) {
      const id = idOf(repository, pr.key.number);
      if (asked.size >= PULL_REQUESTS_PER_QUERY || pr.fromFork || !pr.checksRead || asked.has(id) || underWay.has(`${id} ${pullRequestMark(pr)}`)) continue;
      if (needsRead(repository, pr)) asked.set(id, { repository, pr });
    }
  }
  const all = [...asked.values()];
  const askedAt = Date.now();
  const ask = () => findOut(all.map(({ repository, pr }) => ({ repository, number: pr.key.number })));
  const done = (all.some(mergeMayWait) ? asWaitedFor(ask) : ask())
    .then((seen) => { for (const [index, { repository, pr }] of all.entries()) remember(repository, pr, seen[index]!, askedAt); });
  const keys = all.map(({ repository, pr }) => `${idOf(repository, pr.key.number)} ${pullRequestMark(pr)}`);
  for (const key of keys) underWay.set(key, done);
  try {
    await done;
  } finally {
    for (const key of keys) if (underWay.get(key) === done) underWay.delete(key);
  }
}

/** After a start the checks are not read yet. What was seen of them last is said then, not what the last request found. */
function noteChecks(id: string, look: Look, pr: LocalPullRequest): void {
  if (!pr.checksRead || look.facts.headSha !== pr.headSha) return;
  // With the advisory ones, as `gh pr view` lists them and a decision counts them.
  const checks = checkFactsOf([...pr.checkRows, ...pr.advisoryRows ?? []] as Parameters<typeof checkFactsOf>[0]);
  const waits = pr.statusUnknown === true && (checks.checks === 'green' || checks.checks === 'none');
  const facts = { ...look.facts, ...checks, ...(waits ? { checks: 'pending' as const, pendingChecks: 1 } : {}) };
  if (JSON.stringify(facts) === JSON.stringify(look.facts)) return;
  look.facts = facts;
  if (!look.unfinished && look.reviews) kept?.set(`look:${id}`, look.mark, { facts, reviews: look.reviews } satisfies Saved);
}

async function lookAt(repository: string, pr: LocalPullRequest): Promise<Look> {
  const id = idOf(repository, pr.key.number);
  if (needsRead(repository, pr)) {
    const running = underWay.get(`${id} ${pullRequestMark(pr)}`);
    if (!running) wanted.set(id, { repository, pr });
    await (running ?? (next ??= sendWanted()));
  }
  const look = looks.get(id)!;
  noteChecks(id, look, pr);
  return look;
}

/** For the Deacon, over the local door: what this process saw, or null for a pull request it does not know. */
export async function lookAtPullRequests(refs: readonly PullRequestRef[]): Promise<Array<Seen | null>> {
  return Promise.all(refs.map(async ({ repository, number }) => {
    const pr = gitHubLocalState()?.pullRequest(repository, number)?.value;
    if (!pr) return null;
    const { facts, reviews, againAt } = await lookAt(repository, pr);
    return { facts, reviews, ...(againAt === undefined ? {} : { againAt }) };
  }));
}

/** The kept answer, with its checks from `noteChecks`, and whether it can merge as the local state knows it now. */
function withLocalState(issueId: string, look: Look, pr: LocalPullRequest): PrFacts {
  const facts: PrFacts = { ...look.facts, issueId: issueId.toUpperCase() };
  if (!facts.exists || facts.headSha !== pr.headSha) return facts;
  if (facts.open) {
    // Null stands for "GitHub works it out" until it says so, or the read after that did.
    facts.mergeable = pr.mergeable ?? (look.unmergeableSince !== undefined && look.readAt <= look.unmergeableSince ? null : facts.mergeable);
    facts.mergeableState = facts.mergeable === null ? 'unknown' : facts.mergeable ? 'mergeable' : 'conflicting';
  }
  return facts;
}

async function lookedFacts(issueId: string, repository: string, pr: LocalPullRequest): Promise<PrFacts> {
  if (pr.state !== 'open') return localPrFacts(issueId, { kind: 'found', repository, pr });
  const facts = withLocalState(issueId, await lookAt(repository, pr), pr);
  if (!facts.error) recordReadApprovalAtHead(facts);
  return facts;
}

export function resetPrFactsPreviewForTests(): void {
  looks.clear();
  wanted.clear();
  underWay.clear();
  refused.clear();
  next = null;
  serverLooks = null;
}

/**
 * `getPrFacts` for a patrol. A PR known to have merged or closed costs no read. One that
 * is not known or not listed has `error` set, like a failed read: not closed,
 * not unmerged. So does an issue with GitLab code that has no open merge request.
 */
export async function previewPrFacts(issueId: string, options: { preferBranch?: string } = {}): Promise<PrFacts> {
  const located = locateIssuePr(issueId, options.preferBranch);
  if (!located) return options.preferBranch ? getPrFacts(issueId, {}, options) : getPrFacts(issueId);
  if (located.kind === 'found') return lookedFacts(issueId, located.repository, located.pr);
  if (located.kind === 'unknown') return unknownPrFacts(issueId);
  if (located.closed) return localPrFacts(issueId, { kind: 'found', repository: located.repository, pr: located.closed });
  if (!hasGitLabCode(issueId)) return unknownPrFacts(issueId);
  // The issue is on GitHub, its code on GitLab: only GitLab is asked. It is asked for open merge requests,
  // so without one the issue is not known: it may have merged (PAN-7434).
  const facts = await getPrFacts(issueId, { fetchGitHubPr: async () => ({ issueId, pr: null }) });
  return facts.exists || facts.error ? facts : unknownPrFacts(issueId);
}

/** The issue can be on GitHub and its code on GitLab: then no pull request on GitHub says nothing. */
export function hasGitLabCode(issueId: string): boolean {
  try {
    return gitLabReposInOrder(resolveProjectReposForIssue(issueId) ?? []).length > 0;
  } catch {
    return false;
  }
}

/** The reviews of a PR for a look. Rejects when they are not known. */
export async function lookedReviews(repository: string, number: number): Promise<GitHubReviewsAtHead> {
  const pr = gitHubLocalState()?.pullRequest(repository, number)?.value;
  if (!pr) throw new Error('the pull request is not known yet');
  const look = await lookAt(repository, pr);
  if (!look.reviews) throw new Error(look.facts.error ?? 'the reviews could not be read');
  return look.reviews;
}

/** `readGitHubMemberReadyFacts` for a look that repeats: one PR by its URL. */
export async function previewMemberReadyFacts(issueId: string, url: string): Promise<PrFacts> {
  const local = gitHubLocalState();
  const match = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
  if (!local || !match) return readGitHubMemberReadyFacts(issueId, url);
  const repository = match[1]!;
  const pr = local.pullRequest(repository, Number(match[2]))?.value;
  if (!pr) {
    void local.refresh({ repository });
    return unknownPrFacts(issueId);
  }
  return withStandingApproval(await lookedFacts(issueId, repository, pr), (facts) => readForgeApprovalAtHead(facts, lookedReviews, lookLogins));
}

/** Whether the issue has an open PR. One that `locateIssuePr` does not list is not open. Null: not known. */
export async function hasOpenPullRequest(issueId: string): Promise<boolean | null> {
  const located = locateIssuePr(issueId);
  if (located) return located.kind === 'unknown' ? null : located.kind === 'found' && located.pr.state === 'open';
  const facts = await getPrFacts(issueId);
  return facts.open || (facts.error && !facts.verdictUnknown ? null : false);
}
