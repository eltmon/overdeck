/**
 * Did the connection to Claude break at the end of this transcript (PAN-7651)?
 *
 * Claude Code ends a turn whose stream broke with an error record of its own
 * and then waits at the prompt. That record is the only proof used here: the
 * text on the screen stays there after the agent went on, and the
 * `StopFailure` hook calls a broken connection and an HTTP 500 the same.
 *
 * The tries are counted from the transcript as well: our own continue messages
 * since the last other `user` record. A tool result is such a record, because
 * it proves that the agent did real work after our message.
 *
 * Read by the dashboard's connection-break service, which writes to the agent,
 * and by the Deacon's routines, which then leave the agent alone.
 */
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';

import { getProviderForModel } from '../providers.js';
import { listAgentTranscriptCandidates, type ResolveJsonlPathOptions } from './transcript-resolver.js';

/** What Overdeck types. It must not read like an approval or an order of the operator. */
export const CONNECTION_BREAK_CONTINUE_TEXT =
  '[Overdeck] The connection to Claude broke in the middle of your answer. '
  + 'This automatic message is not from the operator: it approves nothing and asks for nothing new. '
  + 'Go on where you stopped.';

/** After this many of our messages that ended in a new break, Overdeck stops. */
export const MAX_CONNECTION_BREAK_TRIES = 5;

const BREAK_ERRORS: ReadonlySet<unknown> = new Set(['connection_failed', 'stream_idle_timeout']);
/** Claude Code up to 2.1.293 wrote no `apiError`; its record is known by its text. */
const OLD_BREAK_TEXT = 'API Error: Connection lost mid-response';
const FIRST_WINDOW_BYTES = 64 * 1024;
const CACHE_ENTRIES = 512;

export interface ConnectionBreak {
  /** The error record's `uuid`, or its time when it has none. */
  readonly key: string;
  /** ISO time of the error record. */
  readonly at: string;
  /** Our continue messages that were answered by a new break. */
  readonly tries: number;
}

type JsonRecord = Record<string, unknown>;

function parseRecord(line: string): JsonRecord | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : null;
  } catch {
    return null; // a line that is still being written, or the cut first line
  }
}

function textOf(record: JsonRecord): string {
  const content = (record['message'] as JsonRecord | undefined)?.['content'];
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block: JsonRecord | null) => (typeof block?.['text'] === 'string' ? block['text'] : '')).join('\n');
}

function breakOf(record: JsonRecord): Omit<ConnectionBreak, 'tries'> | null {
  const { type, isApiErrorMessage, apiError, uuid, timestamp } = record;
  if (type !== 'assistant' || isApiErrorMessage !== true || typeof timestamp !== 'string') return null;
  const broke = apiError === undefined ? textOf(record).trimStart().startsWith(OLD_BREAK_TEXT) : BREAK_ERRORS.has(apiError);
  return broke ? { key: typeof uuid === 'string' ? uuid : timestamp, at: timestamp } : null;
}

/**
 * The break at the end of `text`, the last part of a transcript. `complete` is
 * false when an earlier part of the file could change the answer.
 */
export function connectionBreakFromTail(text: string, cutFirstLine: boolean): { found: ConnectionBreak | null; complete: boolean } {
  const lines = text.split('\n');
  let newest: Omit<ConnectionBreak, 'tries'> | null = null;
  let tries = 0;
  for (let i = lines.length - 1; i >= (cutFirstLine ? 1 : 0); i -= 1) {
    const line = lines[i]!;
    if (!line.includes('"user"') && !line.includes('"assistant"')) continue;
    const record = parseRecord(line);
    if (!record || record['isSidechain'] === true || (record['type'] !== 'user' && record['type'] !== 'assistant')) continue;
    if (!newest) {
      newest = breakOf(record);
      if (!newest) return { found: null, complete: true };
      continue;
    }
    if (record['type'] !== 'user') continue;
    if (!textOf(record).includes(CONNECTION_BREAK_CONTINUE_TEXT)) return { found: { ...newest, tries }, complete: true };
    tries += 1;
    if (tries === MAX_CONNECTION_BREAK_TRIES) return { found: { ...newest, tries }, complete: true };
  }
  return { found: newest && { ...newest, tries }, complete: !cutFirstLine };
}

const cache = new Map<string, { size: number; mtimeMs: number; found: ConnectionBreak | null }>();

export function resetConnectionBreakCacheForTests(): void {
  cache.clear();
}

async function readFromEnd(path: string, size: number): Promise<ConnectionBreak | null> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    for (let window = FIRST_WINDOW_BYTES; ; window *= 2) {
      const start = Math.max(0, size - window);
      const buffer = Buffer.alloc(size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const { found, complete } = connectionBreakFromTail(buffer.toString('utf8', 0, bytesRead), start > 0);
      if (complete) return found;
    }
  } finally {
    await handle.close();
  }
}

/** The break at the end of a Claude Code transcript, or null; also null when it cannot be read. */
export async function readConnectionBreak(path: string): Promise<ConnectionBreak | null> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    const known = cache.get(path);
    if (known && known.size === info.size && known.mtimeMs === info.mtimeMs) return known.found;
    const found = await readFromEnd(path, info.size);
    cache.delete(path);
    cache.set(path, { size: info.size, mtimeMs: info.mtimeMs, found });
    if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    return found;
  } catch {
    return null;
  }
}

/**
 * Only Claude Code against api.anthropic.com. With another model Claude Code
 * talks to another address (a local proxy, Kimi, OpenRouter), and no record of
 * a broken connection there is known. Those agents, and the other harnesses,
 * keep the Deacon's `checkApiErrorAgents`. A model that Overdeck does not know
 * is not covered: `getProviderForModel` throws for it, and one such session
 * must not end a pass over all of them.
 */
export function isConnectionBreakCovered(harness: string | null | undefined, model: string | null | undefined): boolean {
  if ((harness ?? 'claude-code') !== 'claude-code' || !model) return false;
  try {
    return getProviderForModel(model).name === 'anthropic';
  } catch {
    return false;
  }
}

export interface ConnectionBreakAgent {
  readonly id: string;
  readonly workspace?: string | null;
  readonly harness?: string | null;
  readonly model?: string | null;
}

/**
 * The break of an agent's newest session. Never an older session's, whose old
 * break could pass for the live one.
 */
export async function readAgentConnectionBreak(agent: ConnectionBreakAgent, options: ResolveJsonlPathOptions = {}): Promise<ConnectionBreak | null> {
  if (!agent.workspace || !isConnectionBreakCovered(agent.harness, agent.model)) return null;
  const [newest] = await listAgentTranscriptCandidates(agent.id, agent.workspace, options);
  return newest?.kind === 'claude' ? readConnectionBreak(newest.path) : null;
}
