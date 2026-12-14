/**
 * PAN-6518: `pan rollout` commands for deployed revisions (GitHub deployments).
 *
 * Read commands (W9): `deployments`, `show`, `issue`, `holds`, `regression`.
 * Write commands (W10): `recheck`, `clear-hold`, `sync`.
 *
 * They read and write the release store (factory-release-store.ts) directly,
 * with no HTTP route. They are separate from `pan rollout status|retry`, which
 * serve the `release.components` engine. Overdeck never rolls back: these
 * commands show the evidence and the recovery link; the operator rolls back
 * with their own deploy access and clears the hold with a reason.
 */

import { join } from 'node:path';
import { resolveReleaseVerificationConfig } from '../../lib/cloister/factory-release-checks.js';
import {
  listReleaseHolds,
  listReleaseRecords,
  readRegressionDraft,
  readReleaseRecord,
  releaseStoreRoot,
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
