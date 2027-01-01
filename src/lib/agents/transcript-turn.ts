/**
 * Whether a non-Claude harness's transcript says its newest turn finished
 * (#4169). Herdr reports `idle`/`done` only for Claude Code panes; every other
 * harness runs pane-bound and reads `unknown`, so the warm-idle reap
 * (`warm-idle-reap.ts`) asks the harness's own transcript instead.
 *
 * Each reader walks the transcript's tail backwards to the newest record that
 * starts or ends a turn:
 *
 * - codex (rollout JSONL): the newest `task_started` / `task_complete` /
 *   `turn_aborted` event (`codexThreadStatus`).
 * - kimi (wire.jsonl): the newest `turn.prompt`, `step.begin` or `step.end`;
 *   finished only on a `step.end` whose `finishReason` is `end_turn`.
 * - pi / ohmypi / prime-agent (session JSONL): the newest `message` record;
 *   finished only on an assistant message with `stopReason` `stop` or `aborted`.
 *   `error` is not finished: Pi, and Prime Agent built on it, retry some
 *   provider errors themselves.
 * - acp (ACP host transcript, also OpenCode): the newest lifecycle entry;
 *   finished on `turn_completed` or `prompt_failed` (the host never retries a
 *   failed prompt), not finished on a user prompt or a `prompt_queued`.
 *
 * Every other kind (claude, muse) answers false, as does a missing, unreadable
 * or non-regular file.
 *
 * `transcriptAnsweredMarker` (PAN-8371) covers every kind. It says whether the
 * agent answered a prompt that contains a marker.
 */
import { constants, createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';

import { codexThreadStatus } from '../conversations/codex-thread-status.js';
import type { TranscriptCandidateKind } from '../session-history.js';
import { isRealAssistantTurn } from '../transcript-landing.js';

const TAIL_BYTES = 128 * 1024;

type JsonRecord = { [key: string]: unknown };

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

/** The tail's parseable records, newest first. A cut first line is dropped. */
async function readTailRecordsNewestFirst(path: string): Promise<JsonRecord[]> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) return [];
    const start = Math.max(0, info.size - TAIL_BYTES);
    const buffer = Buffer.alloc(info.size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    const records: JsonRecord[] = [];
    for (const line of lines.reverse()) {
      if (!line.trim()) continue;
      try {
        const record = asRecord(JSON.parse(line));
        if (record) records.push(record);
      } catch {
        // A torn line (a write in progress) is skipped.
      }
    }
    return records;
  } finally {
    await handle.close();
  }
}

function kimiTurnFinished(recordsNewestFirst: readonly JsonRecord[]): boolean {
  for (const record of recordsNewestFirst) {
    if (record.type === 'turn.prompt') return false;
    if (record.type !== 'context.append_loop_event') continue;
    const event = asRecord(record.event);
    if (event?.type === 'step.begin') return false;
    if (event?.type === 'step.end') return event.finishReason === 'end_turn';
  }
  return false;
}

const PI_FINISHED_STOP_REASONS = new Set(['stop', 'aborted']);

function piTurnFinished(recordsNewestFirst: readonly JsonRecord[]): boolean {
  for (const record of recordsNewestFirst) {
    if (record.type !== 'message') continue;
    const message = asRecord(record.message);
    return message?.role === 'assistant'
      && typeof message.stopReason === 'string'
      && PI_FINISHED_STOP_REASONS.has(message.stopReason);
  }
  return false;
}

function acpTurnFinished(recordsNewestFirst: readonly JsonRecord[]): boolean {
  for (const record of recordsNewestFirst) {
    if (record.event === 'turn_completed' || record.event === 'prompt_failed') return true;
    if (record.event === 'prompt_queued' || record.role === 'user') return false;
  }
  return false;
}

/** True only when the transcript's newest turn provably ended (see the module comment). */
export async function transcriptTurnFinished(kind: TranscriptCandidateKind, path: string): Promise<boolean> {
  try {
    if (kind === 'codex') return (await codexThreadStatus(path)) === 'done';
    if (kind === 'kimi') return kimiTurnFinished(await readTailRecordsNewestFirst(path));
    if (kind === 'pi' || kind === 'ohmypi' || kind === 'prime-agent') return piTurnFinished(await readTailRecordsNewestFirst(path));
    if (kind === 'acp') return acpTurnFinished(await readTailRecordsNewestFirst(path));
  } catch {
    return false;
  }
  return false;
}

/** A record that says a prompt waits. The agent has not taken it yet. */
function isQueuedPrompt(kind: TranscriptCandidateKind, record: JsonRecord): boolean {
  return (kind === 'claude' && record.type === 'queue-operation') || (kind === 'acp' && record.event === 'prompt_queued');
}

/** A record that the model of the agent wrote. */
function isAgentRecord(kind: TranscriptCandidateKind, record: JsonRecord): boolean {
  const payload = asRecord(record.payload);
  switch (kind) {
    case 'claude':
      return isRealAssistantTurn(record);
    case 'codex':
      return record.type === 'response_item' && typeof payload?.type === 'string'
        && (payload.type === 'reasoning' || payload.type.endsWith('_call')
          || (payload.type === 'message' && payload.role === 'assistant'));
    case 'kimi': {
      const event = asRecord(record.event);
      return record.type === 'context.append_loop_event' && (event?.type === 'content.part' || event?.type === 'tool.call');
    }
    case 'pi':
    case 'ohmypi':
    case 'prime-agent': {
      const message = asRecord(record.message);
      return record.type === 'message' && message?.role === 'assistant' && message.stopReason !== 'error';
    }
    case 'acp':
      return record.role === 'assistant' || record.role === 'thought' || record.role === 'tool';
    case 'muse': {
      // Muse commits a message late in a turn that begins with tools, but it
      // records the usage of each model request as soon as the request ends.
      const event = asRecord(payload?.event);
      return payload?.kind === 'run'
        && (event?.kind === 'assistant_message_committed' || (event?.kind === 'model_completed' && asRecord(event.usage) !== null));
    }
  }
}

/** How far a search came. Pass it back to read only what the file gained since. */
export interface MarkerSearch { offset: number; seen: boolean; answered: boolean }

const NEW_SEARCH: MarkerSearch = { offset: 0, seen: false, answered: false };

/** Looks for a record with `marker` and, after it, a record of the agent. An unreadable file answers `from`. */
export async function searchAnsweredMarker(
  kind: TranscriptCandidateKind,
  path: string,
  marker: string,
  from: MarkerSearch = NEW_SEARCH,
): Promise<MarkerSearch> {
  if (from.answered) return from;
  try {
    const info = await stat(path);
    if (!info.isFile()) return from;
    let { offset, seen } = info.size < from.offset ? NEW_SEARCH : from;
    /** True when the line is the answer. */
    const read = (line: Buffer): boolean => {
      if (!seen && !line.includes(marker)) return false;
      let record: JsonRecord | null;
      try {
        record = asRecord(JSON.parse(line.toString('utf8')));
      } catch {
        return false;
      }
      if (!record) return false;
      if (seen) return isAgentRecord(kind, record);
      seen = !isQueuedPrompt(kind, record);
      return false;
    };
    let rest: Buffer = Buffer.alloc(0);
    for await (const chunk of createReadStream(path, { start: offset, highWaterMark: 1024 * 1024 }) as AsyncIterable<Buffer>) {
      const data: Buffer = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
      let start = 0;
      for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
        if (read(data.subarray(start, end))) return { offset, seen, answered: true };
        offset += end + 1 - start;
        start = end + 1;
      }
      rest = data.subarray(start);
    }
    // The last record can lack its newline; the next search reads it again.
    return { offset, seen, answered: seen && read(rest) };
  } catch {
    return from;
  }
}

/** True when the transcript shows an answer of the agent after a prompt that contains `marker` (PAN-8371). */
export async function transcriptAnsweredMarker(kind: TranscriptCandidateKind, path: string, marker: string): Promise<boolean> {
  return (await searchAnsweredMarker(kind, path, marker)).answered;
}
