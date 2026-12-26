/**
 * Live progress of a sequencer pass for `GET /api/backlog/sequencer-status`.
 *
 * The sequencer is a single LLM pass with no per-issue telemetry, so "processed" is a
 * best-effort count of distinct issue ids the agent has emitted in its OUTPUT (assistant
 * messages) so far — the input manifest (which lists all ids) is excluded. total = the
 * manifest the pass is ranking.
 *
 * PAN-6440: every open tab polls the route. The manifest's total is cached by
 * (mtimeMs, size), and the transcript is read incrementally: only the bytes appended
 * since the last poll are parsed. PAN-1999 D-12: each cache is keyed by path, so the
 * polls of two projects never reset each other.
 */
import { open, readFile, stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

const manifestTotalCache = new Map<string, { mtimeMs: number; size: number; total: number }>();

/** The number of issues the manifest lists; 0 when it is missing or unreadable. */
export async function manifestTotal(manifestPath: string): Promise<number> {
  let info;
  try { info = await stat(manifestPath); } catch { manifestTotalCache.delete(manifestPath); return 0; }
  const hit = manifestTotalCache.get(manifestPath);
  if (hit && hit.mtimeMs === info.mtimeMs && hit.size === info.size) return hit.total;
  let total = 0;
  try {
    const m = JSON.parse(await readFile(manifestPath, 'utf-8')) as unknown;
    const arr = Array.isArray(m) ? m : ((m as { issues?: unknown[]; nodes?: unknown[] })?.issues ?? (m as { nodes?: unknown[] })?.nodes ?? []);
    total = Array.isArray(arr) ? arr.length : 0;
  } catch { return 0; /* manifest unreadable: not cached, so a retry reads it again */ }
  manifestTotalCache.set(manifestPath, { mtimeMs: info.mtimeMs, size: info.size, total });
  return total;
}

/** Add the issue ids an assistant transcript record mentions; skips empty and non-JSON lines. */
function collectAssistantIssueIds(line: string, ids: Set<string>): void {
  if (!line) return;
  try {
    const j = JSON.parse(line) as { message?: { role?: string; content?: unknown } };
    if (j.message?.role !== 'assistant') return;
    const c = typeof j.message.content === 'string' ? j.message.content : JSON.stringify(j.message.content);
    for (const id of c.match(/[A-Z]{2,}-\d+/g) ?? []) ids.add(id);
  } catch { /* skip non-JSON line */ }
}

interface SequencerTail { dev: number; ino: number; offset: number; remainder: string; decoder: StringDecoder; ids: Set<string> }
const sequencerTails = new Map<string, SequencerTail>();
const sequencerReads = new Map<string, Promise<Set<string>>>();
const freshTail = (dev: number, ino: number): SequencerTail =>
  ({ dev, ino, offset: 0, remainder: '', decoder: new StringDecoder('utf8'), ids: new Set() });

async function readProcessedIds(tx: string): Promise<Set<string>> {
  const handle = await open(tx, 'r');
  try {
    const { size, dev, ino } = await handle.stat();
    // A replaced file (dev/ino changed, as full-parse-stream.ts checks) or a
    // truncation starts the count from scratch.
    let tail = sequencerTails.get(tx);
    if (!tail || tail.dev !== dev || tail.ino !== ino || size < tail.offset) {
      tail = freshTail(dev, ino);
      sequencerTails.set(tx, tail);
    }
    if (size > tail.offset) {
      const buf = Buffer.alloc(size - tail.offset);
      const { bytesRead } = await handle.read(buf, 0, buf.length, tail.offset);
      tail.offset += bytesRead;
      const lines = (tail.remainder + tail.decoder.write(buf.subarray(0, bytesRead))).split('\n');
      tail.remainder = lines.pop() ?? '';
      for (const line of lines) collectAssistantIssueIds(line, tail.ids);
    }
    // A complete final record with no trailing newline counts now and stays the remainder;
    // counting it again once more bytes arrive is harmless because `ids` is a Set. A partial
    // record does not parse, so it is skipped.
    if (tail.remainder) collectAssistantIssueIds(tail.remainder, tail.ids);
    return tail.ids;
  } finally {
    await handle.close();
  }
}

/** The distinct issue ids a transcript's assistant records name so far. Overlapping polls share one read. */
export function sequencerProcessedIds(tx: string): Promise<Set<string>> {
  const pending = sequencerReads.get(tx);
  if (pending) return pending;
  // Set before any await, so no byte range is read twice.
  const read = readProcessedIds(tx).finally(() => { sequencerReads.delete(tx); });
  sequencerReads.set(tx, read);
  return read;
}

/** Test seam: forget the incremental transcript and manifest state. */
export function _resetSequencerStatusForTests(): void {
  sequencerTails.clear();
  sequencerReads.clear();
  manifestTotalCache.clear();
}
