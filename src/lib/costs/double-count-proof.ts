/**
 * Which stored cost entries are too many, proven by a transcript (PAN-7841).
 *
 * Until PAN-7828 the recorder counted a reply without a request id once for each of its transcript lines. The stored
 * entries have no id at all, so a transcript has to say how many replies there were: when exactly one message has the
 * model and the four token counts of a group of entries, and at least as many lines as the group has entries, then the
 * group is one reply. Everything else stays as it is.
 *
 * Until PAN-7848 `pan cost backfill --write` stored the first reply of such a session once more, with its source and with
 * the time of the transcript, up to a minute before that of the recorder. The time says nothing there, so these entries
 * need a whole transcript. The entry of the recorder stays.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

import { streamAllLines } from './transcript-line-stream.js';

/** Entries of one reply were stored within a moment; the same counts later may be another reply. */
const SAME_MOMENT_MS = 1000;

/** A transcript that was changed a shorter time ago may still be written. */
const AT_REST_MS = 60 * 60 * 1000;

/** What the entries of one reply have in common, beside the session. */
export function replyKey(model: string | null | undefined, tokens: ReadonlyArray<number | null | undefined>): string {
  return `${model ?? ''}|${tokens.map((count) => count ?? 0).join(',')}`;
}

export interface TranscriptReply {
  messages: number;
  lines: number;
}
/** By `replyKey`. */
export type TranscriptReplies = ReadonlyMap<string, TranscriptReply>;

export interface SessionProof {
  /** Without a request id. */
  replies: TranscriptReplies;
  /** No transcript is cut off, has a line that cannot be read, or is still written. */
  whole: boolean;
}

function isAtRestAndEnded(path: string): boolean {
  const file = openSync(path, 'r');
  try {
    const { size, mtimeMs } = fstatSync(file);
    const last = Buffer.alloc(1);
    return size > 0 && readSync(file, last, 0, 1, size - 1) === 1 && last[0] === 0x0a && Date.now() - mtimeMs >= AT_REST_MS;
  } finally {
    closeSync(file);
  }
}

/** Reads the transcripts of one session: the main one and those of its subagents. */
export async function proofOfSession(transcripts: readonly string[]): Promise<SessionProof> {
  const found = new Map<string, { ids: Set<string | undefined>; lines: number }>();
  let whole = transcripts.every(isAtRestAndEnded);
  for (const path of transcripts) {
    await streamAllLines(path, (line) => {
      if (!line.includes('"usage"')) {
        // Not parsed, because most of a transcript is such lines: a damaged one does not begin and end like an object.
        if (line.trim() !== '' && !(line.startsWith('{') && line.trimEnd().endsWith('}'))) whole = false;
        return;
      }
      let entry: { type?: string; requestId?: string; message?: { id?: string; model?: string; usage?: Record<string, number> } };
      try {
        entry = JSON.parse(line);
      } catch {
        whole = false;
        return;
      }
      const usage = entry?.message?.usage;
      if (entry?.type !== 'assistant' || !usage || entry.requestId) return;
      const key = replyKey(entry.message!.model, [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens]);
      const reply = found.get(key) ?? { ids: new Set(), lines: 0 };
      reply.ids.add(entry.message!.id);
      reply.lines += 1;
      found.set(key, reply);
    });
  }
  const replies = new Map([...found].map(([key, { ids, lines }]) => [key, { messages: ids.has(undefined) ? Infinity : ids.size, lines }]));
  return { replies, whole };
}

/** The entries of the recorder with the same session and `replyKey` that are too many: all but the first, or none. */
export function surplusEntries<Entry extends { ts: number }>(group: readonly Entry[], reply: TranscriptReply | undefined): Entry[] {
  if (group.length < 2 || reply === undefined || reply.messages !== 1 || reply.lines < group.length) return [];
  const [first, ...rest] = [...group].sort((a, b) => a.ts - b.ts);
  return rest.at(-1)!.ts - first!.ts < SAME_MOMENT_MS ? rest : [];
}

export interface StoredEntry {
  ts: number;
  /** Written by `pan cost backfill`, and not by the recorder. */
  backfilled: boolean;
}

/**
 * The entries of one session that are too many. `keys` has the `replyKey` of all its entries, in both stores: when the
 * transcripts do not have one of them, they are not all that there was, and an entry of the backfill stays.
 */
export function surplusOfSession<Entry extends StoredEntry>(
  groups: ReadonlyMap<string, readonly Entry[]>, keys: Iterable<string>, { replies, whole }: SessionProof,
): Array<Entry & { key: string }> {
  const complete = whole && [...keys].every((key) => replies.has(key));
  return [...groups].flatMap(([key, group]) => {
    const recorded = group.filter((entry) => !entry.backfilled);
    const again = complete && recorded.length > 0 && replies.get(key)!.messages === 1 ? group.filter((entry) => entry.backfilled) : [];
    return [...surplusEntries(recorded, replies.get(key)), ...again].map((entry) => ({ ...entry, key }));
  });
}
