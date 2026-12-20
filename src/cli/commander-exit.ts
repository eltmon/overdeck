/**
 * Commander calls `process.exit()` itself after help and usage errors, which drops
 * queued output (PAN-6907). With `exitOverride` it throws a CommanderError instead,
 * and `runCli` drains and exits with the error's code. Type-only import: no runtime cost.
 */
import type { Command } from 'commander';

/** Covers the whole tree: `addCommand` children do not inherit the override. */
export function throwOnCommanderExit(command: Command): void {
  command.exitOverride();
  for (const child of command.commands) throwOnCommanderExit(child);
}

export function isCommanderExit(error: unknown): error is Error & { readonly exitCode: number } {
  if (!(error instanceof Error)) return false;
  const { code, exitCode } = error as Error & { code?: unknown; exitCode?: unknown };
  return typeof code === 'string' && code.startsWith('commander.') && typeof exitCode === 'number';
}
