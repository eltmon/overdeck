/**
 * PAN-6484: run `scanConversations` as one discovery job plus 1,000-file
 * chunk jobs on the `long` worker lane, so boot and manual rescans yield the
 * lane between chunks and never hold it for the whole scan.
 */
import type { DiscoveredFile } from '../../../lib/conversations/harness-discovery.js';
import type { ScanOptions, ScanProgress, ScanResult } from '../../../lib/conversations/scanner.js';
import { runDashboardDbJob } from './dashboard-db-task.js';

export const SCAN_CONVERSATIONS_CHUNK_SIZE = 1_000;

export async function runChunkedConversationScan(
  opts: Omit<ScanOptions, 'onProgress' | 'parseJsonl' | 'prediscoveredFiles'>,
  hooks: {
    onProgress?: (progress: ScanProgress) => void | Promise<void>;
    shouldStop?: () => boolean;
    chunkSize?: number;
  } = {},
): Promise<ScanResult> {
  const startedAt = Date.now();
  const chunkSize = Math.max(1, hooks.chunkSize ?? SCAN_CONVERSATIONS_CHUNK_SIZE);
  const discovered = await runDashboardDbJob<{ files: DiscoveredFile[]; warnings: string[] }>(
    'discoverConversationFiles',
    { mode: opts.mode, dirs: opts.dirs, watchDirs: opts.watchDirs },
  );
  const totalFiles = discovered.files.length;
  const aggregate: ScanResult = { inserted: 0, updated: 0, skipped: 0, errors: 0, durationMs: 0, warnings: [...discovered.warnings] };
  let processedBefore = 0;
  let foundBefore = 0;
  for (let offset = 0; offset < totalFiles; offset += chunkSize) {
    if (hooks.shouldStop?.()) break;
    const chunk = discovered.files.slice(offset, offset + chunkSize);
    const onProgress = hooks.onProgress;
    // The scanner does not count a file it cannot stat, so a chunk's own last
    // report, not chunk.length, is what it processed (PAN-6484 critique).
    let chunkProcessed = 0;
    const chunkResult = await runDashboardDbJob<ScanResult>(
      'scanConversations',
      { ...opts, prediscoveredFiles: chunk },
      onProgress
        ? async (raw) => {
            const p = raw as ScanProgress;
            chunkProcessed = p.dirsProcessed;
            await onProgress({
              dirsProcessed: processedBefore + p.dirsProcessed,
              dirsTotal: totalFiles,
              sessionsFound: foundBefore + p.sessionsFound,
              elapsedMs: Date.now() - startedAt,
            });
          }
        : undefined,
    );
    aggregate.inserted += chunkResult.inserted;
    aggregate.updated += chunkResult.updated;
    aggregate.skipped += chunkResult.skipped;
    aggregate.errors += chunkResult.errors;
    if (chunkResult.warnings?.length) aggregate.warnings!.push(...chunkResult.warnings);
    processedBefore += chunkProcessed;
    foundBefore += chunkResult.inserted + chunkResult.updated;
  }
  aggregate.durationMs = Date.now() - startedAt;
  if (aggregate.warnings?.length === 0) delete aggregate.warnings;
  return aggregate;
}
