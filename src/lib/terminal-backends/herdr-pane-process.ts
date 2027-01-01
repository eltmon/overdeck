/**
 * Does a Herdr pane still run its program?
 *
 * On Linux and macOS Herdr names the foreground process of a pane, whatever it is. On Windows it names one
 * only when it knows the program as a coding agent, and answers with the pane's shell for everything else
 * (Herdr 0.9.5, `select_pane_foreground_job`). A host process such as the ACP host is no such program, so
 * there its pane is opened as `<launcher> ; exit` and carries `CLOSES_WITH_COMMAND_TOKEN`: it closes with
 * its host, and while Herdr has the pane the host runs (PAN-8321).
 */
import { HerdrApiError, type HerdrApiClient } from './herdr-api.js';

/** On a pane that closes when its command ends. */
export const CLOSES_WITH_COMMAND_TOKEN = 'closesWithCommand';

/** A routing probe must never hold up a delivery: give up and let tmux answer. */
export const HERDR_PROBE_TIMEOUT_MS = 2_000;

/**
 * Transport codes: the request never reached a server answer. A probe that
 * hits one knows NOTHING about the agent — it must never report a death.
 */
export const HERDR_TRANSPORT_ERROR_CODES: ReadonlySet<string> = new Set([
  'timeout',
  'socket_error',
  'disconnected',
  'write_failed',
  'invalid_json',
  'frame_too_large',
  'protocol_mismatch',
]);

/**
 * Does the pane still run something, or has its shell returned to its prompt?
 *
 * A Herdr pane OUTLIVES the process typed into it: the launcher runs as a child
 * of the pane's shell, so a harness that exits leaves the pane sitting at `$`.
 * "The pane exists" is therefore not liveness — the pane's foreground process
 * is, exactly as the tmux oracle walks the pane's process subtree.
 *
 * Verified live on 2026-09-19 (herdr 0.9.1): an idle pane reports its own shell
 * (`foreground_processes = [bash]`, `pid === shell_pid`); a pane running a
 * command reports that command with a different pid and process group. So the
 * question is whether any foreground process is NOT the shell.
 *
 * `tokens` are those of an agent's pane: one with `CLOSES_WITH_COMMAND_TOKEN` runs its command while it exists.
 */
export async function paneProcessLiveness(
  paneId: string,
  api: HerdrApiClient,
  tokens?: object,
): Promise<'running' | 'exited' | 'indeterminate'> {
  try {
    const info = await api.call<{
      process_info?: { shell_pid?: number | null; foreground_processes?: { pid: number }[] };
    }>('pane.process_info', { pane_id: paneId }, { timeoutMs: HERDR_PROBE_TIMEOUT_MS });
    const process_info = info.process_info;
    if (!process_info) return 'indeterminate';
    if (tokens && CLOSES_WITH_COMMAND_TOKEN in tokens) return 'running';
    const shellPid = process_info.shell_pid ?? null;
    const foreground = process_info.foreground_processes ?? [];
    return foreground.some((process) => process.pid !== shellPid) ? 'running' : 'exited';
  } catch (cause) {
    // The server answering (`pane_not_found`) means the pane is gone; only a
    // transport failure leaves the question open.
    if (cause instanceof HerdrApiError && !HERDR_TRANSPORT_ERROR_CODES.has(cause.code)) return 'exited';
    return 'indeterminate';
  }
}
