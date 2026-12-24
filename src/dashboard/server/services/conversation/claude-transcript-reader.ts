/**
 * Bounded reads of a Claude transcript (PAN-7155).
 *
 * A first read of a large file parses only its end. A later read of the same file parses only the
 * bytes appended since, and an unchanged file is not read. A shrunk, replaced or rewritten file is
 * read again from the start. The result keeps a window of the newest rows; `historyStartOffset` says
 * where it begins, and older rows are read from disk by range (`readClaudeRowsInRange`).
 *
 * Same limits as the other harnesses' reader (`incremental-transcript-reader.ts`, PAN-5211).
 */
import { open, stat, type FileHandle } from 'node:fs/promises';
import { conversationWork } from '../../../../lib/conversation-work.js';
import type { WorkLogEntry } from '@overdeck/contracts';
import { lineStartAtOrAfter } from './line-starts.js';
import { mergeFileEdits, parseChunksToEnd, parseConversationMessages } from './parser.js';
import {
  estimateMessageChars,
  estimateParseResultChars,
  estimateWorkLogEntryChars,
  OLDER_PAGE_READ_MAX_BYTES,
  TRANSCRIPT_CACHE_MAX_RETAINED_CHARS,
  TRANSCRIPT_ENTRY_MAX_RETAINED_CHARS,
  TRANSCRIPT_TAIL_READ_BYTES,
  TRANSCRIPT_WINDOW_TARGET_CHARS,
} from './tool-result-bounds.js';
import type { ParseResult, ParseState } from './types.js';

/** Bytes compared at each end of the consumed prefix to notice a rewrite that kept the inode. */
const FINGERPRINT_BYTES = 4096;
const CACHE_MAX_FILES = 32;

export interface ClaudeTranscriptRead {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  /** First and last bytes of the parsed prefix. */
  readonly head: Buffer;
  readonly tail: Buffer;
  /** Open tool calls are in `pendingToolUse`, not in `workLog`. */
  readonly result: ParseResult;
  /** Size of the rows in `result`, kept so that an append only measures the new rows (PAN-7161). */
  readonly retainedChars: number;
}

export interface ClaudeTranscriptReadOptions {
  readonly tailReadBytes?: number;
  readonly maxRetainedChars?: number;
  readonly windowTargetChars?: number;
}

function emptyState(contextBoundaryOffset = 0): ParseState {
  return { pendingToolUse: new Map(), unresolvedResults: new Map(), lastSequence: 0, contextBoundaryOffset };
}

/** A parse result is shared; the incremental parser mutates priorState containers in place. */
export function parseStateFromSnapshot(initial: ParseResult): ParseState {
  return {
    pendingToolUse: new Map(initial.pendingToolUse),
    unresolvedResults: new Map(initial.unresolvedResults),
    lastSequence: initial.lastSequence,
    planToolUseIds: new Set(initial.planToolUseIds),
    proposedPlan: initial.proposedPlan,
    latestAssistantUsage: initial.latestAssistantUsage,
    observedEffort: initial.observedEffort,
    contextBoundaryOffset: initial.contextBoundaryOffset,
    permissionMode: initial.permissionMode,
    countedUsageIds: new Set(initial.countedUsageIds),
    fileEditsByAssistantId: new Map([...(initial.fileEditsByAssistantId ?? [])].map(([id, edits]) => [id, [...edits]])),
    pendingAssistantId: initial.pendingAssistantId,
    orphanToolUseIds: new Set(initial.orphanToolUseIds),
    latestCompactSummary: initial.latestCompactSummary,
  };
}

async function bytesAt(handle: FileHandle, start: number, end: number): Promise<Buffer> {
  const bytes = Buffer.alloc(Math.max(0, end - start));
  if (bytes.length === 0) return bytes;
  const { bytesRead } = await handle.read(bytes, 0, bytes.length, start);
  return bytes.subarray(0, bytesRead);
}

const headOf = (handle: FileHandle, parsedTo: number) => bytesAt(handle, 0, Math.min(FINGERPRINT_BYTES, parsedTo));
const tailOf = (handle: FileHandle, parsedTo: number) => bytesAt(handle, Math.max(0, parsedTo - FINGERPRINT_BYTES), parsedTo);

/** Past `maxRetainedChars`, drops the oldest rows down to `windowTargetChars`, keeping at least the newest. */
function slideWindow(
  result: ParseResult,
  retainedChars: number,
  options: ClaudeTranscriptReadOptions,
): Pick<ClaudeTranscriptRead, 'result' | 'retainedChars'> {
  if (retainedChars <= (options.maxRetainedChars ?? TRANSCRIPT_ENTRY_MAX_RETAINED_CHARS)) return { result, retainedChars };
  const rows = [
    ...result.messages.map((row) => ({ sequence: row.sequence ?? 0, chars: estimateMessageChars(row) })),
    ...result.workLog.map((row) => ({ sequence: row.sequence ?? 0, chars: estimateWorkLogEntryChars(row) })),
  ].sort((a, b) => b.sequence - a.sequence);
  let oldestKept = rows[0]!.sequence;
  let retained = 0;
  for (const row of rows) {
    retained += row.chars;
    // Rows of one record share a sequence and stay or go together.
    if (retained > (options.windowTargetChars ?? TRANSCRIPT_WINDOW_TARGET_CHARS) && row.sequence < oldestKept) break;
    oldestKept = row.sequence;
  }
  // The window only moves forward: a late row from before it never brings its start back.
  oldestKept = Math.max(oldestKept, result.historyStartOffset ?? 0);
  const kept = (row: { sequence?: number }) => (row.sequence ?? 0) >= oldestKept;
  const window: ParseResult = { ...result, messages: result.messages.filter(kept), workLog: result.workLog.filter(kept), historyStartOffset: oldestKept, historyFormat: 'claude' };
  return { result: window, retainedChars: estimateParseResultChars(window) };
}

/** Adds the rows and totals parsed from appended bytes; the parser carried every other field forward. */
function appendTo(previous: ParseResult, appended: ParseResult): ParseResult {
  const fileEditsByAssistantId = new Map(previous.fileEditsByAssistantId);
  mergeFileEdits(fileEditsByAssistantId, appended.fileEditsByAssistantId);
  return {
    ...appended,
    messages: previous.messages.concat(appended.messages),
    workLog: previous.workLog.concat(appended.workLog),
    compactBoundaries: (previous.compactBoundaries ?? []).concat(appended.compactBoundaries ?? []),
    totalCost: previous.totalCost + appended.totalCost,
    totalTokens: previous.totalTokens + appended.totalTokens,
    fileEditsByAssistantId,
    ...(previous.historyStartOffset !== undefined ? { historyStartOffset: previous.historyStartOffset, historyFormat: previous.historyFormat } : {}),
    ...(previous.parsedFromOffset !== undefined ? { parsedFromOffset: previous.parsedFromOffset } : {}),
  };
}

async function readFromEnd(handle: FileHandle, sessionFile: string, size: number, options: ClaudeTranscriptReadOptions): Promise<ParseResult> {
  const tailReadBytes = options.tailReadBytes ?? TRANSCRIPT_TAIL_READ_BYTES;
  const start = size > tailReadBytes ? await lineStartAtOrAfter(handle, size - tailReadBytes, size) : 0;
  // Without a compact boundary in the part read, the active context is counted from where it starts.
  const result = await parseChunksToEnd(sessionFile, start, emptyState(start))
    ?? await parseConversationMessages(sessionFile, start, emptyState(start));
  return start > 0 ? { ...result, historyStartOffset: start, historyFormat: 'claude', parsedFromOffset: start } : result;
}

/** Reads `sessionFile`, continuing from `previous` when the file only grew. A missing file reads as empty. */
export async function readClaudeTranscript(
  sessionFile: string,
  previous?: ClaudeTranscriptRead,
  options: ClaudeTranscriptReadOptions = {},
): Promise<ClaudeTranscriptRead> {
  let handle: FileHandle;
  try {
    handle = await open(sessionFile, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A freshly spawned conversation has no transcript yet.
    const result = await parseConversationMessages(sessionFile, 0, emptyState());
    return { dev: 0, ino: 0, size: 0, mtimeMs: 0, head: Buffer.alloc(0), tail: Buffer.alloc(0), result, retainedChars: estimateParseResultChars(result) };
  }
  try {
    const { dev, ino, size, mtimeMs } = await handle.stat();
    const sameFile = previous !== undefined && previous.dev === dev && previous.ino === ino;
    if (sameFile && previous.size === size && previous.mtimeMs === mtimeMs) return previous;

    const parsedTo = sameFile ? previous.result.byteOffset : 0;
    const grew = sameFile && size >= parsedTo
      && previous.head.equals(await headOf(handle, parsedTo)) && previous.tail.equals(await tailOf(handle, parsedTo));
    let result: ParseResult;
    let retainedChars: number;
    if (grew) {
      const appended = await parseChunksToEnd(sessionFile, parsedTo, parseStateFromSnapshot(previous.result));
      // The file was cut or removed after the check above: the rows already held may be gone.
      if (appended && appended.byteOffset < parsedTo) return await readClaudeTranscript(sessionFile, undefined, options);
      result = appended ? conversationWork('appendTo', sessionFile, () => appendTo(previous.result, appended)) : previous.result;
      retainedChars = previous.retainedChars + (appended ? estimateParseResultChars(appended) : 0);
    } else {
      result = await readFromEnd(handle, sessionFile, size, options);
      retainedChars = estimateParseResultChars(result);
    }
    ({ result, retainedChars } = conversationWork('slideWindow', sessionFile, () => slideWindow(result, retainedChars, options)));
    return { dev, ino, size, mtimeMs, head: await headOf(handle, result.byteOffset), tail: await tailOf(handle, result.byteOffset), result, retainedChars };
  } finally {
    await handle.close();
  }
}

const reads = new Map<string, ClaudeTranscriptRead>();
const running = new Map<string, Promise<ParseResult>>();

/** `readClaudeTranscript` over a cache of the files read in this process or worker (PAN-5211 budget). */
export function readCachedClaudeTranscript(sessionFile: string): Promise<ParseResult> {
  const next = (running.get(sessionFile) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const read = await readClaudeTranscript(sessionFile, reads.get(sessionFile));
    reads.delete(sessionFile);
    reads.set(sessionFile, read);
    let retained = 0;
    for (const entry of reads.values()) retained += entry.retainedChars;
    for (const [file, entry] of reads) {
      if (file === sessionFile || (reads.size <= CACHE_MAX_FILES && retained <= TRANSCRIPT_CACHE_MAX_RETAINED_CHARS)) break;
      retained -= entry.retainedChars;
      reads.delete(file);
    }
    return read.result;
  }).finally(() => {
    if (running.get(sessionFile) === next) running.delete(sessionFile);
  });
  running.set(sessionFile, next);
  return next;
}

/** The result as one-shot readers show it: open tool calls are ordinary work-log rows. */
export function withOpenToolCalls(result: ParseResult): ParseResult {
  const open = [...result.pendingToolUse].filter(([id]) => !result.planToolUseIds?.has(id)).map(([, entry]) => entry);
  return open.length === 0 ? result : { ...result, workLog: [...result.workLog, ...open] };
}

/** Rows of the records in `[start, end)`; both are line starts. Calls without a result in the range are included. */
export async function readClaudeRowsInRange(sessionFile: string, start: number, end: number): Promise<Pick<ParseResult, 'messages' | 'workLog'>> {
  const parsed = await parseChunksToEnd(sessionFile, start, emptyState(), end);
  return parsed ? withOpenToolCalls(parsed) : { messages: [], workLog: [] };
}

/**
 * The tool call whose record starts at `seq`, with its result, read forward from that record for at most
 * `OLDER_PAGE_READ_MAX_BYTES`. Undefined when `seq` is not a line start or the call is not there.
 */
export async function findClaudeToolEntryFrom(sessionFile: string, seq: number, toolUseId: string): Promise<WorkLogEntry | undefined> {
  const { size } = await stat(sessionFile);
  if (seq < 0 || seq >= size) return undefined;
  const handle = await open(sessionFile, 'r');
  try {
    if (await lineStartAtOrAfter(handle, seq, size) !== seq) return undefined;
  } finally {
    await handle.close();
  }
  let state = emptyState();
  for (let offset = seq; offset < Math.min(size, seq + OLDER_PAGE_READ_MAX_BYTES);) {
    const chunk = await parseConversationMessages(sessionFile, offset, state);
    const entry = chunk.workLog.find((row) => row.id === toolUseId);
    if (entry) return entry;
    // The call is the first record read, so a chunk without it means it is not there.
    if (!chunk.pendingToolUse.has(toolUseId) || chunk.byteOffset <= offset) return chunk.pendingToolUse.get(toolUseId);
    state = parseStateFromSnapshot(chunk);
    offset = chunk.byteOffset;
  }
  return state.pendingToolUse.get(toolUseId);
}
