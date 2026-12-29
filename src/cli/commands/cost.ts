import { exitCli } from '../exit.js';
import { Effect } from 'effect';
import { join } from 'node:path';
/**
 * Cost CLI Commands
 *
 * Track and report AI usage costs
 */

import { Command } from 'commander';
import chalk from 'chalk';
import {
  readTodayCosts,
  getDailySummary,
  getWeeklySummary,
  getMonthlySummary,
  generateReport,
  createBudget,
  getAllBudgets,
  checkBudget,
  deleteBudget,
  readIssueCosts,
  summarizeCosts,
} from '../../lib/cost.js';
import type { BudgetReservationRow } from '@overdeck/contracts';
import { formatDisplayCost } from '../../lib/currency/display.js';
import { syncWalFromAllProjects } from '../../lib/costs/sync-wal.js';
import { reconcile as reconcileClaudeTranscripts, type ReconcileResult } from '../../lib/costs/reconciler.js';
import { CostDoorLive, CostWriter, type CostReconcileSummary } from '../../lib/overdeck/cost.js';
import {
  createCostWritePacer,
  DEFAULT_COST_WRITE_PACING,
  estimateCostWriteDurationMs,
  type CostWriteAdded,
  type CostWritePacer,
  type CostWriteProgress,
} from '../../lib/overdeck/cost-batch.js';
import { getAgentRollup, getCostForIssueAggregate, getEffortRollup, type EffortRollup, type IssueAggregate } from '../../lib/overdeck/cost-sync.js';
import { codexHome, codexSessionsRoot } from '../../lib/runtimes/storage/codex.js';
import { piSessionsRoot, piUserAgentDir } from '../../lib/runtimes/storage/pi.js';
import { getLegacyHome } from '../../lib/paths.js';
import { holdReasonText, type HoldDetail, type HoldReason, type LimitScopeKind } from '../../lib/cloister/factory-limits.js';
import { callDashboard, errorText } from './dashboard-call.js';

/**
 * Run the cost sync action (shared by `pan cost sync` and `pan sync-costs`).
 */
export async function runCostSync(): Promise<void> {
  try {
    console.log(chalk.bold('Syncing cost events from project WAL files...'));
    const result = await syncWalFromAllProjects();

    if (result.filesScanned === 0) {
      console.log(chalk.yellow('No WAL files found. Make sure projects are registered and have cost events.'));
      return;
    }

    console.log();
    console.log(`Files scanned: ${result.filesScanned}`);
    console.log(`Imported:     ${chalk.green(result.imported)} new events`);
    console.log(`Duplicates:   ${chalk.dim(result.duplicates)} skipped`);

    if (Object.keys(result.byProject).length > 0) {
      console.log();
      console.log(chalk.bold('By Project:'));
      for (const [project, stats] of Object.entries(result.byProject)) {
        console.log(`  ${project}: ${chalk.green(stats.imported)} imported, ${stats.files} file(s)`);
      }
    }

    if (result.errors.length > 0) {
      console.log();
      console.log(chalk.yellow(`Warnings (${result.errors.length}):`));
      for (const err of result.errors) {
        console.log(`  ${chalk.dim(err)}`);
      }
    }
  } catch (error: unknown) {
    console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
    return exitCli(1);
  }
}

interface BackfillSourceSummary {
  source: 'claude' | 'ohmypi' | 'codex';
  sessionsScanned: number;
  eventsImported: number;
  duplicatesSkipped: number;
  cacheSkipped: number;
  errors: number;
  earliestEventTs: string | null;
  latestEventTs: string | null;
  usd: number;
  /** The number of new events with cost 0, by model. */
  unpriced: Record<string, number>;
  /** Claude only: transcripts of Overdeck's own background calls, which are left out. */
  ownCalls?: number;
  sessionsFound?: string[];
}

function fromClaudeReconcile(result: ReconcileResult, added: CostWriteAdded): BackfillSourceSummary {
  return {
    source: 'claude',
    ...added,
    ownCalls: result.ownCalls,
    sessionsFound: result.sessionsFound,
    sessionsScanned: result.sessionsScanned,
    eventsImported: result.eventsImported,
    duplicatesSkipped: result.duplicatesSkipped,
    cacheSkipped: result.cacheSkipped,
    errors: result.errors.length,
    earliestEventTs: result.earliestEventTs,
    latestEventTs: result.latestEventTs,
  };
}

function fromDoorReconcile(source: 'ohmypi' | 'codex', result: CostReconcileSummary, added: CostWriteAdded): BackfillSourceSummary {
  return {
    source,
    ...added,
    sessionsScanned: result.sessionsScanned,
    eventsImported: result.eventsImported,
    duplicatesSkipped: result.duplicatesSkipped,
    cacheSkipped: result.cacheSkipped,
    errors: result.errors.length,
    earliestEventTs: result.earliestEventTs,
    latestEventTs: result.latestEventTs,
  };
}

function printBackfillSummary(summaries: BackfillSourceSummary[], write: boolean): void {
  const importedLabel = write ? 'Events imported' : 'Would import';
  console.log(chalk.bold(write ? 'Cost Backfill Summary' : 'Cost Backfill Summary (dry run)'));
  console.log();
  for (const summary of summaries) {
    console.log(chalk.bold(summary.source));
    console.log(`  Sessions scanned:     ${summary.sessionsScanned}`);
    console.log(`  ${importedLabel}:        ${write ? chalk.green(summary.eventsImported) : chalk.yellow(summary.eventsImported)}`);
    console.log(`  Cost:                 ${formatDisplayCost(summary.usd)}`);
    const unpriced = Object.entries(summary.unpriced).sort(([, a], [, b]) => b - a);
    if (unpriced.length > 0) {
      const count = unpriced.reduce((sum, [, n]) => sum + n, 0);
      console.log(`  Without a price:      ${chalk.yellow(`${formatCount(count)} (${unpriced.map(([model, n]) => `${model}: ${formatCount(n)}`).join(', ')})`)}`);
    }
    if (summary.ownCalls) console.log(`  Own background calls: ${chalk.dim(`${formatCount(summary.ownCalls)} left out, already recorded`)}`);
    console.log(`  Duplicates skipped:   ${chalk.dim(summary.duplicatesSkipped)}`);
    console.log(`  Cache skipped:        ${chalk.dim(summary.cacheSkipped)}`);
    console.log(`  Errors:               ${summary.errors === 0 ? summary.errors : chalk.yellow(summary.errors)}`);
    console.log(`  Earliest event ts:    ${summary.earliestEventTs ?? chalk.dim('none')}`);
    console.log(`  Latest event ts:      ${summary.latestEventTs ?? chalk.dim('none')}`);
    console.log();
  }
  if (!write) {
    console.log(chalk.dim('Run with --write to persist non-duplicate cost events.'));
  }
}

type BackfillSource = BackfillSourceSummary['source'];

interface BackfillPassHooks {
  /** Only these sessions of Claude Code, and no other source (PAN-7899). */
  sessions?: readonly string[];
  /** The pacer for a source, requested just before that source runs. */
  pacer?: (source: BackfillSource) => CostWritePacer;
  /** Called after each source finishes. */
  done?: (source: BackfillSource, summary: BackfillSourceSummary) => void;
}

async function runBackfillPass(dryRun: boolean, hooks: BackfillPassHooks = {}): Promise<BackfillSourceSummary[]> {
  const codexSessionRoot = codexSessionsRoot(codexHome());
  const piSessionRoot = piSessionsRoot(piUserAgentDir());
  const legacyPiAgentsRoot = join(getLegacyHome(), 'agents');
  const summaries: BackfillSourceSummary[] = [];
  const finish = (summary: BackfillSourceSummary) => {
    summaries.push(summary);
    hooks.done?.(summary.source, summary);
  };
  const pacerOf = (source: BackfillSource) => hooks.pacer?.(source) ?? createCostWritePacer();

  const claudePacer = pacerOf('claude');
  finish(fromClaudeReconcile(
    await reconcileClaudeTranscripts({ dryRun, includePi: false, pacer: claudePacer, sessions: hooks.sessions }),
    claudePacer.added,
  ));
  if (hooks.sessions) return summaries;
  const ohmypiPacer = pacerOf('ohmypi');
  finish(fromDoorReconcile('ohmypi', await Effect.runPromise(
    CostWriter.use((writer) => writer.reconcile({
      source: 'ohmypi',
      dryRun,
      extraRootSpecs: [
        { kind: 'ohmypi-global', root: piSessionRoot },
        { kind: 'ohmypi-legacy-agents', root: legacyPiAgentsRoot },
      ],
      pacer: ohmypiPacer,
    })).pipe(
      Effect.provide(CostDoorLive),
    ),
  ), ohmypiPacer.added));
  const codexPacer = pacerOf('codex');
  finish(fromDoorReconcile('codex', await Effect.runPromise(
    CostWriter.use((writer) => writer.reconcile({ source: 'codex', dryRun, extraRoots: [codexSessionRoot], pacer: codexPacer })).pipe(
      Effect.provide(CostDoorLive),
    ),
  ), codexPacer.added));
  return summaries;
}

const formatCount = (n: number) => n.toLocaleString('en-US');

/** One progress line of a `pan cost backfill --write` source (PAN-6109). */
export function formatBackfillProgress(source: BackfillSource, progress: CostWriteProgress, total: number): string {
  const written = progress.inserted;
  const percent = total > 0 ? Math.min(100, (written / total) * 100) : 100;
  const elapsedS = Math.round(progress.elapsedMs / 1000);
  const left = written === 0
    ? '?'
    : written >= total
      ? '0'
      : String(Math.round(((total - written) * progress.elapsedMs) / written / 1000));
  return `[${source}] ${formatCount(written)} / ${formatCount(total)} new events written (${percent.toFixed(1)}%)`
    + ` · ${formatCount(progress.duplicates)} already recorded · ${elapsedS} s elapsed · about ${left} s left`;
}

/** The pre-write estimate: the write pass repeats the dry pass's transcript scan and dedup checks, then writes (PAN-6201). */
export function formatBackfillEstimate(dryPassMs: number, writeMs: number): string {
  const dryS = Math.ceil(dryPassMs / 1000);
  const writeS = Math.ceil(writeMs / 1000);
  return `Expected time: about ${formatCount(dryS + writeS)} s (${formatCount(dryS)} s for the dry pass, which the write pass repeats, plus about ${formatCount(writeS)} s of database writes).`;
}

/** The final line of a `pan cost backfill --write` source: actual writes next to the dry-run estimate. */
export function formatBackfillFinish(source: BackfillSource, totals: CostWriteProgress, estimate: number): string {
  return `[${source}] finished: ${formatCount(totals.inserted)} new events written`
    + ` in ${Math.round(totals.elapsedMs / 1000)} s (estimated ${formatCount(estimate)})`;
}

/** Every chosen session needs a transcript. Called after the dry pass, so before anything is written. */
function requireSessions(sessions: readonly string[] | undefined, [claude]: BackfillSourceSummary[]): void {
  const missing = (sessions ?? []).filter((id) => !claude?.sessionsFound?.includes(id));
  if (missing.length > 0) throw new Error(`No Claude Code transcript for ${missing.join(', ')}. Nothing was written.`);
}

export async function runCostBackfill(options: { write?: boolean; sessions?: readonly string[] } = {}): Promise<BackfillSourceSummary[]> {
  const { sessions } = options;
  if (!options.write) {
    const summaries = await runBackfillPass(true, { sessions });
    requireSessions(sessions, summaries);
    printBackfillSummary(summaries, false);
    return summaries;
  }

  // Dry pass first: count new events per source. One pacer per source shares
  // its seenKeys across transcript files, so a repeated request id counts once.
  const dryStartedAt = performance.now();
  const dryRun = await runBackfillPass(true, { sessions });
  requireSessions(sessions, dryRun);
  const dryPassMs = performance.now() - dryStartedAt;
  const estimates = new Map(dryRun.map((summary) => [summary.source, summary.eventsImported] as const));
  const total = dryRun.reduce((sum, summary) => sum + summary.eventsImported, 0);
  for (const summary of dryRun) {
    console.log(`  ${summary.source}: ${formatCount(summary.eventsImported)} new cost events`);
  }
  if (total === 0) {
    // Still run the write pass: it records skip verdicts.
    console.log('No new cost events to write.');
  } else {
    const { maxRowsPerTx, maxLockHoldMs, pauseMs } = DEFAULT_COST_WRITE_PACING;
    console.log(
      `Writing ${formatCount(total)} new cost events in batches of at most ${formatCount(maxRowsPerTx)} rows`
      + ` (lock held ≤${maxLockHoldMs} ms, then a ${pauseMs} ms pause).`,
    );
    console.log(formatBackfillEstimate(dryPassMs, estimateCostWriteDurationMs(total)));
  }

  const writePacers = new Map<BackfillSource, CostWritePacer>();
  const summaries = await runBackfillPass(false, {
    sessions,
    pacer: (source) => {
      const estimate = estimates.get(source) ?? 0;
      const pacer = createCostWritePacer({
        onProgress: (progress) => console.log(formatBackfillProgress(source, progress, estimate)),
      });
      writePacers.set(source, pacer);
      return pacer;
    },
    done: (source) => {
      const pacer = writePacers.get(source);
      if (!pacer) return;
      // A final progress line only for a source that wrote; an idle one prints just the finish line.
      if (pacer.totals.transactions > 0) pacer.finish();
      console.log(formatBackfillFinish(source, pacer.totals, estimates.get(source) ?? 0));
    },
  });
  printBackfillSummary(summaries, true);
  return summaries;
}

export function formatIssueCostAggregate(issueId: string, aggregate: IssueAggregate): string[] {
  const lines = [
    chalk.bold(`Costs for ${issueId.toUpperCase()}`),
    '',
    `Total Cost: ${chalk.green(formatDisplayCost(aggregate.totalCost))}`,
    `API Calls: ${Object.values(aggregate.stages).reduce((sum, stage) => sum + stage.calls, 0)}`,
    `Tokens: ${(
      aggregate.inputTokens
      + aggregate.outputTokens
      + aggregate.cacheReadTokens
      + aggregate.cacheWriteTokens
    ).toLocaleString()}`,
    '',
  ];

  if (Object.keys(aggregate.models).length > 0) {
    lines.push(chalk.bold('By Model'));
    for (const [model, stats] of Object.entries(aggregate.models)) {
      lines.push(`  ${model}: ${formatDisplayCost(stats.cost)}`);
    }
    lines.push('');
  }

  const reviewStages = Object.entries(aggregate.stages)
    .filter(([stage]) => stage === 'review' || stage.startsWith('review.'));
  if (reviewStages.length > 0) {
    lines.push(chalk.bold('By Review Role'));
    for (const [stage, stats] of reviewStages) {
      const label = stage === 'review' ? 'synthesis' : stage.slice('review.'.length);
      lines.push(`  ${label}: ${formatDisplayCost(stats.cost)} (${stats.calls} call${stats.calls === 1 ? '' : 's'})`);
    }
    lines.push('');
  }

  const agentRows = getAgentRollup(issueId);
  if (agentRows.length > 0) {
    lines.push(chalk.bold('By Agent'));
    for (const row of agentRows) {
      const label = row.role === 'other'
        ? row.agentId
        : `${row.role} ${chalk.dim(row.agentId)}`;
      lines.push(`  ${label}: ${formatDisplayCost(row.totalCost)} (${row.calls} call${row.calls === 1 ? '' : 's'})`);
    }
    lines.push('');
  }

  return lines;
}

export function formatEffortRollup(rows: EffortRollup[], issueId?: string): string[] {
  if (rows.length === 0) return ['No cost events found.'];

  const lines = [
    chalk.bold(`Costs by effort${issueId ? ` for ${issueId.toUpperCase()}` : ''}`),
    '',
  ];
  for (const row of rows) {
    lines.push(`  ${row.effort.padEnd(10)} ${formatDisplayCost(row.totalCost)}  ${row.calls} calls  ${row.totalTokens.toLocaleString()} tokens`);
  }
  return lines;
}

// ── PAN-6517: budget holds ─────────────────────────────────────────────────

export interface BudgetHoldWire {
  id: string;
  issueId: string;
  projectKey: string;
  scope: LimitScopeKind;
  scopeKey: string;
  reason: HoldReason;
  detail: HoldDetail;
  createdAt: string;
}

export interface CostHoldsDeps {
  callDashboard?: typeof callDashboard;
  log?: (line: string) => void;
}

export const OPERATOR_ONLY_RESUME = 'Budget resumes are an operator decision; run this from your own terminal.';

/** One line per open hold: id, issue, scope, reason text, then settled and in-flight spend in their own columns. */
export function formatBudgetHolds(holds: readonly BudgetHoldWire[]): string[] {
  if (holds.length === 0) return ['No budget holds.'];
  return holds.map((hold) => [
    hold.id,
    hold.issueId,
    hold.scope,
    holdReasonText(hold.scope, hold.reason, hold.detail),
    `settled ${formatDisplayCost(hold.detail.settled ?? null, { empty: '-' })}`,
    `in flight ${formatDisplayCost(hold.detail.inFlight ?? null, { empty: '-' })}`,
  ].join('  '));
}

/** `pan cost holds`: the open budget holds. */
export async function runCostHolds(options: { json?: boolean }, deps: CostHoldsDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const response = await (deps.callDashboard ?? callDashboard)('/api/budgets/holds', { method: 'GET' });
  if (!response.ok) throw new Error(await errorText(response));
  const { holds } = await response.json() as { holds: BudgetHoldWire[] };
  if (options.json) log(JSON.stringify(holds, null, 2));
  else for (const line of formatBudgetHolds(holds)) log(line);
  return 0;
}

/** One line per reservation: agent, issue, role, reserved and recorded in their own columns, then what became of it. */
export function formatBudgetReservations(rows: readonly BudgetReservationRow[]): string[] {
  if (rows.length === 0) return ['No budget reservations.'];
  return rows.map((row) => [
    row.agentId,
    row.issueId,
    row.role,
    `reserved ${formatDisplayCost(row.estimateUsd)}`,
    `recorded ${formatDisplayCost(row.recordedUsd)}`,
    row.status === 'open' ? 'open' : `settled (${row.settleReason ?? 'unknown'})`,
    `agent ${row.agentState}`,
    ...(row.checkpoint === 'not-due' ? [] : [`checkpoint ${row.checkpoint}`]),
  ].join('  '));
}

/** `pan cost reservations`: what workers and specialists reserved, open or settled in the last 24 hours. */
export async function runCostReservations(options: { json?: boolean }, deps: CostHoldsDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const response = await (deps.callDashboard ?? callDashboard)('/api/budgets/holds?reservations=1', { method: 'GET' });
  if (!response.ok) throw new Error(await errorText(response));
  // A dashboard that runs an older build answers no reservations.
  const { reservations = [] } = await response.json() as { reservations?: BudgetReservationRow[] };
  if (options.json) log(JSON.stringify(reservations, null, 2));
  else for (const line of formatBudgetReservations(reservations)) log(line);
  return 0;
}

export interface CostResumeOptions {
  addUsd?: string;
  addMinutes?: string;
  addRetries?: string;
  allowUnpriced?: boolean;
  reason?: string;
}

/** `pan cost resume`: an operator's logged adjustment. Refused inside an agent session. */
export async function runCostResume(holdId: string, options: CostResumeOptions, deps: CostHoldsDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  if (process.env.OVERDECK_AGENT_ID) {
    console.error(OPERATOR_ONLY_RESUME);
    return 1;
  }
  const add: { usd?: number; minutes?: number; retries?: number } = {};
  if (options.addUsd !== undefined) add.usd = Number(options.addUsd);
  if (options.addMinutes !== undefined) add.minutes = Number(options.addMinutes);
  if (options.addRetries !== undefined) add.retries = Number(options.addRetries);
  const body: Record<string, unknown> = { reason: options.reason ?? '' };
  if (Object.keys(add).length > 0) body.add = add;
  if (options.allowUnpriced) body.allowUnpriced = true;
  const response = await (deps.callDashboard ?? callDashboard)(`/api/budgets/holds/${encodeURIComponent(holdId)}/resume`, { method: 'POST', body });
  if (!response.ok) {
    console.error(await errorText(response));
    return 1;
  }
  const result = await response.json() as { resolved: string[]; next?: string };
  log(`Resumed ${result.resolved.length} hold(s). ${result.next ?? 'Start the issue again to continue.'}`);
  return 0;
}

export function createCostCommand(): Command {
  const cost = new Command('cost')
    .description('Track and report AI usage costs');

  // Show today's costs
  cost
    .command('today')
    .description('Show today\'s cost summary')
    .option('-d, --detail', 'Show individual entries')
    .action((options) => {
      try {
        const summary = getDailySummary();

        console.log(chalk.bold('Today\'s Cost Summary'));
        console.log();
        console.log(`Total Cost: ${chalk.green(formatDisplayCost(summary.totalCost))}`);
        console.log(`API Calls: ${summary.entryCount}`);
        console.log(`Tokens: ${summary.totalTokens.total.toLocaleString()}`);
        console.log(`  Input: ${summary.totalTokens.input.toLocaleString()}`);
        console.log(`  Output: ${summary.totalTokens.output.toLocaleString()}`);
        console.log();

        if (Object.keys(summary.byProvider).length > 0) {
          console.log(chalk.bold('By Provider'));
          for (const [provider, cost] of Object.entries(summary.byProvider)) {
            console.log(`  ${provider}: ${formatDisplayCost(cost)}`);
          }
          console.log();
        }

        if (Object.keys(summary.byModel).length > 0) {
          console.log(chalk.bold('By Model'));
          for (const [model, cost] of Object.entries(summary.byModel)) {
            console.log(`  ${model}: ${formatDisplayCost(cost)}`);
          }
          console.log();
        }

        if (options.detail) {
          const entries = readTodayCosts();
          if (entries.length > 0) {
            console.log(chalk.bold('Entries'));
            for (const entry of entries.slice(-10)) {
              const time = new Date(entry.timestamp).toLocaleTimeString();
              console.log(`  ${chalk.dim(time)} ${entry.model} ${formatDisplayCost(entry.cost)} ${entry.operation}`);
            }
            if (entries.length > 10) {
              console.log(chalk.dim(`  ... and ${entries.length - 10} more`));
            }
          }
        }
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  // Show weekly summary
  cost
    .command('week')
    .description('Show weekly cost summary')
    .action(() => {
      try {
        const summary = getWeeklySummary();

        console.log(chalk.bold('Weekly Cost Summary'));
        console.log(chalk.dim(`${summary.period.start} to ${summary.period.end}`));
        console.log();
        console.log(`Total Cost: ${chalk.green(formatDisplayCost(summary.totalCost))}`);
        console.log(`API Calls: ${summary.entryCount}`);
        console.log(`Tokens: ${summary.totalTokens.total.toLocaleString()}`);
        console.log();

        if (Object.keys(summary.byProvider).length > 0) {
          console.log(chalk.bold('By Provider'));
          for (const [provider, cost] of Object.entries(summary.byProvider)) {
            console.log(`  ${provider}: ${formatDisplayCost(cost)}`);
          }
          console.log();
        }

        if (Object.keys(summary.byIssue).length > 0) {
          console.log(chalk.bold('Top Issues by Cost'));
          const sorted = Object.entries(summary.byIssue)
            .sort(([, a], [, b]) => b - a)
            .slice(0, 5);
          for (const [issue, cost] of sorted) {
            console.log(`  ${issue}: ${formatDisplayCost(cost)}`);
          }
        }
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  // Show monthly summary
  cost
    .command('month')
    .description('Show monthly cost summary')
    .action(() => {
      try {
        const summary = getMonthlySummary();

        console.log(chalk.bold('Monthly Cost Summary'));
        console.log(chalk.dim(`${summary.period.start} to ${summary.period.end}`));
        console.log();
        console.log(`Total Cost: ${chalk.green(formatDisplayCost(summary.totalCost))}`);
        console.log(`API Calls: ${summary.entryCount}`);
        console.log(`Tokens: ${summary.totalTokens.total.toLocaleString()}`);
        console.log();

        if (Object.keys(summary.byProvider).length > 0) {
          console.log(chalk.bold('By Provider'));
          for (const [provider, cost] of Object.entries(summary.byProvider)) {
            console.log(`  ${provider}: ${formatDisplayCost(cost)}`);
          }
          console.log();
        }

        if (Object.keys(summary.byModel).length > 0) {
          console.log(chalk.bold('By Model'));
          for (const [model, cost] of Object.entries(summary.byModel)) {
            console.log(`  ${model}: ${formatDisplayCost(cost)}`);
          }
          console.log();
        }

        if (Object.keys(summary.byIssue).length > 0) {
          console.log(chalk.bold('Top 10 Issues by Cost'));
          const sorted = Object.entries(summary.byIssue)
            .sort(([, a], [, b]) => b - a)
            .slice(0, 10);
          for (const [issue, cost] of sorted) {
            console.log(`  ${issue}: ${formatDisplayCost(cost)}`);
          }
        }
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  // Generate report
  cost
    .command('report')
    .description('Generate a cost report')
    .option('-s, --start <date>', 'Start date (YYYY-MM-DD)')
    .option('-e, --end <date>', 'End date (YYYY-MM-DD)')
    .action((options) => {
      try {
        const end = options.end || new Date().toISOString().split('T')[0];
        const start = options.start || (() => {
          const d = new Date();
          d.setDate(d.getDate() - 30);
          return d.toISOString().split('T')[0];
        })();

        const report = generateReport(start, end);
        console.log(report);
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  // Show costs for an issue
  cost
    .command('issue <issueId>')
    .description('Show costs for a specific issue')
    .option('-d, --days <n>', 'Number of days to look back', '30')
    .action((issueId: string, options) => {
      try {
        const aggregate = getCostForIssueAggregate(issueId);
        if (aggregate) {
          for (const line of formatIssueCostAggregate(issueId, aggregate)) {
            console.log(line);
          }
          return;
        }

        const entries = readIssueCosts(issueId, parseInt(options.days, 10));

        if (entries.length === 0) {
          console.log(chalk.dim('No costs found for issue:'), issueId);
          return;
        }

        const summary = summarizeCosts(entries);

        console.log(chalk.bold(`Costs for ${issueId}`));
        console.log();
        console.log(`Total Cost: ${chalk.green(formatDisplayCost(summary.totalCost))}`);
        console.log(`API Calls: ${summary.entryCount}`);
        console.log(`Tokens: ${summary.totalTokens.total.toLocaleString()}`);
        console.log();

        if (Object.keys(summary.byModel).length > 0) {
          console.log(chalk.bold('By Model'));
          for (const [model, cost] of Object.entries(summary.byModel)) {
            console.log(`  ${model}: ${formatDisplayCost(cost)}`);
          }
        }
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  // Show costs grouped by reasoning effort
  cost
    .command('effort')
    .description('Show costs grouped by reasoning effort')
    .option('-i, --issue <issueId>', 'Limit to one issue')
    .option('--json', 'Print JSON')
    .action((options: { issue?: string; json?: boolean }) => {
      try {
        const rows = getEffortRollup(options.issue);
        if (options.json) {
          console.log(JSON.stringify(rows, null, 2));
          return;
        }
        for (const line of formatEffortRollup(rows, options.issue)) {
          console.log(line);
        }
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  // Budget subcommands
  const budget = cost
    .command('budget')
    .description('Manage cost budgets');

  // Create a budget
  budget
    .command('create <name>')
    .description('Create a cost budget')
    .option('-l, --limit <amount>', 'Budget limit in USD', '100')
    .option('-t, --type <type>', 'Budget type (daily, monthly, project, issue, feature)', 'monthly')
    .option('-a, --alert <threshold>', 'Alert threshold (0-1)', '0.8')
    .action((name: string, options) => {
      try {
        const newBudget = createBudget({
          name,
          type: options.type as any,
          limit: parseFloat(options.limit),
          currency: 'USD',
          alertThreshold: parseFloat(options.alert),
          enabled: true,
        });

        console.log(chalk.green('✓ Budget created'));
        console.log(`  ID: ${chalk.cyan(newBudget.id)}`);
        console.log(`  Name: ${newBudget.name}`);
        console.log(`  Type: ${newBudget.type}`);
        console.log(`  Limit: ${formatDisplayCost(newBudget.limit)}`);
        console.log(`  Alert at: ${(newBudget.alertThreshold * 100).toFixed(0)}%`);
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  // List budgets
  budget
    .command('list')
    .description('List all budgets')
    .action(() => {
      try {
        const budgets = getAllBudgets();

        if (budgets.length === 0) {
          console.log(chalk.dim('No budgets configured'));
          console.log(chalk.dim('Create one with: pan cost budget create "Monthly Limit" --limit 100'));
          return;
        }

        console.log(chalk.bold('Budgets'));
        console.log();

        for (const b of budgets) {
          const status = checkBudget(b.id);
          const percentStr = `${(status.percentUsed * 100).toFixed(0)}%`;

          let statusColor = chalk.green;
          if (status.exceeded) {
            statusColor = chalk.red;
          } else if (status.alert) {
            statusColor = chalk.yellow;
          }

          console.log(`${b.enabled ? '●' : '○'} ${chalk.cyan(b.id)} ${b.name}`);
          console.log(`  Type: ${b.type}`);
          console.log(`  Limit: ${formatDisplayCost(b.limit)}`);
          console.log(`  Spent: ${statusColor(formatDisplayCost(b.spent))} (${statusColor(percentStr)})`);
          console.log(`  Remaining: ${formatDisplayCost(status.remaining)}`);
          console.log();
        }
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  // Check a budget
  budget
    .command('check <id>')
    .description('Check budget status')
    .action((id: string) => {
      try {
        const status = checkBudget(id);

        if (!status.budget) {
          console.log(chalk.red('Budget not found:'), id);
          return exitCli(1);
        }

        const b = status.budget;
        const percentStr = `${(status.percentUsed * 100).toFixed(0)}%`;

        let statusColor = chalk.green;
        let statusText = 'OK';
        if (status.exceeded) {
          statusColor = chalk.red;
          statusText = 'EXCEEDED';
        } else if (status.alert) {
          statusColor = chalk.yellow;
          statusText = 'WARNING';
        }

        console.log(chalk.bold(b.name));
        console.log();
        console.log(`Status: ${statusColor(statusText)}`);
        console.log(`Limit: ${formatDisplayCost(b.limit)}`);
        console.log(`Spent: ${statusColor(formatDisplayCost(b.spent))} (${statusColor(percentStr)})`);
        console.log(`Remaining: ${formatDisplayCost(status.remaining)}`);
        console.log(`Alert Threshold: ${(b.alertThreshold * 100).toFixed(0)}%`);
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  // Delete a budget
  budget
    .command('delete <id>')
    .description('Delete a budget')
    .action((id: string) => {
      try {
        const success = deleteBudget(id);

        if (success) {
          console.log(chalk.green('✓ Budget deleted'));
        } else {
          console.log(chalk.red('Budget not found:'), id);
          return exitCli(1);
        }
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  // Sync cost events from all project WAL files
  cost
    .command('holds')
    .description('List work launches paused by a hard budget')
    .option('--json', 'Print the holds as JSON')
    .action(async (options: { json?: boolean }) => {
      try {
        await runCostHolds(options);
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  cost
    .command('reservations')
    .description('List what workers and specialists reserved under a hard budget')
    .option('--json', 'Print the reservations as JSON')
    .action(async (options: { json?: boolean }) => {
      try {
        await runCostReservations(options);
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  cost
    .command('resume <holdId>')
    .description('Raise a paused budget with a logged adjustment (operator only)')
    .option('--add-usd <n>', 'Raise the spend limit by this many US dollars')
    .option('--add-minutes <n>', 'Raise the elapsed-time limit by this many minutes')
    .option('--add-retries <n>', 'Raise the retry limit by this many retries')
    .option('--allow-unpriced', 'Allow a model with no price for this run')
    .requiredOption('--reason <text>', 'Why the budget is raised (kept in the audit log)')
    .action(async (holdId: string, options: CostResumeOptions) => {
      try {
        const code = await runCostResume(holdId, options);
        if (code !== 0) return exitCli(code);
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  cost
    .command('sync')
    .description('Import cost events from per-project WAL files into the local database')
    .action(runCostSync);

  cost
    .command('backfill')
    .description('Reconstruct cost events from stored harness session transcripts')
    .option('--write', 'Persist non-duplicate reconstructed cost events in paced batches; prints the expected write time first, then progress')
    .option('--session <id...>', 'Only these Claude Code sessions and their subagents; reads their transcripts from the start')
    .action(async (options) => {
      try {
        await runCostBackfill({ write: Boolean(options.write), sessions: options.session });
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  cost
    .command('restore-double-counted')
    .description('Put back the cost entries that Overdeck took out because a reply had been counted twice')
    .option('--write', 'Do it; without this option it only says what it would put back')
    .action(async (options) => {
      try {
        const { runRestoreDoubleCounted } = await import('./cost-restore-double-counted.js');
        await runRestoreDoubleCounted({ write: Boolean(options.write) });
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  cost
    .command('remove-late-usage')
    .description('Take out the usage of subagents that Overdeck added afterwards because it had been missing')
    .option('--write', 'Do it; without this option it only says what it would take out')
    .action(async (options) => {
      try {
        const { runRemoveLateUsage } = await import('./cost-remove-late-usage.js');
        await runRemoveLateUsage({ write: Boolean(options.write) });
      } catch (error: unknown) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : String(error));
        return exitCli(1);
      }
    });

  return cost;
}
