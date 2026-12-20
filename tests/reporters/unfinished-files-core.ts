/**
 * Pure helpers for the unfinished-files CI reporter (PAN-6932,
 * docs/TESTING.md "Signals and fixture PIDs"). No Vitest imports, so these
 * are testable without spinning up the test runner.
 */

import { escapeAnnotationProperty } from './timeout-headroom-core.js';

export interface WorkerExit {
  readonly pid: number | null;
  readonly code: number | null;
  readonly signal: string | null;
}

export interface RenderUnfinishedInput {
  readonly label: string;
  readonly files: readonly string[];
  readonly exits?: readonly WorkerExit[];
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, ' ');
}

function renderFileList(files: readonly string[]): string {
  if (files.length === 0) return 'No files recorded.';
  return files.map((file) => `- ${escapeTableCell(file)}`).join('\n');
}

// PAN-6932: Vitest discards a dead worker's exit code and signal, so this is
// the only place that can show whether something killed it (SIGTERM,
// SIGKILL) or it crashed (SIGSEGV, SIGABRT).
function renderExits(exits: readonly WorkerExit[]): string {
  if (exits.length === 0) return 'Exit status: not recorded';
  const header = '| pid | exit code | signal |\n| --- | --- | --- |';
  const rows = exits.map((exit) => `| ${exit.pid ?? '–'} | ${exit.code ?? '–'} | ${exit.signal ?? '–'} |`);
  const table = [header, ...rows].join('\n');
  // The files list and this exits list come from separate, unordered
  // sources — never claim a pairing between a row here and a file above.
  const pairingNote = exits.length > 1
    ? '\n\nMore than one worker exited. The files above and these exits are listed separately; their order is not matched.'
    : '';
  const help = '\n\n`SIGTERM` or `SIGKILL` means another process killed the worker. `SIGSEGV` or `SIGABRT` means it crashed.';
  return `${table}${pairingNote}${help}`;
}

export function renderUnfinished({ label, files, exits = [] }: RenderUnfinishedInput): string {
  return [
    `## Unfinished test files — ${label}`,
    renderFileList(files),
    '### Worker exits',
    renderExits(exits),
  ].join('\n\n');
}

export function unfinishedAnnotations(files: readonly string[]): string[] {
  return files.map((file) => {
    const escapedFile = escapeAnnotationProperty(file);
    return `::error file=${escapedFile},title=Test file never finished::The Vitest worker running this file exited before it reported a result`;
  });
}
