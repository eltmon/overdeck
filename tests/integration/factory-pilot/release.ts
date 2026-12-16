/**
 * PAN-6523: release slice. Drives the real classifyReleaseCheck,
 * resolveReleaseVerificationConfig (src/lib/cloister/factory-release-checks.ts)
 * and buildRegressionDraft (src/dashboard/server/services/factory-release.ts)
 * — pure functions, no fake boundary needed (D-13). See
 * docs/PIPELINE-GATES.md, "Software factory pilot (PAN-6523)".
 */
import {
  classifyReleaseCheck,
  resolveReleaseVerificationConfig,
  type CheckProbe,
  type ReleaseCheckConfig,
  type ReleaseEnvironmentConfig,
} from '../../../src/lib/cloister/factory-release-checks.js';
import type { CheckRun, DeploymentSnapshot } from '../../../src/lib/cloister/factory-release-store.js';
import { buildRegressionDraft } from '../../../src/dashboard/server/services/factory-release.js';
import type { ProjectConfig } from '../../../src/lib/projects.js';
import { redactionSentinel, type PilotSlice, type SliceCheck, type SliceOutcome } from '../factory-pilot.js';

const SENTINEL = redactionSentinel();
const SHA = 'a1b2c3d4' + '0'.repeat(32);

function check(overrides: Partial<ReleaseCheckConfig> = {}): ReleaseCheckConfig {
  return { id: 'health', url: 'https://pilot.example.com/healthz', method: 'GET', expectStatus: 200, expectBody: null, revisionHeader: 'x-revision', timeoutMs: 10_000, ...overrides };
}

function probe(overrides: Partial<CheckProbe> = {}): CheckProbe {
  return { status: 200, headers: { 'x-revision': SHA.slice(0, 8) }, body: 'ok', durationMs: 5, ...overrides };
}

function environment(checks: ReleaseCheckConfig[]): ReleaseEnvironmentConfig {
  return { name: 'production', recoveryUrl: `https://pilot.example.com/runbook?${SENTINEL}`, settleMs: 0, invalid: null, checks };
}

function assertNoSentinelLeak(checks: readonly SliceCheck[]): void {
  for (const c of checks) {
    if (c.detail?.includes(SENTINEL)) throw new Error(`check "${c.name}" leaked the redaction sentinel in its detail`);
  }
}

function enabledChecks(now: number): SliceCheck[] {
  const matching = classifyReleaseCheck(check(), SHA, probe());
  const matchingRevisionPasses: SliceCheck =
    matching.outcome === 'pass'
      ? { name: 'matching-revision-passes', status: 'pass' }
      : { name: 'matching-revision-passes', status: 'fail', detail: `${matching.outcome}/${matching.reason ?? ''}` };

  const statusMismatch = classifyReleaseCheck(check(), SHA, probe({ status: 503 }));
  const statusMismatchFails: SliceCheck =
    statusMismatch.outcome === 'fail' && statusMismatch.reason === 'status-mismatch'
      ? { name: 'status-mismatch-fails', status: 'pass' }
      : { name: 'status-mismatch-fails', status: 'fail', detail: `${statusMismatch.outcome}/${statusMismatch.reason ?? ''}` };

  const revisionMismatch = classifyReleaseCheck(check(), SHA, probe({ headers: { 'x-revision': 'ffffffff' } }));
  const revisionMismatchUnknown: SliceCheck =
    revisionMismatch.outcome === 'unknown' && revisionMismatch.reason === 'revision-mismatch'
      ? { name: 'revision-mismatch-unknown', status: 'pass' }
      : { name: 'revision-mismatch-unknown', status: 'fail', detail: `${revisionMismatch.outcome}/${revisionMismatch.reason ?? ''}` };

  const failingCheck = check();
  const failingResult = {
    id: failingCheck.id,
    url: failingCheck.url,
    method: failingCheck.method,
    outcome: 'fail' as const,
    reason: 'status-mismatch' as const,
    status: 503,
    revision: SHA.slice(0, 8),
    durationMs: 5,
    // D-12: a probe body is private text; it never reaches the draft's scenario.
    bodyExcerpt: `service unavailable ${SENTINEL}`,
  };
  const snapshot: DeploymentSnapshot = {
    version: 1,
    projectKey: 'pilot',
    repo: 'overdeck-pilot/factory',
    deploymentId: 1,
    environment: 'production',
    sha: SHA,
    ref: 'main',
    createdAt: new Date(now).toISOString(),
    statuses: [],
    correlation: null,
    effects: null,
    observedAt: new Date(now).toISOString(),
  };
  const checkRun: CheckRun = {
    version: 1,
    checkRunId: '00000000-0000-4000-8000-000000000001',
    projectKey: 'pilot',
    deploymentId: 1,
    environment: 'production',
    sha: SHA,
    trigger: 'deployment',
    outcome: 'failed',
    results: [failingResult],
    startedAt: new Date(now).toISOString(),
    finishedAt: new Date(now).toISOString(),
  };
  const env = environment([failingCheck]);
  const draft = buildRegressionDraft({ snapshot, checkRun, environment: env, now: new Date(now) });
  const draftText = `${draft.scenario.title} ${draft.scenario.expected}`;
  const failedReleaseDraftsRegression: SliceCheck =
    draft.trace.failing.length === 1 && draft.trace.failing[0]!.id === failingCheck.id && !draftText.includes(SENTINEL)
      ? { name: 'failed-release-drafts-regression', status: 'pass' }
      : { name: 'failed-release-drafts-regression', status: 'fail', detail: draft.scenario.id };

  return [matchingRevisionPasses, statusMismatchFails, revisionMismatchUnknown, failedReleaseDraftsRegression];
}

function disabledChecks(): SliceCheck[] {
  const project: ProjectConfig = { name: 'pilot', path: '/pilot' } as ProjectConfig;
  const config = resolveReleaseVerificationConfig(project);

  const noReleaseVerificationDisabled: SliceCheck =
    config.enabled === false
      ? { name: 'no-release-verification-disabled', status: 'pass' }
      : { name: 'no-release-verification-disabled', status: 'fail', detail: String(config.enabled) };

  return [noReleaseVerificationDisabled];
}

export const releaseSlice: PilotSlice = {
  name: 'release',
  async run(ctx: { now: number }): Promise<SliceOutcome> {
    const enabled = enabledChecks(ctx.now);
    const disabled = disabledChecks();
    assertNoSentinelLeak([...enabled, ...disabled]);
    return { slice: 'release', enabled, disabled, sideEffects: {} };
  },
};
