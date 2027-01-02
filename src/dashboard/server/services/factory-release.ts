/**
 * PAN-6518: verify a deployed revision and turn a failed release into a hold,
 * a regression draft and one notification.
 *
 * Role: {@link verifyRelease} joins one GitHub deployment to the exact
 * deployed revision, its environment and the merged changes (by git ancestry,
 * factory-release-git.ts), runs the environment's release checks
 * (factory-release-checks.ts) and stores everything in the release store
 * (factory-release-store.ts). {@link handleDeploymentStatus} is the
 * `deployment_status` webhook dispatch.
 *
 * Trust rules:
 * - The webhook is only a wake-up. It names the repository and the deployment
 *   ID; every recorded value is read again from the forge with `runGh`, so
 *   redeliveries in any order give the same result. No value of the webhook
 *   body is stored, and green CI never makes a deployment `deployed` (D-2).
 * - Probe targets come only from projects.yaml (`verification.release`).
 *   `environment_url`, `log_url` and `target_url` are never fetched (NFR-4).
 * - By default this feature runs no rollback and leaves a hold in place after a
 *   later check passes, because that does not prove that the cause is gone
 *   (`release.components` does run a configured rollback). A failure
 *   places a hold on automatic promotion, writes a regression draft and links
 *   the project's recovery instructions; rollback and resuming promotion need
 *   the operator (D-16).
 *
 * Side effects (D-11 step 7) happen only for the newest terminal deployment of
 * the environment and only when the derived state differs from the snapshot's
 * `effects.state`, so a duplicate event or a recheck that fails again notifies
 * nobody twice. Each effect is idempotent on its own (hold and draft `wx`,
 * keyed activity ID), so a restart between them repeats them safely.
 */

import { randomUUID } from 'node:crypto';
import { emitActivityEntryOncePortable } from '../../../lib/activity-logger.js';
import {
  findEnvironment,
  resolveReleaseVerificationConfig,
  runReleaseChecks,
  type CheckResult,
  type ReleaseCheckDeps,
  type ReleaseEnvironmentConfig,
} from '../../../lib/cloister/factory-release-checks.js';
import { changesBetween, fetchBaseBranch, isAncestor, type GitRunner, type ReleaseChange } from '../../../lib/cloister/factory-release-git.js';
import {
  acquireReleaseLock,
  currentDeployment,
  deriveDeploymentState,
  listCheckRuns,
  listSnapshots,
  mergeStatuses,
  newestTerminalDeployment,
  placeReleaseHold,
  readReleaseHold,
  readSnapshot,
  writeCheckRun,
  writeRegressionDraft,
  writeSnapshot,
  type CheckRun,
  type DeploymentSnapshot,
  type DeploymentState,
  type DeploymentStatusState,
  type ForgeDeploymentStatus,
  type ReleaseCorrelation,
  type ReleaseStatus,
} from '../../../lib/cloister/factory-release-store.js';
import { resolveProjectForRepo } from '../../../lib/ci/project-ci-observation.js';
import { withGitHubEvent } from '../../../lib/github-quota/event.js';
import { runGh } from '../../../lib/github-quota/run-gh.js';
import { defaultBranchForRepo } from '../../../lib/project-repos.js';
import { getProjectSync, resolveProjectFromIssueSync, type ProjectConfig } from '../../../lib/projects.js';
import { redactSensitiveText } from '../../../lib/secret-redaction.js';
import type { TrustedScenario } from '../../../lib/xbrief/factory-cases.js';

export interface ForgeDeployment {
  id: number;
  sha: string;
  ref: string;
  environment: string;
  createdAt: string;
  repo: string;
  statuses: ForgeDeploymentStatus[];
}

export interface VerifyReleaseDeps {
  project?: (key: string) => ProjectConfig | null;
  readDeployment?: (repo: string, id: number) => Promise<ForgeDeployment>;
  listDeploymentIds?: (repo: string, environment: string) => Promise<number[]>;
  git?: GitRunner;
  checks?: ReleaseCheckDeps;
  emitOnce?: typeof emitActivityEntryOncePortable;
  now?: () => Date;
  uuid?: () => string;
  readPullRequest?: (issueId: string) => Promise<{ mergeCommit?: string | null } | null>;
  /** `owner/repo` → project key; default `resolveProjectForRepo`. */
  resolveRepo?: (fullName: string) => string | null;
  /** Issue ID → project key; default `resolveProjectFromIssueSync`. */
  issueProject?: (issueId: string) => string | null;
}

export type VerifyReleaseResult =
  | { status: 'disabled' | 'unsupported-layout' | 'ignored' }
  | { status: 'unavailable'; reason: string }
  | { status: 'refused'; reason: 'in-flight' }
  | { status: DeploymentState; reason: string; superseded: boolean; snapshot: DeploymentSnapshot; checkRun?: CheckRun };

export interface RegressionDraft {
  version: 1;
  status: 'draft';
  projectKey: string;
  environment: string;
  deploymentId: number;
  sha: string;
  checkRunId: string | null;
  createdAt: string;
  scenario: TrustedScenario;
  trace: {
    failing: CheckResult[];
    deploymentStatus: { state: DeploymentStatusState; description: string | null; logUrl: string | null } | null;
    changes: ReleaseChange[];
  };
  recoveryUrl: string | null;
  adopt: string;
}

const SHA_PATTERN = /^[0-9a-f]{40}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const STATUS_STATES: ReadonlySet<string> = new Set(['queued', 'pending', 'in_progress', 'success', 'failure', 'error', 'inactive']);
const MAX_TEXT_CHARS = 500;
const ADOPT_TEXT =
  'Add this scenario to .pan/scenarios.json on the base branch through a reviewed pull request, write its runner, and reference it from the fix\'s plan.';

type Resolved = Required<Omit<VerifyReleaseDeps, 'git' | 'checks'>> & Pick<VerifyReleaseDeps, 'git' | 'checks'>;

// ---------------------------------------------------------------------------
// Forge reads (runGh)
// ---------------------------------------------------------------------------

function positiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error(`invalid ${field}`);
  return value;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') throw new Error(`invalid ${field}`);
  return value;
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? redactSensitiveText(value).slice(0, MAX_TEXT_CHARS) : null;
}

/** `owner/repo` from a deployment's `repository_url` (`https://api.github.com/repos/<owner>/<repo>`). */
function repoFromUrl(value: unknown): string {
  const match = typeof value === 'string' ? /\/repos\/([^/]+\/[^/]+)$/.exec(value) : null;
  if (!match || !REPO_PATTERN.test(match[1])) throw new Error('invalid repository_url');
  return match[1];
}

/** Validates the forge's JSON for one deployment and its statuses; anything unexpected rejects. */
export function parseForgeDeployment(deploymentJson: unknown, statusesJson: unknown): ForgeDeployment {
  const raw = deploymentJson as Record<string, unknown> | null;
  if (typeof raw !== 'object' || raw === null) throw new Error('invalid deployment');
  const sha = text(raw.sha, 'sha').toLowerCase();
  if (!SHA_PATTERN.test(sha)) throw new Error('invalid sha');
  if (!Array.isArray(statusesJson)) throw new Error('invalid statuses');
  const statuses = statusesJson.map((entry): ForgeDeploymentStatus => {
    const status = entry as Record<string, unknown> | null;
    if (typeof status !== 'object' || status === null) throw new Error('invalid status');
    if (typeof status.state !== 'string' || !STATUS_STATES.has(status.state)) throw new Error('invalid status state');
    return {
      id: positiveInteger(status.id, 'status id'),
      state: status.state as DeploymentStatusState,
      createdAt: text(status.created_at, 'status created_at'),
      description: optionalText(status.description),
      logUrl: optionalText(status.log_url),
    };
  });
  return {
    id: positiveInteger(raw.id, 'deployment id'),
    sha,
    ref: optionalText(raw.ref) ?? '',
    environment: text(raw.environment, 'environment').slice(0, 100),
    createdAt: text(raw.created_at, 'created_at'),
    repo: repoFromUrl(raw.repository_url),
    statuses: statuses.sort((a, b) => a.id - b.id),
  };
}

async function ghJson(path: string): Promise<unknown> {
  const { stdout } = await runGh(['api', path], { caller: 'lifecycle' });
  return JSON.parse(stdout) as unknown;
}

async function defaultReadDeployment(repo: string, id: number): Promise<ForgeDeployment> {
  if (!REPO_PATTERN.test(repo)) throw new Error('invalid repository');
  positiveInteger(id, 'deployment id');
  const deployment = await ghJson(`repos/${repo}/deployments/${id}`);
  const statuses = await ghJson(`repos/${repo}/deployments/${id}/statuses?per_page=100`);
  return parseForgeDeployment(deployment, statuses);
}

async function defaultListDeploymentIds(repo: string, environment: string): Promise<number[]> {
  if (!REPO_PATTERN.test(repo)) throw new Error('invalid repository');
  const list = await ghJson(`repos/${repo}/deployments?environment=${encodeURIComponent(environment)}&per_page=10`);
  if (!Array.isArray(list)) throw new Error('invalid deployment list');
  return list.map((entry) => positiveInteger((entry as { id?: unknown } | null)?.id, 'deployment id'));
}

function resolveDeps(deps: VerifyReleaseDeps): Resolved {
  return {
    project: deps.project ?? getProjectSync,
    readDeployment: deps.readDeployment ?? defaultReadDeployment,
    listDeploymentIds: deps.listDeploymentIds ?? defaultListDeploymentIds,
    emitOnce: deps.emitOnce ?? emitActivityEntryOncePortable,
    now: deps.now ?? (() => new Date()),
    uuid: deps.uuid ?? randomUUID,
    readPullRequest: deps.readPullRequest ?? defaultReadPullRequest,
    resolveRepo: deps.resolveRepo ?? ((fullName) => resolveProjectForRepo(fullName)?.projectKey ?? null),
    issueProject: deps.issueProject ?? ((issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null),
    git: deps.git,
    checks: deps.checks,
  };
}

async function defaultReadPullRequest(issueId: string): Promise<{ mergeCommit?: string | null } | null> {
  const [{ readPullRequestWithRetry }, { fetchIssuePullRequest }] = await Promise.all([
    import('../../../lib/lifecycle/dod-pr-read.js'),
    import('../../../lib/overdeck/pull-requests.js'),
  ]);
  const pr = await readPullRequestWithRetry(fetchIssuePullRequest, issueId);
  if (!pr) return null;
  // The forge answers the merge commit as a SHA string or as `{ oid }`.
  const merge = pr.mergeCommit;
  return { mergeCommit: typeof merge === 'string' ? merge : (merge?.oid ?? null) };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function newestStatus(snapshot: DeploymentSnapshot): ForgeDeploymentStatus | null {
  let newest: ForgeDeploymentStatus | null = null;
  for (const status of snapshot.statuses) if (!newest || status.id > newest.id) newest = status;
  return newest;
}

function newestStatusId(statuses: readonly ForgeDeploymentStatus[]): number {
  return statuses.reduce((max, status) => Math.max(max, status.id), 0);
}

function sha7(sha: string): string {
  return sha.slice(0, 7);
}

function sanitizeId(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9-]/g, '-');
}

function describeCheck(result: CheckResult, environment: ReleaseEnvironmentConfig): string {
  const check = environment.checks.find((c) => c.id === result.id);
  if (!check) return `${result.method} ${result.url} passes`;
  let expected = `${check.method} ${redactSensitiveText(check.url)} returns ${check.expectStatus}`;
  if (check.expectBody !== null) expected += ` and contains ${check.expectBody}`;
  if (check.revisionHeader !== null) expected += ` with ${check.revisionHeader} naming the deployed revision`;
  return expected;
}

/** D-14: a proposed protected scenario plus the redacted trace of the failure. Overdeck never writes it to .pan/scenarios.json. */
export function buildRegressionDraft(input: {
  snapshot: DeploymentSnapshot;
  checkRun: CheckRun | null;
  environment: ReleaseEnvironmentConfig;
  now: Date;
}): RegressionDraft {
  const { snapshot, checkRun, environment } = input;
  const failing = checkRun?.outcome === 'failed' ? checkRun.results.filter((result) => result.outcome === 'fail') : [];
  const first = failing[0] ?? null;
  const subject = first ? first.id : 'deploy';
  const id = sanitizeId(`release-${snapshot.environment}-${subject}`);
  const status = newestStatus(snapshot);
  return {
    version: 1,
    status: 'draft',
    projectKey: snapshot.projectKey,
    environment: snapshot.environment,
    deploymentId: snapshot.deploymentId,
    sha: snapshot.sha,
    checkRunId: first ? (checkRun?.checkRunId ?? null) : null,
    createdAt: input.now.toISOString(),
    scenario: {
      id,
      title: first
        ? `${snapshot.environment}: ${first.id} after release ${sha7(snapshot.sha)}`
        : `${snapshot.environment}: deploy of release ${sha7(snapshot.sha)}`,
      version: '1',
      expected: first
        ? describeCheck(first, environment)
        : `The ${snapshot.environment} deployment of ${sha7(snapshot.sha)} reports success`,
      owner: null,
      criticality: 'critical',
      environment: snapshot.environment,
      runner: { path: `tests/acceptance/${id}.mjs` },
    },
    trace: {
      failing,
      deploymentStatus: status ? { state: status.state, description: status.description, logUrl: status.logUrl } : null,
      changes: snapshot.correlation?.changes ?? [],
    },
    recoveryUrl: environment.recoveryUrl,
    adopt: ADOPT_TEXT,
  };
}

async function computeCorrelation(
  project: ProjectConfig,
  snapshot: DeploymentSnapshot,
  git: GitRunner | undefined,
): Promise<ReleaseCorrelation> {
  const baseBranch = defaultBranchForRepo(project, project.path);
  const earlier = (await listSnapshots(snapshot.projectKey)).filter((s) => s.deploymentId < snapshot.deploymentId);
  const previousSha = currentDeployment(earlier, snapshot.environment)?.sha ?? null;
  const fetched = await fetchBaseBranch(project.path, baseBranch, git);
  // A failed fetch leaves onBase null (never false), so the next call recomputes it.
  const onBase = fetched ? await isAncestor(project.path, snapshot.sha, `origin/${baseBranch}`, git) : null;
  const correlation: ReleaseCorrelation = { baseBranch, onBase, previousSha, changes: [], truncated: false };
  if (!fetched) correlation.error = 'git fetch failed';
  if (onBase === true) {
    try {
      const { changes, truncated } = await changesBetween(project.path, previousSha, snapshot.sha, git);
      correlation.changes = changes;
      correlation.truncated = truncated;
    } catch (error) {
      correlation.error = error instanceof Error ? error.message : String(error);
    }
  }
  return correlation;
}

// ---------------------------------------------------------------------------
// Side effects (D-12, D-13)
// ---------------------------------------------------------------------------

function failureReasonText(reason: string, checkRun: CheckRun | null): string {
  if (!checkRun || checkRun.outcome !== 'failed') return reason;
  const failing = checkRun.results.filter((result) => result.outcome === 'fail').map((result) => `${result.id} ${result.reason ?? 'failed'}`);
  return failing.length > 0 ? failing.join(', ') : reason;
}

async function applyFailed(
  ctx: { projectKey: string; hold: boolean; environment: ReleaseEnvironmentConfig; deps: Resolved },
  snapshot: DeploymentSnapshot,
  checkRun: CheckRun | null,
  reason: string,
): Promise<void> {
  const { projectKey, environment, deps } = ctx;
  const now = deps.now();
  const reasonText = failureReasonText(reason, checkRun);
  const summary = `Release failed in ${snapshot.environment} at ${sha7(snapshot.sha)}: ${reasonText}`;
  if (ctx.hold) {
    await placeReleaseHold({
      projectKey,
      environment: snapshot.environment,
      deploymentId: snapshot.deploymentId,
      sha: snapshot.sha,
      reason,
      summary,
      placedAt: now.toISOString(),
    });
  }
  await writeRegressionDraft(projectKey, snapshot.deploymentId, buildRegressionDraft({ snapshot, checkRun, environment, now }));

  const changes = snapshot.correlation?.changes ?? [];
  const withIssue = changes.filter((change) => change.issueId !== null);
  const details = [
    changes.length > 0
      ? `Changes in this release:\n${changes.map((change) => `- ${sha7(change.sha)} ${change.subject}`).join('\n')}`
      : 'Changes in this release: none recorded.',
    environment.recoveryUrl
      ? `Recovery instructions: ${environment.recoveryUrl}`
      : `No recovery instructions configured: set verification.release.environments.${snapshot.environment}.recovery_url.`,
    `Inspect: pan rollout show ${projectKey} ${snapshot.deploymentId}`,
    `Resume automatic merges: pan rollout clear-hold ${projectKey} --reason "…"`,
    'Overdeck does not roll back. Roll back with your own deploy access, following the recovery instructions.',
  ].join('\n\n');
  await deps.emitOnce({
    id: `release-failed:${projectKey}:${snapshot.deploymentId}`,
    source: 'dashboard',
    level: 'error',
    audience: 'feed',
    desktop: true,
    message:
      `Release failed in ${snapshot.environment} for ${projectKey} at ${sha7(snapshot.sha)}: ${reasonText}.` +
      (ctx.hold ? ` Automatic merges for ${projectKey} are held.` : ''),
    details,
    ...(withIssue.length === 1 && withIssue[0].issueId ? { issueId: withIssue[0].issueId } : {}),
  });
}

async function applyUnknownOrVerified(
  ctx: { projectKey: string; deps: Resolved },
  snapshot: DeploymentSnapshot,
  state: 'unknown' | 'verified',
  reason: string,
): Promise<void> {
  const { projectKey, deps } = ctx;
  if (state === 'unknown') {
    await deps.emitOnce({
      id: `release-unknown:${projectKey}:${snapshot.deploymentId}`,
      source: 'dashboard',
      level: 'warn',
      audience: 'feed',
      message: `Release in ${snapshot.environment} for ${projectKey} at ${sha7(snapshot.sha)} could not be verified: ${reason}.`,
      details: `Inspect: pan rollout show ${projectKey} ${snapshot.deploymentId}\n\nRun the checks again: pan rollout recheck ${projectKey} ${snapshot.deploymentId}`,
    });
    return;
  }
  const hold = await readReleaseHold(projectKey).catch(() => null);
  await deps.emitOnce({
    id: `release-verified:${projectKey}:${snapshot.deploymentId}`,
    source: 'dashboard',
    level: 'success',
    audience: 'feed',
    message:
      `Release verified in ${snapshot.environment} for ${projectKey} at ${sha7(snapshot.sha)}.` +
      (hold
        ? ` The release hold on ${projectKey} is still active. Clear it with pan rollout clear-hold ${projectKey} --reason "…".`
        : ''),
  });
}

// ---------------------------------------------------------------------------
// verifyRelease (D-11)
// ---------------------------------------------------------------------------

interface ApplyContext {
  project: ProjectConfig;
  projectKey: string;
  hold: boolean;
  environment: ReleaseEnvironmentConfig;
  trigger: 'deployment' | 'recheck';
  mode: 'full' | 'record-only';
  deps: Resolved;
}

/** Steps 5–7 of D-11 for one forge read. */
async function applyDeployment(ctx: ApplyContext, deployment: ForgeDeployment): Promise<VerifyReleaseResult> {
  const { projectKey, environment, deps } = ctx;
  const previous = await readSnapshot(projectKey, deployment.id);
  let snapshot = mergeStatuses(previous, {
    version: 1,
    projectKey,
    repo: deployment.repo,
    deploymentId: deployment.id,
    environment: deployment.environment,
    sha: deployment.sha,
    ref: deployment.ref,
    createdAt: deployment.createdAt,
    statuses: deployment.statuses,
    correlation: null,
    effects: null,
    observedAt: deps.now().toISOString(),
  });
  if (!snapshot.correlation || snapshot.correlation.onBase === null) {
    snapshot = { ...snapshot, correlation: await computeCorrelation(ctx.project, snapshot, deps.git) };
  }
  await writeSnapshot(snapshot);

  const checkRuns = await listCheckRuns(projectKey, deployment.id);
  const snapshots = await listSnapshots(projectKey);
  const newestTerminal = newestTerminalDeployment(snapshots, snapshot.environment);
  const superseded = newestTerminal !== null && newestTerminal.deploymentId > snapshot.deploymentId;

  if (ctx.mode === 'record-only') {
    const { state, reason } = deriveDeploymentState(snapshot, checkRuns, environment.checks.length);
    return { status: state, reason, superseded, snapshot };
  }

  // Step 6: start a check run.
  let checkRun: CheckRun | undefined;
  const newest = newestStatus(snapshot);
  const startCheck =
    snapshot.statuses.some((status) => status.state === 'success') &&
    newest?.state !== 'failure' &&
    newest?.state !== 'error' &&
    snapshot.correlation?.onBase === true &&
    currentDeployment(snapshots, snapshot.environment)?.deploymentId === snapshot.deploymentId &&
    (ctx.trigger === 'recheck' || checkRuns.length === 0) &&
    (environment.invalid !== null || environment.checks.length > 0);
  if (startCheck) {
    const startedAt = deps.now().toISOString();
    const run = await runReleaseChecks(environment, snapshot.sha, deps.checks);
    const previousRun = checkRuns.at(-1);
    checkRun = {
      version: 1,
      checkRunId: deps.uuid(),
      ...(ctx.trigger === 'recheck' && previousRun ? { replayOf: previousRun.checkRunId } : {}),
      projectKey,
      deploymentId: snapshot.deploymentId,
      environment: snapshot.environment,
      sha: snapshot.sha,
      trigger: ctx.trigger,
      outcome: run.outcome,
      ...(run.reason ? { reason: run.reason } : {}),
      results: run.results,
      startedAt,
      finishedAt: deps.now().toISOString(),
    };
    await writeCheckRun(checkRun);
    checkRuns.push(checkRun);
  }

  // Step 7: derive the state; side effects only for the newest terminal deployment, once per state.
  const { state, reason } = deriveDeploymentState(snapshot, checkRuns, environment.checks.length);
  const isNewestTerminal = newestTerminal?.deploymentId === snapshot.deploymentId;
  if (isNewestTerminal && state !== snapshot.effects?.state) {
    const newestRun = checkRuns.at(-1) ?? null;
    if (state === 'failed') {
      await applyFailed(ctx, snapshot, reason === 'deployment-failed' ? null : newestRun, reason);
    } else if (state === 'unknown' || state === 'verified') {
      await applyUnknownOrVerified(ctx, snapshot, state, reason);
    }
    snapshot = { ...snapshot, effects: { state, appliedAt: deps.now().toISOString() } };
    await writeSnapshot(snapshot);
  }
  return { status: state, reason, superseded, snapshot, ...(checkRun ? { checkRun } : {}) };
}

function readFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactSensitiveText(message).slice(0, 200);
}

/** D-11: verify one deployment. See the module header for the trust rules. */
export async function verifyRelease(
  input: { projectKey: string; repo: string; deploymentId: number; trigger?: 'deployment' | 'recheck'; mode?: 'full' | 'record-only' },
  deps: VerifyReleaseDeps = {},
): Promise<VerifyReleaseResult> {
  const resolved = resolveDeps(deps);
  // Step 1: no forge read, no git, no file when the capability is off.
  const project = resolved.project(input.projectKey);
  const config = resolveReleaseVerificationConfig(project);
  if (!config.enabled || !project) {
    return { status: !config.enabled && config.reason === 'unsupported-layout' ? 'unsupported-layout' : 'disabled' };
  }

  // Step 2: read the deployment from the forge.
  let deployment: ForgeDeployment;
  try {
    deployment = await resolved.readDeployment(input.repo, input.deploymentId);
  } catch (error) {
    return { status: 'unavailable', reason: readFailure(error) };
  }
  const repo = input.repo.toLowerCase();
  if (
    deployment.repo.toLowerCase() !== repo ||
    (project.github_repo ?? '').toLowerCase() !== repo ||
    deployment.id !== input.deploymentId
  ) {
    return { status: 'unavailable', reason: 'repository-mismatch' };
  }

  // Step 3: only configured environments are tracked.
  const environment = findEnvironment(config, deployment.environment);
  if (!environment) return { status: 'ignored' };

  // Step 4: single flight per deployment.
  const lock = await acquireReleaseLock(input.projectKey, input.deploymentId);
  if (!lock) return { status: 'refused', reason: 'in-flight' };

  const ctx: ApplyContext = {
    project,
    projectKey: input.projectKey,
    hold: config.hold,
    environment,
    trigger: input.trigger ?? 'deployment',
    mode: input.mode ?? 'full',
    deps: resolved,
  };
  try {
    let result = await applyDeployment(ctx, deployment);
    // Step 8: a status that arrived while the lock was held is applied before the lock is released.
    if (ctx.mode === 'full' && 'snapshot' in result) {
      const reread = await resolved.readDeployment(input.repo, input.deploymentId).catch(() => null);
      if (reread && reread.id === input.deploymentId && newestStatusId(reread.statuses) > newestStatusId(result.snapshot.statuses)) {
        const again = await applyDeployment({ ...ctx, trigger: 'deployment' }, reread);
        if ('snapshot' in again && !again.checkRun && result.checkRun) result = { ...again, checkRun: result.checkRun };
        else result = again;
      }
    }
    return result;
  } finally {
    await lock.release();
  }
}

/**
 * The `deployment_status` webhook dispatch. Reads only `repository.full_name`
 * and `deployment.id` from the payload; null for anything else or an
 * untracked repository. An unavailable forge read emits one warning entry.
 */
export async function handleDeploymentStatus(payload: unknown, deps: VerifyReleaseDeps = {}): Promise<VerifyReleaseResult | null> {
  const body = payload as { repository?: { full_name?: unknown }; deployment?: { id?: unknown } } | null;
  const fullName = body?.repository?.full_name;
  const deploymentId = body?.deployment?.id;
  if (typeof fullName !== 'string' || !REPO_PATTERN.test(fullName)) return null;
  if (typeof deploymentId !== 'number' || !Number.isSafeInteger(deploymentId) || deploymentId <= 0) return null;
  const resolved = resolveDeps(deps);
  const projectKey = resolved.resolveRepo(fullName);
  if (!projectKey) return null;
  // PAN-7796: GitHub says this once, so the limit of a start must not refuse its reads.
  const result = await withGitHubEvent('verification', `deployment ${deploymentId} of ${fullName}`, () =>
    verifyRelease({ projectKey, repo: fullName, deploymentId, trigger: 'deployment' }, deps));
  if (result.status === 'unavailable') {
    await resolved.emitOnce({
      id: `release-unavailable:${projectKey}:${deploymentId}`,
      source: 'dashboard',
      level: 'warn',
      audience: 'feed',
      message: `Could not read deployment ${deploymentId} of ${fullName} from GitHub (${result.reason}). Run pan rollout sync ${projectKey} to retry.`,
    });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Recheck, sync and issue status (W5)
// ---------------------------------------------------------------------------

/** A new check run for a stored deployment, started by the operator; earlier check runs stay. */
export async function recheckRelease(projectKey: string, deploymentId: number, deps: VerifyReleaseDeps = {}): Promise<VerifyReleaseResult> {
  const project = resolveDeps(deps).project(projectKey);
  return verifyRelease({ projectKey, repo: project?.github_repo ?? '', deploymentId, trigger: 'recheck' }, deps);
}

export interface SyncEntry {
  deploymentId: number;
  environment: string;
  result: VerifyReleaseResult;
}

/**
 * D-11a: record the newest 10 deployments of every configured environment
 * (oldest first, record-only), then verify only the newest terminal one of
 * each environment. An old failure followed by a newer success therefore gets
 * no hold, no draft and no notification. A failed list is one `unavailable`
 * entry with deployment ID 0.
 */
export async function syncReleases(projectKey: string, deps: VerifyReleaseDeps = {}): Promise<SyncEntry[]> {
  const resolved = resolveDeps(deps);
  const project = resolved.project(projectKey);
  const config = resolveReleaseVerificationConfig(project);
  if (!config.enabled || !project?.github_repo) return [];
  const repo = project.github_repo;
  const entries: SyncEntry[] = [];
  for (const environment of config.environments) {
    let ids: number[];
    try {
      ids = [...new Set(await resolved.listDeploymentIds(repo, environment.name))].sort((a, b) => a - b);
    } catch (error) {
      entries.push({ deploymentId: 0, environment: environment.name, result: { status: 'unavailable', reason: readFailure(error) } });
      continue;
    }
    const byId = new Map<number, SyncEntry>();
    for (const deploymentId of ids) {
      const result = await verifyRelease({ projectKey, repo, deploymentId, mode: 'record-only' }, deps);
      byId.set(deploymentId, { deploymentId, environment: environment.name, result });
    }
    const terminal = newestTerminalDeployment(await listSnapshots(projectKey), environment.name);
    if (terminal) {
      const result = await verifyRelease({ projectKey, repo, deploymentId: terminal.deploymentId, mode: 'full' }, deps);
      byId.set(terminal.deploymentId, { deploymentId: terminal.deploymentId, environment: environment.name, result });
    }
    entries.push(...[...byId.values()].sort((a, b) => a.deploymentId - b.deploymentId));
  }
  return entries;
}

export interface IssueReleaseStatus {
  environment: string;
  status: ReleaseStatus;
  reason?: string;
  deploymentId?: number;
}

/** `contained`: the environment's current deployment contains the commit; null when git could not tell. */
export interface CommitReleaseStatus extends IssueReleaseStatus {
  contained: boolean | null;
}

/**
 * The release status of one merge commit in each configured environment. Null
 * is "no merge commit known". `contained` is its own field because a status
 * cannot say it: a deployment whose checks failed still contains the commit,
 * and so may the current deployment when a newer one failed (PAN-7138).
 */
export async function releaseStatusForCommit(
  projectKey: string,
  mergeCommit: string | null,
  deps: VerifyReleaseDeps = {},
): Promise<CommitReleaseStatus[]> {
  const project = resolveDeps(deps).project(projectKey);
  const config = resolveReleaseVerificationConfig(project);
  if (!project || !config.enabled) return [{ environment: '*', status: 'unknown', reason: 'disabled', contained: null }];

  const commit = mergeCommit?.toLowerCase();
  if (!commit || !SHA_PATTERN.test(commit)) {
    return config.environments.map((environment) => ({
      environment: environment.name, status: 'unknown', reason: 'no-merge-commit', contained: null,
    }));
  }

  await fetchBaseBranch(project.path, defaultBranchForRepo(project, project.path), deps.git);
  const snapshots = await listSnapshots(projectKey);
  const statuses: CommitReleaseStatus[] = [];
  for (const environment of config.environments) {
    const name = environment.name;
    const current = currentDeployment(snapshots, name);
    const contained = current ? await isAncestor(project.path, commit, current.sha, deps.git) : false;
    const terminal = newestTerminalDeployment(snapshots, name);
    const terminalState = terminal ? newestStatus(terminal)?.state : undefined;
    if (terminal && (terminalState === 'failure' || terminalState === 'error')) {
      const contains = await isAncestor(project.path, commit, terminal.sha, deps.git);
      if (contains === null) {
        statuses.push({ environment: name, status: 'unknown', reason: 'revision-unresolved', deploymentId: terminal.deploymentId, contained });
        continue;
      }
      if (contains) {
        statuses.push({ environment: name, status: 'failed', reason: 'deployment-failed', deploymentId: terminal.deploymentId, contained });
        continue;
      }
    }
    if (current && contained === null) {
      statuses.push({ environment: name, status: 'unknown', reason: 'revision-unresolved', deploymentId: current.deploymentId, contained });
      continue;
    }
    if (current && contained) {
      const derived = deriveDeploymentState(current, await listCheckRuns(projectKey, current.deploymentId), environment.checks.length);
      const status: ReleaseStatus = derived.state === 'pending' ? 'deployed' : derived.state;
      statuses.push({ environment: name, status, reason: derived.reason, deploymentId: current.deploymentId, contained });
      continue;
    }
    statuses.push({ environment: name, status: 'merged', contained });
  }
  return statuses;
}

/**
 * D-10: the release status of an issue's merged change in each configured
 * environment. A project without the capability gives one entry with
 * environment `*` and reason `disabled`.
 */
export async function releaseStatusForIssue(issueId: string, deps: VerifyReleaseDeps = {}): Promise<IssueReleaseStatus[]> {
  const resolved = resolveDeps(deps);
  const projectKey = resolved.issueProject(issueId);
  const project = projectKey ? resolved.project(projectKey) : null;
  // PAN-6944: a spanning issue's one PR merge commit does not say it landed.
  const config = resolveReleaseVerificationConfig(project, issueId);
  if (!projectKey || !project || !config.enabled) return [{ environment: '*', status: 'unknown', reason: 'disabled' }];

  let mergeCommit: string | null = null;
  try {
    mergeCommit = (await resolved.readPullRequest(issueId))?.mergeCommit ?? null;
  } catch {
    mergeCommit = null;
  }
  const statuses = await releaseStatusForCommit(projectKey, mergeCommit, deps);
  return statuses.map(({ contained: _contained, ...status }) => status);
}
