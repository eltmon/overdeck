/**
 * Is this issue's PR eligible to be auto-merged? (PAN-1691, re-pointed by PAN-3917.)
 *
 * Before the cut this gate started from a merge-ready flag on the `review_status`
 * row and then asked GitHub whether it agreed. The stored flag is gone; the gate
 * now computes the ready set directly — approved, checks green, forge
 * `mergeable` — through `pr-facts`, and then applies the two policy layers that
 * are genuinely Overdeck's own: the UAT hold and the blocker labels.
 *
 * The per-issue UAT hold moved onto the issue's own labels (`auto-merge` /
 * `hold-for-uat`), which is where an operator toggle can live without Overdeck
 * storing a copy of it.
 */
import { Effect } from 'effect';

import { printLines } from '../github-quota/gh-pick.js';
import { runGh } from '../github-quota/run-gh.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { isSplitProject, ticketsRepositoryOf } from '../projects/issues-repo.js';
import type { IssueTracker, TrackerType } from '../tracker/interface.js';
import { resolveGitHubIssue } from '../tracker-utils.js';
import { externalMergeRefusal } from '../workspace-manager/issue-members.js';
import { getProjectAutoMergeDefault, projectAutoMergeDefault, shouldHoldForUat } from './auto-merge-policy.js';
import { evaluateMergeReadiness, getPrFacts, withForgeApprovalAtHead, type MergeReadiness, type PrFacts, type ReadGitHubReviews } from './pr-facts.js';
import { issueRunsTestsOnCi } from './verification-tests-mode.js';
import { isRedMainRepair } from '../ci/red-main-repairs.js';
import { BATCH_ROUTE_REASON, isHighPriorityMerge, issueDroppedFromBatch, issueTrainOn, mergeRouteFor } from './merge-route.js';

/** #3983: a hung `gh issue view` must fail the read, not stall its caller. */
const LABEL_READ_TIMEOUT_MS = 15_000;

export const BLOCKER_LABELS = ['needs-design', 'needs-discussion', 'do-not-merge'] as const;

/** Labels that carry the per-issue auto-merge decision. */
export const AUTO_MERGE_LABEL = 'auto-merge';
export const HOLD_FOR_UAT_LABEL = 'hold-for-uat';

export type AutoMergeEligibility = { eligible: true } | { eligible: false; reason: string };

export interface AutoMergeEligibilityDeps {
  /** Same shape as the merge gate's `getFacts`: a strike passes `{ preferBranch }`. */
  getFacts?: (issueId: string, options?: { preferBranch?: string }) => Promise<PrFacts>;
  getIssueLabels?: (issueId: string) => Promise<string[]>;
  getProjectDefault?: typeof getProjectAutoMergeDefault;
  isGlobalUatRequired?: () => boolean;
  /** #4021: true when the issue's project runs `verification.tests: ci`. */
  ciTestsRequired?: (issueId: string) => boolean;
  /** #3983: the GitHub reviews read that proves an approval of the head. */
  readReviews?: ReadGitHubReviews;
  /** The logins Overdeck posts as, for a review whose association alone is not trusted. */
  overdeckLogins?: () => Promise<readonly string[]>;
  /** PAN-4753: the issue's effective merge-train flag; `issueTrainOn` by default. */
  isTrainOn?: (issueId: string) => boolean;
  /** PAN-4753: dropped from a batch for a failed combined CI; `issueDroppedFromBatch` by default. */
  droppedFromBatch?: (issueId: string) => boolean;
  /** PAN-6070: replaces the single-PR facts read and readiness rule (a polyrepo merge set). */
  readiness?: (issueId: string) => Promise<MergeReadiness>;
}

/** The per-issue auto-merge decision as the tracker's labels express it. */
export function autoMergeFromLabels(labels: readonly string[]): boolean | undefined {
  if (labels.includes(AUTO_MERGE_LABEL)) return true;
  if (labels.includes(HOLD_FOR_UAT_LABEL)) return false;
  return undefined;
}

/**
 * Which tracker holds the issue (review of #4017). A project whose
 * tracker is not GitHub (Linear, GitLab, Rally) may still have a `github_repo`
 * for its code; reading `<github_repo>#<n>` there would read an unrelated
 * GitHub issue, so a non-GitHub tracker is asked through its tracker client,
 * and a GitHub lookup must resolve to the project's own `github_repo`,
 * or to its `issues_repo` when the tickets are kept there (PAN-8020).
 * Null when the issue does not resolve.
 */
export function locateTrackerIssue(issueId: string):
  | { tracker: 'github'; owner: string; repo: string; number: number }
  | { tracker: Exclude<TrackerType, 'github'> }
  | null {
  const project = resolveProjectFromIssueSync(issueId);
  const config = project ? getProjectSync(project.projectKey) : null;
  if (config?.tracker && config.tracker !== 'github') return { tracker: config.tracker };

  const resolved = resolveGitHubIssue(issueId);
  if (!resolved.isGitHub) return null;
  const tickets = config && isSplitProject(config) ? ticketsRepositoryOf(config) : null;
  const expected = tickets ? `${tickets.owner}/${tickets.repo}` : config?.github_repo;
  if (expected && `${resolved.owner}/${resolved.repo}`.toLowerCase() !== expected.toLowerCase()) {
    return null;
  }
  return { tracker: 'github', owner: resolved.owner, repo: resolved.repo, number: resolved.number };
}

/** The issue's labels from its own tracker. */
export async function defaultGetIssueLabels(issueId: string): Promise<string[]> {
  const resolved = locateTrackerIssue(issueId);
  if (!resolved) return [];
  if (resolved.tracker !== 'github') return readTrackerIssueLabels(issueId, resolved.tracker);

  const { stdout } = await runGh([
    'issue',
    'view',
    String(resolved.number),
    '--repo',
    `${resolved.owner}/${resolved.repo}`,
    '--json',
    'labels',
  ], { caller: 'merge', timeout: LABEL_READ_TIMEOUT_MS, pick: (json) => printLines((json as { labels: Array<{ name: string }> }).labels.map((label) => label.name)) });

  return stdout.trim().split('\n').filter(Boolean);
}

/**
 * Labels read through the configured tracker client. PAN-6070 review: a
 * tracker with no `[trackers]` entry cannot be read, and that is not "no
 * labels": it throws, so an automatic merge holds instead of ignoring a
 * `hold-for-uat` label it never saw. Every caller decides what a failed read means.
 */
async function readTrackerIssueLabels(issueId: string, tracker: TrackerType): Promise<string[]> {
  const issue = await Effect.runPromise((await issueTrackerClient(issueId, tracker, 'labels')).getIssue(issueId));
  return [...(issue.labels ?? [])];
}

/** The client of a tracker that is not GitHub. `what` names the thing that cannot be read without it. */
export async function issueTrackerClient(issueId: string, tracker: TrackerType, what: string): Promise<IssueTracker> {
  const [{ loadConfigSync }, factory] = await Promise.all([
    import('../config.js'),
    import('../tracker/factory.js'),
  ]);
  // PAN-5152: Jira is configured per project, never in the global [trackers] table.
  // PAN-6605: Rally needs only its key, so it may have no entry there either.
  if (tracker === 'jira' || tracker === 'rally') {
    return tracker === 'jira' ? factory.createJiraTrackerForIssue(issueId) : factory.createRallyTrackerForIssue(issueId);
  }
  const trackers = loadConfigSync().trackers;
  if (!trackers?.[tracker]) {
    throw new Error(`the ${tracker} tracker is not configured under [trackers], so ${issueId}'s ${what} cannot be read`);
  }
  return factory.createTrackerFromConfig(trackers, tracker);
}

async function defaultIsGlobalUatRequired(): Promise<boolean> {
  const { isFlywheelRequireUatBeforeMerge } = await import('../overdeck/control-settings.js');
  return isFlywheelRequireUatBeforeMerge();
}

/**
 * Review of #3993 (PAN-3965): whether this issue is held for UAT, all three
 * tiers — its `auto-merge` / `hold-for-uat` label, then the project default,
 * then the global flag — the same decision {@link isAutoMergeEligible} applies.
 * The merge-train reconciler asks it for a lone ready feature: one held by its
 * label still needs its UAT stack. A label read failure falls back to the
 * project and global tiers, unless `strict` is set: the merge gate (#4036)
 * cannot let an unreadable `auto-merge` label decide for it, so there the
 * failure is thrown and the gate holds.
 */
export async function issueHoldsForUat(
  issueId: string,
  project: { auto_merge_default?: unknown } | null | undefined,
  globalRequireUat: boolean,
  deps: Pick<AutoMergeEligibilityDeps, 'getIssueLabels'> & { strict?: boolean } = {},
): Promise<boolean> {
  let labels: string[] = [];
  try {
    labels = await (deps.getIssueLabels ?? defaultGetIssueLabels)(issueId);
  } catch (err) {
    if (deps.strict) throw err;
    console.warn(
      `[auto-merge] Could not read labels for ${issueId}; using the project/global UAT hold: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return shouldHoldForUat(autoMergeFromLabels(labels), projectAutoMergeDefault(project), globalRequireUat);
}

/**
 * PAN-4753 D4: whether the issue waits for the batch window: the train is on,
 * it is normal priority, it is not held for UAT, and it was not dropped from a
 * batch. The merge-train roll skips these siblings: their batch is assembled
 * on current main anyway, and a rebase would re-run their CI, restart their
 * ready-since clock and void a live batch that holds them. A held feature
 * (a UAT batch the operator promotes) is still rebased, as before. A label
 * read failure answers false, so the roll keeps its old behavior.
 */
export async function issueWaitsForBatch(
  issueId: string,
  deps: Pick<AutoMergeEligibilityDeps, 'getIssueLabels' | 'getProjectDefault' | 'isGlobalUatRequired' | 'isTrainOn' | 'droppedFromBatch'> = {},
): Promise<boolean> {
  if (!(deps.isTrainOn ?? issueTrainOn)(issueId)) return false;
  let labels: string[];
  try {
    labels = await (deps.getIssueLabels ?? defaultGetIssueLabels)(issueId);
  } catch {
    return false;
  }
  if (isHighPriorityMerge({ labels })) return false;
  const globalRequireUat = deps.isGlobalUatRequired ? deps.isGlobalUatRequired() : await defaultIsGlobalUatRequired();
  if (shouldHoldForUat(autoMergeFromLabels(labels), (deps.getProjectDefault ?? getProjectAutoMergeDefault)(issueId), globalRequireUat)) {
    return false;
  }
  return !(deps.droppedFromBatch ?? issueDroppedFromBatch)(issueId);
}

export interface AutoMergeEligibilityOptions {
  preferBranch?: string;
  /** PAN-7368: an approved PR counts while its checks run. The merge itself asks the full gate. */
  whileChecksRun?: boolean;
}

/** The one PR's readiness: approved at its head, checks green, mergeable. */
async function singlePrReadiness(
  issueId: string,
  deps: AutoMergeEligibilityDeps,
  options: AutoMergeEligibilityOptions,
): Promise<MergeReadiness> {
  const branch = options.preferBranch ? { preferBranch: options.preferBranch } : null;
  const read = deps.getFacts
    ? (branch ? deps.getFacts(issueId, branch) : deps.getFacts(issueId))
    : (branch ? getPrFacts(issueId, {}, branch) : getPrFacts(issueId));
  const facts = await withForgeApprovalAtHead(await read, deps.readReviews, deps.overdeckLogins, { whileChecksRun: options.whileChecksRun });
  // isAutoMergeEligible applies the UAT policy as the hold itself: an issue that requires
  // UAT is never auto-merged, so a failed UAT verdict (#4036) cannot reach here.
  return evaluateMergeReadiness(facts, {
    ciTestsRequired: facts.forge === 'github' && (deps.ciTestsRequired ?? issueRunsTestsOnCi)(issueId),
    // #3983: auto-merge needs an approval bound to the head.
    requireApprovalAtHead: true,
  });
}

/**
 * `preferBranch` (PAN-4753 WI-6): the PR branch the row merges. A strike row
 * passes `strike/<id>`, which reads the strike PR and makes the issue high
 * priority under the route rule.
 */
export async function isAutoMergeEligible(
  issueId: string,
  deps: AutoMergeEligibilityDeps = {},
  options: AutoMergeEligibilityOptions = {},
): Promise<AutoMergeEligibility> {
  // PAN-7003: before any forge read, so the scheduler never picks one up.
  const external = options.preferBranch?.startsWith('strike/') ? null : externalMergeRefusal(issueId);
  if (external) return { eligible: false, reason: external };
  const readiness = deps.readiness ? await deps.readiness(issueId) : await singlePrReadiness(issueId, deps, options);
  if (!readiness.ready && !(options.whileChecksRun && readiness.waiting)) {
    return { eligible: false, reason: readiness.reason ?? 'PR is not ready to merge' };
  }

  // PAN-6070 review: an unreadable label set could hide hold-for-uat or a blocker label, so an automatic merge holds.
  let labels: string[];
  try {
    labels = await (deps.getIssueLabels ?? defaultGetIssueLabels)(issueId);
  } catch (err) {
    return { eligible: false, reason: `held: ${issueId}'s labels could not be read (${err instanceof Error ? err.message : String(err)}), so a hold-for-uat or blocker label cannot be ruled out` };
  }

  const blockerLabel = BLOCKER_LABELS.find((label) => labels.includes(label));
  if (blockerLabel) {
    return { eligible: false, reason: `issue carries blocker label: ${blockerLabel}` };
  }

  const globalRequireUat = deps.isGlobalUatRequired
    ? deps.isGlobalUatRequired()
    : await defaultIsGlobalUatRequired();
  const hold = shouldHoldForUat(
    autoMergeFromLabels(labels),
    (deps.getProjectDefault ?? getProjectAutoMergeDefault)(issueId),
    globalRequireUat,
  );
  if (hold) {
    return { eligible: false, reason: 'held for UAT (auto-merge toggled off)' };
  }

  // PAN-4753 D4: with the train on, a normal-priority PR waits for a batch. A
  // row scheduled while the train was off is blocked here after an off→on
  // flip, so it never merges next to the batch that now owns it.
  const trainOn = (deps.isTrainOn ?? issueTrainOn)(issueId);
  const highPriority = isHighPriorityMerge({ branch: options.preferBranch ?? null, labels });
  const route = mergeRouteFor({
    heldForUat: false,
    trainOn,
    highPriority,
    repairsRedMain: isRedMainRepair(issueId),
    // The drop lookup reads stored generations; skip it when it cannot matter.
    droppedFromBatch: trainOn && !highPriority && (deps.droppedFromBatch ?? issueDroppedFromBatch)(issueId),
  });
  if (route === 'batch') {
    return { eligible: false, reason: BATCH_ROUTE_REASON };
  }

  return { eligible: true };
}
