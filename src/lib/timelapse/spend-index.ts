/**
 * An incremental daily fold of the cost archive for the dashboard codebase
 * timelapse's spend strip (PAN-6669 WI-6, PRD D9).
 *
 * The archive (`~/.overdeck/costs/events.jsonl`) passed 1 GB, so nothing here
 * keeps events or reads the file synchronously: each line is folded into
 * `day -> bucket -> USD` as it is read, in awaited 64 KiB chunks. The index
 * remembers the byte offset after the last complete line and the file's
 * inode; the next `catchUp()` reads only the bytes appended since. A new
 * inode, a file shorter than that offset, or a correction that blanked lines in
 * place (PAN-7841) resets it to a full rescan.
 *
 * A bucket is the upper-cased issue id when the event has one, else
 * `agent:<agentId>` (conversations and other issue-less work).
 */
import { open as openFile, stat as statFile } from 'node:fs/promises';

import { doubleCountedMark } from '../costs/double-counted-file.js';
import type { CostEvent } from '../costs/events.js';
import { getEventsFilePath } from '../costs/events.js';
import { JSONL_SCAN_CHUNK_BYTES } from '../costs/jsonl-line-scan.js';
import { RALLY_ID } from '../issue-id-pattern.js';

const DAY_SECONDS = 86_400;
const ISSUE_ID = new RegExp(`^(?:${RALLY_ID}|[A-Z][A-Z0-9]*-\\d+)$`, 'i');

export interface SpendIndex {
  /** Folds the bytes appended since the last call; concurrent calls share one read. */
  catchUp(): Promise<void>;
  /** Daily USD by bucket key, keyed by UTC day start in epoch seconds. */
  days(): ReadonlyMap<number, ReadonlyMap<string, number>>;
}

export interface SpendIndexDeps {
  file?: string;
  open?: typeof openFile;
  stat?: typeof statFile;
}

export function bucketKeyOf(event: Pick<CostEvent, 'issueId' | 'agentId'>): string {
  const issueId = typeof event.issueId === 'string' ? event.issueId.trim() : '';
  return ISSUE_ID.test(issueId) ? issueId.toUpperCase() : `agent:${event.agentId}`;
}

export function createSpendIndex(deps: SpendIndexDeps = {}): SpendIndex {
  const open = deps.open ?? openFile;
  const stat = deps.stat ?? statFile;
  const fileOf = (): string => deps.file ?? getEventsFilePath();

  let days = new Map<number, Map<string, number>>();
  let ino: number | null = null;
  let offset = 0;
  let doubleCounted = '';
  let inFlight: Promise<void> | null = null;

  const fold = (line: string): void => {
    if (line.trim() === '') return;
    let event: Partial<CostEvent>;
    try {
      event = JSON.parse(line) as Partial<CostEvent>;
    } catch {
      return;
    }
    const cost = event.cost;
    const ms = typeof event.ts === 'string' ? Date.parse(event.ts) : Number.NaN;
    if (typeof cost !== 'number' || !Number.isFinite(cost) || !Number.isFinite(ms)) return;
    if (typeof event.agentId !== 'string' && typeof event.issueId !== 'string') return;
    const day = Math.floor(ms / 1000 / DAY_SECONDS) * DAY_SECONDS;
    const bucket = bucketKeyOf({ issueId: event.issueId ?? '', agentId: event.agentId ?? 'unknown' });
    let buckets = days.get(day);
    if (!buckets) {
      buckets = new Map();
      days.set(day, buckets);
    }
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + cost);
  };

  const run = async (): Promise<void> => {
    const file = fileOf();
    let st;
    try {
      st = await stat(file);
    } catch {
      return;
    }
    const mark = await doubleCountedMark(file);
    if (ino !== st.ino || st.size < offset || mark !== doubleCounted) {
      days = new Map();
      ino = st.ino;
      doubleCounted = mark;
      offset = 0;
    }
    if (st.size === offset) return;
    const handle = await open(file, 'r');
    try {
      const readBuffer = Buffer.allocUnsafe(JSONL_SCAN_CHUNK_BYTES);
      let carry = Buffer.alloc(0);
      let position = offset;
      for (;;) {
        const { bytesRead } = await handle.read(readBuffer, 0, readBuffer.length, position);
        if (bytesRead === 0) break;
        position += bytesRead;
        const chunk = readBuffer.subarray(0, bytesRead);
        const data = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
        let lineStart = 0;
        for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a, lineStart)) {
          fold(data.subarray(lineStart, newline).toString('utf8'));
          lineStart = newline + 1;
        }
        // `data` starts at `offset`. Only complete lines count as read: a line
        // still being written is read again by the next catchUp().
        offset += lineStart;
        // Copy: readBuffer is reused by the next read.
        carry = Buffer.from(data.subarray(lineStart));
      }
    } finally {
      await handle.close();
    }
  };

  return {
    catchUp() {
      inFlight ??= run().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
    days() {
      return days;
    },
  };
}

let processIndex: SpendIndex | null = null;

/** The process-wide index over the live cost archive. */
export function getSpendIndex(): SpendIndex {
  processIndex ??= createSpendIndex();
  return processIndex;
}
