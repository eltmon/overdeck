/**
 * PAN-5826: a GitLab merge lands now or fails now. It never arms a deferred merge.
 *
 * `glab mr merge` defaults to `--auto-merge=true`. On an MR that has any
 * pipeline, glab asks GitLab to merge when the pipeline succeeds and exits 0
 * while the pipeline still runs. A caller that reads exit 0 as "merged" goes
 * on to the next polyrepo member, and if a later member fails, the armed MR
 * still lands by itself minutes later (MIN-1163, api !114).
 *
 * So the adapter (1) waits until the MR can merge right now, (2) merges with
 * `--auto-merge=false`, which GitLab either performs at once or refuses, and
 * (3) reads the MR back and accepts only `merged`. An armed auto-merge found
 * on the way is cancelled before the error goes up.
 *
 * PAN-5824: GitLab may refuse any of these calls for its rate limit. The reads
 * wait for the limit to end. The merge command is never repeated blindly: after
 * a refusal the MR is read again, and it merges only if it is still ready at
 * the pinned head.
 */
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { gitLabMergeStatusKind } from './cloister/gitlab-merge-status.js';
import { gitLabCall, GitLabRateLimitedError, waitForGitLab, withoutGitLabWait } from './gitlab-quota/gate.js';

const execAsync = promisify(exec);

export const GITLAB_MERGE_TIMEOUT_MS = 15 * 60 * 1000;
export const GITLAB_MERGE_POLL_INTERVAL_MS = 10_000;
const GITLAB_VIEW_TIMEOUT_MS = 30_000;
/** Read-backs after the merge call: GitLab may show `locked` while it merges. */
const MERGED_READBACK_ATTEMPTS = 5;
const MERGED_READBACK_INTERVAL_MS = 2_000;

/** Whether a review artifact can merge right now, read without merging it. */
export type MergeReadiness =
  | { state: 'ready' }
  | { state: 'merged' }
  /** Will settle by itself (a pipeline runs, GitLab is still computing): wait. */
  | { state: 'pending'; reason: string }
  /** Will not merge until someone changes something: fail now. */
  | { state: 'blocked'; reason: string };

/** What cancelling a deferred (auto) merge found. */
export type AutoMergeCancel = 'cancelled' | 'not-armed' | 'merged';

/** The MR to act on, as the GitLab adapter addresses it. */
export interface GitLabMrTarget {
  /** IID or MR URL, as `glab mr` accepts it. */
  target: string;
  cwd?: string;
  repository?: string;
  /** PAN-6735: the environment `glab` runs with: a workspace repository's trusted git environment (`trustedGitEnv`). */
  env?: NodeJS.ProcessEnv;
}

/** The fields of `glab mr view --output json` this module reads. */
export interface GitLabMrView {
  iid?: number;
  project_id?: number;
  web_url?: string;
  state?: string;
  sha?: string;
  draft?: boolean;
  has_conflicts?: boolean;
  detailed_merge_status?: string;
  merge_status?: string;
  merge_when_pipeline_succeeds?: boolean;
  head_pipeline?: { sha?: string; ref?: string; status?: string } | null;
}

const RED_PIPELINE = new Set(['failed', 'canceled']);
// `skipped` and `manual` are green, as `gitLabChecks` in pr-facts.ts reads them.
const GREEN_PIPELINE = new Set(['success', 'manual', 'skipped']);
/** Classifier `blocked` statuses that mean "a pipeline must finish first": wait, do not fail. */
const PIPELINE_WAIT_STATUSES = new Set(['ci_still_running', 'ci_must_pass']);
/** Merged-results and merge-train pipelines run on a merge ref, so their SHA is not the MR head. */
export const MERGE_REF_PIPELINE = /^refs\/merge-requests\/\d+\/(merge|train)$/;

function shaMatches(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

function short(sha: string): string {
  return sha.slice(0, 12);
}

/**
 * Classify an MR for a merge that must land now. `pin` is the head the caller
 * means to merge; without one the MR's own head is the reference.
 */
export function gitLabMergeReadiness(view: GitLabMrView, pin: string | null, options: { requirePipelineRun?: boolean } = {}): MergeReadiness {
  const state = (view.state ?? '').toLowerCase();
  if (state === 'merged') return { state: 'merged' };
  if (state !== 'opened') return { state: 'blocked', reason: `is ${state || 'in an unknown state'}, not open` };
  if (view.draft === true) return { state: 'blocked', reason: 'is a draft' };

  const head = (view.sha ?? '').toLowerCase();
  if (!head) return { state: 'pending', reason: 'has no head commit reported by GitLab yet' };
  if (pin && !shaMatches(head, pin)) {
    return { state: 'pending', reason: `shows head ${short(head)}, not the pinned ${short(pin)}` };
  }

  // GitLab reports no head pipeline for a repo without CI; that is ready, except for an automatic
  // merge (PAN-6070 review), which waits until a pipeline exists for the head.
  const pipeline = view.head_pipeline;
  if (!pipeline && options.requirePipelineRun) return { state: 'pending', reason: 'has no pipeline for its head yet' };
  if (pipeline) {
    const expected = pin ?? head;
    if (pipeline.sha && !MERGE_REF_PIPELINE.test(pipeline.ref ?? '') && !shaMatches(pipeline.sha, expected)) {
      return { state: 'pending', reason: `has no pipeline for ${short(expected)} yet (latest is for ${short(pipeline.sha)})` };
    }
    const status = (pipeline.status ?? '').toLowerCase();
    if (RED_PIPELINE.has(status)) return { state: 'blocked', reason: `pipeline ${status}` };
    // PAN-6070: an automatic merge never lands a head whose jobs did not run.
    if (options.requirePipelineRun && (status === 'manual' || status === 'skipped')) {
      return { state: 'pending', reason: `pipeline is ${status}, so its jobs did not run` };
    }
    if (!GREEN_PIPELINE.has(status)) return { state: 'pending', reason: `pipeline is ${status || 'not started'}` };
  }

  if (view.has_conflicts === true) return { state: 'blocked', reason: 'conflicts with its target branch' };
  const gitLabStatus = view.detailed_merge_status ?? view.merge_status;
  const kind = gitLabMergeStatusKind(gitLabStatus);
  if (kind === 'clean') return { state: 'ready' };
  if (kind === 'pending' || PIPELINE_WAIT_STATUSES.has((gitLabStatus ?? '').trim().toLowerCase())) {
    return { state: 'pending', reason: `merge status is ${gitLabStatus || 'not computed yet'}` };
  }
  return { state: 'blocked', reason: `GitLab blocks the merge (state=${gitLabStatus})` };
}

function repositoryFlag(repository?: string): string {
  return repository ? ` --repo ${repository}` : '';
}

export async function viewGitLabMr(mr: GitLabMrTarget): Promise<GitLabMrView> {
  const { stdout } = await gitLabCall({ op: 'mr view', host: urlHost(mr.target) }, () => execAsync(
    `glab mr view ${mr.target}${repositoryFlag(mr.repository)} --output json`,
    { cwd: mr.cwd, encoding: 'utf-8', timeout: GITLAB_VIEW_TIMEOUT_MS, ...(mr.env ? { env: mr.env } : {}) },
  ));
  return JSON.parse(stdout.trim()) as GitLabMrView;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The host of an MR URL, or null for an IID or anything else. */
export function urlHost(url: string | undefined): string | null {
  try {
    const host = url ? new URL(url).host : '';
    return /^[A-Za-z0-9.-]+(:\d+)?$/.test(host) ? host : null;
  } catch {
    return null;
  }
}

/** `--hostname <host>` from the MR URL, so `glab api` reaches the MR's own GitLab. */
function hostnameFlag(webUrl: string | undefined): string {
  const host = urlHost(webUrl);
  return host ? ` --hostname ${host}` : '';
}

/**
 * Cancel an armed auto-merge. `glab mr update` has no flag for it (glab
 * 1.85), so this calls GitLab's `cancel_merge_when_pipeline_succeeds`.
 */
async function disarmGitLabMr(mr: GitLabMrTarget, view: GitLabMrView): Promise<AutoMergeCancel> {
  if (!Number.isInteger(view.project_id) || !Number.isInteger(view.iid)) {
    throw new Error(`cannot cancel auto-merge on GitLab MR ${mr.target}: GitLab did not report its project id and iid`);
  }
  try {
    await gitLabCall({ op: 'POST cancel_merge_when_pipeline_succeeds', host: urlHost(view.web_url) }, () => execAsync(
      `glab api --method POST projects/${view.project_id}/merge_requests/${view.iid}/cancel_merge_when_pipeline_succeeds${hostnameFlag(view.web_url)}`,
      { cwd: mr.cwd, encoding: 'utf-8', timeout: GITLAB_VIEW_TIMEOUT_MS, ...(mr.env ? { env: mr.env } : {}) },
    ));
    return 'cancelled';
  } catch (err) {
    // GitLab answers 405 once the MR merged and 406 once nothing is armed; the state decides.
    const after = await viewGitLabMr(mr);
    if ((after.state ?? '').toLowerCase() === 'merged') return 'merged';
    if (after.merge_when_pipeline_succeeds !== true) return 'not-armed';
    throw err;
  }
}

/** Cancel any auto-merge armed on the MR, and say what was found. */
export function cancelGitLabAutoMerge(mr: GitLabMrTarget): Promise<AutoMergeCancel> {
  return waitForGitLab(async () => {
    const view = await viewGitLabMr(mr);
    if ((view.state ?? '').toLowerCase() === 'merged') return 'merged';
    if (view.merge_when_pipeline_succeeds !== true) return 'not-armed';
    return disarmGitLabMr(mr, view);
  });
}

function errorText(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown } | null;
  return String(e?.stderr ?? '').trim() || String(e?.message ?? err);
}

/** Run `glab mr merge` once, never repeated by a wait scope. Returns its error, or undefined when it exited 0. */
async function runMergeCommand(mr: GitLabMrTarget, options: { squash: boolean; pin: string | null }): Promise<unknown> {
  const { pin } = options;
  try {
    await withoutGitLabWait(() => gitLabCall({ op: 'mr merge', host: urlHost(mr.target) }, () => execAsync(
      `glab mr merge ${mr.target}${repositoryFlag(mr.repository)}${options.squash ? ' --squash' : ''}${pin ? ` --sha ${pin}` : ''} --auto-merge=false --yes`,
      { cwd: mr.cwd, encoding: 'utf-8', ...(mr.env ? { env: mr.env } : {}) },
    )));
    return undefined;
  } catch (err) {
    return err;
  }
}

/**
 * Merge the MR now: wait until it is ready, merge with auto-merge off, and
 * resolve only once GitLab reports it `merged`. Anything else throws, and an
 * armed auto-merge is cancelled first.
 */
export async function mergeGitLabMrNow(
  mr: GitLabMrTarget,
  options: { squash: boolean; pin: string | null; requirePipelineRun?: boolean },
): Promise<void> {
  const { pin } = options;
  const deadline = Date.now() + GITLAB_MERGE_TIMEOUT_MS;
  let mergeError: unknown;
  for (;;) {
    const view = await waitForGitLab(() => viewGitLabMr(mr), deadline - Date.now());
    const readiness = gitLabMergeReadiness(view, pin, { requirePipelineRun: options.requirePipelineRun });
    if (readiness.state === 'merged') {
      if (pin && view.sha && !shaMatches(view.sha, pin)) {
        throw new Error(`GitLab MR ${mr.target} already merged at head ${short(view.sha)}, not the pinned ${short(pin)}`);
      }
      return;
    }
    if (readiness.state === 'ready') {
      mergeError = await runMergeCommand(mr, options);
      if (!(mergeError instanceof GitLabRateLimitedError)) break;
      continue; // Refused for the rate limit: wait, then judge the MR again before another try.
    }
    if (readiness.state === 'blocked') throw new Error(`GitLab MR ${mr.target} cannot merge: it ${readiness.reason}`);
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${GITLAB_MERGE_TIMEOUT_MS / 60000} minutes waiting for GitLab MR ${mr.target}: it ${readiness.reason}`);
    }
    await delay(GITLAB_MERGE_POLL_INTERVAL_MS);
  }

  let view: GitLabMrView | null = null;
  for (let attempt = 1; ; attempt++) {
    view = await waitForGitLab(() => viewGitLabMr(mr)).catch(() => null);
    const state = (view?.state ?? '').toLowerCase();
    if (state === 'merged') return;
    const settling = view === null || state === 'locked'
      || (!mergeError && state === 'opened' && view.merge_when_pipeline_succeeds !== true);
    if (!settling || attempt >= MERGED_READBACK_ATTEMPTS) break;
    await delay(MERGED_READBACK_INTERVAL_MS);
  }

  let disarmed = '';
  if (view?.merge_when_pipeline_succeeds === true) {
    let result: AutoMergeCancel;
    try {
      const armed = view;
      result = await waitForGitLab(() => disarmGitLabMr(mr, armed));
    } catch (err) {
      throw new Error(`GitLab MR ${mr.target} did not merge and its armed auto-merge could not be cancelled: ${errorText(err)}`);
    }
    if (result === 'merged') return;
    disarmed = result === 'cancelled' ? '; its armed auto-merge was cancelled' : '';
  }
  if (mergeError) throw new Error(`glab mr merge ${mr.target} failed: ${errorText(mergeError)}${disarmed}`);
  const state = view ? view.state ?? 'unknown' : 'unreadable';
  throw new Error(`glab mr merge ${mr.target} exited 0 but GitLab reports the MR ${state}, not merged${disarmed}`);
}
