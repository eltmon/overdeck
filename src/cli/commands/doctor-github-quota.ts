/**
 * `pan doctor github-quota` (PAN-4264) — this machine's GitHub API quota use,
 * read from the local ledger under `~/.overdeck/github-quota/`:
 *
 *   1. callers in the last hour (GraphQL and REST points, calls, requests
 *      that got no answer, estimated?)
 *   2. calls by endpoint family, the top operations, the refusals with what
 *      GitHub said about each, and the unattributed gap per pool (PAN-6698)
 *   3. the latest known limit per pool and bucket, from response headers or a
 *      `/rate_limit` sample
 *   4. the active pause, if any
 *   5. projects membership refresh skips for having no tracker
 *   6. repos where the GitHub App is not installed
 *   7. the GitHub state store: hours in shadow mode and the divergences that
 *      decide when readers may switch to it (PAN-6698)
 *   8. other installs for this operator (PostHog read, opt-in; see
 *      src/lib/telemetry/posthog-read.ts)
 *
 * It asks GitHub only for limits the last hour's calls did not show (PAN-7396).
 * `--json` prints the same data. Exit code 0.
 */
import chalk from 'chalk';
import {
  GITHUB_QUOTA_FAMILIES,
  type GitHubQuotaCallerUsage,
  type GitHubQuotaFamilyUsage,
  type GitHubQuotaOpUsage,
  type GitHubQuotaPause,
  type GitHubQuotaRefusalRecord,
  type GitHubQuotaSample,
  type GitHubQuotaUnattributed,
} from '@overdeck/contracts';

import { aggregateLedger, readLedgerWindow } from '../../lib/github-quota/ledger.js';
import { readActivePause } from '../../lib/github-quota/pause-gate.js';
import { refreshStaleRateLimits } from '../../lib/github-quota/sampler.js';
import { readAppMissingRepos, type AppMissingRepo } from '../../lib/github-quota/repo-notes.js';
import { readSkippedProjects, type SkippedProjectRecord } from '../../lib/github-quota/skipped-projects.js';
import {
  callerUsage,
  familyUsage,
  latestSamples,
  refusalsByFamily,
  topOps,
  unattributedByPool,
  unattributedPoints,
} from '../../lib/github-quota/snapshot.js';
import { readSoakLog, SOAK_HOURS, summarizeSoak, type SoakSummary } from '../../lib/github-state/soak-log.js';
import { getOrCreateInstallId } from '../../lib/telemetry/install-id.js';
import { getOperatorHashIfEnabled } from '../../lib/telemetry/operator-hash.js';
import { listInstallsForOperator, resolvePostHogReadConfig, type RemoteInstall } from '../../lib/telemetry/posthog-read.js';

export interface GitHubQuotaReport {
  callers: GitHubQuotaCallerUsage[];
  unattributed: number;
  /** PAN-6698: usage per caller and endpoint family. */
  families: GitHubQuotaFamilyUsage[];
  /** PAN-6698: the ten operations that spent the most points. */
  topOps: GitHubQuotaOpUsage[];
  /** PAN-6698: the last hour's refusals, newest first. */
  refusalLog: GitHubQuotaRefusalRecord[];
  /** PAN-6698: the unattributed gap for `user graphql`, `user rest` and `app rest`. */
  unattributedByPool: GitHubQuotaUnattributed[];
  samples: GitHubQuotaSample[];
  pause: GitHubQuotaPause[];
  skippedProjects: SkippedProjectRecord[];
  appMissingRepos: AppMissingRepo[];
  /** PAN-6698: the GitHub state store's time in shadow mode; null before its first heartbeat. */
  stateStore: SoakSummary | null;
}

export function collectGitHubQuotaReport(nowMs: number = Date.now()): GitHubQuotaReport {
  const entries = readLedgerWindow(nowMs);
  const aggregate = aggregateLedger(entries);
  return {
    callers: callerUsage(aggregate),
    unattributed: unattributedPoints(aggregate, entries),
    families: familyUsage(entries),
    topOps: topOps(entries),
    refusalLog: refusalsByFamily(entries),
    unattributedByPool: unattributedByPool(aggregate, entries),
    samples: latestSamples(aggregate),
    pause: readActivePause(nowMs),
    skippedProjects: readSkippedProjects(),
    appMissingRepos: readAppMissingRepos(nowMs),
    stateStore: summarizeSoak(readSoakLog(), nowMs),
  };
}

function localTime(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';
}

const FAMILY_COLUMNS = [...GITHUB_QUOTA_FAMILIES, 'unknown'] as const;

/** PAN-6698 FR-21: calls by family, top operations, the refusal log and the unattributed gap per pool. */
function printFamilySections(report: GitHubQuotaReport): void {
  console.log(chalk.bold('\nCalls by family'));
  if (report.families.length === 0) {
    console.log(chalk.dim('  (no metered GitHub calls in the last hour)'));
  } else {
    const columns = FAMILY_COLUMNS.filter((family) => report.families.some((row) => row.family === family));
    console.log(chalk.dim(`  ${'caller'.padEnd(22)}${columns.map((family) => family.padStart(9)).join('')}`));
    const callers = [...new Set(report.families.map((row) => row.caller))];
    for (const caller of callers) {
      const cells = columns.map((family) => {
        const row = report.families.find((r) => r.caller === caller && r.family === family);
        return String(row?.calls ?? 0).padStart(9);
      });
      console.log(`  ${caller.padEnd(22)}${cells.join('')}`);
    }
    if (columns.includes('unknown')) {
      console.log(chalk.dim('  unknown: lines with no family (an agent shim or a process started before this version)'));
    }
  }

  console.log(chalk.bold('\nTop operations'));
  if (report.topOps.length === 0) console.log(chalk.dim('  (no operation recorded in the last hour)'));
  for (const op of report.topOps) {
    console.log(`  ${String(op.calls).padStart(6)} calls ${String(op.points).padStart(6)} pts  ${(op.family ?? '—').padEnd(8)} ${op.op}`);
  }

  console.log(chalk.bold('\nRefusals, last hour'));
  if (report.refusalLog.length === 0) console.log('  none');
  for (const refusal of report.refusalLog) {
    const facts = [
      refusal.status === undefined ? null : `HTTP ${refusal.status}`,
      refusal.resource === undefined ? null : `resource ${refusal.resource}`,
      refusal.remaining === undefined ? null : `${refusal.remaining} remaining`,
      refusal.retryAfterSec === undefined ? null : `retry after ${refusal.retryAfterSec} s`,
    ].filter((fact): fact is string => fact !== null);
    const line = `  ${localTime(refusal.ts)}  ${refusal.kind.padEnd(9)} ${(refusal.family ?? '—').padEnd(8)} ${refusal.caller.padEnd(22)} ${refusal.pool} ${refusal.bucket}${facts.length > 0 ? `  ${facts.join(' · ')}` : ''}`;
    console.log(chalk.yellow(line));
  }

  console.log(chalk.bold('\nUnattributed by pool'));
  for (const row of report.unattributedByPool) {
    const points = row.points === null ? chalk.dim('no sample') : `${row.points} points`;
    console.log(`  ${`${row.pool} ${row.bucket}`.padEnd(14)} ${points}`);
  }
}

/** What stands in for an event the GitHub App does not send. */
const EVENT_FALLBACK: Record<string, string> = {
  workflow_run: 'the CI head is read over REST',
  push: 'the CI head is read over REST',
  issues: 'issue states come from the issue poller',
};

/** PAN-6698 WI-15: the lines that say whether readers may switch to the store. */
export function stateStoreLines(summary: SoakSummary | null): string[] {
  if (summary === null) return ['no record yet (the dashboard writes one every 10 minutes unless github_reader.mode is off)'];
  const hours = (value: number) => `${value.toFixed(1)} h`;
  const uncovered = Object.entries(summary.uncovered).map(([field, count]) => `${field} ${count}`).join(', ');
  const { app, user, graphql, notModified } = summary.requestsPerHour;
  return [
    `${summary.mode} mode, ${hours(summary.shadowHours)} observed in the last week${summary.running ? '' : `; not running since ${localTime(summary.lastHeartbeatAt)}`}`,
    `${hours(summary.cleanHours)} of ${SOAK_HOURS} h without an unexplained divergence · ${summary.compared} comparisons, ${summary.late} settled late`,
    summary.ready
      ? 'ready: readers may switch to the store (PAN-6698 phase 5)'
      : `not ready: ${summary.compared === 0 ? 'nothing was compared' : 'the clean hours are not complete'}`,
    ...(uncovered ? [`not compared, the store had no value yet: ${uncovered}`] : []),
    `repositories read: ${summary.repositories.seeded} of ${summary.repositories.tracked} · requests per hour: app ${app}, user ${user}, GraphQL ${graphql} (${notModified} answered 304)`,
    `unexplained in the last hour: ${summary.unexplainedLastHour}`,
    ...summary.divergences.map((entry) => `  ${new Date(entry.ts).toLocaleString()}  ${entry.subject} ${entry.field}: listing ${entry.listing}, store ${entry.store}`),
    ...Object.entries(summary.missingEvents).map(([repository, events]) => (
      `${repository}: the GitHub App does not send ${events.map((event) => `${event} (${EVENT_FALLBACK[event] ?? 'read over REST'})`).join(', ')}`
    )),
  ];
}

function printReport(report: GitHubQuotaReport): void {
  console.log(chalk.bold('\nGitHub API quota (this machine)\n'));

  console.log(chalk.bold('Callers, last hour'));
  if (report.callers.length === 0) {
    console.log(chalk.dim('  (no metered GitHub calls in the last hour)'));
  } else {
    console.log(chalk.dim(`  ${'caller'.padEnd(22)}${'GraphQL pts'.padStart(12)}${'REST pts'.padStart(10)}${'calls'.padStart(8)}${'no answer'.padStart(11)}  estimated?`));
    for (const usage of report.callers) {
      const calls = usage.graphql.calls + usage.rest.calls;
      console.log(`  ${usage.caller.padEnd(22)}${String(usage.graphql.points).padStart(12)}${String(usage.rest.points).padStart(10)}${String(calls).padStart(8)}${String(usage.unreachable ?? 0).padStart(11)}  ${usage.estimated ? 'yes' : 'no'}`);
    }
  }
  console.log(`  ${'unattributed'.padEnd(22)}${String(report.unattributed).padStart(12)}`);

  printFamilySections(report);

  console.log(chalk.bold('\nLatest samples'));
  if (report.samples.length === 0) console.log(chalk.dim('  (GitHub did not say in the last hour)'));
  for (const sample of report.samples) {
    console.log(`  ${`${sample.pool} ${sample.bucket}`.padEnd(14)} ${sample.remaining}/${sample.limit} remaining · resets ${localTime(sample.resetAt)} · sampled ${localTime(sample.ts)}`);
  }

  console.log(chalk.bold('\nActive pause'));
  if (report.pause.length === 0) console.log('  none');
  for (const pause of report.pause) {
    const scope = pause.family ? `${pause.pool} ${pause.bucket} (${pause.family} calls only)` : `${pause.pool} ${pause.bucket}`;
    const line = `  ${scope}: ${pause.kind} limit, non-essential callers paused until ${localTime(pause.until)} (started by ${pause.caller})`;
    console.log(chalk.yellow(line));
  }

  console.log(chalk.bold('\nProjects skipped for tracker config'));
  if (report.skippedProjects.length === 0) console.log('  none');
  for (const project of report.skippedProjects) console.log(`  ${project.name} (${project.path})`);

  console.log(chalk.bold('\nRepos where the GitHub App is not installed'));
  if (report.appMissingRepos.length === 0) console.log('  none');
  for (const repo of report.appMissingRepos) {
    console.log(`  ${repo.repo} (Overdeck acts as the gh user there until ${localTime(repo.expiresAt)})`);
  }

  console.log(chalk.bold('\nGitHub state store'));
  for (const line of stateStoreLines(report.stateStore)) console.log(`  ${line}`);
  console.log('');
}

/** The doctor remote view: other installs for this operator, or why it is unavailable. */
export interface RemoteInstallsReport {
  available: boolean;
  /** Which setting is missing, when unavailable. */
  reason?: string;
  installs: RemoteInstall[];
}

export async function collectRemoteInstalls(
  fetchImpl?: typeof fetch,
): Promise<RemoteInstallsReport> {
  const operatorHash = getOperatorHashIfEnabled();
  if (!operatorHash) {
    return { available: false, reason: 'telemetry.operator_grouping is off (or no operator hash yet; gh must be logged in)', installs: [] };
  }
  const config = resolvePostHogReadConfig();
  if (!config.readKey) return { available: false, reason: 'telemetry.posthog_read_key (or OVERDECK_POSTHOG_READ_KEY) is not set', installs: [] };
  if (!config.projectId) return { available: false, reason: 'telemetry.posthog_project_id (or OVERDECK_POSTHOG_PROJECT_ID) is not set', installs: [] };
  const installs = await listInstallsForOperator({
    operatorHash,
    readKey: config.readKey,
    projectId: config.projectId,
    host: config.host,
    ownDistinctId: getOrCreateInstallId(),
    ...(fetchImpl ? { fetchImpl } : {}),
  });
  return { available: true, installs };
}

function printRemoteInstalls(remote: RemoteInstallsReport): void {
  console.log(chalk.bold('Other installs for this operator (last 48 h)'));
  if (!remote.available) {
    console.log(chalk.dim(`  unavailable: ${remote.reason}`));
  } else if (remote.installs.length === 0) {
    console.log('  none');
  }
  for (const install of remote.installs) {
    const sample = install.lastQuotaSample
      ? Object.entries(install.lastQuotaSample).filter(([, bucket]) => bucket !== '0').map(([key, bucket]) => `${key}=${bucket}`).join(' ') || 'all GraphQL buckets 0'
      : 'no github_quota_sample';
    console.log(`  ${install.distinctId.slice(0, 8)}  ${install.platform ?? '?'}/${install.arch ?? '?'}  v${install.version ?? '?'}  last seen ${localTime(install.lastSeen ?? undefined)}  ${sample}`);
  }
  console.log('');
}

export async function doctorGithubQuotaCommand(options: { json?: boolean } = {}): Promise<void> {
  await refreshStaleRateLimits();
  const report = collectGitHubQuotaReport();
  const otherInstalls = await collectRemoteInstalls();
  if (options.json) {
    console.log(JSON.stringify({ ...report, otherInstalls }, null, 2));
    return;
  }
  printReport(report);
  printRemoteInstalls(otherInstalls);
}
