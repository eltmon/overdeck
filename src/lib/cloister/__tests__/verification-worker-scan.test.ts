/** PAN-7176: the search for surviving verification workers at a start reads nothing synchronously. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sync = vi.hoisted(() => ({ forbidden: false }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const guard = <A extends unknown[], T>(name: string, read: (...args: A) => T) => (...args: A): T => {
    if (sync.forbidden) throw new Error(`${name} during the scan`);
    return read(...args);
  };
  return { ...fs, readFileSync: guard('readFileSync', fs.readFileSync), readdirSync: guard('readdirSync', fs.readdirSync as never), existsSync: guard('existsSync', fs.existsSync), statSync: guard('statSync', fs.statSync as never) };
});

import { listAdoptableVerificationWorkers, readVerificationWorkerState } from '../verification-worker-supervisor.js';

let home: string;
let previousHome: string | undefined;

/** A worker's folder; `alive` uses this process as its pid. */
function worker(folder: string, over: Record<string, unknown> = {}, options: { alive?: boolean; result?: unknown } = {}): void {
  const dir = join(home, 'verification-workers', folder);
  mkdirSync(dir, { recursive: true });
  const resultPath = join(dir, 'result.json');
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    runId: 'r', issueId: folder.toUpperCase(), workspacePath: '/w', pid: options.alive ? process.pid : 2_147_483_000,
    startedAt: '2026-12-24T10:00:00.000Z', resultPath, phase: 'running', admittedAt: null, logPrefix: 'request-review', ...over,
  }));
  if (options.result !== undefined) writeFileSync(resultPath, JSON.stringify(options.result));
}

async function scan(): Promise<string[]> {
  sync.forbidden = true;
  try {
    return (await listAdoptableVerificationWorkers('request-review')).map((state) => state.issueId).sort();
  } finally {
    sync.forbidden = false;
  }
}

beforeEach(() => {
  previousHome = process.env.OVERDECK_HOME;
  home = mkdtempSync(join(tmpdir(), 'verification-scan-'));
  process.env.OVERDECK_HOME = home;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('listAdoptableVerificationWorkers', () => {
  it('lists running, unconsumed and owed workers, and no others', async () => {
    const consumed = { resultConsumedAt: '2026-12-24T10:05:00.000Z' };
    const owed = { ...consumed, dispatchOwed: { head: 'abc', takenAt: '2026-12-24T10:05:00.000Z' } };
    worker('pan-1', {}, { alive: true });
    worker('pan-2', {}, { result: { outcome: 'failed' } });
    worker('pan-3', owed, { result: { outcome: 'passed' } });
    worker('pan-4', consumed, { result: { outcome: 'passed' } });
    worker('pan-5', owed, { result: { outcome: 'failed' } });
    worker('pan-6', {}, { result: { outcome: 'error' } });
    worker('pan-7');
    worker('pan-8', { logPrefix: 'review' }, { alive: true });
    expect(await scan()).toEqual(['PAN-1', 'PAN-2', 'PAN-3']);
  });

  it('skips a folder that belongs to another issue, and broken or incomplete states', async () => {
    worker('pan-1', { issueId: 'PAN-2' }, { alive: true });
    worker('pan-3', { runId: undefined }, { alive: true });
    worker('pan-4', {}, { alive: true });
    writeFileSync(join(home, 'verification-workers', 'pan-4', 'state.json'), '{"issueId":');
    mkdirSync(join(home, 'verification-workers', 'pan-5'));
    expect(await scan()).toEqual([]);
  });

  it('gives the same state as the read of one worker', async () => {
    worker('pan-1', { headAnchor: 'abc', phase: 'queued' }, { alive: true });
    const [state] = await listAdoptableVerificationWorkers('request-review');
    expect(state).toEqual(readVerificationWorkerState('PAN-1'));
    expect(state).toMatchObject({ phase: 'queued', headAnchor: 'abc' });
  });

  it('is empty without a folder', async () => {
    expect(await scan()).toEqual([]);
  });
});
