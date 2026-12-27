/**
 * PAN-7338: the GitHub reads behind a delivery timeline: which pull request a
 * merge was, and when its CI jobs waited for a runner and ran.
 *
 * Metered as the existing caller `ci-repair`. Both functions reject when
 * GitHub cannot be read, a quota pause included, so the caller can tell
 * "nothing ran" from "not known".
 */
import { projectCiGhApi, type ProjectCiGhApi } from '../../../lib/ci/project-ci-github.js';
import type { Interval } from '../../../lib/cloister/delivery-timeline-steps.js';
import { serverGitHubBudget } from '../../../lib/github-quota/budget-link.js';
import { KeptAnswers } from '../../../lib/kept-answers.js';

const PAGE_SIZE = 100;
/** GitHub's merge time and the journal's come from two clocks. */
const MERGE_CLOCK_SLACK_MS = 60_000;

interface PullRequest { number: number; created_at: string; merged_at: string | null }
interface WorkflowRun { id: number; created_at: string; status?: string | null; updated_at?: string }
interface WorkflowJob {
  conclusion: string | null;
  runner_name?: string | null;
  created_at: string;
  started_at?: string | null;
  completed_at?: string | null;
}

export interface MergedPullRequest {
  number: number;
  openedAt: number;
  mergedAt: number;
  /** The newest earlier merge from the same branch. */
  previousMergedAt: number | null;
}

/** The pull request of `branch` whose merge the journal recorded at `journaledAt`; null when there is none. */
export async function findMergedPullRequest(
  repo: string,
  branch: string,
  journaledAt: number,
  ghApi: ProjectCiGhApi = projectCiGhApi,
): Promise<MergedPullRequest | null> {
  const head = encodeURIComponent(`${repo.split('/')[0]}:${branch}`);
  const pulls = await ghApi(`repos/${repo}/pulls?state=closed&head=${head}&per_page=${PAGE_SIZE}`) as PullRequest[];
  const merged = pulls
    .flatMap((pull) => (pull.merged_at ? [{ pull, mergedAt: Date.parse(pull.merged_at) }] : []))
    .filter(({ mergedAt }) => mergedAt <= journaledAt + MERGE_CLOCK_SLACK_MS)
    .sort((a, b) => b.mergedAt - a.mergedAt);
  const [latest, previous] = merged;
  return latest ? {
    number: latest.pull.number,
    openedAt: Date.parse(latest.pull.created_at),
    mergedAt: latest.mergedAt,
    previousMergedAt: previous?.mergedAt ?? null,
  } : null;
}

/** So many places stay free for looks that somebody uses. */
const PLACES_LEFT_FREE = 6;
const ROOM_CHECK_MS = 5_000;
/** Then a read goes anyway: a timeline has to be finished some day on a busy server too. */
const ROOM_WAIT_MS = 5 * 60_000;

/**
 * PAN-7573: nobody waits for the timeline of a past merge, and one with many CI runs is many requests. So each of its
 * reads waits until there is plenty of room in the budget for looks. A process without a budget does not wait.
 */
export function whenRoom(ghApi: ProjectCiGhApi = projectCiGhApi, freePlaces: () => number | null = () => serverGitHubBudget()?.freePlaces() ?? null): ProjectCiGhApi {
  return async (path) => {
    for (let waited = 0; waited < ROOM_WAIT_MS; waited += ROOM_CHECK_MS) {
      const free = freePlaces();
      if (free === null || free > PLACES_LEFT_FREE) break;
      await new Promise((resolve) => { setTimeout(resolve, ROOM_CHECK_MS).unref(); });
    }
    return ghApi(path);
  };
}

export interface RunTimes { running: Interval[]; queued: Interval[] }
/** The times of the finished runs of one merge by their id, each with the `updated_at` that it was read at. */
type FinishedRuns = Record<string, RunTimes & { updatedAt: string }>;
export interface KeptRuns { get(): FinishedRuns; set(runs: FinishedRuns): void }

let keptJobs: KeptAnswers<FinishedRuns> | null = null;
const jobsFile = (): KeptAnswers<FinishedRuns> => (keptJobs ??= new KeptAnswers('timeline-jobs'));
/** What is kept says itself what it belongs to. */
const FINISHED = 'finished';

/** The runs of one merge that were read already, also before a restart (PAN-7573). */
export const keptRunsOf = (merge: string): KeptRuns => ({
  get: () => jobsFile().get(merge, FINISHED)?.value ?? {},
  set: (runs) => { jobsFile().set(merge, FINISHED, runs); },
});

/** The timeline is recorded: nothing reads them again. */
export function forgetKeptRuns(merge: string): void {
  jobsFile().delete(merge);
}

export function resetKeptRunsForTests(): void {
  keptJobs = null;
}

async function listRuns(repo: string, branch: string, startMs: number, mergedMs: number, ghApi: ProjectCiGhApi): Promise<WorkflowRun[]> {
  const inside: WorkflowRun[] = [];
  for (let page = 1; ; page++) {
    // Newest first, so a page whose oldest run is before the window is the last one needed.
    const { workflow_runs: runs } = await ghApi(
      `repos/${repo}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=${PAGE_SIZE}&page=${page}`,
    ) as { workflow_runs: WorkflowRun[] };
    inside.push(...runs.filter((run) => Date.parse(run.created_at) >= startMs && Date.parse(run.created_at) <= mergedMs));
    if (runs.length < PAGE_SIZE || Date.parse(runs.at(-1)!.created_at) < startMs) return inside;
  }
}

async function listJobs(repo: string, runId: number, ghApi: ProjectCiGhApi): Promise<WorkflowJob[]> {
  const jobs: WorkflowJob[] = [];
  for (let page = 1; ; page++) {
    // filter=all: the jobs of every attempt, not only of the last one.
    const response = await ghApi(
      `repos/${repo}/actions/runs/${runId}/jobs?filter=all&per_page=${PAGE_SIZE}&page=${page}`,
    ) as { total_count: number; jobs: WorkflowJob[] };
    jobs.push(...response.jobs);
    if (response.jobs.length === 0 || jobs.length >= response.total_count) return jobs;
  }
}

/** When the jobs of the runs created from `startMs` to `mergedMs` waited for a runner and ran. No runs is a real nothing. */
export async function readCiIntervals(
  repo: string,
  branch: string,
  startMs: number,
  mergedMs: number,
  ghApi: ProjectCiGhApi = projectCiGhApi,
  kept: KeptRuns = { get: () => ({}), set: () => undefined },
): Promise<RunTimes> {
  const all: RunTimes[] = [];
  let finished = kept.get();
  for (const run of await listRuns(repo, branch, startMs, mergedMs, ghApi)) {
    const known = finished[run.id];
    // A run that was started again has a new `updated_at`.
    if (known && run.status === 'completed' && known.updatedAt === run.updated_at) {
      all.push(known);
      continue;
    }
    const times = timesOf(await listJobs(repo, run.id, ghApi), mergedMs);
    all.push(times);
    if (run.status !== 'completed' || !run.updated_at) continue;
    // Kept after each run, so a build that ends early goes on here.
    finished = { ...finished, [run.id]: { ...times, updatedAt: run.updated_at } };
    kept.set(finished);
  }
  return { running: all.flatMap((times) => times.running), queued: all.flatMap((times) => times.queued) };
}

function timesOf(jobs: readonly WorkflowJob[], mergedMs: number): RunTimes {
  const running: Interval[] = [];
  const queued: Interval[] = [];
  for (const job of jobs) {
    if (job.conclusion === 'skipped') continue;
    const createdAt = Date.parse(job.created_at);
    const completedAt = job.completed_at ? Date.parse(job.completed_at) : mergedMs;
    // Without a runner the job never started: GitHub still fills in started_at.
    const startedAt = job.runner_name && job.started_at ? Date.parse(job.started_at) : null;
    queued.push([createdAt, startedAt ?? completedAt]);
    if (startedAt !== null) running.push([startedAt, completedAt]);
  }
  return { running, queued };
}
