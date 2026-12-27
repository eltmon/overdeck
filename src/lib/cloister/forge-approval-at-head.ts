/**
 * The GitHub reviews read that proves (or fails to prove) a trusted standing
 * approval of a PR's exact head commit (PAN-6694, extracted from `pr-facts.ts`
 * verbatim). Nothing here writes anything anywhere.
 */

import { printLines, take } from '../github-quota/gh-pick.js';
import { runGh } from '../github-quota/run-gh.js';
import {
  NO_TRUSTED_AUTHORS,
  OverdeckLoginsIncompleteError,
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

/** Without the texts of the reviews. */
function headAndReviews(json: unknown): string {
  const { headRefOid, reviews } = json as { headRefOid: string; reviews: Array<{ author: { login: string }; commit: { oid: string } }> };
  return printLines([{
    headRefOid,
    reviews: reviews.map((review) => {
      const { id, state, submittedAt, authorAssociation } = take(review, 'id', 'state', 'submittedAt', 'authorAssociation');
      return { author: { login: review.author.login }, authorAssociation, commit: { oid: review.commit.oid }, id, state, submittedAt };
    }),
  }]);
}

export async function defaultReadGitHubReviews(
  repo: string,
  number: number,
  readAuthorKinds: ReadAuthorKinds = defaultReadAuthorKinds,
): Promise<GitHubReviewsAtHead> {
  const { stdout } = await runGh(
    ['pr', 'view', String(number), '--repo', repo, '--json', 'headRefOid,reviews'],
    { fallbackCaller: 'pr-facts', timeout: 30_000, maxBuffer: 8 * 1024 * 1024, pick: headAndReviews },
  );
  const read = JSON.parse(stdout) as GitHubReviewsAtHead;
  const ids = await readReviewDatabaseIds(repo, number);
  const reviews = (read.reviews ?? []).map((review) => ({ ...review, databaseId: review.id ? ids.get(review.id) ?? null : null }));
  // #4066 review (R3-2): the review agent's verdicts are the App bot's
  // reviews (`CONTRIBUTOR`), trusted only as a typed `Bot`. A failed
  // author-type read throws (PAN-6694), as the review-id read already does.
  return { ...read, reviews: await withAuthorKinds(reviews, reviewNeedsIdentity, readAuthorKinds, { strict: true }) };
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

/** Some standing verdict approves the head, and none asks for changes. */
function approvedBy(standing: readonly GitHubReviewRecord[], head: string): boolean {
  return !standing.some((review) => normalize(review.state) === 'CHANGES_REQUESTED')
    && standing.some((review) => normalize(review.state) === 'APPROVED' && review.commit?.oid?.toLowerCase() === head);
}

/**
 * PAN-7368: when the review was posted that last turned the head from not
 * approved to approved. A second approval changes nothing; one after a
 * dismissal or after anybody's change request does. GitHub keeps no time for a
 * dismissal, so a change request that was only dismissed leaves no gap here.
 */
function approvedSince(reviews: ReadonlyArray<GitHubReviewRecord>, trusted: TrustedAuthors, head: string): string | null {
  const posted = reviews.map((review, index) => ({ review, index })).sort((a, b) => (
    a.review.databaseId != null && b.review.databaseId != null ? a.review.databaseId - b.review.databaseId
      : (Date.parse(a.review.submittedAt ?? '') || 0) - (Date.parse(b.review.submittedAt ?? '') || 0) || a.index - b.index
  )).map((entry) => entry.review);
  let since: string | null = null;
  let approved = false;
  posted.forEach((review, index) => {
    const now = approvedBy(latestTrustedVerdicts(posted.slice(0, index + 1), trusted, head), head);
    if (now && !approved) since = review.submittedAt ?? null;
    approved = now;
  });
  return since;
}

/**
 * PAN-6694: the standing-review read with an outage told apart from an
 * unproven answer. `unproven`: not GitHub, no head, an unparseable URL, or
 * the head moved since the PR read; the next read judges the new head.
 * `unavailable`: a read the answer needs failed (the reviews, their ids,
 * their authors' types, or Overdeck's own logins). The answer is unknown, and
 * a caller must not read it as "not approved".
 */
export type ForgeApprovalRead =
  /** `at`: since when the head is approved without a gap, or null when no approving review carries its time (PAN-7368). */
  | { readonly kind: 'approved'; readonly at: string | null }
  | { readonly kind: 'not-approved' }
  | { readonly kind: 'unproven' }
  | { readonly kind: 'unavailable'; readonly error: string };

/** The approval read's identity default: a partial list is an outage (PAN-6694). */
const requiredOverdeckLogins = (): Promise<readonly string[]> => defaultOverdeckLogins({ requireComplete: true });

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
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
 * PAN-6694: `approved` / `not-approved` are a verdict. `unproven`: not
 * GitHub, no head, or the head moved. `unavailable`: the reviews read, the
 * author-type read, or Overdeck's own identity read failed — never read as
 * "not approved".
 */
export async function readForgeApprovalAtHead(
  facts: ApprovalReadTarget,
  readReviews: ReadGitHubReviews = defaultReadGitHubReviews,
  overdeckLogins: () => Promise<readonly string[]> = requiredOverdeckLogins,
): Promise<ForgeApprovalRead> {
  if (facts.forge !== 'github' || !facts.headSha || !facts.number) return { kind: 'unproven' };
  const repo = facts.url?.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/);
  if (!repo) return { kind: 'unproven' };
  const slug = `${repo[1]}/${repo[2]}#${facts.number}`;
  const head = facts.headSha.toLowerCase();
  try {
    let read: GitHubReviewsAtHead;
    try {
      read = await readReviews(`${repo[1]}/${repo[2]}`, facts.number);
    } catch (cause) {
      return { kind: 'unavailable', error: `GitHub reviews read failed for ${slug}: ${errorText(cause)}` };
    }
    if (read.headRefOid?.toLowerCase() !== head) return { kind: 'unproven' };
    const reviews = read.reviews ?? [];
    // Overdeck's own logins are resolved only when some review's author is
    // not trusted by association alone; an unread identity is an outage.
    let trusted: TrustedAuthors = NO_TRUSTED_AUTHORS;
    const needing = reviews.filter(reviewNeedsIdentity);
    if (needing.length > 0) {
      try {
        trusted = trustedAuthorsFrom(await overdeckLogins());
      } catch (cause) {
        // D3: unknown only for the identity a review needs; an untyped author matches none.
        const missingNeeded = !(cause instanceof OverdeckLoginsIncompleteError) || needing.some((review) => (
          (review.author?.__typename === 'Bot' && cause.missing.includes('bot'))
          || (review.author?.__typename === 'User' && cause.missing.includes('user'))
        ));
        if (missingNeeded) {
          return { kind: 'unavailable', error: `Overdeck's GitHub identities could not be read for ${slug}: ${errorText(cause)}` };
        }
        trusted = trustedAuthorsFrom(cause.logins);
      }
    }
    return approvedBy(latestTrustedVerdicts(reviews, trusted, head), head)
      ? { kind: 'approved', at: approvedSince(reviews, trusted, head) }
      : { kind: 'not-approved' };
  } catch (cause) {
    // Never throws: anything unexpected is an outage, not a verdict.
    return { kind: 'unavailable', error: `GitHub approval read failed for ${slug}: ${errorText(cause)}` };
  }
}

/**
 * The approval read as `boolean | undefined` for the callers that predate
 * PAN-6694: `true` is proof, `false` means the reviews were read and none
 * approved the head, `undefined` is unproven or unavailable. Only `true`
 * lets a guard refuse or a gate pass.
 */
export async function forgeApprovalAtHead(
  facts: ApprovalReadTarget,
  readReviews?: ReadGitHubReviews,
  overdeckLogins?: () => Promise<readonly string[]>,
): Promise<boolean | undefined> {
  const read = await readForgeApprovalAtHead(facts, readReviews, overdeckLogins);
  return read.kind === 'approved' ? true : read.kind === 'not-approved' ? false : undefined;
}
