/**
 * PAN-7965: replays delivery schedules through the real `sendKeysDedup` and
 * `completeKeyedSubmit` against an in-memory terminal. Needs no tmux.
 *
 * BLOOD_DELIVERY_TRACES=<file> also replays the jobs in that file (a trace and
 * the defect of its terminal), and
 * BLOOD_DELIVERY_EXPORT=1 prints one row for each replay on one marked line.
 * The test never writes a file.
 */
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { matches, replayTrace, ROWS_MARK, type Defect, type ReplayRow, type Trace } from '../../benchmarks/blood/delivery/fake-tmux.js';
import { assertTraces, SCENARIOS } from '../../benchmarks/blood/delivery/scenarios.mjs';
import { completeKeyedSubmit, sendKeysDedup } from '../../src/lib/tmux-dedup.js';

vi.mock('../../src/lib/tmux.js', async () => {
  const { currentReplay } = await import('../../benchmarks/blood/delivery/fake-tmux.js');
  return {
    tmuxExecAsync: (args: string[]) => currentReplay().request(args),
    capturePane: () => currentReplay().capturePane(),
    validateSessionName: () => undefined,
  };
});
vi.mock('fs/promises', async () => {
  const { currentReplay } = await import('../../benchmarks/blood/delivery/fake-tmux.js');
  return {
    writeFile: async (path: string, text: string) => { currentReplay().files.set(path, text); },
    unlink: async () => undefined,
  };
});

const subject = { sendKeysDedup, completeKeyedSubmit };
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const replay = (trace: Trace, defect: Defect = 'none') => replayTrace(subject, trace, advance, defect);
const rows: ReplayRow[] = [];

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('baseline scenarios through the real delivery functions', () => {
  it.each(SCENARIOS as Trace[])('$id', async (scenario) => {
    const row = await replay(scenario);
    rows.push(row);
    expect(row.divergence).toBeNull();
    expect(row.unmetRequirements).toEqual([]);
    expect(row.events).toEqual(scenario.expect.events);
    expect(row.post).toMatchObject(scenario.expect.post);
    expect(matches(row.post, scenario.expect.post)).toBe(true);
    expect(row.violations).toEqual([]);
  });
});

const extra = process.env['BLOOD_DELIVERY_TRACES'];
if (extra) {
  describe('traces from a file', () => {
    it('replays every trace', { timeout: 60_000 }, async () => {
      const jobs = JSON.parse(readFileSync(extra, 'utf8')) as { trace: Trace; defect: Defect }[];
      // A control trace runs on the healthy and on a faulty terminal, so ids are unique for each defect.
      for (const defect of new Set(jobs.map((job) => job.defect))) assertTraces(jobs.filter((job) => job.defect === defect).map((job) => job.trace));
      for (const { trace, defect } of jobs) rows.push(await replay(trace, defect));
      expect(rows.length).toBeGreaterThanOrEqual(jobs.length);
    });
  });
}

afterAll(() => {
  if (process.env['BLOOD_DELIVERY_EXPORT'] === '1') console.log(`${ROWS_MARK}${JSON.stringify(rows)}`);
});
