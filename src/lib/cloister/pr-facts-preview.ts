/**
 * PAN-7396: an issue's PR for a patrol that looks every minute, from the local
 * GitHub state. It only picks candidates. Whoever acts on it (starts, stops,
 * messages, merges, closes) reads GitHub first, with `decisionRead`.
 *
 * What the local state cannot say (verdict markers, the UAT verdict) is read
 * from GitHub once per change of the PR: a comment, a review, a push and a
 * check all change what `fingerprintOf` compares.
 */
import { gitHubLocalState, type LocalPullRequest } from '../github-state/local-state.js';
import { resolveGitHubPullRequestRepo } from '../tracker-utils.js';
import { adoptedHomePullRequest, reviewBranchFor } from '../workspace-manager/issue-members.js';
import { emptyPrFacts, getPrFacts, type PrFacts } from './pr-facts.js';
import { readGitHubMemberReadyFacts } from './github-member-pr-facts.js';

/** How long a failed read stands before GitHub is asked the same again. */
export const PREVIEW_RETRY_MS = 5 * 60_000;

export type LocatedPr =
  | { kind: 'found'; repository: string; pr: LocalPullRequest }
  /** Not open, and not among the lately merged: it may have merged long ago, or never have existed. */
  | { kind: 'not-listed'; repository: string }
  /** Nobody asked GitHub yet. A pulse has been asked for. */
  | { kind: 'unknown'; repository: string };

export type KnownPr = Exclude<LocatedPr, { kind: 'unknown' }>;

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
  const open = local.openPullRequests(repository);
  const finished = local.finishedPullRequests(repository);
  if (!open) return unknown();
  const adopted = adoptedHomePullRequest(issueId);
  if (adopted !== null) {
    const pr = [...open.value, ...finished?.value ?? []].find((row) => row.key.number === adopted);
    if (pr) return { kind: 'found', repository, pr };
    return finished ? { kind: 'not-listed', repository } : unknown();
  }
  const id = issueId.toLowerCase();
  const branches = [...new Set([...(preferBranch ? [preferBranch] : []), reviewBranchFor(issueId), `feature/${id}`, `strike/${id}`])];
  const on = (rows: LocalPullRequest[], branch: string) => rows.filter((pr) => !pr.fromFork && pr.headBranch === branch);
  for (const branch of branches) {
    const pr = newest(on(open.value, branch), (row) => row.updatedAt);
    if (pr) return { kind: 'found', repository, pr };
  }
  if (!finished) return unknown();
  const pr = newest(branches.flatMap((branch) => on(finished.value, branch)).filter(merged), (row) => row.mergedAt);
  return pr ? { kind: 'found', repository, pr } : { kind: 'not-listed', repository };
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

function fingerprintOf(located: KnownPr): string {
  if (located.kind === 'not-listed') return `${located.repository}|not-listed`;
  const { pr } = located;
  return JSON.stringify([
    located.repository, pr.key.number, pr.state, pr.isDraft, pr.headSha, pr.updatedAt, pr.mergeable, pr.reviewDecision ?? null,
    pr.checksRead, pr.checkRows.map((row) => [row.name, row.context, row.status, row.conclusion, row.state]),
  ]);
}

/** One answer per issue, asked again only when its PR changed. */
export interface PerPrChange<T> {
  get: (issueId: string, located: KnownPr, read: () => Promise<T>) => Promise<T>;
  clear: () => void;
}

export function perPrChange<T>(failed: (answer: T, located: KnownPr) => boolean, maxEntries = 1_000): PerPrChange<T> {
  const answers = new Map<string, { of: string; at: number; answer: Promise<T>; failed: boolean }>();
  return {
    get: (issueId, located, read) => {
      const key = issueId.toUpperCase();
      const of = fingerprintOf(located);
      const known = answers.get(key);
      if (known?.of === of && !(known.failed && Date.now() - known.at >= PREVIEW_RETRY_MS)) return known.answer;
      const entry = { of, at: Date.now(), failed: false, answer: read() };
      const note = (is: boolean) => { entry.failed = is; };
      entry.answer.then((answer) => note(failed(answer, located)), () => note(true));
      answers.delete(key);
      answers.set(key, entry);
      if (answers.size > maxEntries) answers.delete(answers.keys().next().value!);
      return entry.answer;
    },
    clear: () => answers.clear(),
  };
}

/** The answer failed, or GitHub gave it before it caught up with what it had already told the local state. */
function unfinished(answer: PrFacts, located: KnownPr): boolean {
  if (answer.error !== undefined) return true;
  if (located.kind !== 'found') return false;
  if (!answer.exists) return true;
  if (!answer.open) return false;
  const { pr } = located;
  return answer.headSha !== pr.headSha || (answer.mergeable === null && pr.mergeable !== null)
    || (answer.checks === 'pending' && pr.checksRead && pr.checks !== 'pending');
}

const facts = perPrChange<PrFacts>(unfinished);
const strikeFacts = perPrChange<PrFacts>(unfinished);
const memberFacts = perPrChange<PrFacts>(unfinished);

export function resetPrFactsPreviewForTests(): void {
  facts.clear();
  strikeFacts.clear();
  memberFacts.clear();
}

/**
 * `getPrFacts` for a patrol. A PR known to have merged costs no read. An
 * unknown one has `error` set, like a failed read: not closed, not unmerged.
 */
export async function previewPrFacts(issueId: string, options: { preferBranch?: string } = {}): Promise<PrFacts> {
  const located = locateIssuePr(issueId, options.preferBranch);
  if (!located) return options.preferBranch ? getPrFacts(issueId, {}, options) : getPrFacts(issueId);
  if (located.kind === 'unknown') return unknownPrFacts(issueId);
  if (located.kind === 'found' && merged(located.pr)) return localPrFacts(issueId, located);
  const remembered = options.preferBranch?.startsWith('strike/') ? strikeFacts : facts;
  return remembered.get(issueId, located, () => getPrFacts(issueId, {}, { ...options, fresh: true }));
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
  const located: KnownPr = { kind: 'found', repository, pr };
  if (merged(pr)) return localPrFacts(issueId, located);
  return memberFacts.get(`${issueId}|${repository}#${pr.key.number}`, located, () => readGitHubMemberReadyFacts(issueId, url));
}
