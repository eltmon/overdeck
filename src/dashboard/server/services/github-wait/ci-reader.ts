/**
 * PAN-6698 WI-6: fills the commit ring from GitHub, as caller `ci-repair`.
 *
 * Webhooks keep a covered repository's ring current, but only a runs read says
 * which suite is the CI workflow's, and the ring starts empty after a restart.
 * One read of the CI workflow's newest runs answers both for 20 commits. A
 * commit older than that list is read by its sha.
 *
 * Every read is single-flight and spaced per branch or commit, so any number of
 * waits on one branch costs the same as one.
 */
import { newestPushRuns } from '../../../../lib/ci/main-runs.js';
import { MAIN_CI_WORKFLOW_FILE, projectCiGhApi, type ProjectCiGhApi } from '../../../../lib/ci/project-ci-github.js';
import { resolveProjectForRepo } from '../../../../lib/ci/project-ci-observation.js';
import { appCoversRepo } from '../../../../lib/github-app-installations.js';
import { withNetworkLane } from '../../../../lib/network/network-call.js';
import { webhooksHealthy } from '../../../../lib/overdeck/pr-freshness.js';
import { type BranchRecord, ciSuitesOf, recordCiCheck, recordCommitSuite, readBranchRecord } from './commit-ring.js';

/** With no webhook to rely on, with the CI suite waited on not identified yet, or after a failed read. */
export const CI_POLL_MS = 60_000;
/** While a wait is held and webhooks deliver: repairs a dropped webhook. */
export const CI_HELD_REPAIR_MS = 10 * 60_000;
/** With no wait held and webhooks delivering: the cadence of the project CI refill. */
export const CI_IDLE_REPAIR_MS = 15 * 60_000;
/** What a webhook left open (a result to confirm, a suite to identify) is read at once, but never more often than this. */
export const CI_CONFIRM_SPACING_MS = 10_000;

interface WorkflowRun {
  name?: string | null;
  path?: string;
  head_sha?: string;
  check_suite_id?: number;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CiReaderDeps {
  ghApi?: ProjectCiGhApi;
  /** Whether webhooks keep this repository's default branch current. */
  webhookCovered?: (repository: string) => Promise<boolean>;
  /** Whether the GitHub state reader keeps this branch current; then only a single commit is read here. */
  keptCurrent?: (repository: string, branch: string) => boolean;
}

const lastRead = new Map<string, { at: number; failed: boolean }>();
const inFlight = new Map<string, Promise<void>>();

async function defaultWebhookCovered(repository: string): Promise<boolean> {
  if (!webhooksHealthy()) return false;
  const [owner = '', repo = ''] = repository.split('/');
  return appCoversRepo(owner, repo);
}

function isNotFound(error: unknown): boolean {
  const failure = error as { stderr?: unknown; message?: unknown } | null;
  return /HTTP 404/.test(`${String(failure?.stderr ?? '')} ${String(failure?.message ?? error)}`);
}

async function listRuns(ghApi: ProjectCiGhApi, path: string): Promise<WorkflowRun[]> {
  return ((await ghApi(path)) as { workflow_runs?: WorkflowRun[] }).workflow_runs ?? [];
}

function recordRuns(repository: string, branch: string, runs: readonly WorkflowRun[]): void {
  for (const run of runs) {
    if (!run.head_sha || run.check_suite_id == null) continue;
    recordCommitSuite(repository, branch, run.head_sha, {
      id: String(run.check_suite_id),
      status: run.status ?? 'queued',
      conclusion: run.conclusion ?? null,
      ...(run.name ? { name: run.name } : {}),
      ...(run.path ? { workflowPath: run.path } : {}),
      ...(run.html_url ? { htmlUrl: run.html_url } : {}),
      ...(run.created_at ? { createdAt: run.created_at } : {}),
      ...(run.updated_at ? { updatedAt: run.updated_at } : {}),
    }, Date.now());
  }
}

function isDefaultBranch(repository: string, branch: string): boolean {
  return resolveProjectForRepo(repository)?.branch === branch;
}

/** The branch's newest CI runs into the ring. The GitHub state reader calls it with a conditional `ghApi`, says how that one fails when nothing changed, and shares what it reads (PAN-7513). */
export async function readBranchRuns(repository: string, branch: string, ghApi: ProjectCiGhApi, isUnchanged?: (error: unknown) => boolean): Promise<void> {
  const at = Date.now();
  // The default branch's CI is its push runs; another branch's may be a PR's.
  const query = `branch=${encodeURIComponent(branch)}${isDefaultBranch(repository, branch) ? '&event=push' : ''}&per_page=20`;
  let hasCiWorkflow = true;
  let runs: WorkflowRun[];
  try {
    runs = isDefaultBranch(repository, branch)
      ? await newestPushRuns(repository, branch, ghApi, isUnchanged ? { shared: true, isUnchanged } : {})
      : await listRuns(ghApi, `repos/${repository}/actions/workflows/${MAIN_CI_WORKFLOW_FILE}/runs?${query}`);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    hasCiWorkflow = false;
    runs = await listRuns(ghApi, `repos/${repository}/actions/runs?${query}`);
  }
  recordRuns(repository, branch, runs);
  for (const sha of new Set(runs.map((run) => run.head_sha))) {
    // Without a CI workflow a busy commit's runs may continue past this page, so only a read by sha confirms it.
    if (sha && hasCiWorkflow) recordCiCheck(repository, branch, { sha, at });
  }
  recordCiCheck(repository, branch, { hasCiWorkflow, at });
}

async function readCommitRuns(repository: string, branch: string, sha: string, ghApi: ProjectCiGhApi): Promise<void> {
  const at = Date.now();
  const runs = await listRuns(ghApi, `repos/${repository}/actions/runs?head_sha=${sha}&per_page=20`);
  recordRuns(repository, branch, runs);
  recordCiCheck(repository, branch, { sha, at });
}

/** Run `read` unless one for `key` is running or ran less than `spacingMs` ago. Never rejects: a failed read is tried again after `CI_POLL_MS`. */
async function spaced(key: string, spacingMs: number, read: () => Promise<void>): Promise<void> {
  const running = inFlight.get(key);
  if (running) return running;
  const last = lastRead.get(key);
  if (last && Date.now() - last.at < (last.failed ? CI_POLL_MS : spacingMs)) return;
  const attempt = { at: Date.now(), failed: false };
  lastRead.set(key, attempt);
  const task = read()
    .catch((error: unknown) => {
      attempt.failed = true;
      console.warn(`[github-wait] ${key}: CI read failed: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, task);
  return task;
}

/**
 * True when the commit has a finished result only a fresh read can settle: a
 * cancelled CI run (was it replaced by a newer commit's?), or, in a repository
 * without a CI workflow, suites that may not be all of them.
 */
export function needsConfirmation(repository: string, branch: string, sha: string): boolean {
  const record = readBranchRecord(repository, branch);
  const commit = record?.commits.get(sha);
  if (!record || !commit) return false;
  const suites = ciSuitesOf(record, commit);
  if (suites.length === 0 || suites.some((suite) => suite.status !== 'completed')) return false;
  if (record.hasCiWorkflow !== false && !suites.some((suite) => suite.conclusion === 'cancelled')) return false;
  return suites.some((suite) => suite.recordedAt > (commit.checkedAt ?? 0));
}

/**
 * True when a webhook reported a suite since the last branch read that no read
 * has tied to a workflow. It may be the CI run that decides the branch, and
 * until a read says so the ring still answers with the previous verdict.
 */
export function hasUnidentifiedSuite(record: BranchRecord): boolean {
  if (record.hasCiWorkflow === false) return false;
  for (const commit of record.commits.values()) {
    for (const suite of commit.suites.values()) {
      if (suite.workflowPath === null && suite.recordedAt > (record.checkedAt ?? 0)) return true;
    }
  }
  return false;
}

/** Bring the branch, and the commit waited on, up to date if their last read is too old. */
export async function refreshCi(
  repository: string,
  branch: string,
  sha: string | undefined,
  options: { held: boolean },
  deps: CiReaderDeps = {},
): Promise<void> {
  const ghApi = deps.ghApi ?? projectCiGhApi;
  const branchKey = `${repository.toLowerCase()}@${branch}`;
  const before = readBranchRecord(repository, branch);
  const identified = (): boolean => {
    const record = readBranchRecord(repository, branch);
    const commit = sha === undefined ? undefined : record?.commits.get(sha);
    return Boolean(record && commit && ciSuitesOf(record, commit).length > 0);
  };

  const kept = deps.keptCurrent?.(repository, branch) === true;
  let interval = CI_POLL_MS;
  if (!kept && before?.checkedAt != null) {
    if (hasUnidentifiedSuite(before) || (sha !== undefined && needsConfirmation(repository, branch, sha))) {
      interval = CI_CONFIRM_SPACING_MS;
    } else if (isDefaultBranch(repository, branch) && await (deps.webhookCovered ?? defaultWebhookCovered)(repository)) {
      if (!options.held) interval = CI_IDLE_REPAIR_MS;
      else if (identified()) interval = CI_HELD_REPAIR_MS;
    }
  }
  if (!kept) await spaced(branchKey, interval, () => readBranchRuns(repository, branch, ghApi));

  const record = readBranchRecord(repository, branch);
  if (sha === undefined || !record || record.hasCiWorkflow === null) return;
  const commit = record.commits.get(sha);
  const confirm = needsConfirmation(repository, branch, sha);
  const stale = options.held && (commit?.checkedAt ?? 0) < (record.checkedAt ?? 0);
  if (confirm || stale || !identified()) {
    await spaced(`${branchKey}#${sha}`, confirm ? CI_CONFIRM_SPACING_MS : CI_POLL_MS, () => (
      // Somebody waits for this commit, so low-data mode does not refuse it.
      withNetworkLane('pulse', () => readCommitRuns(repository, branch, sha, ghApi))
    ));
  }
}

/** Keep a waited-on commit fresh until the returned function is called. */
export function holdCi(repository: string, branch: string, sha: string | undefined, deps: CiReaderDeps = {}): () => void {
  // A tick only asks whether a read is due; the spacing above decides.
  const timer = setInterval(() => void refreshCi(repository, branch, sha, { held: true }, deps), CI_CONFIRM_SPACING_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Tests only. */
export function resetCiReaderForTests(): void {
  lastRead.clear();
  inFlight.clear();
}
