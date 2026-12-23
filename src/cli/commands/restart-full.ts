/**
 * What makes `pan restart --full` end (PAN-7054): every stage prints what it
 * does and has a time limit, the approval wait has one too, and each way out
 * writes one entry to `restart-events.jsonl`, also a refusal or Ctrl-C. A run
 * that another approved restart already covered leaves that restart's entry.
 *
 * Before this, a run that waited for approval, or that could not reach the
 * dashboard's restart gate, looked hung and left no trace: the first event was
 * written only after the approval.
 */
import chalk from 'chalk';

import { exitCli } from '../exit.js';
import { applyBootGateEnv, type BootGateOptions } from '../../lib/boot-gates.js';
import { StageError, type StageFailure } from '../../lib/platform-lifecycle.js';
import { writeRestartEvent } from '../../lib/restart-status.js';

/** How long `pan restart --full` waits for the operator's approval. Other scopes wait without limit (PAN-3729). */
export const FULL_RESTART_APPROVAL_LIMIT_MS = 10 * 60_000;

/**
 * A stage's own subprocess gets this much less than the stage, so it is stopped
 * and reported by the stage itself and never outlives the command.
 */
export const SUBPROCESS_MARGIN_MS = 5_000;

/** Limits per stage: well above a slow but healthy run, so passing one means the stage is stuck. */
export const FULL_RESTART_STAGE_LIMIT_MS = {
  herdr: 60_000,
  stopDashboard: 60_000,
  stopTraefik: 60_000,
  /** `docker compose up -d` may pull the image. */
  startTraefik: 5 * 60_000,
  /** The first start downloads the pinned binary. */
  cliproxy: 3 * 60_000,
} as const;

/** A stage passed its limit. Its child process may still run, so the command must exit explicitly. */
export class StageTimeoutError extends StageError {}

/** Print the stage, run it, and fail it when it passes its limit. */
export async function runRestartStage<T>(
  label: string,
  stage: StageFailure['stage'],
  limitMs: number,
  run: () => Promise<T>,
): Promise<T> {
  console.log(chalk.dim(`  ${label}…`));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new StageTimeoutError({ stage, reason: `"${label}" did not finish within ${limitMs / 1000}s` })),
      limitMs,
    );
  });
  try {
    return await Promise.race([run(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Record a full restart that ended before it touched the dashboard. Best-effort. */
export async function recordFullRestartNotStarted(startedAt: number, error: string): Promise<void> {
  await writeRestartEvent({
    ts: new Date().toISOString(),
    trigger: 'pan restart',
    success: false,
    phase: 'failed',
    error,
    durationMs: Date.now() - startedAt,
    attempts: 1,
    pid: process.pid,
    initiator: process.env.OVERDECK_RESTART_INITIATOR ?? process.env.OVERDECK_AGENT_ID,
    issueId: process.env.OVERDECK_ISSUE_ID,
  });
}

const INTERRUPT_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 } as const;

/** Until disposed, Ctrl-C or SIGTERM records the interruption before the command exits. */
export function recordFullRestartInterrupts(startedAt: number, exit: (code: number) => Promise<never> = exitCli): () => void {
  const listeners = (['SIGINT', 'SIGTERM'] as const).map((signal) => {
    const listener = (): void => {
      void recordFullRestartNotStarted(startedAt, `interrupted by ${signal}`)
        .catch(() => undefined)
        .then(() => exit(INTERRUPT_EXIT_CODES[signal]));
    };
    process.once(signal, listener);
    return () => { process.off(signal, listener); };
  });
  return () => { for (const dispose of listeners) dispose(); };
}

/**
 * Bring this home's Herdr server back when it is down. It never stops or
 * restarts a running one: that closes every agent pane. Runs before the
 * approval wait, because it interrupts nothing. Resolves to why Herdr is still
 * down, or null.
 */
export async function ensureHerdrForFullRestart(options: BootGateOptions): Promise<string | null> {
  try {
    return await runRestartStage('Checking the Herdr session server', 'herdr', FULL_RESTART_STAGE_LIMIT_MS.herdr, async () => {
      const { ensureHerdrBeforeDashboard } = await import('../up-sidecars.js');
      return await ensureHerdrBeforeDashboard({ uid: process.getuid?.(), env: applyBootGateEnv({ ...process.env }, options) });
    });
  } catch (error) {
    const reason = error instanceof StageError ? error.failure.reason : String(error);
    console.log(chalk.yellow(`⚠ ${reason}`));
    return reason;
  }
}
