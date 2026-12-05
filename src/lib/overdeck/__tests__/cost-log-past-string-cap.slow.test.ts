/**
 * Slow regression: a cost log past V8's 512 MiB string cap (PAN-6090).
 *
 * Generates an events.jsonl larger than buffer.constants.MAX_STRING_LENGTH
 * entirely by streaming writes (never held in memory as one string), then
 * proves the streaming readers handle it without ever calling readFileSync
 * on it. Run with VITEST_INCLUDE_SLOW=1; excluded from the default suite by
 * its .slow.test.ts name.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { constants as bufferConstants } from 'node:buffer';
import { loadCostArchiveKeys } from '../cost-archive-keys.js';

const TARGET_BYTES = bufferConstants.MAX_STRING_LENGTH + 16 * 1024 * 1024;
const LINES_PER_WRITE = 16;
const PAD = 'a'.repeat(64 * 1024);

let home: string;
let originalHome: string | undefined;
let originalOverdeckHome: string | undefined;
let uniqueLineCount = 0;
let duplicateLines: string[] = [];

function eventLine(index: number): string {
  return `{"ts":"2026-01-01T00:00:00.000Z","type":"cost","agentId":"a","issueId":"PAN-1",`
    + `"sessionType":"s","provider":"anthropic","model":"m","input":1,"output":1,`
    + `"cacheRead":0,"cacheWrite":0,"cost":0,"requestId":"req-${index}","pad":"${PAD}"}\n`;
}

function logPath(): string {
  return join(home, '.overdeck', 'costs', 'events.jsonl');
}

function tempFile(): string {
  return `${logPath()}.tmp`;
}

beforeAll(() => {
  originalHome = process.env.HOME;
  originalOverdeckHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'pan-6090-over-cap-'));
  process.env.HOME = home;
  process.env.OVERDECK_HOME = join(home, '.overdeck');
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });

  const fd = openSync(logPath(), 'w');
  try {
    let bytesWritten = 0;
    let index = 0;
    let batch: string[] = [];
    while (bytesWritten < TARGET_BYTES) {
      const line = eventLine(index);
      batch.push(line);
      bytesWritten += Buffer.byteLength(line);
      index += 1;
      if (batch.length >= LINES_PER_WRITE) {
        writeSync(fd, batch.join(''));
        batch = [];
      }
    }
    if (batch.length > 0) writeSync(fd, batch.join(''));
    uniqueLineCount = index;

    // Three duplicate lines repeating req-0, req-1, req-2.
    duplicateLines = [eventLine(0), eventLine(1), eventLine(2)];
    writeSync(fd, duplicateLines.join(''));
  } finally {
    closeSync(fd);
  }
}, 300_000);

afterAll(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalOverdeckHome;
  rmSync(home, { recursive: true, force: true });
});

describe('cost log past the V8 string cap (PAN-6090, slow)', () => {
  it('the generated fixture exceeds MAX_STRING_LENGTH', () => {
    expect(statSync(logPath()).size).toBeGreaterThan(bufferConstants.MAX_STRING_LENGTH);
  }, 300_000);

  it('loadCostArchiveKeys returns exactly N keys', () => {
    const keys = loadCostArchiveKeys(logPath());
    expect(keys.size).toBe(uniqueLineCount);
  }, 300_000);

  it('CostArchiveLive.append skips req-0 and appends req-new as exactly one new line', async () => {
    vi.resetModules();
    const { CostArchive, CostArchiveLive } = await import('../infra.js');
    const { Effect } = await import('effect');

    const runAppend = (event: Record<string, unknown>) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const archive = yield* CostArchive;
          yield* archive.append(event);
        }).pipe(Effect.provide(CostArchiveLive)),
      );

    const baseEvent = {
      ts: '2026-01-01T00:00:00.000Z',
      type: 'cost',
      agentId: 'a',
      issueId: 'PAN-1',
      sessionType: 's',
      provider: 'anthropic',
      model: 'm',
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      cost: 0,
    };

    const sizeBeforeDup = statSync(logPath()).size;
    await runAppend({ ...baseEvent, requestId: 'req-0' });
    expect(statSync(logPath()).size).toBe(sizeBeforeDup);

    await runAppend({ ...baseEvent, requestId: 'req-new' });
    const sizeAfterNew = statSync(logPath()).size;
    const grownBy = sizeAfterNew - sizeBeforeDup;
    expect(grownBy).toBeGreaterThan(0);

    // Read only the newly appended bytes — never the whole file.
    const fd = openSync(logPath(), 'r');
    try {
      const tail = Buffer.allocUnsafe(grownBy);
      const bytesRead = readSync(fd, tail, 0, grownBy, sizeBeforeDup);
      expect(bytesRead).toBe(grownBy);
      const tailText = tail.toString('utf8');
      expect(tailText.endsWith('\n')).toBe(true);
      expect(tailText.slice(0, -1)).not.toContain('\n'); // exactly one line
      expect((JSON.parse(tailText) as { requestId: string }).requestId).toBe('req-new');
    } finally {
      closeSync(fd);
    }
  }, 300_000);

  it('deduplicateEvents removes the 3 duplicate lines and leaves no .tmp file', async () => {
    vi.resetModules();
    const { deduplicateEvents } = await import('../../costs/events.js');

    const sizeBefore = statSync(logPath()).size;
    const removed = deduplicateEvents();
    const sizeAfter = statSync(logPath()).size;

    expect(removed).toBe(3);
    const removedBytes = duplicateLines.reduce((sum, line) => sum + Buffer.byteLength(line), 0);
    expect(sizeBefore - sizeAfter).toBe(removedBytes);
    expect(existsSync(tempFile())).toBe(false);
  }, 300_000);
});
