/** Every time a turn of a transcript ended (PAN-7670), for the harnesses whose parsed messages do not say it. */
import { stat } from 'node:fs/promises';
import type { HarnessTranscriptKind } from '@overdeck/contracts';
import { turnEndOfLine } from '../../../../lib/agents/transcript-turn-end.js';
import { streamCompleteLines } from '../../../../lib/costs/transcript-line-stream.js';

const MAX_FILES = 32;

interface KnownEnds {
  readonly ino: number;
  /** The byte after the last complete line that was read. */
  readonly offset: number;
  readonly ends: readonly number[];
}

const known = new Map<string, KnownEnds>();

/** Epoch ms, oldest first. A file that grew is read on from where the last read ended. */
export async function turnEndsOf(path: string, kind: HarnessTranscriptKind): Promise<readonly number[]> {
  const { ino, size } = await stat(path);
  const last = known.get(path);
  const start = last && last.ino === ino && size >= last.offset ? last : { offset: 0, ends: [] };
  if (start.offset === size) return start.ends;
  const ends = [...start.ends];
  const { endOffset } = await streamCompleteLines(path, (line) => {
    const end = turnEndOfLine(line, kind);
    if (end !== null) ends.push(end);
  }, { startOffset: start.offset });
  ends.sort((a, b) => a - b);
  known.delete(path);
  known.set(path, { ino, offset: endOffset, ends });
  if (known.size > MAX_FILES) known.delete(known.keys().next().value!);
  return ends;
}
