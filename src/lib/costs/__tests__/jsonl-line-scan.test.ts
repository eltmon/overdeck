/**
 * Bounded JSONL scanner tests (PAN-6090).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { scanJsonlLinesSync } from '../jsonl-line-scan.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'jsonl-line-scan-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function filePath(): string {
  return join(dir, 'events.jsonl');
}

describe('scanJsonlLinesSync', () => {
  it('returns every line intact and in order across a small chunk size', () => {
    const lines = [
      JSON.stringify({ a: 1 }),
      JSON.stringify({ b: 2, note: 'twenty-ish bytes' }),
      JSON.stringify({ c: 3, note: 'a slightly longer thirty-plus byte line' }),
    ];
    const content = lines.map((line) => `${line}\n`).join('');
    writeFileSync(filePath(), content);

    const seen: string[] = [];
    const result = scanJsonlLinesSync(filePath(), {
      chunkBytes: 7,
      visitor: (line) => { seen.push(line); },
    });

    expect(seen).toEqual(lines);
    expect(result.lineCount).toBe(3);
    expect(result.byteOffset).toBe(Buffer.byteLength(content));
  });

  it('decodes a multi-byte UTF-8 line split across a chunk boundary', () => {
    const line = JSON.stringify({ text: 'é日本語' });
    writeFileSync(filePath(), `${line}\n`);

    const seen: string[] = [];
    scanJsonlLinesSync(filePath(), {
      chunkBytes: 3,
      visitor: (l) => { seen.push(l); },
    });

    expect(seen).toEqual([line]);
  });

  it('visits an unterminated trailing line only when includeTrailingLine is true', () => {
    const line = JSON.stringify({ trailing: true });
    writeFileSync(filePath(), line); // no trailing newline

    const withoutFlag = scanJsonlLinesSync(filePath(), {});
    expect(withoutFlag.lastLine).toBeNull();
    expect(withoutFlag.lineCount).toBe(0);

    const seen: string[] = [];
    const withFlag = scanJsonlLinesSync(filePath(), {
      includeTrailingLine: true,
      visitor: (l) => { seen.push(l); },
    });
    expect(seen).toEqual([line]);
    expect(withFlag.lastLine).toBe(line);
  });

  it('resumes from startOffset, visiting only the lines after it', () => {
    const line1 = JSON.stringify({ n: 1 });
    const line2 = JSON.stringify({ n: 2 });
    const content = `${line1}\n${line2}\n`;
    writeFileSync(filePath(), content);
    const offsetAfterLine1 = Buffer.byteLength(`${line1}\n`);

    const seen: string[] = [];
    scanJsonlLinesSync(filePath(), {
      startOffset: offsetAfterLine1,
      visitor: (l) => { seen.push(l); },
    });

    expect(seen).toEqual([line2]);
  });

  it('stops scanning when the visitor returns false', () => {
    const lines = [
      JSON.stringify({ n: 1 }),
      JSON.stringify({ n: 2 }),
      JSON.stringify({ n: 3 }),
    ];
    writeFileSync(filePath(), lines.map((line) => `${line}\n`).join(''));

    const seen: string[] = [];
    scanJsonlLinesSync(filePath(), {
      visitor: (line) => {
        seen.push(line);
        if (seen.length === 2) return false;
      },
    });

    expect(seen).toEqual(lines.slice(0, 2));
  });

  it('returns zeroed defaults for a missing path without throwing', () => {
    const result = scanJsonlLinesSync(join(dir, 'does-not-exist.jsonl'));
    expect(result).toEqual({ lineCount: 0, byteOffset: 0, lastLine: null });
  });
});
