import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  TASK_OUTPUT_TAIL_BYTES,
  TASK_OUTPUT_TAIL_LINES,
  cleanTaskOutput,
  readTaskOutputTail,
} from '../../../../../../src/dashboard/server/services/conversation/task-output-tail.js';

describe('cleanTaskOutput', () => {
  it('strips CSI colour codes and an OSC title sequence', () => {
    const raw = '\u001b[31mred text\u001b[0m and \u001b]0;window title\u0007done';
    const cleaned = cleanTaskOutput(raw);
    expect(cleaned).not.toContain('\u001b');
    expect(cleaned).toContain('red text');
    expect(cleaned).toContain('done');
  });

  it('collapses \\r progress-bar overwrites and CRLF line endings', () => {
    const raw = 'a 10%\ra 50%\ra 100%\r\n';
    expect(cleanTaskOutput(raw)).toBe('a 100%');
    expect(cleanTaskOutput(raw)).not.toContain('\r');
  });
});

describe('readTaskOutputTail', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'overdeck-task-output-tail-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  async function tailOf(content: string): Promise<{ tail: string; truncated: boolean }> {
    const path = join(tempDir, 'out.output');
    await writeFile(path, content);
    const handle = await open(path, 'r');
    try {
      const { size } = await handle.stat();
      return await readTaskOutputTail(handle, size);
    } finally {
      await handle.close();
    }
  }

  it('returns the last 40 of 100 lines with truncated: true', async () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line${i + 1}`);
    const result = await tailOf(`${lines.join('\n')}\n`);
    expect(result.truncated).toBe(true);
    expect(result.tail.split('\n')).toEqual(lines.slice(60, 100));
    expect(result.tail.split('\n')).toHaveLength(TASK_OUTPUT_TAIL_LINES);
  });

  it('returns an empty tail and truncated: false for an empty file', async () => {
    const result = await tailOf('');
    expect(result).toEqual({ tail: '', truncated: false });
  });

  it('cuts a 10 KiB single line to at most 4096 bytes', async () => {
    const result = await tailOf('x'.repeat(10 * 1024));
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.tail, 'utf8')).toBeLessThanOrEqual(TASK_OUTPUT_TAIL_BYTES);
    expect(result.tail.length).toBeGreaterThan(0);
  });

  it('drops the partial first line when the file is larger than 16 KiB', async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `line number ${i + 1} of output`);
    const content = `${lines.join('\n')}\n`;
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(16 * 1024);

    const result = await tailOf(content);
    expect(result.truncated).toBe(true);
    const resultLines = result.tail.split('\n');
    // Every returned line must be a complete original line, never a cut fragment.
    for (const line of resultLines) {
      expect(lines).toContain(line);
    }
    expect(Buffer.byteLength(result.tail, 'utf8')).toBeLessThanOrEqual(TASK_OUTPUT_TAIL_BYTES);
  });

  it('keeps a suffix when the one newline in the window is its last byte', async () => {
    // A single line longer than 16 KiB terminated by a trailing newline that
    // lands exactly at the end of the read window: the only newline found has
    // nothing after it, so dropping "the partial first line" would otherwise
    // leave an empty tail even though the line itself is complete output.
    const result = await tailOf(`${'x'.repeat(20 * 1024)}\n`);
    expect(result.truncated).toBe(true);
    expect(result.tail.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(result.tail, 'utf8')).toBeLessThanOrEqual(TASK_OUTPUT_TAIL_BYTES);
  });

  it('decodes a 20 KiB single line of é characters without a U+FFFD replacement character', async () => {
    const result = await tailOf('é'.repeat(10 * 1024));
    expect(result.tail.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(result.tail, 'utf8')).toBeLessThanOrEqual(TASK_OUTPUT_TAIL_BYTES);
    expect(result.tail).not.toContain('�');
  });
});
