/**
 * The messages of any harness's transcript, for the search index (PAN-2649).
 *
 * Claude Code transcripts keep their own chunker (`chunker.ts`). For every other
 * harness, `readHarnessMessages` reads what a person wrote and what the agent
 * answered, in the same text the chat view shows, and `chunkTranscript` cuts it
 * into the same chunk records. Tool calls, tool output and thinking are left out.
 */
import type { HarnessTranscriptKind } from '@overdeck/contracts';

import type { AcpTranscriptEntry } from '../acp/transcript.js';
import { readCodexRolloutMessage } from '../codex-rollout-message.js';
import { museTimestamp, type MuseRecord } from '../cost-parsers/muse-parser.js';
import { encodeClaudeProjectDir } from '../runtimes/storage/claude-code.js';
import {
  chunkConversationJsonl,
  classifyUserPayloadOrigin,
  readCompleteJsonlLines,
  splitTextIntoWindows,
  type ChunkOrigin,
  type ConversationChunkRecord,
  type JsonlLine,
} from './chunker.js';
import { parentSessionIdFromPath, projectIdFromPath, sessionIdFromPath, transcriptKindOfPath } from './transcript-paths.js';

export type OtherTranscriptKind = Exclude<HarnessTranscriptKind, 'claude-jsonl'>;

export interface HarnessMessage {
  role: 'user' | 'assistant';
  ts: string | null;
  text: string;
  /** `prompt` or `injected` for user messages, `null` for answers. */
  origin: ChunkOrigin | null;
  /** Byte offset of the line the message starts on. */
  lineOffset: number;
  /**
   * Where a later run continues after this message. It equals `lineOffset` for
   * an ACP answer that can still grow, so the next run reads all of it again.
   */
  resumeOffset: number;
}

type JsonRecord = { [key: string]: unknown };

/** The part of a message that one record gives. */
interface RecordMessage {
  role: 'user' | 'assistant';
  ts: string | null;
  text: string;
  /** The harness itself says that no person wrote it. */
  injected?: boolean;
}

/** Openers of user text that Overdeck, a skill or the harness put there (D-5). Claude's list is in `chunker.ts`. */
const INJECTED_HARNESS_TEXT_PREFIXES = [
  '[Overdeck] ', 'The following is the Codex agent history', 'Base directory for this skill', '<skill',
  '<environment_context>', '<user_instructions>', '# AGENTS.md instructions',
] as const;

/** How many lines from the start may hold the record with the working directory. */
const HEAD_LINES = 20;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function parseLine(line: JsonlLine): JsonRecord | null {
  try {
    return asRecord(JSON.parse(line.bytes.toString('utf8')));
  } catch {
    return null;
  }
}

/** The text blocks of a content list, each trimmed by `clean`; a plain string is one block. */
function textBlocks(content: unknown, separator: string, clean: (block: string) => string = (block) => block): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(asRecord)
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => clean(block!.text as string))
    .filter(Boolean)
    .join(separator);
}

function codexMessage(record: JsonRecord): RecordMessage | null {
  const message = readCodexRolloutMessage(record);
  return message ? { role: message.role, ts: nonEmpty(record.timestamp), text: message.text } : null;
}

function piMessage(record: JsonRecord): RecordMessage | null {
  const message = record.type === 'message' ? asRecord(record.message) : null;
  if (message?.role !== 'user' && message?.role !== 'assistant') return null;
  return { role: message.role, ts: nonEmpty(record.timestamp), text: textBlocks(message.content, '\n') };
}

function kimiMessage(record: JsonRecord): RecordMessage | null {
  const ts = typeof record.time === 'number' ? new Date(record.time).toISOString() : null;
  if (record.type === 'turn.prompt') {
    const source = asRecord(record.origin)?.kind;
    return {
      role: 'user',
      ts,
      text: textBlocks(record.input, '\n\n', (block) => block.trim()),
      injected: typeof source === 'string' && source !== 'user', // a cron job or a finished background task
    };
  }
  const event = record.type === 'context.append_loop_event' ? asRecord(record.event) : null;
  const part = event?.type === 'content.part' ? asRecord(event.part) : null;
  return part?.type === 'text' && typeof part.text === 'string' ? { role: 'assistant', ts, text: part.text } : null;
}

function museMessage(record: JsonRecord): RecordMessage | null {
  const payload = asRecord(record.payload);
  const event = payload?.kind === 'run' ? asRecord(payload.event) : null;
  const role = event?.kind === 'started' ? 'user' : event?.kind === 'assistant_message_committed' ? 'assistant' : null;
  const body = role === 'user' ? event?.prompt : event?.text;
  if (!role || typeof body !== 'string') return null;
  return { role, ts: typeof record.recorded_at === 'number' ? museTimestamp(record as MuseRecord) : null, text: body };
}

interface RecordReader {
  /** A line without this text holds no message: tool results can be megabytes long, so skip it unparsed. */
  readonly marker?: string;
  readonly read: (record: JsonRecord) => RecordMessage | null;
}

/** The kinds that write one whole message per line. */
const RECORD_READERS: Record<Exclude<OtherTranscriptKind, 'acp-jsonl'>, RecordReader> = {
  'codex-rollout-jsonl': { marker: '"event_msg"', read: codexMessage },
  'ohmypi-jsonl': { read: piMessage },
  'prime-agent-jsonl': { read: piMessage },
  'kimi-wire-jsonl': { read: kimiMessage },
  'muse-jsonl': { marker: '"run"', read: museMessage },
};

function userOrigin(message: string, injected = false): ChunkOrigin {
  if (injected || INJECTED_HARNESS_TEXT_PREFIXES.some((prefix) => message.startsWith(prefix))) return 'injected';
  return classifyUserPayloadOrigin({ text: message, parentSessionId: null });
}

/** The message with its text trimmed, or null when nothing is left. */
function finished(message: RecordMessage, lineOffset: number, resumeOffset: number): HarnessMessage | null {
  const trimmed = message.text.trim();
  if (!trimmed) return null;
  return {
    role: message.role,
    ts: message.ts,
    text: trimmed,
    origin: message.role === 'user' ? userOrigin(trimmed, message.injected) : null,
    lineOffset,
    resumeOffset,
  };
}

/**
 * The messages between two byte offsets of a transcript. `from` must be the
 * start of a line: 0, or the `resumeOffset` of an earlier run.
 */
export async function* readHarnessMessages(
  kind: OtherTranscriptKind,
  filePath: string,
  from: number,
  to?: number,
  signal?: AbortSignal,
): AsyncGenerator<HarnessMessage> {
  const lines = readCompleteJsonlLines(filePath, from, to, signal);
  if (kind === 'acp-jsonl') {
    yield* readAcpMessages(lines);
    return;
  }
  const { marker, read } = RECORD_READERS[kind];
  const seen = new Set<string>();
  for await (const line of lines) {
    if (marker && !line.bytes.includes(marker)) continue;
    const record = parseLine(line);
    if (!record) continue;
    // Muse can write a record twice; its chat view shows it once too.
    if (kind === 'muse-jsonl' && typeof record.id === 'string') {
      if (seen.has(record.id)) continue;
      seen.add(record.id);
    }
    const message = read(record);
    const result = message && finished(message, line.byteOffset, line.lineEndOffset);
    if (result) yield result;
  }
}

/**
 * ACP writes an answer in pieces that may end in the middle of a word. The
 * pieces are joined without a separator, by the same rules as the chat view's
 * `processTranscriptEntry`. An answer nothing has ended yet can still grow.
 */
async function* readAcpMessages(lines: AsyncGenerator<JsonlLine>): AsyncGenerator<HarnessMessage> {
  let answer = null as { ts: string; text: string; lineOffset: number; endOffset: number } | null;
  const endAnswer = (): HarnessMessage | null => {
    const ended = answer;
    answer = null;
    return ended && finished({ role: 'assistant', ts: ended.ts, text: ended.text }, ended.lineOffset, ended.endOffset);
  };

  for await (const line of lines) {
    const entry = parseLine(line) as Partial<AcpTranscriptEntry> | null;
    if (typeof entry?.timestamp !== 'string' || typeof entry.content !== 'string') continue;
    if (entry.event === 'prompt_queued' || entry.event === 'prompt_stalled') continue;

    if (entry.role === 'assistant' && !entry.event) {
      if (!entry.content) continue;
      answer = {
        ts: answer?.ts ?? entry.timestamp,
        text: (answer?.text ?? '') + entry.content,
        lineOffset: answer?.lineOffset ?? line.byteOffset,
        endOffset: line.lineEndOffset,
      };
      continue;
    }

    // The chat view shows no row for the end of a turn, and Kimi can write the rest of an answer after it.
    if (entry.event === 'turn_completed') continue;
    // The chat view skips an empty row, so it does not end an answer either.
    const ends = entry.role === 'tool' || (entry.role === 'thought' ? entry.content !== '' : entry.content.trim() !== '');
    if (!ends) continue;
    const done = endAnswer();
    if (done) yield done;
    if (entry.role === 'user' && !entry.event) {
      const prompt = finished({ role: 'user', ts: entry.timestamp, text: entry.content }, line.byteOffset, line.lineEndOffset);
      if (prompt) yield prompt;
    }
  }

  const open = endAnswer();
  if (open) yield { ...open, resumeOffset: open.lineOffset };
}

/** What the first records of a transcript say about it. */
export interface TranscriptHead {
  /** The working directory, or null: ACP and Kimi record none. */
  cwd: string | null;
  /** A Codex rollout of a subagent or an approval review: text that no person wrote or read (D-4). */
  internal: boolean;
}

/** The first record that names the working directory, as a head; null when `record` is another one. */
function headOfRecord(kind: OtherTranscriptKind, record: JsonRecord): TranscriptHead | null {
  const payload = asRecord(record.payload);
  switch (kind) {
    case 'codex-rollout-jsonl': {
      if (record.type !== 'session_meta') return null;
      const source = asRecord(payload?.source);
      const internal = payload?.thread_source === 'subagent' || payload?.thread_source === 'guardian_review'
        || (source !== null && 'subagent' in source);
      return { cwd: nonEmpty(payload?.cwd), internal };
    }
    case 'ohmypi-jsonl':
    case 'prime-agent-jsonl':
      return record.type === 'session' ? { cwd: nonEmpty(record.cwd), internal: false } : null;
    case 'muse-jsonl':
      return record.payload_type === 'runtime.session.metadata'
        ? { cwd: nonEmpty(asRecord(payload?.record)?.workspace_root), internal: false }
        : null;
    case 'acp-jsonl':
    case 'kimi-wire-jsonl':
      return null;
  }
}

export async function readTranscriptHead(kind: OtherTranscriptKind, filePath: string, signal?: AbortSignal): Promise<TranscriptHead> {
  const none: TranscriptHead = { cwd: null, internal: false };
  if (kind === 'acp-jsonl' || kind === 'kimi-wire-jsonl') return none;
  let count = 0;
  for await (const line of readCompleteJsonlLines(filePath, 0, undefined, signal)) {
    const record = parseLine(line);
    const head = record && headOfRecord(kind, record);
    if (head) return head;
    if (++count >= HEAD_LINES) break;
  }
  return none;
}

/** How to index one transcript: its key, and whether it is left out. */
export interface TranscriptIndexPlan {
  kind: HarnessTranscriptKind;
  sessionId: string;
  projectId: string;
  internal: boolean;
}

/** The project id is the encoded working directory, as Claude names its project folders (D-3); '' when unknown. */
export async function planTranscriptIndex(filePath: string, signal?: AbortSignal): Promise<TranscriptIndexPlan> {
  const kind = transcriptKindOfPath(filePath);
  const sessionId = sessionIdFromPath(filePath);
  if (kind === 'claude-jsonl') return { kind, sessionId, projectId: projectIdFromPath(filePath), internal: false };
  const head = await readTranscriptHead(kind, filePath, signal);
  return { kind, sessionId, projectId: head.cwd ? encodeClaudeProjectDir(head.cwd) : '', internal: head.internal };
}

/**
 * The searchable chunks of a transcript of any kind. For kinds other than
 * Claude's, a chunk's `byteOffset` is the message's line offset plus the number
 * of the window, which stays the same when an answer grows.
 */
export async function* chunkTranscript(options: {
  filePath: string;
  plan: Pick<TranscriptIndexPlan, 'kind' | 'sessionId' | 'projectId'>;
  fromOffset: number;
  toOffset?: number;
  signal?: AbortSignal;
}): AsyncGenerator<ConversationChunkRecord> {
  const { filePath, fromOffset, toOffset, signal } = options;
  const { kind, sessionId, projectId } = options.plan;
  if (kind === 'claude-jsonl') {
    const parentSessionId = parentSessionIdFromPath(filePath);
    yield* chunkConversationJsonl({ filePath, sessionId, projectId, parentSessionId, fromOffset, toOffset, signal });
    return;
  }
  for await (const message of readHarnessMessages(kind, filePath, fromOffset, toOffset, signal)) {
    const windows = splitTextIntoWindows(message.text);
    for (const [index, window] of windows.entries()) {
      yield {
        sessionId,
        projectId,
        parentSessionId: null,
        role: message.role,
        ts: message.ts,
        origin: message.origin,
        byteOffset: message.lineOffset + index,
        charLength: Buffer.byteLength(window.text, 'utf8'),
        text: window.text,
        tokenCount: window.tokenCount,
        // Only the last window ends the message: a batch that stops before it leaves the cursor at the start.
        sourceLineEndOffset: index === windows.length - 1 ? message.resumeOffset : message.lineOffset,
      };
    }
  }
}
