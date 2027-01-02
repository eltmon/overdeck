/**
 * OpenAI Codex → chat panel adapter (PAN-1520).
 *
 * Codex conversations write a "rollout" JSONL under the per-agent
 * $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<timestamp>-<threadId>.jsonl. The schema
 * is OpenAI's, not Claude Code's, so the Claude parser (and even the Pi parser,
 * which the path also happens to match) find zero message entries and the chat
 * panel renders blank. This module is the adapter — it reads a Codex rollout
 * and emits the same {@link ParseResult} shape the chat panel already consumes.
 *
 * Scope: chat panel display only.
 *
 * Codex rollout shape (cli ≥ 0.137.0):
 *   - `type: 'session_meta' | 'turn_context'` — metadata, ignored for display.
 *   - `type: 'event_msg'` with `payload.type`:
 *       - `user_message`  — the user's prompt (clean text in `payload.message`)
 *       - `agent_message` — the assistant's visible reply (`payload.message`)
 *       - `token_count`   — cumulative usage in `payload.info.total_token_usage`
 *
 * Codex cli ≥ 0.153.4 renamed both message events into a single
 * `item_completed` record. Reading either shape is delegated to
 * `readCodexRolloutMessage` in `src/lib/codex-rollout-message.ts`, which is the
 * one place that knows the layouts; see that module for the details and for why
 * `item_completed` tool items are not read here (the `response_item` branch
 * below already builds the work log, so reading both would duplicate rows).
 * Both shapes stay supported — rollouts written before the CLI upgrade use the
 * old event names, and old conversations must keep rendering (PAN-3781).
 *   - `type: 'response_item'` with `payload.type`:
 *       - `function_call` / `custom_tool_call`        — tool invocation
 *       - `function_call_output` / `custom_tool_call_output` — tool result
 *       - `message`   — the model's raw turn incl. injected AGENTS.md context;
 *                       skipped (user/assistant text comes from event_msg).
 *       - `reasoning` — chain-of-thought; Codex encrypts it, so it is skipped.
 */

import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import type { ChatMessage, CompactBoundary, WorkLogEntry } from '@overdeck/contracts';
import type { ParseResult } from './conversation-service.js';
import type { RecordLocation } from './conversation/types.js';
import { createCodexSessionParser } from '../../../lib/cost-parsers/codex-parser.js';
import { readCodexRolloutMessage } from '../../../lib/codex-rollout-message.js';
import { SIGN_IN_RESUME_TRIGGER } from '../../../lib/conversations/codex-sign-in-run.js';
import { classifyCodexTurnFailure, errorCode } from '../../../lib/conversations/codex-thread-status.js';
import { createIncrementalTranscriptReader } from './incremental-transcript-reader.js';
import { toolPictures } from './conversation/tool-pictures.js';
import {
  boundToolResultText,
  estimateMessageChars,
  estimateWorkLogEntryChars,
  scrubImageDataUrls,
  TRANSCRIPT_ENTRY_MAX_RETAINED_CHARS,
  TRANSCRIPT_WINDOW_TARGET_CHARS,
} from './conversation/tool-result-bounds.js';

interface CodexTokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

interface CodexPayload {
  type?: string;
  message?: string;
  name?: string;
  call_id?: string;
  arguments?: string;
  input?: unknown;
  output?: unknown;
  info?: { total_token_usage?: CodexTokenUsage };
  /** PAN-5633: a failed turn's `task_complete` carries `{ message, codex_error_info }`. */
  error?: unknown;
  turn_id?: unknown;
  [k: string]: unknown;
}

interface CodexEntry {
  type?: string;
  timestamp?: string;
  payload?: CodexPayload;
  [k: string]: unknown;
}

function asErrorRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

/** PAN-7429: the turn that Overdeck starts, without a user message, after a Codex sign-in. */
function isSignInResume(payload: CodexPayload): boolean {
  return payload.type === 'task_started' && asErrorRecord(payload.turn_attribution)?.turn_trigger === SIGN_IN_RESUME_TRIGGER;
}

function parseToolInput(args: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(args);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** Flatten a Codex tool output (usually a string) into display text. */
export function extractCodexToolOutput(output: unknown): string {
  if (typeof output === 'string') return output.trim();
  if (output && typeof output === 'object') {
    const obj = output as Record<string, unknown>;
    if (typeof obj['output'] === 'string') return (obj['output'] as string).trim();
    if (typeof obj['content'] === 'string') return (obj['content'] as string).trim();
    try {
      return JSON.stringify(output);
    } catch {
      return '';
    }
  }
  return '';
}

/**
 * Pull the shell command out of an `exec_command` tool call's JSON arguments so
 * it renders in the work log's command slot. Returns undefined for other tools.
 */
function extractCommand(name: string, args: string): string | undefined {
  if (name !== 'exec_command' && name !== 'shell') return undefined;
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    const cmd = parsed['cmd'] ?? parsed['command'];
    if (typeof cmd === 'string') return cmd;
    if (Array.isArray(cmd)) return cmd.join(' ');
  } catch {
    // arguments weren't JSON — fall through
  }
  return undefined;
}

const OVERSIZED_OUTPUT_TYPE_RE = /"type":"(function_call_output|custom_tool_call_output)"/;
const OVERSIZED_CALL_ID_RE = /"call_id":"([^"]+)"/;
const OVERSIZED_TIMESTAMP_RE = /"timestamp":"([^"]+)"/;

export interface CodexAccumulatorOptions {
  /** PAN-5211: byte offset of the first record this accumulator receives (a tail read starts above 0). */
  readonly historyStartOffset?: number;
  /** PAN-5211: reports each new message row's counter-form id next to its offset-form id (bookmark migration). */
  readonly onRowCreated?: (legacyId: string, id: string) => void;
  /** PAN-5211: a push that leaves more retained characters than this drops the oldest rows. */
  readonly maxRetainedChars?: number;
  /** PAN-5211: the retained characters a window slide shrinks to. */
  readonly windowTargetChars?: number;
}

/** Incremental rollout accumulator; each JSONL record is consumed once per cached file. */
export function createCodexConversationAccumulator(sessionFile: string, options: CodexAccumulatorOptions = {}) {
  const costs = createCodexSessionParser(sessionFile);
  const messages: ChatMessage[] = [];
  const workLog: WorkLogEntry[] = [];
  const compactBoundaries: CompactBoundary[] = [];
  // Matches function_call → function_call_output by call_id within this parse.
  // PAN-5211: holds the call row's absolute work-log index (rows dropped so far + array position).
  const toolCallsByCallId = new Map<string, number>();
  let droppedWorkLogRows = 0;
  let totalTokens = 0;
  let sequence = 0;
  // The trailing agent_message, if the file ends on one. Codex narrates
  // mid-turn ("Checking the branch first.") before running tools, so a
  // completed-looking assistant message does NOT mean the turn ended — only a
  // message with no tool activity after it does (PAN-3770 spinner fix).
  let trailingAgentMessageAt: string | undefined;
  // PAN-7429: absolute work-log indexes of the "Turn failed" rows that still ask for a new sign-in.
  let signInRows: number[] = [];
  // PAN-5211: retained characters of every kept row (see tool-result-bounds.ts).
  let retained = 0;
  let historyStart = options.historyStartOffset ?? 0;
  const maxRetainedChars = options.maxRetainedChars ?? TRANSCRIPT_ENTRY_MAX_RETAINED_CHARS;
  const windowTargetChars = options.windowTargetChars ?? TRANSCRIPT_WINDOW_TARGET_CHARS;
  // True once any record arrived with a location, so row sequences are record offsets.
  let located = false;
  // PAN-5211: byte location of each kept tool result's record, keyed by call_id (expand reads it).
  const resultLocations = new Map<string, RecordLocation>();
  // Sequence of the newest row; equals the legacy counter when no locations are given.
  let lastRowSequence = 0;

  // PAN-5211 D7: a located row's sequence is its record's byte offset, and its id suffix is `@<offset>`,
  // so the same record has the same id in every parse. Unlocated pushes keep the counter form.
  // Call after incrementing the legacy counter.
  const nextRowSequence = (location: RecordLocation | undefined): number => {
    lastRowSequence = location ? location.offset : sequence;
    return lastRowSequence;
  };
  const rowSuffix = (location: RecordLocation | undefined): string => (location ? `@${location.offset}` : `${sequence}`);

  const addMessage = (message: ChatMessage): void => {
    messages.push(message);
    retained += estimateMessageChars(message);
  };
  const addWork = (wl: WorkLogEntry): void => {
    workLog.push(wl);
    retained += estimateWorkLogEntryChars(wl);
  };
  const replaceWork = (position: number, next: WorkLogEntry): void => {
    retained += estimateWorkLogEntryChars(next) - estimateWorkLogEntryChars(workLog[position]!);
    workLog[position] = next;
  };

  // PAN-7429: Codex answered, so the sign-in works again and those rows must not ask for one.
  const healSignInRows = (): void => {
    for (const absolute of signInRows) {
      const row = workLog[absolute - droppedWorkLogRows];
      if (!row) continue; // The window already dropped it.
      replaceWork(absolute - droppedWorkLogRows, {
        id: row.id, createdAt: row.createdAt, sequence: row.sequence, tone: 'info',
        label: 'Sign-in had expired', detail: 'The Codex sign-in had expired. It works again.',
      });
    }
    signInRows = [];
  };

  // PAN-5211 D8: drop the oldest rows (lowest sequence first, across both arrays) until the window holds
  // at most windowTargetChars, keeping at least one row. The hysteresis between the two limits means the
  // kept-row prefix changes once per slide, not once per append.
  const dropOldest = (): void => {
    let m = 0;
    let w = 0;
    while (retained > windowTargetChars && messages.length - m + workLog.length - w > 1) {
      const message = messages[m];
      const work = workLog[w];
      if (message && (!work || (message.sequence ?? 0) <= (work.sequence ?? 0))) {
        retained -= estimateMessageChars(message);
        m += 1;
      } else if (work) {
        retained -= estimateWorkLogEntryChars(work);
        toolCallsByCallId.delete(work.id);
        resultLocations.delete(work.id);
        w += 1;
      }
    }
    messages.splice(0, m);
    workLog.splice(0, w);
    droppedWorkLogRows += w;
    if (located) {
      const oldest = Math.min(messages[0]?.sequence ?? Infinity, workLog[0]?.sequence ?? Infinity);
      if (Number.isFinite(oldest)) historyStart = oldest;
    }
  };

  const push = (line: string, location?: RecordLocation): void => {
    if (location) located = true;
    consume(line, location);
    if (retained > maxRetainedChars) dropOldest();
  };

  const consume = (line: string, location?: RecordLocation): void => {
    costs.push(line);
    let entry: CodexEntry;
    try {
      entry = JSON.parse(line) as CodexEntry;
    } catch {
      return;
    }
    if (!entry || typeof entry !== 'object') return;
    const payload = entry.payload;
    if (!payload || typeof payload !== 'object') return;
    const createdAt = entry.timestamp ?? new Date().toISOString();
    const ptype = payload.type;

    if (entry.type === 'event_msg') {
      const rolloutMessage = readCodexRolloutMessage(entry);
      if (rolloutMessage) {
        const isUser = rolloutMessage.role === 'user';
        sequence += 1;
        const rowSequence = nextRowSequence(location);
        const legacyId = `codex-${isUser ? 'user' : 'agent'}-${sequence}`;
        const id = `codex-${isUser ? 'user' : 'agent'}-${rowSuffix(location)}`;
        // PAN-3770: a completed-looking assistant message does NOT mean the
        // turn ended — Codex narrates mid-turn, so only a message with no tool
        // activity after it does. The tool branches below clear this.
        // PAN-8481: an aside is written in the middle of a turn.
        trailingAgentMessageAt = isUser || rolloutMessage.aside ? undefined : createdAt;
        if (!isUser) healSignInRows();
        addMessage({
          id,
          role: rolloutMessage.role,
          text: rolloutMessage.text,
          createdAt,
          completedAt: createdAt,
          streaming: false,
          sequence: rowSequence,
          ...(rolloutMessage.aside ? { aside: true } : {}),
        });
        options.onRowCreated?.(legacyId, id);
      } else if (ptype === 'token_count') {
        // Cumulative usage — the latest token_count carries the running total.
        const usage = payload.info?.total_token_usage;
        if (usage) {
          totalTokens = typeof usage.total_tokens === 'number'
            ? usage.total_tokens
            : (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0);
        }
      } else if (ptype === 'task_complete' || ptype === 'turn_aborted') {
        // PAN-5633: a turn-end event ends the turn even with no agent message (a failed turn writes none).
        trailingAgentMessageAt = createdAt;
        const error = ptype === 'task_complete' ? asErrorRecord(payload.error) : null;
        if (error) {
          const message = (typeof error.message === 'string' ? error.message.trim() : '') || 'The turn failed.';
          sequence += 1;
          const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : '';
          addWork({
            id: turnId ? `codex-turn-failed-${turnId}` : `codex-turn-failed-${rowSuffix(location)}`,
            createdAt,
            label: 'Turn failed',
            toolTitle: 'Turn failed',
            tone: 'error',
            sequence: nextRowSequence(location),
            detail: message,
            result: message,
          });
          if (classifyCodexTurnFailure(errorCode(error.codex_error_info), message) === 'auth') signInRows.push(droppedWorkLogRows + workLog.length - 1);
        } else if (ptype === 'task_complete') {
          healSignInRows();
        }
      } else if (isSignInResume(payload)) {
        // The turn has no user message, so without this it shows as idle until its first tool call.
        trailingAgentMessageAt = undefined;
        sequence += 1;
        addWork({
          id: `codex-sign-in-resumed-${typeof payload.turn_id === 'string' ? payload.turn_id : rowSuffix(location)}`,
          createdAt,
          label: 'Codex sign-in works again. Overdeck continued with your unanswered messages.',
          tone: 'info',
          sequence: nextRowSequence(location),
        });
      }
      return;
    }

    if (entry.type === 'response_item') {
      if (ptype === 'function_call' || ptype === 'custom_tool_call') {
        // Tool activity after a narration message means the turn continues.
        trailingAgentMessageAt = undefined;
        const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
        const name = typeof payload.name === 'string' ? payload.name : 'tool';
        const args = typeof payload.arguments === 'string'
          ? payload.arguments
          : payload.input != null ? JSON.stringify(payload.input) : '';
        const command = extractCommand(name, args);
        sequence += 1;
        const wl: WorkLogEntry = {
          id: callId || `codex-tool-${rowSuffix(location)}`,
          createdAt,
          label: command ? 'Shell' : name,
          tone: 'tool',
          ...(name === 'spawn_agent' ? { toolInput: parseToolInput(args) } : {}),
          sequence: nextRowSequence(location),
          ...(command ? { command } : args ? { detail: args } : {}),
        };
        addWork(wl);
        if (callId) toolCallsByCallId.set(callId, droppedWorkLogRows + workLog.length - 1);
      } else if (ptype === 'function_call_output' || ptype === 'custom_tool_call_output') {
        const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
        // PAN-5211: images become placeholders and long text keeps its head and tail.
        const output = boundToolResultText(extractCodexToolOutput(payload.output)).text;
        const pictures = toolPictures(payload.output);
        const absolute = callId ? toolCallsByCallId.get(callId) : undefined;
        const position = absolute === undefined ? -1 : absolute - droppedWorkLogRows;
        const wl = position >= 0 ? workLog[position] : undefined;
        if (wl) {
          // A replaced entry is a new object, so earlier result() snapshots keep their own entry.
          if (output) {
            replaceWork(position, { ...wl, result: output, ...(pictures ? { pictures } : {}) });
            if (location) resultLocations.set(callId, location);
          }
          toolCallsByCallId.delete(callId);
        } else if (output) {
          // Output with no matching call (truncated/rotated) — stand-alone entry.
          // PAN-5211: a located row gets its own offset id, so a disk page that later shows the call under
          // its call_id does not collapse the two rows into one.
          sequence += 1;
          const id = location ? `codex-tool-out-@${location.offset}` : callId || `codex-tool-out-${sequence}`;
          addWork({
            id,
            createdAt,
            label: 'Tool result',
            result: output,
            tone: 'tool',
            sequence: nextRowSequence(location),
            ...(pictures ? { pictures } : {}),
          });
          if (callId && location) resultLocations.set(id, location);
        }
      }
      // response_item 'message' (injected context) and 'reasoning' (encrypted)
      // carry nothing user-visible — intentionally skipped.
      return;
    }
  };

  const result = (size: number, mtimeMs: number): ParseResult => {
    // Codex turns are written as complete agent_message events (not streamed
    // token-by-token into the rollout), so there is no partial-turn state to
    // surface — the chat panel never shows a stuck typing indicator.
    const streaming = false;

    // Cost is derived by the canonical Codex cost parser (single source of truth
    // for rollout pricing) so the conversation list shows real spend rather than
    // $0. token_count already gave us the cumulative throughput above.
    const usage = costs.result();
    const totalCost = usage?.cost_v2 ?? usage?.cost ?? 0;

    return {
      messages: [...messages],
      workLog: [...workLog],
      byteOffset: size,
      lastTurnCompletedAt: trailingAgentMessageAt,
      streaming,
      totalCost,
      totalTokens,
      latestAssistantUsage: null,
      observedEffort: null,
      contextBoundaryOffset: 0,
      contextActiveBytes: size,
      pendingToolUse: new Map(),
      unresolvedResults: new Map(),
      lastSequence: lastRowSequence,
      mtimeMs,
      planToolUseIds: new Set(),
      compactBoundaries,
      fileEditsByAssistantId: new Map(),
      historyStartOffset: historyStart,
      toolResultLocations: new Map(resultLocations),
    };
  };
  // PAN-5211 D3: a record over the parse limit is never decoded whole; `head` is its first bytes.
  const pushOversized = (head: string, location: RecordLocation): void => {
    located = true;
    const outputType = OVERSIZED_OUTPUT_TYPE_RE.exec(head);
    const callId = OVERSIZED_CALL_ID_RE.exec(head)?.[1] ?? '';
    const absolute = outputType && callId ? toolCallsByCallId.get(callId) : undefined;
    const position = absolute === undefined ? -1 : absolute - droppedWorkLogRows;
    const wl = position >= 0 ? workLog[position] : undefined;
    if (wl) {
      // The full read on expand serves this body (withFullToolResult).
      const { result: _result, ...call } = wl;
      replaceWork(position, { ...call, bodyOmitted: true, resultBytes: location.length });
      resultLocations.set(callId, location);
      toolCallsByCallId.delete(callId);
    } else {
      const previous = workLog[workLog.length - 1]?.createdAt ?? messages[messages.length - 1]?.createdAt;
      addWork({
        id: `codex-skipped-${location.offset}`,
        createdAt: OVERSIZED_TIMESTAMP_RE.exec(head)?.[1] ?? previous ?? new Date().toISOString(),
        label: `Skipped a ${(location.length / (1024 * 1024)).toFixed(1)} MB transcript record`,
        tone: 'info',
        sequence: nextRowSequence(location),
      });
    }
    if (retained > maxRetainedChars) dropOldest();
  };

  return { push, pushOversized, result, retainedChars: (): number => retained };
}

/** PAN-5211: a tail read keeps the newest `turn_context` before the tail, so cost keeps its pricing model. */
export const CODEX_TAIL_CONTEXT_MARKER = '"type":"turn_context"';

export const parseCodexConversationMessages = createIncrementalTranscriptReader(createCodexConversationAccumulator, {
  tailContextMarker: CODEX_TAIL_CONTEXT_MARKER,
});

/** PAN-6479: list-enrichment Codex activity reads this many tail bytes (never the 64 MiB chat-panel tail). */
export const CODEX_ACTIVITY_TAIL_BYTES = 512 * 1024;
/** PAN-6479: the one wider read when the 512 KiB window holds no recognized activity record. */
export const CODEX_ACTIVITY_MAX_TAIL_BYTES = 4 * 1024 * 1024;

/** PAN-6479: scalar Codex activity facts from a rollout tail. Holds no message text or tool output. */
export interface CodexActivitySnapshot {
  readonly mtimeMs: number;
  readonly size: number;
  /** Messages seen in the window (not the whole file). */
  readonly messageCount: number;
  /** `codex-user-@<offset>` / `codex-agent-@<offset>` — the same id the chat parser gives that record. */
  readonly lastMessageId: string | null;
  readonly lastMessageRole: 'user' | 'assistant' | null;
  /** The last message is an aside, so it did not end the turn (PAN-8481). */
  readonly lastMessageAside: boolean;
  readonly lastMessageCreatedAt?: string;
  readonly lastMessageSequence?: number;
  /** Same meaning as ParseResult.lastTurnCompletedAt for the full parser. */
  readonly lastTurnCompletedAt?: string;
  readonly lastWorkCreatedAt?: string;
  readonly lastWorkSequence?: number;
  /** Label of the newest still-pending tool call ('Shell' for exec_command/shell with a command), else null. */
  readonly currentTool: string | null;
  /**
   * PAN-6479 D13: true when even the 4 MiB window held no recognized activity record and did not reach
   * byte 0 — the tail cannot tell an open turn from a finished one, so the caller must use the full parser.
   */
  readonly inconclusive: boolean;
}

interface CodexTailScan {
  readonly snapshot: Omit<CodexActivitySnapshot, 'inconclusive'>;
  readonly recognized: number;
}

/** Read bytes [from, to) of the file. Rejects when the file ends early (it shrank after stat). */
async function readCodexRange(handle: Pick<FileHandle, 'read'>, from: number, to: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(to - from);
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, from + filled);
    if (bytesRead === 0) throw new Error('Codex rollout changed during activity read');
    filled += bytesRead;
  }
  return buffer;
}

/**
 * Scan `window`, which holds file bytes [from, from + window.length). When from > 0, window[0] is the
 * probe byte (D14): the first kept line starts after the first newline, so a record starting at from + 1
 * is kept and a record cut by the window edge is dropped.
 */
function scanCodexActivityWindow(window: Buffer, from: number, size: number, mtimeMs: number): CodexTailScan {
  let pos = 0;
  if (from > 0) {
    const firstNewline = window.indexOf(10);
    pos = firstNewline === -1 ? window.length : firstNewline + 1;
  }

  const pendingTools = new Map<string, { label: string; sequence: number }>();
  let recognized = 0;
  let messageCount = 0;
  let lastMessageId: string | null = null;
  let lastMessageRole: 'user' | 'assistant' | null = null;
  let lastMessageAside = false;
  let lastMessageCreatedAt: string | undefined;
  let lastMessageSequence: number | undefined;
  let lastTurnCompletedAt: string | undefined;
  let lastWorkCreatedAt: string | undefined;
  let lastWorkSequence: number | undefined;
  const noteWork = (createdAt: string, offset: number): void => {
    lastWorkCreatedAt = createdAt;
    lastWorkSequence = offset;
  };

  while (pos < window.length) {
    const newline = window.indexOf(10, pos);
    const end = newline === -1 ? window.length : newline;
    const offset = from + pos; // absolute byte offset of the record — same as the chat parser's location.offset
    const line = window.subarray(pos, end);
    pos = end + 1;
    if (line.length === 0) continue;
    let entry: CodexEntry;
    try {
      entry = JSON.parse(scrubImageDataUrls(line).toString('utf8')) as CodexEntry;
    } catch {
      continue; // includes an unterminated last line still being written
    }
    if (!entry || typeof entry !== 'object') continue;
    const payload = entry.payload;
    if (!payload || typeof payload !== 'object') continue;
    const createdAt = entry.timestamp ?? new Date().toISOString(); // same fallback as the accumulator
    const ptype = payload.type;

    if (entry.type === 'event_msg') {
      const message = readCodexRolloutMessage(entry);
      if (message) {
        recognized += 1;
        const isUser = message.role === 'user';
        messageCount += 1;
        lastMessageId = `codex-${isUser ? 'user' : 'agent'}-@${offset}`;
        lastMessageRole = message.role;
        lastMessageAside = message.aside === true;
        lastMessageCreatedAt = createdAt;
        lastMessageSequence = offset;
        lastTurnCompletedAt = isUser || message.aside ? undefined : createdAt;
      } else if (ptype === 'task_complete' || ptype === 'turn_aborted') {
        recognized += 1;
        lastTurnCompletedAt = createdAt;
        pendingTools.clear(); // D7(a)
        if (ptype === 'task_complete' && asErrorRecord(payload.error)) noteWork(createdAt, offset); // the "Turn failed" row
      } else if (isSignInResume(payload)) {
        recognized += 1;
        lastTurnCompletedAt = undefined;
        noteWork(createdAt, offset); // the "sign-in works again" row
      }
      continue;
    }

    if (entry.type === 'response_item') {
      if (ptype === 'function_call' || ptype === 'custom_tool_call') {
        recognized += 1;
        lastTurnCompletedAt = undefined;
        const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
        const name = typeof payload.name === 'string' ? payload.name : 'tool';
        const args = typeof payload.arguments === 'string'
          ? payload.arguments
          : payload.input != null ? JSON.stringify(payload.input) : '';
        pendingTools.set(callId || `codex-tool-@${offset}`, {
          label: extractCommand(name, args) ? 'Shell' : name,
          sequence: offset,
        });
        noteWork(createdAt, offset);
      } else if (ptype === 'function_call_output' || ptype === 'custom_tool_call_output') {
        recognized += 1;
        const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
        if (callId && pendingTools.has(callId)) {
          pendingTools.delete(callId); // D7(b): cleared even when the output is empty
        } else if (extractCodexToolOutput(payload.output).length > 0) {
          noteWork(createdAt, offset); // unmatched output: a stand-alone work row in the chat parser
        }
      }
    }
  }

  let currentTool: string | null = null;
  let newest = -1;
  for (const tool of pendingTools.values()) {
    if (tool.sequence > newest) {
      newest = tool.sequence;
      currentTool = tool.label;
    }
  }
  return {
    recognized,
    snapshot: {
      mtimeMs, size, messageCount, lastMessageId, lastMessageRole, lastMessageAside, lastMessageCreatedAt,
      lastMessageSequence, lastTurnCompletedAt, lastWorkCreatedAt, lastWorkSequence, currentTool,
    },
  };
}

/**
 * PAN-6479: read the rollout's last 512 KiB (+1 probe byte); only when that holds no recognized record,
 * read the preceding 3.5 MiB and scan the combined 4 MiB window. No byte is read twice (NFR-2).
 * Exported so a test can wrap `handle.read` and count bytes.
 */
export async function readCodexActivityTail(
  handle: Pick<FileHandle, 'read'>,
  size: number,
  mtimeMs: number,
): Promise<CodexActivitySnapshot> {
  const narrowFrom = Math.max(0, size - CODEX_ACTIVITY_TAIL_BYTES - 1);
  const narrowBytes = await readCodexRange(handle, narrowFrom, size);
  const narrow = scanCodexActivityWindow(narrowBytes, narrowFrom, size, mtimeMs);
  if (narrow.recognized > 0 || narrowFrom === 0) return { ...narrow.snapshot, inconclusive: false };
  const wideFrom = Math.max(0, size - CODEX_ACTIVITY_MAX_TAIL_BYTES - 1);
  const window = Buffer.concat([await readCodexRange(handle, wideFrom, narrowFrom), narrowBytes]);
  const wide = scanCodexActivityWindow(window, wideFrom, size, mtimeMs);
  return { ...wide.snapshot, inconclusive: wide.recognized === 0 && wideFrom > 0 };
}

/**
 * PAN-6479: Codex activity for list enrichment. Reads a bounded tail (readCodexActivityTail), scrubs
 * and parses each complete line, and returns scalars only. Never touches the chat-panel reader cache.
 */
export async function parseCodexConversationActivity(sessionFile: string): Promise<CodexActivitySnapshot> {
  const handle = await open(sessionFile, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error(`${sessionFile} is not a regular file`);
    return await readCodexActivityTail(handle, stats.size, stats.mtimeMs);
  } finally {
    await handle.close();
  }
}
