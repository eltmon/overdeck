/**
 * The GitHub reviews read that proves (or fails to prove) a trusted standing
 * approval of a PR's exact head commit (PAN-6694, extracted from `pr-facts.ts`
 * verbatim). Nothing here writes anything anywhere.
 */

import { runGh } from '../github-quota/run-gh.js';
import {
  NO_TRUSTED_AUTHORS,
  defaultOverdeckLogins,
  defaultReadAuthorKinds,
  isOverdeckIdentity,
  normalizeLogin,
  trustedAuthorsFrom,
  withAuthorKinds,
  type ForgeAuthor,
  type ReadAuthorKinds,
  type TrustedAuthors,
} from './forge-identity.js';
import { readReviewDatabaseIds, verdictOutranks } from './review-order.js';

function normalize(value: string | null | undefined): string {
  return (value ?? '').toUpperCase();
}

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** The subset of `PrFacts` a standing-approval read needs. */
export interface ApprovalReadTarget {
  forge: 'github' | 'gitlab' | null;
  url: string | null;
  number: number | null;
  headSha: string | null;
}

/**
 * One GitHub review as `gh pr view --json reviews` reports it, with the
 * author's account type (`__typename`) added where the trust rule needs it.
 */
export interface GitHubReviewRecord {
  /** The review's GraphQL node id, by which its author's type is read. */
  id?: string | null;
  /** PAN-4702: the numeric review id, its posting order (`review-order.ts`). */
  databaseId?: number | null;
  state?: string;
  submittedAt?: string | null;
  authorAssociation?: string | null;
  author?: ForgeAuthor | null;
  commit?: { oid?: string } | null;
}

/** A PR's head and its reviews, each with the commit it judged, from one read. */
export interface GitHubReviewsAtHead {
  headRefOid?: string | null;
  reviews?: ReadonlyArray<GitHubReviewRecord> | null;
}

export type ReadGitHubReviews = (repo: string, number: number) => Promise<GitHubReviewsAtHead>;

/** Review states that are a verdict; `COMMENTED` and `PENDING` do not replace one. */
const VERDICT_REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

/** A verdict review trusted only if its author is one of Overdeck's identities. */
function reviewNeedsIdentity(review: GitHubReviewRecord): boolean {
  return VERDICT_REVIEW_STATES.has(normalize(review.state))
    && !TRUSTED_ASSOCIATIONS.has(normalize(review.authorAssociation));
}

export async function defaultReadGitHubReviews(
  repo: string,
  number: number,
  readAuthorKinds: ReadAuthorKinds = defaultReadAuthorKinds,
): Promise<GitHubReviewsAtHead> {
  const { stdout } = await runGh(
    [
      'pr', 'view', String(number), '--repo', repo, '--json', 'headRefOid,reviews',
      '--jq',
      '{headRefOid, reviews: [.reviews[] | {id, state, submittedAt, authorAssociation, author: {login: .author.login}, commit: {oid: .commit.oid}}]}',
    ],
    { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 },
  );
  const read = JSON.parse(stdout) as GitHubReviewsAtHead;
  const ids = await readReviewDatabaseIds(repo, number);
  const reviews = (read.reviews ?? []).map((review) => ({ ...review, databaseId: review.id ? ids.get(review.id) ?? null : null }));
  // #4066 review (R3-2): the review agent's verdicts are the App bot's
  // reviews (`CONTRIBUTOR`), trusted only as a typed `Bot`.
  return { ...read, reviews: await withAuthorKinds(reviews, reviewNeedsIdentity, readAuthorKinds) };
}

/**
 * Whether a review may count toward a merge: the same rule verdict markers
 * follow (`isTrustedComment`). The repository is public, so any GitHub account
 * can submit an APPROVED review; only `OWNER` / `MEMBER` / `COLLABORATOR` or
 * the identity Overdeck posts as counts.
 */
function isTrustedReview(review: GitHubReviewRecord, trusted: TrustedAuthors): boolean {
  if (TRUSTED_ASSOCIATIONS.has(normalize(review.authorAssociation))) return true;
  return isOverdeckIdentity(review.author, trusted);
}

/**
 * #4066 review: each trusted author's latest verdict review, by login. A
 * later `CHANGES_REQUESTED` or a dismissal replaces an earlier approval, the
 * way GitHub itself reads a reviewer's standing verdict; a `COMMENTED` review
 * does not. A review with no author login cannot be attributed, so it is
 * ignored. PAN-4702: "later" is posting order, ranked by `verdictOutranks`.
 */
function latestTrustedVerdicts(
  reviews: ReadonlyArray<GitHubReviewRecord>,
  trusted: TrustedAuthors,
  head: string,
): GitHubReviewRecord[] {
  const latest = new Map<string, { review: GitHubReviewRecord; index: number }>();
  reviews.forEach((review, index) => {
    if (!VERDICT_REVIEW_STATES.has(normalize(review.state))) return;
    const login = review.author?.login;
    if (!login || !isTrustedReview(review, trusted)) return;
    // A person and a bot may share a login; each is its own reviewer.
    const key = `${review.author?.__typename ?? ''}:${normalizeLogin(login)}`;
    const current = latest.get(key);
    if (!current || verdictOutranks({ review, index }, current, head)) latest.set(key, { review, index });
  });
  return [...latest.values()].map((entry) => entry.review);
}

/**
 * #3853: whether a GitHub review approved the exact head commit, by the
 * review's `commit.oid` (`latestReviews` reports that oid empty; `reviews`
 * does not). The verdict guard asks it for an agent's rejection, and the
 * merge gate asks it through `withForgeApprovalAtHead` (`pr-facts.ts`).
 *
 * #4066 review: only a trusted author's review counts (the marker rule), and
 * only each author's latest verdict: an author whose newest review is
 * `CHANGES_REQUESTED` or dismissed has withdrawn the approval. Any trusted
 * author's standing `CHANGES_REQUESTED` leaves the head unapproved.
 *
 * The head is re-read in the same call: a push between the PR read and this
 * one leaves the approval unproven rather than proven against a stale head.
 *
 * `true` is proof. `false` means the reviews were read and none approved the
 * head, an empty list included. `undefined` means it could not be told: not
 * GitHub, no head, the head moved, or the read failed. Only `true` lets the
 * guard refuse.
 */
export async function forgeApprovalAtHead(
  facts: ApprovalReadTarget,
  readReviews: ReadGitHubReviews = defaultReadGitHubReviews,
  overdeckLogins: () => Promise<readonly string[]> = defaultOverdeckLogins,
): Promise<boolean | undefined> {
  if (facts.forge !== 'github' || !facts.headSha || !facts.number) return undefined;
  const repo = facts.url?.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/);
  if (!repo) return undefined;
  const head = facts.headSha.toLowerCase();
  try {
    const read = await readReviews(`${repo[1]}/${repo[2]}`, facts.number);
    if (read.headRefOid?.toLowerCase() !== head) return undefined;
    const reviews = read.reviews ?? [];
    // Overdeck's own logins are resolved only when some review's author is
    // not trusted by association alone.
    let trusted: TrustedAuthors = NO_TRUSTED_AUTHORS;
    if (reviews.some(reviewNeedsIdentity)) {
      try {
        trusted = trustedAuthorsFrom(await overdeckLogins());
      } catch {
        trusted = NO_TRUSTED_AUTHORS;
      }
    }
    const standing = latestTrustedVerdicts(reviews, trusted, head);
    if (standing.some((review) => normalize(review.state) === 'CHANGES_REQUESTED')) return false;
    return standing.some((review) => (
      normalize(review.state) === 'APPROVED' && review.commit?.oid?.toLowerCase() === head
    ));
  } catch {
    return undefined;
  }
}
