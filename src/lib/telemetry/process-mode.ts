/**
 * Process-wide telemetry mode (PAN-6443). This module has no imports, so the CLI
 * entry can set the analytics client type and flush mode at boot without loading
 * `posthog-node`, `effect` or the contracts barrel. `service.ts` re-exports the
 * client-type functions, so existing callers keep their import path.
 */
export type AnalyticsClientType = 'cli' | 'server';
export type CliTelemetryFlush = 'in-process' | 'detached';

let clientType: AnalyticsClientType = 'server';
let cliFlush: CliTelemetryFlush = 'in-process';
let cliExiting = false;

export function setAnalyticsClientTypeForProcess(next: AnalyticsClientType): void {
  clientType = next;
}

export function getAnalyticsClientTypeForProcess(): AnalyticsClientType {
  return clientType;
}

export function setCliTelemetryFlushForProcess(next: CliTelemetryFlush): void {
  cliFlush = next;
}

export function getCliTelemetryFlushForProcess(): CliTelemetryFlush {
  return cliFlush;
}

/** Set by runCli when the command has finished and telemetry is about to flush. */
export function markCliExitingForProcess(exiting = true): void {
  cliExiting = exiting;
}

export function isCliExitingForProcess(): boolean {
  return cliExiting;
}
