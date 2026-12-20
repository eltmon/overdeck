/**
 * Pure helpers for the unfinished-files CI reporter (PAN-6932,
 * docs/TESTING.md "Signals and fixture PIDs"). No Vitest imports, so these
 * are testable without spinning up the test runner.
 */

import { escapeAnnotationProperty } from './timeout-headroom-core.js';

export interface RenderUnfinishedInput {
  readonly label: string;
  readonly files: readonly string[];
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, ' ');
}

function renderFileList(files: readonly string[]): string {
  if (files.length === 0) return 'No files recorded.';
  return files.map((file) => `- ${escapeTableCell(file)}`).join('\n');
}

export function renderUnfinished({ label, files }: RenderUnfinishedInput): string {
  return [
    `## Unfinished test files — ${label}`,
    renderFileList(files),
  ].join('\n\n');
}

export function unfinishedAnnotations(files: readonly string[]): string[] {
  return files.map((file) => {
    const escapedFile = escapeAnnotationProperty(file);
    return `::error file=${escapedFile},title=Test file never finished::The Vitest worker running this file exited before it reported a result`;
  });
}
