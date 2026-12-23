import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../tests/helpers/eventually.js';
import { detectConcurrentRestartWriters, readRestartEvents, readRestartStatus, writeRestartEvent, writeRestartStatus } from '../restart-status.js';

const originalOverdeckHome = process.env.OVERDECK_HOME;
let testHome: string;

describe('restart status', () => {
  beforeEach(() => {
    testHome = join(tmpdir(), `overdeck-restart-status-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    process.env.OVERDECK_HOME = testHome;
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalOverdeckHome === undefined) {
      delete process.env.OVERDECK_HOME;
    } else {
      process.env.OVERDECK_HOME = originalOverdeckHome;
    }
    rmSync(testHome, { recursive: true, force: true });
  });

  it('returns null when the status file is missing', async () => {
    expect(await readRestartStatus()).toBeNull();
  });

  it('writes and reads the latest restart status', async () => {
    await writeRestartStatus({
      ts: '2026-05-17T15:00:00.000Z',
      trigger: 'watchdog',
      success: false,
      phase: 'failed',
      error: 'restart cap reached',
      durationMs: 1234,
      attempts: 3,
      gaveUp: true,
    });

    expect(await readRestartStatus()).toEqual({
      ts: '2026-05-17T15:00:00.000Z',
      trigger: 'watchdog',
      success: false,
      phase: 'failed',
      error: 'restart cap reached',
      durationMs: 1234,
      attempts: 3,
      gaveUp: true,
    });
    expect(existsSync(join(testHome, 'restart-status.json'))).toBe(true);
  });

  it('takes over an event-log lock left behind before a reboot, even when its pid is alive again (PAN-7054)', async () => {
    const lock = join(testHome, 'restart-events.jsonl.lock');
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'pid'), String(process.pid));
    const old = new Date(Date.now() - (uptime() + 3600) * 1000);
    utimesSync(lock, old, old);
    const entry = { ts: '2026-12-22T15:00:00.000Z', trigger: 'pan restart' as const, success: true, durationMs: 1, attempts: 1 };

    await writeRestartStatus(entry);

    expect(await readRestartEvents()).toEqual([entry]);
    expect(existsSync(lock)).toBe(false);
  });

  it('never evicts a live lock owner, and still records the event after a bounded wait (PAN-7054)', async () => {
    vi.useFakeTimers();
    const lock = join(testHome, 'restart-events.jsonl.lock');
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'pid'), String(process.pid));
    const entry = { ts: '2026-12-22T15:00:00.000Z', trigger: 'pan restart' as const, success: true, durationMs: 1, attempts: 1 };
    let done = false;
    const write = writeRestartEvent(entry).then(() => { done = true; });
    await eventually(() => expect(done).toBe(true), { intervalMs: 500 });
    await write;
    expect(await readRestartEvents()).toEqual([entry]);
    expect(existsSync(lock)).toBe(true);
  });

  it('writeRestartEvent creates the home, appends to the log and leaves the current status alone (PAN-7054)', async () => {
    const entry = { ts: '2026-12-22T15:00:00.000Z', trigger: 'pan restart' as const, success: false, phase: 'failed' as const, error: 'nobody approved', durationMs: 1, attempts: 1 };
    await writeRestartEvent(entry);
    expect(await readRestartEvents()).toEqual([entry]);
    expect(await readRestartStatus()).toBeNull();
  });

  it('appends every write to a journal while restart-status.json keeps only the latest', async () => {
    const entryA = {
      ts: '2026-05-17T15:00:00.000Z',
      trigger: 'pan reload' as const,
      success: true,
      durationMs: 1000,
      attempts: 1,
      pid: 1001,
      initiator: 'conv-a',
    };
    const entryB = {
      ts: '2026-05-17T15:00:02.000Z',
      trigger: 'pan reload' as const,
      success: true,
      durationMs: 2000,
      attempts: 1,
      pid: 1002,
      initiator: 'conv-b',
    };

    await writeRestartStatus(entryA);
    await writeRestartStatus(entryB);

    expect(await readRestartStatus()).toEqual(entryB);
    expect(await readRestartEvents()).toEqual([entryA, entryB]);
  });

  it('detects concurrent restart writers within the window', () => {
    const baseTime = new Date('2026-05-17T15:00:00.000Z').getTime();
    const event = (offsetMs: number, pid: number) => ({
      ts: new Date(baseTime + offsetMs).toISOString(),
      trigger: 'pan reload' as const,
      success: true,
      durationMs: 1000,
      attempts: 1,
      pid,
    });

    expect(detectConcurrentRestartWriters([event(0, 1), event(2600, 2)])).toHaveLength(2);
    expect(detectConcurrentRestartWriters([event(0, 1), event(2600, 1)])).toHaveLength(0);
    expect(detectConcurrentRestartWriters([event(0, 1), event(61000, 2)])).toHaveLength(0);
    expect(detectConcurrentRestartWriters([event(0, 1), event(30000, 2), event(60000, 3)])).toHaveLength(3);
  });

  it('caps the journal to the most recent 200 entries', async () => {
    const baseTime = new Date('2026-05-17T15:00:00.000Z').getTime();
    for (let i = 0; i < 205; i++) {
      await writeRestartStatus({
          ts: new Date(baseTime + i * 1000).toISOString(),
          trigger: 'watchdog',
          success: true,
          durationMs: i,
          attempts: 1,
          pid: i,
        });
    }

    const events = await readRestartEvents();
    expect(events).toHaveLength(200);
    expect(events[0].pid).toBe(5);
    expect(events[199].pid).toBe(204);
  });

  it('compacts the persisted journal file, not just the read view', async () => {
    const baseTime = new Date('2026-05-17T15:00:00.000Z').getTime();
    for (let i = 0; i < 205; i++) {
      await writeRestartStatus({
          ts: new Date(baseTime + i * 1000).toISOString(),
          trigger: 'watchdog',
          success: true,
          durationMs: i,
          attempts: 1,
          pid: i,
        });
    }

    const journalPath = join(testHome, 'restart-events.jsonl');
    const lines = readFileSync(journalPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '');
    expect(lines).toHaveLength(200);
  });

  it('does not fail the primary write when the journal path is unwritable', async () => {
    // Make the journal path unwritable by creating it as a directory.
    mkdirSync(join(testHome, 'restart-events.jsonl'), { recursive: true });

    const entry = {
      ts: '2026-05-17T15:00:00.000Z',
      trigger: 'pan reload' as const,
      success: true,
      durationMs: 1000,
      attempts: 1,
      pid: 1,
    };

    await expect(writeRestartStatus(entry)).resolves.toBeUndefined();
    expect(await readRestartStatus()).toEqual(entry);
  });
});
