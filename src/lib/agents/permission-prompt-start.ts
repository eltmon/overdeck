/**
 * PAN-7057: when a tool call that waits on a permission prompt was asked for,
 * read from the transcript. PAN-7876: and which command the prompt asks about,
 * because the captured screen can hold leftovers of earlier content.
 *
 * Claude Code writes a tool call to its transcript before it asks for
 * permission, so the call with no result yet says when the wait began. The
 * dashboard's own record of the PermissionRequest hook is in memory and dies
 * with a reload, which would make a day-old prompt look new.
 *
 * With parallel calls the prompt can appear after the call was written (an
 * earlier call ran first), so this is the longest the prompt can have waited.
 * That is the age that matters: the agent has seen nothing since.
 */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { readPendingInputWindow } from '../pending-input-window.js';
import { subagentsDirFor } from '../transcript-landing.js';
import type { PermissionPrompt } from './permission-prompt.js';

const PERMISSION_INPUT_PREVIEW_CHARS = 200;
/** A prompt's subagent is live, so its transcript is among the newest. */
const MAX_SUBAGENT_TRANSCRIPTS = 20;
/** Enough of a command to tell two calls apart; shorter inputs are compared whole. */
const MATCH_CHARS = 60;
const MIN_CLIPPED_MATCH_CHARS = 20;

/** The start of what a tool call acts on: the command, the file, or its input as JSON. */
export function permissionToolInputPreview(toolName: string, toolInput: unknown): string {
  return toolInputText(toolName, toolInput).slice(0, PERMISSION_INPUT_PREVIEW_CHARS);
}

function toolInputText(toolName: string, toolInput: unknown): string {
  if (toolInput === undefined || toolInput === null) return '';
  const input = typeof toolInput === 'object' ? toolInput as Record<string, unknown> : {};
  if (toolName === 'Bash' && typeof input['command'] === 'string') return input['command'];
  if (['Edit', 'Write', 'Read'].includes(toolName) && typeof input['file_path'] === 'string') return input['file_path'];
  return JSON.stringify(toolInput);
}

export interface WaitingToolCall {
  readonly toolName: string;
  readonly inputPreview: string;
  readonly startedAt: string;
  /** The subagent that made the call; null for the main thread. */
  readonly agentId: string | null;
}

interface OpenCall extends WaitingToolCall {
  readonly text: string;
  readonly toolUseId: string;
  readonly input: unknown;
}

/** The calls of the transcript's last assistant message that have no result, in order. */
async function openCalls(path: string, agentId: string | null): Promise<OpenCall[]> {
  let window: string;
  try {
    window = (await readPendingInputWindow(path, (await stat(path)).size)).text;
  } catch {
    return [];
  }
  let messageId: unknown;
  const open = new Map<string, OpenCall>();
  for (const line of window.split('\n')) {
    let record: { type?: unknown; isSidechain?: unknown; timestamp?: unknown; message?: { id?: unknown; content?: unknown } };
    try {
      record = JSON.parse(line) as typeof record;
    } catch {
      continue;
    }
    if (agentId === null && record.isSidechain === true) continue;
    const content = record.message?.content;
    if (record.type === 'assistant') {
      // The next message starts only once every earlier call has its result.
      if (record.message?.id !== messageId) open.clear();
      messageId = record.message?.id;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown>>) {
      if (record.type === 'assistant' && block['type'] === 'tool_use'
        && typeof block['id'] === 'string' && typeof block['name'] === 'string' && typeof record.timestamp === 'string') {
        open.set(block['id'], {
          toolName: block['name'],
          inputPreview: permissionToolInputPreview(block['name'], block['input']),
          startedAt: record.timestamp,
          agentId,
          text: toolInputText(block['name'], block['input']),
          toolUseId: block['id'],
          input: block['input'],
        });
      }
      if (record.type === 'user' && block['type'] === 'tool_result' && typeof block['tool_use_id'] === 'string') {
        open.delete(block['tool_use_id']);
      }
    }
  }
  return [...open.values()];
}

const compact = (text: string): string => text.replace(/\s+/g, '');

/** The pane wraps and may cut the command, so both sides are compared without whitespace. */
function promptShowsCall(prompt: PermissionPrompt, call: OpenCall): boolean {
  const text = compact(call.text);
  if (!text) return false;
  if (compact(prompt.detailLines.join('')).includes(text.slice(0, MATCH_CHARS))) return true;
  // A clipped prompt shows only the command's tail.
  return prompt.clipped
    && prompt.detailLines.some((line) => compact(line).length >= MIN_CLIPPED_MATCH_CHARS && text.includes(compact(line)));
}

async function newestSubagentTranscripts(transcriptPath: string): Promise<Array<{ path: string; agentId: string }>> {
  const dir = subagentsDirFor(transcriptPath);
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => /^agent-.+\.jsonl$/.test(name));
  const files = await Promise.all(names.map(async (name) => {
    const path = join(dir, name);
    const mtimeMs = (await stat(path).catch(() => null))?.mtimeMs ?? 0;
    return { path, agentId: name.slice('agent-'.length, -'.jsonl'.length), mtimeMs };
  }));
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_SUBAGENT_TRANSCRIPTS);
}

async function openSubagentCalls(transcriptPath: string): Promise<OpenCall[]> {
  const files = await newestSubagentTranscripts(transcriptPath);
  return (await Promise.all(files.map((file) => openCalls(file.path, file.agentId)))).flat();
}

/** The call the on-screen prompt asks about, or null when the transcript does not say. */
export async function waitingToolCall(prompt: PermissionPrompt, transcriptPath: string): Promise<WaitingToolCall | null> {
  const mainMayAsk = prompt.fromAgent === null;
  const main = mainMayAsk ? await openCalls(transcriptPath, null) : [];
  let found = main.find((call) => promptShowsCall(prompt, call));
  if (!found && (prompt.clipped || !mainMayAsk)) {
    found = (await openSubagentCalls(transcriptPath)).find((call) => promptShowsCall(prompt, call));
  }
  // A main-thread prompt always asks about a call of the last message, even one
  // whose pane text does not repeat its input (an edit's diff, an MCP call).
  if (!found && mainMayAsk && !prompt.clipped) found = main[0];
  if (!found) return null;
  const { text: _text, toolUseId: _toolUseId, input: _input, ...call } = found;
  return call;
}

export interface AskedCommand {
  readonly toolUseId: string;
  readonly command: string;
  /** The command runs outside the sandbox. */
  readonly unsandboxed: boolean;
}

/** A chat would not show these, and the captured screen loses the control characters. */
const HIDDEN_CHARACTER = /[^\P{Cc}\t\n]|\p{Cf}/u;
const visible = (text: string): string => text.replace(/[\s\p{Cc}\p{Cf}]+/gu, '');

/** The row below the first place, from row `from` on, where the whole `line` stands; null when nowhere. */
function rowAfterLine(rows: readonly string[], from: number, line: string): number | null {
  for (let start = from; start < rows.length; start += 1) {
    let left = line;
    for (let row = start; row < rows.length; row += 1) {
      // The line ends on this row; what follows it there is a leftover.
      if (rows[row]!.startsWith(left)) return row + 1;
      // A wrapped row holds the line's next characters and nothing else.
      if (!rows[row] || !left.startsWith(rows[row]!)) break;
      left = left.slice(rows[row]!.length);
    }
  }
  return null;
}

/** Whether every line of `command` stands on the screen, in order, each at the start of a row. */
function screenShowsCommand(detailLines: readonly string[], command: string): boolean {
  const rows = detailLines.map(visible);
  const lines = command.split('\n').map(visible).filter(Boolean);
  let row = 0;
  for (const line of lines) {
    const next = rowAfterLine(rows, row, line);
    if (next === null) return false;
    row = next;
  }
  return lines.length > 0;
}

/** The bar before a wrapped row is not part of the command. */
const withoutBars = (text: string): string => visible(text).replaceAll('│', '');

/**
 * Whether the screen could be showing `command`, its leftovers and a line read
 * as the warning included: some consecutive rows each start with its next
 * characters. It only rules calls out, so it is generous on purpose.
 */
function screenCouldShow(blockLines: readonly string[], command: string): boolean {
  const rows = blockLines.map(withoutBars);
  const text = withoutBars(command);
  if (!text) return true;
  return rows.some((_row, start) => {
    // How many characters of the command the rows from `start` can have shown.
    let shown = new Set([0]);
    for (let row = start; row < rows.length && shown.size > 0; row += 1) {
      const next = new Set<number>();
      for (const from of shown) {
        for (let i = 0; i < rows[row]!.length && rows[row]![i] === text[from + i]; i += 1) next.add(from + i + 1);
      }
      if (next.has(text.length)) return true;
      shown = next;
    }
    return false;
  });
}

interface BashCall extends AskedCommand {
  readonly startedAt: string;
}

function bashCallsOf(open: readonly OpenCall[]): BashCall[] {
  return open.flatMap((call) => {
    const input = (call.input ?? {}) as { command?: unknown; dangerouslyDisableSandbox?: unknown };
    if (call.toolName !== 'Bash' || typeof input.command !== 'string') return [];
    const unsandboxed = input.dangerouslyDisableSandbox === true;
    return [{ toolUseId: call.toolUseId, command: input.command, unsandboxed, startedAt: call.startedAt }];
  });
}

/**
 * The exact command the on-screen Bash prompt asks about, or null when that is
 * not certain: a wrong answer would show one command while Allow runs another.
 * So the whole command must be on the screen, and every other command of the
 * open calls must be ruled out. A leftover or a line read as the warning can
 * spoil the match of the call that asks, so a failed match alone rules nothing
 * out.
 */
export async function askedCommand(prompt: PermissionPrompt, transcriptPath: string): Promise<AskedCommand | null> {
  // The title can end in ' 1 of 2' or in leftovers, so only its start counts.
  if (prompt.clipped || !prompt.header?.startsWith('Bash command')) return null;
  const open = prompt.fromAgent === null ? await openCalls(transcriptPath, null) : await openSubagentCalls(transcriptPath);
  const calls = bashCallsOf(open);
  const shown = calls.filter((call) => screenShowsCommand(prompt.detailLines, call.command));
  const latest = shown.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  if (!latest || HIDDEN_CHARACTER.test(latest.command)) return null;
  const { startedAt: _startedAt, ...asked } = latest;
  // The same command inside and outside the sandbox is two different requests.
  if (shown.some((call) => call.command !== asked.command || call.unsandboxed !== asked.unsandboxed)) return null;
  const rivalMayAsk = calls.some(({ command }) => command !== asked.command
    // A command that holds this one may be on the screen in a form that no row rule reads, such as elided.
    && (withoutBars(command).includes(withoutBars(asked.command)) || screenCouldShow(prompt.blockLines, command)));
  return rivalMayAsk ? null : asked;
}

/**
 * When the oldest call without a result was asked for: how long an agent whose
 * pane shows a permission prompt has waited, for readers that only have the
 * fact that a prompt is up.
 */
export async function oldestOpenCallStart(transcriptPath: string): Promise<string | null> {
  return (await openCalls(transcriptPath, null))[0]?.startedAt ?? null;
}
