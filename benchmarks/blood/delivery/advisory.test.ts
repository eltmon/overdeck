/**
 * PAN-8104: the 11 minimal cases of the delivery pilot, one test each, through
 * the real `sendKeysDedup` and `completeKeyedSubmit`. Needs no compiler or tmux.
 *
 * A red case means that its rule is still broken. Its own Vitest config runs
 * this file; the required suite does not.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { currentReplay, KEY, replayTrace, type Defect, type Subject, type Trace } from './fake-tmux.js';
import { EVIDENCE_SHA256, healthOf, judge, minimalCases } from './findings.mjs';
import { sha256 } from './run.mjs';
import { SCENARIOS } from './scenarios.mjs';
import { dedupPoisonOptionName, dedupTerminalOptionName, completeKeyedSubmit, KeyedMarkerVerificationError, sendKeysDedup } from '../../../src/lib/tmux-dedup.js';

vi.mock('../../../src/lib/tmux.js', async () => {
  const { currentReplay: replay } = await import('./fake-tmux.js');
  return {
    tmuxExecAsync: (args: string[]) => replay().request(args),
    capturePane: () => replay().capturePane(),
    validateSessionName: () => undefined,
  };
});
vi.mock('fs/promises', async () => {
  const { currentReplay: replay } = await import('./fake-tmux.js');
  return {
    writeFile: async (path: string, text: string) => { replay().files.set(path, text); },
    unlink: async () => undefined,
  };
});

interface Line { kind: string; rule: string; mutant: Defect; trace: Trace }

// The mock above replaces fs/promises for the pilot's own reader too.
const read = (name: string) => readFileSync(join(import.meta.dirname, name));
const lines = gunzipSync(read('traces.jsonl.gz')).toString('utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Line);
const cases = minimalCases(lines, JSON.parse(read('witnesses.json').toString('utf8'))) as Line[];

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const current: Subject = { sendKeysDedup, completeKeyedSubmit };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('minimal cases', () => {
  for (const { rule, trace } of cases) {
    it(`${trace.id} keeps ${rule}`, async () => {
      const row = await replayTrace(current, trace, advance);
      // The verdict rule asks for the whole schedule first. The `cases` mode checks the harness itself.
      const { verdict, reason } = judge(rule, trace, { row }, { ok: true });
      expect(verdict, `${reason}: ${JSON.stringify(row.events)}`).toBe('no-longer-reproduced');
    });
  }
});

/** Deduplicate only from a terminal marker that no poison marker makes provisional. */
async function readVerifiedMarker(session: string, option: string): Promise<string> {
  const show = (name: string) => ['show-option', '-qv', '-t', session, name];
  const replay = currentReplay();
  const value = await replay.request(show(option)).then((result) => result.stdout.trim(), () => '');
  if (value !== '' && option === dedupTerminalOptionName(KEY) && replay.tmux.execute(show(dedupPoisonOptionName(KEY)), 'A') !== '') {
    throw new KeyedMarkerVerificationError(session, 'the terminal marker is provisional');
  }
  return value;
}

describe('a repair retires its case and leaves the archive alone', () => {
  it('the repair demo', async () => {
    const repaired: Subject = {
      sendKeysDedup: (session, text, key) => sendKeysDedup(session, text, key, undefined, { readMarker: readVerifiedMarker }),
      completeKeyedSubmit,
    };
    const replay = async (trace: Trace, defect: Defect = 'none', subject = repaired) => ({ row: await replayTrace(subject, trace, advance, defect) });
    const scenarios = [];
    for (const scenario of SCENARIOS as Trace[]) scenarios.push((await replay(scenario)).row);
    const controls = [];
    for (const { mutant, rule, trace } of lines.filter((line) => line.kind === 'control')) {
      controls.push({ mutant, rule, faulty: await replay(trace, mutant), healthy: await replay(trace) });
    }
    const health = healthOf(scenarios, controls);
    expect(health.details).toEqual([]);

    const before: Record<string, string> = {};
    const verdicts: Record<string, string> = {};
    for (const { rule, trace } of cases) {
      before[trace.id] = judge(rule, trace, await replay(trace, 'none', current), health).verdict;
      const outcome = await replay(trace);
      verdicts[trace.id] = judge(rule, trace, outcome, health).verdict;
      if (trace.id !== 'provisional-success-11') continue;
      expect(outcome.row.steps).toBe(trace.actions.length);
      expect(outcome.row.events.at(-1)).toEqual({ type: 'result', actor: 'B', result: 'error:marker-unverified' });
    }
    expect(verdicts).toEqual({ ...before, 'provisional-success-11': 'no-longer-reproduced' });
    expect(Object.values(verdicts)).toContain('still-present');
    expect(Object.fromEntries(Object.keys(EVIDENCE_SHA256).map((name) => [name, sha256(read(name))]))).toEqual(EVIDENCE_SHA256);
  });
});
