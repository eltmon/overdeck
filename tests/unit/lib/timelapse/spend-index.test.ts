/**
 * PAN-6669 WI-6: the incremental daily spend fold (PRD D9) over temp cost
 * archives — per-day per-bucket sums, append-only catch-up reads, truncation
 * rescans and the agent bucket for issue-less events.
 */
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { bucketKeyOf, createSpendIndex } from '../../../../src/lib/timelapse/spend-index.js';

const DAY1 = Date.parse('2026-12-01T00:00:00Z') / 1000;
const DAY2 = Date.parse('2026-12-02T00:00:00Z') / 1000;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function archive(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pan-6669-spend-'));
  dirs.push(dir);
  return join(dir, 'events.jsonl');
}

function line(ts: string, issueId: string, agentId: string, cost: number): string {
  return `${JSON.stringify({ ts, type: 'cost', agentId, issueId, model: 'm', cost })}\n`;
}

/** Wraps fs/promises open so every handle.read records its file position. */
function recordingOpen(positions: number[]): typeof open {
  return (async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const read = handle.read.bind(handle) as (...a: unknown[]) => ReturnType<typeof handle.read>;
    (handle as unknown as { read: unknown }).read = (buffer: Buffer, offset: number, length: number, position: number) => {
      positions.push(position);
      return read(buffer, offset, length, position);
    };
    return handle;
  }) as typeof open;
}

function plain(days: ReadonlyMap<number, ReadonlyMap<string, number>>): Record<number, Record<string, number>> {
  return Object.fromEntries([...days].map(([day, buckets]) => [day, Object.fromEntries(buckets)]));
}

describe('createSpendIndex', () => {
  it('reads every line again when a correction blanked one in place, and then only what is new (PAN-7841)', async () => {
    const file = archive();
    const one = line('2026-12-01T03:00:00Z', 'PAN-1', 'agent-pan-1', 1);
    writeFileSync(file, one + one);
    const positions: number[] = [];
    const index = createSpendIndex({ file, open: recordingOpen(positions) });
    await index.catchUp();
    writeFileSync(file, `${one}${' '.repeat(one.length - 1)}\n`);
    writeFileSync(join(dirname(file), 'double-counted.jsonl'), 'copy\n');
    await index.catchUp();
    expect(plain(index.days())).toEqual({ [DAY1]: { 'PAN-1': 1 } });
    positions.length = 0;
    const { size } = statSync(file);
    appendFileSync(file, one);
    await index.catchUp();
    expect(plain(index.days())).toEqual({ [DAY1]: { 'PAN-1': 2 } });
    expect(positions[0]).toBe(size);
  });

  it('folds cost lines into per-day per-issue sums', async () => {
    const file = archive();
    writeFileSync(file, [
      line('2026-12-01T03:00:00Z', 'PAN-1', 'agent-pan-1', 1.5),
      line('2026-12-01T20:00:00Z', 'pan-1', 'agent-pan-1', 0.25),
      line('2026-12-01T21:00:00Z', 'PAN-2', 'agent-pan-2', 2),
      'not json\n',
      line('2026-12-02T01:00:00Z', 'PAN-2', 'agent-pan-2', 3),
    ].join(''));
    const index = createSpendIndex({ file });
    await index.catchUp();
    expect(plain(index.days())).toEqual({
      [DAY1]: { 'PAN-1': 1.75, 'PAN-2': 2 },
      [DAY2]: { 'PAN-2': 3 },
    });
  });

  it('reads only the appended bytes on the next catch-up', async () => {
    const file = archive();
    const first = line('2026-12-01T03:00:00Z', 'PAN-1', 'agent-pan-1', 1);
    writeFileSync(file, first);
    const positions: number[] = [];
    const index = createSpendIndex({ file, open: recordingOpen(positions) });
    await index.catchUp();
    expect(positions[0]).toBe(0);

    positions.length = 0;
    appendFileSync(file, line('2026-12-02T03:00:00Z', 'PAN-1', 'agent-pan-1', 4));
    await index.catchUp();
    expect(positions[0]).toBe(Buffer.byteLength(first));
    expect(plain(index.days())).toEqual({ [DAY1]: { 'PAN-1': 1 }, [DAY2]: { 'PAN-1': 4 } });

    positions.length = 0;
    await index.catchUp();
    expect(positions).toEqual([]);
  });

  it('rescans from the start when the file shrank', async () => {
    const file = archive();
    writeFileSync(file, line('2026-12-01T03:00:00Z', 'PAN-1', 'agent-pan-1', 1) + line('2026-12-01T04:00:00Z', 'PAN-1', 'agent-pan-1', 1));
    const positions: number[] = [];
    const index = createSpendIndex({ file, open: recordingOpen(positions) });
    await index.catchUp();
    // Rewrite in place (same inode) with less data.
    const handle = await open(file, 'r+');
    await handle.truncate(0);
    await handle.write(line('2026-12-02T03:00:00Z', 'PAN-9', 'agent-pan-9', 7), 0);
    await handle.close();
    positions.length = 0;
    await index.catchUp();
    expect(positions[0]).toBe(0);
    expect(plain(index.days())).toEqual({ [DAY2]: { 'PAN-9': 7 } });
  });

  it('keeps an incomplete last line for the next catch-up', async () => {
    const file = archive();
    const full = line('2026-12-01T03:00:00Z', 'PAN-1', 'agent-pan-1', 1);
    const partial = line('2026-12-01T05:00:00Z', 'PAN-1', 'agent-pan-1', 2);
    writeFileSync(file, full + partial.slice(0, 20));
    const index = createSpendIndex({ file });
    await index.catchUp();
    expect(plain(index.days())).toEqual({ [DAY1]: { 'PAN-1': 1 } });
    appendFileSync(file, partial.slice(20));
    await index.catchUp();
    expect(plain(index.days())).toEqual({ [DAY1]: { 'PAN-1': 3 } });
  });

  it('puts an issue-less conversation line in its agent bucket', async () => {
    const file = archive();
    writeFileSync(file, line('2026-12-01T03:00:00Z', 'UNKNOWN', 'conv-x', 0.5));
    const index = createSpendIndex({ file });
    await index.catchUp();
    expect(plain(index.days())).toEqual({ [DAY1]: { 'agent:conv-x': 0.5 } });
    expect(bucketKeyOf({ issueId: 'UNKNOWN', agentId: 'conv-x' })).toBe('agent:conv-x');
  });

  it('shares one read between concurrent catch-ups', async () => {
    const file = archive();
    writeFileSync(file, line('2026-12-01T03:00:00Z', 'PAN-1', 'agent-pan-1', 1));
    const positions: number[] = [];
    const index = createSpendIndex({ file, open: recordingOpen(positions) });
    await Promise.all([index.catchUp(), index.catchUp()]);
    expect(positions.filter((p) => p === 0)).toHaveLength(1);
    expect(plain(index.days())).toEqual({ [DAY1]: { 'PAN-1': 1 } });
  });
});
