/**
 * Posting a review verdict where the forge keeps it (PAN-3917, FR-7).
 *
 * The reviewer role used to write a verdict into a `review_status` row and a
 * per-issue record, and a patrol reconciled the two. Now the verdict is a pull
 * request review: `approve` or `request changes`. The work agent's feedback is
 * keyed off the PR's own review state, so there is nothing to reconcile.
 *
 * GitLab has no "request changes" primitive. An approval is `glab mr approve`;
 * a rejection is an MR note, and the MR is left unapproved — which is what
 * `pr-facts` reports back as `REVIEW_REQUIRED`. An MR approved in an earlier
 * round keeps that approval across pushes unless the project resets it, so a
 * rejection of an approved MR also revokes the approval (PAN-5819). Otherwise
 * the MR reads as approved under a blocking verdict: the work agent is never
 * told, and the merge-ready set still counts the approval.
 *
 * Two GitHub identities matter here. GitHub refuses any review on your own pull
 * request, so on a single-account install every verdict was rejected and
 * `reviewDecision` stayed empty forever — no rework delivery, no merge-ready
 * set. So: post as the GitHub App when it is installed (the bot is never the
 * author), and when the forge still refuses, post the verdict as a PR comment
 * carrying the `overdeck-verdict` marker that `pr-facts` reads back.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { parseArtifactRef } from '../forge.js';
import { gitLabCall, waitForGitLab } from '../gitlab-quota/gate.js';
import { isGitHubAppConfigured } from '../github-app.js';
import { forgetRefusedInstallationToken } from '../github-app-auth.js';
import { getRepoInstallationToken } from '../github-app-installations.js';
import { runGh as runMeteredGh } from '../github-quota/run-gh.js';
import {
  formatVerdictMarker,
  getPrFacts,
  parseGitLabProjectPath,
  type MarkerVerdict,
  type PrFacts,
} from './pr-facts.js';

const execFileAsync = promisify(execFile);

export type ReviewVerdict = 'approve' | 'request-changes' | 'comment';

export interface PostReviewVerdictInput {
  issueId: string;
  verdict: ReviewVerdict;
  body: string;
  /** Skips the forge lookup when the caller already has the facts. */
  facts?: PrFacts;
  /**
   * #3853: the commit the reviewer actually reviewed (a full or abbreviated
   * sha, from its run id). The verdict marker names the head (`sha=`) only
   * when the head is still this commit. A head that moved during the review,
   * or an unknown reviewed commit, leaves the marker without `sha=`: it then
   * proves nothing, and the verdict guard never refuses on it.
   */
  reviewedHead?: string | null;
  /**
   * PAN-4801: post the review on exactly this commit (the reviews API's
   * `commit_id`), and refuse when the PR head is not it. `gh pr review`
   * reviews whatever the head is when it runs, so a push in between would be
   * approved unseen.
   */
  pinHead?: string;
}

/** The head sha when it is the reviewed commit, else null. */
function reviewedHeadSha(headSha: string | null | undefined, reviewedHead: string | null | undefined): string | null {
  if (!headSha || !reviewedHead) return null;
  return headSha.toLowerCase().startsWith(reviewedHead.toLowerCase()) ? headSha : null;
}

export type PostReviewVerdictResult =
  | {
    posted: true;
    forge: 'github' | 'gitlab';
    url: string | null;
    verdict: ReviewVerdict;
    /** How the verdict reached the forge: a real review, or a marker comment. */
    via?: 'review' | 'comment';
  }
  | { posted: false; reason: string };

export interface RunGhOptions {
  env?: NodeJS.ProcessEnv;
}

export interface PostReviewVerdictDeps {
  getFacts?: typeof getPrFacts;
  runGh?: (args: string[], options?: RunGhOptions) => Promise<void>;
  runGlab?: (args: string[]) => Promise<void>;
  isAppConfigured?: () => boolean;
  /** PAN-5153: the token of the installation that covers owner/repo; null where the App is not installed. */
  getAppToken?: (owner: string, repo: string) => Promise<string | null>;
}

async function defaultRunGh(args: string[], options: RunGhOptions = {}): Promise<void> {
  await runMeteredGh(args, {
    caller: 'review',
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    ...(options.env ? { env: options.env } : {}),
  });
}

function defaultAppToken(owner: string, repo: string): Promise<string | null> {
  return getRepoInstallationToken(owner, repo);
}

/** `gh` errors carry the forge's refusal on stderr, not always in `message`. */
function errorText(cause: unknown): string {
  if (!(cause instanceof Error)) return String(cause);
  const stderr = (cause as { stderr?: unknown }).stderr;
  return typeof stderr === 'string' && stderr.trim() ? `${cause.message}\n${stderr}` : cause.message;
}

/**
 * Author the verdict as the App's bot (`<app-slug>[bot]`) when the GitHub App is
 * installed on the PR's repository. The bot is never the PR author, so GitHub
 * accepts the review that it refuses from the operator's own account. Where the
 * App is not installed (PAN-5153), or a token failure occurs, the verdict posts
 * as the plain `gh` identity and the marker fallback catches a refusal.
 */
async function appTokenEnv(deps: PostReviewVerdictDeps, ownerRepo: string): Promise<NodeJS.ProcessEnv | undefined> {
  try {
    if (!(deps.isAppConfigured ?? isGitHubAppConfigured)()) return undefined;
    const [owner, repo] = ownerRepo.split('/');
    const token = await (deps.getAppToken ?? defaultAppToken)(owner, repo);
    return token ? { ...process.env, GH_TOKEN: token } : undefined;
  } catch (cause) {
    console.warn(`[pr-review-verdict] GitHub App token unavailable, posting as the gh CLI user: ${errorText(cause)}`);
    return undefined;
  }
}

/** The reviews API's `event` for each verdict (PAN-4801 pinned reviews). */
const REVIEW_EVENTS: Record<ReviewVerdict, string> = {
  approve: 'APPROVE',
  'request-changes': 'REQUEST_CHANGES',
  comment: 'COMMENT',
};

function markerFor(verdict: ReviewVerdict): MarkerVerdict | null {
  if (verdict === 'approve') return 'APPROVED';
  if (verdict === 'request-changes') return 'CHANGES_REQUESTED';
  return null;
}

async function defaultRunGlab(args: string[]): Promise<void> {
  await gitLabCall({ op: args.slice(0, 2).join(' ') }, () =>
    execFileAsync('glab', args, { encoding: 'utf-8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }));
}

function githubRepoArg(url: string | null): string | null {
  const match = url?.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/);
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * Post the reviewer's verdict onto the issue's PR/MR. Returns `posted: false`
 * with a reason instead of throwing, so a reviewer that finished against a
 * closed or missing PR reports the fact rather than crashing its run.
 */
export async function postReviewVerdict(
  input: PostReviewVerdictInput,
  deps: PostReviewVerdictDeps = {},
): Promise<PostReviewVerdictResult> {
  const facts = input.facts ?? await waitForGitLab(() => (deps.getFacts ?? getPrFacts)(input.issueId));
  // PAN-6710: an unknown earlier verdict does not stop posting a new one.
  if (facts.error && !facts.verdictUnknown) return { posted: false, reason: facts.error };
  if (!facts.exists || !facts.url) return { posted: false, reason: 'no pull request to review' };
  if (facts.merged) return { posted: false, reason: 'PR is already merged' };
  if (facts.closed) return { posted: false, reason: 'PR is closed' };

  const ref = parseArtifactRef(facts.url);
  if (!ref) return { posted: false, reason: `unrecognized artifact URL ${facts.url}` };

  if (ref.forge === 'github') {
    const repo = githubRepoArg(facts.url);
    if (!repo) return { posted: false, reason: `unrecognized GitHub PR URL ${facts.url}` };
    const flag = input.verdict === 'approve'
      ? '--approve'
      : input.verdict === 'request-changes'
        ? '--request-changes'
        : '--comment';
    const pin = input.pinHead?.toLowerCase();
    if (pin && facts.headSha?.toLowerCase() !== pin) {
      return {
        posted: false,
        reason: `PR head is ${facts.headSha?.slice(0, 12) ?? 'unknown'}, not the pinned head ${pin.slice(0, 12)}`,
      };
    }
    const runGh = deps.runGh ?? defaultRunGh;
    const env = await appTokenEnv(deps, repo);
    const options: RunGhOptions = env ? { env } : {};
    try {
      await runGh(pin
        ? [
          'api', '--method', 'POST', `repos/${repo}/pulls/${ref.number}/reviews`,
          '-f', `event=${REVIEW_EVENTS[input.verdict]}`, '-f', `commit_id=${pin}`, '-f', `body=${input.body}`,
        ]
        : ['pr', 'review', String(ref.number), '--repo', repo, flag, '--body', input.body], options);
    } catch (cause) {
      const message = errorText(cause);
      if (env?.GH_TOKEN) forgetRefusedInstallationToken(env.GH_TOKEN, /HTTP 401|Bad credentials/.test(message) ? 401 : 403, message);
      const marker = markerFor(input.verdict);
      // GitHub: "Can not request changes on your own pull request". On a
      // single-account install that is every verdict, so the verdict becomes a
      // marker comment that `pr-facts` reads back as the review decision.
      if (!marker || !/own pull request/i.test(message)) {
        return { posted: false, reason: `gh pr review failed: ${message}` };
      }
      try {
        await runGh([
          'pr', 'comment', String(ref.number), '--repo', repo,
          '--body', `${formatVerdictMarker(marker, reviewedHeadSha(facts.headSha, input.reviewedHead))}\n\n${input.body}`,
        ], options);
      } catch (commentCause) {
        return {
          posted: false,
          reason: `gh pr review refused a self-review and the fallback comment failed: ${errorText(commentCause)}`,
        };
      }
      return { posted: true, forge: 'github', url: facts.url, verdict: input.verdict, via: 'comment' };
    }
    return { posted: true, forge: 'github', url: facts.url, verdict: input.verdict, via: 'review' };
  }

  const projectPath = parseGitLabProjectPath(facts.url);
  if (!projectPath) return { posted: false, reason: `unrecognized GitLab MR URL ${facts.url}` };
  // PAN-5824: a verdict waits out GitLab's rate limit; a refused command posted nothing.
  const runGlab = (args: string[]) => waitForGitLab(() => (deps.runGlab ?? defaultRunGlab)(args));
  try {
    if (input.body.trim()) {
      await runGlab(['mr', 'note', String(ref.number), '-R', projectPath, '-m', input.body]);
    }
    if (input.verdict === 'approve') {
      await runGlab(['mr', 'approve', String(ref.number), '-R', projectPath]);
    }
  } catch (cause) {
    return { posted: false, reason: `glab mr review failed: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
  if (input.verdict === 'request-changes' && facts.approved) {
    // GitLab revokes only the caller's own approval. Another approver's stays,
    // and then the revoke fails; the note is posted, so the verdict stands and
    // the caller's fresh read finds the MR still approved.
    try {
      await runGlab(['mr', 'revoke', String(ref.number), '-R', projectPath]);
    } catch (cause) {
      console.warn(`[pr-review-verdict] Could not revoke the approval on ${facts.url}: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  return { posted: true, forge: 'gitlab', url: facts.url, verdict: input.verdict };
}
