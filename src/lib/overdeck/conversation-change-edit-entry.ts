/** Shared edit-entry classification for conversation change attribution. */
import { isAbsolute, resolve } from 'node:path';

import type { WorkLogEntry } from '@overdeck/contracts';

const EDIT_TOOL_NAMES = new Set(['edit', 'write', 'multiedit', 'notebookedit']);

/** True when `toolInput` is an edit record carrying the written text. */
export function hasEditText(toolInput: Record<string, unknown>): boolean {
  if (typeof toolInput['file_path'] !== 'string') return false;
  return (
    typeof toolInput['new_string'] === 'string' ||
    typeof toolInput['content'] === 'string' ||
    Array.isArray(toolInput['edits']) ||
    typeof toolInput['new_source'] === 'string'
  );
}

/** The file an edit entry targets (absolute), or null when the entry is not an edit. */
export function editEntryPath(entry: WorkLogEntry, cwd: string): string | null {
  const input = entry.toolInput;
  if (!input) return null;
  const tool = (entry.toolTitle ?? entry.label).toLowerCase();
  const raw = typeof input['file_path'] === 'string'
    ? input['file_path']
    : typeof input['path'] === 'string' ? input['path'] : null;
  if (!raw) return null;
  if (!EDIT_TOOL_NAMES.has(tool) && !hasEditText(input)) return null;
  return isAbsolute(raw) ? raw : resolve(cwd, raw);
}
