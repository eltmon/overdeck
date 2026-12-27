/**
 * PAN-7556: a CI job whose setup failed at the network. No test ran, so the work agent has nothing to repair:
 * the CI failure relay (`ci-failure-feedback.ts`) holds such a failure and runs the job again once.
 *
 * A job says it with a step of its own, which runs only when a setup step before it failed for no known other reason.
 * That step alone proves nothing about the network, and log text alone can come from a test. So a verdict needs both:
 * the step ran, and the log of the setup step that failed names a network error.
 * See docs/PIPELINE-GATES.md, "CI failure feedback", and docs/BUILD.md, "Downloads and checkouts in CI".
 */
import { runGh } from '../github-quota/run-gh.js';

export const SETUP_FAILED_STEP = 'setup failed: network';
/** The step that only collects the results of other jobs. */
export const COLLECTOR_STEP = 'The jobs it needs passed';

export interface SetupVerdict {
  kind: 'setup' | 'collector';
  runId: number;
  attempt: number;
  suiteId?: number;
  /** Every failed job of the suite, also `test` and `lint`, which the list of failures leaves out. */
  jobIds?: number[];
}
/** `hold`: say nothing yet. `rerun`: the check suite has finished, so its failed jobs can run again. */
export type SetupDecision = 'report' | 'hold' | 'rerun';

/** The fields of `actions/jobs/{id}` that a verdict needs. */
export interface ActionsJob {
  run_id: number;
  run_attempt: number;
  steps?: Array<{ name: string; conclusion: string | null; started_at?: string | null; completed_at?: string | null }> | null;
}

/** The first line is `NETWORK_ERROR` of scripts/ci/install-deps.mjs; the rest is what git, curl, pip, apt and Node actions say. */
const NETWORK_ERRORS = [
  /(?:- |: |\berror |\bcode E|\bstatus(?: code)? )(?:403|408|429|5\d\d)\b|\b(?:ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ConnectionRefused|ConnectionClosed|FailedToOpenSocket)\b|socket hang up/,
  /Failed to connect|Could not resolve host|Temporary failure|Could not connect|Operation too slow|Connection timed out|Read timed out|Max retries exceeded|timed out after|curl: \((?:5|6|7|28|35|52|56)\)|RPC failed|fetch failed/,
];

export const namesNetworkError = (text: string): boolean => NETWORK_ERRORS.some((pattern) => pattern.test(text));

/** Actions puts an ISO time before every line of a job log. */
const LOG_LINE = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) ?(.*)$/;

/** Whether the log has the error of the step {@link SETUP_FAILED_STEP}. A test can print it too, so this only says that the job is worth a read. */
export function hasSetupFailedLine(log: string): boolean {
  return log.split(/\r?\n/).some((line) => (LOG_LINE.exec(line)?.[2] ?? line).startsWith(`##[error]${SETUP_FAILED_STEP}`));
}

/** What a step printed, from its start to its end, without the script that Actions prints first. A step's times have whole seconds. */
function stepOutput(log: string, from: string | null | undefined, to: string | null | undefined): string {
  const start = Date.parse(from ?? '');
  const end = Date.parse(to ?? '') + 1_000;
  let inScript = false;
  return log.split(/\r?\n/).flatMap((line) => {
    const [, at, text = ''] = LOG_LINE.exec(line) ?? [];
    if (text.startsWith('##[group]Run ')) inScript = true;
    const printed = !inScript;
    if (text === '##[endgroup]') inScript = false;
    const time = Date.parse(at ?? '');
    return printed && time >= start && time < end ? [text] : [];
  }).join('\n');
}

/** What the steps and the log of a failed job say: its verdict, with an excerpt for a setup failure. Null for any other failure. */
export function readSetupVerdict(job: ActionsJob, log: string, suiteId?: number): { setup: SetupVerdict; excerpt?: string } | null {
  const steps = job.steps ?? [];
  const failed = steps.find((step) => step.conclusion === 'failure');
  if (!failed) return null;
  const verdict = (kind: SetupVerdict['kind']): SetupVerdict => ({ kind, runId: job.run_id, attempt: job.run_attempt, ...(suiteId === undefined ? {} : { suiteId }) });
  if (failed.name === COLLECTOR_STEP) return { setup: verdict('collector') };
  if (!steps.some((step) => step.name === SETUP_FAILED_STEP && step.conclusion === 'success')) return null;
  // Only the step that failed: an install before it may have got over a network error of its own.
  const section = stepOutput(log, failed.started_at, failed.completed_at);
  if (!namesNetworkError(section)) return null;
  return { setup: verdict('setup'), excerpt: `${SETUP_FAILED_STEP}\n\n${failed.name}:\n${section.trim().slice(-1_900)}` };
}

/** What the relay does with the failed checks of a head. `finishedSuiteId` is the check suite whose end was just reported. */
export function decideSetupFailure(failures: readonly { setup?: SetupVerdict }[], finishedSuiteId?: number): SetupDecision {
  if (!isSetupFailure(failures) || failures.some(({ setup }) => setup!.attempt > 1)) return 'report';
  // GitHub refuses to run a run again while one of its jobs still runs.
  return failures.some(({ setup }) => setup!.kind === 'setup' && setup!.suiteId !== undefined && setup!.suiteId === finishedSuiteId) ? 'rerun' : 'hold';
}

/** Whether nothing else failed than setups, and the jobs that only collect them. */
export function isSetupFailure(failures: readonly { setup?: SetupVerdict }[]): boolean {
  return failures.every(({ setup }) => setup) && failures.some(({ setup }) => setup!.kind === 'setup');
}

/** Waits before each request for a rerun. */
const RERUN_DELAYS_MS = [0, 10_000, 30_000] as const;

/**
 * Runs the failed jobs of a run again, once: nothing is sent when the run is on its second attempt already, which
 * is also how a request whose answer was lost looks. Null when they run again, else why they do not.
 */
export async function rerunFailedJobsOnce(repo: string, runId: number): Promise<string | null> {
  const path = `repos/${repo}/actions/runs/${runId}`;
  const options = { caller: 'ci-repair', timeout: 20_000 } as const;
  const read = async () => JSON.parse((await runGh(['api', path], { ...options, pick: (run) => JSON.stringify({ attempt: (run as { run_attempt: number }).run_attempt, status: (run as { status: string }).status }) })).stdout) as { attempt: number; status: string };
  let reason = '';
  for (const delay of RERUN_DELAYS_MS) {
    if (delay > 0) await new Promise<void>((resolve) => { setTimeout(resolve, delay); });
    try {
      const run = await read();
      if (run.attempt > 1) return null;
      if (run.status !== 'completed') { reason = `run ${runId} is ${run.status}`; continue; }
      await runGh(['api', '--method', 'POST', `${path}/rerun-failed-jobs`], options);
      return null;
    } catch (err) {
      reason = (err instanceof Error ? err.message : String(err)).split('\n')[0]!;
    }
  }
  const last = await read().catch(() => null);
  return last && last.attempt > 1 ? null : reason;
}

/** The failed jobs that this process ran again. An event about one can still arrive afterwards, and GitHub may still list one. */
const ranAgain = new Set<number>();
export const wasRunAgain = (jobId: number | undefined): boolean => jobId !== undefined && ranAgain.has(jobId);

export const forgetRerunsForTests = (): void => ranAgain.clear();

/** Runs the failed jobs of the finished suite again. Null when they run, else why they do not. */
export async function rerunSetupFailures(repo: string, failures: readonly { setup?: SetupVerdict }[], finishedSuiteId: number): Promise<string | null> {
  const runs = new Set(failures.flatMap(({ setup }) => (setup?.suiteId === finishedSuiteId ? [setup.runId] : [])));
  for (const runId of runs) {
    const refused = await rerunFailedJobsOnce(repo, runId);
    if (refused) return refused;
  }
  for (const { setup } of failures) if (setup?.suiteId === finishedSuiteId) for (const jobId of setup.jobIds ?? []) ranAgain.add(jobId);
  return null;
}

/** Whether the agent already has the message about every run whose setup failed. One message covers all jobs of a run. */
export function isSetupFailureReported(failures: readonly { name: string; setup?: SetupVerdict }[], delivered: ReadonlySet<string>): boolean {
  const setups = failures.filter(({ setup }) => setup?.kind === 'setup');
  const reported = new Set(setups.filter(({ name }) => delivered.has(name)).map(({ setup }) => setup!.runId));
  return setups.every(({ setup }) => reported.has(setup!.runId));
}

/** The "Required action" of a feedback file about setup failures only. `refused`: why Overdeck could not run them again. */
export function setupFailureAction(repo: string, failures: readonly { setup?: SetupVerdict }[], refused?: string): string {
  const runs = [...new Set(failures.flatMap(({ setup }) => (setup?.kind === 'setup' ? [setup.runId] : [])))];
  return 'Your code is not at fault: change nothing for these jobs, unless this branch changes .github or .bun-version. '
    + `${refused ? `Overdeck could not run them again: ${refused}.` : 'This was not the first attempt.'} `
    + `Run them again with ${runs.map((run) => `\`gh run rerun ${run} --failed --repo ${repo}\``).join(' and ')}. `
    + 'If they fail the same way, raise it with `pan ask`.\n';
}

export function setupFailureMessage(issueId: string, failures: readonly { name: string; setup?: SetupVerdict }[], feedbackPath: string): string {
  const jobs = failures.filter(({ setup }) => setup?.kind === 'setup').map(({ name }) => name).join(', ');
  return `SPECIALIST FEEDBACK: ci-monitor: the setup of ${jobs} failed at the network for ${issueId}. No test ran.\n\nMUST READ: ${feedbackPath}`;
}
