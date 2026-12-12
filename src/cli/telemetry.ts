import {
  TELEMETRY_CLI_VERBS,
  type TelemetryCliVerb,
  type TelemetryDurationBucket,
} from '@overdeck/contracts/telemetry-cli-verbs';
/**
 * CLI telemetry (`cli_command_run`, the daily instance heartbeat and buffered
 * `github_rate_limited` events). PAN-6443: `cli-run.ts` loads this module only
 * after the command has finished, so nothing here runs at import time.
 */
import {
  AnalyticsService,
  getAnalyticsService,
  shutdownAnalyticsServices,
  trackAnalyticsTask,
} from '../lib/telemetry/service.js';
import { maybeSendInstanceHeartbeat } from '../lib/telemetry/instance-heartbeat.js';
import type { GitHubRefusalEvent } from '../lib/github-quota/refusal-listeners.js';
import { flushLedgerWrites } from '../lib/github-quota/ledger.js';

export { exitCli } from './exit.js';

const TELEMETRY_CLI_VERB_SET = new Set<string>(TELEMETRY_CLI_VERBS);

export function bucketCliDuration(durationMs: number): TelemetryDurationBucket {
  if (durationMs < 100) return 'under_100ms';
  if (durationMs < 1_000) return '100ms-999ms';
  if (durationMs < 10_000) return '1s-9s';
  return '10s+';
}

export function resolveTelemetryCliVerb(argv: readonly string[]): TelemetryCliVerb {
  const verb = argv[2];
  return verb && TELEMETRY_CLI_VERB_SET.has(verb)
    ? verb as TelemetryCliVerb
    : 'other';
}

export class CliTelemetryLifecycle {
  private finishPromise: Promise<void> | undefined;
  private readonly analytics: Pick<AnalyticsService, 'capture' | 'shutdown'>;
  private readonly shutdown: () => Promise<void>;

  private readonly heartbeat: (() => Promise<unknown>) | undefined;

  constructor(
    analytics?: Pick<AnalyticsService, 'capture' | 'shutdown'>,
    private readonly startedAt = Date.now(),
    heartbeat?: () => Promise<unknown>,
  ) {
    this.analytics = analytics ?? getAnalyticsService('cli');
    this.shutdown = analytics
      ? () => analytics.shutdown()
      : shutdownAnalyticsServices;
    // PAN-4264: the daily instance_heartbeat (dashboard_running: false). An
    // injected analytics client gets none unless the caller passes one.
    this.heartbeat = heartbeat ?? (analytics ? undefined : async () => {
      // Loaded on first use to keep projects.ts out of the CLI startup graph.
      const { listProjectsSync } = await import('../lib/projects.js');
      return maybeSendInstanceHeartbeat({
        dashboardRunning: false,
        listProjects: listProjectsSync,
        listAgents: () => [],
        analytics: this.analytics,
      });
    });
  }

  finish(ok: boolean, argv: readonly string[] = process.argv, finishedAt = Date.now()): Promise<void> {
    this.finishPromise ??= this.finishOnce(ok, argv, finishedAt);
    return this.finishPromise;
  }

  private async finishOnce(ok: boolean, argv: readonly string[], finishedAt: number): Promise<void> {
    this.analytics.capture('cli_command_run', {
      verb: resolveTelemetryCliVerb(argv),
      ok,
      duration_ms: bucketCliDuration(Math.max(0, finishedAt - this.startedAt)),
    });
    // Tracked, not awaited: shutdownAnalyticsServices waits for it within its deadline.
    if (this.heartbeat) void trackAnalyticsTask(this.heartbeat());
    // PAN-4264: GitHub quota ledger lines are queued, not awaited; land them
    // before the process exits (every CLI exit path finishes here).
    await flushLedgerWrites();
    await this.shutdown();
  }
}

export interface FinishCliTelemetryInput {
  readonly ok: boolean;
  readonly argv: readonly string[];
  readonly startedAt: number;
  /** GitHub refusals recorded while the command ran (PAN-4264), reported now. */
  readonly refusals: readonly GitHubRefusalEvent[];
}

let cliTelemetry: CliTelemetryLifecycle | undefined;

/** Reports the finished command: buffered refusals, then `cli_command_run` and shutdown. */
export async function finishCliTelemetry(input: FinishCliTelemetryInput): Promise<void> {
  if (input.refusals.length > 0) {
    const { captureGitHubRateLimited } = await import('../lib/telemetry/github-quota-telemetry.js');
    for (const event of input.refusals) void trackAnalyticsTask(captureGitHubRateLimited(event));
  }
  cliTelemetry ??= new CliTelemetryLifecycle(undefined, input.startedAt);
  await cliTelemetry.finish(input.ok, input.argv);
}

export async function exitAfterTelemetry(
  code: number,
  telemetry: CliTelemetryLifecycle,
  exit: (code: number) => never = (exitCode) => process.exit(exitCode),
): Promise<never> {
  await telemetry.finish(code === 0);
  return exit(code);
}
