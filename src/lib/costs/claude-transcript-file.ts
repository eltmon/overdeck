/**
 * Reconcile one Claude transcript file (PAN-6212 WI-4).
 *
 * The single per-transcript routine both the top-level scan (WI-5) and the
 * subagent scan (WI-6) call: a skip-cache check, then a streaming read
 * (transcript-line-stream.ts) with batched flushes to the caller's record()
 * every CLAUDE_RECONCILE_FLUSH_EVENTS events, so a large transcript never
 * holds more than one batch of extracted events in memory. The read starts at
 * the stored byte-offset cursor (PAN-6442): an append-only transcript is
 * tailed, and a replaced, rewritten or truncated one is read from byte 0.
 * Must not import reconciler.ts.
 */

import { statSync } from 'node:fs';

import type { CostBatchResult } from '../overdeck/cost.js';
import type { CostEvent } from './events.js';
import { extractCostEventsFromLine, type ClaudeLineContext } from './claude-cost-lines.js';
import { readCursorPrefixHash, verifiedTailOffset } from './cursor-prefix.js';
import { lookupFileReconcileState, recordFileReconcileState, resolveIncrementalOffset } from './skip-cache.js';
import { streamCompleteLines, TRANSCRIPT_STREAM_CHUNK_BYTES } from './transcript-line-stream.js';

export const CLAUDE_RECONCILE_FLUSH_EVENTS = 1000;

export interface ClaudeTranscriptFileOutcome {
  cacheSkipped: boolean;
  /** Events extracted from the file (before dedup). */
  extracted: number;
  inserted: number;
  duplicates: number;
  earliestEventTs: string | null;
  latestEventTs: string | null;
  /** Offset after the last complete line read. */
  endOffset: number;
  /** True when the read ended on a line boundary (no trailing partial line). */
  complete: boolean;
  /** The context resolveContext returned; null on a skip-cache hit. */
  context: ClaudeLineContext | null;
  /** Lines the reader skipped for exceeding MAX_STRING_LENGTH (FR-13). */
  oversizedLines: number;
}

export interface ReconcileClaudeTranscriptFileDeps {
  dryRun?: boolean;
  record: (events: CostEvent[]) => Promise<CostBatchResult>;
  /** Where the reading state is kept, instead of under the path: a state from before is then not used (PAN-7848). */
  stateKey?: string;
  /** Read the whole transcript, whatever the state says (PAN-7899). The state is saved as always. */
  fromStart?: boolean;
  /** Default CLAUDE_RECONCILE_FLUSH_EVENTS. */
  flushEvents?: number;
  /** Default TRANSCRIPT_STREAM_CHUNK_BYTES. */
  chunkBytes?: number;
  /** Test seam, forwarded to streamCompleteLines. */
  maxLineBytes?: number;
}

function cacheSkippedOutcome(): ClaudeTranscriptFileOutcome {
  return {
    cacheSkipped: true,
    extracted: 0,
    inserted: 0,
    duplicates: 0,
    earliestEventTs: null,
    latestEventTs: null,
    endOffset: 0,
    complete: true,
    context: null,
    oversizedLines: 0,
  };
}

export async function reconcileClaudeTranscriptFile(
  transcriptPath: string,
  /** Called once, only after the skip-cache check misses (keeps cache hits free of the conversation lookup). */
  resolveContext: () => ClaudeLineContext,
  deps: ReconcileClaudeTranscriptFileDeps,
): Promise<ClaudeTranscriptFileOutcome> {
  const stat = statSync(transcriptPath);
  const stateKey = deps.stateKey ?? transcriptPath;
  const prev = deps.fromStart ? null : lookupFileReconcileState(stateKey);
  const plan = resolveIncrementalOffset(prev, stat);

  if (plan.unchanged) {
    return cacheSkippedOutcome();
  }
  // A same-inode file rewritten in place no longer matches the cursor's prefix hash: read it whole.
  const startOffset = await verifiedTailOffset(transcriptPath, prev, plan.startOffset);

  const ctx = resolveContext();
  const flushEvents = deps.flushEvents ?? CLAUDE_RECONCILE_FLUSH_EVENTS;
  const chunkBytes = deps.chunkBytes ?? TRANSCRIPT_STREAM_CHUNK_BYTES;

  let pending: CostEvent[] = [];
  let extracted = 0;
  let inserted = 0;
  let duplicates = 0;
  let earliestEventTs: string | null = null;
  let latestEventTs: string | null = null;

  const flush = async (): Promise<void> => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    const result = await deps.record(batch);
    inserted += result.inserted;
    duplicates += result.duplicates;
    if (result.earliestEventTs != null && (earliestEventTs == null || result.earliestEventTs < earliestEventTs)) {
      earliestEventTs = result.earliestEventTs;
    }
    if (result.latestEventTs != null && (latestEventTs == null || result.latestEventTs > latestEventTs)) {
      latestEventTs = result.latestEventTs;
    }
  };

  const read = await streamCompleteLines(
    transcriptPath,
    async (line) => {
      const events = extractCostEventsFromLine(line, ctx);
      extracted += events.length;
      pending.push(...events);
      if (pending.length >= flushEvents) await flush();
    },
    { startOffset, endExclusive: stat.size, chunkBytes, maxLineBytes: deps.maxLineBytes },
  );

  await flush();

  const complete = read.trailingBytes === 0;

  // A trailing partial line stays unread: the cursor stops before it, so the
  // next growth resumes there. record() was awaited in flush() above (NFR-1).
  if (!deps.dryRun && read.oversizedLines === 0) {
    recordFileReconcileState({
      path: stateKey,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      verdict: extracted > 0 || prev?.verdict === 'imported' ? 'imported' : 'no-usage',
      inode: stat.ino,
      byteOffset: read.endOffset,
      prefixHash: await readCursorPrefixHash(transcriptPath, read.endOffset),
    });
  }

  return {
    cacheSkipped: false,
    extracted,
    inserted,
    duplicates,
    earliestEventTs,
    latestEventTs,
    endOffset: read.endOffset,
    complete,
    context: ctx,
    oversizedLines: read.oversizedLines,
  };
}
