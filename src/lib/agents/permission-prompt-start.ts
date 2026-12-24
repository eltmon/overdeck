/**
 * PAN-7057: when a tool call that waits on a permission prompt was asked for,
 * read from the transcript.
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

/** The call the on-screen prompt asks about, or null when the transcript does not say. */
export async function waitingToolCall(prompt: PermissionPrompt, transcriptPath: string): Promise<WaitingToolCall | null> {
  const mainMayAsk = prompt.fromAgent === null;
  const main = mainMayAsk ? await openCalls(transcriptPath, null) : [];
  let found = main.find((call) => promptShowsCall(prompt, call));
  if (!found && (prompt.clipped || !mainMayAsk)) {
    const subagents = await Promise.all((await newestSubagentTranscripts(transcriptPath)).map((file) => openCalls(file.path, file.agentId)));
    found = subagents.flat().find((call) => promptShowsCall(prompt, call));
  }
  // A main-thread prompt always asks about a call of the last message, even one
  // whose pane text does not repeat its input (an edit's diff, an MCP call).
  if (!found && mainMayAsk && !prompt.clipped) found = main[0];
  if (!found) return null;
  const { text: _text, ...call } = found;
  return call;
}

/**
 * When the oldest call without a result was asked for: how long an agent whose
 * pane shows a permission prompt has waited, for readers that only have the
 * fact that a prompt is up.
 */
export async function oldestOpenCallStart(transcriptPath: string): Promise<string | null> {
  return (await openCalls(transcriptPath, null))[0]?.startedAt ?? null;
}
