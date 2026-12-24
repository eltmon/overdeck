/**
 * When a transcript's newest finished turn ended (PAN-7135). The conversation
 * list compares that time with the moment the operator last looked.
 *
 * `transcript-turn.ts` answers whether the newest turn is over. This module
 * answers when the newest *finished* turn ended, so a turn nobody has seen is
 * still found while a later turn runs. It scans the raw file, not a parse from
 * the last compact boundary: an idle compaction would hide the finished turn.
 *
 * A turn the operator stopped is not a finished turn. Neither is a Pi, Prime
 * Agent or Kimi provider error, because those harnesses retry some errors
 * themselves.
 */
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type { HarnessTranscriptKind } from '@overdeck/contracts';

import { museTimestamp, type MuseRecord } from '../cost-parsers/muse-parser.js';

const FIRST_SCAN_BYTES = 256 * 1024;
const MAX_SCAN_BYTES = 4 * 1024 * 1024;
const CACHE_MAX = 512;
const NEWLINE = 0x0a;

type JsonRecord = { [key: string]: unknown };

interface TurnEndRule {
  /** A line without any of these cannot end a turn, and tool results can be megabytes long: skip it unparsed. */
  readonly markers: readonly string[];
  /** The time the record gives its turn end (ISO text or epoch ms), or null when it ends no turn. */
  readonly endTime: (record: JsonRecord) => unknown;
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

function piEndTime(record: JsonRecord): unknown {
  const message = asRecord(record.message);
  const ended = record.type === 'message'
    && message?.role === 'assistant'
    && (message.stopReason === 'stop' || message.stopReason === 'length');
  return ended ? record.timestamp : null;
}

/** Claude Code records this text when it had nothing to ask the model: no turn ran. */
function isNoResponseRecord(message: JsonRecord): boolean {
  return message.model === '<synthetic>'
    && Array.isArray(message.content)
    && message.content.some((block) => asRecord(block)?.text === 'No response requested.');
}

function claudeEndTime(record: JsonRecord): unknown {
  // A conversation without a harness reads as Claude, but its file can be a Pi file.
  if (record.type === 'message') return piEndTime(record);
  if (record.type !== 'assistant' || record.isSidechain === true) return null;
  const message = asRecord(record.message);
  if (typeof message?.stop_reason !== 'string' || message.stop_reason === 'tool_use') return null;
  return isNoResponseRecord(message) ? null : record.timestamp;
}

function codexEndTime(record: JsonRecord): unknown {
  return record.type === 'event_msg' && asRecord(record.payload)?.type === 'task_complete' ? record.timestamp : null;
}

function acpEndTime(record: JsonRecord): unknown {
  const ended = record.event === 'prompt_failed'
    || (record.event === 'turn_completed' && record.stopReason !== 'cancelled');
  return ended ? record.timestamp : null;
}

function kimiEndTime(record: JsonRecord): unknown {
  const event = asRecord(record.event);
  const ended = record.type === 'context.append_loop_event'
    && event?.type === 'step.end'
    && event.finishReason === 'end_turn';
  return ended ? record.time : null;
}

function museEndTime(record: JsonRecord): unknown {
  const payload = asRecord(record.payload);
  const ended = payload?.kind === 'run' && asRecord(payload.event)?.kind === 'terminal';
  return ended && typeof record.recorded_at === 'number' ? museTimestamp(record as MuseRecord) : null;
}

const PI_RULE: TurnEndRule = { markers: ['"stopReason"'], endTime: piEndTime };

const TURN_END_RULES: Record<HarnessTranscriptKind, TurnEndRule> = {
  'claude-jsonl': { markers: ['"stop_reason"', '"stopReason"'], endTime: claudeEndTime },
  'codex-rollout-jsonl': { markers: ['"task_complete"'], endTime: codexEndTime },
  'acp-jsonl': { markers: ['"turn_completed"', '"prompt_failed"'], endTime: acpEndTime },
  'kimi-wire-jsonl': { markers: ['"step.end"'], endTime: kimiEndTime },
  'ohmypi-jsonl': PI_RULE,
  'prime-agent-jsonl': PI_RULE,
  'muse-jsonl': { markers: ['"terminal"'], endTime: museEndTime },
};

/** Pure: the turn-end time (epoch ms) one transcript line records, or null. */
export function turnEndOfLine(line: string, kind: HarnessTranscriptKind): number | null {
  const rule = TURN_END_RULES[kind];
  if (!rule.markers.some((marker) => line.includes(marker))) return null;
  try {
    const record = asRecord(JSON.parse(line));
    const time = record && rule.endTime(record);
    const ms = typeof time === 'string' ? Date.parse(time) : time;
    return typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
  } catch {
    return null; // A torn or cut line, or a time no Date can hold.
  }
}

interface TurnEndEntry {
  readonly ino: number;
  /** The byte after the last complete line that was scanned. */
  readonly offset: number;
  readonly endedAtMs: number | null;
}

/** LRU, keyed by transcript path. */
const turnEndCache = new Map<string, TurnEndEntry>();

export function _resetTurnEndCacheForTests(): void {
  turnEndCache.clear();
}

function rememberTurnEnd(path: string, entry: TurnEndEntry): void {
  turnEndCache.delete(path); // delete-then-set: the key moves to the most-recent end
  turnEndCache.set(path, entry);
  if (turnEndCache.size > CACHE_MAX) {
    const oldest = turnEndCache.keys().next().value;
    if (oldest !== undefined) turnEndCache.delete(oldest);
  }
}

function latest(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return a ?? b;
  return Math.max(a, b);
}

/**
 * Scan the complete lines of `start..end`. The newest time wins, not the last
 * line, so a record written out of order cannot move the time back. `cutStart`:
 * `start` may lie inside a line, so the first one is dropped.
 */
async function scanRange(
  handle: Awaited<ReturnType<typeof open>>,
  kind: HarnessTranscriptKind,
  start: number,
  end: number,
  cutStart: boolean,
): Promise<{ offset: number; endedAtMs: number | null }> {
  const buffer = Buffer.alloc(end - start);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
  const bytes = buffer.subarray(0, bytesRead);
  const completeBytes = bytes.lastIndexOf(NEWLINE) + 1; // An incomplete last line waits for the next call.
  const lines = bytes.toString('utf8', 0, completeBytes).split('\n');
  if (cutStart) lines.shift();
  let endedAtMs: number | null = null;
  for (const line of lines) endedAtMs = latest(endedAtMs, turnEndOfLine(line, kind));
  return { offset: start + completeBytes, endedAtMs };
}

/** Bring the cache entry of a transcript up to date and return its newest turn end. */
async function newestTurnEnd(path: string, kind: HarnessTranscriptKind): Promise<number | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const { ino, size } = await handle.stat();
    const known = turnEndCache.get(path);
    if (known && known.ino === ino && size >= known.offset) {
      const start = Math.max(known.offset, size - MAX_SCAN_BYTES);
      const added = await scanRange(handle, kind, start, size, start > known.offset);
      const endedAtMs = latest(known.endedAtMs, added.endedAtMs);
      rememberTurnEnd(path, { ino, offset: added.offset, endedAtMs });
      return endedAtMs;
    }
    const tailStart = Math.max(0, size - FIRST_SCAN_BYTES);
    let scan = await scanRange(handle, kind, tailStart, size, tailStart > 0);
    if (scan.endedAtMs === null && tailStart > 0) {
      const start = Math.max(0, size - MAX_SCAN_BYTES);
      scan = await scanRange(handle, kind, start, size, start > 0);
    }
    rememberTurnEnd(path, { ino, ...scan });
    return scan.endedAtMs;
  } finally {
    await handle.close();
  }
}

/** Epoch ms of the newest finished turn after `sinceMs`, or null. Null for a missing or unreadable file. */
export async function newestTurnEndSince(
  path: string,
  kind: HarnessTranscriptKind,
  sinceMs: number,
): Promise<number | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.mtimeMs <= sinceMs) return null;
    const known = turnEndCache.get(path);
    const unchanged = known !== undefined && known.ino === info.ino && known.offset === info.size;
    if (unchanged) rememberTurnEnd(path, known);
    const endedAtMs = unchanged ? known.endedAtMs : await newestTurnEnd(path, kind);
    return endedAtMs !== null && endedAtMs > sinceMs ? endedAtMs : null;
  } catch {
    return null;
  }
}
