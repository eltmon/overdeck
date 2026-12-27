/**
 * `pan doctor github-quota` (PAN-4264) — this machine's GitHub API quota use,
 * read from the local ledger under `~/.overdeck/github-quota/`:
 *
 *   0. what the last start of the dashboard asked GitHub (PAN-7438), and what each kind of work cost
 *      in the last 24 hours against its ceiling (PAN-7501)
 *   1. callers in the last hour (GraphQL and REST points, calls, requests
 *      that got no answer, estimated?)
 *   2. calls by endpoint family, the top operations, the refusals with what
 *      GitHub said about each, and the unattributed gap per pool (PAN-6698)
 *   3. the latest known limit per pool and bucket, from response headers or a
 *      `/rate_limit` sample
 *   4. the active pause, if any
 *   5. projects membership refresh skips for having no tracker
 *   6. repos where the GitHub App is not installed
 *   7. other installs for this operator (PostHog read, opt-in; see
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
  type GitHubLooks,
  type GitHubStartReport,
} from '@overdeck/contracts';

import { readGitHubEvents, type GitHubEventRecord } from '../../lib/github-quota/event-record.js';
import { aggregateLedger, readLedgerWindow } from '../../lib/github-quota/ledger.js';
import { readActivePause } from '../../lib/github-quota/pause-gate.js';
import { readLastHour, readLastStart } from '../../lib/github-quota/start-record.js';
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
import { getOrCreateInstallId } from '../../lib/telemetry/install-id.js';
import { getOperatorHashIfEnabled } from '../../lib/telemetry/operator-hash.js';
import { listInstallsForOperator, resolvePostHogReadConfig, type RemoteInstall } from '../../lib/telemetry/posthog-read.js';

export interface GitHubQuotaReport {
  /** PAN-7438: the last start of the dashboard that is over; null when none is recorded. */
  lastStart: GitHubStartReport | null;
  /** PAN-7648: the looks of the last hour that is over; null when none is recorded. */
  lastHour: GitHubLooks | null;
  /** PAN-7501: the work of the last 24 hours by kind, the dearest first. */
  events: GitHubEventUsage[];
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
}

const EVENTS_SHOWN_MS = 24 * 60 * 60_000;
const EVENTS_NAMED = 3;

export interface GitHubEventUsage { kind: string; count: number; requests: number; highest: number; ceiling: number; aboveCeiling: number }

function eventUsage(events: readonly GitHubEventRecord[]): GitHubEventUsage[] {
  const byKind = new Map<string, GitHubEventRecord[]>();
  for (const event of events) byKind.set(event.kind, [...(byKind.get(event.kind) ?? []), event]);
  return [...byKind].map(([kind, rows]) => ({
    kind,
    count: rows.length,
    requests: rows.reduce((sum, row) => sum + row.requests, 0),
    highest: Math.max(...rows.map((row) => row.requests)),
    // The newest one: a ceiling only goes down.
    ceiling: rows.at(-1)!.ceiling,
    aboveCeiling: rows.filter((row) => row.requests > row.ceiling).length,
  })).sort((a, b) => b.highest / b.ceiling - a.highest / a.ceiling || a.kind.localeCompare(b.kind));
}

export function collectGitHubQuotaReport(nowMs: number = Date.now()): GitHubQuotaReport {
  const entries = readLedgerWindow(nowMs);
  const aggregate = aggregateLedger(entries);
  return {
    lastStart: readLastStart(),
    lastHour: readLastHour(),
    events: eventUsage(readGitHubEvents(nowMs - EVENTS_SHOWN_MS)),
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
  };
}

function localTime(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';
}

/** `5 minutes`, or how long a start lasted that was stopped earlier. */
function startLength({ startedAt, endedAt }: GitHubStartReport): string {
  // The record of a whole start can end a millisecond early.
  const minutes = Math.floor(((endedAt ?? startedAt) - startedAt + 1_000) / 60_000);
  return minutes === 0 ? 'less than a minute' : `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** PAN-7520: a record from before looks and work were counted apart has one number for both, and no goal holds for that. */
const startCounts = ({ automatic, work, writes, limit }: GitHubStartReport): string => (work === undefined
  ? `${automatic} automatic requests, looks and work together`
  : `${automatic} looks (goal: at most ${limit}), ${work + writes} requests of work`);

/** PAN-7438: the row of `pan doctor`. It is `ok` whatever the number, because the limit only reports and the user cannot change it. */
export function checkGitHubStart(): Array<{ name: string; status: 'ok'; message: string }> {
  const start = readLastStart();
  if (start === null) return [];
  return [{
    name: 'GitHub requests at start',
    status: 'ok',
    message: `in ${startLength(start)}: ${startCounts(start)}, ${start.connections} connections`,
  }];
}

/** PAN-7501: the row of `pan doctor` that holds the ceilings against what the work really sent. */
export function checkGitHubEvents(nowMs: number = Date.now()): Array<{ name: string; status: 'ok' | 'warn'; message: string }> {
  const events = readGitHubEvents(nowMs - EVENTS_SHOWN_MS);
  if (events.length === 0) return [];
  const name = 'GitHub requests per event';
  const above = events.filter((event) => event.requests > event.ceiling).sort((a, b) => b.requests / b.ceiling - a.requests / a.ceiling);
  if (above.length === 0) return [{ name, status: 'ok', message: `${events.length} in the last 24 hours, all within their ceiling` }];
  const named = above.slice(0, EVENTS_NAMED).map(({ kind, subject, requests, ceiling }) => `${kind} ${subject} ${requests} (ceiling ${ceiling})`);
  return [{ name, status: 'warn', message: `${above.length} of ${events.length} in the last 24 hours sent more than their ceiling: ${named.join(', ')}` }];
}

/** Both rows of `pan doctor`. */
export const checkGitHubRequests = () => [...checkGitHubStart(), ...checkGitHubEvents()];

function printEvents(events: readonly GitHubEventUsage[]): void {
  console.log(chalk.bold('Work, last 24 hours'));
  if (events.length === 0) {
    console.log(chalk.dim('  (no work asked GitHub)\n'));
    return;
  }
  console.log(chalk.dim(`  ${'event'.padEnd(22)}${['count', 'requests', 'highest', 'ceiling', 'above it'].map((name) => name.padStart(10)).join('')}`));
  for (const row of events) {
    const line = `  ${row.kind.padEnd(22)}${[row.count, row.requests, row.highest, row.ceiling, row.aboveCeiling].map((count) => String(count).padStart(10)).join('')}`;
    console.log(row.aboveCeiling > 0 ? chalk.yellow(line) : line);
  }
  console.log('');
}

/** PAN-7648: the four numbers of a start or of an hour, and by caller where one had to wait. */
function printLooks({ wanted, made, refused, longestGapMs, longestGapCaller, callers }: GitHubLooks, enforced: boolean): void {
  const gap = longestGapCaller === null ? 'none' : `${Math.round(longestGapMs / 1_000)} s (${longestGapCaller})`;
  const line = `  looks: ${wanted} wanted, ${made} made, ${refused} refused, longest gap ${gap}`;
  console.log(longestGapMs > 60_000 ? chalk.yellow(line) : line);
  if (refused === 0) return;
  if (!enforced) console.log(chalk.dim('  the limit only counts: every look went out, and these numbers say what it would have done'));
  for (const row of callers.filter((one) => one.refused > 0)) {
    console.log(`  ${row.caller.padEnd(22)}${row.from.padEnd(9)}${String(row.wanted).padStart(6)} wanted${String(row.refused).padStart(6)} refused${String(Math.round(row.longestGapMs / 1_000)).padStart(6)} s`);
  }
}

function printLastHour(hour: GitHubLooks | null, enforced: boolean): void {
  if (hour === null) return;
  console.log(chalk.bold('Last hour of looks'));
  console.log(`  ${new Date(hour.startedAt).toLocaleString()} to ${new Date(hour.endedAt ?? hour.startedAt).toLocaleTimeString()}`);
  printLooks(hour, enforced);
  console.log('');
}

function printLastStart(start: GitHubStartReport | null): void {
  console.log(chalk.bold('Last start'));
  if (start === null) {
    console.log(chalk.dim('  (no start of the dashboard is recorded yet)\n'));
    return;
  }
  console.log(`  ${new Date(start.startedAt).toLocaleString()}, the first ${startLength(start)}: ${startCounts(start)}, ${start.connections} connections`);
  console.log(`  ${start.deliberate} more for what you or an agent did`);
  if (start.looks) printLooks(start.looks, start.enforced);
  else if (start.refused > 0) console.log(`  the limit ${start.enforced ? 'refused' : 'only reports: it would have refused'} ${start.refused} looks`);
  if (start.outsideDoor > 0) console.log(chalk.yellow(`  ${start.outsideDoor} requests did not pass Overdeck's network door`));
  if (start.otherCommands) console.log(chalk.dim(`  other processes (agents, pan) ran ${start.otherCommands} gh commands meanwhile`));
  if (start.estimated) console.log(chalk.dim('  a gh command did not say how many requests it sent; it counts as one'));
  if (start.callers.length > 0) {
    console.log(chalk.dim(`  ${'caller'.padEnd(22)}${'process'.padEnd(9)}${[start.work === undefined ? 'automatic' : 'looks', 'work', 'writes', 'you/agent', 'connections'].map((name) => name.padStart(12)).join('')}`));
  }
  for (const row of start.callers) {
    const counts = [row.automatic, row.work ?? '-', row.writes, row.deliberate, row.connections];
    console.log(`  ${row.caller.padEnd(22)}${row.from.padEnd(9)}${counts.map((count) => String(count).padStart(12)).join('')}`);
  }
  console.log('');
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

function printReport(report: GitHubQuotaReport): void {
  console.log(chalk.bold('\nGitHub API quota (this machine)\n'));

  printLastStart(report.lastStart);
  printLastHour(report.lastHour, report.lastStart?.enforced === true);
  printEvents(report.events);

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
