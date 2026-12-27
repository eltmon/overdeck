/**
 * PAN-4534: the failing checks on a PR head, read from the head's check runs.
 *
 * The CI failure relay fires on the failing shard's `check_run` event, while
 * the workflow run is usually still `in_progress` (other jobs are running), so
 * a "completed failed workflow runs" lookup finds nothing and the agent got
 * feedback that named no failing test. Check runs conclude per job, so the
 * failing shard is visible at once. For each failing GitHub Actions job the
 * job log is fetched (retried with bounded backoff while GitHub has not
 * published it yet) and the Vitest failure section is extracted from it.
 * A Semgrep check (PAN-4592) gets its findings block instead.
 * See docs/PIPELINE-GATES.md, "CI failure feedback".
 */
import { printLines, take, type GhPick } from '../github-quota/gh-pick.js';
import { runGh } from '../github-quota/run-gh.js';
import { gitHubLocalState } from '../github-state/local-state.js';
import { hasSetupFailedLine, readSetupVerdict, type ActionsJob, type SetupVerdict } from './ci-setup-failure.js';

/** One failing check run on the head. */
export interface CheckRunFailure {
  name: string;
  /** The Actions job id (a GitHub Actions check run's id is its job id). */
  jobId?: number;
  /** Where a human reads the check: its details page. */
  url?: string;
  excerpt: string;
  /** PAN-7556: its setup failed at the network, or it only collects other jobs. */
  setup?: SetupVerdict;
}

interface GhCheckRun {
  id: number;
  name: string;
  conclusion: string | null;
  details_url?: string | null;
  html_url?: string | null;
  app?: { slug?: string } | null;
  check_suite?: { id?: number } | null;
}

/**
 * Check-run conclusions that are a failure of the job itself. `cancelled`,
 * `stale`, `action_required` and `startup_failure` say the job did not run to
 * a verdict (a superseded run is cancelled), so they are not reported.
 */
export const FAILED_CHECK_RUN_CONCLUSIONS: ReadonlySet<string> = new Set(['failure', 'timed_out']);

/** The pages of `gh api --paginate --slurp`, as one check run per line, without its `output`. */
const checkRunLines: GhPick = (pages) => printLines(checkRunsOf(pages).map((run) => (
  { app: { slug: run.app?.slug ?? null }, ...(run.check_suite ? { check_suite: take(run.check_suite, 'id') } : {}), ...take(run, 'id', 'name', 'conclusion', 'details_url', 'html_url') }
)));

const checkRunsOf = (pages: unknown): GhCheckRun[] => (pages as Array<{ check_runs: GhCheckRun[] }>).flatMap((page) => page.check_runs);

/**
 * The names of the failing check runs on `ref` (every page), or none when they
 * cannot be read. The relay compares job names with these to mark a failure
 * inherited from main.
 */
export async function listFailingCheckRunNames(owner: string, repo: string, ref: string): Promise<string[]> {
  try {
    const stdout = await gh(['api', '--paginate', '--slurp', `repos/${owner}/${repo}/commits/${ref}/check-runs?per_page=100`], {
      pick: (pages) => printLines(checkRunsOf(pages).filter((run) => FAILED_CHECK_RUN_CONCLUSIONS.has(run.conclusion ?? '')).map((run) => run.name)),
    });
    return stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Waits between one job's log reads: about two minutes per job (PAN-4534). */
export const JOB_LOG_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 40_000, 45_000] as const;

const EXCERPT_MAX_CHARS = 2_000;

async function gh(args: string[], options: { pick?: GhPick } = {}): Promise<string> {
  const { stdout } = await runGh(args, { caller: 'ci-feedback', timeout: 30_000, maxBuffer: 32 * 1024 * 1024, ...options });
  return stdout;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Drop an aggregate gate job (the `test` job that only echoes
 * `test-shard: failure`) when a job it aggregates failed too. A failing check
 * `X` goes only with evidence: another failing check is `X-…`, `X (…)` or
 * `X / …`, and X's own log reports that check's job as `<job>: failure`. A
 * same-prefix check that failed on its own, or one with no log, is kept.
 */
export function withoutAggregateChecks<T extends { name: string; log?: string }>(failures: T[]): T[] {
  const reportsFailure = (log: string | undefined, child: string) => {
    const job = child.replace(/ \(.*\)$/, '').split(' / ')[0]!;
    return log !== undefined && new RegExp(`(^|\\s)${job.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*failure`, 'm').test(log);
  };
  return failures.filter((failure) => !failures.some((other) => other !== failure
    && [`${failure.name}-`, `${failure.name} (`, `${failure.name} / `].some((prefix) => other.name.startsWith(prefix))
    && reportsFailure(failure.log, other.name)));
}

/**
 * The part of a job log that names the failure: from the first Vitest `FAIL`
 * line, through the `❯ file:line` frames, to the `Test Files … failed`
 * summary, at most ~2000 characters. A log with no Vitest failure gives its
 * tail, where a failing step's error is.
 */
export function extractTestFailureExcerpt(log: string, maxChars = EXCERPT_MAX_CHARS): string {
  return extractLogSection(log, /(^|\s)FAIL\s/, /Test Files\s.*\bfailed\b/, maxChars);
}

/**
 * From the first line matching `start` through the first later line matching
 * `end` (inclusive), at most `maxChars` with the `end` line kept. No `start`
 * line gives the log's tail.
 */
function extractLogSection(log: string, start: RegExp, end: RegExp, maxChars: number): string {
  // Actions prefixes every line with an ISO timestamp.
  const lines = log.split(/\r?\n/).map((line) => line.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/, ''));
  const first = lines.findIndex((line) => start.test(line));
  if (first < 0) return lines.join('\n').trim().slice(-maxChars).trim();
  const summary = lines.findIndex((line, index) => index > first && end.test(line));
  const section = lines.slice(first, summary >= 0 ? summary + 1 : undefined).join('\n').trim();
  if (section.length <= maxChars) return section;
  const summaryLine = summary >= 0 ? lines[summary]!.trim() : '';
  const head = section.slice(0, maxChars - summaryLine.length - 6).trimEnd();
  return summaryLine ? `${head}\n…\n${summaryLine}` : head;
}

/** PAN-4592: `semgrep`, `Semgrep OSS`, `semgrep / scan`, `semgrep (pr)`; not `semgrepx` or `run-semgrep`. */
export function isSemgrepCheckName(name: string | null | undefined): boolean {
  return typeof name === 'string' && /^semgrep(?![a-z0-9])/i.test(name.trim());
}

/**
 * PAN-4592: the part of a Semgrep job log that names the findings: from the
 * `N Code Finding(s)` box line through the `Ran N rule(s) on M file(s)` line,
 * at most ~2000 characters with the `Ran` line kept. A log with neither gives its tail.
 */
export function extractSemgrepFindingsExcerpt(log: string, maxChars = EXCERPT_MAX_CHARS): string {
  return extractLogSection(log, /\d+ Code Findings?/, /^\s*Ran \d+ rules? on \d+ files?/, maxChars);
}

/** A finished job's log never changes, and each failing shard of a head asks for all of them. By job id. */
const jobLogs = new Map<string, string>();
const MAX_JOB_LOGS = 60;
/** A longer log is not kept. */
const KEPT_LOG_CHARS = 400_000;

/** A job's log, retried while GitHub has not published it; '' when it never appears. */
async function readJobLog(owner: string, repo: string, jobId: number): Promise<string> {
  if (!gitHubLocalState()) return fetchJobLog(owner, repo, jobId);
  const key = `${owner}/${repo}#${jobId}`;
  const kept = jobLogs.get(key);
  if (kept !== undefined) return kept;
  const log = await fetchJobLog(owner, repo, jobId);
  if (log && log.length <= KEPT_LOG_CHARS) {
    jobLogs.set(key, log);
    if (jobLogs.size > MAX_JOB_LOGS) jobLogs.delete(jobLogs.keys().next().value!);
  }
  return log;
}

async function fetchJobLog(owner: string, repo: string, jobId: number): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const log = await gh(['api', `repos/${owner}/${repo}/actions/jobs/${jobId}/logs`]);
      if (log.trim()) return log;
    } catch { /* 404 until the job's log is published */ }
    const delay = JOB_LOG_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) return '';
    await sleep(delay);
  }
}

/**
 * PAN-7556: gives each job whose setup failed at the network, and each that only collects others, its verdict. The
 * steps of the jobs are read only when a log on the head has the line. A suite with a cancelled job gets no verdict:
 * a hung test ends so, and a rerun would run it again.
 */
async function withSetupVerdicts<T extends CheckRunFailure & { log?: string; suiteId?: number }>(
  owner: string, repo: string, failures: T[], checkRuns: readonly GhCheckRun[],
): Promise<T[]> {
  if (!failures.some(({ log }) => log && hasSetupFailedLine(log))) return failures;
  const cancelled = new Set(checkRuns.filter((run) => run.conclusion === 'cancelled').map((run) => run.check_suite?.id));
  return Promise.all(failures.map(async (failure) => {
    if (failure.jobId === undefined || !failure.log || cancelled.has(failure.suiteId)) return failure;
    try {
      const stdout = await gh(['api', `repos/${owner}/${repo}/actions/jobs/${failure.jobId}`], { pick: (job) => JSON.stringify(take(job as object, 'run_id', 'run_attempt', 'steps')) });
      return { ...failure, ...readSetupVerdict(JSON.parse(stdout) as ActionsJob, failure.log, failure.suiteId) };
    } catch (err) {
      console.warn(`[ci-failure-feedback] Could not read the steps of ${failure.name}: ${err instanceof Error ? err.message : String(err)}`);
      return failure;
    }
  }));
}

/**
 * The failing check runs on `headSha`, aggregates dropped, each Actions job
 * with its log excerpt. Null when the check runs cannot be read, so the
 * caller can fall back to its workflow-run lookup.
 */
export async function collectCheckRunFailures(owner: string, repo: string, headSha: string): Promise<CheckRunFailure[] | null> {
  let checkRuns: GhCheckRun[];
  try {
    // Every page: a commit can carry more than 100 check runs.
    // Only the fields used here: a check run's `output` text can run to 64 KB.
    const stdout = await gh(['api', '--paginate', '--slurp', `repos/${owner}/${repo}/commits/${headSha}/check-runs?per_page=100`], { pick: checkRunLines });
    checkRuns = stdout.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as GhCheckRun);
  } catch (err) {
    console.warn(`[ci-failure-feedback] Could not read check runs for ${headSha.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  const failing: Array<CheckRunFailure & { log?: string; suiteId?: number }> = [];
  for (const run of checkRuns.filter((candidate) => FAILED_CHECK_RUN_CONCLUSIONS.has(candidate.conclusion ?? ''))) {
    const isActionsJob = run.app?.slug === 'github-actions';
    const log = isActionsJob ? await readJobLog(owner, repo, run.id) : '';
    failing.push({
      name: run.name,
      ...(isActionsJob ? { jobId: run.id } : {}),
      ...(run.details_url || run.html_url ? { url: (run.details_url || run.html_url)! } : {}),
      excerpt: log ? (isSemgrepCheckName(run.name) ? extractSemgrepFindingsExcerpt(log) : extractTestFailureExcerpt(log)) : '',
      ...(log ? { log } : {}),
      ...(run.check_suite?.id ? { suiteId: run.check_suite.id } : {}),
    });
  }
  return (await withSetupVerdicts(owner, repo, withoutAggregateChecks(failing), checkRuns)).map(({ log: _log, suiteId, ...failure }) => (
    failure.setup ? { ...failure, setup: { ...failure.setup, jobIds: failing.flatMap((job) => (job.suiteId === suiteId && job.jobId !== undefined ? [job.jobId] : [])) } } : failure));
}
