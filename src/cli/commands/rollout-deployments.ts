/**
 * PAN-6518: `pan rollout` commands for deployed revisions (GitHub deployments).
 *
 * Read commands (W9): `deployments`, `show`, `issue`, `holds`, `regression`.
 * Write commands (W10): `recheck`, `clear-hold`, `sync`.
 *
 * They read and write the release store (factory-release-store.ts) directly,
 * with no HTTP route. They are separate from `pan rollout status|retry`, which
 * serve the `release.components` engine. A rollback from here is not
 * built yet, because it needs a permission of its own (FR-2): these commands
 * show the evidence and the recovery link; the operator rolls back with their
 * own deploy access and clears the hold with a reason.
 */

import { userInfo } from 'node:os';
import { join } from 'node:path';
import { resolveReleaseVerificationConfig } from '../../lib/cloister/factory-release-checks.js';
import {
  clearReleaseHold,
  listReleaseHolds,
  listReleaseRecords,
  readRegressionDraft,
  readReleaseRecord,
  readSnapshot,
  releaseStoreRoot,
  type ReleaseHold,
  type ReleaseRecord,
} from '../../lib/cloister/factory-release-store.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../lib/projects.js';

interface JsonOption {
  json?: boolean;
}

function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

/** True when the project has release verification on; otherwise prints why and returns false. Off is not an error (exit 0). */
function releaseEnabled(projectKey: string): boolean {
  const project = getProjectSync(projectKey);
  if (!project) {
    fail(`No project ${projectKey} in projects.yaml.`);
    return false;
  }
  const config = resolveReleaseVerificationConfig(project);
  if (!config.enabled) {
    console.log(
      config.reason === 'unsupported-layout'
        ? `Release verification is not supported for ${projectKey}: it needs a single-repository project with github_repo.`
        : `Release verification is off for ${projectKey} (verification.release.enabled).`,
    );
    return false;
  }
  return true;
}

function parseDeploymentId(value: string): number | null {
  if (!/^[1-9]\d{0,15}$/.test(value)) {
    fail(`Invalid deployment id: ${value}`);
    return null;
  }
  const id = Number(value);
  if (!Number.isSafeInteger(id)) {
    fail(`Invalid deployment id: ${value}`);
    return null;
  }
  return id;
}

function sha12(sha: string): string {
  return sha.slice(0, 12);
}

function recordSummary(record: ReleaseRecord) {
  const { snapshot } = record;
  return {
    deploymentId: snapshot.deploymentId,
    environment: snapshot.environment,
    sha: snapshot.sha,
    state: record.state,
    reason: record.reason ?? null,
    changes: snapshot.correlation?.changes.length ?? 0,
    checkRuns: record.checkRuns.length,
    regressionDraft: record.regressionDraft,
  };
}

/** `pan rollout deployments <projectKey>`: one line per stored deployment, newest first. */
export async function rolloutDeploymentsCommand(projectKey: string, options: JsonOption & { environment?: string } = {}): Promise<void> {
  if (!releaseEnabled(projectKey)) return;
  const records = await listReleaseRecords(projectKey, options.environment ? { environment: options.environment } : {});
  if (options.json) {
    console.log(JSON.stringify(records.map(recordSummary), null, 2));
    return;
  }
  if (records.length === 0) {
    console.log(`No deployments recorded for ${projectKey}. Run pan rollout sync ${projectKey} to read them from GitHub.`);
    return;
  }
  for (const record of records) {
    const s = recordSummary(record);
    console.log(`${s.deploymentId}  ${s.environment}  ${sha12(s.sha)}  ${s.state}  ${s.reason ?? '-'}  ${s.changes} changes`);
  }
}

function regressionDraftPath(projectKey: string, deploymentId: number): string {
  return join(releaseStoreRoot(), 'deployments', projectKey, String(deploymentId), 'regression-draft.json');
}

/** `pan rollout show <projectKey> <deploymentId>`: the snapshot, its changes, every check run and the draft path. */
export async function rolloutShowCommand(projectKey: string, deploymentIdArg: string, options: JsonOption = {}): Promise<void> {
  if (!releaseEnabled(projectKey)) return;
  const deploymentId = parseDeploymentId(deploymentIdArg);
  if (deploymentId === null) return;
  const record = await readReleaseRecord(projectKey, deploymentId);
  if (!record) {
    fail(`No deployment ${deploymentId} for ${projectKey}.`);
    return;
  }
  const draftPath = record.regressionDraft ? regressionDraftPath(projectKey, deploymentId) : null;
  if (options.json) {
    console.log(JSON.stringify({ ...record, regressionDraftPath: draftPath }, null, 2));
    return;
  }
  const { snapshot } = record;
  console.log(`Deployment ${snapshot.deploymentId} of ${snapshot.repo} in ${snapshot.environment}`);
  console.log(`Revision: ${snapshot.sha} (${snapshot.ref || 'no ref'}), created ${snapshot.createdAt}`);
  console.log(`State: ${record.state}${record.reason ? ` (${record.reason})` : ''}`);
  console.log('Statuses:');
  for (const status of snapshot.statuses) {
    console.log(`  ${status.id}  ${status.state}  ${status.createdAt}${status.description ? `  ${status.description}` : ''}`);
  }
  const correlation = snapshot.correlation;
  if (correlation) {
    const onBase = correlation.onBase === null ? 'unresolved' : correlation.onBase ? 'yes' : 'no';
    console.log(`On ${correlation.baseBranch}: ${onBase}${correlation.error ? ` (${correlation.error})` : ''}`);
    console.log(`Changes${correlation.truncated ? ' (first 50)' : ''}:`);
    for (const change of correlation.changes) console.log(`  ${change.sha.slice(0, 7)}  ${change.subject}`);
    if (correlation.changes.length === 0) console.log('  none recorded');
  }
  console.log('Check runs (oldest first):');
  if (record.checkRuns.length === 0) console.log('  none');
  for (const run of record.checkRuns) {
    const replay = run.replayOf ? `, replay of ${run.replayOf}` : '';
    console.log(`  ${run.checkRunId}  ${run.trigger}  ${run.outcome}${run.reason ? ` (${run.reason})` : ''}  ${run.finishedAt}${replay}`);
    for (const result of run.results) {
      console.log(`    ${result.id}  ${result.method} ${result.url}  ${result.outcome}${result.reason ? ` (${result.reason})` : ''}  status ${result.status ?? '-'}`);
    }
  }
  if (draftPath) console.log(`Regression draft: ${draftPath}`);
}

/** `pan rollout issue <issueId>`: the release status of the issue's merged change in each environment. */
export async function rolloutIssueCommand(issueId: string, options: JsonOption = {}): Promise<void> {
  const canonical = issueId.toUpperCase();
  const projectKey = resolveProjectFromIssueSync(canonical)?.projectKey;
  if (!projectKey) {
    fail(`No project configured for ${canonical}.`);
    return;
  }
  if (!releaseEnabled(projectKey)) return;
  const { releaseStatusForIssue } = await import('../../dashboard/server/services/factory-release.js');
  const statuses = await releaseStatusForIssue(canonical);
  if (options.json) {
    console.log(JSON.stringify(statuses, null, 2));
    return;
  }
  for (const entry of statuses) {
    const deployment = entry.deploymentId ? `  deployment ${entry.deploymentId}` : '';
    console.log(`${entry.environment}  ${entry.status}${entry.reason ? ` (${entry.reason})` : ''}${deployment}`);
  }
}

/** `pan rollout holds`: every active release hold. */
export async function rolloutHoldsCommand(options: JsonOption = {}): Promise<void> {
  const holds = await listReleaseHolds();
  if (options.json) {
    console.log(JSON.stringify(holds, null, 2));
    return;
  }
  if (holds.length === 0) {
    console.log('No release holds.');
    return;
  }
  for (const hold of holds) {
    console.log(
      `${hold.projectKey}  ${hold.environment}  deployment ${hold.deploymentId} at ${hold.sha.slice(0, 7)}  placed ${hold.placedAt}  ${hold.summary}`,
    );
  }
}

/** `pan rollout regression <projectKey> <deploymentId>`: print the regression draft JSON. */
export async function rolloutRegressionCommand(projectKey: string, deploymentIdArg: string): Promise<void> {
  if (!releaseEnabled(projectKey)) return;
  const deploymentId = parseDeploymentId(deploymentIdArg);
  if (deploymentId === null) return;
  const draft = await readRegressionDraft(projectKey, deploymentId);
  if (draft === null) {
    fail(`No regression draft for ${projectKey} deployment ${deploymentId}.`);
    return;
  }
  console.log(JSON.stringify(draft, null, 2));
}

const MAX_REASON_CHARS = 500;

/** `pan rollout recheck <projectKey> <deploymentId>`: a new check run; exit 1 unless it ran and did not fail. */
export async function rolloutRecheckCommand(projectKey: string, deploymentIdArg: string): Promise<void> {
  if (!releaseEnabled(projectKey)) return;
  const deploymentId = parseDeploymentId(deploymentIdArg);
  if (deploymentId === null) return;
  if (!(await readSnapshot(projectKey, deploymentId))) {
    fail(`No deployment ${deploymentId} for ${projectKey}.`);
    return;
  }
  const { recheckRelease } = await import('../../dashboard/server/services/factory-release.js');
  const result = await recheckRelease(projectKey, deploymentId);
  if (!('snapshot' in result)) {
    fail(`Recheck of deployment ${deploymentId} for ${projectKey} did not run: ${result.status}${'reason' in result ? ` (${result.reason})` : ''}.`);
    return;
  }
  if (result.checkRun) {
    const run = result.checkRun;
    console.log(`Check run ${run.checkRunId}${run.replayOf ? ` (replay of ${run.replayOf})` : ''}: ${run.outcome}${run.reason ? ` (${run.reason})` : ''}`);
    for (const check of run.results) {
      console.log(`  ${check.id}  ${check.outcome}${check.reason ? ` (${check.reason})` : ''}  status ${check.status ?? '-'}`);
    }
  } else {
    console.log('No check run started: the deployment is not the current deployment of its environment, or it has no success status.');
  }
  console.log(`State: ${result.status} (${result.reason})`);
  if (result.status === 'failed') process.exitCode = 1;
}

/** `pan rollout clear-hold <projectKey> --reason <text>`: the operator resumes automatic merges. */
export async function rolloutClearHoldCommand(projectKey: string, options: { reason?: string }): Promise<void> {
  const reason = (options.reason ?? '').trim();
  if (reason === '' || reason.length > MAX_REASON_CHARS) {
    fail(`--reason must be 1 to ${MAX_REASON_CHARS} characters.`);
    return;
  }
  let cleared: ReleaseHold | null;
  try {
    cleared = await clearReleaseHold(projectKey, reason, userInfo().username);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
    return;
  }
  if (!cleared) {
    fail(`No release hold on ${projectKey}.`);
    return;
  }
  console.log(
    `Cleared the release hold on ${projectKey} (deployment ${cleared.deploymentId} in ${cleared.environment}). Automatic merges for ${projectKey} resume.`,
  );
}

/** `pan rollout sync <projectKey>`: read the newest deployments of each environment from GitHub and verify them. */
export async function rolloutSyncCommand(projectKey: string): Promise<void> {
  if (!releaseEnabled(projectKey)) return;
  const { syncReleases } = await import('../../dashboard/server/services/factory-release.js');
  const entries = await syncReleases(projectKey);
  if (entries.length === 0) {
    console.log(`No deployments found for ${projectKey}.`);
    return;
  }
  for (const entry of entries) {
    const reason = 'reason' in entry.result ? `  ${entry.result.reason}` : '';
    console.log(`${entry.deploymentId}  ${entry.environment}  ${entry.result.status}${reason}`);
    if (entry.result.status === 'unavailable') process.exitCode = 1;
  }
}
