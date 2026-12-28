/**
 * Which stored cost entries are too many, proven by a transcript (PAN-7841).
 *
 * Until PAN-7828 the recorder counted a reply without a request id once for each of its transcript lines. The stored
 * entries have no id at all, so a transcript has to say how many replies there were: when exactly one message has the
 * model and the four token counts of a group of entries, and at least as many lines as the group has entries, then the
 * group is one reply. Everything else stays as it is.
 */
import { streamAllLines } from './transcript-line-stream.js';

/** Entries of one reply were stored within a moment; the same counts later may be another reply. */
const SAME_MOMENT_MS = 1000;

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

/** The replies without a request id in the transcripts of one session: the main one and those of its subagents. */
export async function repliesWithoutRequestId(transcripts: readonly string[]): Promise<TranscriptReplies> {
  const found = new Map<string, { ids: Set<string | undefined>; lines: number }>();
  for (const path of transcripts) {
    await streamAllLines(path, (line) => {
      if (!line.includes('"usage"')) return;
      let entry: { type?: string; requestId?: string; message?: { id?: string; model?: string; usage?: Record<string, number> } };
      try {
        entry = JSON.parse(line);
      } catch {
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
  return new Map([...found].map(([key, { ids, lines }]) => [key, { messages: ids.has(undefined) ? Infinity : ids.size, lines }]));
}

/** The entries of a group, with the same session and `replyKey`, that are too many: all but the first, or none. */
export function surplusEntries<Entry extends { ts: number }>(group: readonly Entry[], reply: TranscriptReply | undefined): Entry[] {
  if (group.length < 2 || reply === undefined || reply.messages !== 1 || reply.lines < group.length) return [];
  const [first, ...rest] = [...group].sort((a, b) => a.ts - b.ts);
  return rest.at(-1)!.ts - first!.ts < SAME_MOMENT_MS ? rest : [];
}
