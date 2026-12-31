/**
 * Runs the parsed CLI program and finishes telemetry after it (PAN-6443).
 *
 * The CLI entry never imports `./telemetry.js` statically: that module loads
 * `posthog-node`, `effect` and the contracts barrel. This module imports only
 * zero-import leaves, so the boot graph stays small, and loads telemetry once
 * the command has finished (or inside `exitCli`).
 *
 * - Metadata invocations (`--version`, `-V`, `--help`, `-h`, `help`) run no
 *   command action, launch no Claude Code and send no telemetry.
 * - `pan vault` (PAN-2609 P-12) sends no telemetry but still flushes GitHub
 *   quota ledger writes.
 * - Every other invocation buffers GitHub refusals recorded during the command
 *   and reports them, with `cli_command_run`, after the command.
 * - A failure to load or run the exit finisher is ignored, so it never changes
 *   the exit code (PAN-6849).
 * - PAN-6907: `runCli` drains queued stdout/stderr before it exits on a Commander
 *   exit (help, usage errors) or rethrows a command error, so a slow pipe reader
 *   still gets everything the command wrote.
 */
import { registerCliExitFinalizer } from './exit.js';
import { drainStdio } from './stdio.js';
import { isCommanderExit } from './commander-exit.js';
import { herdrCliHint } from './herdr-hint.js';
import {
  markCliExitingForProcess,
  setAnalyticsClientTypeForProcess,
  setCliTelemetryFlushForProcess,
} from '../lib/telemetry/process-mode.js';
import { onGitHubRefusal, type GitHubRefusalEvent } from '../lib/github-quota/refusal-listeners.js';

export type CliInvocationKind = 'metadata' | 'vault' | 'command';

const METADATA_TOKENS = new Set(['--version', '-V', '--help', '-h', 'help']);

/**
 * Refusals kept per command. The 10-minute cross-process throttle drops the rest
 * anyway, and the cap keeps a long-running command from growing the buffer.
 */
const MAX_BUFFERED_REFUSALS = 5;

export function classifyCliInvocation(argv: readonly string[]): CliInvocationKind {
  const first = argv[2];
  if (first !== undefined && METADATA_TOKENS.has(first)) return 'metadata';
  if (first === 'vault') return 'vault';
  return 'command';
}

type CliTelemetryModule = Pick<typeof import('./telemetry.js'), 'finishCliTelemetry'>;

export interface RunCliDeps {
  readonly parse: () => Promise<unknown>;
  readonly argv?: readonly string[];
  readonly now?: () => number;
  readonly pinPermissionMode?: () => Promise<void>;
  readonly loadTelemetry?: () => Promise<CliTelemetryModule>;
  readonly flushLedger?: () => Promise<void>;
  readonly exit?: (code: number) => never;
  readonly drain?: () => Promise<void>;
}

/** PAN-5151: decide the Claude permission default once per home before any verb can launch Claude Code. */
async function pinPermissionModeOnce(): Promise<void> {
  await import('../lib/claude-permission-mode-pin.js').then(async (m) => { const r = await m.pinClaudePermissionModeOnce(); if (r.notice) process.stderr.write(`${r.notice}\n`); }).catch(() => undefined);
}

async function flushLedgerWrites(): Promise<void> {
  const { flushLedgerWrites: flush } = await import('../lib/github-quota/ledger.js');
  await flush();
}

/**
 * Runs the exit finisher at most once, and never rejects (PAN-6849). A command such as
 * `pan release stable` rebuilds `dist/` while it runs, so the hashed chunk the finisher
 * imports can be gone by now. That must not change the command's exit code or hide its error.
 */
function once<A extends unknown[]>(run: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  let pending: Promise<void> | undefined;
  return (...args) => {
    pending ??= run(...args).catch(() => undefined);
    return pending;
  };
}

async function runCommand(deps: RunCliDeps): Promise<void> {
  const argv = deps.argv ?? process.argv;
  const now = deps.now ?? Date.now;
  const pinPermissionMode = deps.pinPermissionMode ?? pinPermissionModeOnce;
  const loadTelemetry = deps.loadTelemetry ?? (() => import('./telemetry.js'));
  const flushLedger = deps.flushLedger ?? flushLedgerWrites;

  setAnalyticsClientTypeForProcess('cli');
  const kind = classifyCliInvocation(argv);

  if (kind === 'metadata') {
    registerCliExitFinalizer(async () => undefined);
    await deps.parse();
    return;
  }

  if (kind === 'vault') {
    await pinPermissionMode();
    const finish = once(() => flushLedger());
    registerCliExitFinalizer(() => finish());
    try {
      await deps.parse();
    } finally {
      await finish();
    }
    return;
  }

  setCliTelemetryFlushForProcess('detached');
  const refusals: GitHubRefusalEvent[] = [];
  const unsubscribe = onGitHubRefusal((event) => {
    if (refusals.length < MAX_BUFFERED_REFUSALS) refusals.push(event);
  });
  await pinPermissionMode();
  const startedAt = now();
  const finish = once(async (ok: boolean) => {
    unsubscribe();
    markCliExitingForProcess();
    await (await loadTelemetry()).finishCliTelemetry({ ok, argv, startedAt, refusals });
  });
  registerCliExitFinalizer((code) => finish(code === 0));
  try {
    await deps.parse();
    await finish(Number(process.exitCode ?? 0) === 0);
  } catch (error) {
    // Help and usage errors send no telemetry (PAN-6907); runCli handles them below.
    if (!isCommanderExit(error)) await finish(false);
    throw error;
  }
}

export async function runCli(deps: RunCliDeps): Promise<void> {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const drain = deps.drain ?? (() => drainStdio());
  try {
    await runCommand(deps);
  } catch (error) {
    const hint = herdrCliHint(error instanceof Error ? error.message : String(error));
    if (hint !== null) process.stderr.write(`${hint}\n`);
    // Node ends the process at once for a thrown error too (PAN-6907).
    await drain();
    // Help and usage errors send no telemetry, so they do not use exitCli.
    if (isCommanderExit(error)) exit(error.exitCode);
    throw error;
  }
}
