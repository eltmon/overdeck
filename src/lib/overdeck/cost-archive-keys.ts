/**
 * Cost archive dedup keys
 *
 * Pure key derivation for CostArchiveLive's in-memory dedup set, plus a
 * streaming loader that reads an existing archive without ever
 * materializing it as one string (PAN-6090).
 */

import { scanJsonlLinesSync } from '../costs/jsonl-line-scan.js';

export function archiveKey(event: { requestId?: unknown; sourceFile?: unknown; source?: unknown }): string | null {
  if (typeof event.requestId === 'string' && event.requestId.length > 0) return `request:${event.requestId}`;
  const source = typeof event.sourceFile === 'string'
    ? event.sourceFile
    : typeof event.source === 'string'
      ? event.source
      : null;
  return source ? `source:${source}` : null;
}

/**
 * Archive keys already in the cost log, read line by line (PAN-6090).
 * Never readFileSync: the log is past V8's 512 MiB string cap.
 * Holds keys only, never line text. Malformed lines are skipped silently,
 * as CostArchiveLive always did.
 */
export function loadCostArchiveKeys(path: string): Set<string> {
  const keys = new Set<string>();
  scanJsonlLinesSync(path, {
    includeTrailingLine: true,
    visitor: (line) => {
      try {
        const key = archiveKey(JSON.parse(line) as Record<string, unknown>);
        if (key) keys.add(key);
      } catch {
        // Ignore malformed historical lines; readers do the same.
      }
    },
  });
  return keys;
}
