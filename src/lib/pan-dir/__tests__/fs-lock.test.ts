import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireRecordLock, inspectRecordLock, RecordLockError, releaseRecordLock } from '../fs-lock.js';

describe('record fs-lock', () => {
  let root: string;

  beforeEach(() => {
    vi.useFakeTimers();
    root = mkdtempSync(join(tmpdir(), 'pan-fs-lock-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
  });

  it('creates parent directories and records its owner', async () => {
    const lockPath = join(root, 'locks', 'records', 'project', 'PAN-1.lock');
    const owner = await acquireRecordLock(lockPath, { writerId: 'agent-one', recordPath: join(root, 'record.json') });
    expect(owner.writerId).toBe('agent-one');
    expect(JSON.parse(await readFile(join(lockPath, 'owner.json'), 'utf8'))).toMatchObject({ writerId: 'agent-one' });
    await releaseRecordLock(lockPath);
  });

  it('waits through the bounded retry ladder and reports the live owner', async () => {
    const lockPath = join(root, 'PAN-2.lock');
    await acquireRecordLock(lockPath, { writerId: 'agent-one', recordPath: join(root, 'record.json') });
    const contender = acquireRecordLock(lockPath, { writerId: 'agent-two', recordPath: join(root, 'record.json'), retryDelaysMs: [5, 10] });
    const rejection = expect(contender).rejects.toMatchObject({
      name: 'RecordLockError',
      owner: expect.stringContaining('agent-one'),
    });
    for (const delay of [5, 10]) {
      while (vi.getTimerCount() === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(delay);
    }
    await rejection;
    await releaseRecordLock(lockPath);
  });

  it('reclaims a lock owned by a provably dead pid', async () => {
    const lockPath = join(root, 'PAN-3.lock');
    await mkdir(lockPath, { recursive: true });
    await writeFile(join(lockPath, 'owner.json'), JSON.stringify({ writerId: 'dead', pid: 2_147_483_647, acquiredAt: 'then' }));
    const owner = await acquireRecordLock(lockPath, { writerId: 'replacement', recordPath: join(root, 'record.json') });
    expect(owner.writerId).toBe('replacement');
    await releaseRecordLock(lockPath);
  });

  it('sweeps orphaned record transaction files only after acquiring the lock', async () => {
    const recordPath = join(root, 'records', 'pan-4.json');
    await mkdir(join(root, 'records'), { recursive: true });
    const orphan = `${recordPath}.123.456.tmp`;
    await writeFile(orphan, 'partial');
    const lockPath = join(root, 'locks', 'PAN-4.lock');
    await acquireRecordLock(lockPath, { writerId: 'agent', recordPath });
    await expect(readFile(orphan)).rejects.toMatchObject({ code: 'ENOENT' });
    await releaseRecordLock(lockPath);
  });

  it('exports a structured contention error', () => {
    expect(new RecordLockError('/lock', 'owner')).toMatchObject({ name: 'RecordLockError', lockPath: '/lock' });
  });
});

describe('inspectRecordLock', () => {
  const DEAD_PID = 2_147_483_647;
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-fs-lock-inspect-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** Backdate the lock entry one hour; call after the last write into it, since a write resets its mtime. */
  function backdateOneHour(lockPath: string): void {
    const past = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(lockPath, past, past);
  }

  it('reports a lock held by process.pid as live', async () => {
    const lockPath = join(root, 'PAN-1.lock');
    await mkdir(lockPath, { recursive: true });
    await writeFile(join(lockPath, 'owner.json'), JSON.stringify({ writerId: 'me', pid: process.pid, acquiredAt: '2026-12-07T00:00:00.000Z' }));
    expect(await inspectRecordLock(lockPath)).toMatchObject({ live: true, reason: 'pid-alive', pid: process.pid });
  });

  it('reports a lock whose pid is dead as stale', async () => {
    const lockPath = join(root, 'PAN-2.lock');
    const acquiredAt = '2026-07-19T04:18:40.217Z';
    await mkdir(lockPath, { recursive: true });
    await writeFile(join(lockPath, 'owner.json'), JSON.stringify({ writerId: 'dead', pid: DEAD_PID, acquiredAt }));
    expect(await inspectRecordLock(lockPath)).toEqual({ live: false, reason: 'pid-dead', pid: DEAD_PID, acquiredAt });
  });

  it('reports an ownerless lock older than the retry budget as stale', async () => {
    const lockPath = join(root, 'PAN-3.lock');
    await mkdir(lockPath, { recursive: true });
    backdateOneHour(lockPath);
    expect(await inspectRecordLock(lockPath)).toMatchObject({ live: false, reason: 'ownerless-old' });
  });

  it('reports a fresh ownerless lock as live', async () => {
    const lockPath = join(root, 'PAN-4.lock');
    await mkdir(lockPath, { recursive: true });
    const { mtimeMs } = statSync(lockPath);
    expect(await inspectRecordLock(lockPath, mtimeMs + 10)).toMatchObject({ live: true, reason: 'ownerless-recent', mtimeMs });
  });

  it('treats a non-integer pid as ownerless', async () => {
    const lockPath = join(root, 'PAN-5.lock');
    await mkdir(lockPath, { recursive: true });
    await writeFile(join(lockPath, 'owner.json'), JSON.stringify({ writerId: 'odd', pid: '123', acquiredAt: '2026-07-19T00:00:00.000Z' }));
    backdateOneHour(lockPath);
    const inspection = await inspectRecordLock(lockPath);
    expect(inspection).toMatchObject({ live: false, reason: 'ownerless-old' });
    expect(inspection.pid).toBeUndefined();
  });

  it('reports a backdated lock whose owner.json cannot be read as live', async () => {
    const lockPath = join(root, 'PAN-7.lock');
    // A directory named owner.json makes readFile fail with EISDIR: present but unreadable, even as root.
    await mkdir(join(lockPath, 'owner.json'), { recursive: true });
    backdateOneHour(lockPath);
    expect(await inspectRecordLock(lockPath)).toEqual({ live: true, reason: 'owner-unreadable', readError: 'EISDIR' });
  });

  it('treats an owner.json that is not JSON as ownerless', async () => {
    const lockPath = join(root, 'PAN-8.lock');
    await mkdir(lockPath, { recursive: true });
    await writeFile(join(lockPath, 'owner.json'), '{"writerId": "trunc');
    backdateOneHour(lockPath);
    expect(await inspectRecordLock(lockPath)).toMatchObject({ live: false, reason: 'ownerless-old' });
  });

  it('reports a missing entry as gone', async () => {
    expect(await inspectRecordLock(join(root, 'PAN-6.lock'))).toEqual({ live: false, reason: 'gone' });
  });
});
