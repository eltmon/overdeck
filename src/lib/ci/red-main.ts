/**
 * PAN-7272: is the default branch red, since which merges, and which test?
 *
 * Derived from GitHub on every read; nothing is stored. The verdict is the
 * newest push run of the CI workflow that ended in success or failure. A
 * cancelled run is no verdict (PAN-6765). A run whose failed jobs run again has
 * lost its own conclusion, so the attempt before it says that the branch is
 * still red.
 */
import { withoutAggregateChecks } from '../cloister/ci-check-run-failures.js';
import { newestPushRuns, type MainPushRun, type MainRunsOptions } from './main-runs.js';
import type { ProjectCiGhApi } from './project-ci-github.js';
import { RALLY_ID } from '../issue-id-pattern.js';

/** `created_at` says when the commit was pushed: a re-run keeps it. */
export type MainRun = MainPushRun;

/** Without a push or a new pull request for this long, nobody works on the branch (PAN-7331). */
export const QUIET_AFTER_MS = 7 * 24 * 60 * 60_000;

export interface RedMain {
  kind: 'red';
  sha: string;
  runId: number;
  url: string;
  /** The attempt that failed last. */
  attempt: number;
  /** An attempt before that one failed too. */
  again: boolean;
  /** The newest attempt of the run. Above `attempt` when that one runs now, or was cancelled. */
  runAttempt: number;
  /** A newer run has not finished. It holds the red commit too, so it gives the next verdict. */
  newerRun: boolean;
  /** Its failed jobs run again now. */
  rechecking: boolean;
  /** The newest green commit before it; null when the listed runs hold none. */
  lastGreenSha: string | null;
  /** The first red commit after the last green one: its run, and when it was pushed. */
  first: { sha: string; url: string; since: string | null };
  /** Nobody pushed and nobody opened a pull request in the last week. */
  quiet: boolean;
}

export interface MainCiState {
  verdict: RedMain | { kind: 'green'; sha: string } | { kind: 'unknown' };
  /** Runs that failed first and are green now: something in them is flaky. */
  recovered: MainRun[];
  /** Runs that failed before the green verdict, or before the red run: whatever was said about them is over. */
  settled: number[];
  /** A listed run has not finished, so the answer changes when it does. */
  unfinished?: boolean;
  /** The suites of those runs; null for a run that names none. */
  openSuites?: Array<string | null>;
  /** The commit of the newest listed run; null when there is none. */
  ciHead?: string | null;
}

const FAILED = new Set(['failure', 'timed_out']);

/** The runs come newest first. */
export async function readMainCiState(repo: string, branch: string, ghApi: ProjectCiGhApi, now = Date.now(), options: MainRunsOptions = {}): Promise<MainCiState> {
  const base = `repos/${repo}/actions`;
  const runs: MainRun[] = await newestPushRuns(repo, branch, ghApi, options);

  /** The attempt that failed before this unfinished or cancelled one, or null. */
  const failedBefore = async (run: MainRun, from = run.run_attempt ?? 1): Promise<number | null> => {
    for (let attempt = from - 1; attempt >= 1; attempt -= 1) {
      const { conclusion } = await ghApi(`${base}/runs/${run.id}/attempts/${attempt}`) as { conclusion?: string | null };
      if (conclusion && FAILED.has(conclusion)) return attempt;
      if (conclusion !== 'cancelled') return null;
    }
    return null;
  };

  const firstOf = (run: MainRun): RedMain['first'] => ({ sha: run.head_sha, url: run.html_url, since: run.created_at ?? null });
  let red: Omit<RedMain, 'lastGreenSha' | 'quiet'> | null = null;
  let verdict: MainCiState['verdict'] = { kind: 'unknown' };
  let newerRun = false;
  for (const run of runs) {
    const done = run.status === 'completed';
    if (done && run.conclusion === 'success') {
      verdict = red ? { ...red, lastGreenSha: run.head_sha, quiet: false } : { kind: 'green', sha: run.head_sha };
      break;
    }
    if (red) {
      if (done && FAILED.has(run.conclusion ?? '')) red.first = firstOf(run);
      continue;
    }
    const attempt = done && FAILED.has(run.conclusion ?? '') ? run.run_attempt ?? 1
      : !done || run.conclusion === 'cancelled' ? await failedBefore(run) : null;
    if (attempt !== null) red = { kind: 'red', sha: run.head_sha, runId: run.id, url: run.html_url, attempt, again: await failedBefore(run, attempt) !== null, runAttempt: run.run_attempt ?? 1, rechecking: !done, newerRun, first: firstOf(run) };
    else if (!done) newerRun = true;
  }
  if (red && verdict.kind === 'unknown') verdict = { ...red, lastGreenSha: null, quiet: false };
  if (verdict.kind === 'red') verdict.quiet = await nobodyWorks(repo, runs[0], ghApi, now);
  const current = verdict.kind === 'red' ? verdict.runId : null;
  const settled = verdict.kind === 'unknown' ? []
    : runs.filter((run) => run.id !== current && (FAILED.has(run.conclusion ?? '') || (run.run_attempt ?? 1) > 1)).map((run) => run.id);
  const open = runs.filter((run) => run.status !== 'completed').map((run) => (run.check_suite_id == null ? null : String(run.check_suite_id)));
  return { verdict, settled, ciHead: runs[0]?.head_sha ?? null, unfinished: open.length > 0, ...(open.length > 0 ? { openSuites: open } : {}), recovered: runs.filter((run) => run.status === 'completed' && run.conclusion === 'success' && (run.run_attempt ?? 1) > 1) };
}

/** False when it cannot be told: then the branch counts as active. */
async function nobodyWorks(repo: string, newest: MainRun | undefined, ghApi: ProjectCiGhApi, now: number): Promise<boolean> {
  const old = (at: string | undefined): boolean => now - Date.parse(at ?? '') > QUIET_AFTER_MS;
  if (!old(newest?.created_at)) return false;
  try {
    const [pr] = await ghApi(`repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=1`) as Array<{ created_at: string }>;
    return !pr || old(pr.created_at);
  } catch {
    return false;
  }
}

export interface FailedTest {
  job: string;
  /** Null when the log names no test, such as a failed build. */
  file: string | null;
  name: string | null;
}

/** The failed tests a Vitest or Playwright job log names, each once. */
export function failedTestsInLog(log: string): Array<{ file: string; name: string }> {
  const found = new Map<string, { file: string; name: string }>();
  for (const raw of log.split(/\r?\n/)) {
    // eslint-disable-next-line no-control-regex
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '').replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/, '').trim();
    const vitest = /^FAIL\s+(?:\|[^|]+\|\s+)?(\S+\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s+>\s+(.+))?$/.exec(line);
    const playwright = /^\d+\) (?:\[[^\]]+\] › )?(\S+\.(?:test|spec)\.[cm]?[jt]sx?):\d+:\d+ › (.+?)[\s─]*$/.exec(line);
    const match = vitest ?? playwright;
    if (!match?.[1]) continue;
    const test = { file: match[1], name: (match[2] ?? '').trim() };
    found.set(`${test.file} › ${test.name}`, test);
  }
  return [...found.values()];
}

const MAX_JOB_LOGS = 6;

/** What failed in one attempt of a run. A job whose log names no test stands for itself. */
export async function readFailedTests(
  repo: string, runId: number, attempt: number, ghApi: ProjectCiGhApi, readLog: (path: string) => Promise<string>,
): Promise<FailedTest[]> {
  const { jobs = [] } = await ghApi(`repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`) as { jobs?: Array<{ id: number; name: string; conclusion: string | null }> };
  const failed = await Promise.all(jobs.filter((job) => FAILED.has(job.conclusion ?? '')).slice(0, MAX_JOB_LOGS)
    .map(async (job) => ({ name: job.name, log: await readLog(`repos/${repo}/actions/jobs/${job.id}/logs`).catch(() => '') })));
  return withoutAggregateChecks(failed).flatMap(({ name: job, log }): FailedTest[] => {
    const tests = failedTestsInLog(log ?? '');
    return tests.length > 0 ? tests.map((test) => ({ job, ...test })) : [{ job, file: null, name: null }];
  });
}

export interface MainMerge {
  number: number;
  title: string;
  sha: string;
  /** How close its files are to a failed test: 2 the test itself, 1 beside it, 0 neither. */
  nearness: 0 | 1 | 2;
  /** `Overdeck-Conversation` trailers of its commits, newest first. */
  conversations: string[];
}

const MAX_MERGES = 20;
const folderOf = (file: string): string => file.slice(0, file.lastIndexOf('/') + 1).replace(/(?:__tests__|tests?)\/$/, '');
const stemOf = (file: string): string => file.slice(file.lastIndexOf('/') + 1).replace(/(?:\.(?:test|spec))?\.[cm]?[jt]sx?$/, '');

/** How close a merge's files are to the failed tests. A job log names a file from its package, so paths match by their end. */
export function nearnessOf(files: readonly string[], title: string, tests: readonly FailedTest[]): MainMerge['nearness'] {
  let near: MainMerge['nearness'] = 0;
  const issue = new RegExp(`^(?:${RALLY_ID}(?=:)|[A-Z][A-Z0-9]*-\\d+)`).exec(title)?.[0].toLowerCase();
  for (const { file: test } of tests) {
    if (!test) continue;
    if (files.some((file) => file === test || file.endsWith(`/${test}`))) return 2;
    const folder = folderOf(test);
    if ((issue && stemOf(test).toLowerCase().startsWith(`${issue}-`))
      || files.some((file) => stemOf(file) === stemOf(test) || (folder.includes('/') && folderOf(file).endsWith(folder)))) near = 1;
  }
  return near;
}

/** The merges since the last green commit: those near a failed test first, then the newest. */
export async function readMergesSince(repo: string, red: RedMain, tests: readonly FailedTest[], ghApi: ProjectCiGhApi): Promise<MainMerge[]> {
  const commits = red.lastGreenSha
    ? ((await ghApi(`repos/${repo}/compare/${red.lastGreenSha}...${red.sha}`)) as { commits?: Array<{ sha: string; commit: { message: string } }> }).commits ?? []
    : [await ghApi(`repos/${repo}/commits/${red.sha}`) as { sha: string; commit: { message: string } }];
  const merges = commits.reverse().flatMap(({ sha, commit }) => {
    const match = /^(.*) \(#(\d+)\)$/.exec(commit.message.split('\n')[0] ?? '');
    return match?.[1] ? [{ sha, title: match[1], number: Number(match[2]) }] : [];
  }).slice(0, MAX_MERGES);
  const read = await Promise.all(merges.map(async (merge) => {
    const [files, own] = await Promise.all([
      ghApi(`repos/${repo}/pulls/${merge.number}/files?per_page=100`).catch(() => []) as Promise<Array<{ filename: string }>>,
      ghApi(`repos/${repo}/pulls/${merge.number}/commits?per_page=100`).catch(() => []) as Promise<Array<{ commit: { message: string } }>>,
    ]);
    const conversations = own.reverse().flatMap(({ commit }) => [...commit.message.matchAll(/^Overdeck-Conversation:\s*(\S+)\s*$/gm)].map((match) => match[1]!));
    return { ...merge, nearness: nearnessOf(files.map((file) => file.filename), merge.title, tests), conversations: [...new Set(conversations)] };
  }));
  // A stable sort: merges of the same nearness stay newest first.
  return read.sort((a, b) => b.nearness - a.nearness);
}

/** An open pull request that says it repairs a red run. */
export interface MainRepair { branch: string; number: number; updatedAt: string }

/** The open pull requests that say they repair this red run. */
export async function readRepairs(repo: string, red: Pick<RedMain, 'runId'>, ghApi: ProjectCiGhApi): Promise<MainRepair[]> {
  const open = await ghApi(`repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=100`) as Array<{ number: number; updated_at: string; title: string; body: string | null; head: { ref: string; repo: { full_name: string } | null } }>;
  return open.filter((pr) => pr.head.repo?.full_name.toLowerCase() === repo.toLowerCase() && repairsMain(`${pr.title}\n${pr.body ?? ''}`, red))
    .map((pr) => ({ branch: pr.head.ref, number: pr.number, updatedAt: pr.updated_at }));
}

/** A repair that nobody touched for this long is no repair on its way (PAN-7478). */
export const LIVE_REPAIR_MS = 2 * 60 * 60_000;

/** True while somebody works on this repair: it moved in the last two hours, and since the branch is red. */
export function isLiveRepair(repair: Pick<MainRepair, 'updatedAt'>, red: Pick<RedMain, 'first'>, now: number): boolean {
  const updated = Date.parse(repair.updatedAt);
  const since = Date.parse(red.first.since ?? '');
  return now - updated <= LIVE_REPAIR_MS && !(updated < since);
}

/** True when a pull request says that it repairs this red run. */
export function repairsMain(text: string, red: Pick<RedMain, 'runId'>): boolean {
  return new RegExp(`(?<!\\d)${red.runId}(?!\\d)`).test(text) || /\brepairs main\b/i.test(text);
}
