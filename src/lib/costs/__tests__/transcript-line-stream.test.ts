import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { streamCompleteLines } from '../transcript-line-stream.js';

function withTempFile<T>(content: string | Buffer, run: (path: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'transcript-line-stream-'));
  const path = join(dir, 'transcript.jsonl');
  writeFileSync(path, content);
  return run(path).finally(() => rmSync(dir, { recursive: true, force: true }));
}

describe('streamCompleteLines', () => {
  it('yields all lines in order across many small chunks and reports endOffset/trailingBytes at EOF', async () => {
    const sourceLines = [
      'first line of transcript data here',
      'second line is a little longer than the first one',
      'third',
      'fourth line has a medium length to it',
      'fifth and final line of the fixture',
    ];
    const content = sourceLines.map((l) => `${l}\n`).join('');

    await withTempFile(content, async (path) => {
      const seen: string[] = [];
      const result = await streamCompleteLines(path, (line) => void seen.push(line), { chunkBytes: 7 });

      expect(seen).toEqual(sourceLines);
      expect(result.lines).toBe(5);
      expect(result.oversizedLines).toBe(0);
      expect(result.endOffset).toBe(statSync(path).size);
      expect(result.trailingBytes).toBe(0);
    });
  });

  it('excludes a trailing line with no newline and reports its length as trailingBytes', async () => {
    const complete = '{"a":1}\n{"b":2}\n';
    const partial = '{"partial';
    const content = complete + partial;

    await withTempFile(content, async (path) => {
      const seen: string[] = [];
      const result = await streamCompleteLines(path, (line) => void seen.push(line));

      expect(seen).toEqual(['{"a":1}', '{"b":2}']);
      expect(result.endOffset).toBe(Buffer.byteLength(complete));
      expect(result.trailingBytes).toBe(Buffer.byteLength(partial));
    });
  });

  it('respects startOffset and endExclusive, reporting the partially-read next line as trailingBytes', async () => {
    const lines = ['line-one', 'line-two', 'line-three', 'line-four-is-longer'];
    const content = lines.map((l) => `${l}\n`).join('');

    const line3Start = Buffer.byteLength(lines.slice(0, 2).map((l) => `${l}\n`).join(''));
    const line4Start = Buffer.byteLength(lines.slice(0, 3).map((l) => `${l}\n`).join(''));
    const midLine4 = line4Start + 5; // partway into "line-four-is-longer"

    await withTempFile(content, async (path) => {
      const seen: string[] = [];
      const result = await streamCompleteLines(path, (line) => void seen.push(line), {
        startOffset: line3Start,
        endExclusive: midLine4,
      });

      expect(seen).toEqual(['line-three']);
      expect(result.trailingBytes).toBe(midLine4 - line4Start);
    });
  });

  it('skips an oversized line without throwing and still yields the next line', async () => {
    const oversized = 'x'.repeat(50);
    const next = 'short';
    const content = `${oversized}\n${next}\n`;

    await withTempFile(content, async (path) => {
      const seen: string[] = [];
      const result = await streamCompleteLines(path, (line) => void seen.push(line), {
        maxLineBytes: 10,
        chunkBytes: 7,
      });

      expect(result.oversizedLines).toBe(1);
      expect(result.lines).toBe(1);
      expect(seen).toEqual([next]);
    });
  });

  it('decodes multi-byte UTF-8 split across a chunk boundary intact', async () => {
    const utf8Line = `before-é漢😀-after`;
    const content = `${utf8Line}\n`;

    await withTempFile(content, async (path) => {
      const seen: string[] = [];
      const result = await streamCompleteLines(path, (line) => void seen.push(line), { chunkBytes: 7 });

      expect(result.oversizedLines).toBe(0);
      expect(seen).toEqual([utf8Line]);
    });
  });

  it('does not pass blank lines to onLine but still advances endOffset past them', async () => {
    const content = 'one\n\ntwo\n';

    await withTempFile(content, async (path) => {
      const seen: string[] = [];
      const result = await streamCompleteLines(path, (line) => void seen.push(line));

      expect(seen).toEqual(['one', 'two']);
      expect(result.endOffset).toBe(Buffer.byteLength(content));
    });
  });

  it('returns immediately without opening the file when endExclusive <= startOffset', async () => {
    await withTempFile('irrelevant\n', async (path) => {
      const result = await streamCompleteLines(path, () => {
        throw new Error('onLine should not be called');
      }, { startOffset: 5, endExclusive: 5 });

      expect(result).toEqual({ endOffset: 5, trailingBytes: 0, lines: 0, oversizedLines: 0 });
    });
  });
});
